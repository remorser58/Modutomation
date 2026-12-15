import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import type { ChatMessage, ProviderId, ResearchMode } from "../core/types.ts";
import { toRawRow } from "../session/store-mappers.ts";
import type { OpenAiToolDef } from "./schemas.ts";

export type IdempotencyBeginResult =
  | { readonly kind: "proceed" }
  | {
      readonly kind: "replay";
      readonly statusCode: number;
      readonly responseJson: string;
      readonly headersJson: string;
      readonly provider: string | undefined;
    }
  | { readonly kind: "conflict" }
  | { readonly kind: "unknown"; readonly reason: string };

export function computeChatRequestHash(input: {
  readonly model: string;
  readonly account?: string | undefined;
  readonly noFallback: boolean;
  readonly messages: readonly ChatMessage[];
  readonly userKey?: string | undefined;
  readonly explicitSessionId?: string | undefined;
  readonly cwd?: string | undefined;
  readonly models?: readonly string[] | undefined;
  readonly fallbackOrder?: readonly ProviderId[] | undefined;
  readonly modeOverride?: ResearchMode | undefined;
  readonly stop?: string | readonly string[] | undefined;
  readonly tools?: readonly OpenAiToolDef[] | undefined;
  readonly toolChoice?: unknown;
  readonly responseFormat?: unknown;
}): string {
  // Keep the original field order for existing plain-text receipts. Omitted options stay absent.
  const canonical = JSON.stringify({
    model: input.model,
    account: input.account ?? "",
    noFallback: input.noFallback,
    messages: input.messages,
    userKey: input.userKey ?? "",
    explicitSessionId: input.explicitSessionId,
    cwd: input.cwd,
    models: input.models,
    fallbackOrder: input.fallbackOrder,
    modeOverride: input.modeOverride,
    stop: input.stop,
    tools: input.tools,
    toolChoice: input.toolChoice,
    responseFormat: input.responseFormat,
  });
  return createHash("sha256").update(canonical).digest("hex");
}

function strVal(val: unknown): string {
  return typeof val === "string" ? val : "";
}

function numVal(val: unknown): number {
  return typeof val === "number" ? val : 0;
}

export class GatewayIdempotencyStore {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  begin(idemKey: string, requestHash: string): IdempotencyBeginResult {
    const run = this.db.transaction((): IdempotencyBeginResult => {
      const existing = toRawRow(
        this.db.query("SELECT * FROM gateway_idempotency WHERE idem_key = ?").get(idemKey),
      );
      if (!existing) {
        const now = new Date().toISOString();
        this.db
          .query(
            `INSERT INTO gateway_idempotency (idem_key, request_hash, state, status_code, response_json, headers_json, provider, created_at, updated_at)
             VALUES (?, ?, 'in_flight', 0, '', '{}', NULL, ?, ?)`,
          )
          .run(idemKey, requestHash, now, now);
        return { kind: "proceed" };
      }

      const existingHash = strVal(existing["request_hash"]);
      if (existingHash !== requestHash) {
        return { kind: "conflict" };
      }

      const state = strVal(existing["state"]);
      if (state === "completed") {
        const providerRaw = strVal(existing["provider"]);
        return {
          kind: "replay",
          statusCode: numVal(existing["status_code"]) || 200,
          responseJson: strVal(existing["response_json"]),
          headersJson: strVal(existing["headers_json"]) || "{}",
          provider: providerRaw || undefined,
        };
      }

      return { kind: "unknown", reason: `Previous request state is ${state}` };
    });

    // Acquire the writer before reading so competing claims cannot upgrade stale WAL snapshots.
    return run.immediate();
  }

  releaseUnsent(idemKey: string): void {
    this.db
      .query("DELETE FROM gateway_idempotency WHERE idem_key = ? AND state = 'in_flight'")
      .run(idemKey);
  }

  complete(options: {
    readonly idemKey: string;
    readonly statusCode: number;
    readonly responseJson: string;
    readonly headers?: Readonly<Record<string, string>> | undefined;
    readonly provider?: string | undefined;
  }): void {
    const now = new Date().toISOString();
    const { changes } = this.db
      .query(
        `UPDATE gateway_idempotency
         SET state = 'completed', status_code = ?, response_json = ?, headers_json = ?, provider = ?, updated_at = ?
         WHERE idem_key = ? AND state = 'in_flight'`,
      )
      .run(
        options.statusCode,
        options.responseJson,
        JSON.stringify(options.headers ?? {}),
        options.provider ?? null,
        now,
        options.idemKey,
      );
    if (changes !== 1) {
      throw new Error("Cannot complete a request without an active idempotency claim.");
    }
  }

  markFailed(options: {
    readonly idemKey: string;
    readonly state: "failed" | "unknown";
    readonly statusCode: number;
    readonly responseJson: string;
  }): void {
    const now = new Date().toISOString();
    this.db
      .query(
        `UPDATE gateway_idempotency
         SET state = ?, status_code = ?, response_json = ?, updated_at = ?
         WHERE idem_key = ? AND state = 'in_flight'`,
      )
      .run(options.state, options.statusCode, options.responseJson, now, options.idemKey);
  }
}
