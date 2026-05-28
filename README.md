# Webhook Delivery Service

**Robust, lightweight async webhook delivery with Bun + SQLite, HMAC signatures, exponential backoff retries, and operator controls.**

A complete, zero-dependency webhook delivery service built entirely with native Bun APIs (`Bun.serve`, `bun:sqlite`, Web Crypto). Designed for reliability, observability, and easy demonstration of retry behavior.

---

## Features

- **Event ingestion** — Simple `POST /events` with type + arbitrary payload
- **Subscriber registration** — Register URLs per event types; secret returned **exactly once**
- **Reliable fan-out delivery** — One event → deliveries created for all matching subscribers
- **Strong signing** — Every outbound request signed with per-subscriber HMAC-SHA256 (Stripe-style headers)
- **Resilient retries** — Up to 8 attempts with exponential backoff + jitter; no automatic circuit breaker (manual replay for isolation)
- **Persistent state** — SQLite (`./data/webhooks.db`) with optimized indices
- **Background worker** — Non-blocking delivery poller with bounded concurrency
- **Full operator API** — Register, list subscribers, list/filter deliveries, inspect, and replay failed deliveries
- **Demo-ready** — Includes `examples/flaky-subscriber.ts` to visually demonstrate retries and backoff
- **Zero runtime dependencies** — Pure Bun + TypeScript

---

## Quick Start

### Prerequisites
- Bun ≥ 1.2 (recommended 1.3+)

### Run the Service

```bash
# Clone and enter the directory
cd webhook-delivery-service

# Start the service (HTTP server + background retry worker)
bun run src/index.ts
```

The service listens on `http://localhost:3000` by default.

### Basic Interaction (curl)

```bash
# 1. Register a subscriber
curl -X POST http://localhost:3000/subscribers \
  -H "Content-Type: application/json" \
  -d '{
    "url": "https://example.com/webhooks",
    "event_types": ["order.created", "user.signup"]
  }'

# 2. Send an event
curl -X POST http://localhost:3000/events \
  -H "Content-Type: application/json" \
  -d '{
    "type": "order.created",
    "payload": { "orderId": 12345, "amount": 99.99 }
  }'

# 3. Check deliveries
curl "http://localhost:3000/deliveries?status=pending&limit=20"
```

---

## The Working Demo (Recommended)

This is the best way to see the full system in action.

### Terminal A – Main Service

```bash
bun run src/index.ts
```

### Terminal B – Flaky Subscriber (for retry demo)

```bash
# Fail the first 2 attempts, then succeed (perfect for seeing backoff)
FAIL_FIRST_N=2 bun run examples/flaky-subscriber.ts
```

### Step-by-Step Walkthrough

1. In Terminal B, note the port (default 4001).

2. Register a subscriber pointing at the flaky server:

```bash
curl -X POST http://localhost:3000/subscribers \
  -H "Content-Type: application/json" \
  -d '{
    "url": "http://localhost:4001/webhook",
    "event_types": ["demo.order"]
  }'
```

   → Note the `secret` returned (shown only this once).

3. Send an event:

```bash
curl -X POST http://localhost:3000/events \
  -H "Content-Type: application/json" \
  -d '{"type": "demo.order", "payload": {"orderId": 999}}'
```

4. Observe:

   - **Main service** logs delivery attempts with increasing backoff delays.
   - **Flaky subscriber** logs:
     - First two attempts → 503 (with signature verification if `RECEIVE_SECRET` is set)
     - Third attempt → 200 success
   - After success, `GET /deliveries?status=delivered` shows the delivery marked complete.

5. Inspect failed deliveries and use the replay endpoint:

```bash
curl "http://localhost:3000/deliveries?status=failed"
curl -X POST http://localhost:3000/deliveries/<id>/replay
```

---

## API Reference

**Base URL:** `http://localhost:3000` (configurable via `PORT`)

All endpoints are unauthenticated JSON APIs.

### Endpoints

| Method | Path                              | Description                              | Status Codes |
|--------|-----------------------------------|------------------------------------------|--------------|
| POST   | `/events`                         | Ingest event, fan-out deliveries         | 202          |
| POST   | `/subscribers`                    | Register subscriber (secret returned once) | 201        |
| GET    | `/subscribers`                    | List all (or `?event_type=foo`)          | 200          |
| GET    | `/deliveries`                     | List with `?status=pending&limit=50&offset=0` | 200     |
| GET    | `/deliveries/:id`                 | Get single delivery                      | 200 / 404    |
| POST   | `/deliveries/:id/replay`          | Reset a non-delivered delivery for retry | 200          |
| GET    | `/health`                         | Health check + DB status                 | 200 / 503    |
| GET    | `/`                               | Service info + endpoint list             | 200          |

### Example Requests

**POST /events**
```json
{ "type": "order.created", "payload": { "orderId": 123 } }
```
Response (202):
```json
{ "ok": true, "scheduled": 2, "eventId": "..." }
```

**POST /subscribers**
```json
{ "url": "https://example.com/hook", "event_types": ["order.created"] }
```
Response (201) — secret shown only once:
```json
{
  "id": "...",
  "url": "https://example.com/hook",
  "event_types": ["order.created"],
  "secret": "base64-secret-here",
  "created_at": "..."
}
```

**POST /deliveries/:id/replay**
Resets `attempts=0`, `status=pending`, `next_attempt_at=now`.

---

## Webhook Signing

Every delivery POST includes these headers:

- `X-Webhook-Id`: delivery ID
- `X-Webhook-Timestamp`: Unix seconds
- `X-Webhook-Signature`: `t=1234567890;v1=<hex-hmac-sha256>`

**Signed content:** `${timestamp}.${JSON.stringify(body)}`

Body shape sent to subscribers:
```json
{
  "id": "delivery-id",
  "type": "order.created",
  "timestamp": "2026-05-28T15:55:22.000Z",
  "payload": { ... original payload ... }
}
```

### Subscriber-Side Verification (TypeScript)

```ts
import { verifySignature } from './path/to/signer';

const ok = await verifySignature(
  req.headers,
  await req.text(),   // raw body string is critical
  yourStoredSecret
);
```

The reference implementation lives in `src/utils/signer.ts`.

---

## Configuration

Environment variables:

| Variable             | Default          | Description                              |
|----------------------|------------------|------------------------------------------|
| `PORT`               | 3000             | HTTP server port                         |
| `RETRY_INTERVAL_MS`  | 1500             | Polling interval for due deliveries      |
| `DB_PATH` (internal) | `./data/webhooks.db` | SQLite database file                |

`MAX_ATTEMPTS` is currently 8 (defined in `src/utils/helpers.ts`).

### Inspecting the Database

```bash
sqlite3 ./data/webhooks.db
.tables
SELECT * FROM deliveries ORDER BY created_at DESC LIMIT 10;
```

---

## Architecture (High Level)

- **Single process** — `Bun.serve` HTTP handler + background async `while(true)` worker loop
- **Non-blocking** — Worker runs independently; bounded concurrency (default 8–10)
- **Persistence** — Two tables (`subscribers`, `deliveries`) with JSON columns and targeted indices
- **Delivery lifecycle** — `pending` → (retries) → `delivered` or `failed`
- **Isolation** — Failures never block healthy deliveries; manual replay only

---

## Development

```bash
bun run dev              # Watch mode
bun run example          # Run the flaky subscriber demo
bun run typecheck        # TypeScript validation
```

The project uses no production runtime dependencies.

---

## Minimal Quick Test (Copy-Paste)

Assuming the service is running on port 3000:

```bash
# Register
curl -s -X POST http://localhost:3000/subscribers \
  -H "Content-Type: application/json" \
  -d '{"url":"https://httpbin.org/post","event_types":["quick.test"]}' | jq

# Send event
curl -s -X POST http://localhost:3000/events \
  -H "Content-Type: application/json" \
  -d '{"type":"quick.test","payload":{"hello":"world"}}' | jq

# Check results
curl -s "http://localhost:3000/deliveries?limit=5" | jq
```

---

## Caveats & Notes

- This is a **demo-grade** implementation (single node, no auth, no rate limiting).
- Secrets are shown only at registration time — store them securely in production.
- No automatic dead-letter or circuit breaking — rely on the replay API and monitoring.
- Suitable for learning, internal tools, or small-to-medium workloads.

---

## License

MIT

---

**Ready to explore retries?** Start both the main service and the flaky subscriber example — the system was built to make retry behavior visible and educational.
