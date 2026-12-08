"""The eight candidate models. Prices are USD per million tokens, on-demand, us-east-1,
from the AWS Price List API on 2026-12-08 (Claude: regional cross-region inference rates)."""

PRICES_AS_OF = "2026-12-08"

# reasoning: how reasoning is obtained for the log.
#   "adaptive" / "budget" = Claude extended thinking (native), "native" = model returns it unasked,
#   "self" = model gives no reasoning channel, so it is asked to explain itself.
# cache: supports Converse prompt caching on the system prompt.
CATALOG = [
    {"id": "us.anthropic.claude-opus-4-6-v1", "label": "Claude Opus 4.6", "vendor": "Anthropic",
     "strengths": "Deepest reasoning and coding; highest price", "input": 5.50, "output": 27.50,
     "reasoning": "adaptive", "cache": True},
    {"id": "us.anthropic.claude-sonnet-4-6", "label": "Claude Sonnet 4.6", "vendor": "Anthropic",
     "strengths": "Strong all-rounder with reliable tool use", "input": 3.30, "output": 16.50,
     "reasoning": "adaptive", "cache": True},
    {"id": "us.anthropic.claude-haiku-4-5-20251001-v1:0", "label": "Claude Haiku 4.5", "vendor": "Anthropic",
     "strengths": "Fast, capable small model", "input": 1.10, "output": 5.50,
     "reasoning": "budget", "cache": True},
    {"id": "us.amazon.nova-2-lite-v1:0", "label": "Amazon Nova 2 Lite", "vendor": "Amazon",
     "strengths": "Low-cost AWS model with a very long context window", "input": 0.33, "output": 2.75,
     "reasoning": "self", "cache": True},
    {"id": "us.meta.llama4-maverick-17b-instruct-v1:0", "label": "Llama 4 Maverick", "vendor": "Meta",
     "strengths": "Open-weight, quick and inexpensive", "input": 0.24, "output": 0.97,
     "reasoning": "self", "cache": False},
    {"id": "mistral.mistral-large-3-675b-instruct", "label": "Mistral Large 3", "vendor": "Mistral AI",
     "strengths": "Large open-weight model, multilingual", "input": 0.50, "output": 1.50,
     "reasoning": "self", "cache": False},
    {"id": "openai.gpt-oss-120b-1:0", "label": "gpt-oss-120b", "vendor": "OpenAI",
     "strengths": "Open-weight reasoning model at very low cost", "input": 0.15, "output": 0.60,
     "reasoning": "native", "cache": False},
    {"id": "deepseek.v3.2", "label": "DeepSeek V3.2", "vendor": "DeepSeek",
     "strengths": "Strong at reasoning and code for the price", "input": 0.62, "output": 1.85,
     "reasoning": "self", "cache": False},
]
BY_ID = {m["id"]: m for m in CATALOG}
DEFAULT_MODEL_ID = "us.anthropic.claude-sonnet-4-6"
JUDGE_MODEL_ID = "us.anthropic.claude-opus-4-6-v1"
