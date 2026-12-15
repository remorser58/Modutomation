import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { atomicWriteText } from "../core/config.ts";
import { ModuConfigError } from "../core/errors.ts";
import { assertNever } from "../core/types.ts";
import { hasCodexMcpServer, removeCodexMcpServer, upsertCodexMcpServer } from "./codex-toml.ts";
import { installOmpAssets, removeOmpAssets } from "./omp-assets.ts";

export const MCP_CLIENT_IDS = [
  "omp",
  "codex",
  "claude-code",
  "claude-desktop",
  "cursor",
  "gemini-cli",
  "antigravity",
] as const;

export type McpClientId = (typeof MCP_CLIENT_IDS)[number];

export type ClientPathOptions = {
  readonly env?: Record<string, string | undefined> | undefined;
  readonly platform?: string | undefined;
  readonly homeDir?: string | undefined;
  readonly overridePath?: string | undefined;
  readonly configDir?: string | undefined;
  readonly bunPath?: string | undefined;
  readonly projectRoot?: string | undefined;
};

export type McpClientStatus = {
  readonly id: McpClientId;
  readonly label: string;
  readonly configPath: string;
  readonly configExists: boolean;
  readonly registered: boolean;
};

const DEFAULT_PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isMcpClientId(value: string): value is McpClientId {
  return (MCP_CLIENT_IDS as readonly string[]).includes(value);
}

export function getMcpClientLabel(id: McpClientId): string {
  switch (id) {
    case "omp":
      return "Oh My Pi (omp)";
    case "codex":
      return "Codex CLI";
    case "claude-code":
      return "Claude Code";
    case "claude-desktop":
      return "Claude Desktop";
    case "cursor":
      return "Cursor";
    case "gemini-cli":
      return "Gemini CLI";
    case "antigravity":
      return "Antigravity";
    default:
      return assertNever(id);
  }
}

export function getClientConfigPath(id: McpClientId, options?: ClientPathOptions): string {
  if (options?.overridePath?.trim()) {
    return resolve(options.overridePath.trim());
  }
  const home = options?.homeDir?.trim() || homedir();
  const env = options?.env ?? process.env;
  const platform = options?.platform ?? process.platform;

  switch (id) {
    case "omp": {
      const explicitAgentDir = env["PI_CODING_AGENT_DIR"]?.trim();
      if (explicitAgentDir) {
        return join(explicitAgentDir, "mcp.json");
      }
      const configRoot = env["PI_CONFIG_DIR"]?.trim() || join(home, ".omp");
      const profile = (env["OMP_PROFILE"] ?? env["PI_PROFILE"])?.trim();
      return profile
        ? join(configRoot, "profiles", profile, "agent", "mcp.json")
        : join(configRoot, "agent", "mcp.json");
    }
    case "codex":
      return join(env["CODEX_HOME"]?.trim() || join(home, ".codex"), "config.toml");
    case "claude-code":
      return join(home, ".claude.json");
    case "claude-desktop":
      if (platform === "darwin") {
        return join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json");
      }
      if (platform === "win32") {
        const appData = env["APPDATA"]?.trim() || join(home, "AppData", "Roaming");
        return join(appData, "Claude", "claude_desktop_config.json");
      }
      return join(
        env["XDG_CONFIG_HOME"]?.trim() || join(home, ".config"),
        "Claude",
        "claude_desktop_config.json",
      );
    case "cursor":
      return join(home, ".cursor", "mcp.json");
    case "gemini-cli":
      return join(home, ".gemini", "settings.json");
    case "antigravity":
      return join(home, ".gemini", "antigravity", "mcp_config.json");
    default:
      return assertNever(id);
  }
}

export function buildStdioCommandEntry(options?: ClientPathOptions): {
  readonly command: string;
  readonly args: readonly string[];
} {
  const bunPath = options?.bunPath?.trim() || Bun.which("bun") || process.execPath;
  const root = resolve(options?.projectRoot ?? DEFAULT_PROJECT_ROOT);
  const cliPath = join(root, "src", "cli.ts");
  const args = options?.configDir?.trim()
    ? ["run", cliPath, "mcp", "--config-dir", resolve(options.configDir.trim())]
    : ["run", cliPath, "mcp"];
  return { command: bunPath, args };
}

function readJsonObject(configPath: string): {
  readonly obj: Record<string, unknown>;
  readonly raw: string | null;
} {
  if (!existsSync(configPath)) {
    return { obj: {}, raw: null };
  }
  const raw = readFileSync(configPath, "utf8");
  const trimmed = raw.trim();
  if (!trimmed) {
    return { obj: {}, raw };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new ModuConfigError(
      `Invalid JSON in ${configPath}: ${err instanceof Error ? err.message : String(err)}`,
      { configPath, cause: err },
    );
  }
  if (!isRecord(parsed)) {
    throw new ModuConfigError(`Root of ${configPath} must be a JSON object.`, { configPath });
  }
  return { obj: { ...parsed }, raw };
}

export function detectMcpClients(options?: ClientPathOptions): readonly McpClientStatus[] {
  return MCP_CLIENT_IDS.map((id) => {
    const configPath = getClientConfigPath(id, options);
    const configExists = existsSync(configPath);
    let registered = false;
    if (configExists) {
      if (id === "codex") {
        registered = hasCodexMcpServer(readFileSync(configPath, "utf8"));
      } else {
        try {
          const { obj } = readJsonObject(configPath);
          const servers = obj["mcpServers"];
          registered = isRecord(servers) && isRecord(servers["modutomation"]);
        } catch (err) {
          if (!(err instanceof ModuConfigError)) {
            throw err;
          }
          registered = false;
        }
      }
    }
    return { id, label: getMcpClientLabel(id), configPath, configExists, registered };
  });
}

export function connectMcpClient(
  id: McpClientId,
  options?: ClientPathOptions,
): {
  readonly id: McpClientId;
  readonly configPath: string;
  readonly backupPath?: string | undefined;
} {
  const configPath = getClientConfigPath(id, options);
  const entry = buildStdioCommandEntry(options);

  if (id === "codex") {
    const existing = existsSync(configPath) ? readFileSync(configPath, "utf8") : "";
    let backupPath: string | undefined;
    if (existing) {
      backupPath = `${configPath}.modutomation.bak`;
      writeFileSync(backupPath, existing, { encoding: "utf8", mode: 0o600 });
    }
    const updated = upsertCodexMcpServer(existing, entry);
    atomicWriteText(configPath, updated, 0o600);
    return { id, configPath, ...(backupPath ? { backupPath } : {}) };
  }

  const { obj, raw } = readJsonObject(configPath);
  const existingServers = obj["mcpServers"];
  if (existingServers !== undefined && !isRecord(existingServers)) {
    throw new ModuConfigError(`mcpServers field in ${configPath} is not a JSON object.`, {
      configPath,
    });
  }
  let backupPath: string | undefined;
  if (raw !== null) {
    backupPath = `${configPath}.modutomation.bak`;
    writeFileSync(backupPath, raw, { encoding: "utf8", mode: 0o600 });
  }
  const serverEntry =
    id === "omp"
      ? { type: "stdio", command: entry.command, args: [...entry.args] }
      : { command: entry.command, args: [...entry.args] };

  obj["mcpServers"] = {
    ...(isRecord(existingServers) ? existingServers : {}),
    modutomation: serverEntry,
  };
  atomicWriteText(configPath, `${JSON.stringify(obj, null, 2)}\n`, 0o600);

  if (id === "omp") {
    installOmpAssets(configPath, options?.homeDir);
  }
  return { id, configPath, ...(backupPath ? { backupPath } : {}) };
}

export function disconnectMcpClient(
  id: McpClientId,
  options?: ClientPathOptions,
): { readonly id: McpClientId; readonly configPath: string; readonly removed: boolean } {
  const configPath = getClientConfigPath(id, options);
  if (!existsSync(configPath)) {
    return { id, configPath, removed: false };
  }

  if (id === "codex") {
    const raw = readFileSync(configPath, "utf8");
    const res = removeCodexMcpServer(raw);
    if (res.removed) {
      atomicWriteText(configPath, res.content, 0o600);
    }
    return { id, configPath, removed: res.removed };
  }

  const { obj } = readJsonObject(configPath);
  const servers = obj["mcpServers"];
  if (!isRecord(servers) || !Object.prototype.hasOwnProperty.call(servers, "modutomation")) {
    return { id, configPath, removed: false };
  }
  const nextServers = { ...servers };
  delete nextServers["modutomation"];
  obj["mcpServers"] = nextServers;
  atomicWriteText(configPath, `${JSON.stringify(obj, null, 2)}\n`, 0o600);

  if (id === "omp") {
    removeOmpAssets(configPath, options?.homeDir);
  }
  return { id, configPath, removed: true };
}
