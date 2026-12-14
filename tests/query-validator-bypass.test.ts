import { describe, test, expect } from "bun:test";
import { QueryValidator, tokenizeSql } from "../src/query-validator";
import { ConsoleLogger } from "../src/logger";
import { QueryValidationError } from "../src/types";

const readOnly = new QueryValidator(false, new ConsoleLogger(false));
const writable = new QueryValidator(true, new ConsoleLogger(false));

const rejects = (sql: string) =>
  expect(() => readOnly.validate(sql)).toThrow(QueryValidationError);
const accepts = (sql: string) =>
  expect(() => readOnly.validate(sql)).not.toThrow();

describe("QueryValidator read-only bypass attempts", () => {
  test("comments cannot hide a second statement or a write", () => {
    rejects("SELECT 1 /* ; */; DELETE FROM users");
    rejects("SELECT 1 -- comment\n; DELETE FROM users");
    rejects("/* SELECT */ DELETE FROM users");
    rejects("/* outer /* nested */ still comment */ DELETE FROM users");
    rejects("SELECT 1 /* nested /* */ ; DELETE FROM users */; DELETE FROM users");
  });

  test("dollar quoting cannot hide a second statement", () => {
    rejects("SELECT $$x$$; DELETE FROM users");
    rejects("SELECT $tag$ ' $tag$; DELETE FROM users");
    rejects("SELECT $a$ $b$ $a$; DELETE FROM users");
    accepts("SELECT $$; DELETE FROM users$$ AS s");
    accepts("SELECT $tag$it's; fine$tag$ AS s");
  });

  test("string literal tricks cannot hide a second statement", () => {
    rejects("SELECT E'\\''; DELETE FROM users");
    rejects("SELECT 'a''b'; DELETE FROM users");
    accepts("SELECT E'\\'; DELETE FROM users' AS s");
    accepts(`SELECT "weird;""name" FROM t`);
  });

  test("EXPLAIN ANALYZE of a write statement is rejected", () => {
    rejects("EXPLAIN ANALYZE DELETE FROM users");
    rejects("EXPLAIN (ANALYZE, BUFFERS) UPDATE users SET name = 'x'");
    rejects("EXPLAIN ANALYZE INSERT INTO users (name) VALUES ('x')");
    rejects("EXPLAIN ANALYZE CREATE TABLE t AS SELECT 1");
    accepts("EXPLAIN ANALYZE SELECT * FROM users");
  });

  test("SELECT ... INTO is rejected", () => {
    rejects("SELECT * INTO new_table FROM users");
    rejects("SELECT id INTO TEMP t FROM users");
    rejects("WITH x AS (SELECT 1) SELECT * INTO new_table FROM x");
  });

  test("multiple statements are rejected", () => {
    rejects("SELECT 1; SELECT 2");
    rejects("SELECT 1; COMMIT; DELETE FROM users");
    rejects("COMMIT; DELETE FROM users");
    accepts("SELECT 1;");
    accepts("SELECT 1; -- trailing comment");
  });

  test("other write-capable statements are rejected", () => {
    rejects("DO $$ BEGIN DELETE FROM users; END $$");
    rejects("COMMIT");
    rejects("SET TRANSACTION READ WRITE");
    rejects("CALL some_procedure()");
    rejects("WITH d AS (DELETE FROM users RETURNING *) SELECT * FROM d");
    rejects("SELECT * FROM users FOR UPDATE");
  });

  test("unterminated literals and comments are rejected", () => {
    rejects("SELECT 'abc");
    rejects("SELECT $$abc");
    rejects("SELECT 1 /* never closed");
    rejects('SELECT "abc');
  });

  test("read queries with write-like words in identifiers or literals are allowed", () => {
    accepts("SELECT created_at, updated_at, deleted FROM users");
    accepts(`SELECT "delete", "into" FROM t`);
    accepts("SELECT * FROM users WHERE note = 'DROP TABLE users; --'");
    accepts("WITH recent AS (SELECT * FROM orders WHERE created_at > now()) SELECT count(*) FROM recent");
  });

  test("write mode still allows writes and multiple statements", () => {
    expect(() => writable.validate("INSERT INTO t VALUES (1); UPDATE t SET x = 2")).not.toThrow();
    expect(() => writable.validate("SELECT * INTO new_table FROM users")).not.toThrow();
  });
});

describe("tokenizeSql", () => {
  test("strips comments, literals and dollar-quoted bodies", () => {
    const words = tokenizeSql(
      "SELECT /* drop */ 'delete' , $x$ insert $x$ -- update\n FROM t",
    ).flatMap((t) => (t.kind === "word" ? [t.value] : []));
    expect(words).toEqual(["select", "from", "t"]);
  });
});
