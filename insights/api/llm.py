"""One code path for every vendor, using the Bedrock Converse API."""
from __future__ import annotations

import re
import time

import boto3
from botocore.config import Config

from models import BY_ID

_runtime = boto3.client("bedrock-runtime", config=Config(
    read_timeout=150, retries={"max_attempts": 5, "mode": "adaptive"}, max_pool_connections=20))

SELF_EXPLAIN = ("To use a tool, use the tool interface, never plain text. When you write your final answer (never when "
                "calling a tool), end it with a short note inside <explanation></explanation> tags saying what you relied "
                "on and why.")
_LEAKED_TOOL_MARKUP = re.compile(r"<[｜|]DSML[｜|].*", re.S)  # DeepSeek sometimes echoes its tool syntax
_TAGGED = re.compile(r"<(explanation|reasoning|thinking)>(.*?)(?:</\1>|$)", re.S)

_CITATION_MARKS = re.compile(r"【[^】]*†[^】]*】")  # gpt-oss citation syntax

def converse(model_id: str, system_text: str, cached_text: str | None, messages: list, tools: list | None = None,
             max_tokens: int = 4000) -> dict:
    model = BY_ID[model_id]
    system = [{"text": system_text}]
    if cached_text:
        system.append({"text": cached_text})
        if model["cache"]:
            system.append({"cachePoint": {"type": "default"}})
    extra = {}
    if model["reasoning"] == "adaptive":
        extra = {"thinking": {"type": "adaptive", "display": "summarized"}, "output_config": {"effort": "high"}}
        max_tokens = max(max_tokens, 8000)
    elif model["reasoning"] == "budget":
        extra = {"thinking": {"type": "enabled", "budget_tokens": 1500}}
    elif model["reasoning"] == "self":
        system.append({"text": SELF_EXPLAIN})
    request = {"modelId": model_id, "system": system, "messages": messages,
               "inferenceConfig": {"maxTokens": max_tokens}}
    if tools:
        request["toolConfig"] = {"tools": [{"toolSpec": {
            "name": t["name"], "description": t["description"], "inputSchema": {"json": t["input_schema"]}}}
            for t in tools]}
    if extra:
        request["additionalModelRequestFields"] = extra

    started = time.perf_counter()
    response = _runtime.converse(**request)
    latency = int((time.perf_counter() - started) * 1000)

    message = response["output"]["message"]
    native = "\n".join(c["reasoningContent"].get("reasoningText", {}).get("text", "")
                       for c in message["content"] if "reasoningContent" in c).strip()
    text = "".join(c.get("text", "") for c in message["content"])
    tagged = "\n".join(m.group(2).strip() for m in _TAGGED.finditer(text)).strip()
    text = _CITATION_MARKS.sub("", _LEAKED_TOOL_MARKUP.sub("", _TAGGED.sub("", text))).strip()
    reasoning, source = (native, "native") if native else (tagged, "self-reported") if tagged else ("", "none")
    usage = response.get("usage", {})
    return {
        "message": message, "text": text, "reasoning": reasoning, "reasoningSource": source,
        "toolCalls": [c["toolUse"] for c in message["content"] if "toolUse" in c],
        "stopReason": response.get("stopReason"), "latencyMs": latency,
        "usage": {"inputTokens": usage.get("inputTokens", 0), "outputTokens": usage.get("outputTokens", 0),
                  "cacheReadTokens": usage.get("cacheReadInputTokens", 0),
                  "cacheWriteTokens": usage.get("cacheWriteInputTokens", 0)},
    }
