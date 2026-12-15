import { assertNever, type ProviderId } from "../core/types.ts";

const CURL_COOKIE_PATTERNS: readonly RegExp[] = [
  /(?:-H|--header)\s+['"]cookie:\s*([^'"]+)['"]/i,
  /(?:-b|--cookie)\s+['"]([^'"]+)['"]/i,
  /(?:-H|--header)\s+\^"cookie:\s*([^"]+)\^"/i,
];

export function extractCookieFromCurl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    return "";
  }
  for (const pattern of CURL_COOKIE_PATTERNS) {
    const match = pattern.exec(trimmed);
    const group = match?.[1]?.trim();
    if (group) {
      return group;
    }
  }
  if (
    trimmed.includes("=") &&
    !trimmed.includes("\n") &&
    !trimmed.toLowerCase().startsWith("curl ")
  ) {
    return trimmed;
  }
  return "";
}

export function getAuthGuide(provider: ProviderId): string {
  switch (provider) {
    case "adot":
      return 'SKT A.ll (all.adot.ai) works anonymously out of the box. For a personal account, log in on all.adot.ai in your browser, Copy as cURL, and run: modu auth import-curl adot --raw "<cURL>"';
    case "eeum":
      return 'Daum EumCube (eeumcube.daum.net) works anonymously up to free quota. To unlock logged-in limits, log in on eeumcube.daum.net, Copy as cURL, and run: modu auth import-curl eeum --raw "<cURL>"';
    case "talktalk":
      return 'Kakao TalkTalk Doctor (ai4all.kakao.com) requires a Kakao login cookie. Open ai4all.kakao.com in your browser, log in, Copy as cURL for an API request, and run: modu auth import-curl talktalk --raw "<cURL>"';
    default:
      return assertNever(provider);
  }
}
