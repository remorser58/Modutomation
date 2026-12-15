import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG } from "../src/core/config.ts";
import { ModuProviderError } from "../src/core/errors.ts";
import { asProviderConvId, type ProviderId } from "../src/core/types.ts";
import type {
  ChatProvider,
  ProviderAuthStatus,
  ProviderChatInput,
  ProviderChatOutput,
} from "../src/providers/contract.ts";
import { ProviderRouter } from "../src/providers/router.ts";
import { SessionManager } from "../src/session/manager.ts";
import { SessionStore } from "../src/session/store.ts";

const tempDirs: string[] = [];

function makeTempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "modu-session-test-"));
  tempDirs.push(dir);
  return join(dir, "modutomation.sqlite");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function fakeProvider(
  id: ProviderId,
  fn: (input: ProviderChatInput) => Promise<ProviderChatOutput>,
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
    chat: fn,
  };
}

describe("Durable Session Engine & Context Compiler", () => {
  it("switches from delta to rehydrate on cross-provider failover and recovers from upstream 404", async () => {
    const dbPath = makeTempDb();
    let adotCalls = 0;
    let adotFailWith: "none" | "429" | "404-once" = "none";
    const eeumPrompts: string[] = [];
    const adotPrompts: string[] = [];

    const adot = fakeProvider("adot", async (input) => {
      adotCalls += 1;
      adotPrompts.push(input.prompt);
      if (adotFailWith === "429") {
        throw new ModuProviderError({ provider: "adot", status: 429, message: "busy" });
      }
      if (adotFailWith === "404-once") {
        adotFailWith = "none";
        throw new ModuProviderError({
          provider: "adot",
          status: 404,
          isSessionNotFound: true,
          message: "expired",
        });
      }
      return {
        provider: "adot",
        conversationId: asProviderConvId(`adot-${adotCalls}`),
        text: `adot-reply-${adotCalls}`,
        sources: [],
        latencyMs: 10,
      };
    });

    const eeum = fakeProvider("eeum", async (input) => {
      eeumPrompts.push(input.prompt);
      return {
        provider: "eeum",
        conversationId: asProviderConvId("eeum-1"),
        text: "eeum-reply",
        sources: [],
        latencyMs: 12,
      };
    });

    const talktalk = fakeProvider("talktalk", async () => ({
      provider: "talktalk",
      conversationId: undefined,
      text: "unused",
      sources: [],
      latencyMs: 5,
    }));

    const store1 = new SessionStore(dbPath);
    const router1 = new ProviderRouter({ providers: { adot, eeum, talktalk } });
    const mgr1 = new SessionManager({ store: store1, router: router1, config: DEFAULT_CONFIG });

    const r1 = await mgr1.executeTurn({ messages: [{ role: "user", content: "첫 질문: 서울" }] });
    expect(r1.contextStrategy).toBe("fresh");

    const r2 = await mgr1.executeTurn({
      messages: [{ role: "user", content: "둘째 질문: 부산" }],
      explicitSessionId: r1.session.id,
    });
    expect(r2.contextStrategy).toBe("delta");
    expect(adotPrompts.at(-1)).toBe("둘째 질문: 부산");
    store1.close();

    // Reopen SQLite after restart -> adot fails 429 -> failover to eeum MUST rehydrate prior history
    const store2 = new SessionStore(dbPath);
    adotFailWith = "429";
    const router2 = new ProviderRouter({ providers: { adot, eeum, talktalk } });
    const mgr2 = new SessionManager({ store: store2, router: router2, config: DEFAULT_CONFIG });

    const r3 = await mgr2.executeTurn({
      messages: [{ role: "user", content: "셋째 질문: 제주" }],
      previousResponseId: r2.responseId,
    });
    expect(r3.session.id).toBe(r1.session.id);
    expect(r3.provider).toBe("eeum");
    expect(r3.contextStrategy).toBe("rehydrate");
    expect(eeumPrompts[0]).toContain("첫 질문: 서울");
    expect(eeumPrompts[0]).toContain("둘째 질문: 부산");
    expect(eeumPrompts[0]).toContain("셋째 질문: 제주");

    // Next turn back on adot with expired upstream conv (404) -> auto clears binding & rehydrates
    adotFailWith = "404-once";
    const r4 = await mgr2.executeTurn({
      messages: [{ role: "user", content: "넷째 질문: 대구" }],
      explicitSessionId: r1.session.id,
      model: "skt/adot-all",
    });
    expect(r4.provider).toBe("adot");
    expect(r4.contextStrategy).toBe("rehydrate");
    expect(adotPrompts.at(-1)).toContain("셋째 질문: 제주");
    store2.close();
  });

  it("auto-branches on edited transcript prefix, compacts old turns, and finds hits via FTS5", async () => {
    const dbPath = makeTempDb();
    const store = new SessionStore(dbPath);
    const promptsSent: string[] = [];

    const adot = fakeProvider("adot", async (input) => {
      promptsSent.push(input.prompt);
      return {
        provider: "adot",
        conversationId: asProviderConvId("a-1"),
        text: `결정: ${input.prompt.slice(-10)}`,
        sources: [],
        latencyMs: 5,
      };
    });
    const eeum = fakeProvider("eeum", async () => ({
      provider: "eeum",
      conversationId: undefined,
      text: "eeum",
      sources: [],
      latencyMs: 5,
    }));
    const talktalk = fakeProvider("talktalk", async () => ({
      provider: "talktalk",
      conversationId: undefined,
      text: "tt",
      sources: [],
      latencyMs: 5,
    }));

    const cfg = {
      ...DEFAULT_CONFIG,
      compactAfterTurns: 4,
      keepRecentTurns: 2,
      contextTokenBudget: 1500,
    };
    const router = new ProviderRouter({ providers: { adot, eeum, talktalk } });
    const mgr = new SessionManager({ store, router, config: cfg });

    const t1 = await mgr.executeTurn({
      messages: [{ role: "user", content: "1번 질문 키워드은하수" }],
      cwd: "/tmp/proj",
    });
    await mgr.executeTurn({
      messages: [
        { role: "user", content: "1번 질문 키워드은하수" },
        { role: "assistant", content: t1.assistantTurn.content },
        { role: "user", content: "2번 질문 파일 /src/app.ts 수정" },
      ],
      cwd: "/tmp/proj",
    });

    // Simulate client editing message #2 while keeping message #1 prefix -> auto branch!
    const forked = await mgr.executeTurn({
      messages: [
        { role: "user", content: "1번 질문 키워드은하수" },
        { role: "assistant", content: t1.assistantTurn.content },
        { role: "user", content: "수정된 2번 질문" },
      ],
      cwd: "/tmp/proj",
    });
    expect(forked.session.id).not.toBe(t1.session.id);
    expect(forked.session.parentSessionId).toBe(t1.session.id);

    // Compact main session & search FTS5
    const t3 = await mgr.executeTurn({
      messages: [{ role: "user", content: "3번 질문 계속" }],
      explicitSessionId: t1.session.id,
    });
    expect(t3.compactedUpToSeq).toBe(2);
    expect(store.links.getSummary(t1.session.id)?.summaryText).toContain("1번 질문 키워드은하수");

    const hits = store.searchTurns("키워드은하수");
    expect(hits.length).toBeGreaterThanOrEqual(1);
    store.close();
  });
});
