import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { userHome } from "../core/home.ts";
import { assertNever, type HarnessMirrorMode, type HarnessTarget } from "../core/types.ts";

export type HarnessPathOptions = {
  readonly configDir: string;
  readonly mirrorMode?: HarnessMirrorMode | undefined;
  readonly env?: Record<string, string | undefined> | undefined;
  readonly homeDir?: string | undefined;
  readonly rootOverrides?: Partial<Readonly<Record<HarnessTarget, string>>> | undefined;
};

const windowsDevice = /^(?:CON|PRN|AUX|NUL|(?:COM|LPT)[0-9¹²³]) *(?:\.|$)/i;

// Explicit API session IDs are opaque. Preserve them inside the transcript, but never
// interpret them as path components, stream names or Windows device aliases.
export function sessionFileId(id: string): string {
  if (/[\\/:*?"<>|]/.test(id) || windowsDevice.test(id) || /\p{Cc}/u.test(id)) {
    return createHash("sha256").update(id).digest("hex");
  }
  return id;
}

function canonical(path: string): string {
  const absolute = resolve(path);
  const resolved = existsSync(absolute) ? realpathSync.native(absolute) : absolute;
  if (process.platform !== "win32" || !resolved.startsWith("\\\\?\\")) return resolved;
  const rest = resolved.slice(4);
  return /^UNC\\/i.test(rest) ? "\\\\" + rest.slice(4) : rest;
}

export function encodeCwdPath(
  cwd: string,
  target: "omp" | "senpi" | "pi" | "claude",
  home = userHome(),
): string {
  const path = canonical(cwd);
  if (target === "claude") {
    const normalized = path.normalize("NFC");
    const sanitized = normalized.replace(/[^a-zA-Z0-9]/g, "-");
    // Claude Agent SDK limits a component to 200 characters before its base36 suffix.
    if (sanitized.length <= 200) return sanitized;
    let hash = 0;
    for (let i = 0; i < normalized.length; i += 1)
      hash = (31 * hash + normalized.charCodeAt(i)) | 0;
    return sanitized.slice(0, 200) + "-" + Math.abs(hash).toString(36);
  }
  const encode = (value: string) => value.replace(/[\\/:]/g, "-");
  if (target === "omp") {
    // OMP checks TEMP before home because Windows normally nests one inside the other.
    const tempRelative = relative(canonical(tmpdir()), path);
    if (!tempRelative.startsWith("..") && !isAbsolute(tempRelative))
      return tempRelative ? "-tmp-" + encode(tempRelative) : "-tmp";
    const homeRelative = relative(canonical(home), path);
    if (!homeRelative.startsWith("..") && !isAbsolute(homeRelative))
      return "-" + encode(homeRelative);
  }
  return "--" + encode(path.replace(/^[/\\]/, "")) + "--";
}

export class InvalidOmpProfileError extends Error {
  readonly name = "InvalidOmpProfileError";
}

export function resolveOmpAgentRoot(home: string, env: Record<string, string | undefined>): string {
  const profile = (env["OMP_PROFILE"] ?? env["PI_PROFILE"])?.trim();
  const configRoot = resolve(home, env["PI_CONFIG_DIR"]?.trim() || ".omp");
  if (profile && profile !== "default") {
    if (
      !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(profile) ||
      profile.endsWith(".") ||
      windowsDevice.test(profile)
    )
      throw new InvalidOmpProfileError("Invalid OMP profile");
    return join(configRoot, "profiles", profile, "agent");
  }
  const explicit = env["PI_CODING_AGENT_DIR"]?.trim();
  return explicit ? resolve(explicit) : join(configRoot, "agent");
}

export function resolveHarnessRoot(target: HarnessTarget, options: HarnessPathOptions): string {
  const override = options.rootOverrides?.[target]?.trim();
  if (override) {
    return resolve(override);
  }
  if (options.mirrorMode === "mirror") {
    return join(options.configDir, "harness-mirror", target);
  }
  const home = options.homeDir?.trim() || userHome();
  const env = options.env ?? process.env;

  switch (target) {
    case "omp":
      return resolveOmpAgentRoot(home, env);
    case "senpi":
      return join(home, ".senpi", "agent");
    case "pi":
      return join(home, ".pi", "agent");
    case "codex":
      return env["CODEX_HOME"]?.trim() ? resolve(env["CODEX_HOME"].trim()) : join(home, ".codex");
    case "claude":
      return resolve(env["CLAUDE_CONFIG_DIR"]?.trim() || join(home, ".claude")).normalize("NFC");
    case "modu-jsonl":
      return join(options.configDir, "sessions");
    default:
      return assertNever(target);
  }
}

export function detectInstalledHarnesses(options: HarnessPathOptions): readonly HarnessTarget[] {
  if (options.mirrorMode === "off") {
    return [];
  }
  const native: HarnessPathOptions = { ...options, mirrorMode: "native" };
  const detected: HarnessTarget[] = [];

  const probeTargets: readonly HarnessTarget[] = ["omp", "codex", "claude", "senpi", "pi"];
  for (const target of probeTargets) {
    try {
      if (existsSync(resolveHarnessRoot(target, native))) detected.push(target);
    } catch (error) {
      // Explicit targets still resolve their own roots and report configuration errors.
      if (!(error instanceof InvalidOmpProfileError)) throw error;
    }
  }
  detected.push("modu-jsonl");
  return detected;
}

export function resolveActiveTargets(
  configured: readonly ("auto" | HarnessTarget)[],
  options: HarnessPathOptions,
): readonly HarnessTarget[] {
  if (options.mirrorMode === "off") {
    return [];
  }
  const out = new Set<HarnessTarget>();
  for (const item of configured) {
    if (item === "auto") {
      for (const detected of detectInstalledHarnesses(options)) {
        out.add(detected);
      }
    } else {
      out.add(item);
    }
  }
  return Array.from(out);
}
