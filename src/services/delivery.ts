// Delivery service - core enqueue + attempt + batch processing logic
// Wave 3A implementation. No server, no poller loop (added in 3B).
// Uses native fetch + AbortController for timeouts. All DB state changes are explicit.

import { getISODate, calculateBackoff, MAX_ATTEMPTS, generateId } from '../utils/helpers';
import { signWebhook } from '../utils/signer';
import type { Delivery } from '../types';
import {
  findSubscribersForEventType,
  getSubscriberWithSecret,
} from '../repositories/subscribers';
import {
  batchCreateDeliveries,
  getDelivery,
  listDueDeliveries,
  updateDeliveryAfterAttempt,
} from '../repositories/deliveries';

const FETCH_TIMEOUT_MS = 10_000;
const MAX_CONCURRENT_DELIVERIES = 10;

/** Native fetch with AbortController timeout (no external deps) */
async function fetchWithTimeout(
  url: string,
  options: RequestInit,
  timeoutMs = FETCH_TIMEOUT_MS
): Promise<Response> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Core attempt for a single delivery row.
 * Loads subscriber (with secret), signs the payload using Wave 2A signer,
 * performs the POST, and updates the delivery record accordingly.
 * Returns final outcome for the attempt.
 */
async function attemptDeliveryInternal(
  delivery: Delivery
): Promise<'delivered' | 'failed' | 'scheduled-retry'> {
  const subscriber = await getSubscriberWithSecret(delivery.subscriberId);
  if (!subscriber) {
    // Subscriber deleted or invalid — permanently fail the delivery
    const now = getISODate();
    await updateDeliveryAfterAttempt(delivery.id, {
      status: 'failed',
      attempts: delivery.attempts + 1,
      lastAttemptAt: now,
      lastError: 'Subscriber not found (deleted?)',
    });
    console.error(`[Delivery] Subscriber ${delivery.subscriberId} missing for delivery ${delivery.id}`);
    return 'failed';
  }

  const now = getISODate();
  const signedPayload = {
    id: delivery.id,
    type: delivery.eventType,
    timestamp: now,
    payload: delivery.payload,
  };

  const { headers, body } = await signWebhook(signedPayload, subscriber.secret);

  const attemptNumber = delivery.attempts + 1;

  try {
    const response = await fetchWithTimeout(subscriber.url, {
      method: 'POST',
      headers,
      body,
    });

    const responseStatus = response.status;
    // Consume body to avoid resource leak (we only care about status for now)
    await response.text().catch(() => '');

    if (response.ok) {
      await updateDeliveryAfterAttempt(delivery.id, {
        status: 'delivered',
        attempts: attemptNumber,
        lastAttemptAt: now,
        lastResponseStatus: responseStatus,
      });
      console.log(
        `[Delivery] SUCCESS delivery=${delivery.id} sub=${subscriber.id} type=${delivery.eventType} attempt=${attemptNumber} status=${responseStatus}`
      );
      return 'delivered';
    }

    // Non-2xx: treat as failure
    const isFinalFailure = attemptNumber >= MAX_ATTEMPTS;
    const nextDelayMs = isFinalFailure ? undefined : calculateBackoff(attemptNumber);
    const nextAttemptAt = nextDelayMs
      ? new Date(Date.now() + nextDelayMs).toISOString()
      : undefined;

    await updateDeliveryAfterAttempt(delivery.id, {
      status: isFinalFailure ? 'failed' : 'pending',
      attempts: attemptNumber,
      lastAttemptAt: now,
      nextAttemptAt,
      lastError: `HTTP ${responseStatus}`,
      lastResponseStatus: responseStatus,
    });

    console.warn(
      `[Delivery] FAIL delivery=${delivery.id} sub=${subscriber.id} type=${delivery.eventType} attempt=${attemptNumber}/${MAX_ATTEMPTS} status=${responseStatus} next=${nextAttemptAt ?? 'none'}`
    );

    return isFinalFailure ? 'failed' : 'scheduled-retry';
  } catch (error: any) {
    // Network error, DNS, connection refused, timeout (AbortError), etc.
    const isTimeout = error?.name === 'AbortError';
    const errorMessage = isTimeout ? 'Request timeout (10s)' : error?.message || String(error);

    const isFinalFailure = attemptNumber >= MAX_ATTEMPTS;
    const nextDelayMs = isFinalFailure ? undefined : calculateBackoff(attemptNumber);
    const nextAttemptAt = nextDelayMs
      ? new Date(Date.now() + nextDelayMs).toISOString()
      : undefined;

    await updateDeliveryAfterAttempt(delivery.id, {
      status: isFinalFailure ? 'failed' : 'pending',
      attempts: attemptNumber,
      lastAttemptAt: now,
      nextAttemptAt,
      lastError: errorMessage,
    });

    console.error(
      `[Delivery] ERROR delivery=${delivery.id} sub=${subscriber.id} type=${delivery.eventType} attempt=${attemptNumber}/${MAX_ATTEMPTS} err=${errorMessage} next=${nextAttemptAt ?? 'none'}`
    );

    return isFinalFailure ? 'failed' : 'scheduled-retry';
  }
}

/** Public: Enqueue deliveries for all subscribers matching the event type. */
export async function enqueueEventDeliveries(
  eventType: string,
  payload: unknown
): Promise<{ eventId?: string; scheduledCount: number }> {
  const subscribers = await findSubscribersForEventType(eventType);
  if (subscribers.length === 0) {
    return { scheduledCount: 0 };
  }

  const eventId = generateId();
  const items = subscribers.map((sub) => ({
    subscriberId: sub.id,
    eventType,
    payload,
  }));

  await batchCreateDeliveries(items);

  console.log(
    `[Delivery] Enqueued eventType=${eventType} eventId=${eventId} → ${items.length} deliveries (pending)`
  );

  return { eventId, scheduledCount: items.length };
}

/** Public: Attempt exactly one delivery by its id (used by replay and manual paths). */
export async function attemptSingleDelivery(
  deliveryId: string
): Promise<'delivered' | 'failed' | 'scheduled-retry'> {
  const delivery = await getDelivery(deliveryId);
  if (!delivery) {
    throw new Error(`Delivery not found: ${deliveryId}`);
  }
  if (delivery.status !== 'pending') {
    console.log(`[Delivery] attemptSingleDelivery skipped (status=${delivery.status}) id=${deliveryId}`);
    return delivery.status === 'delivered' ? 'delivered' : 'failed';
  }
  return attemptDeliveryInternal(delivery);
}

/** Public: Process up to N due deliveries with bounded concurrency (default 10). */
export async function processDueDeliveries(limit = 100): Promise<{
  attempted: number;
  delivered: number;
  failed: number;
  retried: number;
}> {
  const dueDeliveries = await listDueDeliveries();
  const toProcess = dueDeliveries.slice(0, limit);

  if (toProcess.length === 0) {
    return { attempted: 0, delivered: 0, failed: 0, retried: 0 };
  }

  let attempted = 0;
  let delivered = 0;
  let failed = 0;
  let retried = 0;

  // Simple chunked concurrency control (max 10 in flight)
  for (let i = 0; i < toProcess.length; i += MAX_CONCURRENT_DELIVERIES) {
    const chunk = toProcess.slice(i, i + MAX_CONCURRENT_DELIVERIES);
    const outcomes = await Promise.all(
      chunk.map(async (delivery) => {
        attempted++;
        try {
          return await attemptDeliveryInternal(delivery);
        } catch (err) {
          console.error(`[Delivery] Unhandled error during processDue for ${delivery.id}`, err);
          return 'failed';
        }
      })
    );

    for (const outcome of outcomes) {
      if (outcome === 'delivered') delivered++;
      else if (outcome === 'failed') failed++;
      else retried++;
    }
  }

  console.log(
    `[Delivery] processDueDeliveries complete: attempted=${attempted} delivered=${delivered} failed=${failed} retried=${retried}`
  );

  return { attempted, delivered, failed, retried };
}

/* ------------------------------------------------------------------ */
/* Legacy / internal aliases for compatibility with earlier stubs     */
/* These delegate to the new public API.                              */
/* ------------------------------------------------------------------ */

export async function enqueueDelivery(
  event: { type: string; payload: unknown },
  _subscriber?: any // unused in new fan-out model
): Promise<Delivery> {
  // For backward compatibility during Wave 3 transition.
  // Real usage should call enqueueEventDeliveries directly.
  const result = await enqueueEventDeliveries(event.type, event.payload);
  // Return a synthetic first delivery (not ideal, but keeps old signature working for now)
  const due = await listDueDeliveries();
  return due[0] || ({} as Delivery);
}

export async function attemptDelivery(delivery: Delivery): Promise<Delivery> {
  await attemptDeliveryInternal(delivery);
  const refreshed = await getDelivery(delivery.id);
  return refreshed || delivery;
}

// Convenience re-exports for consumers
export { calculateBackoff, MAX_ATTEMPTS } from '../utils/helpers';
export { signWebhook, verifySignature } from '../utils/signer';
