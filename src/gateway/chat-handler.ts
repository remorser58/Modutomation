import type { Context } from "hono";
import { ModuValidationError } from "../core/errors.ts";
import {
  generateUuidV7,
  PROVIDER_IDS,
  type ChatMessage,
  type ResearchMode,
} from "../core/types.ts";
import type { ModuRuntime } from "../runtime.ts";
import { recordIdempotentErrorResponse, tryBeginChatIdempotency } from "./chat-idem.ts";
import { streamChatCompletion } from "./chat-stream.ts";
import { ChatCompletionRequestSchema, toCoreMessages } from "./schemas.ts";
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

function parsePinnedAccount(rawHeader: string | undefined): string | undefined {
  const val = rawHeader?.trim().toLowerCase();
  if (!val) {
    return undefined;
  }
  const matched = PROVIDER_IDS.find((id) => id === val);
  if (!matched) {
    throw new ModuValidationError(`Invalid X-Modutomation-Account: ${val}`, {
      field: "X-Modutomation-Account",
    });
  }
  return matched;
}

export async function handleChatCompletions(c: Context, runtime: ModuRuntime): Promise<Response> {
  const body = ChatCompletionRequestSchema.parse(await c.req.json());
  const coreMessages: readonly ChatMessage[] = toCoreMessages(body.messages);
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

  const pinnedAccount = parsePinnedAccount(c.req.header("x-modutomation-account"));
  const noFallbackRaw = c.req.header("x-modutomation-no-fallback")?.trim().toLowerCase();
  const strictNoFallback = noFallbackRaw === "1" || noFallbackRaw === "true";
  const effectiveModel = pinnedAccount ? `modu/${pinnedAccount}` : body.model;
  const reqModel = effectiveModel ?? runtime.config.defaultModel;
  const allowFallbacks = pinnedAccount || strictNoFallback ? false : body.provider?.allow_fallbacks;
  const cmplId = `chatcmpl-${generateUuidV7().replaceAll("-", "").slice(0, 24)}`;
  const created = Math.floor(Date.now() / 1000);

  if (body.stream) {
    return streamChatCompletion({
      context: c,
      runtime,
      cmplId,
      created,
      reqModel,
      messages: coreMessages,
      explicitSessionId,
      model: effectiveModel,
      models: pinnedAccount ? undefined : body.models,
      fallbackOrder: body.provider?.order,
      allowFallbacks,
      modeOverride,
      instructionSuffix,
      cwd,
      userKey: body.user,
      includeUsage: body.stream_options?.include_usage === true,
    });
  }

  const idemKey = c.req.header("idempotency-key")?.trim();
  if (idemKey) {
    const early = tryBeginChatIdempotency({
      c,
      runtime,
      idemKey,
      reqModel,
      pinnedAccount,
      allowFallbacks,
      coreMessages,
      userKey: body.user,
    });
    if (early) {
      return early;
    }
  }

  try {
    const res = await runtime.manager.executeTurn({
      messages: coreMessages,
      explicitSessionId,
      model: effectiveModel,
      models: pinnedAccount ? undefined : body.models,
      fallbackOrder: body.provider?.order,
      allowFallbacks,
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

    const metaHeaders: Record<string, string> = {
      "Content-Type": "application/json; charset=utf-8",
      "X-Modu-Session-Id": res.session.id,
      "X-Modu-Provider": res.provider,
      "X-Modu-Model": res.model,
      "X-Modu-Context-Strategy": res.contextStrategy,
      "X-Modu-Latency-Ms": String(res.latencyMs),
      "X-Modu-Fallback-Used": String(res.fallbackUsed),
      "X-Modu-Harness-Synced": res.harnessResults
        .filter((h) => h.ok)
        .map((h) => h.target)
        .join(","),
    };
    if (pinnedAccount) {
      metaHeaders["X-Modutomation-Account"] = pinnedAccount;
    }

    const serialized = JSON.stringify({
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
    if (idemKey) {
      runtime.idempotency.complete({
        idemKey,
        statusCode: 200,
        responseJson: serialized,
        headers: metaHeaders,
        provider: res.provider,
      });
      metaHeaders["X-Modutomation-Idempotency"] = "recorded";
    }
    return c.body(serialized, 200, metaHeaders);
  } catch (err) {
    if (err instanceof ModuValidationError) {
      throw err;
    }
    if (idemKey) {
      return recordIdempotentErrorResponse({ c, runtime, idemKey, err });
    }
    throw err;
  }
}
