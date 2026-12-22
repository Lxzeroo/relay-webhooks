# Relay Webhooks

Reliable webhook delivery on Cloudflare Workers and Durable Objects.

## What it does
- Accepts an event and delivers it to your HTTPS endpoint
- Retries failures after 5 s, 30 s, 2 min, 10 min and 1 h (6 attempts in total)
- Signs every message in the Standard Webhooks format (HMAC-SHA256)
- Ignores repeated requests that carry the same `Idempotency-Key`
- Shows every attempt on a live dashboard, with resend
- Includes a test inbox you can take down to watch retries

## How it works
The Worker checks the API key and routes the request to that workspace's Durable Object.
The object stores events in SQLite and uses an alarm to send them and schedule retries.

## Run it
Needs Node.js 22 or later.

```sh
npm ci
npm run check
npm test
npm run dev
```

Open [the local dashboard](http://localhost:8787). Create a workspace, then paste your webhook URL into **Send to** or add and select a test inbox. Relay saves new URLs for reuse. The dashboard refreshes every two seconds and shows workspace-wide counts and the next scheduled retry. Take the inbox down before sending to see the retry schedule, then bring it up to let the next attempt succeed.

Use **Retry now** on a waiting event to bring its next attempt forward. The webhook ID, attempt history, and retry limit carry over to the next attempt.

## Put it live
```sh
npx wrangler login
npm run deploy
```

Deployment creates the SQLite-backed Durable Objects from `wrangler.jsonc`. Use `npm run deploy -- --dry-run` to check packaging locally.

## API
Send `Authorization: Bearer <key>` on everything except creating a workspace.

| Request | Purpose |
|---|---|
| `POST /api/workspaces` | Create a workspace and get a key |
| `POST /api/endpoints` | `{"url": "https://..."}` or `{"inbox": true}` |
| `PATCH /api/endpoints/:id` | Test inbox only: `{"mode": "accept"}` or `"fail"` |
| `POST /api/events` | `{"endpointId", "type", "data"}` |
| `POST /api/events/:id/retry` | Bring a waiting retry forward with `{"scheduledAt": next_at}` from the event status |
| `POST /api/events/:id/resend` | Send again |
| `GET /api/state` | Workspace-wide delivery counts, next retry, endpoints, and the latest 50 events with their attempts |

Receivers can check signatures with the code in `examples/Verify.java`.

## Limits and trade-offs
- Delivery is at least once. Receivers should ignore a `webhook-id` they have already processed.
- Events are not guaranteed to arrive in order.
- Workspaces and their data are deleted after 7 days.
- Each workspace can create 30 events per minute, store 500 events, and register 5 endpoints. Event data is limited to 16,000 UTF-8 bytes.
- URL checks block IP addresses and local names, but do not resolve DNS.
- Signing secrets are stored unencrypted by the app, so this is a demo, not a place for sensitive data.
