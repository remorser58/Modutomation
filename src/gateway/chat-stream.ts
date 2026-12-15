import type { Context } from "hono";
import { streamSSE } from "hono/streaming";
import type { ChatMessage, ProviderId, ResearchMode } from "../core/types.ts";
import type { ModuRuntime } from "../runtime.ts";

export function streamChatCompletion(options: {
  readonly context: Context;
  readonly runtime: ModuRuntime;
  readonly cmplId: string;
  readonly created: number;
  readonly reqModel: string;
  readonly messages: readonly ChatMessage[];
  readonly explicitSessionId?: string | undefined;
  readonly model?: string | undefined;
  readonly models?: readonly string[] | undefined;
  readonly fallbackOrder?: readonly ProviderId[] | undefined;
  readonly allowFallbacks?: boolean | undefined;
  readonly modeOverride?: ResearchMode | undefined;
  readonly instructionSuffix: string;
  readonly cwd?: string | undefined;
  readonly userKey?: string | undefined;
  readonly includeUsage: boolean;
}): Response {
  const { context: c, runtime, cmplId, created, reqModel } = options;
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
      messages: options.messages,
      explicitSessionId: options.explicitSessionId,
      model: options.model,
      models: options.models,
      fallbackOrder: options.fallbackOrder,
      allowFallbacks: options.allowFallbacks,
      modeOverride: options.modeOverride,
      instructionSuffix: options.instructionSuffix,
      cwd: options.cwd,
      userKey: options.userKey,
      signal: c.req.raw.signal,
      onDelta: (chunk) => {
        pendingWrites.push(sendChunk({ content: chunk }, null));
      },
    });
    await Promise.all(pendingWrites);
    await sendChunk({}, "stop");
    if (options.includeUsage) {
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
}
