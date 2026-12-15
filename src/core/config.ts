import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { ModuConfigError } from "./errors.ts";
import { HARNESS_MIRROR_MODES, HARNESS_TARGETS, PROVIDER_IDS } from "./types.ts";

export const ModuConfigSchema = z
  .object({
    defaultModel: z.string().min(1).default("modu/auto"),
    fallbackOrder: z.array(z.enum(PROVIDER_IDS)).min(1).default(["adot", "eeum", "talktalk"]),
    defaultVoice: z.string().min(1).default("mina"),
    timeoutMs: z.number().int().min(5_000).max(300_000).default(90_000),
    apiKey: z.string().default(""),
    apiKeyFile: z.string().default(""),
    host: z.string().min(1).default("127.0.0.1"),
    port: z.number().int().min(1).max(65_535).default(8790),
    harnessTargets: z
      .array(z.union([z.literal("auto"), z.enum(HARNESS_TARGETS)]))
      .default(["auto"]),
    harnessMirrorMode: z.enum(HARNESS_MIRROR_MODES).default("native"),
    enableSecretShield: z.boolean().default(true),
    contextTokenBudget: z.number().int().min(1_000).max(128_000).default(12_000),
    compactAfterTurns: z.number().int().min(4).max(100).default(14),
    keepRecentTurns: z.number().int().min(2).max(40).default(6),
  })
  .readonly();

export type ModuConfig = z.infer<typeof ModuConfigSchema>;

export const DEFAULT_CONFIG: ModuConfig = ModuConfigSchema.parse({});

export function resolveConfigDir(options?: {
  readonly overrideDir?: string | undefined;
  readonly env?: Record<string, string | undefined> | undefined;
  readonly homeDir?: string | undefined;
  readonly platform?: string | undefined;
}): string {
  const override = options?.overrideDir?.trim();
  if (override) {
    return resolve(override);
  }
  const env = options?.env ?? process.env;
  const fromEnv = env["MODUTOMATION_CONFIG_DIR"]?.trim();
  if (fromEnv) {
    return resolve(fromEnv);
  }
  const home = options?.homeDir?.trim() || homedir();
  const platform = options?.platform ?? process.platform;
  if (platform === "win32") {
    const appData = env["APPDATA"]?.trim() || join(home, "AppData", "Roaming");
    return join(appData, "modutomation");
  }
  const xdg = env["XDG_CONFIG_HOME"]?.trim() || join(home, ".config");
  return join(xdg, "modutomation");
}

export function atomicWriteText(filePath: string, content: string, mode = 0o600): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = join(dir, `.modu-tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
  try {
    writeFileSync(tmpPath, content, { encoding: "utf8", mode });
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) {
        unlinkSync(tmpPath);
      }
    } catch {
      // no-excuse-ok: catch (cleanup failure after write failure should not hide original error)
    }
    throw new ModuConfigError(
      `Failed to write file atomically (${filePath}): ${err instanceof Error ? err.message : String(err)}`,
      { configPath: filePath, cause: err },
    );
  }
}

export function loadConfig(configDir: string): ModuConfig {
  const configPath = join(configDir, "config.json");
  if (!existsSync(configPath)) {
    return DEFAULT_CONFIG;
  }
  let parsedJson: unknown;
  try {
    const raw = readFileSync(configPath, "utf8");
    parsedJson = JSON.parse(raw);
  } catch (err) {
    throw new ModuConfigError(
      `Invalid config JSON at ${configPath}: ${err instanceof Error ? err.message : String(err)}`,
      { configPath, cause: err },
    );
  }
  const checked = ModuConfigSchema.safeParse(parsedJson);
  if (!checked.success) {
    throw new ModuConfigError(`Invalid config schema at ${configPath}: ${checked.error.message}`, {
      configPath,
      cause: checked.error,
    });
  }
  return checked.data;
}

export function saveConfig(configDir: string, updates: Partial<ModuConfig>): ModuConfig {
  const current = loadConfig(configDir);
  const merged = ModuConfigSchema.parse({ ...current, ...updates });
  const configPath = join(configDir, "config.json");
  atomicWriteText(configPath, `${JSON.stringify(merged, null, 2)}\n`, 0o600);
  return merged;
}

export function resolveGatewayApiKey(
  configDir: string,
  config: ModuConfig,
  env: Record<string, string | undefined> = process.env,
): string {
  const fromEnv = env["MODUTOMATION_API_KEY"]?.trim();
  if (fromEnv) {
    return fromEnv;
  }
  const fromConfig = config.apiKey.trim();
  if (fromConfig) {
    return fromConfig;
  }
  const keyFileCandidates = [
    env["MODUTOMATION_API_KEY_FILE"]?.trim(),
    config.apiKeyFile.trim(),
    join(configDir, "owner.key"),
  ];
  for (const candidate of keyFileCandidates) {
    if (!candidate || !existsSync(candidate)) {
      continue;
    }
    try {
      const token = readFileSync(candidate, "utf8").trim();
      if (token) {
        return token;
      }
    } catch {
      // no-excuse-ok: catch (unreadable key file skipped in favor of next source)
    }
  }
  return "";
}
