"""End-to-end smoke test against the live deployment.
Usage: python3 tests/smoke_test.py [https://www.awsteach.com]"""
import json, sys, time, urllib.request, urllib.error, uuid

BASE = (sys.argv[1] if len(sys.argv) > 1 else "https://www.awsteach.com").rstrip("/")


def http(method, url, body=None, headers=None):
    req = urllib.request.Request(url, method=method, data=json.dumps(body).encode() if body is not None else None,
                                 headers={"Content-Type": "application/json", "User-Agent": "csg-smoke-test/1.0", **(headers or {})})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")


cfg = http("GET", f"{BASE}/config.json")[1]
IDP = f"https://cognito-idp.{cfg['region']}.amazonaws.com/"


def cognito(action, body):
    return http("POST", IDP, body, {"Content-Type": "application/x-amz-json-1.1",
                                    "X-Amz-Target": f"AWSCognitoIdentityProviderService.{action}"})


def user(role):
    name = f"smoke-{role[:5]}-{uuid.uuid4().hex[:6]}"
    s, b = cognito("SignUp", {"ClientId": cfg["clientId"], "Username": name, "Password": "abcdef",
                              "UserAttributes": [{"Name": "custom:role", "Value": role}]})
    assert s == 200 and b.get("UserConfirmed"), (s, b)
    s, b = cognito("InitiateAuth", {"ClientId": cfg["clientId"], "AuthFlow": "USER_PASSWORD_AUTH",
                                    "AuthParameters": {"USERNAME": name, "PASSWORD": "abcdef"}})
    assert s == 200, (s, b)
    return name, {"Authorization": f"Bearer {b['AuthenticationResult']['AccessToken']}"}


checks = []
def check(label, cond, extra=""):
    checks.append(cond); print(("PASS " if cond else "FAIL ") + label + (f"  [{extra}]" if extra and not cond else ""))

s, b = http("GET", f"{BASE}/api/health"); check("health endpoint", s == 200 and b["status"] == "ok", b)
s, b = http("GET", f"{BASE}/api/rulesets"); check("unauthenticated request rejected (401)", s == 401, s)
s, b = cognito("SignUp", {"ClientId": cfg["clientId"], "Username": f"x-{uuid.uuid4().hex[:6]}", "Password": "abcdef"})
check("sign-up without a role rejected", s == 400, b)

dev_name, dev = user("developer")
adm_name, adm = user("compliance-admin")
s, b = http("GET", f"{BASE}/api/me", headers=dev); check("developer role resolved", b.get("role") == "developer", b)
s, b = http("GET", f"{BASE}/api/me", headers=adm); check("admin role resolved", b.get("role") == "compliance-admin", b)

s, b = http("GET", f"{BASE}/api/rulesets", headers=dev); check("list rulesets", s == 200 and len(b["rulesets"]) >= 3, b)
s, rs = http("GET", f"{BASE}/api/rulesets/builtin-matter-metadata", headers=dev)
s, b = http("POST", f"{BASE}/api/validate", {"rulesetId": "builtin-matter-metadata", "payload": rs["sample"]}, dev)
check("valid sample passes", b.get("status") == "PASS", b)
s, b = http("POST", f"{BASE}/api/validate", {"rulesetId": "builtin-matter-metadata",
           "payload": {"clientId": "12", "classification": "Privileged", "ssn": "123-45-6789"}, "label": "smoke"}, dev)
check("bad payload fails with findings", b.get("status") == "FAIL" and b["counts"]["error"] >= 4, b)
s, b = http("POST", f"{BASE}/api/validate", {"rulesetId": "builtin-retention-hold", "payload": "{not json"}, dev)
check("malformed JSON rejected (400)", s == 400, (s, b))

new_rs = {"name": "Smoke test ruleset", "category": "custom", "description": "temp",
          "rules": [{"id": "S-1", "type": "required", "path": "id", "severity": "error"}], "sample": {"id": 1}}
s, b = http("POST", f"{BASE}/api/rulesets", new_rs, dev); check("developer cannot create ruleset (403)", s == 403, (s, b))
s, b = http("POST", f"{BASE}/api/rulesets", {**new_rs, "rules": [{"id": "S-1", "type": "bogus"}]}, adm)
check("invalid ruleset rejected (422)", s == 422, (s, b))
s, b = http("POST", f"{BASE}/api/rulesets", new_rs, adm); check("admin creates ruleset", s == 201, (s, b))
rid = b.get("rulesetId")
s, b = http("PUT", f"{BASE}/api/rulesets/{rid}", {**new_rs, "description": "edited"}, adm)
check("admin updates ruleset (version 2)", s == 200 and b.get("version") == 2, (s, b))
s, b = http("PUT", f"{BASE}/api/rulesets/{rid}", {**new_rs, "version": 1}, adm)
check("stale edit rejected (409)", s == 409, (s, b))
s, b = http("DELETE", f"{BASE}/api/rulesets/builtin-api-schema", headers=adm); check("built-in is read-only (409)", s == 409, s)
s, b = http("DELETE", f"{BASE}/api/rulesets/{rid}", headers=adm); check("admin deletes ruleset", s == 200, (s, b))

time.sleep(1)
s, b = http("GET", f"{BASE}/api/audit?scope=mine", headers=dev)
acts = [(e["action"], e["outcome"]) for e in b.get("events", [])]
check("developer audit shows own events incl. denial", ("validate", "FAIL") in acts and ("rulesets.create", "DENIED") in acts, acts)
s, b = http("GET", f"{BASE}/api/audit?scope=all", headers=dev); check("developer cannot read org audit (403)", s == 403, s)
s, b = http("GET", f"{BASE}/api/audit?scope=all", headers=adm)
actors = {e["actor"] for e in b.get("events", [])}
check("admin reads org-wide audit", s == 200 and {dev_name, adm_name} <= actors, actors)

with urllib.request.urlopen(urllib.request.Request(f"{BASE}/", headers={"User-Agent": "csg-smoke-test/1.0"}), timeout=20) as r:
    page = r.read().decode()
check("front end served over HTTPS", r.status == 200 and "Clause &amp; Schema Guard" in page)
print(f"\n{sum(checks)}/{len(checks)} checks passed")
sys.exit(0 if all(checks) else 1)
