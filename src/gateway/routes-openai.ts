import type { Hono } from "hono";
import { MODEL_CATALOG } from "../core/catalog.ts";
import { ModuValidationError } from "../core/errors.ts";
import { fetchDaumTrends, synthesizeEeumSpeech } from "../providers/eeum-extras.ts";
import type { ModuRuntime } from "../runtime.ts";
import { handleChatCompletions } from "./chat-handler.ts";
import { AudioSpeechRequestSchema, CompareRequestSchema, toCoreMessages } from "./schemas.ts";

export function parseJsonBody<T>(raw: unknown, schema: { parse: (v: unknown) => T }): T {
  return schema.parse(raw);
}

export function registerOpenAiRoutes(app: Hono, runtime: ModuRuntime): void {
  const buildModelList = (): readonly Record<string, unknown>[] => {
    const now = Math.floor(Date.now() / 1000);
    const stats = runtime.router.getStats();
    return MODEL_CATALOG.map((entry) => {
      const st =
        entry.provider === "auto" || entry.provider === "race" ? undefined : stats[entry.provider];
      const status =
        entry.provider === "talktalk" && !runtime.talktalk.hasAuth()
          ? "auth_required"
          : st && st.cooldownRemainingSec > 0
            ? "cooldown"
            : "ready";
      return {
        id: entry.id,
        object: "model",
        created: now,
        owned_by: entry.ownedBy,
        name: entry.name,
        description: entry.description,
        context_length: entry.contextLength,
        capabilities: entry.capabilities,
        aliases: entry.aliases,
        pricing: { prompt: "0", completion: "0" },
        status,
      };
    });
  };

  app.get("/v1/models", (c) => c.json({ object: "list", data: buildModelList() }));

  app.get("/v1/models/:id{.+}", (c) => {
    const rawId = decodeURIComponent(c.req.param("id")).trim().toLowerCase();
    const match = buildModelList().find((m) => {
      const id = typeof m["id"] === "string" ? m["id"].toLowerCase() : "";
      const aliases = Array.isArray(m["aliases"])
        ? m["aliases"].map((a) => String(a).toLowerCase())
        : [];
      return id === rawId || aliases.includes(rawId);
    });
    if (!match) {
      return c.json(
        { error: { message: `Model not found: ${rawId}`, type: "invalid_request_error" } },
        404,
      );
    }
    return c.json(match);
  });

  app.post("/v1/chat/completions", (c) => handleChatCompletions(c, runtime));

  app.post("/v1/audio/speech", async (c) => {
    const body = AudioSpeechRequestSchema.parse(await c.req.json());
    const mp3 = await synthesizeEeumSpeech({
      provider: runtime.eeum,
      text: body.input,
      voice: body.voice ?? runtime.config.defaultVoice,
      speed: body.speed ?? 1.0,
    });
    return new Response(Buffer.from(mp3), {
      status: 200,
      headers: { "Content-Type": "audio/mpeg", "Content-Length": String(mp3.byteLength) },
    });
  });

  app.post("/v1/compare", async (c) => {
    const body = CompareRequestSchema.parse(await c.req.json());
    const promptFromMsgs = body.messages
      ? toCoreMessages(body.messages)
          .map((m) => m.content)
          .join("\n")
      : "";
    const prompt = (body.prompt ?? promptFromMsgs).trim();
    if (!prompt) {
      throw new ModuValidationError("'prompt' or 'messages' is required.", { field: "prompt" });
    }
    const results = await runtime.router.compare({
      prompt,
      providers: body.providers,
      mode: body.mode,
      signal: c.req.raw.signal,
    });
    return c.json({ object: "modu.compare", created: Math.floor(Date.now() / 1000), results });
  });

  app.get("/v1/trends", async (c) => {
    const trends = await fetchDaumTrends(runtime.eeum);
    return c.json(trends);
  });
}
