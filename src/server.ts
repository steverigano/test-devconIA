// Raw Bun.serve() + minimal in-handler router (NO external frameworks)
// Complete operator + ingestion API for the webhook delivery service.

import type { Server } from 'bun';
import { db } from './db';
import { createSubscriber, listSubscribers, findSubscribersForEventType } from './repositories/subscribers';
import { listDeliveries, getDelivery, replayFailedDelivery } from './repositories/deliveries';
import { enqueueEventDeliveries } from './services/delivery';
import { isValidEventInput } from './types';
import { parseJsonSafely } from './utils/helpers';

const DEFAULT_PORT = 3000;

type JsonResponseInit = { status?: number; headers?: Record<string, string> };

function json(data: unknown, init: JsonResponseInit = {}): Response {
  const headers = {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    ...(init.headers || {}),
  };
  return new Response(JSON.stringify(data), {
    status: init.status ?? 200,
    headers,
  });
}

function error(message: string, status = 400, extra?: Record<string, unknown>): Response {
  return json({ error: message, ...extra }, { status });
}

async function readJsonBody<T = unknown>(req: Request): Promise<T | null> {
  try {
    const text = await req.text();
    if (!text.trim()) return null;
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

function getDeliveryIdFromPath(pathname: string): string | null {
  // Matches /deliveries/:id or /deliveries/:id/replay
  const match = pathname.match(/^\/deliveries\/([^/]+)(?:\/replay)?$/);
  return match ? match[1] : null;
}

function isReplayPath(pathname: string): boolean {
  return pathname.endsWith('/replay');
}

// Core fetch handler (exported so tests can use it directly on dynamic ports)
export function createFetchHandler() {
  return async function fetchHandler(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const method = req.method.toUpperCase();
    const pathname = url.pathname;

    // CORS preflight
    if (method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type',
        },
      });
    }

    // Request id for tracing
    const reqId = crypto.randomUUID().slice(0, 8);

    try {
      // === HEALTH ===
      if (method === 'GET' && pathname === '/health') {
        // Lightweight DB ping
        try {
          db.query('SELECT 1').get();
          return json({ status: 'ok', db: 'up', time: new Date().toISOString() });
        } catch {
          return json({ status: 'degraded', db: 'down' }, { status: 503 });
        }
      }

      // === ROOT / DOCS ===
      if (method === 'GET' && pathname === '/') {
        return json({
          name: 'webhook-delivery-service',
          version: '0.1.0',
          endpoints: [
            'POST /events',
            'POST /subscribers',
            'GET  /subscribers?event_type=...',
            'GET  /deliveries?status=...&limit=...&offset=...',
            'GET  /deliveries/:id',
            'POST /deliveries/:id/replay',
            'GET  /health',
          ],
        });
      }

      // === POST /events ===
      if (method === 'POST' && pathname === '/events') {
        const body = await readJsonBody(req);
        if (!body || !isValidEventInput(body)) {
          return error('Invalid event payload. Expected { type: string, payload?: any }', 400);
        }

        const result = await enqueueEventDeliveries(body.type, body.payload ?? {});
        console.log(`[Server][${reqId}] POST /events type=${body.type} scheduled=${result.scheduledCount}`);

        return json(
          {
            ok: true,
            scheduled: result.scheduledCount,
            eventId: result.eventId,
            message: result.scheduledCount > 0 ? 'Deliveries scheduled' : 'No matching subscribers',
          },
          { status: 202 }
        );
      }

      // === POST /subscribers ===
      if (method === 'POST' && pathname === '/subscribers') {
        const body = await readJsonBody<{ url?: string; event_types?: unknown }>(req);

        if (!body || typeof body.url !== 'string' || !body.url.startsWith('http')) {
          return error('url must be a valid http(s) URL', 400);
        }
        if (!Array.isArray(body.event_types) || body.event_types.length === 0) {
          return error('event_types must be a non-empty array of strings', 400);
        }
        const eventTypes = body.event_types.filter((t): t is string => typeof t === 'string');

        const created = await createSubscriber(body.url, eventTypes);
        console.log(`[Server][${reqId}] POST /subscribers id=${created.id} url=${created.url}`);

        return json(
          {
            id: created.id,
            url: created.url,
            event_types: created.eventTypes,
            secret: created.secret, // shown exactly once
            created_at: created.createdAt,
          },
          { status: 201 }
        );
      }

      // === GET /subscribers (optional ?event_type=) ===
      if (method === 'GET' && pathname === '/subscribers') {
        const eventType = url.searchParams.get('event_type');
        const subs = eventType
          ? await findSubscribersForEventType(eventType)
          : await listSubscribers();

        return json(subs);
      }

      // === GET /deliveries (with filters) ===
      if (method === 'GET' && pathname === '/deliveries') {
        const status = url.searchParams.get('status') as any;
        const limit = Math.min(Number(url.searchParams.get('limit') || 50), 200);
        const offset = Number(url.searchParams.get('offset') || 0);

        const deliveries = await listDeliveries({ status, limit, offset });
        return json(deliveries);
      }

      // === GET /deliveries/:id ===
      const deliveryId = getDeliveryIdFromPath(pathname);
      if (deliveryId && method === 'GET' && !isReplayPath(pathname)) {
        const delivery = await getDelivery(deliveryId);
        if (!delivery) {
          return error('Delivery not found', 404);
        }
        return json(delivery);
      }

      // === POST /deliveries/:id/replay ===
      if (deliveryId && method === 'POST' && isReplayPath(pathname)) {
        const existed = await getDelivery(deliveryId);
        if (!existed) {
          return error('Delivery not found', 404);
        }

        const updated = await replayFailedDelivery(deliveryId);
        const refreshed = await getDelivery(deliveryId);

        console.log(`[Server][${reqId}] POST /deliveries/${deliveryId}/replay success=${updated}`);

        return json({
          ok: updated,
          delivery: refreshed,
          message: updated ? 'Delivery reset for retry' : 'No change (already delivered or not found)',
        });
      }

      // === 405 for wrong methods on known paths ===
      const knownBases = ['/events', '/subscribers', '/deliveries', '/health'];
      const isKnown = knownBases.some((p) => pathname === p || pathname.startsWith(p + '/'));
      if (isKnown) {
        return error(`Method ${method} not allowed on ${pathname}`, 405);
      }

      // === 404 ===
      return error('Not Found', 404);
    } catch (err: any) {
      console.error(`[Server][${reqId}] Unhandled error on ${method} ${pathname}:`, err);
      return error('Internal server error', 500, { detail: String(err?.message || err) });
    }
  };
}

// Start the server (used by src/index.ts and manual runs)
export function startServer(port?: number): Server {
  const fetchHandler = createFetchHandler();

  const server = Bun.serve({
    port: port ?? (process.env.PORT ? Number(process.env.PORT) : DEFAULT_PORT),
    fetch: fetchHandler,
  });

  console.log(`[Server] Webhook delivery service listening on http://localhost:${server.port}`);
  return server;
}
