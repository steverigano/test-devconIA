// Core domain interfaces (pure types + small helpers)
// All values are JSON-serializable. No functions on instances.

export type DeliveryStatus = 'pending' | 'delivered' | 'failed';

export interface WebhookEvent {
  id: string;
  type: string;
  payload: unknown;
  timestamp: string;
}

/** Inbound event shape accepted by POST /events */
export interface EventInput {
  type: string;
  payload: unknown;
}

/**
 * Public Subscriber DTO (never exposes secret after registration).
 * Used for lists, lookups, and service layer.
 */
export interface Subscriber {
  id: string;
  url: string;
  eventTypes: string[];
  createdAt: string;
}

/**
 * INTERNAL ONLY — full row as stored in DB.
 * Secret is required for signing deliveries but MUST NEVER be returned via public APIs.
 * Registration endpoint returns it exactly once.
 */
export interface SubscriberRow extends Subscriber {
  secret: string;
}

/**
 * Delivery record persisted for each (subscriber, event) pair.
 * - status remains 'pending' while retries are scheduled
 * - transitions to 'delivered' on 2xx or 'failed' after MAX_ATTEMPTS
 */
export interface Delivery {
  id: string;
  subscriberId: string;
  eventType: string;
  payload: unknown; // original event payload (or wrapped)
  status: DeliveryStatus;
  attempts: number;
  lastAttemptAt?: string;
  nextAttemptAt?: string;
  lastError?: string;
  lastResponseStatus?: number;
  createdAt: string;
}

// Re-export constants for convenience (actual values live in helpers to avoid duplication)
export { MAX_ATTEMPTS, BASE_DELAY_MS, MAX_DELAY_MS, BACKOFF_FACTOR } from './utils/helpers';

/** Simple runtime type guard for EventInput */
export function isValidEventInput(obj: unknown): obj is EventInput {
  if (!obj || typeof obj !== 'object') return false;
  const o = obj as Record<string, unknown>;
  return typeof o.type === 'string' && o.type.length > 0 && 'payload' in o;
}
