import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { assertNever, type HarnessMirrorMode, type HarnessTarget } from "../core/types.ts";

export type HarnessPathOptions = {
  readonly configDir: string;
  readonly mirrorMode?: HarnessMirrorMode | undefined;
  readonly env?: Record<string, string | undefined> | undefined;
  readonly homeDir?: string | undefined;
  readonly rootOverrides?: Partial<Readonly<Record<HarnessTarget, string>>> | undefined;
};

export function encodeCwdPath(cwd: string): string {
  const normalized = resolve(cwd).replace(/[\\/:]/g, "-");
  return normalized.startsWith("-") ? normalized : `-${normalized}`;
}

function resolveOmpAgentRoot(home: string, env: Record<string, string | undefined>): string {
  const explicit = env["PI_CODING_AGENT_DIR"]?.trim();
  if (explicit) {
    return resolve(explicit);
  }
  const configRoot = env["PI_CONFIG_DIR"]?.trim() || join(home, ".omp");
  const profile = (env["OMP_PROFILE"] ?? env["PI_PROFILE"])?.trim();
  return profile ? join(configRoot, "profiles", profile, "agent") : join(configRoot, "agent");
}

export function resolveHarnessRoot(target: HarnessTarget, options: HarnessPathOptions): string {
  const override = options.rootOverrides?.[target]?.trim();
  if (override) {
    return resolve(override);
  }
  if (options.mirrorMode === "mirror") {
    return join(options.configDir, "harness-mirror", target);
  }
  const home = options.homeDir?.trim() || homedir();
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
      return join(home, ".claude");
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
  const home = options.homeDir?.trim() || homedir();
  const env = options.env ?? process.env;
  const detected: HarnessTarget[] = [];

  const probeTargets: readonly HarnessTarget[] = ["omp", "codex", "claude", "senpi", "pi"];
  for (const target of probeTargets) {
    const root = resolveHarnessRoot(target, {
      ...options,
      mirrorMode: "native",
      homeDir: home,
      env,
    });
    if (existsSync(root)) {
      detected.push(target);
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
