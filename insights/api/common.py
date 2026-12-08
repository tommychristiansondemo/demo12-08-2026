"""Shared, read-only data access for Build Insights: logs, audit trail, live inventory,
deployment history and the knowledge file. Everything returned passes through redact()."""
from __future__ import annotations

import json
import os
import re
import time
from collections import Counter
from decimal import Decimal

import boto3
from boto3.dynamodb.conditions import Key

LOG_GROUPS: dict[str, str] = json.loads(os.environ["LOG_GROUPS"])  # source name -> log group
STACKS = [s for s in os.environ["STACKS"].split(",") if s]
KNOWLEDGE_BUCKET = os.environ["KNOWLEDGE_BUCKET"]
KNOWLEDGE_KEY = "projectknowledge.md"
REASONING_SOURCE = "chatbot_llm"

SOURCE_DESCRIPTIONS = {
    "app_api": "Original app: API Lambda logs (requests, audit lines, errors)",
    "app_api_access": "Original app: API Gateway access logs",
    "app_signup": "Original app: Cognito pre sign-up trigger",
    "app_role_assignment": "Original app: Cognito post confirmation trigger (group assignment)",
    "insights_api": "Build Insights: API Lambda logs",
    "insights_api_access": "Build Insights: API Gateway access logs",
    "chatbot_llm": "Build Insights: chatbot LLM calls (prompt, reasoning, tool calls, answer, tokens)",
    "benchmark_llm": "Build Insights: model benchmark and judge LLM calls",
}

_logs = boto3.client("logs")
_cfn = boto3.client("cloudformation")
_s3 = boto3.client("s3")
_ddb = boto3.resource("dynamodb")

_REDACTIONS = [
    (re.compile(r"eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*"), "[REDACTED-TOKEN]"),
    (re.compile(r"\b(?:AKIA|ASIA)[A-Z0-9]{16}\b"), "[REDACTED-AWS-KEY]"),
    (re.compile(r"\bsk-[A-Za-z0-9_-]{20,}"), "[REDACTED-API-KEY]"),
    (re.compile(r"(?i)\bbearer\s+[A-Za-z0-9._~+/=-]{20,}"), "Bearer [REDACTED]"),
    (re.compile(r"(?i)(\"(?:password|secretaccesskey|sessiontoken|refreshtoken|accesstoken|idtoken|"
                r"x-amz-security-token|authorization)\"\s*:\s*\")(?:\\.|[^\"\\])*\""), r'\1[REDACTED]"'),
    (re.compile(r"(?i)(x-amz-(?:security-token|signature|credential)=)[^&\s\"]+"), r"\1[REDACTED]"),
    (re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b"), "[REDACTED-EMAIL]"),
    # Mask the host part of client IP addresses.
    (re.compile(r"\b(\d{1,3}\.\d{1,3}\.\d{1,3})\.\d{1,3}\b"), r"\1.x"),
    (re.compile(r"\b([0-9a-fA-F]{1,4}:[0-9a-fA-F]{1,4}:[0-9a-fA-F]{1,4}):(?:[0-9a-fA-F]{0,4}:){1,4}[0-9a-fA-F]{1,4}\b"),
     r"\1:x"),
]


def redact(text: str) -> str:
    for pattern, repl in _REDACTIONS:
        text = pattern.sub(repl, text)
    return text


def _default(o):
    if isinstance(o, Decimal):
        return int(o) if o % 1 == 0 else float(o)
    return str(o)


def safe_json(obj) -> str:
    return redact(json.dumps(obj, default=_default))


def safe(obj):
    return json.loads(safe_json(obj))


def _parse(message: str):
    message = message.strip()
    if message.startswith("{"):
        try:
            return json.loads(message)
        except ValueError:
            pass
    return message


def search_logs(source: str, hours: int = 24, filter_text: str = "", limit: int = 50) -> dict:
    if source not in LOG_GROUPS:
        raise ValueError(f"source must be one of {sorted(LOG_GROUPS)}")
    hours = max(1, min(int(hours), 720))
    limit = max(1, min(int(limit), 100))
    kwargs = {"logGroupName": LOG_GROUPS[source], "startTime": int((time.time() - hours * 3600) * 1000)}
    needle = str(filter_text or "").replace('"', " ").strip()[:100]
    if needle:
        kwargs["filterPattern"] = f'"{needle}"'
    newest: list = []
    truncated = False
    for page_no in range(25):  # CloudWatch returns oldest first; keep the newest `limit`
        page = _logs.filter_log_events(**kwargs)
        newest = (newest + page.get("events", []))[-limit:]
        token = page.get("nextToken")
        if not token:
            break
        kwargs["nextToken"] = token
        truncated = page_no == 24
    events = [{"time": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(e["timestamp"] / 1000)),
               "message": _parse(e["message"])} for e in reversed(newest)]
    return safe({"source": source, "logGroup": LOG_GROUPS[source], "hours": hours,
                 "filter": needle, "truncated": truncated, "events": events})


def log_llm(purpose: str, out: dict, model_id: str, **fields):
    """One redacted record per model call, whatever the model or purpose."""
    record = {"event": "llm_call", "purpose": purpose, "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
              "model": model_id, "reasoning": out["reasoning"][:20000], "reasoningSource": out["reasoningSource"],
              "toolCalls": [{"name": c["name"], "input": c.get("input")} for c in out["toolCalls"]],
              "stopReason": out["stopReason"], "latencyMs": out["latencyMs"], **out["usage"], **fields}
    record["answer"] = str(record.get("answer", ""))[:12000]
    print(safe_json(record))


def llm_reasoning(hours: int = 168, limit: int = 20, purpose: str = "chat") -> dict:
    source = REASONING_SOURCE if purpose == "chat" else "benchmark_llm"
    res = search_logs(source, hours, "llm_call", 100)
    calls = [{"time": e["time"], **e["message"]} for e in res["events"]
             if isinstance(e["message"], dict) and e["message"].get("event") == "llm_call"]
    return {"hours": res["hours"], "calls": calls[:max(1, min(int(limit), 50))]}


def audit_events(limit: int = 50) -> dict:
    table = _ddb.Table(os.environ["AUDIT_TABLE"])
    res = table.query(KeyConditionExpression=Key("pk").eq("AUDIT"), ScanIndexForward=False,
                      Limit=max(1, min(int(limit), 100)))
    drop = ("pk", "sk", "actorSub", "expiresAt")
    return safe({"events": [{k: v for k, v in i.items() if k not in drop} for i in res["Items"]]})


def inventory() -> dict:
    stacks, all_types = {}, Counter()
    for name in STACKS:
        resources = []
        for page in _cfn.get_paginator("list_stack_resources").paginate(StackName=name):
            resources += page["StackResourceSummaries"]
        types = Counter(r["ResourceType"] for r in resources)
        all_types.update(types)
        stacks[name] = {
            "resourceCount": len(resources),
            "distinctTypes": len(types),
            "countsByType": dict(sorted(types.items())),
            "resources": [{"logicalId": r["LogicalResourceId"], "type": r["ResourceType"],
                           "physicalId": r.get("PhysicalResourceId", ""), "status": r["ResourceStatus"]}
                          for r in resources],
        }
    services = sorted({t.split("::")[1] for t in all_types if t.startswith("AWS::") and t != "AWS::CDK::Metadata"})
    return safe({"totalResources": sum(all_types.values()), "distinctResourceTypes": len(all_types),
                 "awsServices": services, "stacks": stacks, "asOf": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())})


def deployment_history(limit: int = 40) -> dict:
    limit = max(1, min(int(limit), 100))
    events = []
    for name in STACKS:
        for e in _cfn.describe_stack_events(StackName=name)["StackEvents"]:
            events.append({"time": e["Timestamp"].strftime("%Y-%m-%dT%H:%M:%SZ"), "stack": name,
                           "logicalId": e["LogicalResourceId"], "type": e["ResourceType"],
                           "status": e["ResourceStatus"], "reason": e.get("ResourceStatusReason", "")})
    events.sort(key=lambda x: x["time"], reverse=True)
    return safe({"events": events[:limit]})


_cache: dict = {}


def knowledge() -> dict:
    head = _s3.head_object(Bucket=KNOWLEDGE_BUCKET, Key=KNOWLEDGE_KEY)
    if _cache.get("etag") != head["ETag"]:
        body = _s3.get_object(Bucket=KNOWLEDGE_BUCKET, Key=KNOWLEDGE_KEY)["Body"].read().decode("utf-8")
        _cache.update(etag=head["ETag"], text=body,
                      updated=head["LastModified"].strftime("%Y-%m-%dT%H:%M:%SZ"),
                      version=head.get("VersionId", ""))
    return dict(_cache)
