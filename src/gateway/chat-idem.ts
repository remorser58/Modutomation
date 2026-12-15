import type { Context } from "hono";
import { ModuAuthError, ModuProviderError } from "../core/errors.ts";
import type { ChatMessage } from "../core/types.ts";
import type { ModuRuntime } from "../runtime.ts";
import { computeChatRequestHash } from "./idempotency.ts";

function classifyError(err: unknown): {
  readonly status: 401 | 429 | 502;
  readonly code: string;
  readonly type: string;
  readonly msg: string;
  readonly idemState: "failed" | "unknown";
} {
  if (err instanceof ModuAuthError) {
    return {
      status: 401,
      code: "login_required",
      type: "authentication_error",
      msg: `${err.message} (${err.guidance})`,
      idemState: "failed",
    };
  }
  if (err instanceof ModuProviderError) {
    if (err.cause instanceof ModuAuthError || err.status === 401) {
      return {
        status: 401,
        code: "login_required",
        type: "authentication_error",
        msg: err.message,
        idemState: "failed",
      };
    }
    if (err.isQuotaExceeded || err.status === 429 || err.status === 403) {
      return {
        status: 429,
        code: err.isQuotaExceeded ? "quota_exhausted" : "provider_cooldown",
        type: "rate_limit_error",
        msg: err.message,
        idemState: "failed",
      };
    }
  }
  return {
    status: 502,
    code: "upstream_unknown",
    type: "upstream_error",
    msg: err instanceof Error ? err.message : "Upstream failure",
    idemState: "unknown",
  };
}

function readHeadersMap(headersJson: string): Record<string, string> {
  const out: Record<string, string> = { "Content-Type": "application/json; charset=utf-8" };
  try {
    const parsed: unknown = JSON.parse(headersJson);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === "string") {
          out[k] = v;
        }
      }
    }
  } catch {
    // no-excuse-ok: catch (malformed stored header JSON ignored during replay)
  }
  return out;
}

export function tryBeginChatIdempotency(options: {
  readonly c: Context;
  readonly runtime: ModuRuntime;
  readonly idemKey: string;
  readonly reqModel: string;
  readonly pinnedAccount?: string | undefined;
  readonly allowFallbacks?: boolean | undefined;
  readonly coreMessages: readonly ChatMessage[];
  readonly userKey?: string | undefined;
}): Response | undefined {
  const { c, runtime, idemKey, pinnedAccount } = options;
  const reqHash = computeChatRequestHash({
    model: options.reqModel,
    account: pinnedAccount,
    noFallback: options.allowFallbacks === false,
    messages: options.coreMessages,
    userKey: options.userKey,
  });
  const begin = runtime.idempotency.begin(idemKey, reqHash);
  if (begin.kind === "conflict") {
    return c.json(
      {
        error: {
          code: "idempotency_conflict",
          message: "Idempotency-Key already used with different request parameters.",
          type: "invalid_request_error",
        },
      },
      409,
    );
  }
  if (begin.kind === "unknown") {
    c.header("X-Modutomation-Idempotency", "unknown");
    return c.json(
      {
        error: {
          code: "unknown_delivery",
          message: "Previous delivery outcome is unknown; not resent.",
          type: "upstream_error",
        },
      },
      409,
    );
  }
  if (begin.kind === "replay") {
    const hdrs = readHeadersMap(begin.headersJson);
    if (pinnedAccount) {
      hdrs["X-Modutomation-Account"] = pinnedAccount;
    }
    hdrs["X-Modutomation-Idempotency"] = "replayed";
    return c.body(begin.responseJson, 200, hdrs);
  }
  return undefined;
}

export function recordIdempotentErrorResponse(options: {
  readonly c: Context;
  readonly runtime: ModuRuntime;
  readonly idemKey: string;
  readonly err: unknown;
}): Response {
  const mapped = classifyError(options.err);
  const errBody = JSON.stringify({
    error: { code: mapped.code, message: mapped.msg, type: mapped.type },
  });
  options.runtime.idempotency.markFailed({
    idemKey: options.idemKey,
    state: mapped.idemState,
    statusCode: mapped.status,
    responseJson: errBody,
  });
  const errHeaders: Record<string, string> = { "Content-Type": "application/json; charset=utf-8" };
  if (mapped.idemState === "unknown") {
    errHeaders["X-Modutomation-Idempotency"] = "unknown";
  }
  return options.c.body(errBody, mapped.status, errHeaders);
}
