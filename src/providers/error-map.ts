import { getAuthGuide } from "../auth/curl-import.ts";
import { ModuAuthError, ModuHttpError, ModuProviderError } from "../core/errors.ts";
import type { ProviderId } from "../core/types.ts";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function mapProviderError(options: {
  readonly provider: ProviderId;
  readonly label: string;
  readonly err: unknown;
}): ModuAuthError | ModuProviderError {
  const { provider, label, err } = options;
  if (err instanceof ModuAuthError || err instanceof ModuProviderError) {
    return err;
  }
  if (err instanceof ModuHttpError) {
    if (err.status === 401) {
      return new ModuAuthError({
        provider,
        message: `${label} 인증 필요 (HTTP 401)`,
        guidance: getAuthGuide(provider),
        cause: err,
      });
    }
    const quotaHit =
      err.status === 403 || err.status === 429 || err.bodyText.includes("anon_quota_exceeded");
    const notFound = err.status === 404 || err.status === 410;
    return new ModuProviderError({
      provider,
      status: err.status,
      isQuotaExceeded: quotaHit,
      isSessionNotFound: notFound,
      message: `${label} HTTP ${err.status}: ${err.bodyText.slice(0, 160)}`,
      cause: err,
    });
  }
  return new ModuProviderError({
    provider,
    message: `${label} 네트워크 오류: ${err instanceof Error ? err.message : String(err)}`,
    cause: err,
  });
}
