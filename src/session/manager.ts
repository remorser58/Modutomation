import { Database, SQLiteError } from "bun:sqlite";
import { createHash } from "node:crypto";
import { ensurePrivateDir, checkPrivateFile } from "../core/private-fs.ts";
import { join } from "node:path";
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
import { createMneMopiWriter, type MneMopiMemoryWriter } from "./mnemopi.ts";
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
  readonly requestKey?: string | undefined;
  readonly harnessTargetsOverride?: readonly HarnessTarget[] | undefined;
  readonly onDelta?: ((chunk: string) => void) | undefined;
  readonly onStatus?: ((status: string) => void) | undefined;
  readonly signal?: AbortSignal | undefined;
};

export class SessionBusyError extends ModuSessionError {
  constructor(sessionId: string) {
    super("다른 프로세스에서 이 세션을 사용 중입니다. 잠시 후 다시 시도하세요.", { sessionId });
    this.name = "SessionBusyError";
  }
}

function acquireTurnLock(db: Database, sessionId: SessionId): Database | undefined {
  const path = db
    .query<{ file: string }, []>("SELECT file FROM pragma_database_list WHERE name = 'main'")
    .get()?.file;
  if (!path) {
    return undefined; // In-memory stores are private to their connection.
  }

  // Keep the empty file in place. Unlinking it could give two writers different inodes.
  const dir = `${path}.turn-locks`;
  ensurePrivateDir(dir);
  const key = createHash("sha256").update(sessionId).digest("hex");
  const file = join(dir, key);
  checkPrivateFile(file);
  checkPrivateFile(file + "-journal");
  const lock = new Database(file);
  try {
    lock.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE;");
    return lock;
  } catch (err) {
    lock.close();
    if (err instanceof SQLiteError && err.code === "SQLITE_BUSY") {
      throw new SessionBusyError(sessionId);
    }
    throw err;
  }
}

export class SessionManager {
  readonly store: SessionStore;
  readonly router: ProviderRouter;
  readonly config: ModuConfig;
  private readonly harnessMirror: HarnessMirrorPort | undefined;
  private readonly memoryWriter: MneMopiMemoryWriter;
  private readonly pendingTurns = new Map<SessionId, Promise<void>>();

  constructor(options: {
    readonly store: SessionStore;
    readonly router: ProviderRouter;
    readonly config: ModuConfig;
    readonly harnessMirror?: HarnessMirrorPort | undefined;
    readonly memoryWriter?: MneMopiMemoryWriter | undefined;
  }) {
    this.store = options.store;
    this.router = options.router;
    this.config = options.config;
    this.harnessMirror = options.harnessMirror;
    this.memoryWriter = options.memoryWriter ?? createMneMopiWriter();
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

    const options = {
      store: this.store,
      explicitSessionId: input.explicitSessionId,
      previousResponseId: prevResp,
      messages: input.messages,
      systemPrompt,
      userKey: input.userKey,
      cwd,
      title: input.title,
    };

    // Resolve and claim the same snapshot. Only the per-session lock spans dispatch.
    const db = this.store.getDatabase();
    let lock: Database | undefined;
    const claim = db.transaction(() => {
      const session = resolveOrCreateSession(options);
      const previous = this.pendingTurns.get(session.id);
      if (!previous) {
        lock = acquireTurnLock(db, session.id);
      }
      return { session, previous };
    });
    try {
      let turn = claim.immediate();
      while (turn.previous) {
        await turn.previous;
        input.signal?.throwIfAborted();
        // A prior commit may have turned this transcript's prefix into a branch.
        turn = claim.immediate();
      }
      const { session } = turn;
      const { promise, resolve } = Promise.withResolvers<void>();
      this.pendingTurns.set(session.id, promise);
      try {
        return await this.executeSessionTurn(input, session, conversation, systemPrompt, cwd);
      } finally {
        this.pendingTurns.delete(session.id);
        resolve();
      }
    } finally {
      lock?.close();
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
      // A later mode on the same provider must see any earlier unsynchronized attempt.
      const binding = this.store.links.getBinding(session.id, provider);
      const compiled = compileContext({
        binding,
        storedTurns,
        latestStoredSeq,
        newMessages,
        systemPrompt: effectiveSystem,
        summary,
        tokenBudget: this.config.contextTokenBudget,
        instructionSuffix: input.instructionSuffix,
        forceRehydrate: effectiveSystem !== session.systemPrompt,
      });
      // Only persistTurn can certify that an upstream delta reached local history.
      if (binding && compiled.conversationId) {
        this.store.links.upsertBinding({ ...binding, syncedSeq: 0 });
      }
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
        !contexts.has(err.provider) ||
        !this.store.links.getBinding(session.id, err.provider) ||
        (input.stopOnUnknownDelivery && !contexts.get(err.provider)?.conversationId)
      ) {
        throw err;
      }
      this.store.links.deleteBinding(session.id, err.provider);
      routeRes = await this.router.executeRoute(route, err.provider);
    }

    const compiled = contexts.get(routeRes.provider);
    if (!compiled) {
      throw new ModuProviderError({
        provider: routeRes.provider,
        message: "응답한 프로바이더의 요청 기록이 없습니다.",
      });
    }
    return recordExecutedTurn({
      store: this.store,
      harnessMirror: this.harnessMirror,
      memoryWriter: this.memoryWriter,
      session,
      storedTurns,
      newMessages,
      routeRes,
      compiled,
      systemPrompt: effectiveSystem,
      cwd,
      userKey: input.userKey,
      requestKey: input.requestKey,
      harnessTargetsOverride: input.harnessTargetsOverride,
      compactedUpToSeq,
    });
  }

  attachToolCalls(turnId: TurnId, toolCalls: readonly ToolCallSpec[]): void {
    this.store.setTurnToolCalls(turnId, toolCalls);
  }
}
