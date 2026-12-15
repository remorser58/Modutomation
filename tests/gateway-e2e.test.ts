import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { saveConfig } from "../src/core/config.ts";
import { createGatewayApp } from "../src/gateway/app.ts";
import { createModuRuntime, type ModuRuntime } from "../src/runtime.ts";

function sseResponse(frames: readonly string[]): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      start(c) {
        for (const f of frames) {
          c.enqueue(encoder.encode(f));
        }
        c.close();
      },
    }),
    { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8" } },
  );
}

const AdotEventReqSchema = z.object({
  message: z
    .object({ content: z.array(z.object({ text: z.string().optional() })).optional() })
    .optional(),
});
const EeumReqSchema = z.object({ q: z.string().optional() });
const ChatCmplRespSchema = z.object({
  choices: z.array(
    z.object({
      finish_reason: z.string(),
      message: z.object({
        tool_calls: z.array(z.object({ function: z.object({ name: z.string() }) })).optional(),
      }),
    }),
  ),
});
const RespApiSchema = z.object({ id: z.string(), session_id: z.string() });

let upstreamServer: ReturnType<typeof Bun.serve>;
let runtime: ModuRuntime;
let runtimeWithKey: ModuRuntime;
let tempDir = "";
let keyTempDir = "";
let adotFail = false;
const capturedEeumPrompts: string[] = [];

beforeAll(() => {
  tempDir = mkdtempSync(join(tmpdir(), "modu-gw-test-"));
  keyTempDir = mkdtempSync(join(tmpdir(), "modu-gw-key-"));
  saveConfig(keyTempDir, { apiKey: "secret-gateway-key", harnessMirrorMode: "off" });
  saveConfig(tempDir, { harnessTargets: ["modu-jsonl"], harnessMirrorMode: "native" });

  upstreamServer = Bun.serve({
    port: 0,
    async fetch(req): Promise<Response> {
      const url = new URL(req.url);
      if (url.pathname === "/adot/api/me") {
        return Response.json({ authenticated: false, anonymous: true });
      }
      if (url.pathname === "/adot/api/v1/conversations") {
        return Response.json({ id: "adot-gw-1" });
      }
      if (url.pathname === "/adot/api/v1/events") {
        if (adotFail) {
          return new Response("down", { status: 503 });
        }
        const body = AdotEventReqSchema.parse(await req.json());
        const text = body.message?.content?.[0]?.text ?? "";
        if (text.includes("tool_call")) {
          return sseResponse([
            'event: block.delta\ndata: {"delta":{"content":[{"type":"text","text":"<tool_call>{\\"name\\":\\"ping\\",\\"arguments\\":{\\"n\\":1}}</tool_call>"}]}}\n\n',
          ]);
        }
        return sseResponse([
          `event: block.delta\ndata: {"delta":{"content":[{"type":"text","text":"에이닷:${text.slice(0, 30)}"}]}}\n\n`,
        ]);
      }
      if (url.pathname === "/eeum/moai") {
        return new Response("ok", {
          headers: { "Set-Cookie": "__Host-ai_sid=e-sid; Path=/; HttpOnly" },
        });
      }
      if (url.pathname === "/eeum/ai/moai/stream") {
        const body = EeumReqSchema.parse(await req.json());
        capturedEeumPrompts.push(body.q ?? "");
        return sseResponse([
          'event: thread\ndata: {"thread_id":"eeum-gw-1"}\n\n',
          'event: thread.item.done\ndata: {"item":{"type":"assistant_message","content":[{"type":"output_text","text":"이음재수화응답"}]}}\n\n',
        ]);
      }
      if (url.pathname === "/eeum/ai/moai/tts/ticket") {
        return Response.json({ ticket: "tk" });
      }
      if (url.pathname === "/gateway/media/voice-tts/v1/tts") {
        return Response.json({
          data: { audio: Buffer.from(new Uint8Array([0x49, 0x44, 0x33, 0x04])).toString("base64") },
        });
      }
      return new Response("not found", { status: 404 });
    },
  });

  const base = `http://127.0.0.1:${upstreamServer.port}`;
  runtime = createModuRuntime({
    configDir: tempDir,
    adotBaseUrl: `${base}/adot`,
    eeumBaseUrl: `${base}/eeum`,
    eeumGatewayUrl: `${base}/gateway`,
    sleepFn: async () => {},
  });
  runtimeWithKey = createModuRuntime({
    configDir: keyTempDir,
    adotBaseUrl: `${base}/adot`,
    eeumBaseUrl: `${base}/eeum`,
    eeumGatewayUrl: `${base}/gateway`,
    sleepFn: async () => {},
  });
});

afterAll(() => {
  runtime.close();
  runtimeWithKey.close();
  void upstreamServer.stop(true);
  rmSync(tempDir, { recursive: true, force: true });
  rmSync(keyTempDir, { recursive: true, force: true });
});

describe("OpenAI 2api & Admin Gateway E2E", () => {
  it("handles /v1/models, /v1/chat/completions stream/non-stream, tool_calls, and /v1/responses failover continuity", async () => {
    const app = createGatewayApp(runtime);

    const mRes = await app.request("http://127.0.0.1/v1/models/skt%2Fadot-all");
    expect(mRes.status).toBe(200);

    const toolRes = await app.request("http://127.0.0.1/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "skt/adot-all",
        messages: [{ role: "user", content: "call ping" }],
        tools: [
          {
            type: "function",
            function: {
              name: "ping",
              parameters: { type: "object", properties: { n: { type: "number" } } },
            },
          },
        ],
      }),
    });
    expect(toolRes.status).toBe(200);
    const toolBody = ChatCmplRespSchema.parse(await toolRes.json());
    expect(toolBody.choices[0]?.finish_reason).toBe("tool_calls");
    expect(toolBody.choices[0]?.message.tool_calls?.[0]?.function.name).toBe("ping");

    const sseRes = await app.request("http://127.0.0.1/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "modu/auto",
        stream: true,
        stream_options: { include_usage: true },
        messages: [{ role: "user", content: "스트리밍 테스트" }],
      }),
    });
    expect(sseRes.status).toBe(200);
    const sseText = await sseRes.text();
    expect(sseText).toContain("에이닷:스트리밍 테스트");
    expect(sseText).toContain('"total_tokens"');
    expect(sseText).toContain("[DONE]");

    adotFail = false;
    const resp1 = await app.request("http://127.0.0.1/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "modu/auto", input: "첫 응답 기억해줘: 비밀코드99" }),
    });
    expect(resp1.status).toBe(200);
    const r1Json = RespApiSchema.parse(await resp1.json());

    adotFail = true;
    const resp2 = await app.request("http://127.0.0.1/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "modu/auto",
        previous_response_id: r1Json.id,
        input: "방금 코드 뭐였지?",
      }),
    });
    expect(resp2.status).toBe(200);
    expect(resp2.headers.get("X-Modu-Provider")).toBe("eeum");
    expect(resp2.headers.get("X-Modu-Context-Strategy")).toBe("rehydrate");
    expect(capturedEeumPrompts.at(-1)).toContain("비밀코드99");

    const ttsRes = await app.request("http://127.0.0.1/v1/audio/speech", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ input: "안녕하세요", voice: "mina" }),
    });
    expect(ttsRes.status).toBe(200);
    expect(ttsRes.headers.get("Content-Type")).toBe("audio/mpeg");
    expect((await ttsRes.arrayBuffer()).byteLength).toBe(4);

    const branchRes = await app.request(
      `http://127.0.0.1/v1/sessions/${r1Json.session_id}/branch`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ from_seq: 2 }),
      },
    );
    expect(branchRes.status).toBe(201);

    const deniedAdmin = await app.request("http://127.0.0.1/v1/auth/status", {
      headers: { "X-Forwarded-For": "203.0.113.5" },
    });
    expect(deniedAdmin.status).toBe(403);
  });

  it("enforces constant-time Bearer API key authentication when configured", async () => {
    const app = createGatewayApp(runtimeWithKey);
    const unauth = await app.request("http://127.0.0.1/v1/models");
    expect(unauth.status).toBe(401);

    const healthOpen = await app.request("http://127.0.0.1/v1/health");
    expect(healthOpen.status).toBe(200);

    const authed = await app.request("http://127.0.0.1/v1/models", {
      headers: { Authorization: "Bearer secret-gateway-key" },
    });
    expect(authed.status).toBe(200);
  });
});
