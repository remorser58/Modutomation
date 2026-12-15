import type { ChatMessage, ContextStrategy, ProviderConvId } from "../core/types.ts";
import { estimateTokens } from "./tokenizer.ts";
import type { ProviderBindingRecord, SessionSummaryRecord, TurnRecord } from "./types.ts";

export type CompiledContext = {
  readonly strategy: ContextStrategy;
  readonly prompt: string;
  readonly upstreamConvId: ProviderConvId | undefined;
  readonly turnHint: number;
  readonly estimatedTokens: number;
};

function formatMessageText(msg: {
  readonly role: string;
  readonly content: string;
  readonly toolName?: string | undefined;
  readonly toolCallId?: string | undefined;
}): string {
  if (msg.role === "tool") {
    const label = msg.toolName ?? msg.toolCallId ?? "tool";
    return `[도구 결과: ${label}]\n${msg.content}`;
  }
  return msg.content;
}

function formatIncomingDelta(messages: readonly ChatMessage[], instructionSuffix: string): string {
  const parts = messages.map((m) => formatMessageText(m)).filter((t) => t.trim().length > 0);
  const body = parts.join("\n\n");
  return instructionSuffix ? `${body}\n\n${instructionSuffix}`.trim() : body;
}

/**
 * Group turns into atomic blocks so an assistant turn with tool_calls
 * is never separated from its subsequent tool result turns.
 */
function groupAtomicTurnWindows(turns: readonly TurnRecord[]): readonly (readonly TurnRecord[])[] {
  const groups: TurnRecord[][] = [];
  let idx = 0;
  while (idx < turns.length) {
    const current = turns[idx];
    if (!current) {
      break;
    }
    if (current.role === "assistant" && current.toolCalls.length > 0) {
      const bundle: TurnRecord[] = [current];
      let nextIdx = idx + 1;
      while (nextIdx < turns.length && turns[nextIdx]?.role === "tool") {
        const toolTurn = turns[nextIdx];
        if (toolTurn) {
          bundle.push(toolTurn);
        }
        nextIdx += 1;
      }
      groups.push(bundle);
      idx = nextIdx;
      continue;
    }
    groups.push([current]);
    idx += 1;
  }
  return groups;
}

function formatHistoryTurn(turn: TurnRecord): string {
  if (turn.role === "user") {
    return `사용자: ${turn.content}`;
  }
  if (turn.role === "assistant") {
    return `어시스턴트: ${turn.content}`;
  }
  if (turn.role === "tool") {
    const tag = turn.toolName ?? turn.toolCallId ?? "tool";
    return `도구(${tag}): ${turn.content}`;
  }
  return `${turn.role}: ${turn.content}`;
}

export function compileContext(options: {
  readonly binding: ProviderBindingRecord | undefined;
  readonly storedTurns: readonly TurnRecord[];
  readonly latestStoredSeq: number;
  readonly newMessages: readonly ChatMessage[];
  readonly systemPrompt: string;
  readonly summary: SessionSummaryRecord | undefined;
  readonly tokenBudget: number;
  readonly instructionSuffix?: string | undefined;
  readonly forceRehydrate?: boolean | undefined;
}): CompiledContext {
  const suffix = options.instructionSuffix?.trim() ?? "";
  const deltaText = formatIncomingDelta(options.newMessages, suffix);

  // Case 1: Upstream already holds all prior turns for this exact provider
  if (
    options.binding &&
    options.latestStoredSeq > 0 &&
    options.binding.syncedSeq === options.latestStoredSeq &&
    !options.forceRehydrate
  ) {
    return {
      strategy: "delta",
      prompt: deltaText,
      upstreamConvId: options.binding.upstreamConvId,
      turnHint: options.binding.turnCount + 1,
      estimatedTokens: estimateTokens(deltaText),
    };
  }

  // Case 2: Brand-new session with single prompt and no system/summary overhead
  if (options.storedTurns.length === 0 && !options.systemPrompt.trim() && !options.summary) {
    return {
      strategy: "fresh",
      prompt: deltaText,
      upstreamConvId: undefined,
      turnHint: 1,
      estimatedTokens: estimateTokens(deltaText),
    };
  }

  // Case 3: Cross-provider rehydration or rolling compacted window within token budget
  const sections: string[] = [];
  let usedTokens = estimateTokens(deltaText) + estimateTokens(suffix);

  if (options.systemPrompt.trim()) {
    const sysBlock = `[시스템 지침]\n${options.systemPrompt.trim().slice(0, 3200)}`;
    sections.push(sysBlock);
    usedTokens += estimateTokens(sysBlock);
  }

  let compacted = false;
  if (options.summary && options.summary.summaryText.trim()) {
    const sumBlock = `[세션 작업 메모리 요약 (1~${options.summary.upToSeq}턴)]\n${options.summary.summaryText.trim()}`;
    sections.push(sumBlock);
    usedTokens += estimateTokens(sumBlock);
    compacted = true;
  }

  const summary = options.summary;
  const eligibleTurns = summary
    ? options.storedTurns.filter((t) => t.seq > summary.upToSeq)
    : options.storedTurns;

  const groups = groupAtomicTurnWindows(eligibleTurns);
  const selectedLines: string[] = [];
  let truncatedHistory = false;

  for (let i = groups.length - 1; i >= 0; i -= 1) {
    const group = groups[i];
    if (!group) {
      continue;
    }
    const groupText = group.map(formatHistoryTurn).join("\n");
    const groupTokens = estimateTokens(groupText);
    if (usedTokens + groupTokens > options.tokenBudget && selectedLines.length > 0) {
      truncatedHistory = true;
      break;
    }
    selectedLines.unshift(groupText);
    usedTokens += groupTokens;
  }

  if (selectedLines.length > 0) {
    sections.push(`[최근 대화 기록]\n${selectedLines.join("\n")}`);
  }
  sections.push(`[현재 요청]\n${deltaText}`);

  const prompt = sections.join("\n\n");
  return {
    strategy: compacted || truncatedHistory ? "compacted_window" : "rehydrate",
    prompt,
    upstreamConvId: undefined,
    turnHint: 1,
    estimatedTokens: estimateTokens(prompt),
  };
}
