# Cloudflare AI proof of concept

Standalone, stateless TypeScript Worker. The gateway supports this as an optional
chat provider (`CHAT_PROVIDER=cloudflare`); Eggdrop is unchanged.
This phase implements `GET /health` and authenticated `POST /v1/chat` only.
Cloud persistence, shared budgets, retries, and proactive replies are deferred.

## Validate locally

Requires Node.js 22.18 or newer.

```bash
cd cloudflare
npm ci
npm run check
npm test
npm run build
npm run test:runtime
```

`check` generates binding types from `cloudflare.config.ts`. The handler tests mock
inference; the runtime smoke test runs the bundle in workerd with inference disabled.
Neither test sends channel content to Cloudflare or calls a model.

## API contract

Send `Authorization: Bearer <API_TOKEN>` and `Content-Type: application/json`:

```json
{
  "request_id": "unique-request-id",
  "profile": "channel-companion",
  "messages": [{ "role": "user", "content": "What is IRC?" }],
  "max_output_tokens": 120
}
```

The server fixes the model to `@cf/qwen/qwen3-30b-a3b-fp8` and loads personality
from the `SYSTEM_PROMPT` Worker secret. Requests cannot set model names or system messages.
The token grants access to this single profile. Use a random secret of at least
32 characters, stored as the `API_TOKEN` Worker secret; never use the Cloudflare
account API token as the application's bearer token.

Limits: 16 KiB body, 16 messages, 2,000 characters per message, 8,000 total
message characters. The last message must be from the user. Output defaults to
120 tokens and is capped at 300. Replies contain printable ASCII only and are
clipped to 380 characters. The gateway must still enforce its IRC framing limits.

```json
{
  "request_id": "unique-request-id",
  "model": "@cf/qwen/qwen3-30b-a3b-fp8",
  "reply": "...",
  "usage": { "inference_calls": 1, "input_tokens": 50, "output_tokens": 20 }
}
```

Token counts are included only when reported by the model. Reasoning is never
returned. Empty, unsupported, or inline reasoning responses return a generic 502.
`request_id` provides correlation only; stateless requests are not deduplicated.
There is exactly one inference call and no automatic fallback or retry.
Responses are not cached. The application does not log prompts or upstream errors.

## Deployment

The proof of concept is deployed with inference enabled for controlled testing.
Its application bearer token is
stored locally in the gitignored `.dev.vars` file with owner-only permissions and
deployed as the `API_TOKEN` Worker secret. The token is not in this document.
Setting `INFERENCE_ENABLED` to `false` and redeploying stops new inference requests.
The local validation steps above do not deploy resources.

To preserve an existing bot's personality before switching it, run:

```bash
node scripts/prepare-secrets.mjs --bot-name YOUR_BOT_NICK --gateway-dir /path/to/existing/gateway
```

Use the actual production prompt directory, including its optional private
`system-prompt.local.txt`. This renders the exact gateway prompt and nickname
substitution into the ignored, owner-readable `.dev.vars` file, preserving its
existing application token. Upload `SYSTEM_PROMPT` as a Worker secret before
switching the gateway. The original `system-prompt.txt` in this Worker directory
was the generic proof-of-concept seed; it is not the production personality.

This phase has no daily quota enforcement or per-user/channel throttling. It does
not guarantee a $0 bill on a paid account. Plan verification was skipped at the
user's request. Keep the endpoint limited to controlled testing until budget
enforcement and adapter limits are implemented. Workers AI calls consume account
usage, including during local development with a live AI binding.

The connected Cloudflare app and the local `cf` CLI have separate authentication;
this project does not copy credentials between them.

Live smoke checks confirmed health (200), unauthenticated chat rejection (401),
and one authenticated Qwen reply (200; 77 input and 13 output tokens). This is a
connectivity check, not a model quality or latency benchmark. Before gateway
integration, compare short-response quality, latency, reasoning token use, and
actual usage for Qwen and the proposed GLM comparison.

References: [cf configuration](https://developers.cloudflare.com/cf/projects/cloudflare-config/),
[Qwen binding API](https://developers.cloudflare.com/workers-ai/models/qwen3-30b-a3b-fp8/).
