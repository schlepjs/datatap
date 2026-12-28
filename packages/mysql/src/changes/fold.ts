import { Schema } from "effect";

import { Faulted, REFRESH_HINT, unreadable } from "./bytes.ts";
import { changesTable, sameName } from "./classifier.ts";
import type { StatementTarget } from "./classifier.ts";
import { parseTableMap } from "./columns.ts";
import type { TableMap } from "./columns.ts";
import { decodeEvent, unpackPayload } from "./events.ts";
import type { BinlogEvent } from "./events.ts";
import { addGtid, firstMissingGtid } from "./gtid.ts";
import type { GtidSet } from "./gtid.ts";
import type { Position } from "./position.ts";
import { changedRows, rowsTableId } from "./rows.ts";
import type { Key, KeyColumn } from "./rows.ts";

type Anchor = Position["anchor"];

export interface FoldOptions extends StatementTarget {
  readonly keys: ReadonlyArray<KeyColumn>;
  readonly from: GtidSet;
  readonly until: GtidSet;
  readonly anchors: ReadonlyArray<Pick<Anchor, "uuid" | "gno"> & { readonly time?: bigint }>;
  readonly maxChanges: number;
}

export type Fold =
  | {
      readonly kind: "ok";
      readonly keys: ReadonlyArray<Key>;
      readonly reached: GtidSet;
      readonly anchor: Anchor | undefined;
    }
  | { readonly kind: "fault"; readonly message: string; readonly hint: string };

interface Group {
  readonly uuid: string;
  readonly gno: bigint;
  readonly time: bigint;
  readonly wanted: boolean;
  open: boolean;
  touched: boolean;
  xid: string;
}

type Of<Kind> = Extract<BinlogEvent, { readonly kind: Kind }>;

const XA_HINT =
  "datatap cannot see the changes of an XA transaction on this table. Do not write the table in XA transactions, and run with fullRefresh: true once no XA transaction is open.";

const COPY_HINT = `A TRUNCATE, a change of the table's shape or a write logged as a statement cannot be followed. ${REFRESH_HINT}`;

const XA_START = "XA START ";
const XA_COMMIT = "XA COMMIT ";
const XA_ROLLBACK = "XA ROLLBACK ";

export const binlogFold = (options: FoldOptions) => {
  const { database, table, ignoresCase, from, until } = options;
  const keys = new Map<string, Key>();
  const tables = new Map<number, TableMap | null>();
  const prepared = new Map<string, Group>();
  const unseen = new Map(options.anchors.map((one) => [`${one.uuid}:${one.gno}`, one.time]));
  let reached = from;
  let anchor: Anchor | undefined;
  let group: Group | undefined;
  let checksum = false;
  let changes = 0;
  let stopped = false;
  let fault: Extract<Fold, { readonly kind: "fault" }> | undefined;

  const missing = () =>
    firstMissingGtid(
      until,
      [...prepared.values()].reduce((set, held) => addGtid(set, held.uuid, held.gno), reached),
    );

  const complete = (done: Group, held = false) => {
    group = undefined;

    if (!held) {
      reached = addGtid(reached, done.uuid, done.gno);
      anchor = { uuid: done.uuid, gno: done.gno, time: done.time };
    }

    stopped = unseen.size === 0 && changes >= options.maxChanges;
  };

  const current = () => group ?? unreadable("it holds a change outside a transaction");

  const reachAnchor = (id: string, reachedAnchor: Anchor) => {
    const time = unseen.get(id);

    if (time !== undefined && time !== reachedAnchor.time) {
      unreadable(
        `transaction ${id} is not the one the stored position holds, so this server used the GTID again after it was reset or restored from a backup`,
      );
    }

    anchor = reachedAnchor;
    unseen.delete(id);
    stopped = unseen.size === 0 && changes >= options.maxChanges;
  };

  const started = (uuid: string, gno: bigint, time: bigint | undefined) => {
    if (group?.wanted === true) {
      unreadable("a transaction ended without a commit");
    }

    const one = addGtid(new Map(), uuid, gno);
    const committed = firstMissingGtid(one, until) === undefined;
    const wanted = committed && firstMissingGtid(one, from) !== undefined;
    const id = `${uuid}:${gno}`;
    const anchored = unseen.has(id);

    if (time === undefined && (wanted || anchored)) {
      unreadable(`transaction ${id} has no commit time`);
    }

    group = { uuid, gno, time: time ?? 0n, wanted, open: false, touched: false, xid: "" };

    if (anchored) {
      reachAnchor(id, { uuid, gno, time: group.time });
    }

    stopped ||= !committed && unseen.size === 0 && missing() === undefined;
  };

  const resolve = (xid: string, committed: boolean) => {
    const held = prepared.get(xid);

    if (held !== undefined) {
      prepared.delete(xid);
      reached = addGtid(reached, held.uuid, held.gno);
    } else if (committed) {
      unreadable(
        "it commits an XA transaction that was prepared before this copy, whose changes the log no longer shows",
        XA_HINT,
      );
    }
  };

  const onQuery = (query: Of<"query">) => {
    const at = current();
    const text = query.bytes.toString("utf8");

    if (text === "BEGIN" || text.startsWith(XA_START)) {
      at.open = true;
      at.xid = text.slice(XA_START.length);
    } else if (text === "COMMIT" || text === "ROLLBACK") {
      complete(at);
    } else if (text.startsWith(XA_COMMIT) || text.startsWith(XA_ROLLBACK)) {
      const committed = text.startsWith(XA_COMMIT);

      resolve(text.slice(committed ? XA_COMMIT.length : XA_ROLLBACK.length), committed);
      complete(at);
    } else {
      if (changesTable(query, query.database, options)) {
        unreadable(
          `the statement "${text.slice(0, 200)}" may change the table "${table}" without logging its rows`,
          COPY_HINT,
        );
      }

      if (!at.open) {
        complete(at);
      }
    }
  };

  const onXaPrepare = ({ onePhase }: Of<"xa-prepare">) => {
    const at = current();

    if (at.touched) {
      unreadable(`an XA transaction changed the table "${table}"`, XA_HINT);
    }

    if (!onePhase) {
      prepared.set(at.xid, at);
    }

    complete(at, !onePhase);
  };

  const onTableMap = ({ body }: Of<"table-map">) => {
    const map = parseTableMap(body);

    current();
    tables.set(
      map.id,
      sameName(map.database, database, ignoresCase) && sameName(map.table, table, ignoresCase)
        ? map
        : null,
    );
  };

  const onRows = ({ change, body }: Of<"rows">) => {
    const at = current();
    const map = tables.get(rowsTableId(body));

    if (map === undefined) {
      unreadable("it holds rows of a table it did not name");
    } else if (map !== null) {
      for (const row of changedRows(map, change, body, options.keys)) {
        changes += 1;
        at.touched = true;

        for (const key of [row.before, row.after]) {
          if (key !== undefined) {
            keys.set(JSON.stringify(key.map((part) => String(part.param))), key);
          }
        }
      }
    }
  };

  const handle = (event: BinlogEvent): void => {
    if (event.kind === "format") {
      checksum = event.checksum;
    } else if (event.kind === "gtid") {
      started(event.uuid, event.gno, event.time);
    } else if (event.kind === "tagged-gtid") {
      started("", 0n, undefined);
    } else if (event.kind === "lost") {
      unreadable(event.detail);
    } else if (group?.wanted !== false) {
      switch (event.kind) {
        case "unreadable":
          unreadable(event.detail);
          break;
        case "xid":
          complete(current());
          break;
        case "query":
          onQuery(event);
          break;
        case "xa-prepare":
          onXaPrepare(event);
          break;
        case "table-map":
          onTableMap(event);
          break;
        case "rows":
          onRows(event);
          break;
        case "payload":
          for (const inner of unpackPayload(event.body)) {
            handle(decodeEvent(inner, false));
          }

          break;
        default:
          break;
      }
    }
  };

  const push = (bytes: Buffer) => {
    try {
      handle(decodeEvent(bytes, checksum));
    } catch (error) {
      if (!Schema.is(Faulted)(error)) {
        throw error;
      }

      fault = { kind: "fault", message: error.message, hint: error.hint };
    }

    return stopped || fault !== undefined;
  };

  const result = (): Fold => {
    if (fault !== undefined) {
      return fault;
    }

    const [awaited] = unseen.keys();
    const lost = stopped ? undefined : (awaited ?? missing());

    return lost === undefined
      ? { kind: "ok", keys: [...keys.values()], reached, anchor }
      : {
          kind: "fault",
          message: `The binary log does not hold transaction ${lost}, so the changes of table "${table}" cannot be followed.`,
          hint: REFRESH_HINT,
        };
  };

  return { push, result };
};
