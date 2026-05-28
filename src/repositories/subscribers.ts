// Subscribers repository
// All methods use prepared statements for safety and performance.
// Secret is stored internally but NEVER returned from list/get/find methods.

import { getDb } from '../db';
import { generateId, getISODate } from '../utils/helpers';
import { generateSecret } from '../utils/signer';
import type { Subscriber, SubscriberRow } from '../types';

const db = getDb();

// Prepared statements (created once, reused) — using positional placeholders for max compatibility
const insertStmt = db.query<null, [string, string, string, string, string]>(`
  INSERT INTO subscribers (id, url, event_types, secret, created_at)
  VALUES (?, ?, ?, ?, ?)
`);

const getByIdStmt = db.query<
  {
    id: string;
    url: string;
    event_types: string;
    secret: string;
    created_at: string;
  },
  [string]
>(`SELECT * FROM subscribers WHERE id = ?`);

const listAllStmt = db.query<
  {
    id: string;
    url: string;
    event_types: string;
    created_at: string;
  },
  []
>(`SELECT id, url, event_types, created_at FROM subscribers ORDER BY created_at DESC`);

const findByEventTypeStmt = db.query<
  {
    id: string;
    url: string;
    event_types: string;
    created_at: string;
  },
  [string]
>(`SELECT id, url, event_types, created_at FROM subscribers WHERE event_types LIKE ?`);

function rowToSubscriber(row: { id: string; url: string; event_types: string; created_at: string }): Subscriber {
  return {
    id: row.id,
    url: row.url,
    eventTypes: JSON.parse(row.event_types) as string[],
    createdAt: row.created_at,
  };
}

function rowToSubscriberRow(row: {
  id: string;
  url: string;
  event_types: string;
  secret: string;
  created_at: string;
}): SubscriberRow {
  return {
    ...rowToSubscriber(row),
    secret: row.secret,
  };
}

/**
 * Create a new subscriber. Returns the public Subscriber + secret (exactly once).
 * The caller (registration handler) is responsible for showing the secret.
 */
export async function createSubscriber(
  url: string,
  eventTypes: string[]
): Promise<Subscriber & { secret: string }> {
  const id = generateId();
  const secret = generateSecret();
  const createdAt = getISODate();
  const eventTypesJson = JSON.stringify(eventTypes);

  insertStmt.run(id, url, eventTypesJson, secret, createdAt);

  return {
    id,
    url,
    eventTypes,
    createdAt,
    secret,
  };
}

/** List all subscribers (secrets never included) */
export async function listSubscribers(): Promise<Subscriber[]> {
  const rows = listAllStmt.all();
  return rows.map(rowToSubscriber);
}

/** Get single subscriber by id (no secret) */
export async function getSubscriber(id: string): Promise<Subscriber | null> {
  const row = getByIdStmt.get(id);
  return row ? rowToSubscriber(row) : null;
}

/**
 * Find all subscribers interested in a given event type.
 * Uses LIKE on the JSON array string (simple + sufficient for this workload).
 * For very high cardinality a normalized junction table could be added later.
 */
export async function findSubscribersForEventType(eventType: string): Promise<Subscriber[]> {
  // Match either exact array or as element inside JSON array
  const pattern = `%"${eventType}"%`;
  const rows = findByEventTypeStmt.all(pattern);
  return rows
    .map(rowToSubscriber)
    .filter((sub) => sub.eventTypes.includes(eventType)); // double-check after LIKE
}

/** INTERNAL: retrieve full row including secret (used only by delivery service) */
export async function getSubscriberWithSecret(id: string): Promise<SubscriberRow | null> {
  const row = getByIdStmt.get(id);
  return row ? rowToSubscriberRow(row) : null;
}
