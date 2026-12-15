import {
  newResponseId,
  type ChatMessage,
  type ChatResult,
  type HarnessTarget,
} from "../core/types.ts";
import type { CompiledContext } from "./context-compiler.ts";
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
  readonly harnessTargetsOverride?: readonly HarnessTarget[] | undefined;
  readonly compactedUpToSeq: number | undefined;
};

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
