import type { Database } from "bun:sqlite";
import {
  asSessionId,
  type HarnessTarget,
  type ProviderConvId,
  type ProviderId,
  type ResponseId,
  type SessionId,
  type TurnId,
} from "../core/types.ts";
import {
  mapBindingRow,
  mapHarnessLinkRow,
  mapSummaryRow,
  toRawRow,
  toRawRows,
} from "./store-mappers.ts";
import type { HarnessLinkRecord, ProviderBindingRecord, SessionSummaryRecord } from "./types.ts";

export class SessionLinksRepo {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  getBinding(sessionId: SessionId, provider: ProviderId): ProviderBindingRecord | undefined {
    const row = toRawRow(
      this.db
        .query("SELECT * FROM provider_bindings WHERE session_id = ? AND provider = ?")
        .get(sessionId, provider),
    );
    return row ? mapBindingRow(row) : undefined;
  }

  upsertBinding(options: {
    readonly sessionId: SessionId;
    readonly provider: ProviderId;
    readonly upstreamConvId: ProviderConvId;
    readonly syncedSeq: number;
    readonly turnCount: number;
  }): void {
    const now = new Date().toISOString();
    this.db
      .query(
        `INSERT INTO provider_bindings (session_id, provider, upstream_conv_id, synced_seq, turn_count, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id, provider) DO UPDATE SET
           upstream_conv_id = excluded.upstream_conv_id,
           synced_seq = excluded.synced_seq,
           turn_count = excluded.turn_count,
           updated_at = excluded.updated_at`,
      )
      .run(
        options.sessionId,
        options.provider,
        options.upstreamConvId,
        options.syncedSeq,
        options.turnCount,
        now,
      );
  }

  deleteBinding(sessionId: SessionId, provider: ProviderId): void {
    this.db
      .query("DELETE FROM provider_bindings WHERE session_id = ? AND provider = ?")
      .run(sessionId, provider);
  }

  getSummary(sessionId: SessionId): SessionSummaryRecord | undefined {
    const row = toRawRow(
      this.db.query("SELECT * FROM session_summaries WHERE session_id = ?").get(sessionId),
    );
    return row ? mapSummaryRow(row) : undefined;
  }

  upsertSummary(sessionId: SessionId, upToSeq: number, summaryText: string): void {
    const now = new Date().toISOString();
    this.db
      .query(
        `INSERT INTO session_summaries (session_id, up_to_seq, summary_text, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           up_to_seq = excluded.up_to_seq,
           summary_text = excluded.summary_text,
           updated_at = excluded.updated_at`,
      )
      .run(sessionId, upToSeq, summaryText, now);
  }

  lookupPrefixHash(
    prefixHash: string,
  ): { readonly sessionId: SessionId; readonly turnSeq: number } | undefined {
    const row = toRawRow(
      this.db
        .query("SELECT session_id, turn_seq FROM prefix_hashes WHERE prefix_hash = ?")
        .get(prefixHash),
    );
    if (!row || typeof row["session_id"] !== "string" || typeof row["turn_seq"] !== "number") {
      return undefined;
    }
    return { sessionId: asSessionId(row["session_id"]), turnSeq: row["turn_seq"] };
  }

  savePrefixHash(prefixHash: string, sessionId: SessionId, turnSeq: number): void {
    const now = new Date().toISOString();
    this.db
      .query(
        `INSERT INTO prefix_hashes (prefix_hash, session_id, turn_seq, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(prefix_hash) DO UPDATE SET
           session_id = excluded.session_id,
           turn_seq = excluded.turn_seq,
           updated_at = excluded.updated_at`,
      )
      .run(prefixHash, sessionId, turnSeq, now);
  }

  lookupResponseLink(responseId: ResponseId): SessionId | undefined {
    const row = toRawRow(
      this.db.query("SELECT session_id FROM response_links WHERE response_id = ?").get(responseId),
    );
    return typeof row?.["session_id"] === "string" ? asSessionId(row["session_id"]) : undefined;
  }

  saveResponseLink(responseId: ResponseId, sessionId: SessionId, turnId: TurnId): void {
    const now = new Date().toISOString();
    this.db
      .query(
        `INSERT OR REPLACE INTO response_links (response_id, session_id, turn_id, created_at) VALUES (?, ?, ?, ?)`,
      )
      .run(responseId, sessionId, turnId, now);
  }

  getHarnessLink(sessionId: SessionId, target: HarnessTarget): HarnessLinkRecord | undefined {
    const row = toRawRow(
      this.db
        .query("SELECT * FROM harness_links WHERE session_id = ? AND target = ?")
        .get(sessionId, target),
    );
    return row ? mapHarnessLinkRow(row) : undefined;
  }

  upsertHarnessLink(link: HarnessLinkRecord): void {
    this.db
      .query(
        `INSERT INTO harness_links (session_id, target, file_path, last_synced_seq, last_entry_id, ordinal, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id, target) DO UPDATE SET
           file_path = excluded.file_path,
           last_synced_seq = excluded.last_synced_seq,
           last_entry_id = excluded.last_entry_id,
           ordinal = excluded.ordinal,
           updated_at = excluded.updated_at`,
      )
      .run(
        link.sessionId,
        link.target,
        link.filePath,
        link.lastSyncedSeq,
        link.lastEntryId,
        link.ordinal,
        link.updatedAt,
      );
  }

  listHarnessLinks(sessionId?: SessionId): readonly HarnessLinkRecord[] {
    const rows = toRawRows(
      sessionId
        ? this.db
            .query("SELECT * FROM harness_links WHERE session_id = ? ORDER BY updated_at DESC")
            .all(sessionId)
        : this.db.query("SELECT * FROM harness_links ORDER BY updated_at DESC LIMIT 100").all(),
    );
    return rows.map(mapHarnessLinkRow);
  }
}
