import { timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { ZodError } from "zod";
import {
  ModuAuthError,
  ModuHarnessError,
  ModuProviderError,
  ModuSessionError,
  ModuValidationError,
} from "../core/errors.ts";
import { handleMcpHttpRequest } from "../mcp/http.ts";
import type { ModuRuntime } from "../runtime.ts";
import { SessionBusyError } from "../session/manager.ts";
import { registerAdminRoutes, defaultIsLoopbackRequest } from "./routes-admin.ts";
import { registerBothubRoutes } from "./routes-bothub.ts";
import { registerOpenAiRoutes } from "./routes-openai.ts";
import { registerResponsesRoute } from "./routes-responses.ts";

const DEFAULT_PUBLIC_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../public");

function constantTimeTokenMatch(headerVal: string | undefined, expectedKey: string): boolean {
  const actual = headerVal ?? "";
  const expected = `Bearer ${expectedKey}`;
  const actualBuf = Buffer.from(actual);
  const expectedBuf = Buffer.from(expected);
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return timingSafeEqual(actualBuf, expectedBuf);
}

function readPublicAsset(publicDir: string, relName: string): string | undefined {
  const full = join(publicDir, relName);
  if (!existsSync(full)) {
    return undefined;
  }
  return readFileSync(full, "utf8");
}

function errorStatusFromError(err: unknown): {
  readonly status: number;
  readonly code: string;
  readonly type: string;
  readonly msg: string;
} {
  if (err instanceof ZodError) {
    return {
      status: 400,
      code: "validation_error",
      type: "invalid_request_error",
      msg: err.issues.map((i) => i.message).join("; "),
    };
  }
  if (err instanceof ModuValidationError || err instanceof ModuHarnessError) {
    return {
      status: 400,
      code: "validation_error",
      type: "invalid_request_error",
      msg: err.message,
    };
  }
  if (err instanceof ModuAuthError) {
    return {
      status: 401,
      code: "login_required",
      type: "authentication_error",
      msg: `${err.message} (${err.guidance})`,
    };
  }
  if (err instanceof SessionBusyError) {
    return { status: 409, code: "session_busy", type: "conflict_error", msg: err.message };
  }
  if (err instanceof ModuSessionError) {
    return { status: 404, code: "session_not_found", type: "not_found_error", msg: err.message };
  }
  if (err instanceof ModuProviderError) {
    if (err.cause instanceof ModuAuthError || err.status === 401) {
      return {
        status: 401,
        code: "login_required",
        type: "authentication_error",
        msg: err.message,
      };
    }
    if (err.isQuotaExceeded || err.status === 429 || err.status === 403) {
      return {
        status: 429,
        code: err.isQuotaExceeded ? "quota_exhausted" : "provider_cooldown",
        type: "rate_limit_error",
        msg: err.message,
      };
    }
    return {
      status: err.status ?? 502,
      code: "upstream_error",
      type: "upstream_error",
      msg: err.message,
    };
  }
  return {
    status: 500,
    code: "internal_error",
    type: "internal_error",
    msg: err instanceof Error ? err.message : "Internal server error",
  };
}

export function createGatewayApp(
  runtime: ModuRuntime,
  options?: {
    readonly publicDir?: string | undefined;
    readonly isLoopback?: ((c: Context) => boolean) | undefined;
  },
): Hono {
  const app = new Hono();
  const publicDir = options?.publicDir ?? DEFAULT_PUBLIC_DIR;
  const isLoopback = options?.isLoopback ?? defaultIsLoopbackRequest;

  app.use(
    "*",
    cors({
      origin: "*",
      allowMethods: ["GET", "POST", "DELETE", "HEAD", "OPTIONS"],
      allowHeaders: [
        "Authorization",
        "Content-Type",
        "X-Modu-Session-Id",
        "X-Modu-Conversation-Id",
        "X-Modu-Cwd",
        "Idempotency-Key",
        "X-Modutomation-Account",
        "X-Modutomation-No-Fallback",
        "Mcp-Session-Id",
      ],
      exposeHeaders: [
        "X-Modu-Session-Id",
        "X-Modu-Provider",
        "X-Modu-Model",
        "X-Modu-Context-Strategy",
        "X-Modu-Latency-Ms",
        "X-Modu-Fallback-Used",
        "X-Modu-Harness-Synced",
        "X-Modutomation-Idempotency",
        "X-Modutomation-Account",
      ],
    }),
  );

  const authMiddleware = async (
    c: Context,
    next: () => Promise<void>,
  ): Promise<Response | void> => {
    if (c.req.path === "/v1/health" || !runtime.config.apiKey) {
      await next();
      return undefined;
    }
    if (!constantTimeTokenMatch(c.req.header("authorization"), runtime.config.apiKey)) {
      return c.json({ error: { message: "Invalid API key.", type: "authentication_error" } }, 401);
    }
    await next();
    return undefined;
  };

  app.use("/v1/*", authMiddleware);
  app.use("/mcp", authMiddleware);

  const serveIndex = (c: Context): Response => {
    const html = readPublicAsset(publicDir, "index.html");
    if (!html) {
      return c.json({ status: "ok", service: "modutomation" });
    }
    return c.html(html);
  };

  app.get("/", (c) => {
    if (c.req.header("accept")?.includes("application/json")) {
      return c.json({
        status: "ok",
        service: "modutomation",
        providers: runtime.router.getStats(),
      });
    }
    return serveIndex(c);
  });
  app.get("/dashboard", serveIndex);
  app.get("/health", (c) => c.json({ status: "ok", service: "modutomation" }));

  app.get("/assets/styles.css", (c) => {
    const css = readPublicAsset(publicDir, "styles.css");
    return css ? c.text(css, 200, { "Content-Type": "text/css; charset=utf-8" }) : c.notFound();
  });

  app.get("/assets/app.js", (c) => {
    const js = readPublicAsset(publicDir, "app.js");
    return js
      ? c.text(js, 200, { "Content-Type": "application/javascript; charset=utf-8" })
      : c.notFound();
  });

  registerOpenAiRoutes(app, runtime);
  registerBothubRoutes(app, runtime);
  registerResponsesRoute(app, runtime);
  registerAdminRoutes(app, runtime, isLoopback);

  app.all("/mcp", (c) => handleMcpHttpRequest(c, runtime));

  app.onError((err) => {
    const mapped = errorStatusFromError(err);
    const status = mapped.status >= 400 && mapped.status <= 599 ? mapped.status : 500;
    return new Response(
      JSON.stringify({ error: { code: mapped.code, message: mapped.msg, type: mapped.type } }),
      {
        status,
        headers: { "Content-Type": "application/json; charset=utf-8" },
      },
    );
  });

  return app;
}
