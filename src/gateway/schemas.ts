import type { Context } from "hono";
import { z } from "zod";
import { ModuValidationError } from "../core/errors.ts";
import {
  HARNESS_TARGETS,
  MESSAGE_ROLES,
  PROVIDER_IDS,
  RESEARCH_MODES,
  type ChatMessage,
  type ResearchMode,
} from "../core/types.ts";

export const OpenAiToolSchema = z.object({
  type: z.literal("function").default("function"),
  function: z.object({
    name: z.string().min(1),
    description: z.string().optional(),
    parameters: z.record(z.string(), z.unknown()).optional(),
  }),
});

export type OpenAiToolDef = z.infer<typeof OpenAiToolSchema>;

export const OpenAiMessageSchema = z.object({
  role: z.enum(MESSAGE_ROLES),
  content: z.unknown().optional(),
  tool_call_id: z.string().optional(),
  name: z.string().optional(),
  tool_calls: z
    .array(
      z.object({
        id: z.string(),
        type: z.literal("function").default("function"),
        function: z.object({ name: z.string(), arguments: z.string() }),
      }),
    )
    .optional(),
});

const TurnOptionsSchema = z.object({
  model: z.string().optional(),
  models: z.array(z.string().min(1)).optional(),
  stream: z.boolean().optional(),
  reasoning_effort: z.string().optional(),
  provider: z
    .object({
      order: z.array(z.enum(PROVIDER_IDS)).optional(),
      allow_fallbacks: z.boolean().optional(),
    })
    .optional(),
  session_id: z.string().optional(),
  user: z.string().optional(),
  cwd: z.string().optional(),
});

export const ChatCompletionRequestSchema = TurnOptionsSchema.extend({
  messages: z.array(OpenAiMessageSchema).min(1),
  stream_options: z.object({ include_usage: z.boolean().optional() }).optional(),
  response_format: z
    .object({
      type: z.string(),
      json_schema: z.object({ schema: z.unknown().optional() }).optional(),
    })
    .optional(),
  stop: z.union([z.string(), z.array(z.string())]).optional(),
  tools: z.array(OpenAiToolSchema).optional(),
  tool_choice: z.unknown().optional(),
  conversation_id: z.string().optional(),
});

export const ResponsesRequestSchema = TurnOptionsSchema.extend({
  input: z.union([z.string(), z.array(z.union([z.string(), OpenAiMessageSchema]))]),
  instructions: z.string().optional(),
  previous_response_id: z.string().optional(),
});

const EFFORT_TO_MODE: Readonly<Record<string, ResearchMode>> = {
  minimal: "speed",
  low: "speed",
  medium: "balanced",
  high: "quality",
  xhigh: "quality",
};

export function resolveTurnOptions(
  c: Context,
  body: z.infer<typeof ChatCompletionRequestSchema> | z.infer<typeof ResponsesRequestSchema>,
  defaultModel: string,
) {
  const idemKey = c.req.header("idempotency-key")?.trim();
  if (idemKey !== undefined && (!idemKey || body.stream || "input" in body)) {
    throw new ModuValidationError(
      "Use a non-empty Idempotency-Key only with non-streaming /v1/chat/completions.",
      { field: "Idempotency-Key" },
    );
  }
  const account = c.req.header("x-modutomation-account")?.trim().toLowerCase();
  const pinnedAccount = PROVIDER_IDS.find((id) => id === account);
  if (account !== undefined && !pinnedAccount) {
    throw new ModuValidationError(`Invalid X-Modutomation-Account: ${account}`, {
      field: "X-Modutomation-Account",
    });
  }
  const noFallback = c.req.header("x-modutomation-no-fallback")?.trim().toLowerCase();
  if (noFallback !== undefined && !["0", "1", "false", "true"].includes(noFallback)) {
    throw new ModuValidationError("Invalid X-Modutomation-No-Fallback.", {
      field: "X-Modutomation-No-Fallback",
    });
  }
  const strict = noFallback === "1" || noFallback === "true";
  return {
    idemKey,
    pinnedAccount,
    turn: {
      model: pinnedAccount ? `modu/${pinnedAccount}` : (body.model ?? defaultModel),
      models: pinnedAccount ? undefined : body.models,
      fallbackOrder: pinnedAccount ? undefined : body.provider?.order,
      allowFallbacks: pinnedAccount || strict ? false : body.provider?.allow_fallbacks,
      modeOverride: body.reasoning_effort
        ? EFFORT_TO_MODE[body.reasoning_effort.toLowerCase()]
        : undefined,
      explicitSessionId:
        body.session_id ??
        ("conversation_id" in body ? body.conversation_id : undefined) ??
        c.req.header("x-modu-session-id") ??
        c.req.header("x-modu-conversation-id"),
      cwd: body.cwd ?? c.req.header("x-modu-cwd"),
      userKey: body.user,
    },
  };
}

export const AudioSpeechRequestSchema = z.object({
  input: z.string().min(1),
  model: z.string().optional(),
  voice: z.string().optional(),
  speed: z.number().min(0.25).max(4.0).optional(),
});

export const CompareRequestSchema = z.object({
  prompt: z.string().optional(),
  messages: z.array(OpenAiMessageSchema).optional(),
  providers: z.array(z.enum(PROVIDER_IDS)).optional(),
  mode: z.enum(RESEARCH_MODES).default("auto"),
});

export const AuthImportRequestSchema = z.object({
  provider: z.enum(PROVIDER_IDS),
  raw: z.string().min(1),
});

export const SessionBranchRequestSchema = z.object({
  from_seq: z.number().int().min(0).optional(),
  title: z.string().optional(),
});

export const SessionImportRequestSchema = z.object({
  platform: z.enum(HARNESS_TARGETS),
  file_path: z.string().min(1),
});

export function extractMessageText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item === "object" && item !== null && !Array.isArray(item)) {
        const rec = Object.fromEntries(Object.entries(item));
        const txt = rec["text"] ?? rec["input_text"];
        if (typeof txt === "string" && txt) {
          parts.push(txt);
        }
      } else if (typeof item === "string" && item) {
        parts.push(item);
      }
    }
    return parts.join("\n");
  }
  return "";
}

export function toCoreMessages(
  raw: readonly z.infer<typeof OpenAiMessageSchema>[],
): readonly ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const m of raw) {
    const text = extractMessageText(m.content);
    if (!text.trim() && !(m.tool_calls && m.tool_calls.length > 0)) {
      continue;
    }
    out.push({
      role: m.role,
      content: text,
      toolCallId: m.tool_call_id,
      toolName: m.name,
      toolCalls: m.tool_calls,
    });
  }
  return out;
}
