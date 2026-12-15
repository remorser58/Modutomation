export type SecretKind =
  | "private key"
  | "OpenAI key"
  | "Anthropic key"
  | "GitHub token"
  | "AWS access key"
  | "Stripe key"
  | "Slack token"
  | "Google API key"
  | "JSON Web Token"
  | "Bearer token"
  | "session cookie"
  | "credentialed URL"
  | "secret setting";

type SecretHit = {
  readonly start: number;
  readonly end: number;
  readonly kind: SecretKind;
  readonly replacement: string;
};

const TRIGGER =
  /sk-|gh[pousr]_|github_pat_|AKIA|ASIA|[sr]k_(?:live|test)_|xox[abprs]-|AIza|eyJ|PRIVATE KEY|Bearer[ \t]+|(?:_kawlt|_karmt|__Host-ai_sid|DEVICE_SERIAL_NUMBER)=|https?:\/\/[^:\s/@"']+:[^@\s/"']+@|(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|PASS|CREDENTIALS?|AUTH|PIN)["']?\s*[:=]/;

const TOKEN_PATTERNS: readonly (readonly [RegExp, SecretKind])[] = [
  [/\bsk-ant-[A-Za-z0-9_-]{32,}/g, "Anthropic key"],
  [/\bsk-(?!ant-)(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{32,}/g, "OpenAI key"],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\b/g, "GitHub token"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "AWS access key"],
  [/\b[sr]k_(?:live|test)_[0-9a-zA-Z]{24,}\b/g, "Stripe key"],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, "Slack token"],
  [/\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g, "Google API key"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, "JSON Web Token"],
  [/\bBearer[ \t]+[A-Za-z0-9._~+/-]{16,}={0,2}\b/g, "Bearer token"],
  [/\b(?:_kawlt|_karmt|__Host-ai_sid|DEVICE_SERIAL_NUMBER)=[^;\s"']+/g, "session cookie"],
  [/\bhttps?:\/\/[^:\s/@"']+:[^@\s/"']+@/gi, "credentialed URL"],
];

const PRIVATE_KEY =
  /(-----BEGIN ((?:[A-Z0-9]+ )*)PRIVATE KEY( BLOCK)?-----)[\s\S]*?(-----END \2PRIVATE KEY\3-----)/g;

const SETTING_HEAD = /^([ \t]*(?:export[ \t]+)?)(["']?)([A-Z][A-Z0-9_]*)\2[ \t]*[:=][ \t]*/;
const SECRET_NAME =
  /(?:^|_)(?:API_?KEY|SECRET(?:_KEY)?|TOKEN|PASSWORD|PASSWD|PASS|PRIVATE_KEY|ACCESS_KEY(?:_ID)?|SIGNING_KEY|ENCRYPTION_KEY|MASTER_KEY|CLIENT_SECRET|CREDENTIALS?|AUTH_TOKEN|PIN)$/;
const PLACEHOLDER =
  /^(?:\$\{[^{}]*\}|\$[A-Za-z_][A-Za-z0-9_]*|<[^<>]*>|\{\{[^{}]*\}\}|%[A-Za-z_][A-Za-z0-9_]*%|x{4,}|\*{3,}|change[-_ ]?me|your[-_ a-z]*|example[-_a-z]*|placeholder|todo|none|null|true|false|redacted|\.\.\.)$/i;

function marker(kind: SecretKind): string {
  return `[${kind} hidden]`;
}

function collectSettingHits(text: string): readonly SecretHit[] {
  const hits: SecretHit[] = [];
  let lineStart = 0;

  while (lineStart <= text.length) {
    const newline = text.indexOf("\n", lineStart);
    const lineEnd = newline < 0 ? text.length : newline;
    const rawLine = text.slice(lineStart, lineEnd);
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;

    const head = SETTING_HEAD.exec(line);
    const varName = head?.[3];
    if (head && varName && SECRET_NAME.test(varName)) {
      let rest = line.slice(head[0].length).replace(/[ \t]+$/, "");
      if (rest.endsWith(",")) {
        rest = rest.slice(0, -1).replace(/[ \t]+$/, "");
      }
      const firstChar = rest[0];
      const quote = firstChar === '"' || firstChar === "'" ? firstChar : "";
      const value = quote
        ? rest.length >= 2 && rest.endsWith(quote)
          ? rest.slice(1, -1)
          : null
        : rest;
      const isPlain = value !== null && (quote ? !value.includes(quote) : !/["']/.test(value));
      if (value && isPlain && !PLACEHOLDER.test(value)) {
        const start = lineStart + head[0].length + quote.length;
        hits.push({
          start,
          end: start + value.length,
          kind: "secret setting",
          replacement: "[value hidden]",
        });
      }
    }

    if (newline < 0) {
      break;
    }
    lineStart = newline + 1;
  }

  return hits;
}

export function maskSecrets(text: string): {
  readonly text: string;
  readonly masked: readonly SecretKind[];
} {
  if (!text || !TRIGGER.test(text)) {
    return { text, masked: [] };
  }

  const hits: SecretHit[] = [];
  for (const match of text.matchAll(PRIVATE_KEY)) {
    if (match.index === undefined) {
      continue;
    }
    const header = match[1] ?? "-----BEGIN PRIVATE KEY-----";
    const footer = match[4] ?? "-----END PRIVATE KEY-----";
    hits.push({
      start: match.index,
      end: match.index + match[0].length,
      kind: "private key",
      replacement: `${header}\n${marker("private key")}\n${footer}`,
    });
  }

  for (const [pattern, kind] of TOKEN_PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      if (match.index === undefined) {
        continue;
      }
      hits.push({
        start: match.index,
        end: match.index + match[0].length,
        kind,
        replacement: marker(kind),
      });
    }
  }

  hits.push(...collectSettingHits(text));
  if (hits.length === 0) {
    return { text, masked: [] };
  }

  hits.sort((a, b) => a.start - b.start || b.end - a.end);
  let out = "";
  let cursor = 0;
  const masked: SecretKind[] = [];
  for (const hit of hits) {
    if (hit.start < cursor) {
      continue;
    }
    out += text.slice(cursor, hit.start) + hit.replacement;
    cursor = hit.end;
    masked.push(hit.kind);
  }
  return { text: out + text.slice(cursor), masked };
}

export function maskSecretText(text: string, enabled = true): string {
  return enabled ? maskSecrets(text).text : text;
}
