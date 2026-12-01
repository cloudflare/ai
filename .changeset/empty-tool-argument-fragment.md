---
"workers-ai-provider": patch
---

Keep a streamed tool call open when a delta for it has empty arguments. A delta like `{ index: 0, function: { arguments: "" } }` was taken for the null-finalization chunk, so the call ended with empty input (a `tool-error` in `streamText`) and its real arguments arrived after `tool-call`. The finalization chunk is now recognised only when it has no `index`, as in `createAI` from `agents/models/ai-sdk`.
