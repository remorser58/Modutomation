import type { Context } from "hono";
import { ModuValidationError } from "../core/errors.ts";
import { generateUuidV7 } from "../core/types.ts";
import type { ModuRuntime } from "../runtime.ts";
import { SessionBusyError } from "../session/manager.ts";
import { recordIdempotentErrorResponse, tryBeginChatIdempotency } from "./chat-idem.ts";
import { streamChatCompletion } from "./chat-stream.ts";
import { ChatCompletionRequestSchema, resolveTurnOptions, toCoreMessages } from "./schemas.ts";
import {
  applyStopSequences,
  cleanJsonOutput,
  formatResponseFormatInstruction,
  formatToolsInstruction,
  parseToolCalls,
} from "./tool-bridge.ts";

export async function handleChatCompletions(c: Context, runtime: ModuRuntime): Promise<Response> {
  const body = ChatCompletionRequestSchema.parse(await c.req.json());
  const { turn, pinnedAccount, idemKey } = resolveTurnOptions(c, body, runtime.config.defaultModel);
  const coreMessages = toCoreMessages(body.messages);
  if (coreMessages.length === 0) {
    throw new ModuValidationError("'messages' must contain at least one non-empty message.", {
      field: "messages",
    });
  }

  const fmt = formatResponseFormatInstruction(body.response_format);
  const toolInstr = formatToolsInstruction(body.tools, body.tool_choice);
  const instructionSuffix = [toolInstr, fmt.instruction].filter((s) => s.length > 0).join("\n\n");
  const cmplId = `chatcmpl-${generateUuidV7().replaceAll("-", "").slice(0, 24)}`;
  const created = Math.floor(Date.now() / 1000);

  if (body.stream) {
    if (pinnedAccount) {
      c.header("X-Modutomation-Account", pinnedAccount);
    }
    return streamChatCompletion({
      ...turn,
      context: c,
      runtime,
      cmplId,
      created,
      reqModel: turn.model,
      messages: coreMessages,
      instructionSuffix,
      includeUsage: body.stream_options?.include_usage === true,
    });
  }

  if (idemKey) {
    const early = tryBeginChatIdempotency({
      c,
      runtime,
      idemKey,
      request: {
        ...turn,
        account: pinnedAccount,
        noFallback: turn.allowFallbacks === false,
        messages: coreMessages,
        stop: body.stop,
        tools: body.tools,
        toolChoice: body.tool_choice,
        responseFormat: body.response_format,
      },
    });
    if (early) {
      return early;
    }
  }

  try {
    const res = await runtime.manager.executeTurn({
      ...turn,
      messages: coreMessages,
      stopOnUnknownDelivery: idemKey !== undefined,
      instructionSuffix,
      requestKey: idemKey,
      signal: c.req.raw.signal,
    });

    let content = applyStopSequences(res.assistantTurn.content, body.stop);
    if (fmt.isJsonMode) {
      content = cleanJsonOutput(content);
    }
    const { toolCalls, remainingText } = parseToolCalls(content, body.tools, body.tool_choice);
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
      model: turn.model,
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
    if (err instanceof SessionBusyError) {
      if (idemKey) runtime.idempotency.releaseUnsent(idemKey);
      throw err;
    }
    if (err instanceof ModuValidationError) {
      throw err;
    }
    if (idemKey) {
      return recordIdempotentErrorResponse({ c, runtime, idemKey, err });
    }
    throw err;
  }
}
