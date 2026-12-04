#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { OpencodeRunner } from "./opencode-runner.js";
import { TunnelStore } from "./store.js";
import { registerTunnelTools } from "./tools.js";

async function main(): Promise<void> {
  const config = loadConfig(process.argv.slice(2));
  const store = new TunnelStore(config);
  const runner = new OpencodeRunner(config, store);

  const server = new McpServer({
    name: "mcp-tunnel",
    version: "1.0.0",
  });

  registerTunnelTools(server, config, store, runner);

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`[mcp-tunnel] fatal error: ${(err as Error).stack || err}\n`);
  process.exit(1);
});
