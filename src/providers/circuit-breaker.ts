import { ModuAuthError, ModuProviderError } from "../core/errors.ts";
import { PROVIDER_IDS, type ProviderId } from "../core/types.ts";

export type ProviderStatsSnapshot = {
  readonly requests: number;
  readonly successes: number;
  readonly failures: number;
  readonly avgLatencyMs: number;
  readonly emaLatencyMs: number;
  readonly cooldownRemainingSec: number;
  readonly cooldownReason: string | undefined;
  readonly lastError: string | undefined;
};

type MutableProviderMetric = {
  requests: number;
  successes: number;
  failures: number;
  totalLatencyMs: number;
  emaLatencyMs: number;
  cooldownUntilMs: number;
  cooldownReason: string | undefined;
  lastError: string | undefined;
};

function computeCooldownMs(error: unknown): { readonly ms: number; readonly reason: string } {
  if (error instanceof ModuAuthError) {
    return { ms: 300_000, reason: "Auth required" };
  }
  if (error instanceof ModuProviderError) {
    if (error.isQuotaExceeded || error.status === 403) {
      return { ms: 600_000, reason: `HTTP ${error.status ?? 403} quota` };
    }
    if (error.status === 429) {
      return { ms: (error.retryAfterSec ?? 60) * 1000, reason: "HTTP 429 rate limit" };
    }
    if (error.status === 401) {
      return { ms: 300_000, reason: "HTTP 401 unauthorized" };
    }
    if (error.status !== undefined && error.status >= 500) {
      return { ms: 30_000, reason: `HTTP ${error.status}` };
    }
  }
  return { ms: 0, reason: "" };
}

/**
 * Stateful health and cooldown tracker per upstream provider.
 * Mutation is the documented responsibility of this circuit breaker.
 */
export class CircuitBreaker {
  private readonly nowMs: () => number;
  private readonly metrics = new Map<ProviderId, MutableProviderMetric>();

  constructor(nowMs: () => number = Date.now) {
    this.nowMs = nowMs;
    for (const id of PROVIDER_IDS) {
      this.metrics.set(id, {
        requests: 0,
        successes: 0,
        failures: 0,
        totalLatencyMs: 0,
        emaLatencyMs: 0,
        cooldownUntilMs: 0,
        cooldownReason: undefined,
        lastError: undefined,
      });
    }
  }

  private getMetric(provider: ProviderId): MutableProviderMetric {
    const existing = this.metrics.get(provider);
    if (existing) {
      return existing;
    }
    const created: MutableProviderMetric = {
      requests: 0,
      successes: 0,
      failures: 0,
      totalLatencyMs: 0,
      emaLatencyMs: 0,
      cooldownUntilMs: 0,
      cooldownReason: undefined,
      lastError: undefined,
    };
    this.metrics.set(provider, created);
    return created;
  }

  isInCooldown(provider: ProviderId): boolean {
    const m = this.getMetric(provider);
    const now = this.nowMs();
    if (m.cooldownUntilMs > now) {
      return true;
    }
    if (m.cooldownUntilMs > 0) {
      m.cooldownUntilMs = 0;
      m.cooldownReason = undefined;
    }
    return false;
  }

  clearCooldown(provider?: ProviderId): void {
    if (provider) {
      const m = this.getMetric(provider);
      m.cooldownUntilMs = 0;
      m.cooldownReason = undefined;
      return;
    }
    for (const m of this.metrics.values()) {
      m.cooldownUntilMs = 0;
      m.cooldownReason = undefined;
    }
  }

  recordSuccess(provider: ProviderId, latencyMs: number): void {
    const m = this.getMetric(provider);
    const safeLatency = Math.max(0, latencyMs);
    m.requests += 1;
    m.successes += 1;
    m.totalLatencyMs += safeLatency;
    m.emaLatencyMs =
      m.emaLatencyMs === 0 ? safeLatency : Math.round(m.emaLatencyMs * 0.7 + safeLatency * 0.3);
    m.lastError = undefined;
    m.cooldownUntilMs = 0;
    m.cooldownReason = undefined;
  }

  recordFailure(provider: ProviderId, error: unknown): void {
    const m = this.getMetric(provider);
    m.requests += 1;
    m.failures += 1;
    m.lastError = (error instanceof Error ? error.message : String(error)).slice(0, 200);
    const cooldown = computeCooldownMs(error);
    if (cooldown.ms > 0) {
      m.cooldownUntilMs = this.nowMs() + cooldown.ms;
      m.cooldownReason = cooldown.reason;
    }
  }

  getStats(): Readonly<Record<ProviderId, ProviderStatsSnapshot>> {
    const now = this.nowMs();
    const build = (id: ProviderId): ProviderStatsSnapshot => {
      const m = this.getMetric(id);
      const remMs = Math.max(0, m.cooldownUntilMs - now);
      return {
        requests: m.requests,
        successes: m.successes,
        failures: m.failures,
        avgLatencyMs: m.successes > 0 ? Math.round(m.totalLatencyMs / m.successes) : 0,
        emaLatencyMs: m.emaLatencyMs,
        cooldownRemainingSec: Math.ceil(remMs / 1000),
        cooldownReason: remMs > 0 ? m.cooldownReason : undefined,
        lastError: m.lastError,
      };
    };
    return {
      adot: build("adot"),
      eeum: build("eeum"),
      talktalk: build("talktalk"),
    };
  }
}
