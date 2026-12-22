---
"@cloudflare/tanstack-ai": patch
---

Fix corrupted output from the image and text-to-speech adapters in REST and AI Gateway modes for models that return base64 inside JSON, such as `@cf/black-forest-labs/flux-1-schnell`. The whole JSON body was returned as the image or audio.
