import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { ModuHarnessError } from "../core/errors.ts";
import { assertNever, type HarnessTarget, type MessageRole } from "../core/types.ts";
import { compactTurnsDeterministically } from "../session/compactor.ts";
import type { SessionStore } from "../session/store.ts";
import type { SessionRecord } from "../session/types.ts";

export type ImportedTurn = {
  readonly role: Extract<MessageRole, "user" | "assistant">;
  readonly content: string;
};

export type ParsedHarnessSession = {
  readonly platform: HarnessTarget;
  readonly sourceId: string;
  readonly cwd: string;
  readonly title: string;
  readonly turns: readonly ImportedTurn[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractContentText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((item) => {
        if (isRecord(item)) {
          const t = item["text"] ?? item["content"];
          return typeof t === "string" ? t : "";
        }
        return "";
      })
      .filter((s) => s.length > 0)
      .join("\n");
  }
  return "";
}

function readJsonlRecords(
  filePath: string,
  target: HarnessTarget,
): readonly Record<string, unknown>[] {
  if (!existsSync(filePath)) {
    throw new ModuHarnessError(target, `세션 파일을 찾을 수 없습니다: ${filePath}`);
  }
  const raw = readFileSync(filePath, "utf8");
  const rows: Record<string, unknown>[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isRecord(parsed)) {
        rows.push(parsed);
      }
    } catch {
      // no-excuse-ok: catch (skip malformed JSONL line during read-only import)
    }
  }
  return rows;
}

export function parseHarnessSessionFile(
  platform: HarnessTarget,
  filePath: string,
): ParsedHarnessSession {
  const rows = readJsonlRecords(filePath, platform);
  let sourceId = basename(filePath, ".jsonl");
  let cwd = ".";
  let title = "";
  const turns: ImportedTurn[] = [];

  for (const row of rows) {
    const type = typeof row["type"] === "string" ? row["type"] : "";
    switch (platform) {
      case "omp":
      case "senpi":
      case "pi": {
        if (type === "session") {
          if (typeof row["id"] === "string" && row["id"]) {
            sourceId = row["id"];
          }
          if (typeof row["cwd"] === "string" && row["cwd"]) {
            cwd = row["cwd"];
          }
          if (typeof row["title"] === "string" && row["title"]) {
            title = row["title"];
          }
        } else if (type === "message" && isRecord(row["message"])) {
          const role = row["message"]["role"];
          const text = extractContentText(row["message"]["content"]).trim();
          if ((role === "user" || role === "assistant") && text) {
            turns.push({ role, content: text });
          }
        }
        break;
      }
      case "codex": {
        const payload = isRecord(row["payload"]) ? row["payload"] : undefined;
        if (type === "session_meta" && payload) {
          if (typeof payload["id"] === "string" && payload["id"]) {
            sourceId = payload["id"];
          }
          if (typeof payload["cwd"] === "string" && payload["cwd"]) {
            cwd = payload["cwd"];
          }
        } else if (type === "response_item" && payload && payload["type"] === "message") {
          const role = payload["role"];
          const text = extractContentText(payload["content"]).trim();
          if ((role === "user" || role === "assistant") && text) {
            turns.push({ role, content: text });
          }
        }
        break;
      }
      case "claude": {
        if (typeof row["sessionId"] === "string" && row["sessionId"]) {
          sourceId = row["sessionId"];
        }
        if (typeof row["cwd"] === "string" && row["cwd"]) {
          cwd = row["cwd"];
        }
        if ((type === "user" || type === "assistant") && isRecord(row["message"])) {
          const role = row["message"]["role"];
          const text = extractContentText(row["message"]["content"]).trim();
          if ((role === "user" || role === "assistant") && text) {
            turns.push({ role, content: text });
          }
        }
        break;
      }
      case "modu-jsonl": {
        if (type === "session_meta") {
          if (typeof row["sessionId"] === "string" && row["sessionId"]) {
            sourceId = row["sessionId"];
          }
          if (typeof row["cwd"] === "string" && row["cwd"]) {
            cwd = row["cwd"];
          }
          if (typeof row["title"] === "string" && row["title"]) {
            title = row["title"];
          }
        } else if (type === "turn") {
          if (typeof row["userText"] === "string" && row["userText"].trim()) {
            turns.push({ role: "user", content: row["userText"].trim() });
          }
          if (typeof row["assistantText"] === "string" && row["assistantText"].trim()) {
            turns.push({ role: "assistant", content: row["assistantText"].trim() });
          }
        }
        break;
      }
      default:
        assertNever(platform);
    }
  }

  const finalTitle =
    title ||
    turns.find((t) => t.role === "user")?.content.slice(0, 42) ||
    `${platform}:${sourceId.slice(0, 8)}`;
  return { platform, sourceId, cwd, title: finalTitle, turns };
}

export function importHarnessIntoStore(options: {
  readonly store: SessionStore;
  readonly parsed: ParsedHarnessSession;
  readonly compactAfterTurns?: number | undefined;
  readonly keepRecentTurns?: number | undefined;
}): SessionRecord {
  const session = options.store.createSession({
    title: options.parsed.title,
    cwd: options.parsed.cwd,
  });
  let prevId = undefined;
  const savedTurns = [];
  for (const turn of options.parsed.turns) {
    const saved = options.store.appendTurn({
      sessionId: session.id,
      parentTurnId: prevId,
      role: turn.role,
      content: turn.content,
    });
    prevId = saved.id;
    savedTurns.push(saved);
  }
  const threshold = options.compactAfterTurns ?? 14;
  const keepRecent = options.keepRecentTurns ?? 6;
  if (savedTurns.length >= threshold && savedTurns.length > keepRecent) {
    const toCompact = savedTurns.slice(0, savedTurns.length - keepRecent);
    const upToSeq = toCompact.at(-1)?.seq ?? 0;
    if (upToSeq > 0) {
      const summaryText = compactTurnsDeterministically({ turns: toCompact });
      options.store.links.upsertSummary(session.id, upToSeq, summaryText);
    }
  }
  return session;
}
