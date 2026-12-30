import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { saveConfig } from "../src/core/config.ts";
import { createGatewayApp } from "../src/gateway/app.ts";
import {
  connectMcpClient,
  detectMcpClients,
  disconnectMcpClient,
  getClientConfigPath,
} from "../src/mcp/clients.ts";
import { getOmpAssetPaths } from "../src/mcp/omp-assets.ts";
import { createModuRuntime, type ModuRuntime } from "../src/runtime.ts";

const McpInitSchema = z.object({
  result: z.object({ serverInfo: z.object({ name: z.string() }) }),
});
const McpListSchema = z.object({
  result: z.object({ tools: z.array(z.object({ name: z.string() })) }),
});
const McpCallSchema = z.object({
  result: z.object({ content: z.array(z.object({ text: z.string() })) }),
});
const CursorJsonSchema = z.object({ mcpServers: z.record(z.string(), z.unknown()) });
const OmpJsonSchema = z.object({
  mcpServers: z.object({ modutomation: z.object({ type: z.string() }) }),
});

let upstreamServer: ReturnType<typeof Bun.serve>;
let runtime: ModuRuntime;
let tempDir = "";

beforeAll(() => {
  tempDir = mkdtempSync(join(tmpdir(), "modu-mcp-test-"));
  const cfgDir = join(tempDir, "cfg");
  saveConfig(cfgDir, { harnessTargets: ["modu-jsonl"], harnessMirrorMode: "native" });

  upstreamServer = Bun.serve({
    port: 0,
    fetch(req): Response {
      const url = new URL(req.url);
      if (url.pathname === "/adot/api/me") {
        return Response.json({ authenticated: false, anonymous: true });
      }
      if (url.pathname === "/adot/api/v1/conversations") {
        return Response.json({ id: "mcp-conv-1" });
      }
      if (url.pathname === "/adot/api/v1/events") {
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(
              encoder.encode(
                'event: block.delta\ndata: {"delta":{"content":[{"type":"text","text":"응답 토큰 sk-proj-abcdefghijklmnopqrstuvwxyz123456 완료"}]}}\n\n',
              ),
            );
            c.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }
      return new Response("ok");
    },
  });

  const base = `http://127.0.0.1:${upstreamServer.port}`;
  runtime = createModuRuntime({
    configDir: cfgDir,
    homeDir: join(tempDir, "home"),
    env: {},
    adotBaseUrl: `${base}/adot`,
  });
});

afterAll(() => {
  runtime.close();
  void upstreamServer.stop(true);
  rmSync(tempDir, { recursive: true, force: true });
});

describe("MCP Streamable HTTP & Client Auto-Connect", () => {
  it("handles MCP initialize, tools/list, and tools/call with Secret Shield masking", async () => {
    const app = createGatewayApp(runtime);
    const mcpHeaders = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };

    const initRes = await app.request("http://127.0.0.1/mcp", {
      method: "POST",
      headers: mcpHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "test", version: "1.0" },
        },
      }),
    });
    expect(initRes.status).toBe(200);
    const initJson = McpInitSchema.parse(await initRes.json());
    expect(initJson.result.serverInfo.name).toBe("modutomation");

    const listRes = await app.request("http://127.0.0.1/mcp", {
      method: "POST",
      headers: mcpHeaders,
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    expect(listRes.status).toBe(200);
    const listJson = McpListSchema.parse(await listRes.json());
    const toolNames = listJson.result.tools.map((t) => t.name);
    expect(toolNames).toContain("modu_chat");
    expect(toolNames).toContain("modu_harness_status");
    expect(toolNames).toContain("modu_session_branch");

    const callRes = await app.request("http://127.0.0.1/mcp", {
      method: "POST",
      headers: mcpHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "modu_chat", arguments: { prompt: "테스트" } },
      }),
    });
    expect(callRes.status).toBe(200);
    const callJson = McpCallSchema.parse(await callRes.json());
    const outText = callJson.result.content[0]?.text ?? "";
    expect(outText).toContain("[OpenAI key hidden]");
    expect(outText).not.toContain("abcdefghijklmnopqrstuvwxyz");
  });

  it("registers and disconnects OMP (with agent/skill), Codex TOML, and JSON MCP clients cleanly", () => {
    const fakeHome = join(tempDir, "connect-home");
    const opts = {
      homeDir: fakeHome,
      env: {},
      configDir: join(tempDir, "한글 & % ^ 설정"),
    };

    const codexPath = getClientConfigPath("codex", opts);
    const cursorPath = getClientConfigPath("cursor", opts);
    const ompPath = getClientConfigPath("omp", opts);
    mkdirSync(join(fakeHome, ".codex"), { recursive: true });
    mkdirSync(join(fakeHome, ".cursor"), { recursive: true });
    mkdirSync(join(fakeHome, ".omp", "agent"), { recursive: true });
    const foreignModel = `model = "${crypto.randomUUID()}"`;
    const originalToml =
      foreignModel + '\r\n\r\n[mcp_servers.existing]\r\ncommand = "echo"\r\nargs = ["ok"]\r\n';
    writeFileSync(codexPath, originalToml);
    writeFileSync(
      cursorPath,
      "\uFEFF" + JSON.stringify({ mcpServers: { existing: { command: "echo", args: ["hi"] } } }),
    );

    connectMcpClient("codex", opts);
    connectMcpClient("cursor", opts);
    connectMcpClient("omp", opts);
    connectMcpClient("claude-code", opts);

    const codexToml = readFileSync(codexPath, "utf8");
    expect(codexToml).toContain(foreignModel);
    expect(codexToml).toStartWith(originalToml);
    expect(codexToml).not.toMatch(/(?<!\r)\n/);
    expect(codexToml).toContain("[mcp_servers.existing]");
    expect(codexToml).toContain("[mcp_servers.modutomation]");
    expect(existsSync(`${codexPath}.modutomation.bak`)).toBe(true);
    const parsed = Bun.TOML.parse(codexToml);
    expect(parsed).toMatchObject({
      mcp_servers: {
        modutomation: {
          command: process.execPath,
          args: [
            "run",
            join(import.meta.dir, "..", "src", "cli.ts"),
            "mcp",
            "--config-dir",
            opts.configDir,
          ],
        },
      },
    });

    const cursorJson = CursorJsonSchema.parse(JSON.parse(readFileSync(cursorPath, "utf8")));
    expect(cursorJson.mcpServers["existing"]).toBeDefined();
    const entry = z
      .object({ command: z.string(), args: z.array(z.string()) })
      .parse(cursorJson.mcpServers["modutomation"]);
    expect(entry.command).toBe(process.execPath);
    const request = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: LATEST_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "modu-client", version: Bun.version },
      },
    });
    const result = Bun.spawnSync([entry.command, ...entry.args], {
      cwd: fakeHome,
      env: { ...process.env, PATH: "" },
      stdin: Buffer.from(request + "\r\n"),
      timeout: 5000,
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(McpInitSchema.parse(JSON.parse(result.stdout.toString())).result.serverInfo.name).toBe(
      "modutomation",
    );
    const ompJson = OmpJsonSchema.parse(JSON.parse(readFileSync(ompPath, "utf8")));
    expect(ompJson.mcpServers.modutomation.type).toBe("stdio");

    const ompAssets = getOmpAssetPaths({ mcpConfigPath: ompPath, homeDir: fakeHome });
    expect(existsSync(ompAssets.agentPath)).toBe(true);
    expect(existsSync(ompAssets.skillPath)).toBe(true);

    const statuses = detectMcpClients(opts);
    const byId = new Map(statuses.map((s) => [s.id, s]));
    expect(byId.get("codex")?.registered).toBe(true);
    expect(byId.get("omp")?.registered).toBe(true);
    expect(byId.get("claude-code")?.registered).toBe(true);

    connectMcpClient("codex", opts);
    const afterDisconnect = disconnectMcpClient("codex", opts);
    expect(afterDisconnect.removed).toBe(true);
    const codexAfter = readFileSync(codexPath, "utf8");
    expect(codexAfter).toContain("[mcp_servers.existing]");
    expect(codexAfter).not.toContain("[mcp_servers.modutomation]");
    expect(codexAfter).toBe(originalToml);

    disconnectMcpClient("omp", opts);
    expect(existsSync(ompAssets.agentPath)).toBe(false);
    expect(existsSync(ompAssets.skillPath)).toBe(false);
  });
});
