# Postgres MCP Server

A Model Context Protocol server for PostgreSQL databases. Enables LLMs to query and analyze PostgreSQL databases through a controlled interface.

https://github.com/user-attachments/assets/6571c20c-91c9-4a6e-8332-13b587b79fbf

## Installation

[![Install MCP Server](https://cursor.com/deeplink/mcp-install-dark.svg)](https://cursor.com/en/install-mcp?name=postgres&config=eyJjb21tYW5kIjoibnB4IC0teWVzIHBnLW1jcC1zZXJ2ZXIgLS10cmFuc3BvcnQgc3RkaW8iLCJlbnYiOnsiREFUQUJBU0VfVVJMIjoicG9zdGdyZXNxbDovL3Bvc3RncmVzOnBvc3RncmVzQGxvY2FsaG9zdDo1NDMyL3Bvc3RncmVzIn19)

Add to your MCP client settings:

```json
{
  "mcpServers": {
    "postgres": {
      "command": "npx",
      "args": ["--yes", "pg-mcp-server", "--transport", "stdio"],
      "env": {
        "DATABASE_URL": "postgresql://postgres:postgres@localhost:5432/postgres"
      }
    }
  }
}
```

## Configuration

- `DATABASE_URL` - PostgreSQL connection string (required)
- `DANGEROUSLY_ALLOW_WRITE_OPS` - Enable writes (default: `false`)
- `DEBUG` - Enable debug logging (default: `false`)
- `PG_SSL_ROOT_CERT` - Optional path to a TLS CA bundle (e.g., AWS RDS global bundle)

### Read-only mode

Unless `DANGEROUSLY_ALLOW_WRITE_OPS` is enabled, the server is read-only and this is enforced by PostgreSQL itself:

- Each `query` call runs inside a `READ ONLY` transaction that is always rolled back.
- Only a single SQL statement is accepted per call, so a query cannot end the transaction and run more statements.
- Database sessions default to `default_transaction_read_only = on`.
- Queries are also pre-checked so that obvious writes and multi-statement input fail with a clear error.

For defense in depth, connect with a database role that has only the privileges you need (for example, `SELECT` on the relevant schemas). A read-only transaction protects database data and schema. It cannot restrict superuser-only side effects such as server file access, or extensions that open their own connections (e.g. `dblink`).

With `DANGEROUSLY_ALLOW_WRITE_OPS=true`, queries run as-is, including multiple statements.

## Usage

### Transports

- Default transport is **stdio**. Switch to **HTTP** with the `--transport` flag.
- HTTP mode serves the MCP Streamable HTTP endpoint at `/mcp`, bound to `127.0.0.1:3000` by default.
- Clients that support Streamable HTTP should connect to `http://localhost:3000/mcp`.

Start commands:

```bash
# stdio transport (default, via installed CLI)
pg-mcp-server --transport=stdio

# http transport (localhost only)
pg-mcp-server --transport=http
```

### HTTP transport security

The HTTP transport is secure by default, following the [MCP Streamable HTTP security guidance](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports#security-warning):

- It binds to `127.0.0.1` unless you choose another address.
- It validates the `Host` header against an allowlist (localhost by default) to block DNS rebinding.
- It validates the `Origin` header, when present, against an allowlist (any `http(s)` origin on `localhost`, `127.0.0.1` or `[::1]` by default). Requests without an `Origin` header, such as those from non-browser clients, are allowed.
- It requires a bearer token (`Authorization: Bearer <token>`) when `MCP_AUTH_TOKEN` is set. A token is **mandatory** when binding to a non-loopback address; the server refuses to start without one.

| Flag                | Environment variable  | Default                        | Description                                                                                                                                  |
| ------------------- | --------------------- | ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `--host`            | `MCP_HOST`            | `127.0.0.1`                    | Address to bind to. Use `0.0.0.0` / `::` to listen on all interfaces (requires `MCP_AUTH_TOKEN`).                                           |
| `--port`            | `PORT`                | `3000`                         | Port to listen on.                                                                                                                           |
| -                   | `MCP_AUTH_TOKEN`      | unset                          | Bearer token clients must send. At least 16 characters. Only settable via environment so it doesn't show up in process listings.             |
| `--allowed-hosts`   | `MCP_ALLOWED_HOSTS`   | `localhost,127.0.0.1,::1`      | Comma-separated hostnames accepted in the `Host` header (ports are ignored). Replaces the default list; the `--host` address is always added. |
| `--allowed-origins` | `MCP_ALLOWED_ORIGINS` | loopback origins on any port   | Comma-separated exact origins (e.g. `https://app.example.com`) accepted in the `Origin` header. Replaces the default.                         |

CLI flags take precedence over environment variables.

Exposing the server on your network:

```bash
export MCP_AUTH_TOKEN="$(openssl rand -hex 32)"
pg-mcp-server --transport=http --host 0.0.0.0 --allowed-hosts db-mcp.internal.example.com
```

Clients then connect to `http://db-mcp.internal.example.com:3000/mcp` with an `Authorization: Bearer $MCP_AUTH_TOKEN` header. Put the server behind TLS (e.g. a reverse proxy) when traffic leaves the machine.

### Tools

- **`query`** - Execute SQL queries
  ```json
  { "sql": "SELECT * FROM users WHERE active = true LIMIT 10" }
  ```

### Resources

- **`postgres://tables`** - List all tables
- **`postgres://table/{schema}/{table}`** - Get table schema and sample data

### Example Prompts

Here's an example prompt to test if your MCP server is working:

```
Show me the first 5 users from the database
```

## Data Analysis & Notebooks

For data analysis and exploration, I've added a Cursor rule for using the MCP server together with notebooks in [`.cursor/rules/notebooks.mdc`](.cursor/rules/notebooks.mdc):

## Quick Start with Docker

```bash
# Start PostgreSQL with sample data
bun run db:start

# Test with MCP Inspector
bun run inspector

# Stop PostgreSQL
bun run db:stop
```

Sample tables included: `users`, `products`, `orders`, `order_items`

## Development

```bash
# Clone and install
git clone https://github.com/ericzakariasson/pg-mcp-server.git
cd pg-mcp-server
bun install

# Run (stdio transport)
bun run index.ts -- --transport=stdio
DEBUG=true bun run index.ts -- --transport=stdio

# Run (http transport)
bun run index.ts -- --transport=http
DEBUG=true bun run index.ts -- --transport=http
bun test                      # Run tests

# Also run the PostgreSQL integration tests (use a disposable database)
TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/postgres bun test
```

Use local build in MCP client settings:

```bash
bun run build:js
```

```json
{
  "mcpServers": {
    "postgres": {
      "command": "node",
      "args": ["/absolute/path/to/pg-mcp-server/lib/index.js", "--transport", "stdio"],
      "env": {
        "DATABASE_URL": "postgresql://postgres:postgres@localhost:5432/postgres"
      }
    }
  }
}
```

## Releases

This repo auto-creates a GitHub Release when you push a tag that matches the version in `package.json`:

1. Update `CHANGELOG.md` and bump the version in `package.json`.
2. Commit the changes on `main` (or your release branch).
3. Create and push a matching tag: 

```bash
VERSION=$(jq -r .version package.json)
git tag v"$VERSION"
git push origin v"$VERSION"
```

The GitHub Actions workflow will validate that the tag (e.g. `v0.1.0`) matches `package.json`, then use `gh` to create a release with generated notes, and publish to npm.

## License

MIT - see [LICENSE](LICENSE)
