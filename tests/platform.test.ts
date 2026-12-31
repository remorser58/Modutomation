import { expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, saveConfig } from "../src/core/config.ts";
import { ModuConfigError } from "../src/core/errors.ts";
import { CookieJar } from "../src/http/cookie-jar.ts";
import { resolveMneMopiWriter, writeMneMopiTurn } from "../src/session/mnemopi.ts";
import { SessionStore } from "../src/session/store.ts";

const windows = process.platform === "win32";

it("isolates memory by default and delivers UTF-8 over stdin to a trusted writer", () => {
  expect(resolveMneMopiWriter()).toEqual({ kind: "disabled" });
  const homeDir = mkdtempSync(join(tmpdir(), "모듀 & ^ %TEMP% "));
  try {
    const bin = join(homeDir, ".local", "bin");
    mkdirSync(bin, { recursive: true });
    const target = join(bin, windows ? "omation-memory.ts" : "omation-memory");
    const output = join(homeDir, "turn.json");
    writeFileSync(
      target,
      "#!/usr/bin/env bun\nawait Bun.write(" +
        JSON.stringify(output) +
        ",await Bun.stdin.text());\n",
      { mode: 0o700 },
    );
    const options = { homeDir, env: {} };
    expect(resolveMneMopiWriter(options)).toEqual({ kind: "ready", path: target });
    const payload = {
      bot: "modu",
      user: "질문",
      assistant: "응답",
      id: crypto.randomUUID(),
      cwd: homeDir,
    };
    writeMneMopiTurn(payload, options);
    expect(JSON.parse(readFileSync(output, "utf8"))).toEqual(payload);
    if (windows) {
      const batch = join(bin, "omation-memory.cmd");
      writeFileSync(batch, '@"%MODU_TEST_BUN%" "%~dp0omation-memory.ts"\r\n', "ascii");
      writeFileSync(join(homeDir, "cmd.exe"), "untrusted");
      const next = { ...payload, id: crypto.randomUUID() };
      const result = Bun.spawnSync(
        [process.execPath, join(import.meta.dir, "../src/session/windows-writer.ts"), batch],
        {
          cwd: homeDir,
          env: { ...process.env, ComSpec: "cmd.exe", MODU_TEST_BUN: process.execPath },
          stdin: Buffer.from(JSON.stringify(next)),
          timeout: 5000,
        },
      );
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      expect(JSON.parse(readFileSync(output, "utf8"))).toEqual(next);

      // The detached descendant outlives its parent unless the supervisor closes a Windows job.
      const pidFile = join(homeDir, "child.pid");
      writeFileSync(
        target,
        `
        const child=Bun.spawn(["powershell.exe","-NoProfile","-NonInteractive","-Command","[Threading.ManualResetEvent]::new($false).WaitOne(15000)"],{detached:true,stdio:["ignore","ignore","ignore"]});
        await Bun.write(${JSON.stringify(pidFile)},String(child.pid));
        child.unref();
      `,
      );
      writeMneMopiTurn(payload, options);
      const pid = Number(readFileSync(pidFile, "utf8"));
      expect(pid).toBeGreaterThan(0);
      const stopped = Bun.spawnSync([
        "powershell.exe",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "try { $p=[Diagnostics.Process]::GetProcessById(" +
          pid +
          "); if (!$p.WaitForExit(3000)) { exit 1 } } catch [ArgumentException] { exit 0 }",
      ]);
      expect(stopped.exitCode, stopped.stderr.toString()).toBe(0);
    }
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
}, 15000);

it("atomically replaces private settings and rejects shared Windows directories and junctions", () => {
  const root = mkdtempSync(join(tmpdir(), "modu-state-"));
  try {
    const dir = join(root, "한글 설정");
    saveConfig(dir, { apiKey: crypto.randomUUID() });
    const next = crypto.randomUUID();
    saveConfig(dir, { apiKey: next });
    expect(loadConfig(dir).apiKey).toBe(next);
    if (windows) {
      const link = join(root, "redirect");
      symlinkSync(dir, link, "junction");
      expect(() => loadConfig(link)).toThrow(ModuConfigError);
      const init = Bun.spawnSync([
        process.execPath,
        "src/cli.ts",
        "--config-dir",
        dir,
        "auth",
        "init-key",
      ]);
      expect(init.exitCode, init.stderr.toString()).toBe(0);
      const jar = new CookieJar(join(dir, "cookies.json"));
      jar.applySetCookies("https://example.com/", ["token=" + crypto.randomUUID() + "; Secure"]);
      jar.save();
      const db = join(dir, "state.sqlite");
      const store = new SessionStore(db);
      try {
        const result = Bun.spawnSync(
          [
            "powershell.exe",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            [
              "$ErrorActionPreference='Stop'",
              "$user=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
              "$dir=[IO.DirectoryInfo]::new($env:MODU_TEST_FOLDER)",
              "foreach ($item in @($dir)+$dir.GetFiles()) { $acl=$item.GetAccessControl(); $rules=$acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]); if ($rules.Count -ne 1 -or $rules[0].IdentityReference.Value -ne $user) {throw $acl.Sddl} }",
            ].join("; "),
          ],
          { env: { ...process.env, MODU_TEST_FOLDER: dir } },
        );
        expect(result.exitCode, result.stderr.toString()).toBe(0);
      } finally {
        store.close();
      }
      const shared = Bun.spawnSync(["icacls.exe", dir, "/grant", "*S-1-1-0:(OI)(CI)R"]);
      expect(shared.exitCode, shared.stderr.toString()).toBe(0);
      expect(() => loadConfig(dir)).toThrow(ModuConfigError);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 15000);

it("serves authenticated loopback requests exclusively and releases the database and port on Ctrl+C", async () => {
  const configDir = mkdtempSync(join(tmpdir(), "게이트웨이 "));
  const owner = crypto.randomUUID();
  const hostname = "127.0.0.1";
  const reservation = Bun.serve({ hostname, port: 0, fetch: () => new Response() });
  const port = reservation.port;
  await reservation.stop(true);
  if (!port) throw new Error("No TCP port allocated");
  saveConfig(configDir, { host: hostname, port });
  writeFileSync(join(configDir, "owner.key"), owner + "\r\n");
  // AllocConsole resets control handlers. Start Bun after allocating the private console
  // so its real Ctrl+C handler is registered and no event can reach the test runner.
  const command = windows
    ? [
        process.execPath,
        "-e",
        `
    import { dlopen } from "bun:ffi";
    const {symbols}=dlopen("kernel32.dll",{
      FreeConsole:{args:[],returns:"i32"},
      AllocConsole:{args:[],returns:"i32"},
      SetConsoleCtrlHandler:{args:["ptr","i32"],returns:"i32"},
      GenerateConsoleCtrlEvent:{args:["u32","u32"],returns:"i32"}
    });
    symbols.FreeConsole();
    if (!symbols.AllocConsole()) throw new Error("Cannot allocate a private console");
    const gateway=Bun.spawn([process.execPath,"src/cli.ts","serve"],{stdin:"ignore",stdout:"ignore",stderr:"inherit",windowsHide:false});
    if (!symbols.SetConsoleCtrlHandler(null,1)) throw new Error("Cannot shield the console owner");
    process.stdin.once("data",()=>{
      process.stdin.pause();
      if (!symbols.GenerateConsoleCtrlEvent(0,0)) throw new Error("Ctrl+C failed");
    });
    process.exitCode=await gateway.exited;
  `,
      ]
    : [process.execPath, "src/cli.ts", "serve"];
  const child = Bun.spawn(command, {
    cwd: join(import.meta.dir, ".."),
    env: { ...process.env, MODUTOMATION_CONFIG_DIR: configDir },
    stdin: "pipe",
    stderr: "pipe",
    stdout: "ignore",
    timeout: 15000,
  });
  try {
    const reader = child.stderr.getReader();
    const ready = await reader.read();
    const log = new TextDecoder().decode(ready.value);
    expect(log, log).toContain(hostname + ":" + port);
    const base = "http://" + hostname + ":" + port;
    const url = base + "/v1/models";
    expect((await fetch(url)).status).toBe(401);
    const response = await fetch(url, { headers: { Authorization: "Bearer " + owner } });
    expect(response.status).toBe(200);
    expect(await response.json()).toHaveProperty("data");
    expect((await fetch(base + "/dashboard")).headers.get("content-type")).toContain("text/html");
    if (windows) {
      const attempt = Bun.spawnSync([
        "powershell.exe",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        [
          "$s=[Net.Sockets.Socket]::new('InterNetwork','Stream','Tcp')",
          "$s.SetSocketOption('Socket','ReuseAddress',$true)",
          "try { $s.Bind([Net.IPEndPoint]::new([Net.IPAddress]::Loopback," +
            port +
            ")); exit 1 } catch [Net.Sockets.SocketException] { if ($_.Exception.SocketErrorCode -notin 'AccessDenied','AddressAlreadyInUse') { throw } } finally { $s.Dispose() }",
        ].join("; "),
      ]);
      expect(attempt.exitCode, attempt.stderr.toString()).toBe(0);
      await child.stdin.write("interrupt");
      await child.stdin.end();
    } else child.kill("SIGINT");
    expect(await child.exited, log).toBe(0);
    const rebound = Bun.serve({ hostname, port, fetch: () => new Response() });
    await rebound.stop(true);
    const reopened = new SessionStore(join(configDir, "modutomation.sqlite"));
    try {
      expect(reopened.countSessions()).toBe(0);
    } finally {
      reopened.close();
    }
  } finally {
    if (child.exitCode === null) child.kill();
    await child.exited;
    rmSync(configDir, { recursive: true, force: true });
  }
}, 20000);
