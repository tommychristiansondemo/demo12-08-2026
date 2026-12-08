# AWS class demo (Clause & Schema Guard + Build Insights)

Two CDK stacks in us-east-1: `ClauseSchemaGuard` (www.awsteach.com) and `ClauseSchemaGuardInsights`
(insights.awsteach.com). The instructor requires that Build Insights stays current with everything deployed.

After adding or changing any functionality:

1. Update `knowledge/overview.md` (components, data sources, LLM use, limitations, history). Students can read it,
   so no names, contact details or secrets.
2. Add new log groups to `logSources` / `sources` in the stacks and to `SOURCE_DESCRIPTIONS` in
   `insights/api/common.py`. Add new source folders to `SOURCES` in `scripts/publish_knowledge.py`, and new stacks
   to its `STACKS`.
3. Any new LLM call must go through `insights/api/llm.py` and log with `common.log_llm`.
   Changing the candidate models means updating `insights/api/models.py` (with current prices), `MODEL_IDS` in
   `lib/insights-stack.ts` and the AppConfig `candidateModelIds`, then `python3 scripts/seed_routing.py --measure`.
4. Deploy with `npm run deploy` (not bare `cdk deploy`) so `projectknowledge.md` is republished.
5. Test with `python3 tests/smoke_test.py` and `python3 tests/insights_test.py`; delete the `smoke-*` users after.
