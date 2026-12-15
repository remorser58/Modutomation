import type { Hono } from "hono";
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

  app.get("/v1/pool", async (c) => {
    const statuses = await runtime.router.getAllAuthStatuses();
    const stats = runtime.router.getStats();
    const accounts = statuses.map((st) => {
      const metric = stats[st.provider];
      const state =
        st.provider === "talktalk" && !st.authenticated
          ? "login_required"
          : metric.cooldownRemainingSec > 0
            ? "cooldown"
            : "ready";
      return {
        id: st.provider,
        state,
        authenticated: st.authenticated,
        anonymous: st.anonymous,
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
