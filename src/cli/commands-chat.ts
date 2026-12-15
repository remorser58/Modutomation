import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { ModuValidationError } from "../core/errors.ts";
import {
  HARNESS_TARGETS,
  PROVIDER_IDS,
  RESEARCH_MODES,
  type HarnessTarget,
  type ProviderId,
  type ResearchMode,
} from "../core/types.ts";
import { fetchDaumTrends, synthesizeEeumSpeech } from "../providers/eeum-extras.ts";
import type { ModuRuntime } from "../runtime.ts";
import { composePromptInput } from "./input.ts";

function normalizeFileFlags(raw: unknown): string[] {
  if (typeof raw === "string") {
    return [raw];
  }
  if (Array.isArray(raw)) {
    return raw.filter((v): v is string => typeof v === "string");
  }
  return [];
}

function parseResearchMode(raw?: string): ResearchMode | undefined {
  if (!raw) {
    return undefined;
  }
  return RESEARCH_MODES.find((m) => m === raw.trim().toLowerCase());
}

function parseHarnessTargets(raw?: string): readonly HarnessTarget[] | undefined {
  if (!raw || raw.trim() === "auto") {
    return undefined;
  }
  if (raw.trim() === "off") {
    return [];
  }
  const items: HarnessTarget[] = [];
  for (const part of raw.split(",")) {
    const found = HARNESS_TARGETS.find((t) => t === part.trim());
    if (!found) {
      throw new ModuValidationError(`지원하지 않는 하네스 대상입니다: ${part}`, {
        field: "harness",
      });
    }
    items.push(found);
  }
  return items;
}

export async function runChatCommand(runtime: ModuRuntime, argv: readonly string[]): Promise<void> {
  const parsed = parseArgs({
    args: [...argv],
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
    allowPositionals: true,
    strict: false,
  });

  const prompt = composePromptInput({
    positionals: parsed.positionals,
    files: normalizeFileFlags(parsed.values.file),
  });
  const jsonMode = parsed.values.json === true;
  const noFallback = parsed.values["no-fallback"] === true;
  const outputPath = typeof parsed.values.output === "string" ? parsed.values.output : undefined;

  let explicitSessionId =
    typeof parsed.values.session === "string" ? parsed.values.session : undefined;
  if (!explicitSessionId && parsed.values.continue) {
    explicitSessionId = runtime.store.listSessions(1)[0]?.id;
  }

  const messages = [
    ...(typeof parsed.values.system === "string" && parsed.values.system.trim()
      ? [{ role: "system" as const, content: parsed.values.system.trim() }]
      : []),
    { role: "user" as const, content: prompt },
  ];

  const modeOverride = parseResearchMode(
    typeof parsed.values.mode === "string" ? parsed.values.mode : undefined,
  );
  const harnessTargetsOverride = parseHarnessTargets(
    typeof parsed.values.harness === "string" ? parsed.values.harness : undefined,
  );

  let streamed = false;
  const result = await runtime.manager.executeTurn({
    messages,
    explicitSessionId,
    model: typeof parsed.values.model === "string" ? parsed.values.model : undefined,
    allowFallbacks: noFallback ? false : undefined,
    modeOverride,
    cwd: typeof parsed.values.cwd === "string" ? parsed.values.cwd : process.cwd(),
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
  const parsed = parseArgs({
    args: [...argv],
    options: {
      mode: { type: "string", short: "m" },
      providers: { type: "string", short: "p" },
      json: { type: "boolean", default: false },
    },
    allowPositionals: true,
    strict: false,
  });
  const prompt = parsed.positionals.join(" ").trim();
  if (!prompt) {
    throw new ModuValidationError("비교할 질문을 입력해 주세요.", { field: "prompt" });
  }
  const provList: ProviderId[] | undefined =
    typeof parsed.values.providers === "string"
      ? parsed.values.providers
          .split(",")
          .map((p) => PROVIDER_IDS.find((v) => v === p.trim()))
          .filter((v): v is ProviderId => v !== undefined)
      : undefined;

  const results = await runtime.router.compare({
    prompt,
    providers: provList,
    mode:
      parseResearchMode(typeof parsed.values.mode === "string" ? parsed.values.mode : undefined) ??
      "auto",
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
  const parsed = parseArgs({
    args: [...argv],
    options: {
      voice: { type: "string", short: "v", default: runtime.config.defaultVoice },
      speed: { type: "string", default: "1.0" },
      output: { type: "string", short: "o", default: "output.mp3" },
    },
    allowPositionals: true,
    strict: false,
  });
  const text = parsed.positionals.join(" ").trim();
  if (!text) {
    throw new ModuValidationError("합성할 한국어 텍스트를 입력해 주세요.", { field: "text" });
  }
  const speed =
    Number(typeof parsed.values.speed === "string" ? parsed.values.speed : "1.0") || 1.0;
  const voice =
    typeof parsed.values.voice === "string" ? parsed.values.voice : runtime.config.defaultVoice;
  const outPath = resolve(
    typeof parsed.values.output === "string" ? parsed.values.output : "output.mp3",
  );
  const bytes = await synthesizeEeumSpeech({ provider: runtime.eeum, text, voice, speed });
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, bytes);
  process.stdout.write(`Saved ${bytes.byteLength} bytes (${voice}) to ${outPath}\n`);
}

export async function runTrendCommand(
  runtime: ModuRuntime,
  argv: readonly string[],
): Promise<void> {
  const parsed = parseArgs({
    args: [...argv],
    options: { json: { type: "boolean", default: false } },
    allowPositionals: true,
    strict: false,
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
