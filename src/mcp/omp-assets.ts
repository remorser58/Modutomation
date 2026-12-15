import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { atomicWriteText } from "../core/config.ts";

export const OMP_MANAGED_MARKER = "managed-by: modutomation connect omp";

export function getOmpAssetPaths(options?: {
  readonly mcpConfigPath: string;
  readonly homeDir?: string | undefined;
}): { readonly agentPath: string; readonly skillPath: string } {
  const home = options?.homeDir?.trim() || homedir();
  const baseDir = options?.mcpConfigPath
    ? dirname(options.mcpConfigPath)
    : join(home, ".omp", "agent");
  return {
    agentPath: join(baseDir, "agents", "modutomation.md"),
    skillPath: join(home, ".agents", "skills", "modutomation", "SKILL.md"),
  };
}

export function renderOmpAgentMarkdown(): string {
  return `---
name: modutomation
description: "Query Korean 'All AI' services (SKT A.ll, Daum EumCube, Kakao TalkTalk) with durable context continuity, parallel comparison, Daum trends, and NC Varco Korean TTS via Modutomation MCP."
model: "@task"
tools: read, grep
autoloadSkills: modutomation
---

<!-- ${OMP_MANAGED_MARKER} -->

You use Modutomation tools (\`mcp__modutomation__*\`) for Korean web search, 3-provider comparison, free Korean TTS, Daum trends, and durable cross-provider sessions.

- Use \`modu_chat\` with \`session_id\` when continuing a multi-turn thread so SQLite + harness mirror files stay continuous.
- Use \`modu_compare\` to cross-check SKT A.ll, Daum EumCube, and Kakao TalkTalk side by side.
- Use \`modu_session_list\` / \`modu_session_read\` / \`modu_harness_status\` to inspect persisted sessions and mirrored OMP/Codex/Claude transcripts.
`;
}

export function renderOmpSkillMarkdown(): string {
  return `---
name: modutomation
description: "Use Modutomation MCP tools (modu_chat, modu_compare, modu_trend, modu_tts, modu_session_*) for Korean 'All AI' routing, durable context continuity, and native harness session recording."
---

<!-- ${OMP_MANAGED_MARKER} -->

# Modutomation

Modutomation connects SKT A.ll, Daum EumCube, and Kakao TalkTalk behind a circuit-broken router, durable SQLite session continuity, and automatic OMP/Codex/Claude harness session recording.

- Start with \`mcp__modutomation__modu_models\` to check provider readiness and circuit-breaker state.
- Pass \`session_id\` to \`mcp__modutomation__modu_chat\` for multi-turn continuity and automatic fallback rehydration.
- Run \`mcp__modutomation__modu_harness_status\` to verify mirrored session paths.
`;
}

function writeManagedAsset(
  targetPath: string,
  content: string,
): { readonly backupPath?: string | undefined } {
  mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 });
  let backupPath: string | undefined;
  if (existsSync(targetPath)) {
    const existing = readFileSync(targetPath, "utf8");
    if (existing === content) {
      return {};
    }
    if (!existing.includes(OMP_MANAGED_MARKER)) {
      backupPath = `${targetPath}.modutomation.bak`;
      writeFileSync(backupPath, existing, { encoding: "utf8", mode: 0o600 });
    }
  }
  atomicWriteText(targetPath, content, 0o600);
  return backupPath ? { backupPath } : {};
}

export function installOmpAssets(
  mcpConfigPath: string,
  homeDir?: string,
): {
  readonly agentPath: string;
  readonly skillPath: string;
} {
  const paths = getOmpAssetPaths({ mcpConfigPath, homeDir });
  writeManagedAsset(paths.agentPath, renderOmpAgentMarkdown());
  writeManagedAsset(paths.skillPath, renderOmpSkillMarkdown());
  return paths;
}

export function removeOmpAssets(mcpConfigPath: string, homeDir?: string): void {
  const paths = getOmpAssetPaths({ mcpConfigPath, homeDir });
  for (const p of [paths.agentPath, paths.skillPath]) {
    if (existsSync(p) && readFileSync(p, "utf8").includes(OMP_MANAGED_MARKER)) {
      rmSync(p, { force: true });
    }
  }
}
