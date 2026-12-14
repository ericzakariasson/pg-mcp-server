#!/usr/bin/env node

/**
 * PostgreSQL MCP Server
 *
 * A Model Context Protocol server that provides tools and resources
 * for interacting with PostgreSQL databases.
 *
 * Environment Variables:
 * - DATABASE_URL: PostgreSQL connection string (required)
 * - DANGEROUSLY_ALLOW_WRITE_OPS: Enable write operations (default: false)
 * - PG_MAX_CONNECTIONS: Maximum number of connections (default: 10)
 * - PG_CONNECTION_TIMEOUT: Connection timeout in seconds (default: 30)
 * - PG_STATEMENT_TIMEOUT: Statement timeout in milliseconds (default: 30000)
 * - PG_PREPARE_STATEMENTS: Enable prepared statements (default: true)
 * - DEBUG: Enable debug logging (default: false)
 *
 * HTTP transport (--transport=http):
 * - MCP_HOST / --host: Bind address (default: 127.0.0.1)
 * - PORT / --port: Port (default: 3000)
 * - MCP_AUTH_TOKEN: Bearer token; required when binding to a non-loopback address
 * - MCP_ALLOWED_HOSTS / --allowed-hosts: Comma-separated Host header allowlist
 * - MCP_ALLOWED_ORIGINS / --allowed-origins: Comma-separated Origin allowlist
 */

import { parseArgs } from "util";
import { z } from "zod";

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    transport: { type: "string" },
    host: { type: "string" },
    port: { type: "string" },
    "allowed-hosts": { type: "string" },
    "allowed-origins": { type: "string" },
  },
  strict: true,
  allowPositionals: true,
});

const ArgSchema = z.object({
  transport: z.enum(["stdio", "http"]).default("stdio"),
});

const { transport } = ArgSchema.parse({ transport: values.transport });

async function startSelectedTransport() {
  switch (transport) {
    case "http": {
      const { startMcpServerHttp } = await import("./src/mcp-server-http.js");
      return startMcpServerHttp({
        host: values.host,
        port: values.port,
        allowedHosts: values["allowed-hosts"],
        allowedOrigins: values["allowed-origins"],
      });
    }
    case "stdio": {
      const { startMcpServerStdio } = await import("./src/mcp-server-stdio.js");
      return startMcpServerStdio();
    }
    default: {
      const unreachable: never = transport;
      throw new Error(`Unsupported transport: ${unreachable}`);
    }
  }
}

startSelectedTransport().catch((error) => {
  console.error("Failed to start PostgreSQL MCP Server:", error);
  process.exit(1);
});
