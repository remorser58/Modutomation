import { estimateTokens } from "./tokenizer.ts";
import type { TurnRecord } from "./types.ts";

const PATH_OR_URL_RE = /(?:https?:\/\/[^\s)]+|(?:~\/|\/|\.\.?\/)[A-Za-z0-9_.\-/]+)/g;
const DECISION_HINT_RE = /(?:결정|합의|사용하자|선정|확정|유지|변경|switched|decided|use |choose)/i;
const TODO_HINT_RE = /(?:TODO|FIXME|남은|다음|후속|해야|예정|blocked|pending)/i;

function firstSentence(text: string, maxChars = 140): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) {
    return normalized;
  }
  return `${normalized.slice(0, maxChars - 3).trimEnd()}...`;
}

function addUnique(set: Set<string>, items: readonly string[], limit: number): void {
  for (const item of items) {
    if (set.size >= limit) {
      break;
    }
    const clean = item.trim();
    if (clean) {
      set.add(clean);
    }
  }
}

export function compactTurnsDeterministically(options: {
  readonly existingSummary?: string | undefined;
  readonly turns: readonly TurnRecord[];
  readonly maxTokens?: number | undefined;
}): string {
  const maxTokens = options.maxTokens ?? 1200;
  const goals = new Set<string>();
  const decisions = new Set<string>();
  const entities = new Set<string>();
  const openItems = new Set<string>();
  const turnBullets: string[] = [];

  for (const turn of options.turns) {
    const summaryLine = firstSentence(turn.content, 110);
    if (turn.role === "user") {
      addUnique(goals, [summaryLine], 5);
    }
    for (const line of turn.content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }
      if (DECISION_HINT_RE.test(trimmed)) {
        addUnique(decisions, [firstSentence(trimmed, 120)], 6);
      }
      if (TODO_HINT_RE.test(trimmed)) {
        addUnique(openItems, [firstSentence(trimmed, 120)], 5);
      }
    }
    const matches = turn.content.match(PATH_OR_URL_RE);
    if (matches) {
      addUnique(entities, matches, 12);
    }
    if (turn.role === "user" || turn.role === "assistant") {
      const tag = turn.role === "user" ? "U" : "A";
      turnBullets.push(`- #${turn.seq} [${tag}] ${summaryLine}`);
    }
  }

  const sections: string[] = [];
  if (options.existingSummary?.trim()) {
    sections.push(`[이전 누적 요약]\n${options.existingSummary.trim().slice(0, 900)}`);
  }
  if (goals.size > 0) {
    sections.push(
      `[주요 목표/질문]\n${Array.from(goals)
        .map((g) => `- ${g}`)
        .join("\n")}`,
    );
  }
  if (decisions.size > 0) {
    sections.push(
      `[핵심 결정/합의]\n${Array.from(decisions)
        .map((d) => `- ${d}`)
        .join("\n")}`,
    );
  }
  if (entities.size > 0) {
    sections.push(`[언급된 경로/URL]\n- ${Array.from(entities).join(", ")}`);
  }
  if (openItems.size > 0) {
    sections.push(
      `[후속/미완료]\n${Array.from(openItems)
        .map((o) => `- ${o}`)
        .join("\n")}`,
    );
  }

  let body = sections.join("\n\n");
  const digestLines: string[] = [];
  for (let i = turnBullets.length - 1; i >= 0; i -= 1) {
    const bullet = turnBullets[i];
    if (!bullet) {
      continue;
    }
    const candidate = `${body}\n\n[압축된 턴 요약]\n${[bullet, ...digestLines].join("\n")}`.trim();
    if (estimateTokens(candidate) > maxTokens) {
      break;
    }
    digestLines.unshift(bullet);
  }

  if (digestLines.length > 0) {
    body = `${body}\n\n[압축된 턴 요약]\n${digestLines.join("\n")}`.trim();
  }
  return body || "이전 대화 내역 요약 없음";
}
