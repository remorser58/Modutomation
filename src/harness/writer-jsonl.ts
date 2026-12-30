import { appendFileSync, existsSync } from "node:fs";
import { checkPrivateFile, ensurePrivateDir } from "../core/private-fs.ts";
import { dirname, join } from "node:path";
import type {
  ContextStrategy,
  ProviderId,
  SessionId,
  SourceCitation,
  TokenUsage,
} from "../core/types.ts";
import type { HarnessLinkRecord } from "../session/types.ts";
import { sessionFileId } from "./paths.ts";

export type JsonlMirrorTurnInput = {
  readonly rootDir: string;
  readonly sessionId: SessionId;
  readonly title: string;
  readonly cwd: string;
  readonly seq: number;
  readonly userText: string;
  readonly assistantText: string;
  readonly provider: ProviderId;
  readonly model: string;
  readonly usage: TokenUsage;
  readonly sources: readonly SourceCitation[];
  readonly contextStrategy: ContextStrategy;
  readonly latencyMs: number;
  readonly fallbackUsed: boolean;
  readonly timestampIso: string;
  readonly existingLink?: HarnessLinkRecord | undefined;
};

export function writeModuJsonlTurn(input: JsonlMirrorTurnInput): HarnessLinkRecord {
  const filePath =
    input.existingLink?.filePath || join(input.rootDir, `${sessionFileId(input.sessionId)}.jsonl`);
  ensurePrivateDir(dirname(filePath));
  checkPrivateFile(filePath);

  const lines: string[] = [];
  if (!existsSync(filePath)) {
    lines.push(
      JSON.stringify({
        type: "session_meta",
        sessionId: input.sessionId,
        title: input.title,
        cwd: input.cwd,
        timestamp: input.timestampIso,
        format: "modutomation-v1",
      }),
    );
  }

  lines.push(
    JSON.stringify({
      type: "turn",
      sessionId: input.sessionId,
      seq: input.seq,
      timestamp: input.timestampIso,
      provider: input.provider,
      model: input.model,
      contextStrategy: input.contextStrategy,
      fallbackUsed: input.fallbackUsed,
      latencyMs: input.latencyMs,
      usage: input.usage,
      userText: input.userText,
      assistantText: input.assistantText,
      sources: input.sources,
    }),
  );

  appendFileSync(filePath, `${lines.join("\n")}\n`, {
    encoding: "utf8",
    mode: 0o600,
    flag: input.existingLink ? "a" : "ax",
  });

  return {
    sessionId: input.sessionId,
    target: "modu-jsonl",
    filePath,
    lastSyncedSeq: input.seq,
    lastEntryId: String(input.seq),
    ordinal: (input.existingLink?.ordinal ?? 0) + 1,
    updatedAt: input.timestampIso,
  };
}
