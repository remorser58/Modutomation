import type { SourceCitation } from "../core/types.ts";
import type { SseEvent } from "../http/sse.ts";
import { isRecord } from "./error-map.ts";

export function extractToktokText(val: unknown): string {
  if (typeof val === "string") {
    return val;
  }
  if (Array.isArray(val)) {
    return val
      .filter(
        (item): item is Record<string, unknown> =>
          isRecord(item) && typeof item["text"] === "string",
      )
      .map((item) => String(item["text"]))
      .join("");
  }
  if (isRecord(val)) {
    return extractToktokText(val["text"] ?? val["content"] ?? "");
  }
  return "";
}

export function handleToktokSseEvent(options: {
  readonly ev: SseEvent;
  readonly chunks: string[];
  readonly seenUrls: Set<string>;
  readonly sources: SourceCitation[];
  readonly onDelta?: ((chunk: string) => void) | undefined;
}): void {
  const trimmed = options.ev.data.trim();
  if (!trimmed || trimmed === "[DONE]") {
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // no-excuse-ok: catch (ignore malformed SSE data chunk)
    return;
  }
  if (!isRecord(parsed)) {
    return;
  }
  const delta = extractToktokText(parsed["delta"] ?? parsed["text"] ?? parsed["content"]);
  if (delta) {
    options.chunks.push(delta);
    options.onDelta?.(delta);
  }
  const rawSources = parsed["sources"] ?? parsed["citations"];
  if (Array.isArray(rawSources)) {
    for (const src of rawSources) {
      if (
        !isRecord(src) ||
        typeof src["url"] !== "string" ||
        !src["url"] ||
        options.seenUrls.has(src["url"])
      ) {
        continue;
      }
      options.seenUrls.add(src["url"]);
      const title = typeof src["title"] === "string" && src["title"] ? src["title"] : src["url"];
      options.sources.push({ title, url: src["url"] });
    }
  }
}
