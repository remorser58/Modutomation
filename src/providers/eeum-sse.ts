import { asProviderConvId, type ProviderConvId, type SourceCitation } from "../core/types.ts";
import type { SseEvent } from "../http/sse.ts";
import { isRecord } from "./error-map.ts";

const TEXT_PATH_HINTS = ["text", "markdown", "content", "body"] as const;

function extractAuroraPatches(
  root: unknown,
  seenUrls: Set<string>,
  sourcesOut: SourceCitation[],
): string {
  const texts: string[] = [];

  function walk(node: unknown): void {
    if (Array.isArray(node)) {
      for (const item of node) {
        walk(item);
      }
      return;
    }
    if (!isRecord(node)) {
      return;
    }
    const rawUrl = node["url"] ?? node["href"] ?? node["link"];
    if (typeof rawUrl === "string" && /^https?:\/\//.test(rawUrl) && !seenUrls.has(rawUrl)) {
      seenUrls.add(rawUrl);
      const rawTitle = node["title"] ?? node["name"];
      sourcesOut.push({
        title: typeof rawTitle === "string" && rawTitle ? rawTitle : rawUrl,
        url: rawUrl,
      });
    }
    const op = node["op"];
    const val = node["value"];
    const path = typeof node["path"] === "string" ? node["path"] : "";
    if (
      (op === "append" || op === "add" || op === "replace") &&
      typeof val === "string" &&
      TEXT_PATH_HINTS.some((hint) => path.includes(hint))
    ) {
      texts.push(val);
    }
    for (const child of Object.values(node)) {
      walk(child);
    }
  }

  walk(root);
  return texts.join("");
}

/**
 * Mutable SSE accumulator for Daum EumCube Aurora stream events.
 */
export type EeumSseState = {
  threadId: ProviderConvId | undefined;
  readonly streamed: string[];
  finalText: string;
  readonly sources: SourceCitation[];
  readonly seenUrls: Set<string>;
  discarded: boolean;
};

export function handleEeumSseEvent(options: {
  readonly ev: SseEvent;
  readonly state: EeumSseState;
  readonly onDelta?: ((chunk: string) => void) | undefined;
  readonly onStatus?: ((status: string) => void) | undefined;
}): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(options.ev.data);
  } catch {
    // no-excuse-ok: catch (ignore malformed SSE payload)
    return;
  }
  if (!isRecord(parsed)) {
    return;
  }

  const { state } = options;
  if (
    options.ev.event === "thread" &&
    typeof parsed["thread_id"] === "string" &&
    parsed["thread_id"]
  ) {
    state.threadId = asProviderConvId(parsed["thread_id"]);
    return;
  }

  if (options.ev.event === "snapshot") {
    if (!state.threadId && typeof parsed["thread_id"] === "string" && parsed["thread_id"]) {
      state.threadId = asProviderConvId(parsed["thread_id"]);
    }
    if (parsed["answer_discarded"]) {
      state.discarded = true;
    }
    if (isRecord(parsed["activity"]) && typeof parsed["activity"]["code"] === "string") {
      options.onStatus?.(parsed["activity"]["code"]);
    }
    if (isRecord(parsed["aurora"])) {
      const delta = extractAuroraPatches(
        parsed["aurora"]["patches"] ?? parsed["aurora"]["state"] ?? [],
        state.seenUrls,
        state.sources,
      );
      if (delta) {
        state.streamed.push(delta);
        options.onDelta?.(delta);
      }
    }
    return;
  }

  if (options.ev.event === "thread.item.done" && isRecord(parsed["item"])) {
    const item = parsed["item"];
    if (item["type"] === "assistant_message" && Array.isArray(item["content"])) {
      const txt = item["content"]
        .filter(
          (c): c is Record<string, unknown> =>
            isRecord(c) && c["type"] === "output_text" && typeof c["text"] === "string",
        )
        .map((c) => String(c["text"]))
        .join("");
      if (txt) {
        const already = state.streamed.join("");
        if (!already) {
          options.onDelta?.(txt);
        } else if (txt.startsWith(already) && txt.length > already.length) {
          options.onDelta?.(txt.slice(already.length));
        }
        state.finalText = txt;
      }
    }
  }
}
