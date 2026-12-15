import { z } from "zod";
import {
  HARNESS_TARGETS,
  MESSAGE_ROLES,
  PROVIDER_IDS,
  RESEARCH_MODES,
  type ChatMessage,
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

export const ChatCompletionRequestSchema = z.object({
  model: z.string().optional(),
  models: z.array(z.string().min(1)).optional(),
  messages: z.array(OpenAiMessageSchema).min(1),
  stream: z.boolean().optional(),
  stream_options: z.object({ include_usage: z.boolean().optional() }).optional(),
  reasoning_effort: z.string().optional(),
  provider: z
    .object({
      order: z.array(z.enum(PROVIDER_IDS)).optional(),
      allow_fallbacks: z.boolean().optional(),
    })
    .optional(),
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
  session_id: z.string().optional(),
  user: z.string().optional(),
  cwd: z.string().optional(),
});

export const ResponsesRequestSchema = z.object({
  model: z.string().optional(),
  models: z.array(z.string().min(1)).optional(),
  input: z.union([z.string(), z.array(z.union([z.string(), OpenAiMessageSchema]))]),
  instructions: z.string().optional(),
  previous_response_id: z.string().optional(),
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
