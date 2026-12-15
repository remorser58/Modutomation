import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { ModuAuthError, ModuProviderError } from "../src/core/errors.ts";
import { asProviderConvId } from "../src/core/types.ts";
import { AdotProvider } from "../src/providers/adot.ts";
import { EeumProvider } from "../src/providers/eeum.ts";
import { fetchDaumTrends, synthesizeEeumSpeech } from "../src/providers/eeum-extras.ts";
import { ToktokProvider } from "../src/providers/toktok.ts";

function sseResponse(frames: readonly string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) {
        controller.enqueue(encoder.encode(frame));
      }
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "text/event-stream; charset=utf-8" },
  });
}

async function catchAsyncError(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
    return undefined;
  } catch (err) {
    return err;
  }
}

const AdotEventReqSchema = z.object({
  metadata: z.object({ conversation_id: z.string().optional() }).optional(),
});
const EeumStreamReqSchema = z.object({ q: z.string().optional() });
const ToktokRunReqSchema = z.object({
  input: z.object({ prompt: z.string().optional() }).optional(),
});

let server: ReturnType<typeof Bun.serve>;
let baseUrl = "";
let tempDir = "";
let eeumCalls = 0;
let toktokTokenVersion = 1;

beforeAll(() => {
  tempDir = mkdtempSync(join(tmpdir(), "modu-wire-test-"));
  server = Bun.serve({
    port: 0,
    async fetch(req): Promise<Response> {
      const url = new URL(req.url);
      const cookie = req.headers.get("cookie") ?? "";

      if (url.pathname === "/adot/api/me") {
        if (cookie.includes("DEVICE_SERIAL_NUMBER=anon-1")) {
          return Response.json({ authenticated: false, anonymous: true });
        }
        return Response.json({ authenticated: false, anonymous: false });
      }
      if (url.pathname === "/adot/login") {
        return new Response(null, {
          status: 302,
          headers: {
            Location: "/adot/api/me",
            "Set-Cookie": "DEVICE_SERIAL_NUMBER=anon-1; Path=/; HttpOnly",
          },
        });
      }
      if (url.pathname === "/adot/api/v1/conversations" && req.method === "POST") {
        return Response.json({ id: "adot-conv-1" });
      }
      if (url.pathname === "/adot/api/v1/events" && req.method === "POST") {
        const body = AdotEventReqSchema.parse(await req.json());
        if (body.metadata?.conversation_id === "missing-conv") {
          return new Response("conversation not found", { status: 404 });
        }
        return sseResponse([
          'event: block.delta\ndata: {"delta":{"content":[{"type":"text","text":"안녕"}]}}\n\n',
          'event: block.delta\ndata: {"delta":{"content":[{"type":"text","text":"하세요"}]}}\n\n',
          'event: block.done\ndata: {"message":{"content":[{"type":"json","json":{"payload":{"sources":[{"title":"SKT","url":"https://skt.example.com"}]}}}]}}\n\n',
        ]);
      }

      if (url.pathname === "/eeum/moai") {
        return new Response("<html>ok</html>", {
          status: 200,
          headers: { "Set-Cookie": "__Host-ai_sid=eeum-sid-1; Path=/; HttpOnly" },
        });
      }
      if (url.pathname === "/eeum/ai/moai/stream") {
        eeumCalls += 1;
        const body = EeumStreamReqSchema.parse(await req.json());
        if (body.q === "trigger-429" && eeumCalls === 1) {
          return Response.json({ retry_after_sec: 1 }, { status: 429 });
        }
        if (body.q === "trigger-quota") {
          return new Response("anon_quota_exceeded", { status: 403 });
        }
        return sseResponse([
          'event: thread\ndata: {"thread_id":"eeum-thread-1"}\n\n',
          'event: snapshot\ndata: {"aurora":{"patches":[{"op":"append","path":"/text","value":"이음"},{"url":"https://daum.example.com","title":"다음"}]}}\n\n',
          'event: thread.item.done\ndata: {"item":{"type":"assistant_message","content":[{"type":"output_text","text":"이음답변"}]}}\n\n',
        ]);
      }
      if (url.pathname === "/eeum/ai/moai/tts/ticket") {
        return Response.json({ ticket: "tts-tk-1" });
      }
      if (url.pathname === "/gateway/media/voice-tts/v1/tts") {
        if (req.headers.get("authorization") !== "Bearer tts-tk-1") {
          return new Response("bad ticket", { status: 401 });
        }
        return Response.json({
          data: { audio: Buffer.from(new Uint8Array([0x49, 0x44, 0x33])).toString("base64") },
        });
      }
      if (url.pathname === "/eeum/ai/moai/trend/ticket") {
        return Response.json({ ticket: "trend-tk-1" });
      }
      if (url.pathname === "/gateway/realtime-trend/web-v1/keywords") {
        return Response.json({
          updatedAt: "2026-12-15T13:30:00+09:00",
          data: [{ displayRank: 1, expandedKeyword: "모두의 AI", status: "UP" }],
        });
      }

      if (url.pathname === "/aoa/api/v1/users/me") {
        if (!cookie.includes("_kawlt=valid")) {
          return new Response("unauthorized", { status: 401 });
        }
        toktokTokenVersion += 1;
        return Response.json({ accessToken: `tok-${toktokTokenVersion}` });
      }
      if (url.pathname === "/chatkit/api/v1/threads" && req.method === "POST") {
        return Response.json({ id: "kakao-th-1" });
      }
      if (url.pathname === "/chatkit/api/v1/threads/kakao-th-1/run") {
        const body = ToktokRunReqSchema.parse(await req.json());
        if (body.input?.prompt === "fallback-messages") {
          return sseResponse(["data: [DONE]\n\n"]);
        }
        if (
          body.input?.prompt === "refresh-once" &&
          req.headers.get("authorization") === "Bearer tok-2"
        ) {
          return new Response("expired", { status: 401 });
        }
        return sseResponse([
          'data: {"delta":"톡톡 응답","sources":[{"title":"카카오","url":"https://kakao.example.com"}]}\n\n',
        ]);
      }
      if (url.pathname === "/chatkit/api/v1/threads/kakao-th-1/messages") {
        return Response.json({ data: [{ role: "assistant", content: "메시지 폴백 응답" }] });
      }
      return new Response("not found", { status: 404 });
    },
  });
  baseUrl = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
  void server.stop(true);
  rmSync(tempDir, { recursive: true, force: true });
});

describe("Wire-level Providers", () => {
  it("bootstraps Adot anonymous session across 302 redirect, streams deltas, and marks 404 as session-not-found", async () => {
    const adot = new AdotProvider({ baseUrl: `${baseUrl}/adot`, configDir: tempDir });
    const deltas: string[] = [];
    const res = await adot.chat({ prompt: "안녕", mode: "auto", onDelta: (c) => deltas.push(c) });

    expect(res.conversationId).toBe(asProviderConvId("adot-conv-1"));
    expect(res.text).toBe("안녕하세요");
    expect(deltas).toEqual(["안녕", "하세요"]);
    expect(res.sources).toEqual([{ title: "SKT", url: "https://skt.example.com" }]);

    const err = await catchAsyncError(() =>
      adot.chat({
        prompt: "missing",
        conversationId: asProviderConvId("missing-conv"),
        mode: "auto",
      }),
    );
    expect(err).toBeInstanceOf(ModuProviderError);
    if (err instanceof ModuProviderError) {
      expect(err.isSessionNotFound).toBe(true);
      expect(err.status).toBe(404);
    }
  });

  it("handles Eeum Aurora delta reconciliation, 429 retry, 403 quota error, TTS, and Trends", async () => {
    const eeum = new EeumProvider({
      baseUrl: `${baseUrl}/eeum`,
      gatewayUrl: `${baseUrl}/gateway`,
      configDir: tempDir,
      sleepFn: async () => {},
    });

    eeumCalls = 0;
    const deltas: string[] = [];
    const res = await eeum.chat({
      prompt: "trigger-429",
      mode: "quality",
      onDelta: (c) => deltas.push(c),
    });
    expect(eeumCalls).toBe(2);
    expect(res.conversationId).toBe(asProviderConvId("eeum-thread-1"));
    expect(res.text).toBe("이음답변");
    expect(deltas).toEqual(["이음", "답변"]);
    expect(res.sources).toEqual([{ title: "다음", url: "https://daum.example.com" }]);

    const quotaErr = await catchAsyncError(() =>
      eeum.chat({ prompt: "trigger-quota", mode: "auto" }),
    );
    expect(quotaErr).toBeInstanceOf(ModuProviderError);

    const mp3 = await synthesizeEeumSpeech({
      provider: eeum,
      text: "가나다. ".repeat(300),
      voice: "mina",
    });
    expect(mp3.byteLength).toBeGreaterThan(3);
    expect(Array.from(mp3.slice(0, 3))).toEqual([0x49, 0x44, 0x33]);

    const trends = await fetchDaumTrends(eeum);
    expect(trends.keywords).toEqual([{ rank: 1, keyword: "모두의 AI", status: "UP" }]);
  });

  it("refreshes Kakao Toktok token on 401 and falls back to thread messages when SSE has no chunks", async () => {
    const toktok = new ToktokProvider({
      aoaUrl: `${baseUrl}/aoa`,
      chatkitUrl: `${baseUrl}/chatkit`,
      configDir: tempDir,
    });

    const unauthErr = await catchAsyncError(() => toktok.getAccessToken());
    expect(unauthErr).toBeInstanceOf(ModuAuthError);

    toktok.setCookieHeader("_kawlt=valid");
    const refreshed = await toktok.chat({ prompt: "refresh-once", mode: "auto" });
    expect(refreshed.text).toBe("톡톡 응답");
    expect(refreshed.sources).toEqual([{ title: "카카오", url: "https://kakao.example.com" }]);

    const fallback = await toktok.chat({
      prompt: "fallback-messages",
      conversationId: refreshed.conversationId,
      mode: "auto",
    });
    expect(fallback.text).toBe("메시지 폴백 응답");
  });
});
