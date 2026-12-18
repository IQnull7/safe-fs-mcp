import { McpServer } from "@modelcontextprotocol/server";

export function createServer(): McpServer {
  const server = new McpServer({
    name: "safe-fs-mcp",
    version: "0.1.0",
  });

  server.registerTool(
    "ping",
    {
      description: "Health check tool that replies with pong.",
    },
    async () => {
      return {
        content: [{ type: "text", text: "pong" }],
      };
    }
  );

  return server;
}