import { ZodError } from "zod";
import {
  ModuAuthError,
  ModuConfigError,
  ModuHarnessError,
  ModuProviderError,
  ModuValidationError,
} from "../core/errors.ts";

export const EXIT_CODE = {
  OK: 0,
  ERROR: 1,
  USAGE: 2,
  AUTH: 3,
  QUOTA: 4,
  APPROVAL: 5,
} as const;

export type ExitCode = (typeof EXIT_CODE)[keyof typeof EXIT_CODE];

function classifyProviderError(err: ModuProviderError, seen: Set<unknown>): ExitCode {
  if (seen.has(err)) {
    return EXIT_CODE.ERROR;
  }
  seen.add(err);
  if (err.cause instanceof ModuAuthError || err.status === 401) {
    return EXIT_CODE.AUTH;
  }
  if (err.isQuotaExceeded || err.status === 429 || err.status === 403) {
    return EXIT_CODE.QUOTA;
  }
  if (err.cause instanceof ModuProviderError) {
    return classifyProviderError(err.cause, seen);
  }
  return EXIT_CODE.ERROR;
}

export function classifyExitCode(err: unknown): ExitCode {
  if (
    err instanceof ZodError ||
    err instanceof ModuValidationError ||
    err instanceof ModuHarnessError ||
    err instanceof ModuConfigError
  ) {
    return EXIT_CODE.USAGE;
  }
  if (err instanceof ModuAuthError) {
    return EXIT_CODE.AUTH;
  }
  if (err instanceof ModuProviderError) {
    return classifyProviderError(err, new Set());
  }
  return EXIT_CODE.ERROR;
}
