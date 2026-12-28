import { isUtf8 } from "node:buffer";

import type { Statement } from "./events.ts";

export interface StatementTarget {
  readonly database: string;
  readonly table: string;
  readonly ignoresCase: boolean;
}

interface Token {
  readonly kind: "word" | "quoted" | "punct" | "open-quote";
  readonly text: string;
}

const ANSI_QUOTES = 0x4;
const NO_BACKSLASH_ESCAPES = 0x10_00_00;

const COMMENT = String.raw`\/\*(?!!)[\s\S]*?(?:\*\/|$)|\/\*!\d*|\*\/|--(?=[\s\p{Cc}]|$)[^\n]*|#[^\n]*`;
const WORD = String.raw`[\w$\u{80}-\u{10ffff}]+`;

const verbatim = (quote: string) => `${quote}(?:${quote}${quote}|[^${quote}])*`;

const escaped = (quote: string) => String.raw`${quote}(?:\\[\s\S]|${quote}${quote}|[^${quote}\\])*`;

const lexemeOf = (sqlMode: number) => {
  const literal = (sqlMode & NO_BACKSLASH_ESCAPES) !== 0;
  const single = literal ? verbatim("'") : escaped("'");
  const double = literal || (sqlMode & ANSI_QUOTES) !== 0 ? verbatim('"') : escaped('"');

  return new RegExp(
    `(${COMMENT})|(${single}|${double}|${verbatim("`")})(["'\`])?|(${WORD})|(\\S)`,
    "gu",
  );
};

const quoted = (opened: string, closing: string | undefined): Token => {
  if (closing === undefined) {
    return { kind: "open-quote", text: opened };
  }

  return {
    kind: "quoted",
    text: opened.slice(1).replaceAll(`${closing}${closing}`, closing),
  };
};

const tokensOf = (statement: string, sqlMode: number) =>
  [...statement.matchAll(lexemeOf(sqlMode))].flatMap(
    ([, comment, opened, closing, word, punct]): Array<Token> => {
      if (comment !== undefined) {
        return [];
      }

      if (opened !== undefined) {
        return [quoted(opened, closing)];
      }

      return word === undefined
        ? [{ kind: "punct", text: punct ?? "" }]
        : [{ kind: "word", text: word }];
    },
  );

const keyword = (token: Token | undefined) =>
  token?.kind === "word" ? token.text.toUpperCase() : undefined;

const identifierText = (token: Token | undefined) =>
  token?.kind === "word" || token?.kind === "quoted" ? token.text : undefined;

const isPunct = (token: Token | undefined, text: string) =>
  token?.kind === "punct" && token.text === text;

const WITH_ROWS = new Set(["TABLE", "TABLES", "DATABASE", "SCHEMA"]);

const OBJECTS = new Set([
  ...WITH_ROWS,
  "VIEW",
  "TRIGGER",
  "PROCEDURE",
  "FUNCTION",
  "EVENT",
  "INDEX",
  "USER",
  "ROLE",
  "TABLESPACE",
  "SERVER",
  "INSTANCE",
  "LOGFILE",
  "RESOURCE",
  "SPATIAL",
  "LIBRARY",
]);

const NO_ROWS = new Set([
  "BEGIN",
  "COMMIT",
  "SAVEPOINT",
  "ROLLBACK",
  "RELEASE",
  "XA",
  "GRANT",
  "REVOKE",
  "SET",
  "ANALYZE",
  "OPTIMIZE",
  "CHECK",
  "REPAIR",
  "FLUSH",
  "INSTALL",
  "UNINSTALL",
]);

const DEFINING = new Set(["CREATE", "ALTER", "DROP", "RENAME", "TRUNCATE"]);

const NOT_ASCII = /\P{ASCII}/u;

const clausesOf = (tokens: ReadonlyArray<Token>) => {
  const clauses: Array<Array<Token>> = [[]];
  let depth = 0;

  for (const token of tokens) {
    depth += isPunct(token, "(") ? 1 : isPunct(token, ")") ? -1 : 0;

    if (depth === 0 && isPunct(token, ",")) {
      clauses.push([]);
    } else {
      clauses.at(-1)?.push(token);
    }
  }

  return clauses;
};

const INDEX_KINDS = new Set([
  "INDEX",
  "KEY",
  "UNIQUE",
  "FULLTEXT",
  "SPATIAL",
  "CONSTRAINT",
  "FOREIGN",
  "CHECK",
]);

const DROPPABLE = new Set(["INDEX", "KEY", "FOREIGN", "CONSTRAINT", "CHECK"]);

const FILLING = new Set(["NOT", "AUTO_INCREMENT", "SERIAL", "GENERATED", "AS", "PRIMARY", "KEY"]);

const harmlessColumn = (tokens: ReadonlyArray<Token>) => {
  const [name, ...definition] = tokens;
  const words = definition.map(keyword);
  const named = keyword(name);

  return (
    named !== "PARTITION" &&
    definition.length > 0 &&
    !words.some((word) => word !== undefined && (FILLING.has(word) || word === "CASCADE")) &&
    words.every((word, index) => {
      if (word === "DEFAULT") {
        return words[index + 1] === "NULL";
      }

      return word !== "SET" || words[index + 1] !== "NULL";
    }) &&
    (!words.includes("TIMESTAMP") || words.includes("NULL"))
  );
};

const harmlessAdd = (tokens: ReadonlyArray<Token>) => {
  const kind = keyword(tokens[0]);

  if (kind !== undefined && INDEX_KINDS.has(kind)) {
    return !tokens.some((token) => ["PRIMARY", "CASCADE", "SET"].includes(keyword(token) ?? ""));
  }

  const columns = kind === "COLUMN" ? tokens.slice(1) : tokens;

  return isPunct(columns[0], "(")
    ? clausesOf(columns.slice(1, -1)).every(harmlessColumn)
    : harmlessColumn(columns);
};

const harmlessOptions = (tokens: ReadonlyArray<Token>) => {
  let index = 0;

  while (["COMMENT", "AUTO_INCREMENT"].includes(keyword(tokens[index]) ?? "")) {
    index += isPunct(tokens[index + 1], "=") ? 3 : 2;
  }

  return index >= tokens.length;
};

const harmlessClause = (tokens: ReadonlyArray<Token>) => {
  switch (keyword(tokens[0])) {
    case "ALTER":
    case "RENAME":
      return ["INDEX", "KEY"].includes(keyword(tokens[1]) ?? "");
    case "ALGORITHM":
    case "LOCK":
      return true;
    case "DROP":
      return DROPPABLE.has(keyword(tokens[1]) ?? "");
    case "ADD":
      return harmlessAdd(tokens.slice(1));
    default:
      return harmlessOptions(tokens);
  }
};

const skipWords = (tokens: ReadonlyArray<Token>, from: number, words: ReadonlySet<string>) => {
  let index = from;

  while (words.has(keyword(tokens[index]) ?? "")) {
    index += 1;
  }

  return index;
};

const EXISTENCE = new Set(["IF", "NOT", "EXISTS"]);

const nameAt = (tokens: ReadonlyArray<Token>, from: number) => {
  const start = skipWords(tokens, from, EXISTENCE);
  const first = identifierText(tokens[start]);

  return isPunct(tokens[start + 1], ".")
    ? { database: first, table: identifierText(tokens[start + 2]), end: start + 3 }
    : { database: undefined, table: first, end: start + 1 };
};

type Name = Pick<ReturnType<typeof nameAt>, "database" | "table">;

export const sameName = (left: string, right: string, ignoresCase: boolean) =>
  left === right || (ignoresCase && left.toLowerCase() === right.toLowerCase());

const maybe = (written: string, name: string, { ignoresCase }: StatementTarget) =>
  sameName(written, name, true) || (ignoresCase && NOT_ASCII.test(written));

const names = (
  { database, table }: Name,
  databases: ReadonlyArray<string>,
  target: StatementTarget,
) =>
  table === undefined ||
  (maybe(table, target.table, target) &&
    (database === undefined ? databases : [database]).some((one) =>
      maybe(one, target.database, target),
    ));

const mentions = (
  tokens: ReadonlyArray<Token>,
  defaultDatabase: string,
  target: StatementTarget,
) => {
  const identifiers = tokens.flatMap((token) => identifierText(token) ?? []);

  return (
    [defaultDatabase, ...identifiers].some((name) => maybe(name, target.database, target)) &&
    identifiers.some((name) => maybe(name, target.table, target))
  );
};

const RENAME_FILLERS = new Set(["TO", "AS"]);

const swapsIn = (
  tokens: ReadonlyArray<Token>,
  databases: ReadonlyArray<string>,
  target: StatementTarget,
) =>
  tokens.some((token, index) => {
    if (keyword(token) === "WITH" && keyword(tokens[index + 1]) === "TABLE") {
      return names(nameAt(tokens, index + 2), databases, target);
    }

    if (keyword(token) !== "RENAME") {
      return false;
    }

    const at = isPunct(tokens[index + 1], "=")
      ? index + 2
      : skipWords(tokens, index + 1, RENAME_FILLERS);

    return names(nameAt(tokens, at), databases, target);
  });

const definitionChanges = (
  tokens: ReadonlyArray<Token>,
  object: number,
  defaultDatabase: string,
  target: StatementTarget,
) => {
  const verb = keyword(tokens[0]);
  const ours = (name: Name) => names(name, [defaultDatabase], target);

  if (verb === "TRUNCATE") {
    return ours(nameAt(tokens, keyword(tokens[1]) === "TABLE" ? 2 : 1));
  }

  const kind = keyword(tokens[object]);

  if (kind === undefined) {
    return true;
  }

  const named = nameAt(tokens, object + 1);

  if (kind === "DATABASE" || kind === "SCHEMA") {
    return verb === "DROP" && maybe(named.table ?? target.database, target.database, target);
  }

  switch (verb) {
    case "RENAME":
      return mentions(tokens, defaultDatabase, target);
    case "DROP":
      return clausesOf(tokens.slice(object + 1)).some((clause) => ours(nameAt(clause, 0)));
    case "CREATE":
      return (
        tokens.some((token) => keyword(token) === "SELECT") ||
        (keyword(tokens[object + 1]) !== "IF" && ours(named))
      );
    default: {
      const actions = tokens.slice(named.end);

      return ours(named)
        ? !clausesOf(actions).every(harmlessClause)
        : swapsIn(actions, [defaultDatabase, named.database ?? defaultDatabase], target);
    }
  }
};

const between = (id: number, first: number, last: number) => id >= first && id <= last;

const isUtf8Client = (id: number) =>
  [11, 33, 45, 46, 65, 76, 83, 223].includes(id) ||
  between(id, 192, 215) ||
  between(id, 224, 247) ||
  between(id, 255, 323);

const SWE7 = new Set([10, 82]);

const isReadable = ({ bytes, client }: Statement, text: string) =>
  client !== undefined &&
  !SWE7.has(client) &&
  (isUtf8Client(client) ? isUtf8(bytes) : !NOT_ASCII.test(text));

const namedInBytes = (
  { bytes }: Statement,
  { ignoresCase }: StatementTarget,
  wanted: ReadonlyArray<string>,
) => {
  const text = bytes.toString("latin1").toLowerCase();

  return (
    (ignoresCase && NOT_ASCII.test(text)) ||
    wanted.some((name) => NOT_ASCII.test(name) || text.includes(name.toLowerCase()))
  );
};

export const changesTable = (
  statement: Statement,
  defaultDatabase: string,
  target: StatementTarget,
): boolean => {
  const text = statement.bytes.toString("utf8");
  const tokens = tokensOf(text, statement.sqlMode ?? 0);
  const verb = keyword(tokens[0]) ?? "";

  if (tokens.length === 0 || NO_ROWS.has(verb)) {
    return false;
  }

  if (!DEFINING.has(verb)) {
    return true;
  }

  const object = tokens.findIndex((token) => OBJECTS.has(keyword(token) ?? ""));
  const kind = keyword(tokens[object]);

  if (verb !== "TRUNCATE" && kind !== undefined && !WITH_ROWS.has(kind)) {
    return false;
  }

  if (statement.sqlMode === undefined || !isReadable(statement, text)) {
    return namedInBytes(statement, target, [
      target.table,
      target.database,
      ...(verb === "CREATE" ? ["select"] : []),
    ]);
  }

  return (
    tokens.some((token) => token.kind === "open-quote") ||
    definitionChanges(tokens, object, defaultDatabase, target)
  );
};
