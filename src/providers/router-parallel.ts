import { ModuAuthError, ModuProviderError } from "../core/errors.ts";
import type {
  AttemptRecord,
  ChatResult,
  ContextStrategy,
  ProviderConvId,
  ProviderId,
  ResearchMode,
} from "../core/types.ts";
import type { CircuitBreaker } from "./circuit-breaker.ts";
import type { ChatProvider } from "./contract.ts";

export type AttemptPlan = {
  readonly prompt: string;
  readonly conversationId?: ProviderConvId | undefined;
  readonly turnHint?: number | undefined;
  readonly strategy: ContextStrategy;
};

export type CompareItem = {
  readonly provider: ProviderId;
  readonly latencyMs: number;
  readonly text: string;
  readonly sources: ChatResult["sources"];
  readonly error?: string | undefined;
};

export async function runProviderRace(options: {
  readonly providers: Readonly<Record<ProviderId, ChatProvider>>;
  readonly breaker: CircuitBreaker;
  readonly targets: readonly ProviderId[];
  readonly mode: ResearchMode;
  readonly prepareAttempt: (provider: ProviderId, attemptIndex: number) => AttemptPlan;
  readonly onDelta?: ((chunk: string) => void) | undefined;
  readonly signal?: AbortSignal | undefined;
}): Promise<ChatResult> {
  const raceController = new AbortController();
  const onParentAbort = (): void => {
    raceController.abort();
  };
  options.signal?.addEventListener("abort", onParentAbort, { once: true });

  const attempts: AttemptRecord[] = [];
  try {
    const winner = await Promise.any(
      options.targets.map(async (providerId, idx): Promise<ChatResult> => {
        const plan = options.prepareAttempt(providerId, idx);
        const out = await options.providers[providerId].chat({
          prompt: plan.prompt,
          conversationId: plan.conversationId,
          mode: options.mode,
          turnHint: plan.turnHint,
          signal: raceController.signal,
        });
        if (!out.text) {
          const err = new ModuProviderError({
            provider: providerId,
            message: out.error ?? `${providerId} returned empty response`,
          });
          options.breaker.recordFailure(providerId, err);
          attempts.push({
            provider: providerId,
            ok: false,
            latencyMs: out.latencyMs,
            strategy: plan.strategy,
            error: err.message,
          });
          throw err;
        }
        raceController.abort();
        options.breaker.recordSuccess(providerId, out.latencyMs);
        attempts.push({
          provider: providerId,
          ok: true,
          latencyMs: out.latencyMs,
          strategy: plan.strategy,
        });
        return { ...out, model: "modu/auto:race", fallbackUsed: false, attempts };
      }),
    );
    if (winner.text) {
      options.onDelta?.(winner.text);
    }
    return winner;
  } catch (err) {
    throw new ModuProviderError({
      provider: options.targets[0] ?? "adot",
      message: `병렬 레이스 모든 프로바이더 실패 (${attempts.map((a) => `${a.provider}:${a.error ?? "err"}`).join(", ")})`,
      cause: err,
    });
  } finally {
    raceController.abort();
    options.signal?.removeEventListener("abort", onParentAbort);
  }
}

export async function runProviderCompare(options: {
  readonly providers: Readonly<Record<ProviderId, ChatProvider>>;
  readonly breaker: CircuitBreaker;
  readonly targets: readonly ProviderId[];
  readonly prompt: string;
  readonly mode: ResearchMode;
  readonly signal?: AbortSignal | undefined;
}): Promise<readonly CompareItem[]> {
  return Promise.all(
    options.targets.map(async (providerId): Promise<CompareItem> => {
      const t0 = Date.now();
      try {
        const res = await options.providers[providerId].chat({
          prompt: options.prompt,
          mode: options.mode,
          signal: options.signal,
        });
        options.breaker.recordSuccess(providerId, res.latencyMs);
        return {
          provider: providerId,
          latencyMs: res.latencyMs,
          text: res.text,
          sources: res.sources,
          ...(res.error ? { error: res.error } : {}),
        };
      } catch (err) {
        if (
          err instanceof ModuAuthError ||
          err instanceof ModuProviderError ||
          err instanceof Error
        ) {
          options.breaker.recordFailure(providerId, err);
          return {
            provider: providerId,
            latencyMs: Date.now() - t0,
            text: "",
            sources: [],
            error: err.message,
          };
        }
        throw err;
      }
    }),
  );
}
