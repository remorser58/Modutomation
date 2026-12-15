import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import { toRawRow } from "../session/store-mappers.ts";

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
  readonly messages: readonly { readonly role: string; readonly content: string }[];
  readonly userKey?: string | undefined;
}): string {
  const canonical = JSON.stringify({
    model: input.model,
    account: input.account ?? "",
    noFallback: input.noFallback,
    messages: input.messages.map((m) => ({ role: m.role, content: m.content })),
    userKey: input.userKey ?? "",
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

    return run();
  }

  complete(options: {
    readonly idemKey: string;
    readonly statusCode: number;
    readonly responseJson: string;
    readonly headers?: Readonly<Record<string, string>> | undefined;
    readonly provider?: string | undefined;
  }): void {
    const now = new Date().toISOString();
    this.db
      .query(
        `UPDATE gateway_idempotency
         SET state = 'completed', status_code = ?, response_json = ?, headers_json = ?, provider = ?, updated_at = ?
         WHERE idem_key = ?`,
      )
      .run(
        options.statusCode,
        options.responseJson,
        JSON.stringify(options.headers ?? {}),
        options.provider ?? null,
        now,
        options.idemKey,
      );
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
         WHERE idem_key = ?`,
      )
      .run(options.state, options.statusCode, options.responseJson, now, options.idemKey);
  }
}
