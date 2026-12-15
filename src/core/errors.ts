import type { ProviderId } from "./types.ts";

export class ModuError extends Error {
  readonly code: string;

  constructor(code: string, message: string, options?: { readonly cause?: unknown }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "ModuError";
    this.code = code;
  }
}

export class ModuProviderError extends ModuError {
  readonly provider: ProviderId;
  readonly status: number | undefined;
  readonly retryAfterSec: number | undefined;
  readonly isQuotaExceeded: boolean;
  readonly isSessionNotFound: boolean;

  constructor(options: {
    readonly provider: ProviderId;
    readonly message: string;
    readonly status?: number | undefined;
    readonly retryAfterSec?: number | undefined;
    readonly isQuotaExceeded?: boolean | undefined;
    readonly isSessionNotFound?: boolean | undefined;
    readonly cause?: unknown;
  }) {
    super("PROVIDER_ERROR", options.message, { cause: options.cause });
    this.name = "ModuProviderError";
    this.provider = options.provider;
    this.status = options.status;
    this.retryAfterSec = options.retryAfterSec;
    this.isQuotaExceeded = options.isQuotaExceeded ?? false;
    this.isSessionNotFound = options.isSessionNotFound ?? false;
  }
}

export class ModuAuthError extends ModuError {
  readonly provider: ProviderId;
  readonly guidance: string;

  constructor(options: {
    readonly provider: ProviderId;
    readonly message: string;
    readonly guidance: string;
    readonly cause?: unknown;
  }) {
    super("AUTH_REQUIRED", options.message, { cause: options.cause });
    this.name = "ModuAuthError";
    this.provider = options.provider;
    this.guidance = options.guidance;
  }
}

export class ModuSessionError extends ModuError {
  readonly sessionId: string | undefined;

  constructor(
    message: string,
    options?: { readonly sessionId?: string | undefined; readonly cause?: unknown },
  ) {
    super("SESSION_ERROR", message, { cause: options?.cause });
    this.name = "ModuSessionError";
    this.sessionId = options?.sessionId;
  }
}

export class ModuHarnessError extends ModuError {
  readonly target: string;

  constructor(target: string, message: string, options?: { readonly cause?: unknown }) {
    super("HARNESS_ERROR", message, { cause: options?.cause });
    this.name = "ModuHarnessError";
    this.target = target;
  }
}

export class ModuConfigError extends ModuError {
  readonly configPath: string | undefined;

  constructor(
    message: string,
    options?: { readonly configPath?: string | undefined; readonly cause?: unknown },
  ) {
    super("CONFIG_ERROR", message, { cause: options?.cause });
    this.name = "ModuConfigError";
    this.configPath = options?.configPath;
  }
}

export class ModuValidationError extends ModuError {
  readonly field: string | undefined;

  constructor(
    message: string,
    options?: { readonly field?: string | undefined; readonly cause?: unknown },
  ) {
    super("VALIDATION_ERROR", message, { cause: options?.cause });
    this.name = "ModuValidationError";
    this.field = options?.field;
  }
}

export class ModuHttpError extends ModuError {
  readonly status: number;
  readonly url: string;
  readonly bodyText: string;

  constructor(options: {
    readonly status: number;
    readonly url: string;
    readonly bodyText: string;
    readonly cause?: unknown;
  }) {
    super(
      "HTTP_ERROR",
      `HTTP ${options.status} from ${options.url}: ${options.bodyText.slice(0, 200)}`,
      {
        cause: options.cause,
      },
    );
    this.name = "ModuHttpError";
    this.status = options.status;
    this.url = options.url;
    this.bodyText = options.bodyText;
  }
}
