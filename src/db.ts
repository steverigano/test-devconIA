// DB layer - SQLite via bun:sqlite
// Single-file DB at data/webhooks.db with WAL + sensible pragmas.
// Schema initialized automatically on first import (idempotent IF NOT EXISTS).

import { Database } from 'bun:sqlite';

const DB_PATH = 'data/webhooks.db';

let dbInstance: Database | null = null;

/**
 * Returns the singleton Database instance.
 * Opens with WAL mode and synchronous=NORMAL for good durability + perf.
 */
export function getDb(): Database {
  if (!dbInstance) {
    dbInstance = new Database(DB_PATH, { create: true });
    // Recommended pragmas for webhook delivery workload
    dbInstance.exec('PRAGMA journal_mode = WAL;');
    dbInstance.exec('PRAGMA synchronous = NORMAL;');
    dbInstance.exec('PRAGMA foreign_keys = ON;');
    initSchema(dbInstance);
  }
  return dbInstance;
}

/** The default exported db instance (auto-initializes on first use) */
export const db = getDb();

/** Close the DB (mainly for tests / graceful shutdown) */
export function closeDb(): void {
  if (dbInstance) {
    dbInstance.close();
    dbInstance = null;
  }
}

/** Initialize / migrate schema (safe to call repeatedly) */
export function initSchema(database: Database = getDb()): void {
  // subscribers table
  database.exec(`
    CREATE TABLE IF NOT EXISTS subscribers (
      id TEXT PRIMARY KEY,
      url TEXT NOT NULL,
      event_types TEXT NOT NULL,
      secret TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);

  // deliveries table
  database.exec(`
    CREATE TABLE IF NOT EXISTS deliveries (
      id TEXT PRIMARY KEY,
      subscriber_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      payload TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      last_attempt_at TEXT,
      next_attempt_at TEXT,
      last_error TEXT,
      last_response_status INTEGER,
      created_at TEXT NOT NULL,
      FOREIGN KEY (subscriber_id) REFERENCES subscribers(id) ON DELETE CASCADE
    );
  `);

  // Critical indices for worker + query performance
  database.exec(`CREATE INDEX IF NOT EXISTS idx_deliveries_status_next ON deliveries (status, next_attempt_at);`);
  database.exec(`CREATE INDEX IF NOT EXISTS idx_deliveries_subscriber_status ON deliveries (subscriber_id, status);`);
  database.exec(`CREATE INDEX IF NOT EXISTS idx_deliveries_created ON deliveries (created_at);`);
  database.exec(`CREATE INDEX IF NOT EXISTS idx_subscribers_event_types ON subscribers (event_types);`);
}
