#!/usr/bin/env bun
import { parseCliArgs } from "./cli/args.ts";
import { runCmdCommand, runInstallCliCommand, runStatusCommand } from "./cli/commands-2cli.ts";
import {
  runChatCommand,
  runCompareCommand,
  runTrendCommand,
  runTtsCommand,
} from "./cli/commands-chat.ts";
import {
  runAuthCommand,
  runInitKeyCommand,
  runConnectCommand,
  runDoctorCommand,
} from "./cli/commands-ops.ts";
import { resolveConfigDir } from "./core/config.ts";
import { runSessionCommand } from "./cli/commands-session.ts";
import { classifyExitCode } from "./cli/exit-codes.ts";
import { runReplCommand } from "./cli/repl.ts";
import { ModuError, ModuValidationError } from "./core/errors.ts";
import { createGatewayApp } from "./gateway/app.ts";
import { MODUTOMATION_VERSION } from "./index.ts";
import { runStdioMcpServer } from "./mcp/stdio.ts";
import { createModuRuntime } from "./runtime.ts";

function printHelp(): void {
  process.stdout
    .write(`Modutomation v${MODUTOMATION_VERSION} - 모두의 AI 통합 2api, 2cli, MCP, 하네스 세션 브리지

Usage:
  modu ask [opts] "<prompt>"           원샷 질문 실행 (stdin 파이프, -f 파일첨부, --json 지원)
  modu "<prompt>"                      ask 단축 실행 (세션 + 하네스 자동 기록)
  modu chat [opts] "<prompt>"          ask 별칭
  modu repl [opts]                     대화형 멀티턴 REPL (TTY 단독 실행 시 기본값)
  modu status [--json]                 프로바이더·세션·하네스 상태 요약
  modu cmd [opts] "<intent>"           셸 명령 추천 (자동 실행 없음)
  modu install-cli [--bin-dir D] [--uninstall] [--json]  modu / modutomation 실행 파일 설치·제거
  modu serve [--host H] [--port P]     OpenAI 호환 2api 게이트웨이 + Web Studio + /mcp 시작
  modu mcp                             stdio MCP 서버 실행
  modu connect <client|all|status|remove>  MCP 클라이언트 자동 등록 (omp, codex, claude-code 등)
  modu auth <status|import-curl|clear|init-key> 프로바이더 인증/쿠키/로컬 키 관리
  modu session <list|show|branch|compact|search|import|harness-status>
  modu compare "<prompt>"              3사 병렬 응답 비교
  modu tts "<text>" [-v mina] [-o out.mp3]
  modu trend [--json]                  다음 실시간 트렌드
  modu doctor                          환경, DB, 하네스, MCP 클라이언트 진단

Exit codes:
  0=성공, 1=일반/업스트림 오류, 2=인자/검증 오류, 3=인증 필요, 4=한도/쿨다운, 5=승인/정책 차단

Global option:
  --config-dir <path>                  설정 및 SQLite DB 디렉터리 지정
  --                                   이후 인자는 옵션으로 해석하지 않음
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
    if (token === "--") {
      rest.push(...argv.slice(i));
      break;
    }
    if (token === "--config-dir" || token.startsWith("--config-dir=")) {
      const end = i + (token === "--config-dir" ? 2 : 1);
      configDir = parseCliArgs({
        args: argv.slice(i, end),
        options: { "config-dir": { type: "string" } },
      }).values["config-dir"];
      i = end - 1;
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
  const { values } = parseCliArgs({
    args: argv,
    options: { host: { type: "string" }, port: { type: "string" } },
  });
  const port = values.port === undefined ? undefined : Number(values.port);
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65_535)) {
    throw new ModuValidationError("--port 값은 1~65535 사이의 정수여야 합니다.", { field: "port" });
  }
  const runtime = createModuRuntime({ configDir });
  try {
    const app = createGatewayApp(runtime);
    const server = Bun.serve({
      hostname: values.host?.trim() ?? runtime.config.host,
      port: port ?? runtime.config.port,
      // On Windows this selects SO_EXCLUSIVEADDRUSE, including in a cluster child.
      reusePort: false,
      fetch: app.fetch,
    });
    const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM"];
    if (process.platform === "win32") signals.push("SIGHUP", "SIGBREAK");
    const { promise, resolve: shutdown } = Promise.withResolvers<void>();
    try {
      for (const signal of signals) process.once(signal, shutdown);
      process.stderr.write(`Modutomation Studio: http://${server.hostname}:${server.port}/\n`);
      process.stderr.write(`OpenAI 2api BaseURL: http://${server.hostname}:${server.port}/v1\n`);
      process.stderr.write(`Streamable HTTP MCP: http://${server.hostname}:${server.port}/mcp\n`);
      await promise;
    } finally {
      for (const signal of signals) process.off(signal, shutdown);
      await server.stop(true);
    }
  } finally {
    runtime.close();
  }
}

async function main(argv: readonly string[]): Promise<number> {
  const { configDir, rest } = stripGlobalFlags(argv);
  const cmd = rest[0];

  if (cmd === "-h" || cmd === "--help" || cmd === "help") {
    printHelp();
    return 0;
  }
  if (cmd === undefined && !process.stdin.isTTY) {
    printHelp();
    return 0;
  }
  if (cmd === "-v" || cmd === "--version") {
    process.stdout.write(`${MODUTOMATION_VERSION}\n`);
    return 0;
  }
  if (cmd === "install-cli") {
    runInstallCliCommand(rest.slice(1));
    return 0;
  }
  if (cmd === "serve") {
    await runServeCommand(configDir, rest.slice(1));
    return 0;
  }
  if (cmd === "auth" && rest[1] === "init-key") {
    runInitKeyCommand(resolveConfigDir({ overrideDir: configDir }), rest.slice(2));
    return 0;
  }

  const runtime = createModuRuntime({ configDir });
  if (cmd === "mcp") {
    parseCliArgs({ args: rest.slice(1), options: {} });
    await runStdioMcpServer(runtime);
    return 0;
  }

  try {
    switch (cmd) {
      case undefined:
      case "repl":
        try {
          await runReplCommand(runtime, rest.slice(1));
        } finally {
          process.stdin.pause();
        }
        break;
      case "ask":
      case "chat":
        await runChatCommand(runtime, rest.slice(1));
        break;
      case "cmd":
        await runCmdCommand(runtime, rest.slice(1));
        break;
      case "status":
        await runStatusCommand(runtime, rest.slice(1));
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
        parseCliArgs({ args: rest.slice(1), options: { json: { type: "boolean" } } });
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

export async function runCli(argv: readonly string[]): Promise<void> {
  try {
    const code = await main(argv);
    process.exitCode = code;
  } catch (err) {
    // no-excuse-ok: catch (top-level CLI error boundary)
    const msg =
      err instanceof ModuError
        ? `[${err.code}] ${err.message}`
        : err instanceof Error
          ? err.message
          : String(err);
    const end = argv.indexOf("--");
    const wantsJson = argv.slice(0, end < 0 ? undefined : end).includes("--json");
    if (wantsJson) {
      const errCode = err instanceof ModuError ? err.code : "ERROR";
      process.stderr.write(
        `${JSON.stringify({ ok: false, error: { code: errCode, message: msg } })}\n`,
      );
    } else {
      process.stderr.write(`Error: ${msg}\n`);
    }
    process.exitCode = classifyExitCode(err);
  }
}

if (import.meta.main) await runCli(Bun.argv.slice(2));
