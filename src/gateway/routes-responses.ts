import type { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { ModuValidationError } from "../core/errors.ts";
import { generateUuidV7, type ChatMessage, type ResearchMode } from "../core/types.ts";
import type { ModuRuntime } from "../runtime.ts";
import { extractMessageText, ResponsesRequestSchema, toCoreMessages } from "./schemas.ts";

const EFFORT_TO_MODE: Readonly<Record<string, ResearchMode>> = {
  minimal: "speed",
  low: "speed",
  medium: "balanced",
  high: "quality",
  xhigh: "quality",
};

function normalizeResponsesInput(
  rawInput:
    | string
    | readonly (string | { readonly role: ChatMessage["role"]; readonly content?: unknown })[],
  instructions?: string,
): readonly ChatMessage[] {
  const messages: ChatMessage[] = [];
  if (instructions?.trim()) {
    messages.push({ role: "system", content: instructions.trim() });
  }
  if (typeof rawInput === "string") {
    if (rawInput.trim()) {
      messages.push({ role: "user", content: rawInput.trim() });
    }
    return messages;
  }
  for (const item of rawInput) {
    if (typeof item === "string") {
      if (item.trim()) {
        messages.push({ role: "user", content: item.trim() });
      }
      continue;
    }
    const parsed = toCoreMessages([{ role: item.role, content: extractMessageText(item.content) }]);
    messages.push(...parsed);
  }
  return messages;
}

export function registerResponsesRoute(app: Hono, runtime: ModuRuntime): void {
  app.post("/v1/responses", async (c) => {
    const body = ResponsesRequestSchema.parse(await c.req.json());
    const messages = normalizeResponsesInput(body.input, body.instructions);
    if (messages.length === 0) {
      throw new ModuValidationError("'input' must not be empty.", { field: "input" });
    }

    const modeOverride = body.reasoning_effort
      ? EFFORT_TO_MODE[body.reasoning_effort.toLowerCase()]
      : undefined;
    const reqModel = body.model ?? runtime.config.defaultModel;
    const msgId = `msg_${generateUuidV7().replaceAll("-", "").slice(0, 24)}`;
    const createdAt = Math.floor(Date.now() / 1000);

    if (!body.stream) {
      const res = await runtime.manager.executeTurn({
        messages,
        explicitSessionId: body.session_id ?? c.req.header("x-modu-session-id"),
        previousResponseId: body.previous_response_id,
        model: body.model,
        models: body.models,
        fallbackOrder: body.provider?.order,
        allowFallbacks: body.provider?.allow_fallbacks,
        modeOverride,
        cwd: body.cwd ?? c.req.header("x-modu-cwd"),
        userKey: body.user,
        signal: c.req.raw.signal,
      });

      c.header("X-Modu-Session-Id", res.session.id);
      c.header("X-Modu-Provider", res.provider);
      c.header("X-Modu-Context-Strategy", res.contextStrategy);

      return c.json({
        id: res.responseId,
        object: "response",
        created_at: createdAt,
        status: "completed",
        model: reqModel,
        session_id: res.session.id,
        output_text: res.assistantTurn.content,
        output: [
          {
            id: msgId,
            type: "message",
            status: "completed",
            role: "assistant",
            content: [{ type: "output_text", text: res.assistantTurn.content, annotations: [] }],
          },
        ],
        usage: {
          input_tokens: res.usage.inputTokens,
          output_tokens: res.usage.outputTokens,
          total_tokens: res.usage.totalTokens,
        },
      });
    }

    return streamSSE(c, async (stream) => {
      const pending: Promise<void>[] = [];
      const res = await runtime.manager.executeTurn({
        messages,
        explicitSessionId: body.session_id ?? c.req.header("x-modu-session-id"),
        previousResponseId: body.previous_response_id,
        model: body.model,
        models: body.models,
        fallbackOrder: body.provider?.order,
        allowFallbacks: body.provider?.allow_fallbacks,
        modeOverride,
        cwd: body.cwd ?? c.req.header("x-modu-cwd"),
        userKey: body.user,
        signal: c.req.raw.signal,
        onDelta: (chunk) => {
          pending.push(
            stream.writeSSE({
              event: "response.output_text.delta",
              data: JSON.stringify({ type: "response.output_text.delta", delta: chunk }),
            }),
          );
        },
      });
      await Promise.all(pending);
      await stream.writeSSE({
        event: "response.completed",
        data: JSON.stringify({
          type: "response.completed",
          response: {
            id: res.responseId,
            object: "response",
            created_at: createdAt,
            status: "completed",
            model: reqModel,
            session_id: res.session.id,
            output_text: res.assistantTurn.content,
            output: [
              {
                id: msgId,
                type: "message",
                status: "completed",
                role: "assistant",
                content: [
                  { type: "output_text", text: res.assistantTurn.content, annotations: [] },
                ],
              },
            ],
          },
        }),
      });
    });
  });
}
