import { parseArgs } from "node:util";
import {
  HARNESS_TARGETS,
  RESEARCH_MODES,
  type HarnessTarget,
  type ResearchMode,
} from "../core/types.ts";
import { fetchDaumTrends, synthesizeEeumSpeech } from "../providers/eeum-extras.ts";
import type { ModuRuntime } from "../runtime.ts";
import { createDefaultReplIo, REPL_HELP, type ReplIo } from "./repl-io.ts";

export type { ReplIo };

function parseMode(raw?: string): ResearchMode | undefined {
  return raw ? RESEARCH_MODES.find((m) => m === raw.trim().toLowerCase()) : undefined;
}

function parseHarnessList(raw?: string): readonly HarnessTarget[] | undefined {
  if (!raw || raw.trim() === "auto") {
    return undefined;
  }
  if (raw.trim() === "off") {
    return [];
  }
  return raw
    .split(",")
    .map((part) => HARNESS_TARGETS.find((t) => t === part.trim()))
    .filter((t): t is HarnessTarget => t !== undefined);
}

export async function runReplCommand(
  runtime: ModuRuntime,
  argv: readonly string[],
  ioArg?: ReplIo,
): Promise<void> {
  const parsed = parseArgs({
    args: [...argv],
    options: {
      model: { type: "string", short: "M" },
      session: { type: "string", short: "s" },
      continue: { type: "boolean", short: "c", default: false },
      mode: { type: "string", short: "m" },
      harness: { type: "string" },
    },
    allowPositionals: true,
    strict: false,
  });
  const io = ioArg ?? createDefaultReplIo();

  let currentModel =
    typeof parsed.values.model === "string" && parsed.values.model.trim()
      ? parsed.values.model.trim()
      : runtime.config.defaultModel;
  let currentMode: ResearchMode =
    parseMode(typeof parsed.values.mode === "string" ? parsed.values.mode : undefined) ?? "auto";
  let sessionId =
    typeof parsed.values.session === "string" && parsed.values.session.trim()
      ? parsed.values.session.trim()
      : parsed.values.continue
        ? runtime.store.listSessions(1)[0]?.id
        : undefined;
  const harnessOverride = parseHarnessList(
    typeof parsed.values.harness === "string" ? parsed.values.harness : undefined,
  );

  io.writeErr(`Modutomation REPL (model=${currentModel}, mode=${currentMode}). /help or /exit.\n`);

  while (true) {
    io.writeOut(`modu[${currentModel}]> `);
    const rawLine = await io.readLine();
    if (rawLine === null) {
      break;
    }
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    if (line === "/exit" || line === "/quit") {
      break;
    }
    if (line === "/help") {
      io.writeOut(REPL_HELP);
      continue;
    }
    if (line.startsWith("/model")) {
      const next = line.slice("/model".length).trim();
      if (next) {
        currentModel = next;
      }
      io.writeOut(`model=${currentModel}\n`);
      continue;
    }
    if (line.startsWith("/mode")) {
      const next = parseMode(line.slice("/mode".length).trim());
      if (next) {
        currentMode = next;
      }
      io.writeOut(`mode=${currentMode}\n`);
      continue;
    }
    if (line === "/session") {
      io.writeOut(`session=${sessionId ?? "(new on next turn)"}\n`);
      continue;
    }
    if (line === "/new") {
      sessionId = undefined;
      io.writeOut("Started fresh session on next message.\n");
      continue;
    }
    if (line.startsWith("/branch")) {
      if (!sessionId) {
        io.writeErr("No active session to branch.\n");
        continue;
      }
      const title = line.slice("/branch".length).trim() || undefined;
      const branched = runtime.manager.branchSession(sessionId, { title });
      sessionId = branched.id;
      io.writeOut(`Branched -> ${branched.id} (${branched.title})\n`);
      continue;
    }
    if (line === "/compact") {
      if (!sessionId) {
        io.writeErr("No active session to compact.\n");
        continue;
      }
      const res = runtime.manager.compactSession(sessionId);
      io.writeOut(`Compacted up_to_seq=${res.upToSeq}\n`);
      continue;
    }
    if (line === "/status") {
      const statuses = await runtime.router.getAllAuthStatuses();
      for (const st of statuses) {
        io.writeOut(
          `${st.provider}: ${st.authenticated ? "auth" : st.anonymous ? "anon" : "no"}\n`,
        );
      }
      continue;
    }
    if (line === "/trend") {
      const trends = await fetchDaumTrends(runtime.eeum);
      for (const kw of trends.keywords) {
        io.writeOut(`${kw.rank}. ${kw.keyword}\n`);
      }
      continue;
    }
    if (line.startsWith("/compare ")) {
      const q = line.slice("/compare ".length).trim();
      const items = await runtime.router.compare({ prompt: q, mode: currentMode });
      for (const item of items) {
        io.writeOut(`[${item.provider}] ${item.error ?? item.text}\n`);
      }
      continue;
    }
    if (line.startsWith("/tts ")) {
      const text = line.slice("/tts ".length).trim();
      const bytes = await synthesizeEeumSpeech({
        provider: runtime.eeum,
        text,
        voice: runtime.config.defaultVoice,
        speed: 1.0,
      });
      await Bun.write("output.mp3", bytes);
      io.writeOut(`Saved ${bytes.byteLength} bytes to output.mp3\n`);
      continue;
    }

    try {
      let streamed = false;
      const res = await runtime.manager.executeTurn({
        messages: [{ role: "user", content: line }],
        explicitSessionId: sessionId,
        model: currentModel,
        modeOverride: currentMode,
        cwd: process.cwd(),
        harnessTargetsOverride: harnessOverride,
        onDelta: (chunk) => {
          streamed = true;
          io.writeOut(chunk);
        },
      });
      sessionId = res.session.id;
      if (!streamed) {
        io.writeOut(res.assistantTurn.content);
      }
      io.writeOut("\n");
      io.writeErr(`[${res.provider} | ${res.session.id} | ${res.latencyMs}ms]\n`);
    } catch (err) {
      io.writeErr(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    }
  }
}
