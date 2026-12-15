import type { ModuConfig } from "../core/config.ts";
import { ModuProviderError, ModuSessionError } from "../core/errors.ts";
import {
  asResponseId,
  asSessionId,
  type ChatMessage,
  type ChatResult,
  type ContextStrategy,
  type HarnessTarget,
  type ProviderId,
  type ResearchMode,
  type SessionId,
  type ToolCallSpec,
  type TurnId,
} from "../core/types.ts";
import type { ProviderRouter } from "../providers/router.ts";
import { compactTurnsDeterministically } from "./compactor.ts";
import { compileContext } from "./context-compiler.ts";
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

    const effectiveSystem = systemPrompt || session.systemPrompt;
    if (systemPrompt && systemPrompt !== session.systemPrompt) {
      this.store.updateSessionMeta({ id: session.id, systemPrompt });
    }

    const storedTurns = this.store.listTurns(session.id);
    const newMessages = extractNewMessages(storedTurns, conversation);
    const compactedUpToSeq = this.maybeAutoCompact(session.id, storedTurns);
    const summary = this.store.links.getSummary(session.id);
    const latestStoredSeq = storedTurns.at(-1)?.seq ?? 0;

    let selectedStrategy: ContextStrategy = "fresh";
    let compiledPrompt = "";
    const runWithRouting = async (forceRehydrate: boolean): Promise<ChatResult> =>
      this.router.executeRoute({
        model: input.model ?? this.config.defaultModel,
        models: input.models,
        fallbackOrder: input.fallbackOrder,
        allowFallbacks: input.allowFallbacks,
        modeOverride: input.modeOverride,
        onDelta: input.onDelta,
        onStatus: input.onStatus,
        signal: input.signal,
        prepareAttempt: (providerId) => {
          const binding = this.store.links.getBinding(session.id, providerId);
          const compiled = compileContext({
            binding,
            storedTurns,
            latestStoredSeq,
            newMessages,
            systemPrompt: effectiveSystem,
            summary,
            tokenBudget: this.config.contextTokenBudget,
            instructionSuffix: input.instructionSuffix,
            forceRehydrate,
          });
          selectedStrategy = compiled.strategy;
          compiledPrompt = compiled.prompt;
          return compiled;
        },
      });

    let routeRes: ChatResult;
    try {
      routeRes = await runWithRouting(false);
    } catch (err) {
      if (err instanceof ModuProviderError && err.isSessionNotFound) {
        this.store.links.deleteBinding(session.id, err.provider);
        routeRes = await runWithRouting(true);
      } else {
        throw err;
      }
    }

    return recordExecutedTurn({
      store: this.store,
      harnessMirror: this.harnessMirror,
      session,
      storedTurns,
      newMessages,
      routeRes,
      selectedStrategy,
      compiledPrompt,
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
