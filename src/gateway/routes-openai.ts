import type { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { MODEL_CATALOG } from "../core/catalog.ts";
import { ModuValidationError } from "../core/errors.ts";
import { generateUuidV7, type ResearchMode } from "../core/types.ts";
import { fetchDaumTrends, synthesizeEeumSpeech } from "../providers/eeum-extras.ts";
import type { ModuRuntime } from "../runtime.ts";
import {
  AudioSpeechRequestSchema,
  ChatCompletionRequestSchema,
  CompareRequestSchema,
  toCoreMessages,
} from "./schemas.ts";
import {
  applyStopSequences,
  cleanJsonOutput,
  formatResponseFormatInstruction,
  formatToolsInstruction,
  parseToolCalls,
} from "./tool-bridge.ts";

const EFFORT_TO_MODE: Readonly<Record<string, ResearchMode>> = {
  minimal: "speed",
  low: "speed",
  medium: "balanced",
  high: "quality",
  xhigh: "quality",
};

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

  app.post("/v1/chat/completions", async (c) => {
    const body = ChatCompletionRequestSchema.parse(await c.req.json());
    const coreMessages = toCoreMessages(body.messages);
    if (coreMessages.length === 0) {
      throw new ModuValidationError("'messages' must contain at least one non-empty message.", {
        field: "messages",
      });
    }

    const fmt = formatResponseFormatInstruction(body.response_format);
    const toolInstr = formatToolsInstruction(body.tools, body.tool_choice);
    const instructionSuffix = [toolInstr, fmt.instruction].filter((s) => s.length > 0).join("\n\n");

    const modeOverride = body.reasoning_effort
      ? EFFORT_TO_MODE[body.reasoning_effort.toLowerCase()]
      : undefined;
    const explicitSessionId =
      body.session_id ??
      body.conversation_id ??
      c.req.header("x-modu-session-id") ??
      c.req.header("x-modu-conversation-id");
    const cwd = body.cwd ?? c.req.header("x-modu-cwd");
    const reqModel = body.model ?? runtime.config.defaultModel;
    const cmplId = `chatcmpl-${generateUuidV7().replaceAll("-", "").slice(0, 24)}`;
    const created = Math.floor(Date.now() / 1000);

    if (!body.stream) {
      const res = await runtime.manager.executeTurn({
        messages: coreMessages,
        explicitSessionId,
        model: body.model,
        models: body.models,
        fallbackOrder: body.provider?.order,
        allowFallbacks: body.provider?.allow_fallbacks,
        modeOverride,
        instructionSuffix,
        cwd,
        userKey: body.user,
        signal: c.req.raw.signal,
      });

      let content = applyStopSequences(res.assistantTurn.content, body.stop);
      if (fmt.isJsonMode) {
        content = cleanJsonOutput(content);
      }
      const { toolCalls, remainingText } = parseToolCalls(content, body.tools);
      if (toolCalls.length > 0) {
        runtime.manager.attachToolCalls(res.assistantTurn.id, toolCalls);
      }

      c.header("X-Modu-Session-Id", res.session.id);
      c.header("X-Modu-Provider", res.provider);
      c.header("X-Modu-Model", res.model);
      c.header("X-Modu-Context-Strategy", res.contextStrategy);
      c.header("X-Modu-Latency-Ms", String(res.latencyMs));
      c.header("X-Modu-Fallback-Used", String(res.fallbackUsed));
      c.header(
        "X-Modu-Harness-Synced",
        res.harnessResults
          .filter((h) => h.ok)
          .map((h) => h.target)
          .join(","),
      );

      return c.json({
        id: cmplId,
        object: "chat.completion",
        created,
        model: reqModel,
        provider: res.provider,
        session_id: res.session.id,
        choices: [
          {
            index: 0,
            message:
              toolCalls.length > 0
                ? { role: "assistant", content: remainingText || null, tool_calls: toolCalls }
                : { role: "assistant", content },
            finish_reason: toolCalls.length > 0 ? "tool_calls" : "stop",
          },
        ],
        usage: {
          prompt_tokens: res.usage.inputTokens,
          completion_tokens: res.usage.outputTokens,
          total_tokens: res.usage.totalTokens,
        },
      });
    }

    return streamSSE(c, async (stream) => {
      const sendChunk = async (
        delta: Record<string, unknown>,
        finishReason: string | null,
      ): Promise<void> => {
        await stream.writeSSE({
          data: JSON.stringify({
            id: cmplId,
            object: "chat.completion.chunk",
            created,
            model: reqModel,
            choices: [{ index: 0, delta, finish_reason: finishReason }],
          }),
        });
      };

      await sendChunk({ role: "assistant" }, null);
      const pendingWrites: Promise<void>[] = [];
      const res = await runtime.manager.executeTurn({
        messages: coreMessages,
        explicitSessionId,
        model: body.model,
        models: body.models,
        fallbackOrder: body.provider?.order,
        allowFallbacks: body.provider?.allow_fallbacks,
        modeOverride,
        instructionSuffix,
        cwd,
        userKey: body.user,
        signal: c.req.raw.signal,
        onDelta: (chunk) => {
          pendingWrites.push(sendChunk({ content: chunk }, null));
        },
      });
      await Promise.all(pendingWrites);
      await sendChunk({}, "stop");
      if (body.stream_options?.include_usage) {
        await stream.writeSSE({
          data: JSON.stringify({
            id: cmplId,
            object: "chat.completion.chunk",
            created,
            model: reqModel,
            choices: [],
            usage: {
              prompt_tokens: res.usage.inputTokens,
              completion_tokens: res.usage.outputTokens,
              total_tokens: res.usage.totalTokens,
            },
          }),
        });
      }
      await stream.writeSSE({ data: "[DONE]" });
    });
  });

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
