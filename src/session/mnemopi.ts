import { spawnSync, type SpawnSyncOptions } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { userHome } from "../core/home.ts";
import { extname, isAbsolute, join, parse } from "node:path";
import { rejectWindowsLinks } from "../core/private-fs.ts";
import { spawnWindowsWriter } from "./windows-writer.ts";

export const MNEMOPI_WRITER_ENV = "OMATION_MEMORY_WRITER";
const DEFAULT_WRITER_NAME = "omation-memory";
const DEFAULT_TIMEOUT_MS = 5_000;

export type MneMopiTurnPayload = {
  readonly bot: string;
  readonly id: string;
  readonly user: string;
  readonly assistant: string;
  readonly cwd: string;
  readonly session?: string | undefined;
};

export type MneMopiMemoryWriter = {
  writeTurn(payload: MneMopiTurnPayload): void;
};

export type MneMopiWriterOptions = {
  readonly env?: Record<string, string | undefined> | undefined;
  readonly homeDir?: string | undefined;
  readonly stderr?: { write(chunk: string): unknown } | undefined;
  readonly timeoutMs?: number | undefined;
};

export type MneMopiWriterTarget =
  | { readonly kind: "disabled" }
  | { readonly kind: "missing" }
  | { readonly kind: "invalid"; readonly reason: string }
  | { readonly kind: "ready"; readonly path: string };

const WINDOWS_EXTENSIONS = [".exe", ".ts", ".js", ".py", ".cmd", ".bat"];
function isExecutableFile(path: string): boolean {
  try {
    if (process.platform === "win32") {
      rejectWindowsLinks(path);
      return WINDOWS_EXTENSIONS.includes(extname(path).toLowerCase()) && statSync(path).isFile();
    }
    if (!statSync(path).isFile()) {
      return false;
    }
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    // no-excuse-ok: catch (missing or inaccessible writer is treated as not installed)
    return false;
  }
}

export function resolveMneMopiWriter(options?: {
  readonly env?: Record<string, string | undefined> | undefined;
  readonly homeDir?: string | undefined;
}): MneMopiWriterTarget {
  const env = options?.env ?? process.env;
  const configured = env[MNEMOPI_WRITER_ENV];
  if (configured === "off") {
    return { kind: "disabled" };
  }
  if (configured !== undefined) {
    const candidate = configured.trim();
    if (
      !candidate ||
      !isAbsolute(candidate) ||
      (process.platform === "win32" && parse(candidate).root.length < 2)
    ) {
      return {
        kind: "invalid",
        reason: `${MNEMOPI_WRITER_ENV} must be an absolute executable path or off`,
      };
    }
    if (!isExecutableFile(candidate)) {
      return {
        kind: "invalid",
        reason: `${MNEMOPI_WRITER_ENV} does not point to an executable file${process.platform === "win32" ? " (" + WINDOWS_EXTENSIONS.join(", ") + ")" : ""}`,
      };
    }
    return { kind: "ready", path: candidate };
  }
  const home = options?.homeDir?.trim() || userHome();
  const installed = join(home, ".local", "bin", DEFAULT_WRITER_NAME);
  for (const ext of process.platform === "win32" ? WINDOWS_EXTENSIONS : [""]) {
    const path = installed + ext;
    if (isExecutableFile(path)) return { kind: "ready", path };
  }
  return { kind: "missing" };
}

export function isBotHubDispatchKey(key: string | undefined): boolean {
  if (typeof key !== "string") {
    return false;
  }
  return /^bothub-\S+$/i.test(key.trim());
}

function errorCode(error: Error): string {
  if ("code" in error && typeof error.code === "string" && error.code.length > 0) {
    return error.code;
  }
  return "spawn error";
}

function writeDiagnostic(stderr: MneMopiWriterOptions["stderr"], message: string): void {
  try {
    (stderr ?? process.stderr).write(`[mneMopi] ${message}\n`);
  } catch {
    // no-excuse-ok: catch (diagnostic output must not break the completed turn)
  }
}

export function writeMneMopiTurn(
  payload: MneMopiTurnPayload,
  options?: MneMopiWriterOptions,
): void {
  const target = resolveMneMopiWriter(options);
  if (target.kind === "disabled" || target.kind === "missing") {
    return;
  }
  if (target.kind === "invalid") {
    writeDiagnostic(options?.stderr, `memory capture skipped: ${target.reason}`);
    return;
  }

  try {
    const body = JSON.stringify({
      bot: payload.bot,
      id: payload.id,
      user: payload.user,
      assistant: payload.assistant,
      cwd: payload.cwd,
      ...(payload.session !== undefined ? { session: payload.session } : {}),
    });
    const timeoutMs =
      options?.timeoutMs !== undefined &&
      Number.isFinite(options.timeoutMs) &&
      options.timeoutMs > 0
        ? options.timeoutMs
        : DEFAULT_TIMEOUT_MS;
    const spawnOptions: SpawnSyncOptions = {
      input: Buffer.from(body, "utf8"),
      shell: false,
      stdio: ["pipe", "ignore", "ignore"],
      timeout: timeoutMs,
      windowsHide: true,
    };
    const result =
      process.platform === "win32"
        ? spawnWindowsWriter(target.path, spawnOptions)
        : spawnSync(target.path, [], spawnOptions);
    if (!result.error && result.status === 0) {
      return;
    }
    const detail = result.error
      ? errorCode(result.error)
      : result.signal
        ? `signal ${result.signal}`
        : `exit ${result.status ?? "unknown"}`;
    writeDiagnostic(options?.stderr, `memory write failed (${detail})`);
  } catch (err) {
    // no-excuse-ok: catch (memory writer failure must not affect a completed provider turn)
    const detail = err instanceof Error ? errorCode(err) : "unexpected error";
    writeDiagnostic(options?.stderr, `memory write failed (${detail})`);
  }
}

export function createMneMopiWriter(options?: MneMopiWriterOptions): MneMopiMemoryWriter {
  return {
    writeTurn(payload: MneMopiTurnPayload): void {
      writeMneMopiTurn(payload, options);
    },
  };
}
