import { ModuAuthError, ModuProviderError } from "../core/errors.ts";
import type { AttemptRecord, ChatResult, ProviderId, ResearchMode } from "../core/types.ts";
import type { CircuitBreaker } from "./circuit-breaker.ts";
import type { ChatProvider } from "./contract.ts";
import type { AttemptPlan } from "./router-parallel.ts";

export type RouteTarget = {
  readonly provider: ProviderId;
  readonly mode: ResearchMode;
  readonly canonicalModel: string;
};

export async function executeFallbackChain(options: {
  readonly providers: Readonly<Record<ProviderId, ChatProvider>>;
  readonly breaker: CircuitBreaker;
  readonly targets: readonly RouteTarget[];
  readonly prepareAttempt: (provider: ProviderId, attemptIndex: number) => AttemptPlan;
  readonly onDelta?: ((chunk: string) => void) | undefined;
  readonly onStatus?: ((status: string) => void) | undefined;
  readonly signal?: AbortSignal | undefined;
}): Promise<ChatResult> {
  const attempts: AttemptRecord[] = [];
  let lastError: unknown;

  for (const [idx, target] of options.targets.entries()) {
    const plan = options.prepareAttempt(target.provider, idx);
    let emitted = false;
    const guardedDelta = options.onDelta
      ? (chunk: string): void => {
          emitted = true;
          options.onDelta?.(chunk);
        }
      : undefined;

    if (idx > 0) {
      options.onStatus?.(`이전 프로바이더 실패로 ${target.provider} 자동 폴백 중...`);
    }

    try {
      const out = await options.providers[target.provider].chat({
        prompt: plan.prompt,
        conversationId: plan.conversationId,
        mode: target.mode,
        turnHint: plan.turnHint,
        onDelta: guardedDelta,
        onStatus: options.onStatus,
        signal: options.signal,
      });

      if (out.text) {
        options.breaker.recordSuccess(target.provider, out.latencyMs);
        attempts.push({
          provider: target.provider,
          ok: true,
          latencyMs: out.latencyMs,
          strategy: plan.strategy,
        });
        return { ...out, model: target.canonicalModel, fallbackUsed: idx > 0, attempts };
      }

      const emptyErr = new ModuProviderError({
        provider: target.provider,
        message: out.error ?? `${target.provider} 빈 응답`,
      });
      options.breaker.recordFailure(target.provider, emptyErr);
      attempts.push({
        provider: target.provider,
        ok: false,
        latencyMs: out.latencyMs,
        strategy: plan.strategy,
        error: emptyErr.message,
      });
      lastError = emptyErr;
      if (emitted) {
        throw emptyErr;
      }
    } catch (err) {
      if (err instanceof ModuProviderError && err.isSessionNotFound) {
        throw err;
      }
      if (
        err instanceof ModuAuthError ||
        err instanceof ModuProviderError ||
        err instanceof Error
      ) {
        options.breaker.recordFailure(target.provider, err);
        attempts.push({
          provider: target.provider,
          ok: false,
          latencyMs: 0,
          strategy: plan.strategy,
          error: err.message,
        });
        lastError = err;
        if (emitted) {
          throw err;
        }
        continue;
      }
      throw err;
    }
  }

  if (options.targets.length === 1) {
    if (lastError instanceof ModuAuthError || lastError instanceof ModuProviderError) {
      throw lastError;
    }
  }
  const msg =
    lastError instanceof Error
      ? lastError.message
      : typeof lastError === "string"
        ? lastError
        : "unknown error";
  throw new ModuProviderError({
    provider: options.targets[0]?.provider ?? "adot",
    message: `모든 프로바이더 호출 실패: ${msg}`,
    cause: lastError,
  });
}
