import { QueryValidationError } from "./types.js";
import type { Logger } from "./logger.js";

/**
 * Keywords that may start a statement in read-only mode.
 */
const READ_ONLY_LEADING_KEYWORDS = new Set([
  "select",
  "with",
  "values",
  "table",
  "show",
  "explain",
]);

/**
 * Keywords that indicate a statement starting with a read-only keyword still
 * writes: data-modifying CTEs, `SELECT ... INTO`, `EXPLAIN ANALYZE <write>`,
 * `FOR UPDATE`, etc. Matched against bare (unquoted) words only, after
 * comments, string literals, dollar-quoted bodies and quoted identifiers have
 * been stripped.
 */
const WRITE_KEYWORDS = new Set([
  "insert",
  "update",
  "delete",
  "merge",
  "truncate",
  "create",
  "drop",
  "alter",
  "grant",
  "revoke",
  "into",
  "execute",
  "do",
]);

type Token =
  | { kind: "word"; value: string }
  | { kind: "semicolon" }
  | { kind: "other" };

/**
 * Minimal PostgreSQL lexer: recognizes comments (including nested block
 * comments), string literals (standard, E'' escape strings), dollar-quoted
 * strings and quoted identifiers so that their contents are never mistaken for
 * keywords or statement separators.
 */
export function tokenizeSql(sql: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const n = sql.length;

  const unterminated = (what: string): never => {
    throw new QueryValidationError(`Unterminated ${what} in query`);
  };

  while (i < n) {
    const ch = sql[i]!;
    const next = sql[i + 1];

    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    if (ch === "-" && next === "-") {
      const end = sql.indexOf("\n", i + 2);
      i = end === -1 ? n : end + 1;
      continue;
    }

    if (ch === "/" && next === "*") {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          depth++;
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      if (depth > 0) unterminated("block comment");
      continue;
    }

    if (ch === "'" || ((ch === "E" || ch === "e") && next === "'")) {
      const backslashEscapes = ch !== "'";
      i += backslashEscapes ? 2 : 1;
      let closed = false;
      while (i < n) {
        const c = sql[i]!;
        if (backslashEscapes && c === "\\") {
          i += 2;
          continue;
        }
        if (c === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) unterminated("string literal");
      tokens.push({ kind: "other" });
      continue;
    }

    if (ch === '"') {
      i++;
      let closed = false;
      while (i < n) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') {
            i += 2;
            continue;
          }
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) unterminated("quoted identifier");
      tokens.push({ kind: "other" });
      continue;
    }

    if (ch === "$") {
      const match = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (match) {
        const tag = match[0];
        const end = sql.indexOf(tag, i + tag.length);
        if (end === -1) unterminated("dollar-quoted string");
        i = end + tag.length;
        tokens.push({ kind: "other" });
        continue;
      }
    }

    if (ch === ";") {
      tokens.push({ kind: "semicolon" });
      i++;
      continue;
    }

    if (/[A-Za-z_\u0080-\uffff]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_$\u0080-\uffff]/.test(sql[j]!)) j++;
      tokens.push({ kind: "word", value: sql.slice(i, j).toLowerCase() });
      i = j;
      continue;
    }

    tokens.push({ kind: "other" });
    i++;
  }

  return tokens;
}

function splitStatements(tokens: Token[]): Token[][] {
  const statements: Token[][] = [];
  let current: Token[] = [];
  for (const token of tokens) {
    if (token.kind === "semicolon") {
      if (current.length > 0) statements.push(current);
      current = [];
    } else {
      current.push(token);
    }
  }
  if (current.length > 0) statements.push(current);
  return statements;
}

/**
 * Pre-execution query checks.
 *
 * In read-only mode this is a fast-fail layer that produces clear error
 * messages. It is not the security boundary: read-only queries are also
 * executed inside a PostgreSQL READ ONLY transaction, one statement at a time
 * (see DatabaseConnection.executeQuery).
 */
export class QueryValidator {
  constructor(
    private readonly allowWriteOps: boolean,
    private readonly logger: Logger,
  ) {}

  validate(query: string): void {
    if (!query || query.trim().length === 0) {
      throw new QueryValidationError("Query cannot be empty");
    }

    this.checkForSqlInjection(query);

    if (!this.allowWriteOps) {
      this.checkReadOnly(query);
    }

    this.logger.debug("Query validated successfully", {
      queryLength: query.length,
      allowWriteOps: this.allowWriteOps,
    });
  }

  /**
   * Log warnings for common SQL injection patterns
   */
  private checkForSqlInjection(query: string): void {
    const suspiciousPatterns = [
      /;\s*drop\s+/i,
      /;\s*delete\s+from\s+/i,
      /union\s+all\s+select\s+null/i,
      /\/\*.*\*\/\s*drop/i,
      /--.*drop\s+/i,
      /xp_cmdshell/i,
      /exec\s*\(/i,
    ];

    for (const pattern of suspiciousPatterns) {
      if (pattern.test(query)) {
        this.logger.warn("Suspicious SQL pattern detected", {
          pattern: pattern.toString(),
          query: query.substring(0, 100),
        });
      }
    }
  }

  private checkReadOnly(query: string): void {
    const statements = splitStatements(tokenizeSql(query));

    if (statements.length === 0) {
      throw new QueryValidationError("Query cannot be empty");
    }
    if (statements.length > 1) {
      throw new QueryValidationError(
        "Only a single statement is allowed per query in read-only mode.",
      );
    }

    const words = statements[0]!.flatMap((t) =>
      t.kind === "word" ? [t.value] : [],
    );
    const leading = words[0];
    const writeKeyword = words.find((w) => WRITE_KEYWORDS.has(w));

    if (!leading || !READ_ONLY_LEADING_KEYWORDS.has(leading) || writeKeyword) {
      throw new QueryValidationError(
        "Write operations are disabled. Consult a human to enable this.",
      );
    }
  }
}
