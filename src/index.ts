// MAIN ENTRYPOINT: Webhook Delivery Service
// Wires HTTP API server + background retry worker loop.
// Run with: bun run src/index.ts

import { startServer } from './server';
import { processDueDeliveries } from './services/delivery';
import { sleep } from './utils/helpers';
import { db } from './db'; // ensures DB + schema initialization on startup

const DEFAULT_PORT = 3000;
const DEFAULT_RETRY_INTERVAL = 1500;

let serverInstance: ReturnType<typeof startServer> | null = null;

async function startWorker(): Promise<void> {
  const intervalMs = +(process.env.RETRY_INTERVAL_MS || DEFAULT_RETRY_INTERVAL);
  const maxConcurrent = 8;

  console.log(`[Worker] Background retry worker started (interval=${intervalMs}ms, concurrency=${maxConcurrent})`);

  // eslint-disable-next-line no-constant-condition
  while (true) {
    try {
      const result = await processDueDeliveries(maxConcurrent);

      if (result.attempted > 0) {
        console.log(
          `[Worker] Processed attempted=${result.attempted} delivered=${result.delivered} failed=${result.failed} retried=${result.retried}`
        );
      }
    } catch (err) {
      console.error('[Worker] Error during due delivery processing:', err);
    }

    await sleep(intervalMs);
  }
}

export interface AppHandle {
  server: ReturnType<typeof startServer>;
  stop: () => void;
}

/**
 * Starts the full application (HTTP server + background worker).
 * Returns handle for programmatic control (useful for tests and graceful shutdown).
 */
export async function startApp(port?: number): Promise<AppHandle> {
  // Ensure DB is initialized (import side-effect)
  // db is already imported above

  const listenPort = port ?? +(process.env.PORT || DEFAULT_PORT);

  const server = startServer(listenPort);
  serverInstance = server;

  console.log(`[Main] Webhook delivery service listening on http://localhost:${server.port}`);
  console.log('[Main] Ready endpoints:');
  console.log('  POST /events');
  console.log('  POST /subscribers   (returns secret exactly once)');
  console.log('  GET  /subscribers?event_type=...');
  console.log('  GET  /deliveries?status=pending|failed|delivered&limit=&offset=');
  console.log('  GET  /deliveries/:id');
  console.log('  POST /deliveries/:id/replay');
  console.log('[Main] Background retry worker is starting...');

  // Fire-and-forget worker loop (does not block HTTP)
  startWorker().catch((err) => {
    console.error('[Main] Worker loop terminated unexpectedly:', err);
  });

  // Lightweight graceful shutdown for demo / Ctrl+C
  const shutdown = () => {
    console.log('\n[Main] Shutting down gracefully...');
    if (serverInstance) {
      try {
        serverInstance.stop();
      } catch {}
    }
    process.exit(0);
  };

  // Bun + Node compatible signal handling
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  return {
    server,
    stop: () => {
      if (serverInstance) {
        serverInstance.stop();
        serverInstance = null;
      }
    },
  };
}

// Direct execution support: bun run src/index.ts
if (import.meta.main) {
  startApp().catch((err) => {
    console.error('[Main] Fatal startup error:', err);
    process.exit(1);
  });
}
