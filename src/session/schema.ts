import type { Database } from "bun:sqlite";

export function initializeSessionSchema(db: Database): void {
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      cwd TEXT NOT NULL,
      parent_session_id TEXT,
      branch_from_turn_seq INTEGER,
      system_prompt TEXT NOT NULL DEFAULT '',
      active_provider TEXT,
      active_model TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS turns (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      parent_turn_id TEXT,
      seq INTEGER NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      provider TEXT,
      model TEXT,
      sources_json TEXT NOT NULL DEFAULT '[]',
      tool_calls_json TEXT NOT NULL DEFAULT '[]',
      tool_call_id TEXT,
      tool_name TEXT,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      latency_ms INTEGER NOT NULL DEFAULT 0,
      context_strategy TEXT,
      created_at TEXT NOT NULL,
      UNIQUE(session_id, seq)
    );

    CREATE INDEX IF NOT EXISTS idx_turns_session_seq ON turns(session_id, seq);

    CREATE VIRTUAL TABLE IF NOT EXISTS turns_fts USING fts5(
      turn_id UNINDEXED,
      session_id UNINDEXED,
      content
    );

    CREATE TABLE IF NOT EXISTS provider_bindings (
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      provider TEXT NOT NULL,
      upstream_conv_id TEXT NOT NULL,
      synced_seq INTEGER NOT NULL,
      turn_count INTEGER NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (session_id, provider)
    );

    CREATE TABLE IF NOT EXISTS session_summaries (
      session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      up_to_seq INTEGER NOT NULL,
      summary_text TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS prefix_hashes (
      prefix_hash TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      turn_seq INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS response_links (
      response_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      turn_id TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS harness_links (
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      target TEXT NOT NULL,
      file_path TEXT NOT NULL,
      last_synced_seq INTEGER NOT NULL,
      last_entry_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (session_id, target)
    );

    CREATE TABLE IF NOT EXISTS gateway_idempotency (
      idem_key TEXT PRIMARY KEY,
      request_hash TEXT NOT NULL,
      state TEXT NOT NULL,
      status_code INTEGER NOT NULL DEFAULT 0,
      response_json TEXT NOT NULL DEFAULT '',
      headers_json TEXT NOT NULL DEFAULT '{}',
      provider TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
}
