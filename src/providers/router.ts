import { resolveModelSpec, type ModelResolution } from "../core/catalog.ts";
import { assertNever, type ChatResult, type ProviderId, type ResearchMode } from "../core/types.ts";
import { CircuitBreaker, type ProviderStatsSnapshot } from "./circuit-breaker.ts";
import type { ChatProvider, ProviderAuthStatus } from "./contract.ts";
import { executeFallbackChain, type RouteTarget } from "./router-exec.ts";
import {
  runProviderCompare,
  runProviderRace,
  type AttemptPlan,
  type CompareItem,
} from "./router-parallel.ts";

export type { AttemptPlan, CompareItem, RouteTarget };

export type RouteExecuteInput = {
  readonly model?: string | undefined;
  readonly models?: readonly string[] | undefined;
  readonly fallbackOrder?: readonly ProviderId[] | undefined;
  readonly allowFallbacks?: boolean | undefined;
  readonly stopOnUnknownDelivery?: boolean | undefined;
  readonly modeOverride?: ResearchMode | undefined;
  readonly prepareAttempt: (provider: ProviderId, attemptIndex: number) => AttemptPlan;
  readonly onDelta?: ((chunk: string) => void) | undefined;
  readonly onStatus?: ((status: string) => void) | undefined;
  readonly signal?: AbortSignal | undefined;
};

function dedupeTargets(targets: readonly RouteTarget[]): readonly RouteTarget[] {
  const seen = new Set<string>();
  const out: RouteTarget[] = [];
  for (const t of targets) {
    const key = `${t.provider}:${t.mode}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(t);
    }
  }
  return out;
}

export class ProviderRouter {
  readonly providers: Readonly<Record<ProviderId, ChatProvider>>;
  readonly breaker: CircuitBreaker;
  private readonly defaultFallbackOrder: readonly ProviderId[];

  constructor(options: {
    readonly providers: Readonly<Record<ProviderId, ChatProvider>>;
    readonly breaker?: CircuitBreaker | undefined;
    readonly fallbackOrder?: readonly ProviderId[] | undefined;
  }) {
    this.providers = options.providers;
    this.breaker = options.breaker ?? new CircuitBreaker();
    this.defaultFallbackOrder = options.fallbackOrder ?? ["adot", "eeum", "talktalk"];
  }

  getProvider(id: ProviderId): ChatProvider {
    return this.providers[id];
  }

  getStats(): Readonly<Record<ProviderId, ProviderStatsSnapshot>> {
    return this.breaker.getStats();
  }

  async getAllAuthStatuses(): Promise<readonly ProviderAuthStatus[]> {
    return Promise.all([
      this.providers.adot.getAuthStatus(),
      this.providers.eeum.getAuthStatus(),
      this.providers.talktalk.getAuthStatus(),
    ]);
  }

  orderedProviders(override?: readonly ProviderId[]): readonly ProviderId[] {
    const raw = override && override.length > 0 ? override : this.defaultFallbackOrder;
    const eligible: ProviderId[] = [];
    for (const id of raw) {
      if (eligible.includes(id)) {
        continue;
      }
      if (id === "talktalk" && !this.providers.talktalk.hasAuth()) {
        continue;
      }
      eligible.push(id);
    }
    if (eligible.length === 0) {
      // A login-required provider can reject the request. Do not substitute an unlisted one.
      return raw.slice(0, 1);
    }
    const healthy = eligible.filter((id) => !this.breaker.isInCooldown(id));
    const cooled = eligible.filter((id) => this.breaker.isInCooldown(id));
    return [...healthy, ...cooled];
  }

  private expandResolution(
    res: ModelResolution,
    fallbackOrder?: readonly ProviderId[],
    modeOverride?: ResearchMode,
  ): readonly RouteTarget[] {
    const effMode = modeOverride && modeOverride !== "auto" ? modeOverride : res.mode;
    switch (res.kind) {
      case "provider":
        return [{ provider: res.provider, mode: effMode, canonicalModel: res.canonicalId }];
      case "auto":
      case "race":
        return this.orderedProviders(res.orderOverride ?? fallbackOrder).map((provider) => ({
          provider,
          mode: effMode,
          canonicalModel: res.canonicalId,
        }));
      default:
        return assertNever(res);
    }
  }

  async executeRoute(input: RouteExecuteInput, expiredProvider?: ProviderId): Promise<ChatResult> {
    input.signal?.throwIfAborted();
    const allowFallbacks = input.allowFallbacks ?? true;
    if (allowFallbacks && input.models && input.models.length > 0) {
      const chain: RouteTarget[] = [];
      for (const item of input.models) {
        const res = resolveModelSpec(item);
        if (res.kind === "race") {
          return runProviderRace({
            providers: this.providers,
            breaker: this.breaker,
            targets: this.orderedProviders(res.orderOverride ?? input.fallbackOrder),
            mode: input.modeOverride ?? res.mode,
            prepareAttempt: input.prepareAttempt,
            onDelta: input.onDelta,
            signal: input.signal,
          });
        }
        chain.push(...this.expandResolution(res, input.fallbackOrder, input.modeOverride));
      }
      return executeFallbackChain({
        providers: this.providers,
        breaker: this.breaker,
        targets: dedupeTargets(chain),
        stopOnUnknownDelivery: input.stopOnUnknownDelivery,
        prepareAttempt: input.prepareAttempt,
        onDelta: input.onDelta,
        onStatus: input.onStatus,
        signal: input.signal,
      });
    }

    const res = resolveModelSpec(input.models?.[0] ?? input.model);
    if (allowFallbacks && res.kind === "race") {
      const targets = this.orderedProviders(res.orderOverride ?? input.fallbackOrder);
      return runProviderRace({
        providers: this.providers,
        breaker: this.breaker,
        targets,
        mode: input.modeOverride ?? res.mode,
        prepareAttempt: input.prepareAttempt,
        onDelta: input.onDelta,
        signal: input.signal,
      });
    }

    // A strict retry keeps the original mode and model even if provider health changed.
    const rawTargets = this.expandResolution(
      !allowFallbacks && expiredProvider
        ? { ...res, kind: "provider", provider: expiredProvider }
        : res,
      input.fallbackOrder,
      input.modeOverride,
    );
    const targets = allowFallbacks ? rawTargets : rawTargets.slice(0, 1);
    const expanded =
      res.kind === "provider" &&
      allowFallbacks &&
      input.fallbackOrder &&
      input.fallbackOrder.length > 0
        ? [
            ...targets,
            ...this.orderedProviders(input.fallbackOrder)
              .filter((p) => p !== res.provider)
              .map((p) => ({
                provider: p,
                mode: targets[0]?.mode ?? "auto",
                canonicalModel: res.canonicalId,
              })),
          ]
        : targets;

    return executeFallbackChain({
      providers: this.providers,
      breaker: this.breaker,
      targets: dedupeTargets(expanded),
      stopOnUnknownDelivery: input.stopOnUnknownDelivery,
      prepareAttempt: input.prepareAttempt,
      onDelta: input.onDelta,
      onStatus: input.onStatus,
      signal: input.signal,
    });
  }

  async compare(input: {
    readonly prompt: string;
    readonly providers?: readonly ProviderId[] | undefined;
    readonly mode?: ResearchMode | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<readonly CompareItem[]> {
    const targets =
      input.providers && input.providers.length > 0
        ? input.providers
        : this.providers.talktalk.hasAuth()
          ? (["adot", "eeum", "talktalk"] as const)
          : (["adot", "eeum"] as const);
    return runProviderCompare({
      providers: this.providers,
      breaker: this.breaker,
      targets,
      prompt: input.prompt,
      mode: input.mode ?? "auto",
      signal: input.signal,
    });
  }
}
