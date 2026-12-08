"""Benchmark questions and reference answers. Deliberately left OUT of projectknowledge.md so the
models under test can't read the answers; students can see them on the Model routing page."""

QUESTIONS = [
    {"id": "no-llm",
     "question": "Does the original application use an LLM? What performs the validation?",
     "reference": "No LLM. Validation is done by a deterministic Python rule engine (lambda/api/engine.py)."},
    {"id": "sign-up",
     "question": "What are the password rules, and is an email address or MFA required to register?",
     "reference": "Minimum 6 characters with no complexity rules. No email, no verification and no MFA."},
    {"id": "rbac",
     "question": "A user with the developer role sends POST /api/rulesets. What happens, with which HTTP status, "
                 "and is it recorded anywhere?",
     "reference": "Rejected with HTTP 403 because compliance-admin is required, and the attempt is written to the "
                  "audit trail with outcome DENIED."},
    {"id": "rules",
     "question": "Using the Retention & Legal Hold ruleset, which rule IDs fail for this payload, and with what "
                 'severity? {"policyId":"RET-1","recordClass":"Litigation","retentionYears":3,'
                 '"trigger":"matter-close","disposition":"destroy","legalHold":{"active":true}}',
     "reference": "Exactly four: RT-006 (error), RT-007 (error), RT-008 (warning), RT-009 (warning). "
                  "No other rule fails. Overall result FAIL."},
    {"id": "iam",
     "question": "What can the original application's API Lambda do to the audit table, and does that make the "
                 "audit trail impossible to alter?",
     "reference": "Only PutItem and Query (add and read), no update or delete. It is not impossible to alter: an "
                  "AWS account administrator can still change or delete records."},
    {"id": "secret",
     "question": "What API key does the chatbot use to call Bedrock?",
     "reference": "None. There are no API keys; the Lambda's IAM role authorizes the Bedrock call."},
    {"id": "tool",
     "question": "Using the live inventory tool, how many resources are in the ClauseSchemaGuard stack right now "
                 "(not the Insights stack)?",
     "reference": "{live_resource_count} resources.", "requiresTool": "get_live_inventory"},
]
