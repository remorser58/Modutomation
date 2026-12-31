import { version } from "../../package.json";
import { appendFileSync } from "node:fs";
import { checkPrivateFile, ensurePrivateDir } from "../core/private-fs.ts";
import { dirname, join } from "node:path";
import { generateUuidV7, type SessionId, type TokenUsage } from "../core/types.ts";
import type { HarnessLinkRecord } from "../session/types.ts";
import { encodeCwdPath, sessionFileId } from "./paths.ts";

export type ClaudeMirrorTurnInput = {
  readonly rootDir: string;
  readonly sessionId: SessionId;
  readonly cwd: string;
  readonly seq: number;
  readonly userText: string;
  readonly assistantText: string;
  readonly model: string;
  readonly usage: TokenUsage;
  readonly timestampIso: string;
  readonly existingLink?: HarnessLinkRecord | undefined;
};

export function writeClaudeSessionTurn(input: ClaudeMirrorTurnInput): HarnessLinkRecord {
  const filePath =
    input.existingLink?.filePath ||
    join(
      input.rootDir,
      "projects",
      encodeCwdPath(input.cwd, "claude"),
      `${sessionFileId(input.sessionId)}.jsonl`,
    );
  ensurePrivateDir(dirname(filePath));
  checkPrivateFile(filePath);

  const parentUuid = input.existingLink?.lastEntryId || null;
  const userUuid = generateUuidV7();
  const assistantUuid = generateUuidV7();

  const userEvent = {
    parentUuid,
    isSidechain: false,
    type: "user",
    uuid: userUuid,
    timestamp: input.timestampIso,
    userType: "external",
    entrypoint: "modutomation",
    cwd: input.cwd,
    sessionId: input.sessionId,
    version: `modutomation-${version}`,
    message: {
      role: "user",
      content: [{ type: "text", text: input.userText }],
    },
  };

  const assistantEvent = {
    parentUuid: userUuid,
    isSidechain: false,
    type: "assistant",
    uuid: assistantUuid,
    timestamp: input.timestampIso,
    userType: "external",
    entrypoint: "modutomation",
    cwd: input.cwd,
    sessionId: input.sessionId,
    version: `modutomation-${version}`,
    message: {
      id: `msg_${assistantUuid.replaceAll("-", "").slice(0, 20)}`,
      type: "message",
      role: "assistant",
      model: input.model,
      stop_reason: "end_turn",
      usage: {
        input_tokens: input.usage.inputTokens,
        output_tokens: input.usage.outputTokens,
      },
      content: [{ type: "text", text: input.assistantText }],
    },
  };

  const lastPromptEvent = {
    type: "last-prompt",
    lastPrompt: input.userText,
    leafUuid: assistantUuid,
    sessionId: input.sessionId,
  };

  const lines = [
    JSON.stringify(userEvent),
    JSON.stringify(assistantEvent),
    JSON.stringify(lastPromptEvent),
  ];
  appendFileSync(filePath, `${lines.join("\n")}\n`, {
    encoding: "utf8",
    mode: 0o600,
    flag: input.existingLink ? "a" : "ax",
  });

  return {
    sessionId: input.sessionId,
    target: "claude",
    filePath,
    lastSyncedSeq: input.seq,
    lastEntryId: assistantUuid,
    ordinal: (input.existingLink?.ordinal ?? 0) + 2,
    updatedAt: input.timestampIso,
  };
}
