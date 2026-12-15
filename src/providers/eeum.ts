import { join } from "node:path";
import { ModuHttpError, ModuProviderError } from "../core/errors.ts";
import { createHttpClient, type HttpClient } from "../http/client.ts";
import { CookieJar } from "../http/cookie-jar.ts";
import { parseSseStream } from "../http/sse.ts";
import type {
  ChatProvider,
  ProviderAuthStatus,
  ProviderChatInput,
  ProviderChatOutput,
} from "./contract.ts";
import { handleEeumSseEvent, type EeumSseState } from "./eeum-sse.ts";
import { isRecord, mapProviderError } from "./error-map.ts";

export const EEUM_BASE_URL = "https://eeumcube.daum.net";
export const EEUM_GATEWAY_URL = "https://gateway.daum.net";
export const EEUM_PROFILE = "AURORA_CHAT";

const LOGGED_IN_COOKIES = ["HM_CU", "HTS", "PROF", "ALID", "LSID", "_kawlt", "_karmt"] as const;

function parseRetryDelaySec(errBody: string): number {
  try {
    const parsed: unknown = JSON.parse(errBody);
    if (isRecord(parsed) && typeof parsed["retry_after_sec"] === "number") {
      return Math.min(Math.max(parsed["retry_after_sec"], 1), 10);
    }
  } catch {
    // no-excuse-ok: catch (non-JSON error body falls back to 3s delay)
  }
  return 3;
}

export class EeumProvider implements ChatProvider {
  readonly id = "eeum" as const;
  readonly displayName = "KT/다음 이음큐브";
  readonly baseUrl: string;
  readonly gatewayUrl: string;
  readonly jar: CookieJar;
  readonly http: HttpClient;
  private readonly sleepFn: (ms: number) => Promise<void>;

  constructor(options?: {
    readonly baseUrl?: string | undefined;
    readonly gatewayUrl?: string | undefined;
    readonly configDir?: string | undefined;
    readonly timeoutMs?: number | undefined;
    readonly sleepFn?: ((ms: number) => Promise<void>) | undefined;
  }) {
    this.baseUrl = (options?.baseUrl ?? EEUM_BASE_URL).replace(/\/+$/, "");
    this.gatewayUrl = (options?.gatewayUrl ?? EEUM_GATEWAY_URL).replace(/\/+$/, "");
    const cookiePath = options?.configDir
      ? join(options.configDir, "eeum", "cookies.json")
      : undefined;
    this.jar = new CookieJar(cookiePath);
    this.http = createHttpClient({ jar: this.jar, timeoutMs: options?.timeoutMs ?? 90_000 });
    this.sleepFn = options?.sleepFn ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  hasAuth(): boolean {
    return this.jar.hasCookie("__Host-ai_sid");
  }

  isLoggedIn(): boolean {
    return this.jar.hasAnyCookie(LOGGED_IN_COOKIES);
  }

  setCookieHeader(rawCookie: string): void {
    const parsed = new URL(this.baseUrl);
    const defaultDomain = parsed.hostname.endsWith(".daum.net") ? ".daum.net" : parsed.hostname;
    this.jar.setFromHeader({
      rawCookie,
      defaultDomain,
      host: parsed.hostname,
      secure: parsed.protocol === "https:",
    });
    this.jar.save();
  }

  clearSession(): void {
    this.jar.clear();
  }

  headers(accept: string, jsonBody: boolean): Record<string, string> {
    return {
      Origin: this.baseUrl,
      Referer: `${this.baseUrl}/moai?w=ai`,
      "X-Requested-With": "XMLHttpRequest",
      Accept: accept,
      ...(jsonBody ? { "Content-Type": "application/json" } : {}),
    };
  }

  async ensureSession(signal?: AbortSignal): Promise<void> {
    if (this.hasAuth()) {
      return;
    }
    try {
      await this.http.requestText({ url: `${this.baseUrl}/moai?w=ai`, signal });
      this.jar.save();
    } catch (err) {
      throw mapProviderError({ provider: "eeum", label: "이음큐브", err });
    }
  }

  async getAuthStatus(): Promise<ProviderAuthStatus> {
    await this.ensureSession();
    const logged = this.isLoggedIn();
    return {
      provider: "eeum",
      authenticated: logged,
      anonymous: !logged,
      cookiePath: this.jar.filePath ?? "",
    };
  }

  private async openStreamWithRetry(input: ProviderChatInput): Promise<Response> {
    const payload: Record<string, unknown> = {
      q: input.prompt,
      turn: input.turnHint ?? 1,
      delivery: "delta",
      keep_running: true,
      optimization_mode: input.mode,
      ...(input.conversationId ? { thread_id: input.conversationId } : {}),
    };
    const url = `${this.baseUrl}/ai/moai/stream?profile=${EEUM_PROFILE}`;

    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        return await this.http.requestStream({
          url,
          method: "POST",
          headers: this.headers("text/event-stream", true),
          json: payload,
          signal: input.signal,
        });
      } catch (err) {
        if (err instanceof ModuHttpError) {
          if (
            (err.status === 429 ||
              err.status === 502 ||
              err.status === 503 ||
              err.status === 504) &&
            attempt < 2
          ) {
            const delaySec = parseRetryDelaySec(err.bodyText);
            input.onStatus?.(`이음큐브 혼잡 (HTTP ${err.status}) - ${delaySec}초 후 재시도`);
            await this.sleepFn(delaySec * 1000);
            continue;
          }
          throw mapProviderError({ provider: "eeum", label: "이음큐브", err });
        }
        if (attempt < 2 && !input.signal?.aborted) {
          await this.sleepFn(1500);
          continue;
        }
        throw mapProviderError({ provider: "eeum", label: "이음큐브", err });
      }
    }
    throw new ModuProviderError({ provider: "eeum", message: "이음큐브 재시도 한도 초과" });
  }

  async chat(input: ProviderChatInput): Promise<ProviderChatOutput> {
    const t0 = Date.now();
    await this.ensureSession(input.signal);
    const response = await this.openStreamWithRetry(input);

    const state: EeumSseState = {
      threadId: input.conversationId,
      streamed: [],
      finalText: "",
      sources: [],
      seenUrls: new Set<string>(),
      discarded: false,
    };

    if (response.body) {
      await parseSseStream(
        response.body,
        (ev) => handleEeumSseEvent({ ev, state, onDelta: input.onDelta, onStatus: input.onStatus }),
        input.signal,
      );
    }

    this.jar.save();
    const outText = state.finalText || state.streamed.join("");
    return {
      provider: "eeum",
      conversationId: state.threadId,
      text: outText,
      sources: state.sources,
      latencyMs: Date.now() - t0,
      ...(state.discarded && !outText
        ? { error: "이음큐브가 응답을 생성하지 않았습니다 (answer_discarded)." }
        : {}),
    };
  }
}
