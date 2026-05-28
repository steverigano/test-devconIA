// Deliveries repository
// Core persistence for the delivery worker and operator APIs.
// listDueDeliveries is the heart of the retry poller.

import { getDb } from '../db';
import { generateId, getISODate, MAX_ATTEMPTS } from '../utils/helpers';
import type { Delivery, DeliveryStatus } from '../types';

const db = getDb();

// Prepared statements
const insertStmt = db.query<null, [string, string, string, string, string]>(`
  INSERT INTO deliveries (id, subscriber_id, event_type, payload, created_at)
  VALUES (?, ?, ?, ?, ?)
`);

const getByIdStmt = db.query<
  {
    id: string;
    subscriber_id: string;
    event_type: string;
    payload: string;
    status: DeliveryStatus;
    attempts: number;
    last_attempt_at: string | null;
    next_attempt_at: string | null;
    last_error: string | null;
    last_response_status: number | null;
    created_at: string;
  },
  [string]
>(`SELECT * FROM deliveries WHERE id = ?`);

const listStmt = db.query<
  any,
  [DeliveryStatus | null, number, number]
>(`
  SELECT * FROM deliveries
  WHERE (? IS NULL OR status = ?)
  ORDER BY created_at DESC
  LIMIT ? OFFSET ?
`);

const listDueStmt = db.query<
  any,
  [string, number]
>(`
  SELECT * FROM deliveries
  WHERE status = 'pending'
    AND attempts < ?
    AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
  ORDER BY next_attempt_at ASC, created_at ASC
  LIMIT 100
`);

const updateAfterAttemptStmt = db.query<
  null,
  [DeliveryStatus, number, string | null, string | null, string | null, number | null, string]
>(`
  UPDATE deliveries
  SET status = ?,
      attempts = ?,
      last_attempt_at = ?,
      next_attempt_at = ?,
      last_error = ?,
      last_response_status = ?
  WHERE id = ?
`);

const replayStmt = db.query<
  null,
  [string, string]
>(`
  UPDATE deliveries
  SET status = 'pending',
      attempts = 0,
      next_attempt_at = ?,
      last_error = NULL,
      last_response_status = NULL,
      last_attempt_at = NULL
  WHERE id = ? AND status != 'delivered'
`);

function rowToDelivery(row: any): Delivery {
  return {
    id: row.id,
    subscriberId: row.subscriber_id,
    eventType: row.event_type,
    payload: JSON.parse(row.payload),
    status: row.status,
    attempts: row.attempts,
    lastAttemptAt: row.last_attempt_at ?? undefined,
    nextAttemptAt: row.next_attempt_at ?? undefined,
    lastError: row.last_error ?? undefined,
    lastResponseStatus: row.last_response_status ?? undefined,
    createdAt: row.created_at,
  };
}

/** Create a single delivery (used during fan-out or manual enqueue) */
export async function createDelivery(
  subscriberId: string,
  eventType: string,
  payload: unknown
): Promise<Delivery> {
  const id = generateId();
  const createdAt = getISODate();
  const payloadJson = JSON.stringify(payload);

  insertStmt.run(id, subscriberId, eventType, payloadJson, createdAt);

  return {
    id,
    subscriberId,
    eventType,
    payload,
    status: 'pending',
    attempts: 0,
    createdAt,
  };
}

/** Batch create for an incoming event (fan-out to all matching subscribers) */
export async function batchCreateDeliveries(
  items: Array<{ subscriberId: string; eventType: string; payload: unknown }>
): Promise<Delivery[]> {
  if (items.length === 0) return [];

  // Use a transaction for atomic fan-out
  const tx = db.transaction((deliveries: typeof items) => {
    const created: Delivery[] = [];
    for (const item of deliveries) {
      // Inlined insert for transactional safety (createDelivery is not used inside tx)
      const id = generateId();
      const createdAt = getISODate();
      insertStmt.run(id, item.subscriberId, item.eventType, JSON.stringify(item.payload), createdAt);
      created.push({
        id,
        subscriberId: item.subscriberId,
        eventType: item.eventType,
        payload: item.payload,
        status: 'pending',
        attempts: 0,
        createdAt,
      });
    }
    return created;
  });

  return tx(items);
}

/** Get single delivery by id */
export async function getDelivery(id: string): Promise<Delivery | null> {
  const row = getByIdStmt.get(id);
  return row ? rowToDelivery(row) : null;
}

/** List deliveries with optional status filter (for operator /debug) */
export async function listDeliveries(options: {
  status?: DeliveryStatus;
  limit?: number;
  offset?: number;
} = {}): Promise<Delivery[]> {
  const { status, limit = 50, offset = 0 } = options;
  const rows = listStmt.all(status ?? null, status ?? null, limit, offset);
  return rows.map(rowToDelivery);
}

/**
 * Return deliveries that are due for processing right now.
 * Used by the background delivery worker.
 * Criteria: status=pending, attempts < MAX, (next_attempt_at IS NULL OR <= now)
 */
export async function listDueDeliveries(now: number = Date.now()): Promise<Delivery[]> {
  const nowIso = new Date(now).toISOString();
  const rows = listDueStmt.all(MAX_ATTEMPTS, nowIso);
  return rows.map(rowToDelivery);
}

/**
 * Update a delivery after an attempt (success or failure).
 * The caller computes nextAttemptAt using calculateBackoff when appropriate.
 */
export async function updateDeliveryAfterAttempt(
  id: string,
  updates: {
    status?: DeliveryStatus;
    attempts?: number;
    lastAttemptAt?: string;
    nextAttemptAt?: string;
    lastError?: string;
    lastResponseStatus?: number;
  }
): Promise<void> {
  updateAfterAttemptStmt.run(
    updates.status ?? 'pending',
    updates.attempts ?? 0,
    updates.lastAttemptAt ?? null,
    updates.nextAttemptAt ?? null,
    updates.lastError ?? null,
    updates.lastResponseStatus ?? null,
    id
  );
}

/**
 * Replay a failed (or non-delivered) delivery.
 * Resets it for immediate retry.
 * Returns true if a row was updated.
 */
export async function replayFailedDelivery(id: string): Promise<boolean> {
  const now = getISODate();
  const result = replayStmt.run(now, id);
  return (result as any).changes > 0;
}
