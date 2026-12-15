import { z } from "zod";
import { ModuAuthError, ModuHttpError, ModuProviderError } from "../core/errors.ts";
import { asProviderConvId, type ProviderConvId } from "../core/types.ts";
import type { HttpClient } from "../http/client.ts";
import { isRecord, mapProviderError } from "./error-map.ts";
import { extractToktokText } from "./toktok-sse.ts";

const ThreadSchema = z.object({ id: z.string().optional(), threadId: z.string().optional() });

export async function createToktokThread(options: {
  readonly chatkitHttp: HttpClient;
  readonly chatkitUrl: string;
  readonly makeHeaders: (token: string) => Record<string, string>;
  readonly getAccessToken: (refresh: boolean, signal?: AbortSignal) => Promise<string>;
  readonly initialToken: string;
  readonly signal?: AbortSignal | undefined;
}): Promise<{ readonly threadId: ProviderConvId; readonly token: string }> {
  let token = options.initialToken;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const res = await options.chatkitHttp.requestJson(
        {
          url: `${options.chatkitUrl}/api/v1/threads`,
          method: "POST",
          headers: options.makeHeaders(token),
          json: {},
          signal: options.signal,
        },
        ThreadSchema,
      );
      const tid = res.id ?? res.threadId;
      if (!tid) {
        throw new ModuProviderError({
          provider: "talktalk",
          message: "톡톡박사 thread_id를 받지 못했습니다.",
        });
      }
      return { threadId: asProviderConvId(tid), token };
    } catch (err) {
      if (err instanceof ModuHttpError && err.status === 401 && attempt === 0) {
        token = await options.getAccessToken(true, options.signal);
        continue;
      }
      throw mapProviderError({ provider: "talktalk", label: "톡톡박사", err });
    }
  }
  throw new ModuProviderError({ provider: "talktalk", message: "톡톡박사 스레드 생성 실패" });
}

export async function fetchToktokLatestAssistant(options: {
  readonly chatkitHttp: HttpClient;
  readonly chatkitUrl: string;
  readonly makeHeaders: (token: string) => Record<string, string>;
  readonly threadId: ProviderConvId;
  readonly token: string;
  readonly signal?: AbortSignal | undefined;
}): Promise<string> {
  try {
    const raw: unknown = await options.chatkitHttp.requestJson(
      {
        url: `${options.chatkitUrl}/api/v1/threads/${encodeURIComponent(options.threadId)}/messages`,
        headers: options.makeHeaders(options.token),
        signal: options.signal,
      },
      z.unknown(),
    );
    const items = isRecord(raw)
      ? Array.isArray(raw["data"])
        ? raw["data"]
        : Array.isArray(raw["items"])
          ? raw["items"]
          : []
      : Array.isArray(raw)
        ? raw
        : [];
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const msg = items[i];
      if (!isRecord(msg)) {
        continue;
      }
      const role = typeof msg["role"] === "string" ? msg["role"].toLowerCase() : "";
      if (role === "assistant") {
        const text = extractToktokText(msg["content"] ?? msg["text"]);
        if (text) {
          return text;
        }
      }
    }
  } catch (err) {
    if (
      err instanceof ModuHttpError ||
      err instanceof ModuProviderError ||
      err instanceof ModuAuthError
    ) {
      return "";
    }
    throw err;
  }
  return "";
}
