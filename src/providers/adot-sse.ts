import type { SourceCitation } from "../core/types.ts";
import type { SseEvent } from "../http/sse.ts";
import { isRecord } from "./error-map.ts";

function extractTextFromItems(items: unknown): string {
  if (!Array.isArray(items)) {
    return "";
  }
  let acc = "";
  for (const item of items) {
    if (isRecord(item) && item["type"] === "text" && typeof item["text"] === "string") {
      acc += item["text"];
    }
  }
  return acc;
}

function extractSourcesFromItems(
  items: unknown,
  seenUrls: Set<string>,
  out: SourceCitation[],
): void {
  if (!Array.isArray(items)) {
    return;
  }
  for (const item of items) {
    if (!isRecord(item) || item["type"] !== "json" || !isRecord(item["json"])) {
      continue;
    }
    const payload = item["json"]["payload"];
    if (!isRecord(payload)) {
      continue;
    }
    const candidates = payload["sources"] ?? payload["items"];
    if (!Array.isArray(candidates)) {
      continue;
    }
    for (const src of candidates) {
      if (
        !isRecord(src) ||
        typeof src["url"] !== "string" ||
        !src["url"] ||
        seenUrls.has(src["url"])
      ) {
        continue;
      }
      seenUrls.add(src["url"]);
      const title = typeof src["title"] === "string" && src["title"] ? src["title"] : src["url"];
      out.push({ title, url: src["url"] });
    }
  }
}

export function handleAdotSseEvent(options: {
  readonly ev: SseEvent;
  readonly chunks: string[];
  readonly seenUrls: Set<string>;
  readonly sources: SourceCitation[];
  readonly onDelta?: ((chunk: string) => void) | undefined;
  readonly onStatus?: ((status: string) => void) | undefined;
}): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(options.ev.data);
  } catch {
    // no-excuse-ok: catch (ignore malformed SSE event payload)
    return;
  }
  if (!isRecord(parsed)) {
    return;
  }
  const etype = options.ev.event || (typeof parsed["type"] === "string" ? parsed["type"] : "");
  const deltaObj = isRecord(parsed["delta"]) ? parsed["delta"] : undefined;
  const msgObj = isRecord(parsed["message"]) ? parsed["message"] : undefined;

  if (etype === "block.delta") {
    const content = deltaObj?.["content"] ?? msgObj?.["content"];
    const deltaText = extractTextFromItems(content);
    if (deltaText) {
      options.chunks.push(deltaText);
      options.onDelta?.(deltaText);
    }
    return;
  }
  if (etype === "block.message" || etype === "block.done") {
    const content = msgObj?.["content"] ?? deltaObj?.["content"];
    if (options.chunks.length === 0) {
      const fullText = extractTextFromItems(content);
      if (fullText) {
        options.chunks.push(fullText);
        options.onDelta?.(fullText);
      }
    }
    extractSourcesFromItems(content, options.seenUrls, options.sources);
    return;
  }
  if (etype === "progress" || etype === "status" || etype === "tool.progress") {
    const msg = parsed["message"] ?? parsed["text"] ?? parsed["status"];
    if (typeof msg === "string" && msg.trim()) {
      options.onStatus?.(msg.trim());
    }
  }
}
