import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  binDir = join(tempDir, "bin");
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

  it("installs and uninstalls executable modu shims cleanly", () => {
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
      expect(existsSync(join(binDir, "modu"))).toBe(true);
      expect(existsSync(join(binDir, "modutomation"))).toBe(true);

      outChunks.length = 0;
      runInstallCliCommand(["--bin-dir", binDir, "--uninstall", "--json"]);
      const removed = InstallSchema.parse(JSON.parse(outChunks.join("")));
      expect(removed.action).toBe("uninstalled");
      expect(existsSync(join(binDir, "modu"))).toBe(false);
    } finally {
      process.stdout.write = origWrite;
    }
  });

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
    const helpRes = Bun.spawnSync(["bun", "src/cli.ts"], {
      cwd: "/Users/r3m0r5e/CodeProjects/Modutomation",
      stdin: new Uint8Array(),
    });
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.stdout.toString()).toContain("Usage:");

    const keyRes = Bun.spawnSync(
      ["bun", "src/cli.ts", "--config-dir", tempDir, "auth", "init-key", "--json"],
      { cwd: "/Users/r3m0r5e/CodeProjects/Modutomation" },
    );
    expect(keyRes.exitCode).toBe(0);
    expect(existsSync(join(tempDir, "owner.key"))).toBe(true);

    const badFileRes = Bun.spawnSync(
      [
        "bun",
        "src/cli.ts",
        "--config-dir",
        tempDir,
        "ask",
        "-f",
        "/no/such/file.txt",
        "--json",
        "hi",
      ],
      { cwd: "/Users/r3m0r5e/CodeProjects/Modutomation" },
    );
    expect(badFileRes.exitCode).toBe(EXIT_CODE.USAGE);
  });
});
