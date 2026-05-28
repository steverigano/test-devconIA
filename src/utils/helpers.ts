// General utility helpers
// Uses Bun-native crypto.randomUUID() and Date

export const MAX_ATTEMPTS = 8;
export const BASE_DELAY_MS = 1000;
export const MAX_DELAY_MS = 3_600_000; // 1 hour
export const BACKOFF_FACTOR = 2;

export function generateId(): string {
  return crypto.randomUUID();
}

export function getISODate(): string {
  return new Date().toISOString();
}

/** @deprecated Use getISODate for new code */
export const nowIso = getISODate;

/**
 * Calculate milliseconds until next attempt using exponential backoff + jitter.
 * Formula: min( base * factor^(attempt-1) + jitter(0..50%), max )
 * attempt starts at 1 for first retry.
 */
export function calculateBackoff(
  attempt: number,
  base = BASE_DELAY_MS,
  factor = BACKOFF_FACTOR,
  max = MAX_DELAY_MS
): number {
  if (attempt < 1) attempt = 1;
  const exponential = base * Math.pow(factor, attempt - 1);
  const jitter = Math.random() * (exponential * 0.5); // 0-50% jitter
  const delay = exponential + jitter;
  return Math.min(Math.floor(delay), max);
}

/** Sleep helper for worker loops */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Safe JSON parse that returns undefined on failure */
export function parseJsonSafely<T = unknown>(input: string | null | undefined): T | undefined {
  if (!input) return undefined;
  try {
    return JSON.parse(input) as T;
  } catch {
    return undefined;
  }
}
