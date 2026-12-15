import { join } from "node:path";
import { z } from "zod";
import { getAuthGuide } from "../auth/curl-import.ts";
import { ModuAuthError, ModuHttpError, ModuProviderError } from "../core/errors.ts";
import type { SourceCitation } from "../core/types.ts";
import { createHttpClient, type HttpClient } from "../http/client.ts";
import { CookieJar } from "../http/cookie-jar.ts";
import { parseSseStream } from "../http/sse.ts";
import type {
  ChatProvider,
  ProviderAuthStatus,
  ProviderChatInput,
  ProviderChatOutput,
} from "./contract.ts";
import { mapProviderError } from "./error-map.ts";
import { createToktokThread, fetchToktokLatestAssistant } from "./toktok-extras.ts";
import { handleToktokSseEvent } from "./toktok-sse.ts";

export const AOA_BASE_URL = "https://ai4all.kakao.com";
export const CHATKIT_BASE_URL = "https://chatkit.kakao.com";

const MeSchema = z.object({ accessToken: z.string().optional() });

export class ToktokProvider implements ChatProvider {
  readonly id = "talktalk" as const;
  readonly displayName = "카카오 톡톡박사";
  readonly aoaUrl: string;
  readonly chatkitUrl: string;
  readonly jar: CookieJar;
  readonly aoaHttp: HttpClient;
  readonly chatkitHttp: HttpClient;
  private cachedToken: string | undefined;
  private lastDirectReply: { threadId: string; turn: number; hash: number | bigint } | undefined;

  constructor(options?: {
    readonly aoaUrl?: string | undefined;
    readonly chatkitUrl?: string | undefined;
    readonly configDir?: string | undefined;
    readonly timeoutMs?: number | undefined;
  }) {
    this.aoaUrl = (options?.aoaUrl ?? AOA_BASE_URL).replace(/\/+$/, "");
    this.chatkitUrl = (options?.chatkitUrl ?? CHATKIT_BASE_URL).replace(/\/+$/, "");
    const cookiePath = options?.configDir
      ? join(options.configDir, "talktalk", "cookies.json")
      : undefined;
    this.jar = new CookieJar(cookiePath);
    const timeoutMs = options?.timeoutMs ?? 90_000;
    this.aoaHttp = createHttpClient({ jar: this.jar, timeoutMs });
    this.chatkitHttp = createHttpClient({ timeoutMs });
  }

  hasAuth(): boolean {
    return this.jar.size() > 0;
  }

  setCookieHeader(rawCookie: string): void {
    const parsed = new URL(this.aoaUrl);
    const defaultDomain = parsed.hostname.endsWith(".kakao.com") ? ".kakao.com" : parsed.hostname;
    this.jar.setFromHeader({
      rawCookie,
      defaultDomain,
      host: parsed.hostname,
      secure: parsed.protocol === "https:",
    });
    this.jar.save();
    this.cachedToken = undefined;
  }

  clearSession(): void {
    this.jar.clear();
    this.cachedToken = undefined;
  }

  private aoaHeaders(): Record<string, string> {
    return { Origin: this.aoaUrl, Referer: `${this.aoaUrl}/`, Accept: "application/json" };
  }

  private chatkitHeaders(token: string, accept = "application/json"): Record<string, string> {
    return {
      Origin: this.aoaUrl,
      Referer: `${this.aoaUrl}/`,
      Authorization: `Bearer ${token}`,
      Accept: accept,
      "Content-Type": "application/json",
    };
  }

  async getAccessToken(refresh = false, signal?: AbortSignal): Promise<string> {
    if (this.cachedToken && !refresh) {
      return this.cachedToken;
    }
    try {
      const me = await this.aoaHttp.requestJson(
        { url: `${this.aoaUrl}/api/v1/users/me`, headers: this.aoaHeaders(), signal },
        MeSchema,
      );
      if (!me.accessToken) {
        throw new ModuAuthError({
          provider: "talktalk",
          message: "톡톡박사 accessToken 발급 실패 (카카오 쿠키 확인 필요)",
          guidance: getAuthGuide("talktalk"),
        });
      }
      this.cachedToken = me.accessToken;
      return me.accessToken;
    } catch (err) {
      throw mapProviderError({ provider: "talktalk", label: "톡톡박사", err });
    }
  }

  async getAuthStatus(): Promise<ProviderAuthStatus> {
    if (!this.hasAuth()) {
      return {
        provider: "talktalk",
        authenticated: false,
        anonymous: false,
        cookiePath: this.jar.filePath ?? "",
      };
    }
    try {
      await this.getAccessToken(true);
      return {
        provider: "talktalk",
        authenticated: true,
        anonymous: false,
        cookiePath: this.jar.filePath ?? "",
      };
    } catch (err) {
      if (err instanceof ModuAuthError || err instanceof ModuProviderError) {
        return {
          provider: "talktalk",
          authenticated: false,
          anonymous: false,
          cookiePath: this.jar.filePath ?? "",
          detail: err.message,
        };
      }
      throw err;
    }
  }

  async chat(input: ProviderChatInput): Promise<ProviderChatOutput> {
    const t0 = Date.now();
    // Direct callers can omit the session's turn hint. Only use a consecutive reply as evidence.
    const last = this.lastDirectReply;
    this.lastDirectReply = undefined;
    const previous =
      input.turnHint === undefined && input.conversationId === last?.threadId ? last : undefined;
    const turn = input.turnHint ?? (previous?.turn ?? 0) + 1;
    const knownTurn = !input.conversationId || turn > 1;
    let token = await this.getAccessToken(false, input.signal);
    let threadId = input.conversationId;
    if (!threadId) {
      const created = await createToktokThread({
        chatkitHttp: this.chatkitHttp,
        chatkitUrl: this.chatkitUrl,
        makeHeaders: (t) => this.chatkitHeaders(t),
        getAccessToken: (ref, sig) => this.getAccessToken(ref, sig),
        initialToken: token,
        signal: input.signal,
      });
      threadId = created.threadId;
      token = created.token;
    }

    const chunks: string[] = [];
    const sources: SourceCitation[] = [];
    const seenUrls = new Set<string>();
    const runUrl = `${this.chatkitUrl}/api/v1/threads/${encodeURIComponent(threadId)}/run`;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const response = await this.chatkitHttp.requestStream({
          url: runUrl,
          method: "POST",
          followRedirects: false,
          headers: this.chatkitHeaders(token, "text/event-stream"),
          json: { input: { prompt: input.prompt } },
          signal: input.signal,
        });
        if (response.body) {
          await parseSseStream(
            response.body,
            (ev) => handleToktokSseEvent({ ev, chunks, seenUrls, sources, onDelta: input.onDelta }),
            input.signal,
          );
        }
        break;
      } catch (err) {
        if (
          err instanceof ModuHttpError &&
          err.status === 401 &&
          attempt === 0 &&
          chunks.length === 0
        ) {
          token = await this.getAccessToken(true, input.signal);
          continue;
        }
        throw mapProviderError({ provider: "talktalk", label: "톡톡박사", err });
      }
    }

    if (chunks.length === 0 && knownTurn) {
      const recovered = await fetchToktokLatestAssistant({
        chatkitHttp: this.chatkitHttp,
        chatkitUrl: this.chatkitUrl,
        makeHeaders: (t) => this.chatkitHeaders(t),
        threadId,
        turn,
        prompt: input.prompt,
        previousHash: previous?.hash,
        token,
        signal: input.signal,
      });
      if (recovered) {
        chunks.push(recovered);
        input.onDelta?.(recovered);
      }
    }

    const text = chunks.join("");
    if (input.turnHint === undefined && knownTurn && text) {
      this.lastDirectReply = { threadId, turn, hash: Bun.hash(text.trim()) };
    }
    return {
      provider: "talktalk",
      conversationId: threadId,
      text,
      sources,
      latencyMs: Date.now() - t0,
    };
  }
}
