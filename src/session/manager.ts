import type { ModuConfig } from "../core/config.ts";
import { ModuProviderError, ModuSessionError } from "../core/errors.ts";
import {
  asResponseId,
  asSessionId,
  type ChatMessage,
  type ChatResult,
  type HarnessTarget,
  type ProviderId,
  type ResearchMode,
  type SessionId,
  type ToolCallSpec,
  type TurnId,
} from "../core/types.ts";
import type { ProviderRouter } from "../providers/router.ts";
import { compactTurnsDeterministically } from "./compactor.ts";
import { compileContext, type CompiledContext } from "./context-compiler.ts";
import {
  branchStoredSession,
  extractNewMessages,
  resolveOrCreateSession,
  splitSystemAndConversation,
} from "./resolution.ts";
import type { SessionStore } from "./store.ts";
import { recordExecutedTurn } from "./turn-recorder.ts";
import type { HarnessMirrorPort, SessionRecord, TurnExecuteResult, TurnRecord } from "./types.ts";

export type ExecuteTurnInput = {
  readonly messages: readonly ChatMessage[];
  readonly explicitSessionId?: string | undefined;
  readonly previousResponseId?: string | undefined;
  readonly model?: string | undefined;
  readonly models?: readonly string[] | undefined;
  readonly fallbackOrder?: readonly ProviderId[] | undefined;
  readonly allowFallbacks?: boolean | undefined;
  readonly stopOnUnknownDelivery?: boolean | undefined;
  readonly modeOverride?: ResearchMode | undefined;
  readonly instructionSuffix?: string | undefined;
  readonly cwd?: string | undefined;
  readonly title?: string | undefined;
  readonly userKey?: string | undefined;
  readonly harnessTargetsOverride?: readonly HarnessTarget[] | undefined;
  readonly onDelta?: ((chunk: string) => void) | undefined;
  readonly onStatus?: ((status: string) => void) | undefined;
  readonly signal?: AbortSignal | undefined;
};

export class SessionManager {
  readonly store: SessionStore;
  readonly router: ProviderRouter;
  readonly config: ModuConfig;
  private readonly harnessMirror: HarnessMirrorPort | undefined;
  private readonly pendingTurns = new Map<SessionId, Promise<void>>();

  constructor(options: {
    readonly store: SessionStore;
    readonly router: ProviderRouter;
    readonly config: ModuConfig;
    readonly harnessMirror?: HarnessMirrorPort | undefined;
  }) {
    this.store = options.store;
    this.router = options.router;
    this.config = options.config;
    this.harnessMirror = options.harnessMirror;
  }

  getSessionOrThrow(rawId: string): {
    readonly session: SessionRecord;
    readonly turns: readonly TurnRecord[];
  } {
    const sid = asSessionId(rawId);
    const session = this.store.getSession(sid);
    if (!session) {
      throw new ModuSessionError(`세션을 찾을 수 없습니다: ${rawId}`, { sessionId: rawId });
    }
    return { session, turns: this.store.listTurns(sid) };
  }

  branchSession(
    rawId: string,
    options?: { readonly fromSeq?: number | undefined; readonly title?: string | undefined },
  ): SessionRecord {
    return branchStoredSession({
      store: this.store,
      sourceSessionId: asSessionId(rawId),
      fromSeq: options?.fromSeq,
      title: options?.title,
    });
  }

  compactSession(rawId: string): {
    readonly sessionId: SessionId;
    readonly upToSeq: number;
    readonly summaryText: string;
  } {
    const { session, turns } = this.getSessionOrThrow(rawId);
    if (turns.length <= this.config.keepRecentTurns) {
      const existing = this.store.links.getSummary(session.id);
      return {
        sessionId: session.id,
        upToSeq: existing?.upToSeq ?? 0,
        summaryText: existing?.summaryText ?? "",
      };
    }
    const cutIdx = turns.length - this.config.keepRecentTurns;
    const toCompact = turns.slice(0, cutIdx);
    const upToSeq = toCompact.at(-1)?.seq ?? 0;
    const existing = this.store.links.getSummary(session.id);
    const filtered = existing ? toCompact.filter((t) => t.seq > existing.upToSeq) : toCompact;
    if (filtered.length === 0 && existing) {
      return {
        sessionId: session.id,
        upToSeq: existing.upToSeq,
        summaryText: existing.summaryText,
      };
    }
    const summaryText = compactTurnsDeterministically({
      existingSummary: existing?.summaryText,
      turns: filtered.length > 0 ? filtered : toCompact,
    });
    this.store.links.upsertSummary(session.id, upToSeq, summaryText);
    return { sessionId: session.id, upToSeq, summaryText };
  }

  private maybeAutoCompact(sessionId: SessionId, turns: readonly TurnRecord[]): number | undefined {
    const existing = this.store.links.getSummary(sessionId);
    const uncompacted = existing ? turns.filter((t) => t.seq > existing.upToSeq) : turns;
    if (uncompacted.length < this.config.compactAfterTurns) {
      return existing?.upToSeq;
    }
    const res = this.compactSession(sessionId);
    return res.upToSeq > 0 ? res.upToSeq : undefined;
  }

  async executeTurn(input: ExecuteTurnInput): Promise<TurnExecuteResult> {
    input.signal?.throwIfAborted();
    const cwd = input.cwd?.trim() || process.cwd();
    const { systemPrompt, conversation } = splitSystemAndConversation(input.messages);
    const prevResp = input.previousResponseId ? asResponseId(input.previousResponseId) : undefined;

    const session = resolveOrCreateSession({
      store: this.store,
      explicitSessionId: input.explicitSessionId,
      previousResponseId: prevResp,
      messages: input.messages,
      systemPrompt,
      userKey: input.userKey,
      cwd,
      title: input.title,
    });

    // Each session needs the prior commit before compiling its next prompt.
    const previous = this.pendingTurns.get(session.id);
    const { promise, resolve } = Promise.withResolvers<void>();
    this.pendingTurns.set(session.id, promise);
    try {
      if (previous) {
        await previous;
        input.signal?.throwIfAborted();
      }
      const current = previous ? (this.store.getSession(session.id) ?? session) : session;
      return await this.executeSessionTurn(input, current, conversation, systemPrompt, cwd);
    } finally {
      resolve();
      if (this.pendingTurns.get(session.id) === promise) {
        this.pendingTurns.delete(session.id);
      }
    }
  }

  private async executeSessionTurn(
    input: ExecuteTurnInput,
    session: SessionRecord,
    conversation: readonly ChatMessage[],
    systemPrompt: string,
    cwd: string,
  ): Promise<TurnExecuteResult> {
    const effectiveSystem = systemPrompt || session.systemPrompt;
    const storedTurns = this.store.listTurns(session.id);
    const newMessages = extractNewMessages(storedTurns, conversation);
    const compactedUpToSeq = this.maybeAutoCompact(session.id, storedTurns);
    const summary = this.store.links.getSummary(session.id);
    const latestStoredSeq = storedTurns.at(-1)?.seq ?? 0;

    const contexts = new Map<ProviderId, CompiledContext>();
    const prepareAttempt = (provider: ProviderId): CompiledContext => {
      const cached = contexts.get(provider);
      if (cached) {
        return cached;
      }
      const compiled = compileContext({
        binding: this.store.links.getBinding(session.id, provider),
        storedTurns,
        latestStoredSeq,
        newMessages,
        systemPrompt: effectiveSystem,
        summary,
        tokenBudget: this.config.contextTokenBudget,
        instructionSuffix: input.instructionSuffix,
        forceRehydrate: effectiveSystem !== session.systemPrompt,
      });
      contexts.set(provider, compiled);
      return compiled;
    };
    const route = { ...input, model: input.model ?? this.config.defaultModel, prepareAttempt };

    let routeRes: ChatResult;
    try {
      routeRes = await this.router.executeRoute(route);
    } catch (err) {
      if (
        !(err instanceof ModuProviderError) ||
        !err.isSessionNotFound ||
        !this.store.links.getBinding(session.id, err.provider) ||
        (input.stopOnUnknownDelivery && !contexts.get(err.provider)?.conversationId)
      ) {
        throw err;
      }
      this.store.links.deleteBinding(session.id, err.provider);
      contexts.delete(err.provider);
      routeRes = await this.router.executeRoute(route);
    }

    return recordExecutedTurn({
      store: this.store,
      harnessMirror: this.harnessMirror,
      session,
      storedTurns,
      newMessages,
      routeRes,
      compiled: prepareAttempt(routeRes.provider),
      systemPrompt: effectiveSystem,
      cwd,
      userKey: input.userKey,
      harnessTargetsOverride: input.harnessTargetsOverride,
      compactedUpToSeq,
    });
  }

  attachToolCalls(turnId: TurnId, toolCalls: readonly ToolCallSpec[]): void {
    this.store.setTurnToolCalls(turnId, toolCalls);
  }
}
