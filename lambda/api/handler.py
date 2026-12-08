"""Clause & Schema Guard API (API Gateway HTTP API, payload v2, Cognito JWT authorizer)."""
from __future__ import annotations

import base64
import json
import os
import re
import time
import uuid
from datetime import datetime, timedelta, timezone
from decimal import Decimal

import boto3
from boto3.dynamodb.conditions import Key

from builtin_rules import BUILTIN_BY_ID, BUILTIN_RULESETS
from engine import evaluate, validate_rules

RULESETS_TABLE = os.environ["RULESETS_TABLE"]
AUDIT_TABLE = os.environ["AUDIT_TABLE"]
ADMIN_GROUP = os.environ.get("ADMIN_GROUP", "compliance-admin")
DEV_GROUP = os.environ.get("DEV_GROUP", "developer")
AUDIT_TTL_DAYS = int(os.environ.get("AUDIT_TTL_DAYS", "90"))
MAX_BODY_BYTES = 64 * 1024
VERSION = os.environ.get("APP_VERSION", "1.0.0")

_ddb = boto3.resource("dynamodb")
rulesets_tbl = _ddb.Table(RULESETS_TABLE)
audit_tbl = _ddb.Table(AUDIT_TABLE)
_ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{2,48}$")


# ---------------------------------------------------------------- helpers
class ApiError(Exception):
    def __init__(self, status: int, code: str, message: str, details=None):
        super().__init__(message)
        self.status, self.code, self.message, self.details = status, code, message, details


def _json_default(o):
    if isinstance(o, Decimal):
        return int(o) if o % 1 == 0 else float(o)
    raise TypeError(type(o))


def _resp(status: int, body, request_id: str):
    return {
        "statusCode": status,
        "headers": {
            "content-type": "application/json",
            "cache-control": "no-store",
            "x-request-id": request_id,
            "x-content-type-options": "nosniff",
        },
        "body": json.dumps(body, default=_json_default),
    }


def _log(level: str, msg: str, **fields):
    print(json.dumps({"level": level, "msg": msg, "ts": datetime.now(timezone.utc).isoformat(), **fields},
                     default=_json_default))


def _now():
    return datetime.now(timezone.utc)


def _principal(event) -> dict:
    claims = (event.get("requestContext", {}).get("authorizer", {}) or {}).get("jwt", {}).get("claims", {})
    if not claims:
        raise ApiError(401, "unauthenticated", "Missing or invalid token")
    raw = claims.get("cognito:groups", "")
    # HTTP API flattens array claims to "[a b]"; accept list, JSON or bracketed forms.
    if isinstance(raw, list):
        groups = raw
    else:
        raw = str(raw).strip()
        try:
            groups = json.loads(raw) if raw.startswith('["') else raw.strip("[]").replace(",", " ").split()
        except ValueError:
            groups = raw.strip("[]").replace(",", " ").split()
    role = "compliance-admin" if ADMIN_GROUP in groups else ("developer" if DEV_GROUP in groups else "none")
    return {"sub": claims.get("sub"), "username": claims.get("username") or claims.get("cognito:username"),
            "groups": groups, "role": role}


def _body(event) -> dict:
    raw = event.get("body") or ""
    if event.get("isBase64Encoded"):
        raw = base64.b64decode(raw).decode("utf-8")
    if len(raw.encode("utf-8")) > MAX_BODY_BYTES:
        raise ApiError(413, "payload_too_large", f"Request body exceeds {MAX_BODY_BYTES // 1024} KB")
    if not raw:
        raise ApiError(400, "invalid_request", "Request body is required")
    try:
        data = json.loads(raw)
    except json.JSONDecodeError as e:
        raise ApiError(400, "invalid_json", f"Body is not valid JSON: {e.msg} (line {e.lineno})")
    if not isinstance(data, dict):
        raise ApiError(400, "invalid_request", "Body must be a JSON object")
    return data


def _audit(actor: dict, action: str, outcome: str, ctx: dict, **detail):
    ts = _now()
    item = {
        "pk": "AUDIT",
        "sk": f"{ts.isoformat()}#{uuid.uuid4().hex[:8]}",
        "timestamp": ts.isoformat(),
        "actor": actor.get("username") or "anonymous",
        "actorSub": actor.get("sub") or "-",
        "role": actor.get("role", "none"),
        "action": action,
        "outcome": outcome,
        "requestId": ctx["requestId"],
        "sourceIp": ctx["sourceIp"],
        "userAgent": ctx["userAgent"][:200],
        "expiresAt": int((ts + timedelta(days=AUDIT_TTL_DAYS)).timestamp()),
        **{k: v for k, v in detail.items() if v is not None},
    }
    item = json.loads(json.dumps(item, default=_json_default), parse_float=Decimal)
    audit_tbl.put_item(Item=item)
    _log("AUDIT", action, **{k: item[k] for k in ("actor", "role", "action", "outcome", "requestId")})


def _require_admin(p, ctx, action):
    if p["role"] != "compliance-admin":
        _audit(p, action, "DENIED", ctx, reason="requires compliance-admin role")
        raise ApiError(403, "forbidden", "This action requires the compliance-admin role")


def _require_member(p, ctx, action):
    if p["role"] == "none":
        _audit(p, action, "DENIED", ctx, reason="user has no role")
        raise ApiError(403, "forbidden", "Your account has no role assigned")


def _get_ruleset(rid: str) -> dict:
    if rid in BUILTIN_BY_ID:
        return BUILTIN_BY_ID[rid]
    if not _ID_RE.match(rid):
        raise ApiError(400, "invalid_request", "Invalid ruleset id")
    item = rulesets_tbl.get_item(Key={"rulesetId": rid}).get("Item")
    if not item:
        raise ApiError(404, "not_found", f"Ruleset '{rid}' not found")
    return _decode_ruleset(item)


def _decode_ruleset(item: dict) -> dict:
    out = {k: v for k, v in item.items() if k not in ("rulesJson", "sampleJson")}
    out["rules"] = json.loads(item["rulesJson"])
    out["sample"] = json.loads(item.get("sampleJson") or "{}")
    out["builtin"] = False
    return out


def _summary(rs: dict) -> dict:
    return {k: rs.get(k) for k in ("rulesetId", "name", "category", "description", "builtin",
                                   "updatedAt", "updatedBy", "version")} | {"ruleCount": len(rs["rules"])}


def _clean_ruleset_input(data: dict) -> dict:
    errs = []
    name = data.get("name")
    if not isinstance(name, str) or not 3 <= len(name.strip()) <= 80:
        errs.append("name must be 3-80 characters")
    category = data.get("category", "custom")
    if category not in ("matter-metadata", "retention", "api-schema", "custom"):
        errs.append("category must be matter-metadata, retention, api-schema or custom")
    desc = data.get("description", "")
    if not isinstance(desc, str) or len(desc) > 500:
        errs.append("description must be a string of at most 500 characters")
    errs += validate_rules(data.get("rules"))
    sample = data.get("sample", {})
    if not isinstance(sample, (dict, list)):
        errs.append("sample must be a JSON object or array")
    if errs:
        raise ApiError(422, "validation_failed", "Ruleset is invalid", errs)
    return {"name": name.strip(), "category": category, "description": desc.strip(),
            "rules": data["rules"], "sample": sample}


# ---------------------------------------------------------------- routes
def health(_e, _p, _ctx):
    started = time.perf_counter()
    rulesets_tbl.load()  # DescribeTable: proves IAM + table reachability
    return 200, {"status": "ok", "version": VERSION, "dependencies": {"dynamodb": "ok"},
                 "latencyMs": round((time.perf_counter() - started) * 1000, 1), "time": _now().isoformat()}


def me(_e, p, _ctx):
    return 200, {"username": p["username"], "role": p["role"], "groups": p["groups"]}


def list_rulesets(_e, p, ctx):
    _require_member(p, ctx, "rulesets.list")
    items, kwargs = [], {}
    while True:
        page = rulesets_tbl.scan(**kwargs)
        items += page["Items"]
        if "LastEvaluatedKey" not in page:
            break
        kwargs["ExclusiveStartKey"] = page["LastEvaluatedKey"]
    custom = sorted((_decode_ruleset(i) for i in items), key=lambda r: r["name"].lower())
    return 200, {"rulesets": [_summary(r) for r in BUILTIN_RULESETS + custom]}


def get_ruleset(e, p, ctx):
    _require_member(p, ctx, "rulesets.get")
    return 200, _get_ruleset(e["pathParameters"]["id"])


def create_ruleset(e, p, ctx):
    _require_admin(p, ctx, "rulesets.create")
    data = _clean_ruleset_input(_body(e))
    rid = re.sub(r"[^a-z0-9]+", "-", data["name"].lower()).strip("-")[:36] + "-" + uuid.uuid4().hex[:6]
    now = _now().isoformat()
    rulesets_tbl.put_item(Item={
        "rulesetId": rid, "name": data["name"], "category": data["category"], "description": data["description"],
        "rulesJson": json.dumps(data["rules"]), "sampleJson": json.dumps(data["sample"]),
        "createdAt": now, "createdBy": p["username"], "updatedAt": now, "updatedBy": p["username"], "version": 1,
    }, ConditionExpression="attribute_not_exists(rulesetId)")
    _audit(p, "rulesets.create", "SUCCESS", ctx, rulesetId=rid, rulesetName=data["name"], ruleCount=len(data["rules"]))
    return 201, _get_ruleset(rid)


def update_ruleset(e, p, ctx):
    _require_admin(p, ctx, "rulesets.update")
    rid = e["pathParameters"]["id"]
    if rid in BUILTIN_BY_ID:
        _audit(p, "rulesets.update", "DENIED", ctx, rulesetId=rid, reason="built-in rulesets are read-only")
        raise ApiError(409, "read_only", "Built-in rulesets are read-only; clone it to make changes")
    current = _get_ruleset(rid)
    body = _body(e)
    data = _clean_ruleset_input(body)
    expected = body.get("version", int(current["version"]))
    if not isinstance(expected, int) or expected != current["version"]:
        raise ApiError(409, "version_conflict", "Someone else changed this ruleset. Reopen it and apply your edit again.")
    rulesets_tbl.update_item(
        Key={"rulesetId": rid},
        UpdateExpression="SET #n=:n, category=:c, description=:d, rulesJson=:r, sampleJson=:s, "
                         "updatedAt=:u, updatedBy=:b, version=version + :one",
        ConditionExpression="version = :v",  # optimistic locking
        ExpressionAttributeNames={"#n": "name"},
        ExpressionAttributeValues={":n": data["name"], ":c": data["category"], ":d": data["description"],
                                   ":r": json.dumps(data["rules"]), ":s": json.dumps(data["sample"]),
                                   ":u": _now().isoformat(), ":b": p["username"], ":one": 1,
                                   ":v": expected})
    _audit(p, "rulesets.update", "SUCCESS", ctx, rulesetId=rid, rulesetName=data["name"],
           ruleCount=len(data["rules"]), fromVersion=current["version"])
    return 200, _get_ruleset(rid)


def delete_ruleset(e, p, ctx):
    _require_admin(p, ctx, "rulesets.delete")
    rid = e["pathParameters"]["id"]
    if rid in BUILTIN_BY_ID:
        _audit(p, "rulesets.delete", "DENIED", ctx, rulesetId=rid, reason="built-in rulesets are read-only")
        raise ApiError(409, "read_only", "Built-in rulesets cannot be deleted")
    current = _get_ruleset(rid)
    rulesets_tbl.delete_item(Key={"rulesetId": rid})
    _audit(p, "rulesets.delete", "SUCCESS", ctx, rulesetId=rid, rulesetName=current["name"])
    return 200, {"deleted": rid}


def validate(e, p, ctx):
    _require_member(p, ctx, "validate")
    data = _body(e)
    rid = data.get("rulesetId")
    if not isinstance(rid, str) or not rid:
        raise ApiError(400, "invalid_request", "rulesetId is required")
    payload = data.get("payload")
    if isinstance(payload, str):
        try:
            payload = json.loads(payload)
        except json.JSONDecodeError as ex:
            raise ApiError(400, "invalid_json", f"payload is not valid JSON: {ex.msg} (line {ex.lineno})")
    if not isinstance(payload, (dict, list)):
        raise ApiError(400, "invalid_request", "payload must be a JSON object or array")
    label = str(data.get("label") or "")[:80]
    rs = _get_ruleset(rid)
    started = time.perf_counter()
    result = evaluate(payload, rs["rules"])
    result.update({"validationId": uuid.uuid4().hex, "rulesetId": rid, "rulesetName": rs["name"],
                   "durationMs": round((time.perf_counter() - started) * 1000, 2), "evaluatedAt": _now().isoformat()})
    # Audit records the verdict and findings summary, never the raw payload (may contain client data).
    _audit(p, "validate", result["status"], ctx, rulesetId=rid, rulesetName=rs["name"], label=label or None,
           validationId=result["validationId"], counts=result["counts"],
           failedRules=sorted({f["ruleId"] for f in result["findings"]})[:50])
    return 200, result


def list_audit(e, p, ctx):
    _require_member(p, ctx, "audit.list")
    qs = e.get("queryStringParameters") or {}
    scope = qs.get("scope", "mine")
    try:
        limit = max(1, min(int(qs.get("limit", "50")), 200))
    except ValueError:
        raise ApiError(400, "invalid_request", "limit must be an integer")
    if scope == "all":
        _require_admin(p, ctx, "audit.list.all")
        res = audit_tbl.query(KeyConditionExpression=Key("pk").eq("AUDIT"), ScanIndexForward=False, Limit=limit)
    elif scope == "mine":
        res = audit_tbl.query(IndexName="byActor", KeyConditionExpression=Key("actorSub").eq(p["sub"]),
                              ScanIndexForward=False, Limit=limit)
    else:
        raise ApiError(400, "invalid_request", "scope must be 'mine' or 'all'")
    events = [{k: v for k, v in i.items() if k not in ("pk", "expiresAt")} for i in res["Items"]]
    return 200, {"scope": scope, "events": events}


ROUTES = {
    "GET /api/health": health,
    "GET /api/me": me,
    "GET /api/rulesets": list_rulesets,
    "POST /api/rulesets": create_ruleset,
    "GET /api/rulesets/{id}": get_ruleset,
    "PUT /api/rulesets/{id}": update_ruleset,
    "DELETE /api/rulesets/{id}": delete_ruleset,
    "POST /api/validate": validate,
    "GET /api/audit": list_audit,
}


def handler(event, context):
    started = time.perf_counter()
    rc = event.get("requestContext", {})
    route = event.get("routeKey", "")
    ctx = {"requestId": rc.get("requestId", context.aws_request_id),
           # Behind CloudFront the first X-Forwarded-For entry is the viewer's IP.
           "sourceIp": ((event.get("headers") or {}).get("x-forwarded-for") or rc.get("http", {}).get("sourceIp", "-")).split(",")[0].strip(),
           "userAgent": rc.get("http", {}).get("userAgent", "-")}
    principal = {}
    try:
        fn = ROUTES.get(route)
        if fn is None:
            raise ApiError(404, "not_found", "No such route")
        if fn is not health:
            principal = _principal(event)
        status, body = fn(event, principal, ctx)
    except _ddb.meta.client.exceptions.ConditionalCheckFailedException:
        status, body = 409, {"error": "version_conflict", "requestId": ctx["requestId"],
                             "message": "Someone else changed this ruleset. Reopen it and apply your edit again."}
    except ApiError as ex:
        status, body = ex.status, {"error": ex.code, "message": ex.message, "requestId": ctx["requestId"]}
        if ex.details:
            body["details"] = ex.details
    except Exception as ex:  # never leak internals to the client
        _log("ERROR", "unhandled exception", route=route, requestId=ctx["requestId"], error=repr(ex))
        status, body = 500, {"error": "internal_error", "message": "Unexpected error", "requestId": ctx["requestId"]}
    _log("INFO", "request", route=route, status=status, requestId=ctx["requestId"],
         user=principal.get("username"), role=principal.get("role"),
         durationMs=round((time.perf_counter() - started) * 1000, 1))
    return _resp(status, body, ctx["requestId"])
