"""Model routing: preferences live in AWS AppConfig, measurements in DynamoDB."""
from __future__ import annotations

import json
import math
import os
import time
from datetime import datetime, timezone

import boto3
from botocore.exceptions import ClientError

from models import BY_ID, CATALOG, DEFAULT_MODEL_ID, PRICES_AS_OF

APP = os.environ.get("APPCONFIG_APPLICATION", "")
ENV = os.environ.get("APPCONFIG_ENVIRONMENT", "")
PROFILE = os.environ.get("APPCONFIG_PROFILE", "")
STRATEGY = os.environ.get("APPCONFIG_STRATEGY", "")
DIMENSIONS = ("quality", "cost", "latency")
DEFAULTS = {
    "weights": {"quality": 50, "cost": 25, "latency": 25},
    "activeModelId": DEFAULT_MODEL_ID,
    "candidateModelIds": [m["id"] for m in CATALOG],
    "minimumQuality": 6.0,   # average benchmark score (0-10) a model needs to be eligible
    "switchMargin": 0.5,     # points (0-100) the leader must beat the live model by
    "updatedBy": "initial deployment",
    "updatedAt": "",
}

_data = boto3.client("appconfigdata")
_appconfig = boto3.client("appconfig")


def _table():
    return boto3.resource("dynamodb").Table(os.environ["JOBS_TABLE"])


def load_config() -> dict:
    """The configuration currently deployed in AppConfig."""
    token = _data.start_configuration_session(
        ApplicationIdentifier=APP, EnvironmentIdentifier=ENV, ConfigurationProfileIdentifier=PROFILE,
    )["InitialConfigurationToken"]
    body = _data.get_latest_configuration(ConfigurationToken=token)["Configuration"].read()
    return {**DEFAULTS, **(json.loads(body) if body else {})}


def save_config(config: dict, description: str) -> int:
    """Create a new hosted configuration version and deploy it."""
    version = _appconfig.create_hosted_configuration_version(
        ApplicationId=APP, ConfigurationProfileId=PROFILE, ContentType="application/json",
        Content=json.dumps(config, indent=2).encode(), Description=description[:1000])["VersionNumber"]
    for attempt in range(8):
        try:
            _appconfig.start_deployment(ApplicationId=APP, EnvironmentId=ENV, DeploymentStrategyId=STRATEGY,
                                        ConfigurationProfileId=PROFILE, ConfigurationVersion=str(version))
            return version
        except ClientError as ex:  # another deployment is still finishing
            if ex.response["Error"]["Code"] != "ConflictException" or attempt == 7:
                raise
            time.sleep(1.5)
    return version


def load_benchmark() -> dict | None:
    item = _table().get_item(Key={"pk": "benchmark#latest"}, ConsistentRead=True).get("Item")
    return json.loads(item["json"]) if item else None


def rank(config: dict, benchmark: dict | None) -> list[dict]:
    """Score every candidate 0-100 for the configured weights. 1.0 on a dimension = best measured.
    Quality is linear; cost and latency are on a log scale because they differ by multiples."""
    weights = config["weights"]
    measured = (benchmark or {}).get("models", {})
    rows = []
    for model_id in config["candidateModelIds"]:
        model = BY_ID.get(model_id)
        if not model:
            continue
        m = measured.get(model_id, {})
        rows.append({"id": model_id, "label": model["label"], "vendor": model["vendor"],
                     "strengths": model["strengths"], "inputPrice": model["input"], "outputPrice": model["output"],
                     "quality": m.get("quality"), "latencySeconds": m.get("latencySeconds"),
                     "costPerQuestion": m.get("costPerQuestion"), "failures": m.get("failures", 0)})
    usable = [r for r in rows if None not in (r["quality"], r["latencySeconds"], r["costPerQuestion"])]
    if usable:
        q_max = max(r["quality"] for r in usable)
        q_span = max(q_max - min(r["quality"] for r in usable), 2.0)  # don't magnify tiny gaps

        def log_score(value, key):
            low, high = min(r[key] for r in usable), max(r[key] for r in usable)
            return 1.0 if high <= low else (math.log(high) - math.log(value)) / (math.log(high) - math.log(low))

        for r in usable:
            parts = {"quality": max(0.0, 1 - (q_max - r["quality"]) / q_span),
                     "cost": log_score(r["costPerQuestion"], "costPerQuestion"),
                     "latency": log_score(r["latencySeconds"], "latencySeconds")}
            r["parts"] = {k: round(v, 3) for k, v in parts.items()}
            r["score"] = round(sum(weights[k] * parts[k] for k in DIMENSIONS), 1)
            r["eligible"] = r["quality"] >= config["minimumQuality"]
    for r in rows:
        r.setdefault("score", None)
        r.setdefault("eligible", False)
        r["active"] = r["id"] == config["activeModelId"]
    rows.sort(key=lambda r: (not r["eligible"], -(r["score"] or -1), r["costPerQuestion"] or 1e9))
    for i, r in enumerate(rows, 1):
        r["rank"] = i
    return rows


def validate_weights(weights) -> dict:
    if not isinstance(weights, dict) or set(weights) != set(DIMENSIONS):
        raise ValueError("weights must contain quality, cost and latency")
    if any(not isinstance(v, int) or isinstance(v, bool) or not 0 <= v <= 100 for v in weights.values()):
        raise ValueError("each weight must be a whole number from 0 to 100")
    if sum(weights.values()) != 100:
        raise ValueError("weights must add up to 100")
    return {k: weights[k] for k in DIMENSIONS}


def evaluate_and_apply(weights: dict, username: str) -> dict:
    """Save the new weights, rank the models and switch the live model if another one now wins."""
    config = load_config()
    benchmark = load_benchmark()
    if not benchmark:
        raise ValueError("The models have not been measured yet")
    previous = config["activeModelId"]
    config["weights"] = validate_weights(weights)
    ranking = rank(config, benchmark)
    eligible = [r for r in ranking if r["eligible"]]
    current = next((r for r in ranking if r["id"] == previous), None)
    best = eligible[0] if eligible else None
    switched = bool(best and best["id"] != previous and (
        not current or not current["eligible"] or best["score"] - current["score"] > config["switchMargin"]))
    if switched:
        config["activeModelId"] = best["id"]
        reason = f"{best['label']} scores {best['score']} for these weights" + (
            f", ahead of {current['label']} at {current['score']}" if current else "")
    elif best and best["id"] == previous:
        reason = f"{best['label']} is already the live model and still ranks first"
    elif best:
        reason = f"{best['label']} leads by less than {config['switchMargin']} points, so no change"
    else:
        reason = "No model meets the minimum quality score, so no change"
    config["updatedBy"] = username
    config["updatedAt"] = datetime.now(timezone.utc).isoformat()
    version = save_config(config, f"{username}: {config['weights']} -> {config['activeModelId']}")
    change = {"at": config["updatedAt"], "by": username, "weights": config["weights"], "switched": switched,
              "from": BY_ID.get(previous, {}).get("label", previous),
              "to": BY_ID[config["activeModelId"]]["label"], "reason": reason, "configVersion": version}
    _table().put_item(Item={"pk": f"change#{config['updatedAt']}", "kind": "change", "json": json.dumps(change)})
    print(json.dumps({"level": "AUDIT", "msg": "routing_change", **change}))
    return {**snapshot(config, benchmark), "change": change}


def history(limit: int = 15) -> list[dict]:
    items, kwargs = [], {"FilterExpression": "kind = :k", "ExpressionAttributeValues": {":k": "change"}}
    while True:
        page = _table().scan(**kwargs)
        items += page["Items"]
        if "LastEvaluatedKey" not in page:
            break
        kwargs["ExclusiveStartKey"] = page["LastEvaluatedKey"]
    return [json.loads(i["json"]) for i in sorted(items, key=lambda i: i["pk"], reverse=True)[:limit]]


def snapshot(config: dict | None = None, benchmark: dict | None = None) -> dict:
    config = config or load_config()
    benchmark = benchmark or load_benchmark()
    active = BY_ID.get(config["activeModelId"], {})
    return {"config": config, "ranking": rank(config, benchmark), "pricesAsOf": PRICES_AS_OF,
            "activeModel": {"id": config["activeModelId"], "label": active.get("label"), "vendor": active.get("vendor")},
            "measuredAt": (benchmark or {}).get("measuredAt")}
