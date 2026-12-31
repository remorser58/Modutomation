import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { z } from "zod";
import { runInstallCliCommand, runStatusCommand } from "../src/cli/commands-2cli.ts";
import { runChatCommand } from "../src/cli/commands-chat.ts";
import { EXIT_CODE, classifyExitCode } from "../src/cli/exit-codes.ts";
import { composePromptInput } from "../src/cli/input.ts";
import { runReplCommand } from "../src/cli/repl.ts";
import { ModuAuthError, ModuProviderError, ModuValidationError } from "../src/core/errors.ts";
import { createModuRuntime, type ModuRuntime } from "../src/runtime.ts";

const InstallSchema = z.object({
  ok: z.literal(true),
  action: z.string(),
  files: z.array(z.string()),
});

const StatusSchema = z.object({
  ok: z.literal(true),
  service: z.literal("modutomation"),
  providers: z.array(z.object({ id: z.string(), state: z.string() })),
});

const AskSchema = z.object({
  ok: z.literal(true),
  provider: z.literal("adot"),
  text: z.string(),
  fallback_used: z.boolean(),
});

let upstream: ReturnType<typeof Bun.serve>;
let runtime: ModuRuntime;
let tempDir = "";
let binDir = "";
let sampleFile = "";

beforeAll(() => {
  tempDir = mkdtempSync(join(tmpdir(), "modu-2cli-test-"));
  binDir = join(tempDir, "한글 공간 % & ^ bin");
  sampleFile = join(tempDir, "note.txt");
  writeFileSync(sampleFile, "샘플 파일 내용\n", "utf8");

  upstream = Bun.serve({
    port: 0,
    fetch(req): Response {
      const url = new URL(req.url);
      if (url.pathname === "/eeum/moai") {
        return new Response("ok", {
          headers: { "Set-Cookie": "__Host-ai_sid=s1; Path=/; HttpOnly" },
        });
      }
      if (url.pathname === "/adot/api/me") {
        return Response.json({ authenticated: false, anonymous: true });
      }
      if (url.pathname === "/adot/api/v1/conversations") {
        return Response.json({ id: "cli-adot-1" });
      }
      if (url.pathname === "/adot/api/v1/events") {
        const enc = new TextEncoder();
        return new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(
                enc.encode(
                  'event: block.delta\ndata: {"delta":{"content":[{"type":"text","text":"CLI답변"}]}}\n\n',
                ),
              );
              c.close();
            },
          }),
          { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8" } },
        );
      }
      return new Response("not found", { status: 404 });
    },
  });

  const base = `http://127.0.0.1:${upstream.port}`;
  runtime = createModuRuntime({
    configDir: tempDir,
    adotBaseUrl: `${base}/adot`,
    eeumBaseUrl: `${base}/eeum`,
    sleepFn: async () => {},
  });
});

afterAll(() => {
  runtime.close();
  void upstream.stop(true);
  rmSync(tempDir, { recursive: true, force: true });
});

describe("Modutomation 2cli (CLI-Anything)", () => {
  it("composes positional prompts with stdin and -f file attachments, and classifies semantic exit codes", () => {
    const combined = composePromptInput({
      positionals: ["요약해줘"],
      files: [sampleFile],
      readStdin: () => "git diff content",
      isStdinTty: false,
    });
    expect(combined).toContain("<file path=");
    expect(combined).toContain("샘플 파일 내용");
    expect(combined).toContain("<stdin>\ngit diff content\n</stdin>");
    expect(combined).toContain("요약해줘");

    expect(classifyExitCode(new ModuValidationError("bad arg"))).toBe(EXIT_CODE.USAGE);
    expect(
      classifyExitCode(
        new ModuAuthError({ provider: "talktalk", message: "auth", guidance: "curl" }),
      ),
    ).toBe(EXIT_CODE.AUTH);
    expect(
      classifyExitCode(
        new ModuProviderError({
          provider: "eeum",
          status: 429,
          isQuotaExceeded: true,
          message: "limit",
        }),
      ),
    ).toBe(EXIT_CODE.QUOTA);
    expect(classifyExitCode(new Error("boom"))).toBe(EXIT_CODE.ERROR);
  });

  it("installs and reinstalls both commands, runs help and status from each shell, protects foreign files and uninstalls", () => {
    const outChunks: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk: string | Uint8Array): boolean => {
      outChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    };
    try {
      runInstallCliCommand(["--bin-dir", binDir, "--json"]);
      const installed = InstallSchema.parse(JSON.parse(outChunks.join("")));
      expect(installed.action).toBe("installed");
      const windows = process.platform === "win32";
      const names = ["modu", "modutomation"];
      const targets = names.map((name) => join(binDir, windows ? name + ".cmd" : name));
      expect(installed.files).toEqual(targets);
      for (const file of targets) expect(existsSync(file)).toBe(true);
      runInstallCliCommand(["--bin-dir", binDir, "--json"]);
      const configDir = join(tempDir, "설정 & 테스트 ^ %TEMP%");
      const cwd = join(tempDir, "한글 공간 %TEMP% & ^ bin");
      if (windows) {
        const rejected = Bun.spawnSync([
          process.execPath,
          "src/cli.ts",
          "install-cli",
          "--bin-dir",
          cwd,
        ]);
        expect(rejected.exitCode).toBe(EXIT_CODE.USAGE);
        expect(existsSync(cwd)).toBe(false);
      }
      mkdirSync(cwd);
      if (windows) {
        writeFileSync(join(cwd, "bun.exe"), "untrusted");
        writeFileSync(join(cwd, "bun.cmd"), "@exit /b 1");
      }
      const env = {
        ...process.env,
        PATH: [binDir, process.env["PATH"]].join(delimiter),
        MODUTOMATION_CONFIG_DIR: configDir,
      };
      const shells = windows ? ["cmd.exe", "powershell.exe", "pwsh.exe"] : ["sh"];
      for (const shell of shells) {
        for (const name of names) {
          const command = name === "modu" ? name + " --help" : name + " status --json";
          const args =
            shell === "sh"
              ? ["-c", command]
              : shell === "cmd.exe"
                ? ["/d", "/c", command]
                : [
                    "-NoProfile",
                    "-NonInteractive",
                    "-Command",
                    "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); " +
                      command +
                      "; exit $LASTEXITCODE",
                  ];
          const result = Bun.spawnSync([shell, ...args], { cwd, env });
          expect(result.exitCode, shell + " " + result.stderr.toString()).toBe(0);
          const output = new TextDecoder("utf-8", { fatal: true }).decode(result.stdout);
          if (name === "modu") expect(output).toMatch(/[가-힣]/);
          else
            expect(JSON.parse(output)).toMatchObject({
              ok: true,
              service: "modutomation",
              configDir,
            });
        }
      }
      outChunks.length = 0;
      runInstallCliCommand(["--bin-dir", binDir, "--uninstall", "--json"]);
      const removed = InstallSchema.parse(JSON.parse(outChunks.join("")));
      expect(removed.action).toBe("uninstalled");
      for (const file of targets) expect(existsSync(file)).toBe(false);
      const foreign = join(binDir, windows ? "modutomation.cmd" : "modutomation");
      writeFileSync(foreign, "existing command");
      for (const args of [[], ["--uninstall"]]) {
        expect(() => runInstallCliCommand(["--bin-dir", binDir, ...args])).toThrow(
          ModuValidationError,
        );
        expect(readFileSync(foreign, "utf8")).toBe("existing command");
        expect(existsSync(join(binDir, windows ? "modu.cmd" : "modu"))).toBe(false);
      }
    } finally {
      process.stdout.write = origWrite;
    }
  }, 30000);

  it("handles REPL slash commands and multi-turn queries via injected IO", async () => {
    const inputs = ["/model modu/adot", "/mode quality", "안녕 REPL", "/session", "/exit"];
    const out: string[] = [];
    const err: string[] = [];
    let idx = 0;
    await runReplCommand(runtime, ["--harness", "off"], {
      readLine: async () => inputs[idx++] ?? null,
      writeOut: (t) => out.push(t),
      writeErr: (t) => err.push(t),
    });
    const combinedOut = out.join("");
    expect(combinedOut).toContain("model=modu/adot");
    expect(combinedOut).toContain("mode=quality");
    expect(combinedOut).toContain("CLI답변");
    expect(combinedOut).toMatch(/session=[0-9a-f-]{36}/);
  });

  it("runs ask --json and status --json cleanly in-process without live network calls", async () => {
    const outChunks: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk: string | Uint8Array): boolean => {
      outChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    };
    try {
      await runChatCommand(runtime, [
        "--json",
        "-M",
        "modu/adot",
        "--no-fallback",
        "--harness",
        "off",
        "-f",
        sampleFile,
        "질문입니다",
      ]);
      const asked = AskSchema.parse(JSON.parse(outChunks.join("")));
      expect(asked.provider).toBe("adot");
      expect(asked.text).toBe("CLI답변");
      expect(asked.fallback_used).toBe(false);

      outChunks.length = 0;
      await runStatusCommand(runtime, ["--json"]);
      const st = StatusSchema.parse(JSON.parse(outChunks.join("")));
      expect(st.providers.length).toBe(3);
    } finally {
      process.stdout.write = origWrite;
    }
  });

  it("runs subprocess CLI offline commands (non-TTY help, status --json, auth init-key, bad file exit code 2)", () => {
    const helpRes = Bun.spawnSync([process.execPath, "src/cli.ts"], {
      cwd: join(import.meta.dir, ".."),
      stdin: new Uint8Array(),
    });
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.stdout.toString()).toContain("Usage:");

    const keyRes = Bun.spawnSync(
      [process.execPath, "src/cli.ts", "--config-dir", tempDir, "auth", "init-key", "--json"],
      { cwd: join(import.meta.dir, "..") },
    );
    expect(keyRes.exitCode).toBe(0);
    expect(existsSync(join(tempDir, "owner.key"))).toBe(true);
    const args = [process.execPath, "src/cli.ts", "--config-dir", tempDir];
    writeFileSync(join(tempDir, "owner.key"), "\r\n");
    expect(Bun.spawnSync([...args, "status", "--json"]).exitCode).not.toBe(0);
    expect(Bun.spawnSync([...args, "auth", "init-key", "--force"]).exitCode).toBe(0);
    expect(readFileSync(join(tempDir, "owner.key"), "utf8").trim()).not.toBe("");
    const missing = Bun.spawnSync([...args, "status", "--json"], {
      env: { ...process.env, MODUTOMATION_API_KEY_FILE: join(tempDir, "missing.key") },
    });
    expect(missing.exitCode).not.toBe(0);

    const badFileRes = Bun.spawnSync(
      [
        process.execPath,
        "src/cli.ts",
        "--config-dir",
        tempDir,
        "ask",
        "-f",
        join(tempDir, "missing.txt"),
        "--json",
        "hi",
      ],
      { cwd: join(import.meta.dir, "..") },
    );
    expect(badFileRes.exitCode).toBe(EXIT_CODE.USAGE);
  });
});
