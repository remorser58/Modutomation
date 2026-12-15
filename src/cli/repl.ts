import { ModuValidationError } from "../core/errors.ts";
import { fetchDaumTrends, synthesizeEeumSpeech } from "../providers/eeum-extras.ts";
import type { ModuRuntime } from "../runtime.ts";
import { parseCliArgs, parseHarnessTargets, parseResearchMode } from "./args.ts";
import { createDefaultReplIo, REPL_HELP, type ReplIo } from "./repl-io.ts";

export type { ReplIo };

export async function runReplCommand(
  runtime: ModuRuntime,
  argv: readonly string[],
  ioArg?: ReplIo,
): Promise<void> {
  const { values } = parseCliArgs({
    args: argv,
    options: {
      model: { type: "string", short: "M" },
      session: { type: "string", short: "s" },
      continue: { type: "boolean", short: "c", default: false },
      mode: { type: "string", short: "m" },
      harness: { type: "string" },
    },
  });

  let currentModel = values.model?.trim() ?? runtime.config.defaultModel;
  let currentMode = parseResearchMode(values.mode) ?? "auto";
  let sessionId =
    values.session?.trim() ?? (values.continue ? runtime.store.listSessions(1)[0]?.id : undefined);
  const harnessOverride = parseHarnessTargets(values.harness);
  const io = ioArg ?? createDefaultReplIo();
  const piped = ioArg === undefined && !process.stdin.isTTY;
  const reportUsageError = (err: ModuValidationError): void => {
    if (piped) {
      throw err;
    }
    io.writeErr(`Error: ${err.message}\n`);
  };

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
    if (line === "/mode" || line.startsWith("/mode ")) {
      try {
        const next = line.slice("/mode".length).trim();
        currentMode = parseResearchMode(next || undefined) ?? currentMode;
      } catch (err) {
        if (!(err instanceof ModuValidationError)) {
          throw err;
        }
        reportUsageError(err);
        continue;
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
        reportUsageError(new ModuValidationError("No active session to branch."));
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
        reportUsageError(new ModuValidationError("No active session to compact."));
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
    if (line === "/compare" || line === "/tts") {
      reportUsageError(new ModuValidationError(`${line} 뒤에 텍스트를 입력해 주세요.`));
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
      if (piped) {
        throw err;
      }
      io.writeErr(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    }
  }
}
