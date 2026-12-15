import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractCookieFromCurl } from "../src/auth/curl-import.ts";
import { maskSecrets } from "../src/core/secret-shield.ts";
import { CookieJar } from "../src/http/cookie-jar.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "modu-cookie-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("CookieJar", () => {
  it("enforces __Host- exact-host rule, domain suffix matching, and expiry pruning", () => {
    const dir = makeTempDir();
    const jarPath = join(dir, "cookies.json");
    const jar = new CookieJar(jarPath);
    const now = 1_700_000_000_000;

    jar.applySetCookies(
      "https://eeumcube.daum.net/moai?w=ai",
      [
        "__Host-ai_sid=sid-123; Path=/; Secure; HttpOnly",
        "shared=ok; Domain=daum.net; Path=/; Max-Age=60",
        "expired=bye; Domain=daum.net; Path=/; Max-Age=0",
      ],
      now,
    );

    expect(jar.getCookieHeader("https://eeumcube.daum.net/ai/moai/stream", now)).toBe(
      "__Host-ai_sid=sid-123; shared=ok",
    );
    expect(jar.getCookieHeader("https://other.daum.net/", now)).toBe("shared=ok");
    expect(jar.getCookieHeader("https://other.daum.net/", now + 61_000)).toBe("");

    jar.save();
    const reloaded = new CookieJar(jarPath);
    expect(reloaded.hasCookie("__Host-ai_sid", now)).toBe(true);
  });
});

describe("extractCookieFromCurl", () => {
  it("extracts cookie strings from POSIX, flag -b, Windows cmd, and raw headers", () => {
    expect(
      extractCookieFromCurl(
        "curl 'https://ai4all.kakao.com/api/v1/users/me' -H 'cookie: _kawlt=abc; foo=1'",
      ),
    ).toBe("_kawlt=abc; foo=1");
    expect(extractCookieFromCurl('curl https://x.test -b "sid=xyz; theme=dark"')).toBe(
      "sid=xyz; theme=dark",
    );
    expect(extractCookieFromCurl('curl ^"https://x.test^" -H ^"cookie: a=1; b=2^"')).toBe(
      "a=1; b=2",
    );
    expect(extractCookieFromCurl("raw_k=raw_v; second=2")).toBe("raw_k=raw_v; second=2");
    expect(extractCookieFromCurl("curl https://example.com")).toBe("");
  });
});

describe("Secret Shield", () => {
  it("masks credentials, cookies, private keys, and secret settings while keeping ordinary text intact", () => {
    const sample = [
      "Normal Korean response about 서울 날씨",
      "OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz123456",
      "cookie: _kawlt=very_secret_kakao_token; other=1",
      "Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----",
      "API_KEY = my-super-secret-value",
    ].join("\n");

    const result = maskSecrets(sample);
    expect(result.text).toContain("Normal Korean response about 서울 날씨");
    expect(result.text).not.toContain("abcdefghijklmnopqrstuvwxyz");
    expect(result.text).not.toContain("very_secret_kakao_token");
    expect(result.text).not.toContain("MIIEowIBAAKCAQEA");
    expect(result.text).not.toContain("my-super-secret-value");
    expect(result.masked).toContain("OpenAI key");
    expect(result.masked).toContain("session cookie");
    expect(result.masked).toContain("Bearer token");
    expect(result.masked).toContain("private key");
    expect(result.masked).toContain("secret setting");
  });
});
