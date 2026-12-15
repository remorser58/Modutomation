import type { Hono } from "hono";
import { PROVIDER_IDS } from "../core/types.ts";
import { MODUTOMATION_VERSION } from "../index.ts";
import type { ModuRuntime } from "../runtime.ts";

export function registerBothubRoutes(app: Hono, runtime: ModuRuntime): void {
  app.get("/v1/capabilities", (c) =>
    c.json({
      object: "modutomation.capabilities",
      service: "modutomation",
      version: MODUTOMATION_VERSION,
      contract_version: 1,
      backend: "http",
      protocols: {
        chat_completions: { supported: true, path: "/v1/chat/completions" },
        responses: { supported: true, path: "/v1/responses" },
        mcp: { supported: true, path: "/mcp" },
      },
      idempotency: {
        supported: true,
        header: "Idempotency-Key",
        receipt_header: "X-Modutomation-Idempotency",
        unknown_outcome: "not_resent",
        replay_completed: true,
        account_pin_in_fingerprint: true,
      },
      pooling: {
        enabled: true,
        id: "modu-providers",
        account_header: "X-Modutomation-Account",
      },
      fallback: {
        strict_no_fallback_header: "X-Modutomation-No-Fallback",
      },
    }),
  );

  app.get("/v1/pool", (c) => {
    // Hub admission is a local preflight. Only /v1/auth/status probes the upstreams.
    const stats = runtime.router.getStats();
    const signedIn = {
      adot: runtime.adot.isLoggedIn(),
      eeum: runtime.eeum.isLoggedIn(),
      talktalk: runtime.talktalk.hasAuth(),
    };
    const accounts = PROVIDER_IDS.map((id) => {
      const metric = stats[id];
      const authenticated = signedIn[id];
      const state =
        id === "talktalk" && !authenticated
          ? "login_required"
          : metric.cooldownRemainingSec > 0
            ? "cooldown"
            : "ready";
      return {
        id,
        state,
        authenticated,
        anonymous: id !== "talktalk" && !authenticated,
        cooldown_remaining_sec: metric.cooldownRemainingSec,
      };
    });
    return c.json({
      object: "modutomation.pool",
      id: "modu-providers",
      accounts,
    });
  });
}
