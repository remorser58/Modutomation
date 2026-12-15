import type { Context, Hono } from "hono";
import { extractCookieFromCurl } from "../auth/curl-import.ts";
import { ModuValidationError } from "../core/errors.ts";
import { PROVIDER_IDS, type ProviderId } from "../core/types.ts";
import { importHarnessIntoStore, parseHarnessSessionFile } from "../harness/importer.ts";
import { MODUTOMATION_VERSION } from "../index.ts";
import type { ModuRuntime } from "../runtime.ts";
import {
  AuthImportRequestSchema,
  SessionBranchRequestSchema,
  SessionImportRequestSchema,
} from "./schemas.ts";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]", "::ffff:127.0.0.1"]);

export function defaultIsLoopbackRequest(c: Context): boolean {
  if (c.req.header("x-forwarded-for") || c.req.header("forwarded") || c.req.header("x-real-ip")) {
    return false;
  }
  const hostHdr = (c.req.header("host") ?? "").split(":")[0]?.trim().toLowerCase() ?? "";
  if (hostHdr && !LOOPBACK_HOSTS.has(hostHdr)) {
    return false;
  }
  try {
    const parsedHost = new URL(c.req.url).hostname.toLowerCase();
    return LOOPBACK_HOSTS.has(parsedHost);
  } catch {
    // no-excuse-ok: catch (malformed request URL rejected as non-loopback)
    return false;
  }
}

function parseProviderParam(raw: string): ProviderId {
  const found = PROVIDER_IDS.find((p) => p === raw.trim().toLowerCase());
  if (!found) {
    throw new ModuValidationError(`지원하지 않는 프로바이더입니다: ${raw}`, { field: "provider" });
  }
  return found;
}

export function registerAdminRoutes(
  app: Hono,
  runtime: ModuRuntime,
  isLoopback: (c: Context) => boolean,
): void {
  app.get("/v1/health", (c) =>
    c.json({
      status: "ok",
      service: "modutomation",
      version: MODUTOMATION_VERSION,
      providers: runtime.router.getStats(),
      harnesses: runtime.harnessMirror.getDetectedStatus(),
    }),
  );

  app.get("/v1/stats", (c) =>
    c.json({
      service: "modutomation",
      version: MODUTOMATION_VERSION,
      providers: runtime.router.getStats(),
    }),
  );

  app.get("/v1/harness/status", (c) =>
    c.json({
      ...runtime.harnessMirror.getDetectedStatus(),
      recentLinks: runtime.store.links.listHarnessLinks().slice(0, 30),
    }),
  );

  app.get("/v1/sessions", (c) => {
    const limitParam = Number(c.req.query("limit") ?? "40");
    const limit = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(limitParam, 100) : 40;
    return c.json({ sessions: runtime.store.listSessions(limit) });
  });

  app.get("/v1/sessions/search", (c) => {
    const query = c.req.query("q") ?? "";
    const hits = query.trim() ? runtime.store.searchTurns(query, 25) : [];
    return c.json({ query, hits });
  });

  app.get("/v1/sessions/:id", (c) => {
    const { session, turns } = runtime.manager.getSessionOrThrow(c.req.param("id"));
    const summary = runtime.store.links.getSummary(session.id);
    const harnessLinks = runtime.store.links.listHarnessLinks(session.id);
    return c.json({ session, summary, harnessLinks, turns });
  });

  app.post("/v1/sessions/:id/branch", async (c) => {
    const rawBody: unknown = await c.req.json().catch(() => ({}));
    const body = SessionBranchRequestSchema.parse(rawBody);
    const branch = runtime.manager.branchSession(c.req.param("id"), {
      fromSeq: body.from_seq,
      title: body.title,
    });
    return c.json({ branch }, 201);
  });

  app.post("/v1/sessions/:id/compact", (c) => {
    const compacted = runtime.manager.compactSession(c.req.param("id"));
    return c.json(compacted);
  });

  app.post("/v1/sessions/import", async (c) => {
    const body = SessionImportRequestSchema.parse(await c.req.json());
    const parsed = parseHarnessSessionFile(body.platform, body.file_path);
    const session = importHarnessIntoStore({
      store: runtime.store,
      parsed,
      compactAfterTurns: runtime.config.compactAfterTurns,
      keepRecentTurns: runtime.config.keepRecentTurns,
    });
    return c.json({ session, importedTurns: parsed.turns.length }, 201);
  });

  app.get("/v1/auth/status", async (c) => {
    if (!isLoopback(c)) {
      return c.json({ error: { message: "Loopback only.", type: "forbidden" } }, 403);
    }
    const providers = await runtime.router.getAllAuthStatuses();
    return c.json({ providers });
  });

  app.post("/v1/auth/import-curl", async (c) => {
    if (!isLoopback(c)) {
      return c.json({ error: { message: "Loopback only.", type: "forbidden" } }, 403);
    }
    const body = AuthImportRequestSchema.parse(await c.req.json());
    const cookieVal = extractCookieFromCurl(body.raw) || body.raw.trim();
    if (!cookieVal) {
      throw new ModuValidationError("유효한 쿠키 문자열을 추출하지 못했습니다.", { field: "raw" });
    }
    runtime.router.getProvider(body.provider).setCookieHeader(cookieVal);
    runtime.breaker.clearCooldown(body.provider);
    return c.json({ ok: true, provider: body.provider });
  });

  app.delete("/v1/auth/:provider", (c) => {
    if (!isLoopback(c)) {
      return c.json({ error: { message: "Loopback only.", type: "forbidden" } }, 403);
    }
    const provider = parseProviderParam(c.req.param("provider"));
    runtime.router.getProvider(provider).clearSession();
    runtime.breaker.clearCooldown(provider);
    return c.json({ ok: true, provider });
  });
}
