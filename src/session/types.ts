import type {
  AttemptRecord,
  ChatMessage,
  ContextStrategy,
  HarnessTarget,
  MessageRole,
  ProviderConvId,
  ProviderId,
  ResponseId,
  SessionId,
  SourceCitation,
  TokenUsage,
  ToolCallSpec,
  TurnId,
} from "../core/types.ts";

export type SessionRecord = {
  readonly id: SessionId;
  readonly title: string;
  readonly cwd: string;
  readonly parentSessionId: SessionId | undefined;
  readonly branchFromTurnSeq: number | undefined;
  readonly systemPrompt: string;
  readonly activeProvider: ProviderId | undefined;
  readonly activeModel: string | undefined;
  readonly createdAt: string;
  readonly updatedAt: string;
};

export type TurnRecord = {
  readonly id: TurnId;
  readonly sessionId: SessionId;
  readonly parentTurnId: TurnId | undefined;
  readonly seq: number;
  readonly role: MessageRole;
  readonly content: string;
  readonly provider: ProviderId | undefined;
  readonly model: string | undefined;
  readonly sources: readonly SourceCitation[];
  readonly toolCalls: readonly ToolCallSpec[];
  readonly toolCallId: string | undefined;
  readonly toolName: string | undefined;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly latencyMs: number;
  readonly contextStrategy: ContextStrategy | undefined;
  readonly createdAt: string;
};

export type ProviderBindingRecord = {
  readonly sessionId: SessionId;
  readonly provider: ProviderId;
  readonly upstreamConvId: ProviderConvId;
  readonly syncedSeq: number;
  readonly turnCount: number;
  readonly updatedAt: string;
};

export type SessionSummaryRecord = {
  readonly sessionId: SessionId;
  readonly upToSeq: number;
  readonly summaryText: string;
  readonly updatedAt: string;
};

export type HarnessLinkRecord = {
  readonly sessionId: SessionId;
  readonly target: HarnessTarget;
  readonly filePath: string;
  readonly lastSyncedSeq: number;
  readonly lastEntryId: string;
  readonly ordinal: number;
  readonly updatedAt: string;
};

export type SessionSearchHit = {
  readonly sessionId: SessionId;
  readonly title: string;
  readonly seq: number;
  readonly role: MessageRole;
  readonly snippet: string;
  readonly updatedAt: string;
};

export type HarnessMirrorWriteStatus = {
  readonly target: HarnessTarget;
  readonly ok: boolean;
  readonly filePath?: string | undefined;
  readonly error?: string | undefined;
};

export type HarnessMirrorPort = {
  mirrorTurn(input: {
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
    readonly targetsOverride?: readonly HarnessTarget[] | undefined;
  }): readonly HarnessMirrorWriteStatus[];
};

export type TurnExecuteResult = {
  readonly session: SessionRecord;
  readonly responseId: ResponseId;
  readonly userTurn: TurnRecord;
  readonly assistantTurn: TurnRecord;
  readonly provider: ProviderId;
  readonly model: string;
  readonly upstreamConvId: ProviderConvId | undefined;
  readonly contextStrategy: ContextStrategy;
  readonly fallbackUsed: boolean;
  readonly latencyMs: number;
  readonly sources: readonly SourceCitation[];
  readonly usage: TokenUsage;
  readonly attempts: readonly AttemptRecord[];
  readonly harnessResults: readonly HarnessMirrorWriteStatus[];
  readonly compactedUpToSeq: number | undefined;
};

export type IncomingTurns = {
  readonly systemPrompt: string;
  readonly messages: readonly ChatMessage[];
};
