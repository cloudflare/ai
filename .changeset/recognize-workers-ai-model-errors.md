---
"workers-ai-provider": patch
"@cloudflare/tanstack-ai": patch
---

Recognize the documented Workers AI binding errors for models requiring the Workers Paid plan (5035, HTTP 403) and deprecated models (5028, HTTP 410). Preserve their HTTP status and internal code without treating them as transient failures.
