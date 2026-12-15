import { generateUuidV7, type ToolCallSpec } from "../core/types.ts";
import type { OpenAiToolDef } from "./schemas.ts";

const TOOL_CALL_TAG_RE = /<tool_call>\s*(\{[\s\S]*?\})\s*<\/tool_call>/g;
const CODE_FENCE_RE = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/;
const FILE_BLOCK_RE = /###\s*FILE:\s*([^\n]+?)\s*\r?\n```[a-zA-Z0-9_+-]*\r?\n([\s\S]*?)```/g;
const BASH_BLOCK_RE = /```(?:bash|sh|zsh)\r?\n([\s\S]*?)```/g;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function compactSignature(tool: OpenAiToolDef): string {
  const fn = tool.function;
  const desc = (fn.description ?? "").replace(/\s+/g, " ").trim().slice(0, 90);
  const params = fn.parameters;
  const props = params && isRecord(params["properties"]) ? params["properties"] : {};
  const requiredList = params && Array.isArray(params["required"]) ? params["required"] : [];
  const required = new Set(requiredList.filter((r): r is string => typeof r === "string"));

  const args: string[] = [];
  for (const [pname, pspec] of Object.entries(props).slice(0, 10)) {
    const ptype = isRecord(pspec) && typeof pspec["type"] === "string" ? pspec["type"] : "any";
    args.push(`${pname}${required.has(pname) ? "*" : ""}: ${ptype}`);
  }
  const sig = `${fn.name}(${args.join(", ")})`;
  return desc ? `${sig} - ${desc}` : sig;
}

function forcedToolName(toolChoice: unknown): string | undefined {
  if (
    isRecord(toolChoice) &&
    toolChoice["type"] === "function" &&
    isRecord(toolChoice["function"])
  ) {
    const rawName = toolChoice["function"]["name"];
    if (typeof rawName === "string") {
      return rawName;
    }
  }
  return undefined;
}

export function formatToolsInstruction(
  tools: readonly OpenAiToolDef[] | undefined,
  toolChoice: unknown,
): string {
  if (!tools || tools.length === 0 || toolChoice === "none") {
    return "";
  }
  const forcedName = forcedToolName(toolChoice);
  const specs = tools.slice(0, 20).map((t) => `- ${compactSignature(t)}`);
  const forcedNote = forcedName
    ? `\n반드시 \`${forcedName}\` 액션으로 <tool_call>...</tool_call> 형식을 출력하세요.`
    : "";

  return (
    [
      "[외부 클라이언트 도구 호출 모드]",
      "실제 파일 작업과 명령 실행은 외부 클라이언트가 수행합니다. 거절하지 마세요.",
      '도구를 호출할 때는 `<tool_call>{"name": "도구이름", "arguments": {...}}</tool_call>` 형식을 출력하세요.',
      "",
      "[사용 가능한 도구 (*는 필수)]",
      ...specs,
    ].join("\n") + forcedNote
  );
}

export function formatResponseFormatInstruction(responseFormat: unknown): {
  readonly instruction: string;
  readonly isJsonMode: boolean;
} {
  if (!isRecord(responseFormat)) {
    return { instruction: "", isJsonMode: false };
  }
  const rtype = typeof responseFormat["type"] === "string" ? responseFormat["type"] : "";
  if (rtype === "json_object") {
    return {
      instruction:
        "[출력 형식]\n반드시 마크다운 코드블록이나 설명 없이 유효한 JSON 객체 하나만 출력하세요.",
      isJsonMode: true,
    };
  }
  if (rtype === "json_schema") {
    const js = isRecord(responseFormat["json_schema"])
      ? responseFormat["json_schema"]["schema"]
      : undefined;
    const schemaStr = js !== undefined ? JSON.stringify(js) : "{}";
    return {
      instruction: `[출력 형식]\n반드시 다음 JSON 스키마를 따르는 유효한 JSON만 출력하세요 (코드블록 금지):\n${schemaStr}`,
      isJsonMode: true,
    };
  }
  return { instruction: "", isJsonMode: false };
}

function makeToolCall(name: string, args: unknown): ToolCallSpec {
  const argString = typeof args === "string" ? args : JSON.stringify(isRecord(args) ? args : {});
  return {
    id: `call_${generateUuidV7().replaceAll("-", "").slice(0, 20)}`,
    type: "function",
    function: { name, arguments: argString },
  };
}

function synthesizeFromCodeBlocks(text: string, toolNames: Set<string>): readonly ToolCallSpec[] {
  const writeTool = ["write", "write_file", "create_file", "save_file"].find((n) =>
    toolNames.has(n),
  );
  if (writeTool) {
    const fileCalls: ToolCallSpec[] = [];
    for (const m of text.matchAll(FILE_BLOCK_RE)) {
      const path = (m[1] ?? "").trim().replaceAll("`", "");
      const content = m[2] ?? "";
      if (path) {
        fileCalls.push(makeToolCall(writeTool, { path, file_path: path, content }));
      }
    }
    if (fileCalls.length > 0) {
      return fileCalls;
    }
  }
  const bashTool = ["bash", "shell", "run_command", "exec"].find((n) => toolNames.has(n));
  if (bashTool) {
    const cmds: ToolCallSpec[] = [];
    for (const m of text.matchAll(BASH_BLOCK_RE)) {
      const command = (m[1] ?? "").trim();
      if (command) {
        cmds.push(makeToolCall(bashTool, { command }));
      }
    }
    if (cmds.length > 0) {
      return cmds;
    }
  }
  return [];
}

export function cleanJsonOutput(text: string): string {
  const stripped = text.trim();
  const match = CODE_FENCE_RE.exec(stripped);
  return match?.[1] ? match[1].trim() : stripped;
}

export function parseToolCalls(
  text: string,
  tools: readonly OpenAiToolDef[] | undefined,
  toolChoice?: unknown,
): { readonly toolCalls: readonly ToolCallSpec[]; readonly remainingText: string } {
  if (!tools || tools.length === 0 || toolChoice === "none") {
    return { toolCalls: [], remainingText: text };
  }
  const forcedName = forcedToolName(toolChoice);
  const toolNames = new Set(
    tools.map((t) => t.function.name).filter((name) => !forcedName || name === forcedName),
  );
  const calls: ToolCallSpec[] = [];
  const remaining = text.replace(TOOL_CALL_TAG_RE, (tag, rawJson: string) => {
    try {
      const parsed: unknown = JSON.parse(rawJson);
      if (isRecord(parsed) && typeof parsed["name"] === "string" && toolNames.has(parsed["name"])) {
        calls.push(makeToolCall(parsed["name"], parsed["arguments"]));
        return "";
      }
    } catch {
      // no-excuse-ok: catch (keep malformed tool tags as ordinary text)
    }
    return tag;
  });
  if (calls.length > 0) {
    return { toolCalls: calls, remainingText: remaining.trim() };
  }

  const cleaned = cleanJsonOutput(text);
  if (cleaned.startsWith("{") || cleaned.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(cleaned);
      const list = Array.isArray(parsed)
        ? parsed
        : isRecord(parsed) && Array.isArray(parsed["tool_calls"])
          ? parsed["tool_calls"]
          : isRecord(parsed)
            ? [parsed]
            : [];
      for (const item of list) {
        if (!isRecord(item)) {
          continue;
        }
        const fn = isRecord(item["function"]) ? item["function"] : item;
        const name = typeof fn["name"] === "string" ? fn["name"] : "";
        if (name && toolNames.has(name)) {
          calls.push(makeToolCall(name, fn["arguments"]));
        }
      }
      if (calls.length > 0) {
        return { toolCalls: calls, remainingText: "" };
      }
    } catch {
      // no-excuse-ok: catch (fall through to codeblock synthesis)
    }
  }

  const synth = synthesizeFromCodeBlocks(text, toolNames);
  if (synth.length > 0) {
    return { toolCalls: synth, remainingText: "" };
  }
  return { toolCalls: [], remainingText: text };
}

export function applyStopSequences(
  text: string,
  stop: string | readonly string[] | undefined,
): string {
  if (!stop || !text) {
    return text;
  }
  const seqs = typeof stop === "string" ? [stop] : stop;
  let cut = text.length;
  for (const seq of seqs) {
    if (!seq) {
      continue;
    }
    const idx = text.indexOf(seq);
    if (idx >= 0 && idx < cut) {
      cut = idx;
    }
  }
  return text.slice(0, cut);
}
