import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { ModuRuntime } from "../runtime.ts";
import { createModuMcpServer } from "./tools.ts";

export async function runStdioMcpServer(runtime: ModuRuntime): Promise<void> {
  const server = createModuMcpServer(runtime);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
