import {
  newResponseId,
  type ChatMessage,
  type ChatResult,
  type ContextStrategy,
  type HarnessTarget,
} from "../core/types.ts";
import type { SessionStore } from "./store.ts";
import { estimateTokens, hashTranscriptPrefix } from "./tokenizer.ts";
import type { HarnessMirrorPort, SessionRecord, TurnExecuteResult, TurnRecord } from "./types.ts";

export function recordExecutedTurn(options: {
  readonly store: SessionStore;
  readonly harnessMirror: HarnessMirrorPort | undefined;
  readonly session: SessionRecord;
  readonly storedTurns: readonly TurnRecord[];
  readonly newMessages: readonly ChatMessage[];
  readonly routeRes: ChatResult;
  readonly selectedStrategy: ContextStrategy;
  readonly compiledPrompt: string;
  readonly cwd: string;
  readonly userKey?: string | undefined;
  readonly harnessTargetsOverride?: readonly HarnessTarget[] | undefined;
  readonly compactedUpToSeq: number | undefined;
}): TurnExecuteResult {
  const { store, session, routeRes, selectedStrategy } = options;
  let prevTurnId = options.storedTurns.at(-1)?.id;
  let lastUserTurn: TurnRecord | undefined;

  for (const msg of options.newMessages) {
    lastUserTurn = store.appendTurn({
      sessionId: session.id,
      parentTurnId: prevTurnId,
      role: msg.role,
      content: msg.content,
      toolCalls: msg.toolCalls,
      toolCallId: msg.toolCallId,
      toolName: msg.toolName,
    });
    prevTurnId = lastUserTurn.id;
  }

  const inputTokens = estimateTokens(options.compiledPrompt);
  const outputTokens = estimateTokens(routeRes.text);
  const assistantTurn = store.appendTurn({
    sessionId: session.id,
    parentTurnId: prevTurnId,
    role: "assistant",
    content: routeRes.text,
    provider: routeRes.provider,
    model: routeRes.model,
    sources: routeRes.sources,
    inputTokens,
    outputTokens,
    latencyMs: routeRes.latencyMs,
    contextStrategy: selectedStrategy,
  });

  const userTurn = lastUserTurn ?? assistantTurn;
  store.updateSessionMeta({
    id: session.id,
    activeProvider: routeRes.provider,
    activeModel: routeRes.model,
  });

  if (routeRes.conversationId) {
    const prevBind = store.links.getBinding(session.id, routeRes.provider);
    store.links.upsertBinding({
      sessionId: session.id,
      provider: routeRes.provider,
      upstreamConvId: routeRes.conversationId,
      syncedSeq: assistantTurn.seq,
      turnCount: (prevBind?.turnCount ?? 0) + 1,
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
      contextStrategy: selectedStrategy,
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
    contextStrategy: selectedStrategy,
    fallbackUsed: routeRes.fallbackUsed,
    latencyMs: routeRes.latencyMs,
    sources: routeRes.sources,
    usage,
    attempts: routeRes.attempts,
    harnessResults,
    compactedUpToSeq: options.compactedUpToSeq,
  };
}
