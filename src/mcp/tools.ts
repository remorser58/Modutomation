import { version } from "../../package.json";
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { MODEL_CATALOG } from "../core/catalog.ts";
import { rejectWindowsLinks } from "../core/private-fs.ts";
import { maskSecretText } from "../core/secret-shield.ts";
import { HARNESS_TARGETS, PROVIDER_IDS, RESEARCH_MODES } from "../core/types.ts";
import { fetchAdotNotes } from "../providers/adot-extras.ts";
import { fetchDaumTrends, synthesizeEeumSpeech } from "../providers/eeum-extras.ts";
import type { ModuRuntime } from "../runtime.ts";
import { registerSessionMcpTools } from "./tools-session.ts";

function textResult(text: string, shield: boolean): { content: { type: "text"; text: string }[] } {
  return { content: [{ type: "text", text: maskSecretText(text, shield) }] };
}

export function createModuMcpServer(runtime: ModuRuntime): McpServer {
  const server = new McpServer({ name: "modutomation", version });
  const shield = runtime.config.enableSecretShield;

  server.registerTool(
    "modu_chat",
    {
      description:
        "Chat and search in Korean via Modutomation (SKT A.ll, Daum EumCube, Kakao TalkTalk) with durable context continuity and automatic harness session recording.",
      inputSchema: {
        prompt: z.string().min(1).describe("Question or prompt to send"),
        model: z
          .string()
          .optional()
          .describe(
            "Model ID such as modu/auto, modu/auto:deep, skt/adot-all, daum/eeumcube:quality, kakao/talktalk",
          ),
        session_id: z.string().optional().describe("Existing Modutomation session ID to continue"),
        mode: z.enum(RESEARCH_MODES).optional().describe("Optional research depth mode"),
        cwd: z.string().optional().describe("Working directory associated with this session"),
        harness_targets: z
          .array(z.enum(HARNESS_TARGETS))
          .optional()
          .describe("Optional harness targets to mirror this turn into"),
      },
    },
    async (args) => {
      const result = await runtime.manager.executeTurn({
        messages: [{ role: "user", content: args.prompt }],
        explicitSessionId: args.session_id,
        model: args.model,
        modeOverride: args.mode,
        cwd: args.cwd,
        harnessTargetsOverride: args.harness_targets,
      });
      const sourcesText =
        result.sources.length > 0
          ? `\n\n[출처]\n${result.sources.map((s) => `- ${s.title}: ${s.url}`).join("\n")}`
          : "";
      const metaLine = `\n\n[메타] session=${result.session.id} provider=${result.provider} strategy=${result.contextStrategy} latency=${result.latencyMs}ms`;
      return textResult(`${result.assistantTurn.content}${sourcesText}${metaLine}`, shield);
    },
  );

  server.registerTool(
    "modu_compare",
    {
      description:
        "Query multiple Korean 'All AI' providers in parallel and compare answers side by side.",
      inputSchema: {
        prompt: z.string().min(1),
        providers: z.array(z.enum(PROVIDER_IDS)).optional(),
        mode: z.enum(RESEARCH_MODES).default("auto"),
      },
    },
    async (args) => {
      const results = await runtime.router.compare({
        prompt: args.prompt,
        providers: args.providers,
        mode: args.mode,
      });
      return textResult(JSON.stringify({ results }, null, 2), shield);
    },
  );

  server.registerTool(
    "modu_models",
    {
      description:
        "List available Modutomation model routes and live provider health/cooldown stats.",
      inputSchema: {},
    },
    () => {
      const stats = runtime.router.getStats();
      return textResult(JSON.stringify({ models: MODEL_CATALOG, stats }, null, 2), shield);
    },
  );

  server.registerTool(
    "modu_trend",
    {
      description: "Fetch live Daum realtime trend keywords without login.",
      inputSchema: {},
    },
    async () => {
      const trends = await fetchDaumTrends(runtime.eeum);
      return textResult(JSON.stringify(trends, null, 2), shield);
    },
  );

  server.registerTool(
    "modu_tts",
    {
      description: "Synthesize free Korean MP3 audio using NC Varco TTS via Daum EumCube.",
      inputSchema: {
        text: z.string().min(1),
        voice: z.enum(["mina", "marceline", "leila", "lucas", "mathias"]).default("mina"),
        speed: z.number().min(0.5).max(2.0).default(1.0),
        output_path: z.string().optional().describe("Optional local path to save the MP3 file"),
      },
    },
    async (args) => {
      const bytes = await synthesizeEeumSpeech({
        provider: runtime.eeum,
        text: args.text,
        voice: args.voice,
        speed: args.speed,
      });
      if (args.output_path?.trim()) {
        const dest = resolve(args.output_path.trim());
        rejectWindowsLinks(dest);
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, bytes);
        return textResult(
          JSON.stringify({
            ok: true,
            voice: args.voice,
            bytes: bytes.byteLength,
            outputPath: dest,
          }),
          shield,
        );
      }
      const previewB64 = Buffer.from(bytes).toString("base64").slice(0, 120);
      return textResult(
        JSON.stringify({
          ok: true,
          voice: args.voice,
          bytes: bytes.byteLength,
          base64Prefix: previewB64,
        }),
        shield,
      );
    },
  );

  server.registerTool(
    "modu_adot_notes",
    {
      description:
        "Search or list SKT A.ll user notes (requires authenticated A.ll cookie session).",
      inputSchema: {
        query: z.string().optional(),
      },
    },
    async (args) => {
      const notes = await fetchAdotNotes(runtime.adot, args.query);
      return textResult(JSON.stringify(notes, null, 2), shield);
    },
  );

  registerSessionMcpTools(server, runtime);
  return server;
}
