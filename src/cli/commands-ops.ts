import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { extractCookieFromCurl, getAuthGuide } from "../auth/curl-import.ts";
import { atomicWriteText, checkPrivateFile } from "../core/private-fs.ts";
import { ModuValidationError } from "../core/errors.ts";
import { PROVIDER_IDS, type ProviderId } from "../core/types.ts";
import {
  connectMcpClient,
  detectMcpClients,
  disconnectMcpClient,
  isMcpClientId,
  MCP_CLIENT_IDS,
} from "../mcp/clients.ts";
import type { ModuRuntime } from "../runtime.ts";
import { parseCliArgs } from "./args.ts";

function parseProvider(raw?: string): ProviderId {
  const found = PROVIDER_IDS.find((p) => p === raw?.trim().toLowerCase());
  if (!found) {
    throw new ModuValidationError(
      `지원하지 않는 프로바이더입니다: ${raw ?? ""} (adot|eeum|talktalk)`,
      {
        field: "provider",
      },
    );
  }
  return found;
}

export async function runAuthCommand(runtime: ModuRuntime, argv: readonly string[]): Promise<void> {
  const sub = argv[0] ?? "status";
  const rest = argv.slice(1);

  if (sub === "status") {
    const statuses = await runtime.router.getAllAuthStatuses();
    process.stdout.write(`${JSON.stringify({ providers: statuses }, null, 2)}\n`);
    return;
  }

  if (sub === "clear") {
    const prov = parseProvider(rest[0]);
    runtime.router.getProvider(prov).clearSession();
    runtime.breaker.clearCooldown(prov);
    process.stdout.write(`Cleared session for ${prov}\n`);
    return;
  }

  if (sub === "import-curl") {
    const parsed = parseArgs({
      args: [...rest],
      options: { raw: { type: "string" }, stdin: { type: "boolean", default: false } },
      allowPositionals: true,
      strict: false,
    });
    const prov = parseProvider(parsed.positionals[0]);
    let rawText = typeof parsed.values.raw === "string" ? parsed.values.raw : "";
    if (!rawText && parsed.values.stdin) {
      rawText = readFileSync(0, "utf8");
    }
    const cookieVal = extractCookieFromCurl(rawText) || rawText.trim();
    if (!cookieVal) {
      throw new ModuValidationError(`쿠키를 추출할 수 없습니다.\n${getAuthGuide(prov)}`, {
        field: "raw",
      });
    }
    runtime.router.getProvider(prov).setCookieHeader(cookieVal);
    runtime.breaker.clearCooldown(prov);
    process.stdout.write(`Imported cookie for ${prov}\n`);
    return;
  }

  throw new ModuValidationError(
    `알 수 없는 auth 명령입니다: ${sub} (status|import-curl|clear|init-key)`,
    {
      field: "subcommand",
    },
  );
}

// Key repair must also work when the configured key prevents the runtime from starting.
export function runInitKeyCommand(configDir: string, argv: readonly string[]): void {
  const parsed = parseCliArgs({
    args: argv,
    options: {
      force: { type: "boolean", default: false },
      show: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
  });
  const keyPath = join(configDir, "owner.key");
  checkPrivateFile(keyPath);
  let created = false;
  let token = "";
  if (existsSync(keyPath) && !parsed.values.force) {
    token = readFileSync(keyPath, "utf8").trim();
    if (!token) {
      throw new ModuValidationError(
        `기존 키 파일이 비어 있습니다: ${keyPath}\n다시 생성하려면 modu auth init-key --force를 실행하세요.`,
        { field: "owner.key" },
      );
    }
  } else {
    token = randomBytes(32).toString("base64url");
    atomicWriteText(keyPath, `${token}\n`, 0o600);
    created = true;
  }
  const output = parsed.values.show ? { keyPath, created, key: token } : { keyPath, created };
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
}

export function runConnectCommand(runtime: ModuRuntime, argv: readonly string[]): void {
  const { positionals } = parseCliArgs({
    args: argv,
    options: {},
    positionals: argv[0] === "remove" ? 2 : 1,
  });
  const [target = "status", arg2] = positionals;
  const opts = { configDir: runtime.configDir };

  if (target === "status") {
    const clients = detectMcpClients(opts);
    for (const c of clients) {
      const state = c.registered ? "connected" : c.configExists ? "available" : "not-found";
      process.stdout.write(
        `${c.id.padEnd(15, " ")} | ${state.padEnd(10, " ")} | ${c.configPath}\n`,
      );
    }
    return;
  }

  if (target === "remove") {
    if (!arg2 || !isMcpClientId(arg2)) {
      throw new ModuValidationError(`대상 클라이언트를 지정하세요: ${MCP_CLIENT_IDS.join(", ")}`, {
        field: "client",
      });
    }
    const res = disconnectMcpClient(arg2, opts);
    process.stdout.write(
      res.removed
        ? `Removed ${res.id} from ${res.configPath}\n`
        : `Not registered in ${res.configPath}\n`,
    );
    return;
  }

  if (target === "all") {
    for (const id of MCP_CLIENT_IDS) {
      const res = connectMcpClient(id, opts);
      process.stdout.write(`Connected ${res.id} -> ${res.configPath}\n`);
    }
    return;
  }

  if (!isMcpClientId(target)) {
    throw new ModuValidationError(
      `알 수 없는 MCP 클라이언트입니다: ${target} (가능: status, all, remove, ${MCP_CLIENT_IDS.join(", ")})`,
      { field: "client" },
    );
  }
  const res = connectMcpClient(target, opts);
  process.stdout.write(`Connected ${res.id} -> ${res.configPath}\n`);
}

export function runDoctorCommand(runtime: ModuRuntime): void {
  const dbPath = join(runtime.configDir, "modutomation.sqlite");
  const harness = runtime.harnessMirror.getDetectedStatus();
  const clients = detectMcpClients({ configDir: runtime.configDir });
  const report = {
    bunVersion: Bun.version,
    configDir: runtime.configDir,
    sqliteDbExists: existsSync(dbPath),
    harnesses: harness,
    providers: {
      adotCookies: runtime.adot.hasAuth(),
      eeumCookies: runtime.eeum.hasAuth(),
      talktalkCookies: runtime.talktalk.hasAuth(),
    },
    mcpClients: clients.map((c) => ({
      id: c.id,
      configExists: c.configExists,
      registered: c.registered,
    })),
  };
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}
