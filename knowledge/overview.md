# Project knowledge: AWS class demo

This file describes everything deployed for the class. The Build Insights chatbot reads it to answer questions.
It has three parts: this hand-written description, a resource inventory read from AWS when the file was
published, and the complete source code.

## At a glance

| | Original application | Build Insights |
|---|---|---|
| Name | Clause & Schema Guard | Build Insights |
| URL | https://www.awsteach.com | https://insights.awsteach.com |
| Purpose | Validate legal metadata, retention / legal hold rules and API schemas | Explain the deployment, show logs and LLM reasoning |
| CloudFormation stack | ClauseSchemaGuard | ClauseSchemaGuardInsights |
| Region | us-east-1 | us-east-1 (model inference may run in other US regions, see "LLM use") |
| LLM at runtime | **None** | One of eight models on Amazon Bedrock, switchable live |

## LLM use

- **The original application does not call any LLM.** Validation is a deterministic Python rule engine
  (`lambda/api/engine.py`). So there are no prompts or reasoning logs for the original application.
- **The Build Insights chatbot uses whichever model AWS AppConfig currently names** (call the
  `get_model_routing` tool to find out which one is live). It started as Claude Sonnet 4.6.
- All models are called through the **Bedrock Converse API** with boto3 (`insights/api/llm.py`), so switching
  vendors is a configuration change with no code change or redeployment.
- IDs beginning `us.` are cross-region inference profiles: the request is made in us-east-1 and Bedrock may
  process it in other US regions. The other IDs run in us-east-1.
- At most 6 model calls per question. Prompt caching of this file is used for the Claude and Nova models.
- The benchmark also calls the models, and Claude Opus 4.6 is the judge that grades benchmark answers.
- **No API keys exist.** Lambda IAM roles authorize `bedrock:InvokeModel` for the eight listed models only.
- The coding assistant that designed and deployed everything was **Claude Code**: Claude Opus 5.5 built the
  original application and Claude Sonnet 5.5 built Build Insights. Those were development-time sessions, not part
  of either running application, and their prompts and reasoning are not in these logs.
- The account does not have access to some newer models (for example recent Claude, GPT and Grok versions
  returned "not available for this account"), so they are not among the candidates.

## Model routing (choose the LLM)

The **Model routing** tab of Build Insights (also linked as "Choose the LLM" on the main app) has three sliders
for quality, cost and latency that always total 100%. "Evaluate & apply" stores them in AppConfig, ranks the
eight models and switches the live chatbot model if a different one now scores best. Any signed-in user can do
this, and it changes the model for everyone.

| Model | Vendor | Strength |
|---|---|---|
| Claude Opus 4.6 | Anthropic | Deepest reasoning and coding |
| Claude Sonnet 4.6 | Anthropic | Strong all-rounder with reliable tool use |
| Claude Haiku 4.5 | Anthropic | Fast, capable small model |
| Amazon Nova 2 Lite | Amazon | Low cost, very long context |
| Llama 4 Maverick | Meta | Open-weight, quick and inexpensive |
| Mistral Large 3 | Mistral AI | Large open-weight, multilingual |
| gpt-oss-120b | OpenAI | Open-weight reasoning at very low cost |
| DeepSeek V3.2 | DeepSeek | Reasoning and code for the price |

The strengths column is a general description. The ranking uses only measurements and prices.

- **AppConfig:** application `build-insights`, environment `demo`, hosted profile `model-routing`, an immediate
  deployment strategy and a JSON Schema validator. Parameters: `weights` (initially quality 50, cost 25,
  latency 25), `activeModelId`, `candidateModelIds`, `minimumQuality` (6), `switchMargin` (0.5), `updatedBy`,
  `updatedAt`.
- **Quality:** every model answers the same seven questions about this project, with the same knowledge file and
  tools as the live chatbot. Claude Opus 4.6 grades each answer 0-10 against a reference answer without being told
  which model wrote it. Quality is the average. The reference answers are deliberately not in this file (the
  models under test read it); users can see them on the Model routing tab.
- **Latency:** median seconds per benchmark question, including tool calls.
- **Cost:** average benchmark tokens multiplied by us-east-1 list prices, ignoring caching discounts.
- **Score (0-100):** sum of weight x position, where 1 is the best measured value and 0 the worst. Quality is
  linear (gaps under 2 points are not stretched to the full range); cost and latency are on a log scale.
- The model switches only if the leader is eligible and beats the live model by more than `switchMargin`.
- Re-measuring is limited to once an hour for the whole class and costs a few dollars.
- **Caveats:** seven questions is a small sample, latency varies run to run, and the judge is an Anthropic model
  grading some Anthropic answers. This demonstrates the mechanism; it is not a general ranking of these models.

## Reasoning and log access

- Every model call writes one `llm_call` JSON record to the chatbot's CloudWatch log group: user, question,
  new input for that call (including previews of tool results), the model's reasoning summary, tool calls,
  answer, stop reason, latency and token counts.
- Each record says where its reasoning came from. `native`: the model returned it (a summary for Claude, not a
  raw chain of thought). `self-reported`: models without a reasoning channel are asked to end their answer with an
  explanation, which is their own account and not a trace of how they computed it. `none`: nothing was returned
  (common on the calls that only request a tool).
- Chatbot calls and benchmark/judge calls are in separate log groups, both viewable.
- Records are redacted before they are written: tokens, AWS keys, email addresses, and the last part of IP addresses.
- **Every signed-in user, in either role, can see all logs, all reasoning records (including other users'
  questions), the full audit trail and the resource inventory.** This is intentional for the demo.
- Log groups keep 30 days. The audit table and this stack's chat jobs expire after 90 and 7 days.
- The original app's own audit screen still limits developers to their own events; Build Insights deliberately
  shows everything.
- Not enabled: Bedrock account-level model invocation logging, WAF logging, CloudFront access logs.

## Original application: Clause & Schema Guard

### What it does
A signed-in user picks a ruleset, pastes a JSON document and gets PASS / WARN / FAIL with findings and
suggested fixes. Compliance admins can also create, clone, edit and delete custom rulesets.

### Where its data comes from
- **Built-in rulesets** (Matter Metadata Standard, Retention & Legal Hold Policy, Public API Schema Guidelines)
  and their sample payloads were **written by the AI coding assistant** and are stored in code
  (`lambda/api/builtin_rules.py`). They are illustrative examples, not any company's real compliance policy and
  not legal advice.
- **Custom rulesets** are typed in by users and stored in the DynamoDB rulesets table.
- **Payloads** being validated are pasted by users and are **never stored**.
- **Audit records** are generated by the application and stored in the DynamoDB audit table.
- There are no external datasets, third-party APIs or web data.

### Request flow
Route 53 -> CloudFront (ACM certificate, AWS WAF, security headers) -> private S3 bucket for static files, or
`/api/*` -> API Gateway HTTP API (Cognito JWT authorizer, throttling) -> Python 3.13 arm64 Lambda -> DynamoDB.

### Authentication and roles
- Cognito user pool with self sign-up, username only. No email, no verification, no MFA.
- Password: 6 characters minimum, no complexity rules (Cognito's lowest allowed policy).
- The user picks `developer` or `compliance-admin` at sign-up. A pre sign-up Lambda auto-confirms; a post
  confirmation Lambda adds the user to the matching Cognito group; the API authorizes on the group.
- There are no shared or sample accounts. Anyone can register as many accounts as they like.

## Build Insights application

### Components (all separate from the original app)
- Static front end in its own private S3 bucket, behind its own CloudFront distribution and certificate.
- A second S3 bucket holding `projectknowledge.md` (versioned, private).
- `InsightsApiFn` Lambda: all dynamic content (chat jobs, logs, reasoning, audit, inventory, knowledge file).
- `ModelBenchmarkFn` Lambda: measures the eight models and grades the answers.
- AWS AppConfig resources holding the routing parameters.
- `ChatWorkerFn` Lambda: calls Bedrock and runs tools. It is invoked asynchronously because an answer can take
  longer than API Gateway's 30 second limit; the browser polls for the result.
- A DynamoDB table for chat jobs, rate limit counters, benchmark results and the routing change history.
- Its own API Gateway HTTP API. It **shares** the original app's Cognito user pool and WAF web ACL.

### Chatbot tools (read-only)
`search_logs`, `get_llm_reasoning`, `get_audit_events`, `get_live_inventory`, `get_model_routing`,
`get_deployment_history`.

### Single sign-on
The link on the original app opens Build Insights in a new tab. The new tab asks the opener for the current
session with `postMessage`, and each side checks the other's origin. Visiting the URL directly shows a sign-in
form that takes the same accounts.

### Limits
30 questions per user per hour and 300 per day for everyone combined; 2,000 characters per question; up to
6 earlier turns of conversation, rebuilt on the server.

## Security controls

- HTTPS only, TLS 1.2+, CSP, HSTS, frame blocking, private buckets with Origin Access Control.
- AWS WAF: per-IP rate limit (2,000 requests / 5 minutes), IP reputation list, common rule set, known bad inputs.
- API Gateway throttling (original 50 rps, Build Insights 20 rps).
- Least-privilege IAM: the original API role can only add to and query the audit table. Build Insights roles can
  only read the listed log groups, the two stacks and the audit table.
- Input validation, optimistic locking on ruleset edits (a stale save gets HTTP 409), no secrets or API keys
  anywhere in code or browser.

## Known limitations (demo choices and gaps)

- Anyone on the internet who finds the site can register, choose either role, and use the chatbot (which costs
  money per question). The rate limits are the only protection.
- Roles are self-selected, so role separation demonstrates the mechanism, not real access control.
- The API Gateway default endpoints are reachable directly, which bypasses WAF (JWT checks and throttling still apply).
- The audit trail cannot be changed by the application, but an AWS account administrator can change it. (The
  coding assistant deleted its own test records after the first smoke test.) The sign-in page's
  "tamper-resistant" wording should be read in that sense only.
- CloudWatch alarms exist but notify nobody.
- Login tokens are kept in the browser's sessionStorage.
- The original app's API logs and audit table hold full source IP addresses; Build Insights masks them when
  displaying, and the original app's admin audit screen shows them in full.

## Design and deployment history

1. **Requirements from the instructor:** deploy with the AWS credentials on the machine, everything in us-east-1,
   front end at www.awsteach.com, Cognito for multiple user types, students register themselves as often as they
   like, no email or MFA, minimal password rules.
2. **Application brief** (drafted during class with a student's AI assistant; company name removed here):
   "Design and deploy a production-ready full-stack web application called Clause & Schema Guard for developers at
   a legal document management company to validate legal/matter metadata payloads, retention/hold rules, and API
   schemas against compliance rules with audit history. Requirements: web frontend and backend API with user
   sign-in, role-based access (developer vs. compliance admin), structured audit logs, input validation, rate
   limiting, health checks, least-privilege IAM roles; AWS CDK infrastructure as code; HTTPS and Route 53 for
   www.awsteach.com."
3. **First deployment:** the pre-existing Route 53 zone had no www record. CDK was bootstrapped in us-east-1
   (this created the CDKToolkit stack). 19 of 19 end-to-end checks passed after a bug in the test script itself
   was fixed.
4. **Second request:** a separate application to give students insight into the deployment, with static files in
   S3, dynamic content from Lambda, this knowledge file, a Bedrock chatbot, access to AWS logs and LLM reasoning,
   a link from the main page, and no separate credentials or exposed API keys.

5. **Third request:** demonstrate Bedrock's flexibility by switching LLMs: eight models from at least four
   vendors, quality/cost/latency weights in AppConfig (50/25/25), sliders for students, evaluation on demand,
   live switching and a ranking. The chatbot moved from the Anthropic SDK to the Converse API.

## Deploying and updating

`npm run deploy` deploys both stacks, republishes this file and, the first time, seeds AppConfig and measures
the models. The CDK-generated `Custom::*` resources and extra Lambda functions in the inventory are
CDK helpers that upload front-end files and empty buckets on deletion.
