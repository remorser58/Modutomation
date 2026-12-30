import { afterEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { z } from "zod";
import { ModuConfigSchema } from "../src/core/config.ts";
import { asSessionId, newSessionId } from "../src/core/types.ts";
import { importHarnessIntoStore, parseHarnessSessionFile } from "../src/harness/importer.ts";
import { HarnessMirrorService } from "../src/harness/registry.ts";
import { SessionStore } from "../src/session/store.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "modu-harness-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Native Harness Session Writers & Importer", () => {
  it("writes redacted native sessions across OMP, Pi, Senpi, Codex, Claude, and Modu JSONL without altering foreign files", () => {
    const root = makeTempDir();
    const fakeHome = join(root, "home");
    const cfgDir = join(root, "cfg");

    // Pre-create installed harness roots + foreign session files that must never be modified
    const ompForeignDir = join(fakeHome, ".omp", "agent", "sessions", "-tmp-foreign");
    const codexForeignDir = join(fakeHome, ".codex", "sessions", "2026", "12", "14");
    const claudeForeignDir = join(fakeHome, ".claude", "projects", "-tmp-foreign");
    mkdirSync(ompForeignDir, { recursive: true });
    for (const name of [".pi", ".senpi"])
      mkdirSync(join(fakeHome, name, "agent"), { recursive: true });
    mkdirSync(codexForeignDir, { recursive: true });
    mkdirSync(claudeForeignDir, { recursive: true });

    const foreignOmp = join(ompForeignDir, "2026-12-14T00-00-00Z_foreign123.jsonl");
    const foreignCodex = join(codexForeignDir, "rollout-2026-12-14T00-00-00-foreign123.jsonl");
    const foreignClaude = join(claudeForeignDir, "foreign123.jsonl");
    writeFileSync(foreignOmp, '{"type":"session","id":"foreign123"}\n');
    writeFileSync(foreignCodex, '{"type":"session_meta","payload":{"id":"foreign123"}}\n');
    writeFileSync(foreignClaude, '{"type":"user","sessionId":"foreign123"}\n');

    const store = new SessionStore(join(cfgDir, "modutomation.sqlite"));
    const cfg = ModuConfigSchema.parse({
      harnessTargets: ["auto"],
      harnessMirrorMode: "native",
    });
    const mirror = new HarnessMirrorService({
      store,
      config: cfg,
      pathOptions: { configDir: cfgDir, mirrorMode: "native", homeDir: fakeHome, env: {} },
    });

    const sid = newSessionId();
    const cwd = join(realpathSync.native(tmpdir()), "한글 프로젝트", "작업_폴더.local");
    mkdirSync(cwd, { recursive: true });
    const session = store.createSession({ id: sid, title: "하네스 테스트", cwd });
    const usage = { inputTokens: 120, outputTokens: 80, totalTokens: 200 };

    const first: Parameters<typeof mirror.mirrorTurn>[0] = {
      sessionId: session.id,
      title: session.title,
      cwd: session.cwd,
      seq: 2,
      userText: "API 키는 sk-ant-secret012345678901234567890123456789 입니다",
      assistantText: "서울 날씨는 맑음입니다",
      provider: "adot",
      model: "skt/adot-all",
      usage,
      sources: [{ title: "날씨", url: "https://weather.example.com" }],
      contextStrategy: "fresh",
      latencyMs: 110,
      fallbackUsed: false,
      timestampIso: "2026-12-15T04:30:00.000Z",
    };
    const res1 = mirror.mirrorTurn(first);

    const byTarget = new Map(res1.map((r) => [r.target, r]));
    expect(byTarget.get("omp")?.ok).toBe(true);
    expect(byTarget.get("codex")?.ok).toBe(true);
    expect(byTarget.get("claude")?.ok).toBe(true);
    expect(byTarget.get("modu-jsonl")?.ok).toBe(true);
    const ompPath = byTarget.get("omp")?.filePath ?? "";
    expect(basename(dirname(ompPath))).toBe("-tmp-한글 프로젝트-작업_폴더.local");
    for (const target of ["pi", "senpi"] as const) {
      const folder = basename(dirname(byTarget.get(target)?.filePath ?? ""));
      expect(folder).toStartWith("--");
      expect(folder).toEndWith("-한글 프로젝트-작업_폴더.local--");
      expect(folder).not.toContain(":");
    }
    const ids = readFileSync(ompPath, "utf8")
      .trim()
      .split(/\r?\n/)
      .slice(1)
      .map((line) => z.object({ id: z.string() }).parse(JSON.parse(line)).id);
    expect(new Set(ids).size).toBe(3);
    expect(basename(dirname(byTarget.get("claude")?.filePath ?? ""))).toBe(
      resolve(cwd)
        .normalize("NFC")
        .replace(/[^a-zA-Z0-9]/g, "-"),
    );
    const date = new Date("2026-12-15T04:30:00.000Z");
    expect(dirname(byTarget.get("codex")?.filePath ?? "")).toBe(
      join(
        fakeHome,
        ".codex",
        "sessions",
        String(date.getFullYear()),
        String(date.getMonth() + 1).padStart(2, "0"),
        String(date.getDate()).padStart(2, "0"),
      ),
    );

    // Append turn 2 to verify link reuse + incremental ordinals
    mirror.mirrorTurn({
      sessionId: session.id,
      title: session.title,
      cwd: session.cwd,
      seq: 4,
      userText: "두 번째 질문",
      assistantText: "두 번째 응답",
      provider: "eeum",
      model: "daum/eeumcube",
      usage,
      sources: [],
      contextStrategy: "rehydrate",
      latencyMs: 90,
      fallbackUsed: true,
      timestampIso: "2026-12-15T04:31:00.000Z",
    });

    // Foreign files stayed untouched
    expect(readFileSync(foreignOmp, "utf8")).toBe('{"type":"session","id":"foreign123"}\n');
    expect(readFileSync(foreignCodex, "utf8")).toBe(
      '{"type":"session_meta","payload":{"id":"foreign123"}}\n',
    );
    expect(readFileSync(foreignClaude, "utf8")).toBe('{"type":"user","sessionId":"foreign123"}\n');

    // Secret Shield masked API key across every generated file and importer recovers both turns
    for (const target of ["omp", "pi", "senpi", "codex", "claude", "modu-jsonl"] as const) {
      const path = byTarget.get(target)?.filePath ?? "";
      expect(existsSync(path)).toBe(true);
      const raw = readFileSync(path, "utf8");
      expect(raw).not.toContain("secret012345678901234567890123456789");
      expect(raw).toContain("[Anthropic key hidden]");

      const parsed = parseHarnessSessionFile(target, path);
      expect(parsed.sourceId).toBe(session.id);
      expect(parsed.turns[0]?.content).toContain("[Anthropic key hidden]");
      expect(parsed.turns.length).toBe(4);
      expect(parsed.turns[1]?.content).toBe("서울 날씨는 맑음입니다");
      expect(parsed.turns[2]?.content).toBe("두 번째 질문");

      const imported = importHarnessIntoStore({ store, parsed });
      expect(store.listTurns(imported.id).length).toBe(4);
    }

    // An explicitly provided external reader can verify the isolated fixtures too.
    const finderPath = process.env["MODUTOMATION_SESSION_FINDER"];
    if (finderPath) {
      const proc = Bun.spawnSync({
        cmd: [
          process.platform === "win32" ? "python" : "python3",
          "-B",
          finderPath,
          "list",
          "--platform",
          "oh-my-pi",
          "--platform",
          "codex",
          "--platform",
          "claude",
          "--limit",
          "20",
        ],
        env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, PYTHONUTF8: "1" },
      });
      expect(proc.exitCode).toBe(0);
      const FinderSchema = z.object({
        results: z.array(
          z.object({
            platform: z.string(),
            id: z.string(),
            first_user_message: z.string(),
          }),
        ),
      });
      const out = FinderSchema.parse(JSON.parse(new TextDecoder().decode(proc.stdout)));
      const matched = out.results.filter((r) => r.id === sid);
      const discoveredPlatforms = matched.map((m) => m.platform).sort();
      expect(discoveredPlatforms).toEqual(["claude", "codex", "oh-my-pi"]);
      for (const m of matched) {
        expect(m.first_user_message).toContain("[Anthropic key hidden]");
      }
    }

    const escaped = asSessionId("../other");
    store.createSession({ id: escaped, cwd });
    const [result] = mirror.mirrorTurn({
      ...first,
      sessionId: escaped,
      targetsOverride: ["modu-jsonl"],
    });
    expect(result?.ok).toBe(true);
    const transcript = result?.filePath ?? "";
    expect(dirname(transcript)).toBe(join(cfgDir, "sessions"));
    expect(parseHarnessSessionFile("modu-jsonl", transcript).sourceId).toBe(escaped);
    store.close();
  });
});
