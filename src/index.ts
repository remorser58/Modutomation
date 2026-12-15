export { version as MODUTOMATION_VERSION } from "../package.json";

export { createModuRuntime, type ModuRuntime } from "./runtime.ts";
export { createGatewayApp } from "./gateway/app.ts";
export { createModuMcpServer } from "./mcp/tools.ts";
export { MODEL_CATALOG, resolveModelSpec } from "./core/catalog.ts";
export { maskSecrets, maskSecretText } from "./core/secret-shield.ts";
export {
  HARNESS_TARGETS,
  PROVIDER_IDS,
  RESEARCH_MODES,
  type ChatMessage,
  type ChatResult,
  type ContextStrategy,
  type HarnessTarget,
  type ProviderId,
  type ResearchMode,
  type SessionId,
} from "./core/types.ts";
