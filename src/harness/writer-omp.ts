import { appendFileSync, existsSync } from "node:fs";
import { checkPrivateFile, ensurePrivateDir } from "../core/private-fs.ts";
import { dirname, join } from "node:path";
import {
  generateUuidV7,
  type HarnessTarget,
  type SessionId,
  type TokenUsage,
} from "../core/types.ts";
import type { HarnessLinkRecord } from "../session/types.ts";
import { encodeCwdPath, sessionFileId } from "./paths.ts";

export type OmpMirrorTurnInput = {
  readonly target: Extract<HarnessTarget, "omp" | "senpi" | "pi">;
  readonly rootDir: string;
  readonly homeDir?: string | undefined;
  readonly sessionId: SessionId;
  readonly title: string;
  readonly cwd: string;
  readonly seq: number;
  readonly userText: string;
  readonly assistantText: string;
  readonly model: string;
  readonly usage: TokenUsage;
  readonly timestampIso: string;
  readonly existingLink?: HarnessLinkRecord | undefined;
};

function sanitizeTimestampForFilename(iso: string): string {
  return iso.replaceAll(":", "-").replaceAll(".", "-");
}

function shortHexId(): string {
  return generateUuidV7().replaceAll("-", "").slice(-8);
}

export function writeOmpSessionTurn(input: OmpMirrorTurnInput): HarnessLinkRecord {
  const filePath =
    input.existingLink?.filePath ||
    join(
      input.rootDir,
      "sessions",
      encodeCwdPath(input.cwd, input.target, input.homeDir),
      `${sanitizeTimestampForFilename(input.timestampIso)}_${sessionFileId(input.sessionId)}.jsonl`,
    );

  ensurePrivateDir(dirname(filePath));
  checkPrivateFile(filePath);
  const lines: string[] = [];
  let parentId = input.existingLink?.lastEntryId || "";

  if (!existsSync(filePath)) {
    const modelChangeId = shortHexId();
    const sessionLine = {
      type: "session",
      version: 3,
      id: input.sessionId,
      timestamp: input.timestampIso,
      cwd: input.cwd,
      title: input.title,
      titleSource: "modutomation",
    };
    const modelLine = {
      type: "model_change",
      id: modelChangeId,
      parentId: null,
      timestamp: input.timestampIso,
      provider: "modutomation",
      modelId: input.model,
      model: input.model,
      role: "default",
      resolvedModelIsFallback: false,
    };
    lines.push(JSON.stringify(sessionLine), JSON.stringify(modelLine));
    parentId = modelChangeId;
  }

  const nowMs = Date.parse(input.timestampIso) || Date.now();
  const userEntryId = shortHexId();
  const assistantEntryId = shortHexId();

  const userLine = {
    type: "message",
    id: userEntryId,
    parentId: parentId || null,
    timestamp: input.timestampIso,
    message: {
      role: "user",
      content: [{ type: "text", text: input.userText }],
      timestamp: nowMs,
    },
  };

  const assistantLine = {
    type: "message",
    id: assistantEntryId,
    parentId: userEntryId,
    timestamp: input.timestampIso,
    message: {
      role: "assistant",
      content: [{ type: "text", text: input.assistantText }],
      api: "openai-completions",
      provider: "modutomation",
      model: input.model,
      usage: {
        input: input.usage.inputTokens,
        output: input.usage.outputTokens,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: input.usage.totalTokens,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: nowMs,
      completedAt: nowMs,
    },
  };

  lines.push(JSON.stringify(userLine), JSON.stringify(assistantLine));
  appendFileSync(filePath, `${lines.join("\n")}\n`, {
    encoding: "utf8",
    mode: 0o600,
    flag: input.existingLink ? "a" : "ax",
  });

  return {
    sessionId: input.sessionId,
    target: input.target,
    filePath,
    lastSyncedSeq: input.seq,
    lastEntryId: assistantEntryId,
    ordinal: (input.existingLink?.ordinal ?? 0) + 2,
    updatedAt: input.timestampIso,
  };
}
