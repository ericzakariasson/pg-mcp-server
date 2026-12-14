import { describe, test, expect, afterEach } from "bun:test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  checkHttpRequest,
  loadHttpConfig,
  parseHostHeader,
  type HttpServerConfig,
} from "../src/http-security";
import { createHttpServer, listen, type McpRequestHandler } from "../src/mcp-server-http";
import { ConfigurationError } from "../src/types";

const TOKEN = "test-token-0123456789abcdef";

describe("loadHttpConfig", () => {
  test("binds to 127.0.0.1:3000 with a loopback-only allowlist by default", () => {
    const cfg = loadHttpConfig({}, {});
    expect(cfg.host).toBe("127.0.0.1");
    expect(cfg.port).toBe(3000);
    expect(cfg.allowedHosts.sort()).toEqual(["127.0.0.1", "::1", "localhost"]);
    expect(cfg.allowedOrigins).toBeUndefined();
    expect(cfg.authToken).toBeUndefined();
  });

  test("CLI flags take precedence over environment variables", () => {
    const cfg = loadHttpConfig(
      { host: "127.0.0.2", port: "4000", allowedHosts: "a.test" },
      { MCP_HOST: "127.0.0.3", PORT: "5000", MCP_ALLOWED_HOSTS: "b.test" },
    );
    expect(cfg.host).toBe("127.0.0.2");
    expect(cfg.port).toBe(4000);
    expect(cfg.allowedHosts.sort()).toEqual(["127.0.0.2", "a.test"]);
  });

  test("refuses a non-loopback bind address without a token", () => {
    expect(() => loadHttpConfig({ host: "0.0.0.0" }, {})).toThrow(ConfigurationError);
    expect(() => loadHttpConfig({}, { MCP_HOST: "::" })).toThrow(ConfigurationError);
    expect(() => loadHttpConfig({ host: "192.168.1.10" }, {})).toThrow(ConfigurationError);
  });

  test("allows a non-loopback bind address with a token", () => {
    const wildcard = loadHttpConfig({ host: "0.0.0.0" }, { MCP_AUTH_TOKEN: TOKEN });
    expect(wildcard.authToken).toBe(TOKEN);
    expect(wildcard.allowedHosts).not.toContain("0.0.0.0");

    const specific = loadHttpConfig({ host: "192.168.1.10" }, { MCP_AUTH_TOKEN: TOKEN });
    expect(specific.allowedHosts).toContain("192.168.1.10");
  });

  test("rejects short tokens, bad ports and bad origins", () => {
    expect(() => loadHttpConfig({}, { MCP_AUTH_TOKEN: "short" })).toThrow(ConfigurationError);
    expect(() => loadHttpConfig({ port: "70000" }, {})).toThrow(ConfigurationError);
    expect(() => loadHttpConfig({ port: "abc" }, {})).toThrow(ConfigurationError);
    expect(() => loadHttpConfig({ allowedOrigins: "not a url" }, {})).toThrow(ConfigurationError);
    expect(() => loadHttpConfig({ allowedOrigins: "file:///x" }, {})).toThrow(ConfigurationError);
  });

  test("normalizes allowed origins", () => {
    const cfg = loadHttpConfig({ allowedOrigins: "https://app.example.com/, http://localhost:5173" }, {});
    expect(cfg.allowedOrigins).toEqual(["https://app.example.com", "http://localhost:5173"]);
  });
});

describe("parseHostHeader", () => {
  test("strips ports and brackets", () => {
    expect(parseHostHeader("localhost:3000")).toBe("localhost");
    expect(parseHostHeader("LOCALHOST")).toBe("localhost");
    expect(parseHostHeader("[::1]:3000")).toBe("::1");
    expect(parseHostHeader("127.0.0.1")).toBe("127.0.0.1");
  });

  test("rejects malformed values", () => {
    expect(parseHostHeader(undefined)).toBeUndefined();
    expect(parseHostHeader("")).toBeUndefined();
    expect(parseHostHeader("a:b:c")).toBeUndefined();
    expect(parseHostHeader("localhost:abc")).toBeUndefined();
    expect(parseHostHeader("[::1")).toBeUndefined();
  });
});

describe("checkHttpRequest", () => {
  const cfg = loadHttpConfig({}, {});
  const check = (headers: http.IncomingHttpHeaders, c: HttpServerConfig = cfg) =>
    checkHttpRequest({ headers }, c);

  test("rejects DNS-rebinding style Host headers", () => {
    expect(check({ host: "attacker.example" })?.status).toBe(403);
    expect(check({ host: "localhost.attacker.example:3000" })?.status).toBe(403);
    expect(check({})?.status).toBe(403);
    expect(check({ host: "localhost:3000" })).toBeUndefined();
  });

  test("rejects foreign or opaque origins, allows loopback and absent origins", () => {
    expect(check({ host: "localhost", origin: "https://attacker.example" })?.status).toBe(403);
    expect(check({ host: "localhost", origin: "null" })?.status).toBe(403);
    expect(check({ host: "localhost", origin: "http://localhost:5173" })).toBeUndefined();
    expect(check({ host: "localhost" })).toBeUndefined();
  });

  test("an origin allowlist replaces the loopback default", () => {
    const custom = loadHttpConfig({ allowedOrigins: "https://app.example.com" }, {});
    expect(check({ host: "localhost", origin: "https://app.example.com" }, custom)).toBeUndefined();
    expect(check({ host: "localhost", origin: "http://localhost:5173" }, custom)?.status).toBe(403);
  });
});

function request(
  address: AddressInfo,
  headers: Record<string, string>,
  body = "{}",
  path = "/mcp",
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: address.address,
        port: address.port,
        path,
        method: "POST",
        headers: {
          host: `localhost:${address.port}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...headers,
        },
      },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: data }));
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

describe("HTTP server", () => {
  let server: http.Server | undefined;
  let handled = 0;
  const okHandler: McpRequestHandler = async (_req, res) => {
    handled++;
    res.writeHead(200).end("ok");
  };

  afterEach(async () => {
    await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
    server = undefined;
    handled = 0;
  });

  const start = async (env: Record<string, string> = {}, handler = okHandler) => {
    const cfg = { ...loadHttpConfig({}, env), port: 0 };
    server = createHttpServer(cfg, handler);
    return listen(server, cfg);
  };

  test("listens on 127.0.0.1 by default", async () => {
    const address = await start();
    expect(address.address).toBe("127.0.0.1");
  });

  test("rejects bad Host and Origin before reaching MCP", async () => {
    const address = await start();
    expect((await request(address, { host: "attacker.example" })).status).toBe(403);
    expect((await request(address, { origin: "https://attacker.example" })).status).toBe(403);
    expect(handled).toBe(0);
    expect((await request(address, { origin: `http://localhost:${address.port}` })).status).toBe(200);
    expect(handled).toBe(1);
  });

  test("requires a valid bearer token when configured", async () => {
    const address = await start({ MCP_AUTH_TOKEN: TOKEN });

    const missing = await request(address, {});
    expect(missing.status).toBe(401);
    expect(missing.headers["www-authenticate"]).toContain("Bearer");

    const wrong = await request(address, { authorization: `Bearer ${TOKEN}x` });
    expect(wrong.status).toBe(401);
    expect(wrong.headers["www-authenticate"]).toContain("invalid_token");

    expect((await request(address, { authorization: `Basic ${TOKEN}` })).status).toBe(401);
    expect(handled).toBe(0);

    expect((await request(address, { authorization: `Bearer ${TOKEN}` })).status).toBe(200);
    expect(handled).toBe(1);
  });

  test("returns 404 for other paths and 413 for oversized bodies", async () => {
    const address = await start();
    expect((await request(address, {}, "{}", "/other")).status).toBe(404);
    expect((await request(address, {}, "{}", "/mcpx")).status).toBe(404);
    const big = await request(address, {}, "x".repeat(5 * 1024 * 1024)).catch(() => ({ status: 413 }));
    expect(big.status).toBe(413);
    expect(handled).toBe(0);
  });

  test("serves MCP initialize end-to-end with a valid token", async () => {
    const mcp = new McpServer({ name: "test", version: "0.0.0" });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await mcp.connect(transport);
    const address = await start({ MCP_AUTH_TOKEN: TOKEN }, (req, res, body) =>
      transport.handleRequest(req, res, body),
    );
    const init = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test", version: "0.0.0" },
      },
    });

    expect((await request(address, {}, init)).status).toBe(401);
    const ok = await request(address, { authorization: `Bearer ${TOKEN}` }, init);
    expect(ok.status).toBe(200);
    expect(ok.body).toContain('"serverInfo"');
    await mcp.close();
  });
});
