/**
 * Integration tests for database-enforced read-only mode.
 *
 * Requires a disposable PostgreSQL database:
 *   TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/postgres bun test
 *
 * Queries are sent straight to DatabaseConnection, bypassing QueryValidator,
 * to prove PostgreSQL itself rejects them.
 */
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { DatabaseConnection } from "../src/database";
import { LogLevel, ConsoleLogger } from "../src/logger";
import type { ServerConfig } from "../src/types";
import { PostgresError } from "../src/types";

const databaseUrl = process.env.TEST_DATABASE_URL;
const TABLE = "pg_mcp_readonly_test";
const CREATED = "pg_mcp_readonly_test_created";

const config = (allowWriteOps: boolean): ServerConfig => ({
  databaseUrl: databaseUrl ?? "",
  allowWriteOps,
  maxConnections: 1,
  connectionTimeout: 5,
  statementTimeout: 0,
  prepareStatements: true,
  debug: false,
});

describe.skipIf(!databaseUrl)("read-only mode enforced by PostgreSQL", () => {
  const logger = new ConsoleLogger(false, LogLevel.ERROR - 1);
  let admin: DatabaseConnection;
  let readOnly: DatabaseConnection;

  const rowCount = async () =>
    Number((await admin.executeQuery(`SELECT count(*) AS n FROM ${TABLE}`))[0]!.n);
  const tableExists = async (name: string) =>
    (await admin.executeQuery(`SELECT to_regclass('${name}') AS t`))[0]!.t !== null;

  const expectBlocked = async (sql: string) => {
    await expect(readOnly.executeQuery(sql)).rejects.toBeInstanceOf(PostgresError);
    expect(await rowCount()).toBe(3);
    expect(await tableExists(CREATED)).toBe(false);
  };

  beforeAll(async () => {
    admin = new DatabaseConnection(config(true), logger);
    readOnly = new DatabaseConnection(config(false), logger);
    await admin.executeQuery(
      `DROP TABLE IF EXISTS ${TABLE}, ${CREATED};
       CREATE TABLE ${TABLE} (id serial PRIMARY KEY, name text);
       INSERT INTO ${TABLE} (name) VALUES ('a'), ('b'), ('c');`,
    );
  });

  afterAll(async () => {
    await admin.executeQuery(`DROP TABLE IF EXISTS ${TABLE}, ${CREATED}`);
    await readOnly.close();
    await admin.close();
  });

  test("allows plain reads", async () => {
    const rows = await readOnly.executeQuery(`SELECT name FROM ${TABLE} ORDER BY id`);
    expect(rows.map((r) => r.name)).toEqual(["a", "b", "c"]);
    const plan = await readOnly.executeQuery(`EXPLAIN ANALYZE SELECT * FROM ${TABLE}`);
    expect(plan.length).toBeGreaterThan(0);
  });

  test("blocks writes hidden behind comments", async () => {
    await expectBlocked(`/* SELECT */ DELETE FROM ${TABLE}`);
    await expectBlocked(`-- SELECT\nDELETE FROM ${TABLE}`);
  });

  test("blocks writes inside dollar-quoted DO blocks", async () => {
    await expectBlocked(`DO $$ BEGIN DELETE FROM ${TABLE}; END $$`);
    await expectBlocked(`DO $x$ BEGIN EXECUTE 'DELETE FROM ${TABLE}'; END $x$`);
  });

  test("blocks EXPLAIN ANALYZE of a write", async () => {
    await expectBlocked(`EXPLAIN ANALYZE DELETE FROM ${TABLE}`);
    await expectBlocked(`EXPLAIN ANALYZE UPDATE ${TABLE} SET name = 'x'`);
  });

  test("EXPLAIN ANALYZE CREATE TABLE AS leaves no trace", async () => {
    // PostgreSQL does not apply the READ ONLY check to CREATE TABLE AS under
    // EXPLAIN ANALYZE; the unconditional rollback is what discards it.
    await readOnly.executeQuery(`EXPLAIN ANALYZE CREATE TABLE ${CREATED} AS SELECT 1`).catch(() => {});
    await readOnly.executeQuery(`EXPLAIN ANALYZE SELECT 1 INTO ${CREATED}`).catch(() => {});
    expect(await tableExists(CREATED)).toBe(false);
  });

  test("blocks SELECT ... INTO", async () => {
    await expectBlocked(`SELECT * INTO ${CREATED} FROM ${TABLE}`);
  });

  test("blocks multiple statements, including ending the transaction", async () => {
    await expectBlocked(`SELECT 1; DELETE FROM ${TABLE}`);
    await expectBlocked(`COMMIT; DELETE FROM ${TABLE}`);
    await expectBlocked(`ROLLBACK; BEGIN READ WRITE; DELETE FROM ${TABLE}`);
  });

  test("blocks data-modifying CTEs, sequences and row locks", async () => {
    await expectBlocked(`WITH d AS (DELETE FROM ${TABLE} RETURNING *) SELECT * FROM d`);
    await expectBlocked(`SELECT nextval(pg_get_serial_sequence('${TABLE}', 'id'))`);
    await expectBlocked(`SELECT * FROM ${TABLE} FOR UPDATE`);
  });

  test("a lone COMMIT or settings change does not weaken later queries", async () => {
    await readOnly.executeQuery("COMMIT");
    await readOnly.executeQuery("SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE");
    await readOnly.executeQuery(
      "SELECT set_config('default_transaction_read_only', 'off', false)",
    );
    await expectBlocked(`DELETE FROM ${TABLE}`);
    const [row] = await readOnly.executeQuery("SHOW default_transaction_read_only");
    expect(row!.default_transaction_read_only).toBe("on");
  });

  test("internal resource queries run on read-only sessions", async () => {
    const details = await readOnly.getTableDetails("public", TABLE);
    expect(details.sampleRows.length).toBe(3);
  });

  test("write mode still allows writes", async () => {
    await admin.executeQuery(`INSERT INTO ${TABLE} (name) VALUES ('d')`);
    expect(await rowCount()).toBe(4);
    await admin.executeQuery(`DELETE FROM ${TABLE} WHERE name = 'd'`);
    expect(await rowCount()).toBe(3);
  });
});
