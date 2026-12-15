import { join } from "node:path";
import { z } from "zod";
import {
  asProviderConvId,
  generateUuidV7,
  type ProviderConvId,
  type SourceCitation,
} from "../core/types.ts";
import { createHttpClient, type HttpClient } from "../http/client.ts";
import { CookieJar } from "../http/cookie-jar.ts";
import { parseSseStream } from "../http/sse.ts";
import { handleAdotSseEvent } from "./adot-sse.ts";
import type {
  ChatProvider,
  ProviderAuthStatus,
  ProviderChatInput,
  ProviderChatOutput,
} from "./contract.ts";
import { mapProviderError } from "./error-map.ts";

export const ADOT_BASE_URL = "https://all.adot.ai";
export const ADOT_DEFAULT_AGENT = "b2c_core_agent";

const AdotMeSchema = z.object({
  authenticated: z.boolean().optional(),
  anonymous: z.boolean().optional(),
});

const AdotConvSchema = z.object({
  id: z.string().min(1),
});

export class AdotProvider implements ChatProvider {
  readonly id = "adot" as const;
  readonly displayName = "SKT 에이닷올 (A.ll)";
  readonly baseUrl: string;
  readonly jar: CookieJar;
  readonly http: HttpClient;
  private readonly agentId: string;
  private signedIn = false;

  constructor(options?: {
    readonly baseUrl?: string | undefined;
    readonly configDir?: string | undefined;
    readonly timeoutMs?: number | undefined;
    readonly agentId?: string | undefined;
  }) {
    this.baseUrl = (options?.baseUrl ?? ADOT_BASE_URL).replace(/\/+$/, "");
    this.agentId = options?.agentId ?? ADOT_DEFAULT_AGENT;
    const cookiePath = options?.configDir
      ? join(options.configDir, "adot", "cookies.json")
      : undefined;
    this.jar = new CookieJar(cookiePath);
    this.http = createHttpClient({ jar: this.jar, timeoutMs: options?.timeoutMs ?? 90_000 });
  }

  hasAuth(): boolean {
    return this.jar.size() > 0;
  }

  isLoggedIn(): boolean {
    // Anonymous bootstrap also creates cookies. Only the upstream profile confirms login.
    return this.signedIn;
  }

  setCookieHeader(rawCookie: string): void {
    this.signedIn = false;
    const parsed = new URL(this.baseUrl);
    this.jar.setFromHeader({
      rawCookie,
      defaultDomain: parsed.hostname,
      host: parsed.hostname,
      secure: parsed.protocol === "https:",
    });
    this.jar.save();
  }

  clearSession(): void {
    this.signedIn = false;
    this.jar.clear();
  }

  private headers(accept: string, jsonBody: boolean): Record<string, string> {
    return {
      Origin: this.baseUrl,
      Referer: `${this.baseUrl}/`,
      Accept: accept,
      "Accept-Language": "ko-KR,ko;q=0.9,en-US;q=0.8",
      ...(jsonBody ? { "Content-Type": "application/json" } : {}),
    };
  }

  async ensureSession(
    signal?: AbortSignal,
  ): Promise<{ readonly authenticated: boolean; readonly anonymous: boolean }> {
    try {
      const profile = {
        url: `${this.baseUrl}/api/me`,
        headers: this.headers("application/json", false),
        signal,
      };
      let me = await this.http.requestJson(profile, AdotMeSchema);
      if (!me.authenticated && !me.anonymous) {
        await this.http.requestRaw({
          url: `${this.baseUrl}/login?type=anonymous&redirect_uri=%2Fapi%2Fme`,
          headers: this.headers("application/json", false),
          signal,
        });
        me = await this.http.requestJson(profile, AdotMeSchema);
      }
      this.signedIn = Boolean(me.authenticated);
      this.jar.save();
      return { authenticated: this.signedIn, anonymous: Boolean(me.anonymous) };
    } catch (err) {
      throw mapProviderError({ provider: "adot", label: "에이닷올", err });
    }
  }

  async getAuthStatus(): Promise<ProviderAuthStatus> {
    const me = await this.ensureSession();
    return {
      provider: "adot",
      authenticated: me.authenticated,
      anonymous: me.anonymous,
      cookiePath: this.jar.filePath ?? "",
    };
  }

  async chat(input: ProviderChatInput): Promise<ProviderChatOutput> {
    const t0 = Date.now();
    const me = await this.ensureSession(input.signal);
    const isGuest = !me.authenticated;

    let convId: ProviderConvId | undefined = input.conversationId;
    if (!convId) {
      try {
        const created = await this.http.requestJson(
          {
            url: `${this.baseUrl}/api/v1/conversations`,
            method: "POST",
            headers: this.headers("application/json", true),
            json: { agent_id: this.agentId },
            signal: input.signal,
          },
          AdotConvSchema,
        );
        convId = asProviderConvId(created.id);
      } catch (err) {
        throw mapProviderError({ provider: "adot", label: "에이닷올", err });
      }
    }

    let response: Response;
    try {
      response = await this.http.requestStream({
        url: `${this.baseUrl}/api/v1/events?agent_id=${encodeURIComponent(this.agentId)}`,
        method: "POST",
        followRedirects: false,
        headers: this.headers("text/event-stream", true),
        json: {
          dialog_id: generateUuidV7(),
          metadata: { conversation_id: convId, agent_id: this.agentId },
          context: { client: { channel: "web" }, member: { is_guest: isGuest } },
          message: { role: "user", content: [{ type: "text", text: input.prompt }] },
        },
        signal: input.signal,
      });
    } catch (err) {
      throw mapProviderError({ provider: "adot", label: "에이닷올", err });
    }

    const chunks: string[] = [];
    const sources: SourceCitation[] = [];
    const seenUrls = new Set<string>();
    if (response.body) {
      await parseSseStream(
        response.body,
        (ev) =>
          handleAdotSseEvent({
            ev,
            chunks,
            seenUrls,
            sources,
            onDelta: input.onDelta,
            onStatus: input.onStatus,
          }),
        input.signal,
      );
    }

    this.jar.save();
    return {
      provider: "adot",
      conversationId: convId,
      text: chunks.join(""),
      sources,
      latencyMs: Date.now() - t0,
    };
  }
}
