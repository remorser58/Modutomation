import { z } from "zod";
import {
  asProviderConvId,
  asSessionId,
  asTurnId,
  CONTEXT_STRATEGIES,
  HARNESS_TARGETS,
  MESSAGE_ROLES,
  PROVIDER_IDS,
  type ContextStrategy,
  type HarnessTarget,
  type MessageRole,
  type ProviderId,
  type SourceCitation,
  type ToolCallSpec,
} from "../core/types.ts";
import type {
  HarnessLinkRecord,
  ProviderBindingRecord,
  SessionRecord,
  SessionSearchHit,
  SessionSummaryRecord,
  TurnRecord,
} from "./types.ts";

export type RawRow = Record<string, unknown>;

const SourceListSchema = z.array(z.object({ title: z.string(), url: z.string() }));
const ToolCallListSchema = z.array(
  z.object({
    id: z.string(),
    type: z.literal("function"),
    function: z.object({ name: z.string(), arguments: z.string() }),
  }),
);

export function toRawRow(row: unknown): RawRow | undefined {
  if (typeof row === "object" && row !== null && !Array.isArray(row)) {
    return Object.fromEntries(Object.entries(row));
  }
  return undefined;
}

export function toRawRows(rows: unknown): readonly RawRow[] {
  if (!Array.isArray(rows)) {
    return [];
  }
  const out: RawRow[] = [];
  for (const item of rows) {
    const rec = toRawRow(item);
    if (rec) {
      out.push(rec);
    }
  }
  return out;
}

function strVal(val: unknown, fallback = ""): string {
  if (typeof val === "string") {
    return val;
  }
  if (typeof val === "number") {
    return String(val);
  }
  return fallback;
}

function strOrUndef(val: unknown): string | undefined {
  return typeof val === "string" && val.length > 0 ? val : undefined;
}

function numVal(val: unknown): number {
  return typeof val === "number" ? val : 0;
}

function parseProvider(val: unknown): ProviderId | undefined {
  return typeof val === "string" ? PROVIDER_IDS.find((p) => p === val) : undefined;
}

function parseRole(val: unknown): MessageRole {
  if (typeof val === "string") {
    const found = MESSAGE_ROLES.find((r) => r === val);
    if (found) {
      return found;
    }
  }
  return "user";
}

function parseStrategy(val: unknown): ContextStrategy | undefined {
  return typeof val === "string" ? CONTEXT_STRATEGIES.find((s) => s === val) : undefined;
}

function parseHarnessTarget(val: unknown): HarnessTarget {
  if (typeof val === "string") {
    const found = HARNESS_TARGETS.find((t) => t === val);
    if (found) {
      return found;
    }
  }
  return "modu-jsonl";
}

function parseSources(raw: unknown): readonly SourceCitation[] {
  if (typeof raw !== "string" || !raw) {
    return [];
  }
  try {
    const parsed = SourceListSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : [];
  } catch {
    // no-excuse-ok: catch (corrupt JSON column defaults to empty sources)
    return [];
  }
}

function parseToolCalls(raw: unknown): readonly ToolCallSpec[] {
  if (typeof raw !== "string" || !raw) {
    return [];
  }
  try {
    const parsed = ToolCallListSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : [];
  } catch {
    // no-excuse-ok: catch (corrupt JSON column defaults to empty tool calls)
    return [];
  }
}

export function mapSessionRow(row: RawRow): SessionRecord {
  const parentRaw = strOrUndef(row["parent_session_id"]);
  const branchRaw = row["branch_from_turn_seq"];
  return {
    id: asSessionId(strVal(row["id"])),
    title: strVal(row["title"], "새 세션"),
    cwd: strVal(row["cwd"], "."),
    parentSessionId: parentRaw ? asSessionId(parentRaw) : undefined,
    branchFromTurnSeq: typeof branchRaw === "number" ? branchRaw : undefined,
    systemPrompt: strVal(row["system_prompt"]),
    activeProvider: parseProvider(row["active_provider"]),
    activeModel: strOrUndef(row["active_model"]),
    createdAt: strVal(row["created_at"]),
    updatedAt: strVal(row["updated_at"]),
  };
}

export function mapTurnRow(row: RawRow): TurnRecord {
  const parentRaw = strOrUndef(row["parent_turn_id"]);
  return {
    id: asTurnId(strVal(row["id"])),
    sessionId: asSessionId(strVal(row["session_id"])),
    parentTurnId: parentRaw ? asTurnId(parentRaw) : undefined,
    seq: numVal(row["seq"]),
    role: parseRole(row["role"]),
    content: strVal(row["content"]),
    provider: parseProvider(row["provider"]),
    model: strOrUndef(row["model"]),
    sources: parseSources(row["sources_json"]),
    toolCalls: parseToolCalls(row["tool_calls_json"]),
    toolCallId: strOrUndef(row["tool_call_id"]),
    toolName: strOrUndef(row["tool_name"]),
    inputTokens: numVal(row["input_tokens"]),
    outputTokens: numVal(row["output_tokens"]),
    latencyMs: numVal(row["latency_ms"]),
    contextStrategy: parseStrategy(row["context_strategy"]),
    createdAt: strVal(row["created_at"]),
  };
}

export function mapBindingRow(row: RawRow): ProviderBindingRecord {
  return {
    sessionId: asSessionId(strVal(row["session_id"])),
    provider: parseProvider(row["provider"]) ?? "adot",
    upstreamConvId: asProviderConvId(strVal(row["upstream_conv_id"])),
    syncedSeq: numVal(row["synced_seq"]),
    turnCount: numVal(row["turn_count"]),
    updatedAt: strVal(row["updated_at"]),
  };
}

export function mapSummaryRow(row: RawRow): SessionSummaryRecord {
  return {
    sessionId: asSessionId(strVal(row["session_id"])),
    upToSeq: numVal(row["up_to_seq"]),
    summaryText: strVal(row["summary_text"]),
    updatedAt: strVal(row["updated_at"]),
  };
}

export function mapHarnessLinkRow(row: RawRow): HarnessLinkRecord {
  return {
    sessionId: asSessionId(strVal(row["session_id"])),
    target: parseHarnessTarget(row["target"]),
    filePath: strVal(row["file_path"]),
    lastSyncedSeq: numVal(row["last_synced_seq"]),
    lastEntryId: strVal(row["last_entry_id"]),
    ordinal: numVal(row["ordinal"]),
    updatedAt: strVal(row["updated_at"]),
  };
}

export function mapSearchHitRow(row: RawRow): SessionSearchHit {
  return {
    sessionId: asSessionId(strVal(row["session_id"])),
    title: strVal(row["title"], "세션"),
    seq: numVal(row["seq"]),
    role: parseRole(row["role"]),
    snippet: strVal(row["snippet"]),
    updatedAt: strVal(row["updated_at"]),
  };
}
