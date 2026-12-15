import ky from "ky";
import type { z } from "zod";
import { ModuHttpError } from "../core/errors.ts";
import type { CookieJar } from "./cookie-jar.ts";

export const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export type HttpRequestSpec = {
  readonly url: string;
  readonly method?: "GET" | "POST" | "DELETE" | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly json?: unknown;
  readonly body?: string | Uint8Array | undefined;
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly followRedirects?: boolean | undefined;
};

export type HttpClient = {
  readonly requestRaw: (spec: HttpRequestSpec) => Promise<Response>;
  readonly requestJson: <T>(spec: HttpRequestSpec, schema: z.ZodType<T>) => Promise<T>;
  readonly requestText: (spec: HttpRequestSpec) => Promise<string>;
  readonly requestBytes: (spec: HttpRequestSpec) => Promise<Uint8Array>;
  readonly requestStream: (spec: HttpRequestSpec) => Promise<Response>;
};

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECT_HOPS = 5;

function buildHeaders(
  url: string,
  jar: CookieJar | undefined,
  userAgent: string,
  extraHeaders?: Readonly<Record<string, string>>,
): Record<string, string> {
  const merged: Record<string, string> = {
    "User-Agent": userAgent,
    ...extraHeaders,
  };
  if (jar) {
    const cookieHeader = jar.getCookieHeader(url);
    if (cookieHeader && !merged["Cookie"] && !merged["cookie"]) {
      merged["Cookie"] = cookieHeader;
    }
  }
  return merged;
}

function toHttpError(status: number, url: string, bodyText: string): ModuHttpError {
  return new ModuHttpError({ status, url, bodyText });
}

export function createHttpClient(options?: {
  readonly jar?: CookieJar | undefined;
  readonly timeoutMs?: number | undefined;
  readonly userAgent?: string | undefined;
}): HttpClient {
  const defaultTimeout = options?.timeoutMs ?? 90_000;
  const userAgent = options?.userAgent ?? DEFAULT_USER_AGENT;
  const jar = options?.jar;
  const api = ky.create({
    retry: 0,
    throwHttpErrors: false,
    redirect: "manual",
  });

  async function requestRaw(spec: HttpRequestSpec): Promise<Response> {
    let currentUrl = spec.url;
    let currentMethod: "GET" | "POST" | "DELETE" = spec.method ?? "GET";
    let currentJson = spec.json;
    let currentBody = spec.body;
    const follow = spec.followRedirects ?? true;

    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
      const headers = buildHeaders(currentUrl, jar, userAgent, spec.headers);
      const response = await api(currentUrl, {
        method: currentMethod,
        headers,
        ...(currentJson !== undefined ? { json: currentJson } : {}),
        ...(currentBody !== undefined ? { body: currentBody } : {}),
        timeout: spec.timeoutMs ?? defaultTimeout,
        ...(spec.signal !== undefined ? { signal: spec.signal } : {}),
      });

      if (jar) {
        const setCookies = response.headers.getSetCookie();
        if (setCookies.length > 0) {
          jar.applySetCookies(currentUrl, setCookies);
        }
      }

      if (follow && REDIRECT_STATUSES.has(response.status)) {
        const location = response.headers.get("location");
        if (!location) {
          return response;
        }
        try {
          await response.body?.cancel();
        } catch (err) {
          if (!(err instanceof Error)) {
            throw err;
          }
        }
        currentUrl = new URL(location, currentUrl).toString();
        if (response.status !== 307 && response.status !== 308) {
          currentMethod = "GET";
          currentJson = undefined;
          currentBody = undefined;
        }
        continue;
      }

      return response;
    }

    throw toHttpError(310, spec.url, "Too many redirects");
  }

  async function requestStream(spec: HttpRequestSpec): Promise<Response> {
    const response = await requestRaw(spec);
    if (!response.ok) {
      const errText = await response.text();
      throw toHttpError(response.status, response.url || spec.url, errText);
    }
    return response;
  }

  async function requestText(spec: HttpRequestSpec): Promise<string> {
    const response = await requestStream(spec);
    return response.text();
  }

  async function requestBytes(spec: HttpRequestSpec): Promise<Uint8Array> {
    const response = await requestStream(spec);
    return new Uint8Array(await response.arrayBuffer());
  }

  async function requestJson<T>(spec: HttpRequestSpec, schema: z.ZodType<T>): Promise<T> {
    const text = await requestText(spec);
    const trimmed = text.trim();
    const raw: unknown = trimmed ? JSON.parse(trimmed) : {};
    return schema.parse(raw);
  }

  return {
    requestRaw,
    requestJson,
    requestText,
    requestBytes,
    requestStream,
  };
}
