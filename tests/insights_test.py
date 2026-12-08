"""End-to-end test of Build Insights. Creates one test account and asks the chatbot real questions
(this calls Bedrock and costs a few cents). Usage: python3 tests/insights_test.py"""
import json
import re
import sys
import time
import urllib.error
import urllib.request
import uuid

BASE = "https://insights.awsteach.com"
UA = {"User-Agent": "csg-smoke-test/1.0"}


def http(method, url, body=None, headers=None):
    req = urllib.request.Request(url, method=method, data=json.dumps(body).encode() if body is not None else None,
                                 headers={"Content-Type": "application/json", **UA, **(headers or {})})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        raw = e.read()
        try:
            return e.code, json.loads(raw)
        except ValueError:
            return e.code, {"raw": raw[:200].decode(errors="replace")}


cfg = http("GET", f"{BASE}/config.json")[1]
IDP = f"https://cognito-idp.{cfg['region']}.amazonaws.com/"


def cognito(action, body):
    return http("POST", IDP, body, {"Content-Type": "application/x-amz-json-1.1",
                                    "X-Amz-Target": f"AWSCognitoIdentityProviderService.{action}"})


checks = []


def check(label, cond, extra=""):
    checks.append(bool(cond))
    print(("PASS " if cond else "FAIL ") + label + (f"  [{str(extra)[:300]}]" if not cond else ""))


name = f"smoke-ins-{uuid.uuid4().hex[:6]}"
cognito("SignUp", {"ClientId": cfg["clientId"], "Username": name, "Password": "abcdef",
                   "UserAttributes": [{"Name": "custom:role", "Value": "developer"}]})
s, b = cognito("InitiateAuth", {"ClientId": cfg["clientId"], "AuthFlow": "USER_PASSWORD_AUTH",
                                "AuthParameters": {"USERNAME": name, "PASSWORD": "abcdef"}})
auth = {"Authorization": f"Bearer {b['AuthenticationResult']['AccessToken']}"}

s, b = http("GET", f"{BASE}/api/health")
check("health", s == 200 and b["status"] == "ok", b)
for path in ("/api/knowledge", "/api/logs", "/api/reasoning", "/api/inventory"):
    s, _ = http("GET", BASE + path)
    check(f"{path} requires sign-in", s == 401, s)

s, b = http("GET", f"{BASE}/api/knowledge", headers=auth)
check("knowledge file served", s == 200 and "Clause & Schema Guard" in b["markdown"], b)
s, b = http("GET", f"{BASE}/api/inventory", headers=auth)
check("live inventory", s == 200 and b["totalResources"] > 40, b)
s, b = http("GET", f"{BASE}/api/sources", headers=auth)
sources = [x["id"] for x in b.get("sources", [])]
for source in sources:
    s, b = http("GET", f"{BASE}/api/logs?source={source}&hours=24", headers=auth)
    check(f"logs: {source}", s == 200 and "events" in b, b)
for path in ("/api/audit", "/api/deployments"):
    s, b = http("GET", BASE + path, headers=auth)
    check(f"{path} (developer has full access)", s == 200 and "events" in b, b)


# ---- model routing (puts the original weights back afterwards)
s, state = http("GET", f"{BASE}/api/routing", headers=auth)
check("ranking shows eight models from 4+ vendors", s == 200 and len(state["ranking"]) == 8
      and len({m["vendor"] for m in state["ranking"]}) >= 4, state)
original = state["config"]["weights"]
s, b = http("POST", f"{BASE}/api/routing", {"weights": {"quality": 50, "cost": 30, "latency": 30}}, auth)
check("weights not totalling 100 rejected", s == 400, (s, b))
for weights in ({"quality": 100, "cost": 0, "latency": 0}, {"quality": 0, "cost": 100, "latency": 0},
                {"quality": 0, "cost": 0, "latency": 100}, original):
    s, b = http("POST", f"{BASE}/api/routing", {"weights": weights}, auth)
    top = next((m for m in b.get("ranking", []) if m["eligible"]), {})
    live = next((m for m in b.get("ranking", []) if m["active"]), {})
    check(f"apply {weights}: live={live.get('label')} top={top.get('label')}",
          s == 200 and b["config"]["weights"] == weights and top["score"] - live["score"] <= b["config"]["switchMargin"], b)
    time.sleep(3)
s, b = http("GET", f"{BASE}/api/routing", headers=auth)
check("AppConfig serves the applied weights", b["config"]["weights"] == original, b.get("config"))
live_label = b["activeModel"]["label"]


def ask(question, previous=None):
    s, b = http("POST", f"{BASE}/api/chat", {"question": question, "previousJobId": previous}, auth)
    assert s == 202, (s, b)
    started = time.time()
    while time.time() - started < 240:
        time.sleep(3)
        s, job = http("GET", f"{BASE}/api/chat/{b['jobId']}", headers=auth)
        if job.get("status") in ("done", "error"):
            print(f"\n--- Q: {question}\n    ({time.time() - started:.0f}s, tools={[t['name'] for t in job.get('toolsUsed', [])]}, "
                  f"usage={job.get('usage')})\n{job.get('answer', job.get('error'))[:900]}\n")
            return b["jobId"], job
    return b["jobId"], {"status": "timeout"}


first, job = ask("Which LLM does the original application use, and where does its data come from?")
check("chat answers from knowledge file", job.get("status") == "done" and re.search("no|none|not", job["answer"], re.I), job)
check(f"chat used the live model ({live_label})", job.get("model") == live_label, job.get("model"))
_, job = ask("And how many different AWS resource types are deployed right now? Check live.", first)
check("follow-up uses live inventory", any(t["name"] == "get_live_inventory" for t in job.get("toolsUsed", [])), job)
_, job = ask("Using the logs, what did the original app's audit trail and API logs record most recently?")
check("chat reads logs", job.get("status") == "done" and job.get("toolsUsed"), job)

time.sleep(20)  # CloudWatch ingestion delay
s, b = http("GET", f"{BASE}/api/reasoning?limit=20", headers=auth)
mine = [c for c in b.get("calls", []) if c["user"] == name]
check("every model call logged", len(mine) >= 3, len(mine))
check("reasoning text captured", any(c.get("reasoning") for c in mine), mine[:1])
s, bench = http("GET", f"{BASE}/api/reasoning?purpose=benchmark&limit=50", headers=auth)
check("benchmark and judge calls logged", bool(bench.get("calls")), bench)
blob = json.dumps(b)
check("no tokens or full IPs in reasoning log", "eyJ" not in blob and not re.search(r"\b\d+\.\d+\.\d+\.\d+\b", blob))

print(f"\n{sum(checks)}/{len(checks)} checks passed. Test user: {name}")
sys.exit(0 if all(checks) else 1)
