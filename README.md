# Clause & Schema Guard

A compliance validation service for developers working on a legal document management platform.
Developers paste **matter/document metadata**, **retention & legal hold policies** or **OpenAPI documents**
and validate them against declarative compliance rulesets. Every action is written to an audit trail.

Live at **https://www.awsteach.com** (us-east-1).

## Roles

| Role | Can do |
|---|---|
| `developer` | Run validations, view rulesets, view **own** audit history |
| `compliance-admin` | Everything a developer can do, plus create/clone/edit/delete custom rulesets and view the **organization-wide** audit trail |

Anyone can self-register from the sign-in page: pick a username, a password of at least 6 characters and a role.
No email, verification or MFA (demo environment). Register as many accounts as you like to try both roles.

## Architecture

```
Browser ──HTTPS──▶ Route 53 (www.awsteach.com, A/AAAA alias)
                      │
                      ▼
               CloudFront + ACM cert (TLS 1.2+) + WAF (rate limit, IP reputation, OWASP common, bad inputs)
               security headers (CSP, HSTS, X-Frame-Options DENY, nosniff, referrer policy)
                 │ /*                         │ /api/*
                 ▼                            ▼
       S3 (private, OAC, SSE, TLS-only)   API Gateway HTTP API ($default stage throttling 50 rps / burst 100,
                                          JSON access logs, Cognito JWT authorizer on every route but /api/health)
                                              │
                                              ▼
                                       Lambda (Python 3.13, arm64, X-Ray, structured JSON logs)
                                         │                     │
                                         ▼                     ▼
                            DynamoDB Rulesets (CRUD)   DynamoDB Audit (append + query only, TTL 90 days, PITR)

Cognito user pool ─ Pre sign-up trigger (auto-confirm, role required)
                  └ Post confirmation trigger (adds user to the `developer` / `compliance-admin` group)
```

The API authorizes on **Cognito group membership** carried in the access token. The role is chosen at sign-up,
stored as an immutable custom attribute, and mapped to a group by the post-confirmation trigger.

## Enterprise controls

- **AuthN/AuthZ**: Cognito JWTs validated at API Gateway; RBAC enforced server-side per route; denied attempts are audited.
- **Least privilege IAM**: the API role can CRUD rulesets but can only `PutItem`/`Query` the audit table (no update or delete).
  The trigger role can only `AdminAddUserToGroup`.
- **Input validation**: 64 KB body limit, JSON parsing with line-numbered errors, schema validation of admin-authored rulesets
  (rule types, regex compilation, duplicates), optimistic locking on updates (`version`), and built-in rulesets are read-only.
- **Rate limiting**: WAF per-IP rate rule (2,000 requests per 5 minutes) and API Gateway stage throttling.
- **Audit**: who, role, action, outcome, ruleset, finding counts, failed rule IDs, request ID, source IP and user agent.
  Raw payloads are never stored.
- **Health check**: `GET /api/health` (unauthenticated) checks DynamoDB connectivity.
- **Observability**: JSON logs (30-day retention), API access logs, X-Ray tracing, CloudWatch alarms on Lambda errors and API 5xx.
- **Data protection**: encryption at rest everywhere, TLS only, private bucket with Origin Access Control, PITR on tables.

## Rule language

Rules are JSON objects: `id`, `name`, `type`, `path` (dotted path, `*` wildcard), `severity` (`error|warning|info`),
optional `remediation` and `when: {"path": "...", "equals": value}` precondition.
Types: `required`, `forbidden`, `type`, `pattern`, `enum`, `range`, `length`, `equals`, `notEquals`, `keyPattern`.
When a rule's `when` condition holds, its target field becomes required.

## Operate

```bash
npm install
npx cdk deploy                               # deploy / update
python3 tests/smoke_test.py                  # 20 end-to-end checks against the live site
npx cdk destroy                              # tear everything down (tables and bucket are set to DESTROY)
```
