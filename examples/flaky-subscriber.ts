// Flaky Webhook Subscriber - Demonstration Server
// Purpose: Showcase retry + backoff + signing behavior of the main webhook delivery service.
//
// Run standalone:
//   bun run examples/flaky-subscriber.ts
//
// Recommended demo flow:
//   1. bun run src/index.ts
//   2. bun run examples/flaky-subscriber.ts   (or with env vars)
//   3. Register subscriber pointing at this server
//   4. POST events
//   5. Watch main service retry logs + this server's failure/success logs

import { verifySignature } from '../src/utils/signer';

const PORT = +(process.env.FLAKY_PORT || 4001);
const PATH = process.env.FLAKY_PATH || '/webhook';

// Failure behavior configuration
const FAIL_FIRST_N = +(process.env.FAIL_FIRST_N || 0);     // First N deliveries will fail (then permanent success)
const FAIL_RATE = +(process.env.FAIL_RATE || 0);           // 0.0 - 1.0 probability of random failure (after FAIL_FIRST_N)
const FAIL_STATUS = +(process.env.FAIL_STATUS || 503);     // HTTP status to return on failure
const RECEIVE_SECRET = process.env.RECEIVE_SECRET || '';   // If set, will verify incoming signatures

// Stats
let received = 0;
let succeeded = 0;
let failed = 0;
let verifiedOk = 0;
let verifiedFail = 0;

console.log(`
╔══════════════════════════════════════════════════════════════════════════════╗
║  FLAKY WEBHOOK SUBSCRIBER  (Retry Behavior Demo)                             ║
╠══════════════════════════════════════════════════════════════════════════════╣
║  Listening on: http://localhost:${PORT}${PATH}                                         ║
║                                                                              ║
║  Config:                                                                     ║
║    FAIL_FIRST_N=${FAIL_FIRST_N}   (first N requests always fail)                      ║
║    FAIL_RATE=${FAIL_RATE}     (probabilistic failure after first N)                  ║
║    FAIL_STATUS=${FAIL_STATUS}                                                      ║
║    RECEIVE_SECRET=${RECEIVE_SECRET ? '**** (verification ENABLED)' : '(not set - verification disabled)'} ║
║                                                                              ║
║  Demo instructions:                                                          ║
║    1. Start main service:   bun run src/index.ts                             ║
║    2. Register subscriber:                                                   ║
║       curl -X POST http://localhost:3000/subscribers \\                      ║
║            -H "Content-Type: application/json" \\                            ║
║            -d '{"url":"http://localhost:${PORT}${PATH}","event_types":["demo.order"]}' ║
║    3. Send event:                                                            ║
║       curl -X POST http://localhost:3000/events \\                           ║
║            -H "Content-Type: application/json" \\                            ║
║            -d '{"type":"demo.order","payload":{"orderId":123}}'              ║
║    4. Watch both consoles for retries + signature verification + backoff     ║
║                                                                              ║
║  Endpoints:  POST ${PATH}  |  GET /stats  |  GET /health                     ║
╚══════════════════════════════════════════════════════════════════════════════╝
`);

const server = Bun.serve({
  port: PORT,
  async fetch(req: Request) {
    const url = new URL(req.url);
    const method = req.method;

    // Health
    if (method === 'GET' && url.pathname === '/health') {
      return new Response(JSON.stringify({ status: 'ok', flaky: true }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // Stats
    if (method === 'GET' && url.pathname === '/stats') {
      return new Response(
        JSON.stringify({
          received,
          succeeded,
          failed,
          verifiedOk,
          verifiedFail,
          config: { FAIL_FIRST_N, FAIL_RATE, FAIL_STATUS, RECEIVE_SECRET: !!RECEIVE_SECRET },
        }),
        { headers: { 'Content-Type': 'application/json' } }
      );
    }

    // Main webhook endpoint
    if (method === 'POST' && url.pathname === PATH) {
      received++;

      const bodyText = await req.text();
      let body: any = {};
      try {
        body = JSON.parse(bodyText);
      } catch {}

      const headers: Record<string, string> = {};
      req.headers.forEach((v, k) => (headers[k] = v));

      const attemptNum = received; // simple global attempt counter for demo

      // Signature verification (if secret provided)
      let sigStatus = 'NO_SECRET';
      if (RECEIVE_SECRET) {
        try {
          const ok = await verifySignature(headers, bodyText, RECEIVE_SECRET);
          if (ok) {
            sigStatus = 'VERIFIED_OK';
            verifiedOk++;
          } else {
            sigStatus = 'VERIFIED_FAIL';
            verifiedFail++;
          }
        } catch (e) {
          sigStatus = 'VERIFY_ERROR';
        }
      }

      // Decide whether to fail this request
      const inForcedFailWindow = FAIL_FIRST_N > 0 && received <= FAIL_FIRST_N;
      const randomFail = FAIL_RATE > 0 && Math.random() < FAIL_RATE;
      const shouldFail = inForcedFailWindow || randomFail;

      const id = headers['x-webhook-id'] || body.id || 'unknown';
      const type = body.type || 'unknown';

      if (shouldFail) {
        failed++;
        console.log(
          `[Flaky] attempt#${attemptNum} id=${id} type=${type} sig=${sigStatus} → FAILING (returning ${FAIL_STATUS})`
        );

        return new Response(
          JSON.stringify({
            flaky: true,
            error: 'Simulated failure for retry demo',
            attempt: attemptNum,
            retry_after: 'soon',
          }),
          {
            status: FAIL_STATUS,
            headers: {
              'Content-Type': 'application/json',
              'X-Received-Attempt': String(attemptNum),
            },
          }
        );
      }

      // Success path
      succeeded++;
      console.log(
        `[Flaky] attempt#${attemptNum} id=${id} type=${type} sig=${sigStatus} → SUCCESS (200)`
      );

      return new Response(
        JSON.stringify({
          received: true,
          attempt: attemptNum,
          id,
          type,
        }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'X-Received-Attempt': String(attemptNum),
          },
        }
      );
    }

    // Default 404
    return new Response('Not Found', { status: 404 });
  },
});

console.log(`[Flaky] Server ready on http://localhost:${PORT}${PATH}\n`);

// Graceful shutdown
process.on('SIGINT', () => {
  console.log('\n[Flaky] Shutting down...');
  server.stop();
  process.exit(0);
});
