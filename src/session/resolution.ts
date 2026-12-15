import { ModuSessionError } from "../core/errors.ts";
import { asSessionId, type ChatMessage, type ResponseId, type SessionId } from "../core/types.ts";
import type { SessionStore } from "./store.ts";
import { hashTranscriptPrefix, normalizeMessagesForHash } from "./tokenizer.ts";
import type { SessionRecord, TurnRecord } from "./types.ts";

export function splitSystemAndConversation(messages: readonly ChatMessage[]): {
  readonly systemPrompt: string;
  readonly conversation: readonly ChatMessage[];
} {
  const sysParts: string[] = [];
  const conversation: ChatMessage[] = [];
  for (const msg of messages) {
    const trimmed = msg.content.trim();
    if (!trimmed) {
      continue;
    }
    if (msg.role === "system" || msg.role === "developer") {
      sysParts.push(trimmed);
    } else {
      conversation.push({ ...msg, content: trimmed });
    }
  }
  return { systemPrompt: sysParts.join("\n\n"), conversation };
}

export function extractNewMessages(
  storedTurns: readonly TurnRecord[],
  incomingConversation: readonly ChatMessage[],
): readonly ChatMessage[] {
  if (storedTurns.length === 0) {
    return incomingConversation;
  }
  if (incomingConversation.length <= storedTurns.length) {
    return incomingConversation;
  }
  const matchesPrefix = storedTurns.every((stored, idx) => {
    const inc = incomingConversation[idx];
    return (
      inc !== undefined && inc.role === stored.role && inc.content.trim() === stored.content.trim()
    );
  });
  return matchesPrefix ? incomingConversation.slice(storedTurns.length) : incomingConversation;
}

export function branchStoredSession(options: {
  readonly store: SessionStore;
  readonly sourceSessionId: SessionId;
  readonly fromSeq?: number | undefined;
  readonly title?: string | undefined;
}): SessionRecord {
  const parent = options.store.getSession(options.sourceSessionId);
  if (!parent) {
    throw new ModuSessionError(`원본 세션을 찾을 수 없습니다: ${options.sourceSessionId}`, {
      sessionId: options.sourceSessionId,
    });
  }
  const parentTurns = options.store.listTurns(parent.id);
  const maxSeq = parentTurns.at(-1)?.seq ?? 0;
  const cutSeq =
    options.fromSeq !== undefined ? Math.min(Math.max(0, options.fromSeq), maxSeq) : maxSeq;

  const branch = options.store.createSession({
    title: options.title ?? `${parent.title} (분기 @${cutSeq})`,
    cwd: parent.cwd,
    parentSessionId: parent.id,
    branchFromTurnSeq: cutSeq,
    systemPrompt: parent.systemPrompt,
  });

  const copied = parentTurns.filter((t) => t.seq <= cutSeq);
  let lastTurnId = undefined;
  for (const turn of copied) {
    const saved = options.store.appendTurn({
      sessionId: branch.id,
      parentTurnId: lastTurnId,
      seq: turn.seq,
      role: turn.role,
      content: turn.content,
      provider: turn.provider,
      model: turn.model,
      sources: turn.sources,
      toolCalls: turn.toolCalls,
      toolCallId: turn.toolCallId,
      toolName: turn.toolName,
      inputTokens: turn.inputTokens,
      outputTokens: turn.outputTokens,
      latencyMs: turn.latencyMs,
      contextStrategy: turn.contextStrategy,
    });
    lastTurnId = saved.id;
  }

  const parentSummary = options.store.links.getSummary(parent.id);
  if (parentSummary && parentSummary.upToSeq <= cutSeq) {
    options.store.links.upsertSummary(branch.id, parentSummary.upToSeq, parentSummary.summaryText);
  }
  return branch;
}

export function resolveOrCreateSession(options: {
  readonly store: SessionStore;
  readonly explicitSessionId?: string | undefined;
  readonly previousResponseId?: ResponseId | undefined;
  readonly messages: readonly ChatMessage[];
  readonly systemPrompt: string;
  readonly userKey?: string | undefined;
  readonly cwd: string;
  readonly title?: string | undefined;
}): SessionRecord {
  // Tier 1: Explicit session ID
  if (options.explicitSessionId?.trim()) {
    const sid = asSessionId(options.explicitSessionId.trim());
    const found = options.store.getSession(sid);
    if (found) {
      return found;
    }
    return options.store.createSession({
      id: sid,
      title: options.title ?? deriveTitle(options.messages),
      cwd: options.cwd,
      systemPrompt: options.systemPrompt,
    });
  }

  // Tier 2: previous_response_id
  if (options.previousResponseId) {
    const linkedId = options.store.links.lookupResponseLink(options.previousResponseId);
    if (linkedId) {
      const found = options.store.getSession(linkedId);
      if (found) {
        return found;
      }
    }
  }

  // Tier 3: Transcript prefix SHA-256 + ancestor divergence branching
  const norm = normalizeMessagesForHash(options.messages);
  if (norm.length >= 2) {
    const scope = options.userKey ?? options.cwd;
    let cut = norm.length - 1;
    while (cut > 0 && norm[cut]?.role === "tool") {
      cut -= 1;
    }
    if (cut > 0) {
      const exactHash = hashTranscriptPrefix(scope, norm.slice(0, cut));
      const exactMatch = options.store.links.lookupPrefixHash(exactHash);
      if (exactMatch) {
        const matchedSession = options.store.getSession(exactMatch.sessionId);
        if (matchedSession) {
          const latestSeq = options.store.listTurns(matchedSession.id).at(-1)?.seq ?? 0;
          if (exactMatch.turnSeq === latestSeq) {
            return matchedSession;
          }
          return branchStoredSession({
            store: options.store,
            sourceSessionId: matchedSession.id,
            fromSeq: exactMatch.turnSeq,
          });
        }
      }
      // Walk backward to detect client edit/regeneration and fork automatically
      for (let k = cut - 1; k >= 1; k -= 1) {
        const ancestorHash = hashTranscriptPrefix(scope, norm.slice(0, k));
        const ancestorMatch = options.store.links.lookupPrefixHash(ancestorHash);
        if (ancestorMatch) {
          return branchStoredSession({
            store: options.store,
            sourceSessionId: ancestorMatch.sessionId,
            fromSeq: ancestorMatch.turnSeq,
          });
        }
      }
    }
  }

  // Tier 4: New durable session
  return options.store.createSession({
    title: options.title ?? deriveTitle(options.messages),
    cwd: options.cwd,
    systemPrompt: options.systemPrompt,
  });
}

function deriveTitle(messages: readonly ChatMessage[]): string {
  const firstUser = messages.find((m) => m.role === "user" && m.content.trim().length > 0);
  if (!firstUser) {
    return "새 대화";
  }
  const clean = firstUser.content.replace(/\s+/g, " ").trim();
  return clean.length <= 42 ? clean : `${clean.slice(0, 39)}...`;
}
