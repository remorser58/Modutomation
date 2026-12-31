import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { userHome } from "../core/home.ts";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { rejectWindowsLinks } from "../core/private-fs.ts";
import { ModuValidationError } from "../core/errors.ts";
import { PROVIDER_IDS } from "../core/types.ts";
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
  const stats = runtime.router.getStats();
  const metricsAvailable = Object.values(stats).some((metric) => metric.requests > 0);
  const harnesses = runtime.harnessMirror.getDetectedStatus();
  const sessionsCount = runtime.store.countSessions();
  const signedIn = {
    adot: runtime.adot.isLoggedIn(),
    eeum: runtime.eeum.isLoggedIn(),
    talktalk: runtime.talktalk.hasAuth(),
  };

  const providers = PROVIDER_IDS.map((id) => {
    const metric = stats[id];
    const authenticated = signedIn[id];
    const state =
      id === "talktalk" && !authenticated
        ? "login_required"
        : !metricsAvailable
          ? "unknown"
          : metric.cooldownRemainingSec > 0
            ? "cooldown"
            : "ready";
    return {
      id,
      state,
      authenticated,
      anonymous: id !== "talktalk" && !authenticated,
      metrics_available: metricsAvailable,
      cooldown_remaining_sec: metricsAvailable ? metric.cooldownRemainingSec : null,
      requests: metricsAvailable ? metric.requests : null,
      failures: metricsAvailable ? metric.failures : null,
    };
  });

  const payload = {
    ok: true,
    service: "modutomation",
    version: MODUTOMATION_VERSION,
    configDir: runtime.configDir,
    defaultModel: runtime.config.defaultModel,
    metricsAvailable,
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
    const cooldown = p.metrics_available ? `${p.cooldown_remaining_sec}s` : "unavailable";
    process.stdout.write(
      `  - ${p.id.padEnd(8, " ")} | ${p.state.padEnd(14, " ")} | auth=${p.authenticated ? "yes" : p.anonymous ? "anon" : "no"} | cooldown=${cooldown}\n`,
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
  const shell = process.platform === "win32" ? "Windows PowerShell" : "macOS/Linux shell";
  const sysPrompt = `You are a concise ${shell} command advisor. Respond ONLY with a valid JSON object {"command": "...", "explanation": "..."} without markdown fences. Suggest a safe single command that satisfies the user's request. Never run destructive actions without warning.`;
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

function publishNewShim(binDir: string, name: string, target: string, shim: Buffer): void {
  const tmpPath = join(binDir, `.${name}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  const fd = openSync(tmpPath, "wx", 0o600);
  let open = true;
  try {
    writeFileSync(fd, shim);
    fsyncSync(fd);
    if (process.platform !== "win32") fchmodSync(fd, 0o755);
    closeSync(fd);
    open = false;
    try {
      linkSync(tmpPath, target);
    } catch (err) {
      if (typeof err === "object" && err !== null && "code" in err && err.code === "EEXIST") {
        throw new ModuValidationError(`실행 파일이 변경되었습니다: ${target}`, { cause: err });
      }
      throw err;
    }
  } finally {
    if (open) {
      try {
        closeSync(fd);
      } catch {
        // no-excuse-ok: catch (preserve publication error when closing temp fails)
      }
    }
    unlinkSync(tmpPath);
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
  const binDir = resolve(parsed.values["bin-dir"] ?? join(userHome(), ".local", "bin"));
  rejectWindowsLinks(binDir);
  if (statSync(binDir, { throwIfNoEntry: false })?.isDirectory() === false) {
    throw new ModuValidationError(`디렉터리가 아닙니다: ${binDir}`, { field: "bin-dir" });
  }
  const cliEntry = resolve(dirname(fileURLToPath(import.meta.url)), "../cli.ts");
  const windows = process.platform === "win32";
  if (windows && !parsed.values.uninstall && /%[^%]+%/.test(binDir)) {
    throw new ModuValidationError(
      "PowerShell이 .cmd 실행 전에 경로의 %이름%을 환경 변수로 바꿉니다. --bin-dir로 다른 폴더를 선택하세요.",
      { field: "bin-dir" },
    );
  }
  const commands = ["modu", "modutomation"];
  const names = commands.map((name) => (windows ? name + ".cmd" : name));
  // cmd reads batch source in the console code page and expands percent signs even in quotes.
  // The import URL is determined at install time and must survive the caller's shell encoding.
  const url = Buffer.from(pathToFileURL(cliEntry).href).toString("base64");
  const shim = windows
    ? Buffer.from(
        `@setlocal DisableDelayedExpansion\r\n@set "NoDefaultCurrentDirectoryInExePath=1"\r\n@bun.exe -e "await (await import(Buffer.from('${url}','base64').toString())).runCli(Bun.argv.slice(1))" -- %*\r\n`,
        "ascii",
      )
    : Buffer.from(`#!/bin/sh\nexec bun '${shellEscapeSingle(cliEntry)}' "$@"\n`);
  if (windows && !parsed.values.uninstall) {
    const extensions = new Set([
      "",
      ".com",
      ".exe",
      ".bat",
      ".ps1",
      ...(process.env["PATHEXT"] ?? "").toLowerCase().split(";"),
    ]);
    extensions.delete(".cmd");
    for (const name of commands) {
      for (const ext of extensions) {
        if (ext && !/^\.[a-z0-9]+$/.test(ext)) continue;
        const other = join(binDir, name + ext);
        if (lstatSync(other, { throwIfNoEntry: false }))
          throw new ModuValidationError(`실행 파일 이름 충돌: ${other}`, { field: "bin-dir" });
      }
    }
  }

  // Check both names before changing either one, including dangling symlinks.
  const targets = names.map((name) => {
    const target = join(binDir, name);
    rejectWindowsLinks(target);
    const existing = lstatSync(target, { throwIfNoEntry: false });
    if (!existing) return { name, target, existing };
    if (existing.isFile() && existing.size === shim.length && readFileSync(target).equals(shim)) {
      if (existing.nlink === 1) return { name, target, existing };
      if (existing.nlink === 2) {
        // An interrupted linkSync can leave the temporary name on the published inode.
        for (const file of readdirSync(binDir)) {
          if (!file.startsWith("." + name + ".")) continue;
          if (!/^\d+\.[0-9a-f]{12}\.tmp$/.test(file.slice(name.length + 2))) continue;
          const temp = join(binDir, file);
          const st = lstatSync(temp, { throwIfNoEntry: false });
          if (st?.dev === existing.dev && st.ino === existing.ino) {
            return { name, target, existing, temp };
          }
        }
      }
    }
    throw new ModuValidationError(`이 설치에서 만든 실행 파일이 아닙니다: ${target}`, {
      field: "bin-dir",
    });
  });
  for (const entry of targets) {
    if (!entry.temp) continue;
    const temp = lstatSync(entry.temp);
    if (temp.dev !== entry.existing.dev || temp.ino !== entry.existing.ino) {
      throw new ModuValidationError("임시 실행 파일이 변경되었습니다.");
    }
    unlinkSync(entry.temp);
    entry.existing = lstatSync(entry.target);
    if (
      entry.existing.ino !== temp.ino ||
      entry.existing.dev !== temp.dev ||
      entry.existing.nlink !== 1
    ) {
      throw new ModuValidationError("실행 파일이 변경되었습니다.");
    }
  }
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
  for (const { name, target, existing } of targets) {
    if (!existing) {
      publishNewShim(binDir, name, target, shim);
    } else if (!windows && !(existing.mode & 0o100)) {
      const fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW, 0o600);
      try {
        if (fstatSync(fd).ino !== existing.ino) {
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
