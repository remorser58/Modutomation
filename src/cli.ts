#!/usr/bin/env bun
import { parseArgs } from "node:util";
import { ModuError } from "./core/errors.ts";
import { createGatewayApp } from "./gateway/app.ts";
import { MODUTOMATION_VERSION } from "./index.ts";
import { runStdioMcpServer } from "./mcp/stdio.ts";
import { createModuRuntime } from "./runtime.ts";
import {
  runChatCommand,
  runCompareCommand,
  runTrendCommand,
  runTtsCommand,
} from "./cli/commands-chat.ts";
import { runAuthCommand, runConnectCommand, runDoctorCommand } from "./cli/commands-ops.ts";
import { runSessionCommand } from "./cli/commands-session.ts";

function printHelp(): void {
  process.stdout
    .write(`Modutomation v${MODUTOMATION_VERSION} - 모두의 AI 통합 2api, MCP, 하네스 세션 브리지

Usage:
  modu "<prompt>"                      질문 실행 (세션 + 하네스 자동 기록)
  modu chat [opts] "<prompt>"          상세 옵션으로 대화 (--model, --session, -c, --mode, --harness)
  modu serve [--host H] [--port P]     OpenAI 호환 2api 게이트웨이 + Web Studio + /mcp 시작
  modu mcp                             stdio MCP 서버 실행
  modu connect <client|all|status|remove>  MCP 클라이언트 자동 등록 (omp, codex, claude-code 등)
  modu auth <status|import-curl|clear> 프로바이더 인증/쿠키 관리
  modu session <list|show|branch|compact|search|import|harness-status>
  modu compare "<prompt>"              3사 병렬 응답 비교
  modu tts "<text>" [-v mina] [-o out.mp3]
  modu trend [--json]                  다음 실시간 트렌드
  modu doctor                          환경, DB, 하네스, MCP 클라이언트 진단

Global option:
  --config-dir <path>                  설정 및 SQLite DB 디렉터리 지정
`);
}

function stripGlobalFlags(argv: readonly string[]): {
  readonly configDir?: string | undefined;
  readonly rest: string[];
} {
  const rest: string[] = [];
  let configDir: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === undefined) {
      continue;
    }
    if (token === "--config-dir") {
      configDir = argv[i + 1];
      i += 1;
      continue;
    }
    if (token.startsWith("--config-dir=")) {
      configDir = token.slice("--config-dir=".length);
      continue;
    }
    rest.push(token);
  }
  return { configDir, rest };
}

async function runServeCommand(
  configDir: string | undefined,
  argv: readonly string[],
): Promise<void> {
  const runtime = createModuRuntime({ configDir });
  const parsed = parseArgs({
    args: [...argv],
    options: {
      host: { type: "string", default: runtime.config.host },
      port: { type: "string", default: String(runtime.config.port) },
    },
    allowPositionals: true,
    strict: false,
  });
  const host = typeof parsed.values.host === "string" ? parsed.values.host : runtime.config.host;
  const port =
    Number(typeof parsed.values.port === "string" ? parsed.values.port : runtime.config.port) ||
    8790;
  const app = createGatewayApp(runtime);
  const server = Bun.serve({ hostname: host, port, fetch: app.fetch });

  process.stderr.write(`Modutomation Studio: http://${server.hostname}:${server.port}/\n`);
  process.stderr.write(`OpenAI 2api BaseURL: http://${server.hostname}:${server.port}/v1\n`);
  process.stderr.write(`Streamable HTTP MCP: http://${server.hostname}:${server.port}/mcp\n`);

  await new Promise<void>((resolveStop) => {
    const shutdown = (): void => {
      void server.stop(true);
      runtime.close();
      resolveStop();
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });
}

async function main(): Promise<number> {
  const { configDir, rest } = stripGlobalFlags(Bun.argv.slice(2));
  const cmd = rest[0];

  if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
    printHelp();
    return 0;
  }
  if (cmd === "-v" || cmd === "--version") {
    process.stdout.write(`${MODUTOMATION_VERSION}\n`);
    return 0;
  }

  if (cmd === "serve") {
    await runServeCommand(configDir, rest.slice(1));
    return 0;
  }

  const runtime = createModuRuntime({ configDir });
  if (cmd === "mcp") {
    await runStdioMcpServer(runtime);
    return 0;
  }

  try {
    switch (cmd) {
      case "chat":
        await runChatCommand(runtime, rest.slice(1));
        break;
      case "compare":
        await runCompareCommand(runtime, rest.slice(1));
        break;
      case "tts":
        await runTtsCommand(runtime, rest.slice(1));
        break;
      case "trend":
        await runTrendCommand(runtime, rest.slice(1));
        break;
      case "session":
        runSessionCommand(runtime, rest.slice(1));
        break;
      case "auth":
        await runAuthCommand(runtime, rest.slice(1));
        break;
      case "connect":
        runConnectCommand(runtime, rest.slice(1));
        break;
      case "doctor":
        runDoctorCommand(runtime);
        break;
      default:
        await runChatCommand(runtime, rest);
        break;
    }
    return 0;
  } finally {
    runtime.close();
  }
}

if (import.meta.main) {
  try {
    const code = await main();
    process.exitCode = code;
  } catch (err) {
    // no-excuse-ok: catch (top-level CLI error boundary)
    const msg =
      err instanceof ModuError
        ? `[${err.code}] ${err.message}`
        : err instanceof Error
          ? err.message
          : String(err);
    process.stderr.write(`Error: ${msg}\n`);
    process.exitCode = 1;
  }
}
