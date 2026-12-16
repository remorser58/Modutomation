import { join } from "node:path";
import {
  loadConfig,
  resolveConfigDir,
  resolveGatewayApiKey,
  type ModuConfig,
} from "./core/config.ts";
import type { HarnessTarget } from "./core/types.ts";
import { GatewayIdempotencyStore } from "./gateway/idempotency.ts";
import { HarnessMirrorService } from "./harness/registry.ts";
import { AdotProvider } from "./providers/adot.ts";
import { CircuitBreaker } from "./providers/circuit-breaker.ts";
import { EeumProvider } from "./providers/eeum.ts";
import { ProviderRouter } from "./providers/router.ts";
import { ToktokProvider } from "./providers/toktok.ts";
import { SessionManager } from "./session/manager.ts";
import { createMneMopiWriter } from "./session/mnemopi.ts";
import { SessionStore } from "./session/store.ts";

export type ModuRuntime = {
  readonly configDir: string;
  readonly config: ModuConfig;
  readonly adot: AdotProvider;
  readonly eeum: EeumProvider;
  readonly talktalk: ToktokProvider;
  readonly breaker: CircuitBreaker;
  readonly router: ProviderRouter;
  readonly store: SessionStore;
  readonly idempotency: GatewayIdempotencyStore;
  readonly harnessMirror: HarnessMirrorService;
  readonly manager: SessionManager;
  readonly close: () => void;
};

export function createModuRuntime(options?: {
  readonly configDir?: string | undefined;
  readonly dbPath?: string | undefined;
  readonly adotBaseUrl?: string | undefined;
  readonly eeumBaseUrl?: string | undefined;
  readonly eeumGatewayUrl?: string | undefined;
  readonly aoaBaseUrl?: string | undefined;
  readonly chatkitBaseUrl?: string | undefined;
  readonly homeDir?: string | undefined;
  readonly env?: Record<string, string | undefined> | undefined;
  readonly harnessRootOverrides?: Partial<Readonly<Record<HarnessTarget, string>>> | undefined;
  readonly nowMs?: (() => number) | undefined;
  readonly sleepFn?: ((ms: number) => Promise<void>) | undefined;
}): ModuRuntime {
  const configDir = resolveConfigDir({
    overrideDir: options?.configDir,
    env: options?.env,
    homeDir: options?.homeDir,
  });
  const loadedConfig = loadConfig(configDir);
  const resolvedApiKey = resolveGatewayApiKey(configDir, loadedConfig, options?.env);
  const config: ModuConfig =
    resolvedApiKey === loadedConfig.apiKey
      ? loadedConfig
      : { ...loadedConfig, apiKey: resolvedApiKey };

  const adot = new AdotProvider({
    baseUrl: options?.adotBaseUrl,
    configDir,
    timeoutMs: config.timeoutMs,
  });
  const eeum = new EeumProvider({
    baseUrl: options?.eeumBaseUrl,
    gatewayUrl: options?.eeumGatewayUrl,
    configDir,
    timeoutMs: config.timeoutMs,
    sleepFn: options?.sleepFn,
  });
  const talktalk = new ToktokProvider({
    aoaUrl: options?.aoaBaseUrl,
    chatkitUrl: options?.chatkitBaseUrl,
    configDir,
    timeoutMs: config.timeoutMs,
  });

  const breaker = new CircuitBreaker(options?.nowMs);
  const router = new ProviderRouter({
    providers: { adot, eeum, talktalk },
    breaker,
    fallbackOrder: config.fallbackOrder,
  });

  const store = new SessionStore(options?.dbPath ?? join(configDir, "modutomation.sqlite"));
  const idempotency = new GatewayIdempotencyStore(store.getDatabase());
  const harnessMirror = new HarnessMirrorService({
    store,
    config,
    pathOptions: {
      configDir,
      mirrorMode: config.harnessMirrorMode,
      env: options?.env,
      homeDir: options?.homeDir,
      rootOverrides: options?.harnessRootOverrides,
    },
  });

  const memoryWriter = createMneMopiWriter({
    env: options?.env,
    homeDir: options?.homeDir,
  });

  const manager = new SessionManager({
    store,
    router,
    config,
    harnessMirror,
    memoryWriter,
  });

  return {
    configDir,
    config,
    adot,
    eeum,
    talktalk,
    breaker,
    router,
    store,
    idempotency,
    harnessMirror,
    manager,
    close: (): void => {
      store.close();
    },
  };
}
