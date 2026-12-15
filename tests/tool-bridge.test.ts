import { describe, expect, it } from "bun:test";
import type { OpenAiToolDef } from "../src/gateway/schemas.ts";
import {
  applyStopSequences,
  cleanJsonOutput,
  formatResponseFormatInstruction,
  formatToolsInstruction,
  parseToolCalls,
} from "../src/gateway/tool-bridge.ts";

const SAMPLE_TOOLS: readonly OpenAiToolDef[] = [
  {
    type: "function",
    function: {
      name: "write_file",
      description: "Write file to workspace",
      parameters: {
        type: "object",
        properties: { path: { type: "string" }, content: { type: "string" } },
        required: ["path", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "bash",
      description: "Execute shell command",
      parameters: {
        type: "object",
        properties: { command: { type: "string" } },
        required: ["command"],
      },
    },
  },
];

describe("Gateway Tool Bridge", () => {
  it("formats compact tool schemas and JSON mode instructions", () => {
    const instr = formatToolsInstruction(SAMPLE_TOOLS, {
      type: "function",
      function: { name: "write_file" },
    });
    expect(instr).toContain("write_file(path*: string, content*: string)");
    expect(instr).toContain("`write_file`");

    const fmt = formatResponseFormatInstruction({ type: "json_object" });
    expect(fmt.isJsonMode).toBe(true);
    expect(fmt.instruction).toContain("JSON");
  });

  it("parses <tool_call> tags, raw JSON, and synthesized ### FILE / bash blocks", () => {
    const xml = parseToolCalls(
      '설명 텍스트 <tool_call>{"name":"bash","arguments":{"command":"ls -la"}}</tool_call>',
      SAMPLE_TOOLS,
    );
    expect(xml.toolCalls.length).toBe(1);
    expect(xml.toolCalls[0]?.function.name).toBe("bash");
    expect(xml.toolCalls[0]?.function.arguments).toBe('{"command":"ls -la"}');
    expect(xml.remainingText).toBe("설명 텍스트");

    const fenced = parseToolCalls(
      '```json\n{"name":"write_file","arguments":{"path":"a.ts","content":"export const x = 1;"}}\n```',
      SAMPLE_TOOLS,
    );
    expect(fenced.toolCalls.length).toBe(1);
    expect(fenced.toolCalls[0]?.function.name).toBe("write_file");

    const synthFile = parseToolCalls(
      '### FILE: src/hello.ts\n```ts\nconsole.log("hi");\n```',
      SAMPLE_TOOLS,
    );
    expect(synthFile.toolCalls.length).toBe(1);
    expect(synthFile.toolCalls[0]?.function.name).toBe("write_file");
    expect(JSON.parse(synthFile.toolCalls[0]?.function.arguments ?? "{}")).toMatchObject({
      path: "src/hello.ts",
    });

    const synthBash = parseToolCalls("```bash\nbun test\n```", SAMPLE_TOOLS);
    expect(synthBash.toolCalls.length).toBe(1);
    expect(synthBash.toolCalls[0]?.function.name).toBe("bash");
  });

  it("cleans markdown fences for JSON mode and trims stop sequences", () => {
    expect(cleanJsonOutput('```json\n{"ok":true}\n```')).toBe('{"ok":true}');
    expect(applyStopSequences("alpha STOP beta END", ["END", "STOP"])).toBe("alpha ");
  });
});
