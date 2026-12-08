"""Declarative rule engine for Clause & Schema Guard.

A ruleset is a list of rules. Each rule:
  {
    "id": "MM-001", "name": "...", "severity": "error" | "warning" | "info",
    "type": one of RULE_TYPES, "path": "dotted.path.with.*.wildcards",
    ... type-specific params ...,
    "when": {"path": "...", "equals": <value>}            # optional precondition
  }

Paths: dotted keys; "*" matches every key of an object / every item of a list;
a numeric segment indexes a list. "$" (or "") means the document root.
"""
from __future__ import annotations

import re
from typing import Any, Iterator

RULE_TYPES = {
    "required", "forbidden", "type", "pattern", "enum",
    "range", "length", "equals", "notEquals", "keyPattern",
}
SEVERITIES = {"error", "warning", "info"}
_MISSING = object()
_TYPE_MAP = {
    "string": str, "number": (int, float), "integer": int,
    "boolean": bool, "array": list, "object": dict, "null": type(None),
}


def _segments(path: str) -> list[str]:
    if path in ("", "$"):
        return []
    return path.split(".")


def resolve(doc: Any, path: str) -> Iterator[tuple[str, Any]]:
    """Yield (concrete_path, value) for every match; value is _MISSING if absent."""
    def walk(node: Any, segs: list[str], trail: list[str]):
        if not segs:
            yield ".".join(trail) or "$", node
            return
        head, rest = segs[0], segs[1:]
        if head == "*":
            if isinstance(node, dict):
                for k, v in node.items():
                    yield from walk(v, rest, trail + [str(k)])
            elif isinstance(node, list):
                for i, v in enumerate(node):
                    yield from walk(v, rest, trail + [str(i)])
            return  # wildcard over nothing matches nothing
        if isinstance(node, dict) and head in node:
            yield from walk(node[head], rest, trail + [head])
        elif isinstance(node, list) and head.isdigit() and int(head) < len(node):
            yield from walk(node[int(head)], rest, trail + [head])
        else:
            yield ".".join(trail + segs), _MISSING

    yield from walk(doc, _segments(path), [])


def _is_number(v: Any) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def _check(rule: dict, value: Any) -> str | None:
    """Return a failure message, or None if the value satisfies the rule."""
    t = rule["type"]
    if t == "required":
        return "is required" if value is _MISSING or value is None or value == "" else None
    if t == "forbidden":
        return "must not be present" if value is not _MISSING else None
    if value is _MISSING:
        if t == "equals":
            return f"must equal {rule['value']!r} (missing)"
        if rule.get("when") and t != "notEquals":
            w = rule["when"]
            cond = f"{w['path']} == {w['equals']!r}" if "equals" in w else f"{w['path']} is present"
            return f"is required when {cond}"
        return None  # unconditional checks apply only to present values; pair with "required"
    if t == "type":
        want = rule["expected"]
        py = _TYPE_MAP[want]
        ok = isinstance(value, py) and not (want in ("number", "integer") and isinstance(value, bool))
        return None if ok else f"must be of type {want}"
    if t == "pattern":
        if not isinstance(value, str):
            return "must be a string matching the required pattern"
        return None if re.search(rule["pattern"], value) else f"must match /{rule['pattern']}/"
    if t == "enum":
        return None if value in rule["values"] else f"must be one of {rule['values']}"
    if t == "range":
        if not _is_number(value):
            return "must be a number"
        if "min" in rule and value < rule["min"]:
            return f"must be >= {rule['min']}"
        if "max" in rule and value > rule["max"]:
            return f"must be <= {rule['max']}"
        return None
    if t == "length":
        if not hasattr(value, "__len__"):
            return "must have a length"
        n = len(value)
        if "min" in rule and n < rule["min"]:
            return f"length must be >= {rule['min']}"
        if "max" in rule and n > rule["max"]:
            return f"length must be <= {rule['max']}"
        return None
    if t == "equals":
        return None if value == rule["value"] else f"must equal {rule['value']!r}"
    if t == "notEquals":
        return None if value != rule["value"] else f"must not equal {rule['value']!r}"
    if t == "keyPattern":
        if not isinstance(value, dict):
            return "must be an object"
        bad = [k for k in value if not re.search(rule["pattern"], str(k))]
        return f"keys {bad} must match /{rule['pattern']}/" if bad else None
    raise ValueError(f"unknown rule type {t}")


def _precondition_met(doc: Any, when: dict | None) -> bool:
    if not when:
        return True
    for _, v in resolve(doc, when["path"]):
        if "equals" in when and v == when["equals"]:
            return True
        if when.get("exists") is True and v is not _MISSING:
            return True
    return False


def evaluate(doc: Any, rules: list[dict]) -> dict:
    findings = []
    passed = 0
    for rule in rules:
        if not _precondition_met(doc, rule.get("when")):
            continue
        rule_failed = False
        for concrete, value in resolve(doc, rule.get("path", "$")):
            msg = _check(rule, value)
            if msg:
                rule_failed = True
                findings.append({
                    "ruleId": rule["id"], "rule": rule.get("name", rule["id"]),
                    "severity": rule.get("severity", "error"),
                    "path": concrete, "message": f"{concrete} {msg}",
                    "remediation": rule.get("remediation", ""),
                })
        if not rule_failed:
            passed += 1
    counts = {s: sum(1 for f in findings if f["severity"] == s) for s in SEVERITIES}
    return {
        "status": "FAIL" if counts["error"] else ("WARN" if counts["warning"] else "PASS"),
        "rulesEvaluated": len(rules), "rulesPassed": passed,
        "counts": counts, "findings": findings,
    }


_ID_RE = re.compile(r"^[A-Za-z0-9_.-]{1,40}$")


def validate_rules(rules: Any) -> list[str]:
    """Validate an admin-supplied rule list; return a list of problems."""
    errs: list[str] = []
    if not isinstance(rules, list) or not rules:
        return ["rules must be a non-empty array"]
    if len(rules) > 100:
        errs.append("at most 100 rules per ruleset")
    seen = set()
    for i, r in enumerate(rules):
        p = f"rules[{i}]"
        if not isinstance(r, dict):
            errs.append(f"{p} must be an object"); continue
        rid = r.get("id")
        if not isinstance(rid, str) or not _ID_RE.match(rid):
            errs.append(f"{p}.id must match {_ID_RE.pattern}")
        elif rid in seen:
            errs.append(f"{p}.id '{rid}' is duplicated")
        seen.add(rid)
        t = r.get("type")
        if t not in RULE_TYPES:
            errs.append(f"{p}.type must be one of {sorted(RULE_TYPES)}"); continue
        if r.get("severity", "error") not in SEVERITIES:
            errs.append(f"{p}.severity must be one of {sorted(SEVERITIES)}")
        if not isinstance(r.get("path", "$"), str):
            errs.append(f"{p}.path must be a string")
        if t in ("pattern", "keyPattern"):
            try:
                re.compile(r.get("pattern", ""))
                if not r.get("pattern"):
                    raise re.error("empty")
            except re.error as e:
                errs.append(f"{p}.pattern is not a valid regex ({e})")
        if t == "enum" and not isinstance(r.get("values"), list):
            errs.append(f"{p}.values must be an array")
        if t == "type" and r.get("expected") not in _TYPE_MAP:
            errs.append(f"{p}.expected must be one of {sorted(_TYPE_MAP)}")
        if t in ("range", "length") and not any(k in r for k in ("min", "max")):
            errs.append(f"{p} needs min and/or max")
        if t in ("equals", "notEquals") and "value" not in r:
            errs.append(f"{p}.value is required")
        w = r.get("when")
        if w is not None and (not isinstance(w, dict) or "path" not in w):
            errs.append(f"{p}.when must be an object with a path")
    return errs
