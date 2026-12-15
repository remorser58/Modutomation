import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { maskSecretText } from "../core/secret-shield.ts";
import { HARNESS_TARGETS } from "../core/types.ts";
import { importHarnessIntoStore, parseHarnessSessionFile } from "../harness/importer.ts";
import type { ModuRuntime } from "../runtime.ts";

function textResult(text: string, shield: boolean): { content: { type: "text"; text: string }[] } {
  return { content: [{ type: "text", text: maskSecretText(text, shield) }] };
}

export function registerSessionMcpTools(server: McpServer, runtime: ModuRuntime): void {
  const shield = runtime.config.enableSecretShield;

  server.registerTool(
    "modu_session_list",
    {
      description:
        "List durable Modutomation sessions or search conversation turns with SQLite FTS5.",
      inputSchema: {
        query: z.string().optional().describe("Optional search keywords across stored turns"),
        limit: z.number().int().min(1).max(100).default(20),
      },
    },
    (args) => {
      if (args.query?.trim()) {
        const hits = runtime.store.searchTurns(args.query.trim(), args.limit);
        return textResult(JSON.stringify({ query: args.query.trim(), hits }, null, 2), shield);
      }
      const sessions = runtime.store.listSessions(args.limit);
      return textResult(JSON.stringify({ sessions }, null, 2), shield);
    },
  );

  server.registerTool(
    "modu_session_read",
    {
      description:
        "Read a durable Modutomation session, its turns, working summary, and synced harness files.",
      inputSchema: {
        session_id: z.string().min(1),
        limit: z.number().int().min(1).max(200).default(40),
      },
    },
    (args) => {
      const { session, turns } = runtime.manager.getSessionOrThrow(args.session_id);
      const summary = runtime.store.links.getSummary(session.id);
      const harnessLinks = runtime.store.links.listHarnessLinks(session.id);
      const sliced = turns.slice(-args.limit);
      return textResult(
        JSON.stringify({ session, summary, harnessLinks, turns: sliced }, null, 2),
        shield,
      );
    },
  );

  server.registerTool(
    "modu_session_branch",
    {
      description:
        "Create a new branched child session from an existing session at an optional turn sequence.",
      inputSchema: {
        session_id: z.string().min(1),
        from_seq: z.number().int().min(0).optional(),
        title: z.string().optional(),
      },
    },
    (args) => {
      const branch = runtime.manager.branchSession(args.session_id, {
        fromSeq: args.from_seq,
        title: args.title,
      });
      return textResult(JSON.stringify({ branch }, null, 2), shield);
    },
  );

  server.registerTool(
    "modu_session_compact",
    {
      description:
        "Compact older turns of a session into structured working memory for token-efficient continuity.",
      inputSchema: {
        session_id: z.string().min(1),
      },
    },
    (args) => {
      const compacted = runtime.manager.compactSession(args.session_id);
      return textResult(JSON.stringify(compacted, null, 2), shield);
    },
  );

  server.registerTool(
    "modu_session_import",
    {
      description:
        "Import a read-only OMP, Senpi, Pi, Codex CLI, Claude Code, or Modu JSONL session into Modutomation.",
      inputSchema: {
        platform: z.enum(HARNESS_TARGETS),
        file_path: z.string().min(1),
      },
    },
    (args) => {
      const parsed = parseHarnessSessionFile(args.platform, args.file_path);
      const session = importHarnessIntoStore({
        store: runtime.store,
        parsed,
        compactAfterTurns: runtime.config.compactAfterTurns,
        keepRecentTurns: runtime.config.keepRecentTurns,
      });
      return textResult(
        JSON.stringify({ session, importedTurns: parsed.turns.length }, null, 2),
        shield,
      );
    },
  );

  server.registerTool(
    "modu_harness_status",
    {
      description:
        "Inspect detected user harnesses (OMP, Codex, Claude, Senpi, Pi) and recent mirrored session files.",
      inputSchema: {},
    },
    () => {
      const status = runtime.harnessMirror.getDetectedStatus();
      const recentLinks = runtime.store.links.listHarnessLinks().slice(0, 20);
      return textResult(JSON.stringify({ ...status, recentLinks }, null, 2), shield);
    },
  );
}
