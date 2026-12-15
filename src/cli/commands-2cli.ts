import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ModuValidationError } from "../core/errors.ts";
import { MODUTOMATION_VERSION } from "../index.ts";
import type { ModuRuntime } from "../runtime.ts";
import { parseCliArgs } from "./args.ts";
import { composePromptInput } from "./input.ts";

function shellEscapeSingle(value: string): string {
  return value.replaceAll("'", "'\"'\"'");
}

export async function runStatusCommand(
  runtime: ModuRuntime,
  argv: readonly string[],
): Promise<void> {
  const parsed = parseCliArgs({
    args: argv,
    options: { json: { type: "boolean", default: false } },
  });
  const statuses = await runtime.router.getAllAuthStatuses();
  const stats = runtime.router.getStats();
  const harnesses = runtime.harnessMirror.getDetectedStatus();
  const sessionsCount = runtime.store.listSessions(500).length;

  const providers = statuses.map((st) => {
    const metric = stats[st.provider];
    const state =
      st.provider === "talktalk" && !st.authenticated
        ? "login_required"
        : metric.cooldownRemainingSec > 0
          ? "cooldown"
          : "ready";
    return {
      id: st.provider,
      state,
      authenticated: st.authenticated,
      anonymous: st.anonymous,
      cooldown_remaining_sec: metric.cooldownRemainingSec,
      requests: metric.requests,
      failures: metric.failures,
    };
  });

  const payload = {
    ok: true,
    service: "modutomation",
    version: MODUTOMATION_VERSION,
    configDir: runtime.configDir,
    defaultModel: runtime.config.defaultModel,
    sessionsCount,
    providers,
    harnesses,
  };

  if (parsed.values.json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return;
  }

  process.stdout.write(
    `Modutomation v${MODUTOMATION_VERSION} (config: ${runtime.configDir}, sessions: ${sessionsCount})\n`,
  );
  for (const p of providers) {
    process.stdout.write(
      `  - ${p.id.padEnd(8, " ")} | ${p.state.padEnd(14, " ")} | auth=${p.authenticated ? "yes" : p.anonymous ? "anon" : "no"} | cooldown=${p.cooldown_remaining_sec}s\n`,
    );
  }
}

export async function runCmdCommand(runtime: ModuRuntime, argv: readonly string[]): Promise<void> {
  const parsed = parseCliArgs({
    args: argv,
    options: {
      model: { type: "string", short: "M" },
      file: { type: "string", short: "f", multiple: true },
      json: { type: "boolean", default: false },
    },
    positionals: "many",
  });
  const intent = composePromptInput({
    positionals: parsed.positionals,
    files: parsed.values.file,
  });
  const sysPrompt =
    'You are a concise macOS/Linux shell command advisor. Respond ONLY with a valid JSON object {"command": "...", "explanation": "..."} without markdown fences. Suggest a safe single command that satisfies the user\'s request. Never run destructive actions without warning.';
  const res = await runtime.manager.executeTurn({
    messages: [
      { role: "system", content: sysPrompt },
      { role: "user", content: intent },
    ],
    model: parsed.values.model,
    cwd: process.cwd(),
    harnessTargetsOverride: [],
  });

  const rawText = res.assistantTurn.content.trim();
  const stripped = rawText
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  let commandText = stripped;
  let explanation = "";
  try {
    const obj: unknown = JSON.parse(stripped);
    if (typeof obj === "object" && obj !== null && !Array.isArray(obj)) {
      const rec = Object.fromEntries(Object.entries(obj));
      if (typeof rec["command"] === "string") {
        commandText = rec["command"];
      }
      if (typeof rec["explanation"] === "string") {
        explanation = rec["explanation"];
      }
    }
  } catch {
    // no-excuse-ok: catch (model returned plain command text instead of JSON)
  }

  if (parsed.values.json) {
    process.stdout.write(
      `${JSON.stringify({ ok: true, provider: res.provider, command: commandText, explanation }, null, 2)}\n`,
    );
    return;
  }
  process.stdout.write(`${commandText}\n`);
  if (explanation) {
    process.stderr.write(`# ${explanation}\n`);
  }
}

export function runInstallCliCommand(argv: readonly string[]): void {
  const parsed = parseCliArgs({
    args: argv,
    options: {
      "bin-dir": { type: "string" },
      uninstall: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
  });
  const binDir = resolve(parsed.values["bin-dir"] ?? join(homedir(), ".local", "bin"));
  if (statSync(binDir, { throwIfNoEntry: false })?.isDirectory() === false) {
    throw new ModuValidationError(`디렉터리가 아닙니다: ${binDir}`, { field: "bin-dir" });
  }
  const cliEntry = resolve(dirname(fileURLToPath(import.meta.url)), "../cli.ts");
  const names = ["modu", "modutomation"] as const;
  const shim = Buffer.from(`#!/bin/sh\nexec bun '${shellEscapeSingle(cliEntry)}' "$@"\n`);

  // Check both names before changing either one, including dangling symlinks.
  const targets = names.map((name) => {
    const target = join(binDir, name);
    const existing = lstatSync(target, { throwIfNoEntry: false });
    if (
      existing &&
      (!existing.isFile() ||
        existing.nlink !== 1 ||
        existing.size !== shim.length ||
        !readFileSync(target).equals(shim))
    ) {
      throw new ModuValidationError(`이 설치에서 만든 실행 파일이 아닙니다: ${target}`, {
        field: "bin-dir",
      });
    }
    return { target, existing };
  });
  const touched: string[] = [];

  if (parsed.values.uninstall) {
    for (const { target, existing } of targets) {
      if (existing) {
        const current = lstatSync(target);
        if (current.ino !== existing.ino || current.ctimeMs !== existing.ctimeMs) {
          throw new ModuValidationError(`실행 파일이 변경되었습니다: ${target}`);
        }
        unlinkSync(target);
        touched.push(target);
      }
    }
    const payload = { ok: true, action: "uninstalled", binDir, files: touched };
    process.stdout.write(
      parsed.values.json
        ? `${JSON.stringify(payload, null, 2)}\n`
        : `Uninstalled shims from ${binDir} (${touched.length} removed)\n`,
    );
    return;
  }

  mkdirSync(binDir, { recursive: true, mode: 0o755 });
  for (const { target, existing } of targets) {
    if (!existing || !(existing.mode & 0o100)) {
      const flags = existing ? constants.O_RDONLY | constants.O_NOFOLLOW : "wx";
      const fd = openSync(target, flags, 0o600);
      try {
        if (!existing) {
          writeFileSync(fd, shim);
        } else if (fstatSync(fd).ino !== existing.ino) {
          throw new ModuValidationError(`실행 파일이 변경되었습니다: ${target}`);
        }
        fchmodSync(fd, 0o755);
      } finally {
        closeSync(fd);
      }
    }
    touched.push(target);
  }
  const payload = { ok: true, action: "installed", binDir, cliEntry, files: touched };
  process.stdout.write(
    parsed.values.json
      ? `${JSON.stringify(payload, null, 2)}\n`
      : `Installed CLI shims in ${binDir}: ${names.join(", ")}\n`,
  );
}
