import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { z } from "zod";
import { atomicWriteText } from "../core/config.ts";

const StoredCookieSchema = z.object({
  name: z.string().min(1),
  value: z.string(),
  domain: z.string().min(1),
  path: z.string().min(1),
  hostOnly: z.boolean(),
  secure: z.boolean(),
  httpOnly: z.boolean(),
  expiresAtMs: z.number().nullable(),
});

export type StoredCookie = z.infer<typeof StoredCookieSchema>;
const CookieFileSchema = z.array(StoredCookieSchema);

function parseSetCookieLine(rawLine: string, requestUrl: URL, nowMs: number): StoredCookie | null {
  const segments = rawLine.split(";");
  const first = segments[0]?.trim();
  if (!first) {
    return null;
  }
  const eqIdx = first.indexOf("=");
  if (eqIdx <= 0) {
    return null;
  }
  const name = first.slice(0, eqIdx).trim();
  const value = first.slice(eqIdx + 1).trim();
  if (!name) {
    return null;
  }

  let domain = requestUrl.hostname.toLowerCase();
  let hostOnly = true;
  let path = "/";
  let secure = false;
  let httpOnly = false;
  let expiresAtMs: number | null = null;

  for (const attr of segments.slice(1)) {
    const trimmed = attr.trim();
    if (!trimmed) {
      continue;
    }
    const attrEq = trimmed.indexOf("=");
    const attrName = (attrEq >= 0 ? trimmed.slice(0, attrEq) : trimmed).trim().toLowerCase();
    const attrVal = attrEq >= 0 ? trimmed.slice(attrEq + 1).trim() : "";

    if (attrName === "domain" && attrVal) {
      const cleaned = attrVal.replace(/^\.+/, "").toLowerCase();
      if (cleaned && (domain === cleaned || domain.endsWith(`.${cleaned}`))) {
        domain = `.${cleaned}`;
        hostOnly = false;
      }
    } else if (attrName === "path" && attrVal.startsWith("/")) {
      path = attrVal;
    } else if (attrName === "secure") {
      secure = true;
    } else if (attrName === "httponly") {
      httpOnly = true;
    } else if (attrName === "max-age") {
      const secs = Number(attrVal);
      if (Number.isFinite(secs)) {
        expiresAtMs = secs <= 0 ? 0 : nowMs + secs * 1000;
      }
    } else if (attrName === "expires" && expiresAtMs === null) {
      const parsed = Date.parse(attrVal);
      if (Number.isFinite(parsed)) {
        expiresAtMs = parsed;
      }
    }
  }

  if (name.startsWith("__Host-")) {
    domain = requestUrl.hostname.toLowerCase();
    hostOnly = true;
    path = "/";
    secure = true;
  }

  return { name, value, domain, path, hostOnly, secure, httpOnly, expiresAtMs };
}

function domainMatches(hostname: string, cookie: StoredCookie): boolean {
  const host = hostname.toLowerCase();
  if (cookie.hostOnly) {
    return host === cookie.domain;
  }
  const bare = cookie.domain.replace(/^\.+/, "");
  return host === bare || host.endsWith(`.${bare}`);
}

function pathMatches(reqPath: string, cookiePath: string): boolean {
  if (reqPath === cookiePath) {
    return true;
  }
  if (!reqPath.startsWith(cookiePath)) {
    return false;
  }
  return cookiePath.endsWith("/") || reqPath.charAt(cookiePath.length) === "/";
}

/**
 * Stateful per-provider cookie store with atomic persistence.
 * Mutation is the core purpose of this class (tracking Set-Cookie across redirects).
 */
export class CookieJar {
  private readonly cookies = new Map<string, StoredCookie>();
  readonly filePath: string | undefined;

  constructor(filePath?: string) {
    this.filePath = filePath;
    if (filePath && existsSync(filePath)) {
      this.load();
    }
  }

  private makeKey(domain: string, path: string, name: string): string {
    return `${domain}|${path}|${name}`;
  }

  private pruneExpired(nowMs: number): void {
    for (const [key, cookie] of this.cookies) {
      if (cookie.expiresAtMs !== null && cookie.expiresAtMs <= nowMs) {
        this.cookies.delete(key);
      }
    }
  }

  applySetCookies(url: string, setCookies: readonly string[], nowMs = Date.now()): void {
    const parsedUrl = new URL(url);
    for (const line of setCookies) {
      const cookie = parseSetCookieLine(line, parsedUrl, nowMs);
      if (!cookie) {
        continue;
      }
      const key = this.makeKey(cookie.domain, cookie.path, cookie.name);
      if (cookie.expiresAtMs !== null && cookie.expiresAtMs <= nowMs) {
        this.cookies.delete(key);
      } else {
        this.cookies.set(key, cookie);
      }
    }
  }

  getCookieHeader(url: string, nowMs = Date.now()): string {
    this.pruneExpired(nowMs);
    const parsedUrl = new URL(url);
    const isHttps = parsedUrl.protocol === "https:";
    const matched: StoredCookie[] = [];

    for (const cookie of this.cookies.values()) {
      if (cookie.secure && !isHttps) {
        continue;
      }
      if (!domainMatches(parsedUrl.hostname, cookie)) {
        continue;
      }
      if (!pathMatches(parsedUrl.pathname || "/", cookie.path)) {
        continue;
      }
      matched.push(cookie);
    }
    matched.sort((a, b) => b.path.length - a.path.length);
    return matched.map((c) => `${c.name}=${c.value}`).join("; ");
  }

  setFromHeader(options: {
    readonly rawCookie: string;
    readonly defaultDomain: string;
    readonly host: string;
    readonly secure?: boolean | undefined;
  }): void {
    const expiry = Date.now() + 86_400 * 180 * 1000;
    for (const part of options.rawCookie.split(";")) {
      const trimmed = part.trim();
      const eqIdx = trimmed.indexOf("=");
      if (eqIdx <= 0) {
        continue;
      }
      const name = trimmed.slice(0, eqIdx).trim();
      const value = trimmed.slice(eqIdx + 1).trim();
      if (!name) {
        continue;
      }
      const isHost = name.startsWith("__Host-");
      const domain = isHost ? options.host.toLowerCase() : options.defaultDomain.toLowerCase();
      const cookie: StoredCookie = {
        name,
        value,
        domain,
        path: "/",
        hostOnly: isHost || !domain.startsWith("."),
        secure: isHost ? true : (options.secure ?? true),
        httpOnly: true,
        expiresAtMs: expiry,
      };
      this.cookies.set(this.makeKey(cookie.domain, cookie.path, cookie.name), cookie);
    }
  }

  hasCookie(name: string, nowMs = Date.now()): boolean {
    this.pruneExpired(nowMs);
    for (const cookie of this.cookies.values()) {
      if (cookie.name === name) {
        return true;
      }
    }
    return false;
  }

  hasAnyCookie(names: readonly string[], nowMs = Date.now()): boolean {
    return names.some((name) => this.hasCookie(name, nowMs));
  }

  size(nowMs = Date.now()): number {
    this.pruneExpired(nowMs);
    return this.cookies.size;
  }

  clear(): void {
    this.cookies.clear();
    if (this.filePath && existsSync(this.filePath)) {
      try {
        unlinkSync(this.filePath);
      } catch (err) {
        if (err instanceof Error) {
          return;
        }
        throw err;
      }
    }
  }

  save(): void {
    if (!this.filePath) {
      return;
    }
    const items = Array.from(this.cookies.values());
    atomicWriteText(this.filePath, `${JSON.stringify(items, null, 2)}\n`, 0o600);
  }

  load(): void {
    if (!this.filePath || !existsSync(this.filePath)) {
      return;
    }
    try {
      const raw = readFileSync(this.filePath, "utf8");
      const checked = CookieFileSchema.safeParse(JSON.parse(raw));
      if (!checked.success) {
        return;
      }
      this.cookies.clear();
      for (const item of checked.data) {
        this.cookies.set(this.makeKey(item.domain, item.path, item.name), item);
      }
    } catch {
      // no-excuse-ok: catch (corrupt cookie file treated as empty session)
    }
  }
}
