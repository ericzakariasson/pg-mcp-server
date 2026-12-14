import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { ConfigurationError } from "./types.js";

export const DEFAULT_HTTP_HOST = "127.0.0.1";
export const DEFAULT_HTTP_PORT = 3000;
export const MIN_AUTH_TOKEN_LENGTH = 16;

const LOOPBACK_HOSTNAMES = ["localhost", "127.0.0.1", "::1"];
const WILDCARD_ADDRESSES = new Set(["0.0.0.0", "::", ""]);

export interface HttpServerConfig {
  /** Interface the HTTP server binds to. */
  host: string;
  port: number;
  /** Hostnames accepted in the Host header (lowercase, IPv6 without brackets). */
  allowedHosts: string[];
  /**
   * Exact origins accepted in the Origin header. When undefined, any
   * http(s) origin on a loopback hostname is accepted.
   */
  allowedOrigins?: string[];
  /** Bearer token required on every request when set. */
  authToken?: string;
}

export interface HttpCliOptions {
  host?: string;
  port?: string;
  allowedHosts?: string;
  allowedOrigins?: string;
}

export interface RequestRejection {
  status: number;
  message: string;
  headers?: Record<string, string>;
}

function stripBrackets(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

function normalizeHostname(host: string): string {
  return stripBrackets(host.trim().toLowerCase()).replace(/\.$/, "");
}

export function isLoopbackHost(host: string): boolean {
  const h = normalizeHostname(host);
  return h === "localhost" || h === "::1" || /^127(\.\d{1,3}){3}$/.test(h);
}

/**
 * Extract the hostname from a Host header value, dropping any port.
 * Returns undefined for malformed values.
 */
export function parseHostHeader(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const v = value.trim().toLowerCase();
  if (v.startsWith("[")) {
    const end = v.indexOf("]");
    if (end === -1) return undefined;
    const rest = v.slice(end + 1);
    if (rest !== "" && !/^:\d+$/.test(rest)) return undefined;
    return v.slice(1, end);
  }
  const parts = v.split(":");
  if (parts.length > 2) return undefined;
  if (parts.length === 2 && !/^\d+$/.test(parts[1]!)) return undefined;
  return normalizeHostname(parts[0]!) || undefined;
}

function parseList(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  const items = value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return items.length > 0 ? items : undefined;
}

function normalizeOrigin(origin: string): string {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    throw new ConfigurationError(`Invalid allowed origin: ${origin}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ConfigurationError(
      `Allowed origin must use http or https: ${origin}`,
    );
  }
  return url.origin;
}

/**
 * Build the HTTP transport configuration from CLI flags (which take
 * precedence) and environment variables.
 */
export function loadHttpConfig(
  cli: HttpCliOptions = {},
  env: Record<string, string | undefined> = process.env,
): HttpServerConfig {
  const host = (cli.host ?? env.MCP_HOST ?? DEFAULT_HTTP_HOST).trim();

  const rawPort = cli.port ?? env.PORT;
  const port = rawPort === undefined ? DEFAULT_HTTP_PORT : Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new ConfigurationError(`Invalid port: ${rawPort}`);
  }

  const authToken = env.MCP_AUTH_TOKEN?.trim() || undefined;
  if (authToken !== undefined && authToken.length < MIN_AUTH_TOKEN_LENGTH) {
    throw new ConfigurationError(
      `MCP_AUTH_TOKEN must be at least ${MIN_AUTH_TOKEN_LENGTH} characters long`,
    );
  }
  if (!isLoopbackHost(host) && !authToken) {
    throw new ConfigurationError(
      `Refusing to bind to non-loopback address "${host}" without authentication. ` +
        "Set MCP_AUTH_TOKEN to require a bearer token, or bind to 127.0.0.1.",
    );
  }

  const configuredHosts = parseList(cli.allowedHosts ?? env.MCP_ALLOWED_HOSTS);
  const allowedHosts = new Set(
    (configuredHosts ?? LOOPBACK_HOSTNAMES).map((h) => {
      const isBareIpv6 = !h.includes("[") && h.split(":").length > 2;
      const parsed = isBareIpv6 ? normalizeHostname(h) : parseHostHeader(h);
      if (!parsed) throw new ConfigurationError(`Invalid allowed host: ${h}`);
      return parsed;
    }),
  );
  const bindHost = normalizeHostname(host);
  if (!WILDCARD_ADDRESSES.has(bindHost)) {
    allowedHosts.add(bindHost);
  }

  const configuredOrigins = parseList(
    cli.allowedOrigins ?? env.MCP_ALLOWED_ORIGINS,
  );

  return {
    host,
    port,
    allowedHosts: [...allowedHosts],
    allowedOrigins: configuredOrigins?.map(normalizeOrigin),
    authToken,
  };
}

function isOriginAllowed(origin: string, config: HttpServerConfig): boolean {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (config.allowedOrigins) {
    return config.allowedOrigins.includes(url.origin);
  }
  return isLoopbackHost(url.hostname);
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function isTokenValid(header: string | undefined, expected: string): boolean {
  if (!header) return false;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  if (!match) return false;
  return timingSafeEqual(digest(match[1]!), digest(expected));
}

/**
 * Validate Host, Origin and Authorization headers. Returns a rejection to send
 * to the client, or undefined when the request may proceed.
 *
 * Host/Origin validation protects against DNS rebinding; requests without an
 * Origin header (non-browser clients) are allowed.
 */
export function checkHttpRequest(
  req: Pick<IncomingMessage, "headers">,
  config: HttpServerConfig,
): RequestRejection | undefined {
  const hostname = parseHostHeader(req.headers.host);
  if (!hostname || !config.allowedHosts.includes(hostname)) {
    return { status: 403, message: "Forbidden: invalid Host header" };
  }

  const origin = req.headers.origin;
  if (origin !== undefined && !isOriginAllowed(origin, config)) {
    return { status: 403, message: "Forbidden: invalid Origin header" };
  }

  if (config.authToken) {
    const authorization = req.headers.authorization;
    if (!isTokenValid(authorization, config.authToken)) {
      return {
        status: 401,
        message: "Unauthorized",
        headers: {
          "WWW-Authenticate": authorization
            ? 'Bearer realm="pg-mcp-server", error="invalid_token"'
            : 'Bearer realm="pg-mcp-server"',
        },
      };
    }
  }

  return undefined;
}
