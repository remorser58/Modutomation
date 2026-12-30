import { version } from "../../package.json";
import { appendFileSync, existsSync } from "node:fs";
import { checkPrivateFile, ensurePrivateDir } from "../core/private-fs.ts";
import { dirname, join } from "node:path";
import { generateUuidV7, type SessionId, type TokenUsage } from "../core/types.ts";
import type { HarnessLinkRecord } from "../session/types.ts";
import { sessionFileId } from "./paths.ts";

export type CodexMirrorTurnInput = {
  readonly rootDir: string;
  readonly sessionId: SessionId;
  readonly cwd: string;
  readonly seq: number;
  readonly userText: string;
  readonly assistantText: string;
  readonly provider: string;
  readonly model: string;
  readonly usage: TokenUsage;
  readonly timestampIso: string;
  readonly existingLink?: HarnessLinkRecord | undefined;
};

function buildCodexFilePath(rootDir: string, sessionId: SessionId, iso: string): string {
  const date = new Date(iso);
  const yyyy = String(date.getFullYear());
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  const hh = String(date.getHours()).padStart(2, "0");
  const min = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  return join(
    rootDir,
    "sessions",
    yyyy,
    mm,
    dd,
    `rollout-${yyyy}-${mm}-${dd}T${hh}-${min}-${ss}-${sessionFileId(sessionId)}.jsonl`,
  );
}

export function writeCodexSessionTurn(input: CodexMirrorTurnInput): HarnessLinkRecord {
  const filePath =
    input.existingLink?.filePath ||
    buildCodexFilePath(input.rootDir, input.sessionId, input.timestampIso);
  ensurePrivateDir(dirname(filePath));
  checkPrivateFile(filePath);

  const lines: string[] = [];
  let ordinal = input.existingLink?.ordinal ?? 0;

  if (!existsSync(filePath)) {
    const meta = {
      timestamp: input.timestampIso,
      ordinal,
      type: "session_meta",
      payload: {
        session_id: input.sessionId,
        id: input.sessionId,
        timestamp: input.timestampIso,
        cwd: input.cwd,
        originator: "Modutomation",
        cli_version: version,
        source: "cli",
        model_provider: "modutomation",
        model: input.model,
      },
    };
    lines.push(JSON.stringify(meta));
    ordinal += 1;
  }

  const userMsgId = generateUuidV7();
  const assistantMsgId = generateUuidV7();

  lines.push(
    JSON.stringify({
      timestamp: input.timestampIso,
      ordinal: ordinal++,
      type: "response_item",
      payload: {
        type: "message",
        id: userMsgId,
        role: "user",
        content: [{ type: "input_text", text: input.userText }],
      },
    }),
    JSON.stringify({
      timestamp: input.timestampIso,
      ordinal: ordinal++,
      type: "event_msg",
      payload: { type: "user_message", message: input.userText },
    }),
    JSON.stringify({
      timestamp: input.timestampIso,
      ordinal: ordinal++,
      type: "response_item",
      payload: {
        type: "message",
        id: assistantMsgId,
        role: "assistant",
        provider: `modutomation:${input.provider}`,
        model: input.model,
        content: [{ type: "output_text", text: input.assistantText }],
        usage: {
          input: input.usage.inputTokens,
          output: input.usage.outputTokens,
          total_tokens: input.usage.totalTokens,
        },
      },
    }),
    JSON.stringify({
      timestamp: input.timestampIso,
      ordinal: ordinal++,
      type: "event_msg",
      payload: { type: "agent_message", message: input.assistantText },
    }),
  );

  appendFileSync(filePath, `${lines.join("\n")}\n`, {
    encoding: "utf8",
    mode: 0o600,
    flag: input.existingLink ? "a" : "ax",
  });

  return {
    sessionId: input.sessionId,
    target: "codex",
    filePath,
    lastSyncedSeq: input.seq,
    lastEntryId: assistantMsgId,
    ordinal,
    updatedAt: input.timestampIso,
  };
}
