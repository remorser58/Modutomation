import type { ProviderConvId, ProviderId, ResearchMode, SourceCitation } from "../core/types.ts";

export type ProviderAuthStatus = {
  readonly provider: ProviderId;
  readonly authenticated: boolean;
  readonly anonymous: boolean;
  readonly cookiePath: string;
  readonly detail?: string | undefined;
};

export type ProviderChatInput = {
  readonly prompt: string;
  readonly conversationId?: ProviderConvId | undefined;
  readonly mode: ResearchMode;
  readonly turnHint?: number | undefined;
  readonly onDelta?: ((chunk: string) => void) | undefined;
  readonly onStatus?: ((status: string) => void) | undefined;
  readonly signal?: AbortSignal | undefined;
};

export type ProviderChatOutput = {
  readonly provider: ProviderId;
  readonly conversationId: ProviderConvId | undefined;
  readonly text: string;
  readonly sources: readonly SourceCitation[];
  readonly latencyMs: number;
  readonly error?: string | undefined;
};

export interface ChatProvider {
  readonly id: ProviderId;
  readonly displayName: string;
  hasAuth(): boolean;
  getAuthStatus(): Promise<ProviderAuthStatus>;
  setCookieHeader(rawCookie: string): void;
  clearSession(): void;
  chat(input: ProviderChatInput): Promise<ProviderChatOutput>;
}
