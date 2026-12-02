// Migrations run inside a transaction the runner owns. A statement that
// changes the transaction, the connection or the set of attached files would
// break that, so the scanner finds them BEFORE anything executes. It
// tokenizes just enough SQL to know where statements start and end.

const FORBIDDEN_FIRST_KEYWORDS: ReadonlySet<string> = new Set([
  "BEGIN",
  "COMMIT",
  "END",
  "ROLLBACK",
  "SAVEPOINT",
  "RELEASE",
  "VACUUM",
  "ATTACH",
  "DETACH",
  "PRAGMA",
]);

export type ScanProblem =
  | { kind: "forbidden_statement"; keyword: string }
  | { kind: "unterminated"; construct: "string" | "comment" | "identifier" | "trigger" };

// Non-ASCII characters are valid in identifiers, so they belong to words.
const WORD_START = /[A-Za-z_\u0080-\uFFFF]/;
const WORD_PART = /[A-Za-z0-9_$\u0080-\uFFFF]/;
const CLOSING_QUOTE: Readonly<Record<string, string>> = { '"': '"', "`": "`", "[": "]" };

/** Returns the first problem found, or undefined when the SQL may be executed. */
export function scanMigrationSql(sql: string): ScanProblem | undefined {
  let statement = new StatementState();
  let position = 0;
  while (position < sql.length) {
    const char = sql.charAt(position);
    const next = sql.charAt(position + 1);

    if (char === "-" && next === "-") {
      position = skipLineComment(sql, position);
    } else if (char === "/" && next === "*") {
      const end = sql.indexOf("*/", position + 2);
      if (end === -1) {
        return { kind: "unterminated", construct: "comment" };
      }
      position = end + 2;
    } else if (char === "'") {
      const end = findQuotedEnd(sql, position, "'");
      if (end === undefined) {
        return { kind: "unterminated", construct: "string" };
      }
      position = end;
    } else if (char in CLOSING_QUOTE) {
      const end = findQuotedEnd(sql, position, CLOSING_QUOTE[char] ?? char);
      if (end === undefined) {
        return { kind: "unterminated", construct: "identifier" };
      }
      position = end;
    } else if (char === ";") {
      if (!statement.insideTriggerBody) {
        statement = new StatementState();
      }
      position += 1;
    } else if (WORD_START.test(char)) {
      const end = skipWord(sql, position);
      const forbidden = statement.addWord(sql.slice(position, end).toUpperCase());
      if (forbidden !== undefined) {
        return { kind: "forbidden_statement", keyword: forbidden };
      }
      position = end;
    } else {
      position += 1;
    }
  }
  return statement.insideTriggerBody ? { kind: "unterminated", construct: "trigger" } : undefined;
}

// Tracks one statement. A trigger body contains semicolons, so the statement
// ends at the END that closes it; CASE ... END pairs inside must not count.
class StatementState {
  private firstWords: string[] = [];
  private caseDepth = 0;
  private inBody = false;
  private bodyClosed = false;

  get insideTriggerBody(): boolean {
    return this.inBody;
  }

  /** Returns the keyword when this word makes the statement forbidden. */
  addWord(word: string): string | undefined {
    if (this.firstWords.length === 0 && FORBIDDEN_FIRST_KEYWORDS.has(word)) {
      return word;
    }
    if (this.firstWords.length < 3) {
      this.firstWords.push(word);
    }
    if (this.isTrigger()) {
      this.trackTriggerWord(word);
    }
    return undefined;
  }

  private isTrigger(): boolean {
    const [first, second, third] = this.firstWords;
    return first === "CREATE" && (second === "TRIGGER" || (isTemp(second) && third === "TRIGGER"));
  }

  private trackTriggerWord(word: string): void {
    if (word === "CASE") {
      this.caseDepth += 1;
    } else if (word === "END" && this.caseDepth > 0) {
      this.caseDepth -= 1;
    } else if (word === "END" && this.inBody) {
      this.inBody = false;
      this.bodyClosed = true;
    } else if (word === "BEGIN" && this.caseDepth === 0 && !this.bodyClosed) {
      this.inBody = true;
    }
  }
}

function isTemp(word: string | undefined): boolean {
  return word === "TEMP" || word === "TEMPORARY";
}

function skipLineComment(sql: string, start: number): number {
  const end = sql.indexOf("\n", start);
  return end === -1 ? sql.length : end + 1;
}

function skipWord(sql: string, start: number): number {
  let end = start + 1;
  while (end < sql.length && WORD_PART.test(sql.charAt(end))) {
    end += 1;
  }
  return end;
}

/**
 * Position after the closing quote, or undefined when it never comes. A
 * doubled quote is an escaped quote in '...', "..." and `...`; [...] has no escape.
 */
function findQuotedEnd(sql: string, start: number, close: string): number | undefined {
  let position = start + 1;
  while (position < sql.length) {
    if (sql.charAt(position) !== close) {
      position += 1;
    } else if (close !== "]" && sql.charAt(position + 1) === close) {
      position += 2;
    } else {
      return position + 1;
    }
  }
  return undefined;
}
