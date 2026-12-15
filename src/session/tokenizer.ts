import { createHash } from "node:crypto";
import type { ChatMessage } from "../core/types.ts";

const CJK_HANGUL_RE = /[\u1100-\u11FF\u3000-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF]/;

export function estimateTokens(text: string): number {
  if (!text) {
    return 0;
  }
  let cjkCount = 0;
  for (const ch of text) {
    if (CJK_HANGUL_RE.test(ch)) {
      cjkCount += 1;
    }
  }
  const otherCount = text.length - cjkCount;
  const est = Math.ceil(cjkCount / 1.5 + otherCount / 4);
  return Math.max(1, est);
}

export function normalizeMessagesForHash(
  messages: readonly ChatMessage[],
): readonly { readonly role: string; readonly content: string }[] {
  const out: { readonly role: string; readonly content: string }[] = [];
  for (const msg of messages) {
    if (msg.role === "system" || msg.role === "developer") {
      continue;
    }
    const trimmed = msg.content.trim();
    if (!trimmed) {
      continue;
    }
    out.push({ role: msg.role, content: trimmed });
  }
  return out;
}

export function hashTranscriptPrefix(
  scope: string,
  turns: readonly { readonly role: string; readonly content: string }[],
): string {
  const canonical = JSON.stringify({ scope, turns });
  return createHash("sha256").update(canonical).digest("hex");
}
