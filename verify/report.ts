import { isBoolean, isNumber, isObject, isString, read } from "./read.ts";

export interface TableStats {
  readonly rows: number;
  readonly distinctIds: number;
  readonly physicalRows?: number;
  readonly pendingRows?: number;
  readonly loadIds: ReadonlyArray<string | null>;
  readonly loadRows: Readonly<Record<string, number>>;
  readonly maxCursor: string | number | null;
}

export interface CursorState {
  readonly field: string | undefined;
  readonly value: string | number | undefined;
  readonly boundary: ReadonlyArray<string>;
}

interface ProgressState {
  readonly loadId: string | undefined;
  readonly page: number | undefined;
  readonly after: string | undefined;
  readonly windows: { readonly started: number; readonly done: number } | undefined;
}

interface TableState {
  readonly writeDisposition: string | undefined;
  readonly columns: ReadonlyArray<string>;
  readonly cursor: CursorState | null;
  readonly progress: ProgressState | null;
}

export type StoredState = Readonly<Record<string, TableState>>;

export interface Snapshot {
  readonly tables: Readonly<Record<string, TableStats | "missing">>;
  readonly refunded: ReadonlyArray<number>;
  readonly orderIds: ReadonlyArray<number>;
  readonly sample: ReadonlyArray<string>;
  readonly misparented: number;
  readonly state: StoredState | "missing";
  readonly strays: ReadonlyArray<string>;
}

interface RunReport {
  readonly exit: number | undefined;
  readonly loadId: string | undefined;
  readonly outcomes: ReadonlyArray<string>;
  readonly rowCounts: Readonly<Record<string, number>>;
  readonly deletedCounts: Readonly<Record<string, number>>;
  readonly createdColumns: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly retryable: boolean | undefined;
  readonly kind: string | undefined;
  readonly hint: string | undefined;
  readonly message: string | undefined;
  readonly progress: ReadonlyArray<string>;
  readonly wallClockMs: number | undefined;
}

const objects = (value: unknown, ...path: ReadonlyArray<string>): ReadonlyArray<object> => {
  const found = read(Array.isArray, value, ...path) ?? [];

  return found.filter(isObject);
};

const columnsOf = (table: unknown) =>
  objects(table, "columns").map((column) =>
    [
      read(isString, column, "name"),
      read(isString, column, "type"),
      ...(read(isBoolean, column, "primaryKey") === true ? ["pk"] : []),
    ].join(":"),
  );

const cursorOf = (state: unknown): CursorState | null => {
  const cursor = read(isObject, state, "cursor");

  return cursor === undefined
    ? null
    : {
        field: read(isString, cursor, "field"),
        value: read(isString, cursor, "value") ?? read(isNumber, cursor, "value"),
        boundary: (read(Array.isArray, cursor, "boundary") ?? []).filter(isString),
      };
};

const pageOf = (position: string | undefined) => {
  const stored: unknown = position === undefined ? undefined : JSON.parse(position);
  const url = read(isString, stored, "url");
  const page = url === undefined ? null : new URL(url).searchParams.get("page");

  return page === null ? undefined : Number(page);
};

const afterOf = (position: string | undefined) => {
  const stored: unknown = position === undefined ? undefined : JSON.parse(position);

  return read(isString, stored, "body", "variables", "after");
};

const windowsOf = (position: string | undefined) => {
  const stored: unknown = position === undefined ? undefined : JSON.parse(position);
  const windows = read(isObject, stored, "windows");

  if (windows === undefined) {
    return undefined;
  }

  const start = read(isString, stored, "start");
  const doneBefore = read(isString, stored, "doneBefore");
  const stepMs = read(isNumber, stored, "stepMs");
  const compacted =
    start !== undefined && doneBefore !== undefined && stepMs !== undefined && stepMs > 0
      ? Math.max(0, Math.floor((Date.parse(doneBefore) - Date.parse(start)) / stepMs))
      : 0;

  return {
    started: compacted + Object.keys(windows).length,
    done: compacted + Object.values(windows).filter((state) => state === "done").length,
  };
};

const jsonPosition = (position: string | undefined) =>
  position?.startsWith("{") === true ? position : undefined;

const progressOf = (state: unknown): ProgressState | null => {
  const progress = read(isObject, state, "progress");

  if (progress === undefined) {
    return null;
  }

  const position = jsonPosition(read(isString, progress, "position"));

  return {
    loadId: read(isString, progress, "loadId"),
    page: pageOf(position),
    after: afterOf(position),
    windows: windowsOf(position),
  };
};

export const parseState = (json: string): TableState => {
  const state: unknown = JSON.parse(json);

  return {
    progress: progressOf(state),
    writeDisposition: read(isString, state, "schema", "writeDisposition"),
    columns: columnsOf(read(isObject, state, "schema")),
    cursor: cursorOf(state),
  };
};

const lastJson = (lines: ReadonlyArray<string>, prefix: string) => {
  const line = lines.findLast((candidate) => candidate.startsWith(prefix));
  const parsed: unknown = line === undefined ? undefined : JSON.parse(line.slice(prefix.length));

  return read(isObject, parsed);
};

const joined = (...parts: ReadonlyArray<string | number | undefined>) =>
  parts.flatMap((part) => (part === undefined ? [] : [String(part)])).join(":");

const wallClockOf = (lines: ReadonlyArray<string>) => {
  const line = lines.findLast((candidate) => candidate.startsWith("wall-clock-ms "));

  return line === undefined ? undefined : Number(line.slice("wall-clock-ms ".length));
};

export const parseRun = (lines: ReadonlyArray<string>): RunReport => {
  const status = lines.findLast((line) => line.startsWith("exit-status "));
  const result = lastJson(lines, "result ");
  const error = lastJson(lines, "run-error ");
  const outcomes = objects(result ?? error, "resources");
  const created = outcomes
    .flatMap((outcome) => objects(outcome, "schemaChanges"))
    .flatMap((change) =>
      read(isString, change, "kind") === "create-table"
        ? [
            [
              read(isString, change, "table", "name") ?? "",
              columnsOf(read(isObject, change, "table")),
            ] as const,
          ]
        : [],
    );

  return {
    exit: status === undefined ? undefined : Number(status.slice("exit-status ".length)),
    loadId: read(isString, result ?? error, "loadId"),
    outcomes: outcomes.map((outcome) =>
      joined(
        read(isString, outcome, "resource"),
        read(isString, outcome, "status"),
        read(isNumber, outcome, "rowCount"),
      ),
    ),
    rowCounts: Object.fromEntries(
      outcomes.map((outcome) => [
        read(isString, outcome, "resource") ?? "",
        read(isNumber, outcome, "rowCount") ?? 0,
      ]),
    ),
    deletedCounts: Object.fromEntries(
      outcomes.map((outcome) => [
        read(isString, outcome, "resource") ?? "",
        read(isNumber, outcome, "deletedCount") ?? 0,
      ]),
    ),
    createdColumns: Object.fromEntries(created),
    retryable: read(isBoolean, error, "retryable"),
    kind: read(isString, error, "kind"),
    hint: read(isString, error, "hint"),
    message: read(isString, error, "message"),
    wallClockMs: wallClockOf(lines),
    progress: lines.flatMap((line) => {
      if (!line.startsWith("progress ")) {
        return [];
      }

      const event: unknown = JSON.parse(line.slice("progress ".length));

      return [
        joined(
          read(isString, event, "kind"),
          read(isString, event, "resource"),
          read(isNumber, event, "rows"),
        ),
      ];
    }),
  };
};
