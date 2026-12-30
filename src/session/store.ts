import { Database } from "bun:sqlite";
import { ensurePrivateDir, checkPrivateFile } from "../core/private-fs.ts";
import { dirname } from "node:path";
import {
  newSessionId,
  newTurnId,
  type ContextStrategy,
  type MessageRole,
  type ProviderId,
  type SessionId,
  type SourceCitation,
  type ToolCallSpec,
  type TurnId,
} from "../core/types.ts";
import { initializeSessionSchema } from "./schema.ts";
import { SessionLinksRepo } from "./store-links.ts";
import {
  mapSearchHitRow,
  mapSessionRow,
  mapTurnRow,
  toRawRow,
  toRawRows,
} from "./store-mappers.ts";
import type { SessionRecord, SessionSearchHit, TurnRecord } from "./types.ts";

export class SessionStore {
  private readonly db: Database;
  readonly links: SessionLinksRepo;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      ensurePrivateDir(dirname(dbPath));
      for (const suffix of ["", "-wal", "-shm", "-journal"]) checkPrivateFile(dbPath + suffix);
    }
    this.db = new Database(dbPath);
    try {
      initializeSessionSchema(this.db);
      this.links = new SessionLinksRepo(this.db);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  getDatabase(): Database {
    return this.db;
  }

  createSession(options?: {
    readonly id?: SessionId | undefined;
    readonly title?: string | undefined;
    readonly cwd?: string | undefined;
    readonly parentSessionId?: SessionId | undefined;
    readonly branchFromTurnSeq?: number | undefined;
    readonly systemPrompt?: string | undefined;
  }): SessionRecord {
    const id = options?.id ?? newSessionId();
    const now = new Date().toISOString();
    const title = options?.title?.trim() || "새 대화";
    const cwd = options?.cwd?.trim() || ".";
    const sys = options?.systemPrompt ?? "";
    this.db
      .query(
        `INSERT INTO sessions (id, title, cwd, parent_session_id, branch_from_turn_seq, system_prompt, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        title,
        cwd,
        options?.parentSessionId ?? null,
        options?.branchFromTurnSeq ?? null,
        sys,
        now,
        now,
      );
    return {
      id,
      title,
      cwd,
      parentSessionId: options?.parentSessionId,
      branchFromTurnSeq: options?.branchFromTurnSeq,
      systemPrompt: sys,
      activeProvider: undefined,
      activeModel: undefined,
      createdAt: now,
      updatedAt: now,
    };
  }

  getSession(id: SessionId): SessionRecord | undefined {
    const row = toRawRow(this.db.query("SELECT * FROM sessions WHERE id = ?").get(id));
    return row ? mapSessionRow(row) : undefined;
  }

  listSessions(limit = 50): readonly SessionRecord[] {
    const rows = toRawRows(
      this.db.query("SELECT * FROM sessions ORDER BY updated_at DESC LIMIT ?").all(limit),
    );
    return rows.map(mapSessionRow);
  }

  countSessions(): number {
    const row = toRawRow(this.db.query("SELECT COUNT(*) AS count FROM sessions").get());
    const count = row?.["count"];
    return typeof count === "number" ? count : 0;
  }

  updateSessionMeta(options: {
    readonly id: SessionId;
    readonly title?: string | undefined;
    readonly systemPrompt?: string | undefined;
    readonly activeProvider?: ProviderId | undefined;
    readonly activeModel?: string | undefined;
  }): void {
    const now = new Date().toISOString();
    const existing = this.getSession(options.id);
    if (!existing) {
      return;
    }
    this.db
      .query(
        `UPDATE sessions SET title = ?, system_prompt = ?, active_provider = ?, active_model = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        options.title ?? existing.title,
        options.systemPrompt ?? existing.systemPrompt,
        options.activeProvider ?? existing.activeProvider ?? null,
        options.activeModel ?? existing.activeModel ?? null,
        now,
        options.id,
      );
  }

  appendTurn(options: {
    readonly sessionId: SessionId;
    readonly parentTurnId?: TurnId | undefined;
    readonly seq?: number | undefined;
    readonly role: MessageRole;
    readonly content: string;
    readonly provider?: ProviderId | undefined;
    readonly model?: string | undefined;
    readonly sources?: readonly SourceCitation[] | undefined;
    readonly toolCalls?: readonly ToolCallSpec[] | undefined;
    readonly toolCallId?: string | undefined;
    readonly toolName?: string | undefined;
    readonly inputTokens?: number | undefined;
    readonly outputTokens?: number | undefined;
    readonly latencyMs?: number | undefined;
    readonly contextStrategy?: ContextStrategy | undefined;
  }): TurnRecord {
    const now = new Date().toISOString();
    const maxRow = toRawRow(
      this.db
        .query("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM turns WHERE session_id = ?")
        .get(options.sessionId),
    );
    const nextSeq =
      options.seq ?? (typeof maxRow?.["max_seq"] === "number" ? maxRow["max_seq"] + 1 : 1);
    const id = newTurnId();
    const sources = options.sources ?? [];
    const toolCalls = options.toolCalls ?? [];

    this.db
      .query(
        `INSERT INTO turns (id, session_id, parent_turn_id, seq, role, content, provider, model, sources_json, tool_calls_json, tool_call_id, tool_name, input_tokens, output_tokens, latency_ms, context_strategy, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        options.sessionId,
        options.parentTurnId ?? null,
        nextSeq,
        options.role,
        options.content,
        options.provider ?? null,
        options.model ?? null,
        JSON.stringify(sources),
        JSON.stringify(toolCalls),
        options.toolCallId ?? null,
        options.toolName ?? null,
        options.inputTokens ?? 0,
        options.outputTokens ?? 0,
        options.latencyMs ?? 0,
        options.contextStrategy ?? null,
        now,
      );

    this.db
      .query("INSERT INTO turns_fts (turn_id, session_id, content) VALUES (?, ?, ?)")
      .run(id, options.sessionId, options.content);
    this.db.query("UPDATE sessions SET updated_at = ? WHERE id = ?").run(now, options.sessionId);

    return {
      id,
      sessionId: options.sessionId,
      parentTurnId: options.parentTurnId,
      seq: nextSeq,
      role: options.role,
      content: options.content,
      provider: options.provider,
      model: options.model,
      sources,
      toolCalls,
      toolCallId: options.toolCallId,
      toolName: options.toolName,
      inputTokens: options.inputTokens ?? 0,
      outputTokens: options.outputTokens ?? 0,
      latencyMs: options.latencyMs ?? 0,
      contextStrategy: options.contextStrategy,
      createdAt: now,
    };
  }

  setTurnToolCalls(turnId: TurnId, toolCalls: readonly ToolCallSpec[]): void {
    this.db
      .query("UPDATE turns SET tool_calls_json = ? WHERE id = ?")
      .run(JSON.stringify(toolCalls), turnId);
  }

  listTurns(sessionId: SessionId, limit?: number): readonly TurnRecord[] {
    const rows = toRawRows(
      limit !== undefined
        ? this.db
            .query(
              "SELECT * FROM (SELECT * FROM turns WHERE session_id = ? ORDER BY seq DESC LIMIT ?) ORDER BY seq ASC",
            )
            .all(sessionId, limit)
        : this.db.query("SELECT * FROM turns WHERE session_id = ? ORDER BY seq ASC").all(sessionId),
    );
    return rows.map(mapTurnRow);
  }

  searchTurns(query: string, limit = 20): readonly SessionSearchHit[] {
    const cleaned = query.trim().replaceAll('"', " ");
    if (!cleaned) {
      return [];
    }
    try {
      const rows = toRawRows(
        this.db
          .query(
            `SELECT t.session_id, s.title, t.seq, t.role,
                    snippet(turns_fts, 2, '[', ']', '...', 18) AS snippet, t.created_at AS updated_at
             FROM turns_fts
             JOIN turns t ON t.id = turns_fts.turn_id
             JOIN sessions s ON s.id = t.session_id
             WHERE turns_fts MATCH ?
             ORDER BY t.created_at DESC LIMIT ?`,
          )
          .all(`"${cleaned}"`, limit),
      );
      return rows.map(mapSearchHitRow);
    } catch {
      // no-excuse-ok: catch (fallback to LIKE if FTS5 query syntax rejects special tokens)
      const likeRows = toRawRows(
        this.db
          .query(
            `SELECT t.session_id, s.title, t.seq, t.role, substr(t.content, 1, 140) AS snippet, t.created_at AS updated_at
             FROM turns t JOIN sessions s ON s.id = t.session_id
             WHERE t.content LIKE ? ORDER BY t.created_at DESC LIMIT ?`,
          )
          .all(`%${query.trim()}%`, limit),
      );
      return likeRows.map(mapSearchHitRow);
    }
  }
}
