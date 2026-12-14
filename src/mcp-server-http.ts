import http from "node:http";
import type { AddressInfo } from "node:net";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { ConfigurationError } from "./types.js";
import { createPostgresMcpServer } from "./mcp-core.js";
import type { Logger } from "./logger.js";
import {
  checkHttpRequest,
  loadHttpConfig,
  type HttpCliOptions,
  type HttpServerConfig,
} from "./http-security.js";

export const MAX_REQUEST_BODY_BYTES = 4 * 1024 * 1024;

export type McpRequestHandler = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  parsedBody?: unknown,
) => Promise<void>;

function sendText(
  res: http.ServerResponse,
  status: number,
  message: string,
  headers: Record<string, string> = {},
): void {
  res.writeHead(status, { "Content-Type": "text/plain", ...headers });
  res.end(message);
}

/**
 * Create the HTTP server for the MCP endpoint. Every request is checked for an
 * allowed Host and Origin and, when configured, a valid bearer token before it
 * reaches the MCP transport.
 */
export function createHttpServer(
  config: HttpServerConfig,
  handleMcpRequest: McpRequestHandler,
  logger?: Logger,
): http.Server {
  return http.createServer((req, res) => {
    const rejection = checkHttpRequest(req, config);
    if (rejection) {
      logger?.warn("Rejected HTTP request", {
        status: rejection.status,
        reason: rejection.message,
        remoteAddress: req.socket.remoteAddress,
      });
      sendText(res, rejection.status, rejection.message, rejection.headers);
      return;
    }

    const path = (req.url ?? "").split("?")[0];
    if (path !== "/mcp") {
      sendText(res, 404, "Not Found");
      return;
    }

    if (req.method === "POST") {
      const chunks: Buffer[] = [];
      let size = 0;
      let aborted = false;
      req.on("data", (chunk: Buffer) => {
        if (aborted) return;
        size += chunk.length;
        if (size > MAX_REQUEST_BODY_BYTES) {
          aborted = true;
          sendText(res, 413, "Payload Too Large", { Connection: "close" });
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", async () => {
        if (aborted) return;
        const raw = Buffer.concat(chunks).toString("utf8");
        let parsed: unknown = undefined;
        try {
          parsed = raw ? JSON.parse(raw) : undefined;
        } catch {
          // ignore parse error; transport validates
        }
        await handleMcpRequest(req, res, parsed);
      });
      return;
    }

    if (req.method === "GET" || req.method === "DELETE") {
      void handleMcpRequest(req, res);
      return;
    }

    sendText(res, 405, "Method Not Allowed", { Allow: "GET, POST, DELETE" });
  });
}

export function listen(
  server: http.Server,
  config: Pick<HttpServerConfig, "host" | "port">,
): Promise<AddressInfo> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, () => {
      server.off("error", reject);
      resolve(server.address() as AddressInfo);
    });
  });
}

export async function startMcpServerHttp(
  cliOptions: HttpCliOptions = {},
): Promise<void> {
  // Validate HTTP settings before touching the database so insecure
  // configurations fail fast.
  let httpConfig: HttpServerConfig;
  try {
    httpConfig = loadHttpConfig(cliOptions);
  } catch (error) {
    if (error instanceof ConfigurationError) {
      console.error(`Configuration Error: ${error.message}`);
      process.exit(1);
    }
    throw error;
  }

  const { server: mcpServer, ctx } = createPostgresMcpServer("http");

  try {
    await ctx.db.testConnection();

    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await mcpServer.connect(transport);

    const nodeServer = createHttpServer(
      httpConfig,
      (req, res, body) => transport.handleRequest(req, res, body),
      ctx.logger,
    );

    const address = await listen(nodeServer, httpConfig);
    const displayHost = address.family === "IPv6" ? `[${address.address}]` : address.address;
    ctx.logger.info(
      `PostgreSQL MCP HTTP Server listening on http://${displayHost}:${address.port}/mcp`,
      {
        authentication: httpConfig.authToken ? "bearer token" : "none",
        allowedHosts: httpConfig.allowedHosts,
        allowedOrigins: httpConfig.allowedOrigins ?? "loopback origins",
      },
    );

    const shutdown = async (signal: string) => {
      ctx.logger.info(`Received ${signal}, shutting down gracefully...`);
      try {
        nodeServer.close();
        await ctx.db.close();
        ctx.logger.info("Shutdown complete");
        process.exit(0);
      } catch (error) {
        ctx.logger.error("Error during shutdown", error);
        process.exit(1);
      }
    };

    process.on("SIGINT", () => shutdown("SIGINT"));
    process.on("SIGTERM", () => shutdown("SIGTERM"));
  } catch (error) {
    ctx.logger.error("Failed to start http server", error);
    if (error instanceof ConfigurationError) {
      console.error(`Configuration Error: ${error.message}`);
      process.exit(1);
    }
    throw error;
  }
}
