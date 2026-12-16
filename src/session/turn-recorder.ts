import { resolve } from "node:path";
import { maskSecretText } from "../core/secret-shield.ts";
import {
  newResponseId,
  type ChatMessage,
  type ChatResult,
  type HarnessTarget,
} from "../core/types.ts";
import type { CompiledContext } from "./context-compiler.ts";
import {
  isBotHubDispatchKey,
  type MneMopiMemoryWriter,
  type MneMopiTurnPayload,
} from "./mnemopi.ts";
import type { SessionStore } from "./store.ts";
import { estimateTokens, hashTranscriptPrefix } from "./tokenizer.ts";
import type { HarnessMirrorPort, SessionRecord, TurnExecuteResult, TurnRecord } from "./types.ts";

type ExecutedTurn = {
  readonly store: SessionStore;
  readonly harnessMirror: HarnessMirrorPort | undefined;
  readonly session: SessionRecord;
  readonly storedTurns: readonly TurnRecord[];
  readonly newMessages: readonly ChatMessage[];
  readonly routeRes: ChatResult;
  readonly compiled: CompiledContext;
  readonly systemPrompt: string;
  readonly cwd: string;
  readonly userKey?: string | undefined;
  readonly requestKey?: string | undefined;
  readonly memoryWriter?: MneMopiMemoryWriter | undefined;
  readonly harnessTargetsOverride?: readonly HarnessTarget[] | undefined;
  readonly compactedUpToSeq: number | undefined;
};

const MNEMOPI_BOT = "modu";

function selectMemoryUserText(
  newMessages: readonly ChatMessage[],
  storedTurns: readonly TurnRecord[],
  fallbackText: string,
): string {
  for (let i = newMessages.length - 1; i >= 0; i -= 1) {
    const message = newMessages[i];
    if (message?.role === "user" && message.content.trim().length > 0) {
      return message.content;
    }
  }
  for (let i = storedTurns.length - 1; i >= 0; i -= 1) {
    const turn = storedTurns[i];
    if (turn?.role === "user" && turn.content.trim().length > 0) {
      return turn.content;
    }
  }
  return fallbackText;
}

function recordMneMopiTurn(options: {
  readonly writer: MneMopiMemoryWriter | undefined;
  readonly requestKey?: string | undefined;
  readonly userKey?: string | undefined;
  readonly provider: ChatResult["provider"];
  readonly session: SessionRecord;
  readonly assistantTurn: TurnRecord;
  readonly assistantText: string;
  readonly cwd: string;
  readonly newMessages: readonly ChatMessage[];
  readonly storedTurns: readonly TurnRecord[];
  readonly fallbackUserText: string;
}): void {
  if (
    !options.writer ||
    isBotHubDispatchKey(options.requestKey) ||
    isBotHubDispatchKey(options.userKey)
  ) {
    return;
  }
  const sessionKey = `modu:${options.provider}:${options.session.id}`;
  const payload: MneMopiTurnPayload = {
    bot: MNEMOPI_BOT,
    id: `${sessionKey}:${options.assistantTurn.seq}`,
    user: maskSecretText(
      selectMemoryUserText(options.newMessages, options.storedTurns, options.fallbackUserText),
      true,
    ),
    assistant: maskSecretText(options.assistantText, true),
    cwd: resolve(options.session.cwd || options.cwd),
    session: sessionKey,
  };
  try {
    options.writer.writeTurn(payload);
  } catch {
    // no-excuse-ok: catch (memory writer failure must not hide or resend a completed provider turn)
    try {
      process.stderr.write("[mneMopi] memory write failed (unexpected error)\n");
    } catch {
      // no-excuse-ok: catch (diagnostic output must not break the completed turn)
    }
  }
}

function persistTurn(options: ExecutedTurn) {
  const { store, session, routeRes, compiled } = options;
  let previous = options.storedTurns.at(-1);

  for (const msg of options.newMessages) {
    previous = store.appendTurn({
      sessionId: session.id,
      parentTurnId: previous?.id,
      seq: (previous?.seq ?? 0) + 1,
      role: msg.role,
      content: msg.content,
      toolCalls: msg.toolCalls,
      toolCallId: msg.toolCallId,
      toolName: msg.toolName,
    });
  }

  const inputTokens = compiled.estimatedTokens;
  const outputTokens = estimateTokens(routeRes.text);
  const assistantTurn = store.appendTurn({
    sessionId: session.id,
    parentTurnId: previous?.id,
    seq: (previous?.seq ?? 0) + 1,
    role: "assistant",
    content: routeRes.text,
    provider: routeRes.provider,
    model: routeRes.model,
    sources: routeRes.sources,
    inputTokens,
    outputTokens,
    latencyMs: routeRes.latencyMs,
    contextStrategy: compiled.strategy,
  });

  const userTurn = options.newMessages.length > 0 && previous ? previous : assistantTurn;
  store.updateSessionMeta({
    id: session.id,
    systemPrompt: options.systemPrompt,
    activeProvider: routeRes.provider,
    activeModel: routeRes.model,
  });

  if (routeRes.conversationId) {
    store.links.upsertBinding({
      sessionId: session.id,
      provider: routeRes.provider,
      upstreamConvId: routeRes.conversationId,
      syncedSeq: assistantTurn.seq,
      turnCount: compiled.turnHint,
    });
  }

  const updatedTurns = store.listTurns(session.id);
  const hashScope = options.userKey ?? options.cwd;
  const prefixPairs = updatedTurns.map((t) => ({ role: t.role, content: t.content }));
  store.links.savePrefixHash(
    hashTranscriptPrefix(hashScope, prefixPairs),
    session.id,
    assistantTurn.seq,
  );

  const responseId = newResponseId();
  store.links.saveResponseLink(responseId, session.id, assistantTurn.id);

  const usage = { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens };
  return { responseId, userTurn, assistantTurn, usage };
}

export function recordExecutedTurn(options: ExecutedTurn): TurnExecuteResult {
  const { store, session, routeRes, compiled } = options;
  const persist = store.getDatabase().transaction(persistTurn);
  const { responseId, userTurn, assistantTurn, usage } = persist.immediate(options);

  const latestUserText =
    options.newMessages
      .filter((m) => m.role === "user")
      .map((m) => m.content)
      .join("\n\n") || userTurn.content;

  const harnessResults =
    options.harnessMirror?.mirrorTurn({
      sessionId: session.id,
      title: session.title,
      cwd: session.cwd,
      seq: assistantTurn.seq,
      userText: latestUserText,
      assistantText: routeRes.text,
      provider: routeRes.provider,
      model: routeRes.model,
      usage,
      sources: routeRes.sources,
      contextStrategy: compiled.strategy,
      latencyMs: routeRes.latencyMs,
      fallbackUsed: routeRes.fallbackUsed,
      timestampIso: assistantTurn.createdAt,
      targetsOverride: options.harnessTargetsOverride,
    }) ?? [];

  recordMneMopiTurn({
    writer: options.memoryWriter,
    requestKey: options.requestKey,
    userKey: options.userKey,
    provider: routeRes.provider,
    session,
    assistantTurn,
    assistantText: routeRes.text,
    cwd: options.cwd,
    newMessages: options.newMessages,
    storedTurns: options.storedTurns,
    fallbackUserText: latestUserText,
  });

  return {
    session: store.getSession(session.id) ?? session,
    responseId,
    userTurn,
    assistantTurn,
    provider: routeRes.provider,
    model: routeRes.model,
    upstreamConvId: routeRes.conversationId,
    contextStrategy: compiled.strategy,
    fallbackUsed: routeRes.fallbackUsed,
    latencyMs: routeRes.latencyMs,
    sources: routeRes.sources,
    usage,
    attempts: routeRes.attempts,
    harnessResults,
    compactedUpToSeq: options.compactedUpToSeq,
  };
}
