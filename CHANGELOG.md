# Changelog

## [0.4.0] - 2026-12-14

### Security

- Read-only mode is now enforced by PostgreSQL rather than by inspecting the query text alone. Previously, specially crafted queries could get past the read-only check and modify data or schema. Read-only queries now:
  - run inside a `READ ONLY` transaction that is always rolled back
  - are limited to a single statement (extended query protocol)
  - run on sessions that default to `default_transaction_read_only = on`
- The read-only query pre-check now understands nested comments, dollar quoting, escape strings and quoted identifiers. It rejects multiple statements, `SELECT ... INTO`, and `EXPLAIN ANALYZE` of write statements.
- The HTTP transport is now secure by default:
  - binds to `127.0.0.1` instead of all interfaces
  - validates `Host` and `Origin` headers against allowlists to prevent DNS rebinding
  - supports bearer token authentication via `MCP_AUTH_TOKEN`, which is required when binding to a non-loopback address
  - limits request bodies to 4 MiB and only serves the `/mcp` path

### Added

- HTTP transport options: `--host` / `MCP_HOST`, `--port` / `PORT`, `MCP_AUTH_TOKEN`, `--allowed-hosts` / `MCP_ALLOWED_HOSTS`, `--allowed-origins` / `MCP_ALLOWED_ORIGINS`
- PostgreSQL integration tests for read-only enforcement (run when `TEST_DATABASE_URL` is set) and a CI workflow that runs them

### Changed

- **Breaking:** in read-only mode, a `query` call may contain only one SQL statement.
- **Breaking:** `--transport=http` no longer listens on all interfaces by default. To expose it, pass `--host` and set `MCP_AUTH_TOKEN`.

### Fixed

- PostgreSQL notices are written to the stderr logger instead of stdout, so they can no longer corrupt the stdio transport.

## [0.3.0] - 2025-11-03

### Added

- New SSL/TLS configuration options:
  - `PG_REQUIRE_SSL` (default: false) - Enable SSL using system certificates without requiring custom CA
  - `PG_SSL_REJECT_UNAUTHORIZED` (default: true) - Control certificate validation for SSL connections
  - `PG_FETCH_TYPES` (default: true) - Control PostgreSQL type fetching behavior

### Changed

- Enhanced SSL/TLS configuration: Added support for SSL with system certificates in addition to custom CA certificates

## [0.2.0] - 2025-08-23

### Added

- SSL/TLS support with custom CA certificate via `PG_SSL_ROOT_CERT` environment variable

## [0.1.0] - 2025-08-22

### Added

- PostgreSQL MCP Server implementation with Model Context Protocol support
- Dual transports: stdio (default) and Streamable HTTP at `/mcp` (configurable `PORT`, default `3000`)
- SQL `query` tool returning JSON-encoded rows with security validation
- Resources:
  - `postgres://tables` to list user tables (excludes `pg_catalog` and `information_schema`)
  - `postgres://table/{schema}/{table}` to return table schema and up to 50 sample rows (safe identifier quoting)
- Connection pooling and DB client settings (prepared statements, connection and statement timeouts)
- Robust configuration with Zod validation and sensible defaults:
  - `DATABASE_URL` (required)
  - `DANGEROUSLY_ALLOW_WRITE_OPS` (default: false)
  - `PG_MAX_CONNECTIONS` (default: 10)
  - `PG_CONNECTION_TIMEOUT` (seconds, default: 30)
  - `PG_STATEMENT_TIMEOUT` (ms, default: 30000)
  - `PG_PREPARE_STATEMENTS` (default: true)
  - `DEBUG` (default: false)
  - `PORT` for HTTP transport (default: 3000)
- Query validation and safety features:
  - Enforces read-only by default; denies writes unless explicitly enabled
  - Detects write operations (insert/update/delete/truncate/drop/alter/create/grant/revoke/import/copy/merge/upsert/replace)
  - Multi-statement parsing with string/comment awareness; basic SQL injection pattern warnings
  - Safe keyword allowlist (e.g., select/with/show/explain/values/table/describe/desc)
- Console logger with levels; logs to stderr to avoid corrupting stdio JSON-RPC
- Graceful shutdown handling (SIGINT/SIGTERM) for both stdio and HTTP transports
- Docker Compose for local Postgres with sample data and scripts:
  - `bun run db:start`, `db:stop`, `db:reset`
  - Init script `init-scripts/01-init-sample-data.sql` (tables: users, products, orders, order_items)
- Developer tooling scripts: `inspector:stdio`, `inspector:http`, `typecheck`, `lint`, `test`, `format`
- Strongly-typed APIs and error classes (`PostgresError`, `ConfigurationError`, `QueryValidationError`)
- Comprehensive test suite
