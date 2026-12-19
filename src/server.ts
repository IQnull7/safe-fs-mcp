import { McpServer } from "@modelcontextprotocol/server";
import { registerTools } from "./tools.js";

export function createServer(): McpServer {
  const server = new McpServer({
    name: "safe-fs-mcp",
    version: "0.2.0",
  });

  registerTools(server)
  return server;
}