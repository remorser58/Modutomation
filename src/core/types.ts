import { randomBytes } from "node:crypto";
import { z } from "zod";

export const SessionIdSchema = z.string().min(1).brand<"SessionId">();
export type SessionId = z.infer<typeof SessionIdSchema>;

export const TurnIdSchema = z.string().min(1).brand<"TurnId">();
export type TurnId = z.infer<typeof TurnIdSchema>;

export const ProviderConvIdSchema = z.string().min(1).brand<"ProviderConvId">();
export type ProviderConvId = z.infer<typeof ProviderConvIdSchema>;

export const ResponseIdSchema = z.string().min(1).brand<"ResponseId">();
export type ResponseId = z.infer<typeof ResponseIdSchema>;

export const PROVIDER_IDS = ["adot", "eeum", "talktalk"] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

export const RESEARCH_MODES = ["auto", "speed", "balanced", "quality"] as const;
export type ResearchMode = (typeof RESEARCH_MODES)[number];

export const CONTEXT_STRATEGIES = ["delta", "rehydrate", "compacted_window", "fresh"] as const;
export type ContextStrategy = (typeof CONTEXT_STRATEGIES)[number];

export const HARNESS_TARGETS = ["omp", "senpi", "pi", "codex", "claude", "modu-jsonl"] as const;
export type HarnessTarget = (typeof HARNESS_TARGETS)[number];

export const HARNESS_MIRROR_MODES = ["native", "mirror", "off"] as const;
export type HarnessMirrorMode = (typeof HARNESS_MIRROR_MODES)[number];

export const MESSAGE_ROLES = ["system", "developer", "user", "assistant", "tool"] as const;
export type MessageRole = (typeof MESSAGE_ROLES)[number];

export type ToolCallSpec = {
  readonly id: string;
  readonly type: "function";
  readonly function: {
    readonly name: string;
    readonly arguments: string;
  };
};

export type ChatMessage = {
  readonly role: MessageRole;
  readonly content: string;
  readonly toolCallId?: string | undefined;
  readonly toolName?: string | undefined;
  readonly toolCalls?: readonly ToolCallSpec[] | undefined;
};

export type SourceCitation = {
  readonly title: string;
  readonly url: string;
};

export type TokenUsage = {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
};

export type AttemptRecord = {
  readonly provider: ProviderId;
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly strategy: ContextStrategy;
  readonly error?: string | undefined;
};

export type ChatResult = {
  readonly provider: ProviderId;
  readonly conversationId: ProviderConvId | undefined;
  readonly text: string;
  readonly sources: readonly SourceCitation[];
  readonly latencyMs: number;
  readonly model: string;
  readonly fallbackUsed: boolean;
  readonly attempts: readonly AttemptRecord[];
  readonly error?: string | undefined;
};

export function generateUuidV7(): string {
  const ms = BigInt(Date.now());
  const bytes = randomBytes(16);
  bytes[0] = Number((ms >> 40n) & 0xffn);
  bytes[1] = Number((ms >> 32n) & 0xffn);
  bytes[2] = Number((ms >> 24n) & 0xffn);
  bytes[3] = Number((ms >> 16n) & 0xffn);
  bytes[4] = Number((ms >> 8n) & 0xffn);
  bytes[5] = Number(ms & 0xffn);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x70;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function asSessionId(raw: string): SessionId {
  return SessionIdSchema.parse(raw);
}

export function asTurnId(raw: string): TurnId {
  return TurnIdSchema.parse(raw);
}

export function asProviderConvId(raw: string): ProviderConvId {
  return ProviderConvIdSchema.parse(raw);
}

export function asResponseId(raw: string): ResponseId {
  return ResponseIdSchema.parse(raw);
}

export function newSessionId(): SessionId {
  return asSessionId(generateUuidV7());
}

export function newTurnId(): TurnId {
  return asTurnId(generateUuidV7());
}

export function newResponseId(): ResponseId {
  return asResponseId(`resp_${generateUuidV7().replaceAll("-", "").slice(0, 24)}`);
}

export function assertNever(value: never): never {
  throw new Error(`Unexpected variant: ${JSON.stringify(value)}`);
}
