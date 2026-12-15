const SECTION_HEADER_RE = /^\[mcp_servers\.modutomation\]\s*(?:#.*)?$/;
const ANY_TABLE_HEADER_RE = /^\[[^\]]+\]\s*(?:#.*)?$/;

function escapeTomlString(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

export function hasCodexMcpServer(tomlText: string): boolean {
  return tomlText.split(/\r?\n/).some((line) => SECTION_HEADER_RE.test(line.trim()));
}

export function removeCodexMcpServer(tomlText: string): {
  readonly content: string;
  readonly removed: boolean;
} {
  const lines = tomlText.split(/\r?\n/);
  const kept: string[] = [];
  let skipping = false;
  let removed = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (SECTION_HEADER_RE.test(trimmed)) {
      skipping = true;
      removed = true;
      continue;
    }
    if (skipping && ANY_TABLE_HEADER_RE.test(trimmed)) {
      skipping = false;
    }
    if (!skipping) {
      kept.push(line);
    }
  }

  const normalized = kept
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd();
  return {
    content: normalized ? `${normalized}\n` : "",
    removed,
  };
}

export function upsertCodexMcpServer(
  tomlText: string,
  entry: {
    readonly command: string;
    readonly args: readonly string[];
    readonly env?: Readonly<Record<string, string>>;
  },
): string {
  const stripped = removeCodexMcpServer(tomlText).content.trimEnd();
  const argsList = entry.args.map((a) => `"${escapeTomlString(a)}"`).join(", ");
  const lines = [
    "[mcp_servers.modutomation]",
    `command = "${escapeTomlString(entry.command)}"`,
    `args = [${argsList}]`,
  ];
  if (entry.env && Object.keys(entry.env).length > 0) {
    const envPairs = Object.entries(entry.env)
      .map(([k, v]) => `${k} = "${escapeTomlString(v)}"`)
      .join(", ");
    lines.push(`env = { ${envPairs} }`);
  }
  const block = lines.join("\n");
  return stripped ? `${stripped}\n\n${block}\n` : `${block}\n`;
}
