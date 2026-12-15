import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { Context } from "hono";
import type { ModuRuntime } from "../runtime.ts";
import { createModuMcpServer } from "./tools.ts";

export async function handleMcpHttpRequest(c: Context, runtime: ModuRuntime): Promise<Response> {
  const server = createModuMcpServer(runtime);
  const transport = new WebStandardStreamableHTTPServerTransport({
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    return await transport.handleRequest(c.req.raw);
  } finally {
    await transport.close();
    await server.close();
  }
}
