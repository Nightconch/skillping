// Runs the real SkillPing MCP server in-process (same tools, schemas and handlers as the shipped
// server) and exposes it over localhost HTTP so a stdio proxy launched by Codex can reach it.
// Keeping one engine per persona preserves the in-memory staging that real Codex keeps between
// the UserPromptSubmit hook and the model's observe_turn call.
import http from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../dist/mcp/server.js";

export async function startBridge({ engine, onCall }) {
  const server = createMcpServer(engine);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "skillping-eval-bridge", version: "1.0.0" });
  await client.connect(clientSide);
  const tools = await client.listTools();

  const httpServer = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    try {
      const request = body ? JSON.parse(body) : {};
      let payload;
      if (req.url === "/list") payload = tools;
      else if (req.url === "/call") {
        const startedAt = performance.now();
        const result = await client.callTool({ name: request.name, arguments: request.arguments ?? {} });
        await onCall?.({ name: request.name, arguments: request.arguments ?? {}, result, ms: performance.now() - startedAt });
        payload = result;
      } else { res.writeHead(404).end(); return; }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(payload));
    } catch (error) {
      res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ error: String(error?.stack ?? error) }));
    }
  });
  await new Promise(resolve => httpServer.listen(0, "127.0.0.1", resolve));
  const { port } = httpServer.address();
  return {
    url: `http://127.0.0.1:${port}`,
    call: (name, args) => client.callTool({ name, arguments: args }),
    async close() {
      await new Promise(resolve => httpServer.close(resolve));
      await client.close();
      await server.close();
    }
  };
}
