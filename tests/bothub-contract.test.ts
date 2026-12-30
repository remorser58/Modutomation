import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { atomicWriteText } from "../src/core/private-fs.ts";
import { createGatewayApp } from "../src/gateway/app.ts";
import { createModuRuntime, type ModuRuntime } from "../src/runtime.ts";

const CapSchema = z.object({
  object: z.literal("modutomation.capabilities"),
  contract_version: z.literal(1),
  protocols: z.object({
    chat_completions: z.object({
      supported: z.literal(true),
      path: z.literal("/v1/chat/completions"),
    }),
  }),
  idempotency: z.object({
    supported: z.literal(true),
    header: z.literal("Idempotency-Key"),
    receipt_header: z.literal("X-Modutomation-Idempotency"),
    unknown_outcome: z.literal("not_resent"),
    replay_completed: z.literal(true),
    account_pin_in_fingerprint: z.literal(true),
  }),
  pooling: z.object({
    enabled: z.literal(true),
    id: z.literal("modu-providers"),
    account_header: z.literal("X-Modutomation-Account"),
  }),
});

const PoolSchema = z.object({
  object: z.literal("modutomation.pool"),
  id: z.literal("modu-providers"),
  accounts: z.array(z.object({ id: z.string(), state: z.string() })),
});

const ChatSchema = z.object({
  provider: z.string(),
  choices: z.array(z.object({ message: z.object({ content: z.string() }) })),
});

const ErrorSchema = z.object({
  error: z.object({ code: z.string(), message: z.string() }),
});

let upstream: ReturnType<typeof Bun.serve>;
let runtime: ModuRuntime;
let tempDir = "";
let eeumCalls = 0;
let adotFailMode: "ok" | "503" = "ok";

function sse(frames: readonly string[]): Response {
  const enc = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      start(c) {
        for (const f of frames) {
          c.enqueue(enc.encode(f));
        }
        c.close();
      },
    }),
    { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8" } },
  );
}

beforeAll(() => {
  tempDir = mkdtempSync(join(tmpdir(), "modu-bothub-contract-"));
  atomicWriteText(join(tempDir, "owner.key"), "local-owner-secret-token-123456\n", 0o600);

  upstream = Bun.serve({
    port: 0,
    async fetch(req): Promise<Response> {
      const url = new URL(req.url);
      if (url.pathname === "/adot/api/me") {
        return Response.json({ authenticated: false, anonymous: true });
      }
      if (url.pathname === "/adot/api/v1/conversations") {
        return Response.json({ id: "adot-bh-1" });
      }
      if (url.pathname === "/adot/api/v1/events") {
        if (adotFailMode === "503") {
          return new Response("upstream dead", { status: 503 });
        }
        return sse([
          'event: block.delta\ndata: {"delta":{"content":[{"type":"text","text":"에이닷응답"}]}}\n\n',
        ]);
      }
      if (url.pathname === "/eeum/moai") {
        return new Response("ok", {
          headers: { "Set-Cookie": "__Host-ai_sid=s1; Path=/; HttpOnly" },
        });
      }
      if (url.pathname === "/eeum/ai/moai/stream") {
        eeumCalls += 1;
        return sse([
          'event: thread\ndata: {"thread_id":"eeum-bh-1"}\n\n',
          'event: thread.item.done\ndata: {"item":{"type":"assistant_message","content":[{"type":"output_text","text":"이음응답"}]}}\n\n',
        ]);
      }
      return new Response("not found", { status: 404 });
    },
  });

  const base = `http://127.0.0.1:${upstream.port}`;
  runtime = createModuRuntime({
    configDir: tempDir,
    adotBaseUrl: `${base}/adot`,
    eeumBaseUrl: `${base}/eeum`,
    sleepFn: async () => {},
  });
});

afterAll(() => {
  runtime.close();
  void upstream.stop(true);
  rmSync(tempDir, { recursive: true, force: true });
});

describe("Bot Hub gateway contract (/v1/capabilities, /v1/pool, Idempotency-Key)", () => {
  it("loads owner.key automatically, exposes capabilities and pool, and enforces strict idempotency & no-fallback", async () => {
    const app = createGatewayApp(runtime);
    const authHdr = { Authorization: "Bearer local-owner-secret-token-123456" };

    const denied = await app.request("http://127.0.0.1/v1/capabilities");
    expect(denied.status).toBe(401);

    const capRes = await app.request("http://127.0.0.1/v1/capabilities", { headers: authHdr });
    expect(capRes.status).toBe(200);
    CapSchema.parse(await capRes.json());

    const poolRes = await app.request("http://127.0.0.1/v1/pool", { headers: authHdr });
    expect(poolRes.status).toBe(200);
    const pool = PoolSchema.parse(await poolRes.json());
    expect(pool.accounts.find((a) => a.id === "talktalk")?.state).toBe("login_required");

    const reqBody = JSON.stringify({
      model: "modu/auto",
      messages: [{ role: "user", content: "이음으로만 답해줘" }],
    });

    const first = await app.request("http://127.0.0.1/v1/chat/completions", {
      method: "POST",
      headers: {
        ...authHdr,
        "Content-Type": "application/json",
        "Idempotency-Key": "bothub-job-1",
        "X-Modutomation-Account": "eeum",
      },
      body: reqBody,
    });
    expect(first.status).toBe(200);
    expect(first.headers.get("X-Modutomation-Idempotency")).toBe("recorded");
    expect(first.headers.get("X-Modutomation-Account")).toBe("eeum");
    expect(ChatSchema.parse(await first.json()).provider).toBe("eeum");
    expect(eeumCalls).toBe(1);

    const replay = await app.request("http://127.0.0.1/v1/chat/completions", {
      method: "POST",
      headers: {
        ...authHdr,
        "Content-Type": "application/json",
        "Idempotency-Key": "bothub-job-1",
        "X-Modutomation-Account": "eeum",
      },
      body: reqBody,
    });
    expect(replay.status).toBe(200);
    expect(replay.headers.get("X-Modutomation-Idempotency")).toBe("replayed");
    expect(eeumCalls).toBe(1);

    const conflict = await app.request("http://127.0.0.1/v1/chat/completions", {
      method: "POST",
      headers: {
        ...authHdr,
        "Content-Type": "application/json",
        "Idempotency-Key": "bothub-job-1",
        "X-Modutomation-Account": "adot",
      },
      body: reqBody,
    });
    expect(conflict.status).toBe(409);
    expect(ErrorSchema.parse(await conflict.json()).error.code).toBe("idempotency_conflict");

    adotFailMode = "503";
    const failedPin = await app.request("http://127.0.0.1/v1/chat/completions", {
      method: "POST",
      headers: {
        ...authHdr,
        "Content-Type": "application/json",
        "Idempotency-Key": "bothub-job-fail",
        "X-Modutomation-Account": "adot",
      },
      body: reqBody,
    });
    expect(failedPin.status).toBe(502);
    expect(failedPin.headers.get("X-Modutomation-Idempotency")).toBe("unknown");
    expect(eeumCalls).toBe(1);

    const retryUnknown = await app.request("http://127.0.0.1/v1/chat/completions", {
      method: "POST",
      headers: {
        ...authHdr,
        "Content-Type": "application/json",
        "Idempotency-Key": "bothub-job-fail",
        "X-Modutomation-Account": "adot",
      },
      body: reqBody,
    });
    expect(retryUnknown.status).toBe(409);
    expect(retryUnknown.headers.get("X-Modutomation-Idempotency")).toBe("unknown");
    expect(eeumCalls).toBe(1);
  });
});
