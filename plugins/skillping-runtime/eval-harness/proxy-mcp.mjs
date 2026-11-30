#!/usr/bin/env node
// Stdio MCP server that Codex launches as "skillping". It advertises exactly the tools of the
// in-process Runtime behind SKILLPING_BRIDGE_URL and forwards every call there unchanged.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const bridge = process.env.SKILLPING_BRIDGE_URL;
if (!bridge) { console.error("SKILLPING_BRIDGE_URL is required"); process.exit(1); }
const post = async (route, body) => {
  const response = await fetch(`${bridge}${route}`, { method: "POST", body: JSON.stringify(body ?? {}) });
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error ?? `bridge ${response.status}`);
  return payload;
};

const server = new Server({ name: "skillping-runtime", version: "0.2.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, () => post("/list"));
server.setRequestHandler(CallToolRequestSchema, request =>
  post("/call", { name: request.params.name, arguments: request.params.arguments }));
await server.connect(new StdioServerTransport());
