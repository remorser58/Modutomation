import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { ModuValidationError } from "../core/errors.ts";
import { rejectWindowsLinks } from "../core/private-fs.ts";
import { PROVIDER_IDS } from "../core/types.ts";
import { fetchDaumTrends, synthesizeEeumSpeech } from "../providers/eeum-extras.ts";
import type { ModuRuntime } from "../runtime.ts";
import { parseCliArgs, parseHarnessTargets, parseResearchMode } from "./args.ts";
import { composePromptInput } from "./input.ts";

export async function runChatCommand(runtime: ModuRuntime, argv: readonly string[]): Promise<void> {
  const parsed = parseCliArgs({
    args: argv,
    options: {
      model: { type: "string", short: "M" },
      session: { type: "string", short: "s" },
      continue: { type: "boolean", short: "c", default: false },
      mode: { type: "string", short: "m" },
      cwd: { type: "string" },
      harness: { type: "string" },
      system: { type: "string" },
      file: { type: "string", short: "f", multiple: true },
      json: { type: "boolean", default: false },
      "no-fallback": { type: "boolean", default: false },
      output: { type: "string", short: "o" },
    },
    positionals: "many",
  });

  const modeOverride = parseResearchMode(parsed.values.mode);
  const harnessTargetsOverride = parseHarnessTargets(parsed.values.harness);
  const prompt = composePromptInput({
    positionals: parsed.positionals,
    files: parsed.values.file,
  });
  const jsonMode = parsed.values.json;
  const outputPath = parsed.values.output;

  let explicitSessionId = parsed.values.session;
  if (!explicitSessionId && parsed.values.continue) {
    explicitSessionId = runtime.store.listSessions(1)[0]?.id;
  }

  const messages = [
    ...(parsed.values.system
      ? [{ role: "system" as const, content: parsed.values.system.trim() }]
      : []),
    { role: "user" as const, content: prompt },
  ];

  let streamed = false;
  const result = await runtime.manager.executeTurn({
    messages,
    explicitSessionId,
    model: parsed.values.model,
    allowFallbacks: parsed.values["no-fallback"] ? false : undefined,
    modeOverride,
    cwd: parsed.values.cwd ?? process.cwd(),
    harnessTargetsOverride,
    onDelta: jsonMode
      ? undefined
      : (chunk): void => {
          streamed = true;
          process.stdout.write(chunk);
        },
  });

  if (outputPath) {
    const absOut = resolve(outputPath);
    rejectWindowsLinks(absOut);
    mkdirSync(dirname(absOut), { recursive: true });
    writeFileSync(absOut, `${result.assistantTurn.content}\n`, "utf8");
  }

  const syncedList = result.harnessResults.filter((h) => h.ok).map((h) => h.target);
  if (jsonMode) {
    const payload = {
      ok: true,
      provider: result.provider,
      model: result.model,
      session_id: result.session.id,
      text: result.assistantTurn.content,
      sources: result.sources,
      latency_ms: result.latencyMs,
      context_strategy: result.contextStrategy,
      fallback_used: result.fallbackUsed,
      harness_synced: syncedList,
      usage: result.usage,
    };
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return;
  }

  if (!streamed) {
    process.stdout.write(result.assistantTurn.content);
  }
  process.stdout.write("\n");

  if (result.sources.length > 0) {
    process.stderr.write(
      `\n[출처]\n${result.sources.map((s) => `- ${s.title}: ${s.url}`).join("\n")}\n`,
    );
  }
  const synced = syncedList.join(",") || "none";
  process.stderr.write(
    `[세션] id=${result.session.id} provider=${result.provider} strategy=${result.contextStrategy} latency=${result.latencyMs}ms harness=${synced}\n`,
  );
}

export async function runCompareCommand(
  runtime: ModuRuntime,
  argv: readonly string[],
): Promise<void> {
  const parsed = parseCliArgs({
    args: argv,
    options: {
      mode: { type: "string", short: "m" },
      providers: { type: "string", short: "p" },
      json: { type: "boolean", default: false },
    },
    positionals: "many",
  });
  const prompt = parsed.positionals.join(" ").trim();
  if (!prompt) {
    throw new ModuValidationError("비교할 질문을 입력해 주세요.", { field: "prompt" });
  }
  const providers = parsed.values.providers?.split(",").map((part) => {
    const provider = PROVIDER_IDS.find((id) => id === part.trim());
    if (!provider) {
      throw new ModuValidationError(`지원하지 않는 프로바이더입니다: ${part}`, {
        field: "providers",
      });
    }
    return provider;
  });

  const results = await runtime.router.compare({
    prompt,
    providers,
    mode: parseResearchMode(parsed.values.mode) ?? "auto",
  });
  if (parsed.values.json) {
    process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
    return;
  }
  for (const item of results) {
    process.stdout.write(`\n=== ${item.provider} (${item.latencyMs}ms) ===\n`);
    process.stdout.write(item.error ? `[오류] ${item.error}\n` : `${item.text}\n`);
  }
}

export async function runTtsCommand(runtime: ModuRuntime, argv: readonly string[]): Promise<void> {
  const parsed = parseCliArgs({
    args: argv,
    options: {
      voice: { type: "string", short: "v", default: runtime.config.defaultVoice },
      speed: { type: "string", default: "1.0" },
      output: { type: "string", short: "o", default: "output.mp3" },
    },
    positionals: "many",
  });
  const text = parsed.positionals.join(" ").trim();
  if (!text) {
    throw new ModuValidationError("합성할 한국어 텍스트를 입력해 주세요.", { field: "text" });
  }
  const speed = Number(parsed.values.speed);
  if (!Number.isFinite(speed) || speed <= 0) {
    throw new ModuValidationError("--speed 값은 양수여야 합니다.", { field: "speed" });
  }
  const voice = parsed.values.voice;
  const outPath = resolve(parsed.values.output);
  const bytes = await synthesizeEeumSpeech({ provider: runtime.eeum, text, voice, speed });
  rejectWindowsLinks(outPath);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, bytes);
  process.stdout.write(`Saved ${bytes.byteLength} bytes (${voice}) to ${outPath}\n`);
}

export async function runTrendCommand(
  runtime: ModuRuntime,
  argv: readonly string[],
): Promise<void> {
  const parsed = parseCliArgs({
    args: argv,
    options: { json: { type: "boolean", default: false } },
  });
  const trends = await fetchDaumTrends(runtime.eeum);
  if (parsed.values.json) {
    process.stdout.write(`${JSON.stringify(trends, null, 2)}\n`);
    return;
  }
  process.stdout.write(`Daum Realtime Trends (${trends.updatedAt || "now"})\n`);
  for (const kw of trends.keywords) {
    process.stdout.write(
      `${String(kw.rank).padStart(2, " ")}. ${kw.keyword}${kw.status ? ` [${kw.status}]` : ""}\n`,
    );
  }
}
