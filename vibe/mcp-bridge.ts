/**
 * Local Streamable-HTTP MCP server that offers omp's tools to Vibe. Each Vibe
 * session gets its own unguessable route; the server listens on 127.0.0.1 only.
 * Calls are answered from results omp already produced (see host.ts), so a
 * response never waits on a tool and Vibe's tool deadlines do not apply.
 */
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export type McpContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

export interface McpToolOutput {
  content: McpContent[];
  isError: boolean;
}

export interface McpRoute {
  tools(): readonly McpToolDefinition[];
  call(name: string, args: Record<string, unknown>): Promise<McpToolOutput>;
}

const MAX_BODY_BYTES = 32 * 1024 * 1024;
const DEFAULT_PROTOCOL = "2025-06-18";

export class McpBridge {
  readonly #server: Server;
  readonly #routes = new Map<string, McpRoute>();
  readonly port: number;

  private constructor(server: Server, port: number) {
    this.#server = server;
    this.port = port;
  }

  static async start(): Promise<McpBridge> {
    let bridge: McpBridge | undefined;
    const server = createServer((request, response) => {
      if (bridge) void bridge.#handle(request, response);
      else reply(response, 503);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    server.unref();
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("MCP bridge has no TCP address");
    bridge = new McpBridge(server, address.port);
    return bridge;
  }

  /** Serve `route` at a fresh secret URL until `remove` is called. */
  add(route: McpRoute): { url: string; remove(): void } {
    const token = randomBytes(24).toString("hex");
    this.#routes.set(token, route);
    return { url: `http://127.0.0.1:${this.port}/mcp/${token}`, remove: () => this.#routes.delete(token) };
  }

  close(): void {
    this.#routes.clear();
    this.#server.close();
  }

  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const match = /^\/mcp\/([0-9a-f]{48})$/.exec(request.url ?? "");
    const route = match ? this.#routes.get(match[1]!) : undefined;
    if (!route) return reply(response, 404);
    if (request.method === "DELETE") return reply(response, 200);
    if (request.method !== "POST") return reply(response, 405);
    let message: unknown;
    try {
      message = JSON.parse(await readBody(request));
    } catch {
      return reply(response, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    }
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      return reply(response, 400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } });
    }
    const { id, method, params } = message as { id?: unknown; method?: unknown; params?: unknown };
    if (id === undefined) return reply(response, 202);
    const answer = (body: object) => reply(response, 200, { jsonrpc: "2.0", id, ...body });
    const args = params && typeof params === "object" ? params as Record<string, unknown> : {};
    switch (method) {
      case "initialize":
        return answer({
          result: {
            protocolVersion: typeof args.protocolVersion === "string" ? args.protocolVersion : DEFAULT_PROTOCOL,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: "omp", version: "1" },
          },
        });
      case "ping":
        return answer({ result: {} });
      case "tools/list":
        return answer({ result: { tools: route.tools() } });
      case "tools/call": {
        const name = typeof args.name === "string" ? args.name : "";
        const input = args.arguments && typeof args.arguments === "object" && !Array.isArray(args.arguments)
          ? args.arguments as Record<string, unknown>
          : {};
        try {
          return answer({ result: await route.call(name, input) });
        } catch (error) {
          const text = error instanceof Error ? error.message : "Tool call failed";
          return answer({ result: { content: [{ type: "text", text }], isError: true } });
        }
      }
      default:
        return answer({ error: { code: -32601, message: `Method not found: ${String(method)}` } });
    }
  }
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("body too large"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

function reply(response: ServerResponse, status: number, body?: object): void {
  if (body === undefined) {
    response.writeHead(status).end();
    return;
  }
  const data = JSON.stringify(body);
  response.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(data) }).end(data);
}
