import { describe, expect, it } from "bun:test";
import { ModuProviderError } from "../src/core/errors.ts";
import { asProviderConvId, type ProviderId } from "../src/core/types.ts";
import { CircuitBreaker } from "../src/providers/circuit-breaker.ts";
import type {
  ChatProvider,
  ProviderAuthStatus,
  ProviderChatInput,
  ProviderChatOutput,
} from "../src/providers/contract.ts";
import { ProviderRouter } from "../src/providers/router.ts";

function makeFakeProvider(
  id: ProviderId,
  handler: (input: ProviderChatInput) => Promise<ProviderChatOutput>,
): ChatProvider {
  return {
    id,
    displayName: id,
    hasAuth: () => true,
    getAuthStatus: async (): Promise<ProviderAuthStatus> => ({
      provider: id,
      authenticated: true,
      anonymous: false,
      cookiePath: "",
    }),
    setCookieHeader: () => {},
    clearSession: () => {},
    chat: handler,
  };
}

describe("CircuitBreaker & ProviderRouter", () => {
  it("enters cooldown on quota error and clears deterministically when injected clock advances", () => {
    let now = 1_000_000;
    const breaker = new CircuitBreaker(() => now);
    breaker.recordFailure(
      "eeum",
      new ModuProviderError({
        provider: "eeum",
        status: 403,
        isQuotaExceeded: true,
        message: "quota",
      }),
    );
    expect(breaker.isInCooldown("eeum")).toBe(true);
    expect(breaker.getStats().eeum.cooldownRemainingSec).toBe(600);

    now += 600_001;
    expect(breaker.isInCooldown("eeum")).toBe(false);
    expect(breaker.getStats().eeum.cooldownRemainingSec).toBe(0);
  });

  it("falls back before streaming starts and reuses prepareAttempt per target provider", async () => {
    const promptsSeen: string[] = [];
    const adot = makeFakeProvider("adot", async () => {
      throw new ModuProviderError({ provider: "adot", status: 429, message: "rate limit" });
    });
    const eeum = makeFakeProvider("eeum", async (input) => ({
      provider: "eeum",
      conversationId: asProviderConvId("e-1"),
      text: `ok:${input.prompt}`,
      sources: [],
      latencyMs: 12,
    }));
    const talktalk = makeFakeProvider("talktalk", async () => ({
      provider: "talktalk",
      conversationId: asProviderConvId("t-1"),
      text: "unused",
      sources: [],
      latencyMs: 10,
    }));

    const router = new ProviderRouter({ providers: { adot, eeum, talktalk } });
    const res = await router.executeRoute({
      model: "modu/auto",
      prepareAttempt: (pid) => {
        promptsSeen.push(pid);
        return {
          prompt: pid === "adot" ? "delta-only" : "rehydrated-full",
          strategy: pid === "adot" ? "delta" : "rehydrate",
        };
      },
    });

    expect(promptsSeen).toEqual(["adot", "eeum"]);
    expect(res.provider).toBe("eeum");
    expect(res.fallbackUsed).toBe(true);
    expect(res.text).toBe("ok:rehydrated-full");
  });

  it("refuses to splice a second provider if the first provider already emitted streaming deltas", async () => {
    const adot = makeFakeProvider("adot", async (input) => {
      input.onDelta?.("partial-");
      throw new ModuProviderError({ provider: "adot", status: 500, message: "mid-stream drop" });
    });
    const eeum = makeFakeProvider("eeum", async () => ({
      provider: "eeum",
      conversationId: undefined,
      text: "should-not-run",
      sources: [],
      latencyMs: 5,
    }));
    const talktalk = makeFakeProvider("talktalk", async () => ({
      provider: "talktalk",
      conversationId: undefined,
      text: "unused",
      sources: [],
      latencyMs: 5,
    }));

    const router = new ProviderRouter({ providers: { adot, eeum, talktalk } });
    const chunks: string[] = [];
    let caught: unknown;
    try {
      await router.executeRoute({
        model: "modu/auto",
        onDelta: (c) => chunks.push(c),
        prepareAttempt: () => ({ prompt: "hi", strategy: "fresh" }),
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ModuProviderError);
    if (caught instanceof ModuProviderError) {
      expect(caught.message).toContain("mid-stream drop");
    }
    expect(chunks).toEqual(["partial-"]);
  });

  it("aborts slow losers in race mode and returns fastest non-empty winner", async () => {
    let slowAborted = false;
    const adot = makeFakeProvider(
      "adot",
      (input) =>
        new Promise((_, reject) => {
          input.signal?.addEventListener(
            "abort",
            () => {
              slowAborted = true;
              reject(new Error("aborted"));
            },
            { once: true },
          );
        }),
    );
    const eeum = makeFakeProvider("eeum", async () => ({
      provider: "eeum",
      conversationId: asProviderConvId("fast-1"),
      text: "fastest",
      sources: [],
      latencyMs: 3,
    }));
    const talktalk = makeFakeProvider("talktalk", async () => ({
      provider: "talktalk",
      conversationId: undefined,
      text: "",
      sources: [],
      latencyMs: 1,
    }));

    const router = new ProviderRouter({ providers: { adot, eeum, talktalk } });
    const res = await router.executeRoute({
      model: "modu/auto:race",
      prepareAttempt: () => ({ prompt: "race?", strategy: "fresh" }),
    });

    expect(res.provider).toBe("eeum");
    expect(res.text).toBe("fastest");
    expect(slowAborted).toBe(true);
  });
});
