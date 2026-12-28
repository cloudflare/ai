---
"workers-ai-provider": patch
"ai-search-provider": patch
"@cloudflare/tanstack-ai": patch
---

Avoid logging raw SSE event payloads in `console.warn` when JSON parsing fails, logging only the payload length and error type instead.