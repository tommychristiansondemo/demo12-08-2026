"""Build Insights API (HTTP API + Cognito JWT authorizer). Any signed-in user, of either role,
gets full read access to the chatbot, logs, reasoning records, inventory and knowledge file."""
from __future__ import annotations

import base64
import json
import os
import time
import uuid

import boto3
from botocore.exceptions import ClientError

import common
import routing

jobs = boto3.resource("dynamodb").Table(os.environ["JOBS_TABLE"])
lambda_client = boto3.client("lambda")
WORKER = os.environ["WORKER_FUNCTION"]
BENCHMARK = os.environ["BENCHMARK_FUNCTION"]
BENCHMARK_COOLDOWN = 3600
USER_HOURLY = int(os.environ.get("USER_HOURLY_LIMIT", "30"))
GLOBAL_DAILY = int(os.environ.get("GLOBAL_DAILY_LIMIT", "300"))
MAX_QUESTION = 2000
MAX_HISTORY_TURNS = 6


class ApiError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status, self.message = status, message


def resp(status, body):
    return {"statusCode": status,
            "headers": {"content-type": "application/json", "cache-control": "no-store",
                        "x-content-type-options": "nosniff"},
            "body": json.dumps(body, default=common._default)}


def _count(key: str, limit: int, ttl: int, message: str):
    try:
        jobs.update_item(
            Key={"pk": key}, UpdateExpression="ADD hits :one SET expiresAt = :ttl",
            ConditionExpression="attribute_not_exists(hits) OR hits < :max",
            ExpressionAttributeValues={":one": 1, ":max": limit, ":ttl": int(time.time()) + ttl})
    except ClientError as ex:
        if ex.response["Error"]["Code"] == "ConditionalCheckFailedException":
            raise ApiError(429, message)
        raise


def start_chat(event, user):
    raw = event.get("body") or ""
    if event.get("isBase64Encoded"):
        raw = base64.b64decode(raw).decode("utf-8")
    try:
        data = json.loads(raw)
        question = data["question"].strip()
        previous = data.get("previousJobId")
    except (ValueError, KeyError, AttributeError, TypeError):
        raise ApiError(400, "Send JSON with a 'question' string")
    if not question or len(question) > MAX_QUESTION:
        raise ApiError(400, f"Question must be 1-{MAX_QUESTION} characters")

    # Conversation history is rebuilt server-side from the caller's own earlier job.
    history = []
    if previous:
        prior = jobs.get_item(Key={"pk": f"job#{previous}"}).get("Item")
        if prior and prior.get("sub") == user["sub"] and prior.get("status") == "done":
            history = (prior.get("history", []) + [{"q": prior["question"], "a": prior["answer"][:6000]}])
            history = history[-MAX_HISTORY_TURNS:]

    hour, day = int(time.time() // 3600), int(time.time() // 86400)
    _count(f"rate#{user['sub']}#{hour}", USER_HOURLY, 7200, f"Limit of {USER_HOURLY} questions per hour reached.")
    _count(f"rate#all#{day}", GLOBAL_DAILY, 172800, "The class-wide daily question limit has been reached.")

    job_id = uuid.uuid4().hex
    jobs.put_item(Item={"pk": f"job#{job_id}", "sub": user["sub"], "user": user["username"], "question": question,
                        "history": history, "status": "queued", "expiresAt": int(time.time()) + 7 * 86400})
    lambda_client.invoke(FunctionName=WORKER, InvocationType="Event", Payload=json.dumps({"jobId": job_id}))
    return 202, {"jobId": job_id}


def get_chat(event, user):
    item = jobs.get_item(Key={"pk": f"job#{event['pathParameters']['id']}"}, ConsistentRead=True).get("Item")
    if not item or item.get("sub") != user["sub"]:
        raise ApiError(404, "Not found")
    keys = ("status", "progress", "answer", "reasoning", "reasoningSource", "toolsUsed", "usage", "model", "error")
    return 200, {k: item[k] for k in keys if k in item}


def _json_body(event) -> dict:
    raw = event.get("body") or ""
    if event.get("isBase64Encoded"):
        raw = base64.b64decode(raw).decode("utf-8")
    try:
        data = json.loads(raw)
        assert isinstance(data, dict)
        return data
    except (ValueError, AssertionError):
        raise ApiError(400, "Send a JSON object")


def routing_state():
    state = routing.snapshot()
    state["history"] = routing.history()
    running = jobs.get_item(Key={"pk": "benchmark#running"}).get("Item")
    state["measuring"] = bool(running and running["expiresAt"] > time.time())
    return state


def apply_routing(event, user):
    weights = _json_body(event).get("weights")
    try:
        routing.validate_weights(weights)
    except ValueError as ex:
        raise ApiError(400, str(ex))
    hour = int(time.time() // 3600)
    _count(f"rate#route#{user['sub']}#{hour}", 40, 7200, "Limit of 40 routing changes per hour reached.")
    try:
        result = routing.evaluate_and_apply(weights, user["username"])
    except ValueError as ex:
        raise ApiError(409, str(ex))
    except ClientError as ex:
        if ex.response["Error"]["Code"] == "ConflictException":
            raise ApiError(409, "Someone else is changing the settings right now. Try again.")
        raise
    result["history"] = routing.history()
    return 200, result


def start_benchmark(user):
    """Real model calls cost money, so one run per hour for the whole class."""
    now = int(time.time())
    try:
        jobs.put_item(Item={"pk": "benchmark#cooldown", "expiresAt": now + BENCHMARK_COOLDOWN},
                      ConditionExpression="attribute_not_exists(pk) OR expiresAt < :now",
                      ExpressionAttributeValues={":now": now})
    except ClientError as ex:
        if ex.response["Error"]["Code"] != "ConditionalCheckFailedException":
            raise
        raise ApiError(429, "The models were measured within the last hour. Try again later.")
    jobs.put_item(Item={"pk": "benchmark#running", "expiresAt": now + 900})
    lambda_client.invoke(FunctionName=BENCHMARK, InvocationType="Event", Payload=json.dumps({"apply": True}))
    print(json.dumps({"level": "AUDIT", "msg": "benchmark_started", "by": user["username"]}))
    return 202, {"started": True}


def _int(qs, name, default):
    try:
        return int(qs.get(name, default))
    except ValueError:
        raise ApiError(400, f"{name} must be a number")


def handler(event, _context):
    route = event.get("routeKey", "")
    qs = event.get("queryStringParameters") or {}
    claims = event.get("requestContext", {}).get("authorizer", {}).get("jwt", {}).get("claims", {})
    user = {"sub": claims.get("sub"), "username": claims.get("username")}
    status = 200
    try:
        if route == "GET /api/health":
            body = {"status": "ok", "knowledgeUpdated": common.knowledge()["updated"]}
        elif not user["sub"]:
            raise ApiError(401, "Sign in required")
        elif route == "POST /api/chat":
            status, body = start_chat(event, user)
        elif route == "GET /api/chat/{id}":
            status, body = get_chat(event, user)
        elif route == "GET /api/routing":
            body = routing_state()
        elif route == "POST /api/routing":
            status, body = apply_routing(event, user)
        elif route == "GET /api/benchmark":
            body = routing.load_benchmark() or {}
        elif route == "POST /api/benchmark":
            status, body = start_benchmark(user)
        elif route == "GET /api/knowledge":
            kb = common.knowledge()
            body = {"markdown": kb["text"], "updated": kb["updated"], "version": kb["version"]}
        elif route == "GET /api/sources":
            body = {"sources": [{"id": k, "description": common.SOURCE_DESCRIPTIONS.get(k, k)}
                                for k in common.LOG_GROUPS]}
        elif route == "GET /api/logs":
            source = qs.get("source", "app_api")
            if source not in common.LOG_GROUPS:
                raise ApiError(400, "Unknown log source")
            body = common.search_logs(source, _int(qs, "hours", 24), qs.get("q", ""), _int(qs, "limit", 50))
        elif route == "GET /api/reasoning":
            body = common.llm_reasoning(_int(qs, "hours", 168), _int(qs, "limit", 30), qs.get("purpose", "chat"))
        elif route == "GET /api/audit":
            body = common.audit_events(_int(qs, "limit", 100))
        elif route == "GET /api/inventory":
            body = common.inventory()
        elif route == "GET /api/deployments":
            body = common.deployment_history(_int(qs, "limit", 60))
        else:
            raise ApiError(404, "No such route")
    except ApiError as ex:
        status, body = ex.status, {"message": ex.message}
    except Exception as ex:
        print(json.dumps({"level": "ERROR", "route": route, "error": repr(ex)[:1000]}))
        status, body = 500, {"message": "Unexpected error"}
    print(json.dumps({"level": "INFO", "msg": "request", "route": route, "status": status,
                      "user": user["username"]}))
    return resp(status, body)
