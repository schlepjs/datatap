import { datatap, resource } from "@datatap/core";
import type { TableSchema } from "@datatap/core";
import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parquetMetadataAsync, parquetReadObjects } from "hyparquet";
import { DriverError } from "@datatap/core/internal";
import { Effect } from "effect";
import { describe, expect, it } from "@effect/vitest";
import { afterEach, beforeEach } from "vite-plus/test";

import type { FileFormat } from "./encoding.ts";
import { filesystem } from "./filesystem.ts";
import { committedFiles } from "./state.ts";
import { manifestOf, readFirstFile, readTable } from "./filesystem.test-utils.ts";
import { localDirectory } from "./local-directory.ts";
import { listAll } from "./storage.ts";
import type { Storage } from "./storage.ts";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "datatap-filesystem-"));
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

const FORMATS: ReadonlyArray<FileFormat> = ["jsonl", "parquet"];

const notes: TableSchema = {
  name: "notes",
  writeDisposition: "append",
  columns: [
    { name: "_datatap_load_id", type: "text", primaryKey: false },
    { name: "id", type: "bigint", primaryKey: false },
  ],
};

const storage = () => localDirectory(directory);

const fileKey = (table: string, format: FileFormat) =>
  new RegExp(`^${table}/[^/]+-[0-9a-z]{6}\\.${format}$`);

const filesOnDisk = (table: string) =>
  readdirSync(join(directory, table))
    .map((name) => `${table}/${name}`)
    .toSorted();

const failingAfterStateWrite = (inner: Storage): Storage => ({
  ...inner,
  write: async (key, body, condition) => {
    await inner.write(key, body, condition);
    throw new Error("connection reset after the state was written");
  },
});

const failingStateWrite = (inner: Storage, failRereads: boolean): Storage => {
  let failed = false;

  return {
    ...inner,
    read: async (key) => {
      if (failed && failRereads) {
        throw new Error("the state cannot be read again");
      }

      return inner.read(key);
    },
    write: async () => {
      failed = true;
      throw new Error("connection reset before the state was written");
    },
  };
};

const failingFirstDelete = (inner: Storage): Storage => {
  let deletes = 0;

  return {
    ...inner,
    delete: async (key) => {
      deletes += 1;

      if (deletes === 1) {
        throw new Error("first delete failed");
      }

      await inner.delete(key);
    },
  };
};

const failingFirstAbort = (inner: Storage): Storage => {
  let aborts = 0;

  return {
    ...inner,
    upload: async (key) => {
      const upload = await inner.upload(key);

      return {
        part: (bytes) => upload.part(bytes),
        complete: () => upload.complete(),
        abort: async () => {
          aborts += 1;
          await upload.abort();

          if (aborts === 1) {
            throw new Error("first abort reported a failure");
          }
        },
      };
    },
  };
};

const tags: TableSchema = { ...notes, name: "tags" };

const failingSecondCompletion = (inner: Storage): Storage => {
  let completions = 0;

  return {
    ...inner,
    upload: async (key) => {
      const upload = await inner.upload(key);

      return {
        part: (bytes) => upload.part(bytes),
        abort: () => upload.abort(),
        complete: async () => {
          completions += 1;

          if (completions === 2) {
            throw new Error("second completion failed");
          }

          await upload.complete();
        },
      };
    },
  };
};

const committingThenFailing = (inner: Storage, between: () => Promise<void>): Storage => ({
  ...inner,
  write: async (key, body, condition) => {
    await inner.write(key, body, condition);
    await between();
    throw new Error("connection reset after the state was written");
  },
});

const beforeFirstList = (inner: Storage, between: () => Promise<void>): Storage => {
  let pending = true;

  return {
    ...inner,
    async *list(prefix) {
      if (pending) {
        pending = false;
        await between();
      }

      yield* inner.list(prefix);
    },
  };
};

type StoredRow = Readonly<Record<string, string | number | boolean | null>>;

const byId = (left: StoredRow, right: StoredRow) => Number(left["id"]) - Number(right["id"]);

const plansResource = (rows: ReadonlyArray<object>) =>
  resource("plans", { write: "replace", load: () => rows });

const accountsResource = (rows: ReadonlyArray<object>) =>
  resource("accounts", { write: "merge", primaryKey: ["region", "id"], load: () => rows });

const itemsResource = (id: number) =>
  resource("items", { write: "merge", primaryKey: "id", load: () => [{ id }] });

describe.each(FORMATS)("filesystem destination writing %s", (format) => {
  const destination = () => filesystem({ storage: storage(), format });

  it("removes its files and fails as transient when another run commits state first", async () => {
    const connection = await destination().connect();
    const slow = await connection.begin();
    const fast = await connection.begin();
    await slow.claim("notes", new AbortController().signal);
    await fast.claim("notes", new AbortController().signal);
    await slow.insert(notes, [{ _datatap_load_id: "slow", id: 1 }]);
    await fast.insert(notes, [{ _datatap_load_id: "fast", id: 2 }]);
    await fast.writeState("notes", "{}");
    await fast.commit(new AbortController().signal);
    await slow.writeState("notes", "{}");

    await expect(slow.commit(new AbortController().signal)).rejects.toMatchObject({
      _tag: "StateConflict",
      kind: "transient",
      hint: expect.stringContaining("The files this run wrote were removed"),
    });
    await connection.close();

    const manifest = await manifestOf(storage(), "notes");

    expect({
      files: manifest?.files,
      onDisk: filesOnDisk("notes"),
      rows: await readTable(storage(), "notes", format),
    }).toStrictEqual({
      files: [expect.stringMatching(fileKey("notes", format))],
      onDisk: manifest?.files,
      rows: [{ id: 2 }],
    });
  });

  it("still removes its other files when one delete fails after a state conflict", async () => {
    const connection = await filesystem({
      storage: failingFirstDelete(storage()),
      format,
    }).connect();
    const slow = await connection.begin();
    const fast = await connection.begin();
    await slow.claim("notes", new AbortController().signal);
    await fast.claim("notes", new AbortController().signal);
    await slow.insert(notes, [{ _datatap_load_id: "slow", id: 1 }]);
    await slow.insert(tags, [{ _datatap_load_id: "slow", id: 1 }]);
    await fast.writeState("notes", "{}");
    await fast.commit(new AbortController().signal);
    await slow.writeState("notes", "{}");

    await expect(slow.commit(new AbortController().signal)).rejects.toMatchObject({
      _tag: "StateConflict",
    });
    await connection.close();

    expect({
      notes: readdirSync(join(directory, "notes")).length,
      tags: readdirSync(join(directory, "tags")),
    }).toStrictEqual({ notes: 1, tags: [] });
  });

  it("still aborts its other uploads when one abort fails on rollback", async () => {
    const connection = await filesystem({
      storage: failingFirstAbort(storage()),
      format,
    }).connect();
    const transaction = await connection.begin();
    await transaction.claim("notes", new AbortController().signal);
    await transaction.insert(notes, [{ _datatap_load_id: "a", id: 1 }]);
    await transaction.insert(tags, [{ _datatap_load_id: "a", id: 1 }]);

    await transaction.rollback();
    await connection.close();

    expect(readdirSync(join(directory, "_datatap", "tmp"))).toStrictEqual([]);
  });

  it("removes its files and fails as transient when the state lock is held", async () => {
    mkdirSync(join(directory, "_datatap"));
    writeFileSync(join(directory, "_datatap", "rows.json.lock"), "");
    const rows = resource("rows", { load: () => [{ id: 1 }] });

    await expect(datatap({ destination: destination() }).run(rows)).rejects.toMatchObject({
      cause: {
        _tag: "DestinationError",
        kind: "transient",
        hint: expect.stringContaining("delete the .lock file"),
      },
    });
    expect(readdirSync(join(directory, "rows"))).toStrictEqual([]);
  });

  it("commits when the state write fails after the state was written", async () => {
    const rows = resource("rows", { load: () => [{ id: 1 }] });

    await datatap({
      destination: filesystem({ storage: failingAfterStateWrite(storage()), format }),
    }).run(rows);

    expect(await readTable(storage(), "rows", format)).toStrictEqual([{ id: 1 }]);
  });

  it("removes its files when the state write fails before the state was written", async () => {
    const rows = resource("rows", { load: () => [{ id: 1 }] });

    await expect(
      datatap({
        destination: filesystem({ storage: failingStateWrite(storage(), false), format }),
      }).run(rows),
    ).rejects.toMatchObject({ _tag: "RunError" });
    expect({
      manifest: await manifestOf(storage(), "rows"),
      onDisk: filesOnDisk("rows"),
    }).toStrictEqual({ manifest: undefined, onDisk: [] });
  });

  it("keeps its files when the state cannot be read again after a failed state write", async () => {
    const rows = resource("rows", { load: () => [{ id: 1 }] });

    await expect(
      datatap({
        destination: filesystem({ storage: failingStateWrite(storage(), true), format }),
      }).run(rows),
    ).rejects.toMatchObject({
      _tag: "RunError",
      message: expect.stringContaining("connection reset before the state was written"),
    });
    expect(filesOnDisk("rows")).toHaveLength(1);
  });

  it("fails when the state write fails before the state was written and the run wrote no files", async () => {
    await datatap({ destination: destination() }).run(plansResource([{ id: 1 }]));

    await expect(
      datatap({
        destination: filesystem({ storage: failingStateWrite(storage(), false), format }),
      }).run(plansResource([])),
    ).rejects.toMatchObject({ _tag: "RunError" });
    expect(await readTable(storage(), "plans", format)).toStrictEqual([{ id: 1 }]);
  });

  it("commits an empty replace run when the state write fails after the state was written", async () => {
    await datatap({ destination: destination() }).run(plansResource([{ id: 1 }]));

    await datatap({
      destination: filesystem({ storage: failingAfterStateWrite(storage()), format }),
    }).run(plansResource([]));

    expect(await readTable(storage(), "plans", format)).toStrictEqual([]);
  });

  it("commits an append run with no rows when the state write fails after the state was written", async () => {
    await datatap({ destination: destination() }).run(
      resource("rows", { load: () => [{ id: 1 }] }),
    );

    await datatap({
      destination: filesystem({ storage: failingAfterStateWrite(storage()), format }),
    }).run(resource("rows", { load: () => [] }));

    expect(await readTable(storage(), "rows", format)).toStrictEqual([{ id: 1 }]);
  });

  it("keeps the files a later run still lists when its own state write landed and then failed", async () => {
    const tap = datatap({ destination: destination() });
    await tap.run(
      accountsResource([
        { region: "eu", id: 1, name: "Ada" },
        { region: "eu", id: 2, name: "Lin" },
      ]),
    );

    await datatap({
      destination: filesystem({
        storage: committingThenFailing(storage(), async () => {
          await tap.run(accountsResource([{ region: "eu", id: 1, name: "Grace" }]));
        }),
        format,
      }),
    }).run(accountsResource([{ region: "eu", id: 1, name: "Mae" }]));

    expect((await readTable(storage(), "accounts", format)).toSorted(byId)).toStrictEqual([
      { region: "eu", id: 1, name: "Grace" },
      { region: "eu", id: 2, name: "Lin" },
    ]);
  });

  it("aborts the upload of a rewritten copy that fails to complete", async () => {
    await datatap({ destination: destination() }).run(
      accountsResource([
        { region: "eu", id: 1, name: "Ada" },
        { region: "eu", id: 2, name: "Lin" },
      ]),
    );

    await expect(
      datatap({
        destination: filesystem({ storage: failingSecondCompletion(storage()), format }),
      }).run(accountsResource([{ region: "eu", id: 1, name: "Grace" }])),
    ).rejects.toMatchObject({ _tag: "RunError" });
    expect(filesUnder("_datatap/tmp")).toStrictEqual([]);
  });

  it("rewrites only the older files that hold a key the run loads again, and drops a file with no rows left", async () => {
    const files = async () => ((await manifestOf(storage(), "accounts"))?.files ?? []).toSorted();
    await datatap({ destination: destination() }).run(
      accountsResource([
        { region: "eu", id: 1, name: "a" },
        { region: "us", id: 2, name: "a" },
      ]),
    );
    const [first] = await files();
    await datatap({ destination: destination() }).run(
      accountsResource([
        { region: "eu", id: 2, name: "b" },
        { region: "us", id: 1, name: "b" },
      ]),
    );
    const second = await files();
    await datatap({ destination: destination() }).run(
      accountsResource([
        { region: "eu", id: 1, name: "c" },
        { region: "us", id: 2, name: "c" },
      ]),
    );
    const third = await files();

    expect({
      firstKept: second.includes(first ?? ""),
      firstDropped: !third.includes(first ?? ""),
      counts: [second.length, third.length],
      rows: (await readTable(storage(), "accounts", format)).toSorted(
        (left, right) =>
          String(left["region"]).localeCompare(String(right["region"])) ||
          Number(left["id"]) - Number(right["id"]),
      ),
    }).toStrictEqual({
      firstKept: true,
      firstDropped: true,
      counts: [2, 2],
      rows: [
        { region: "eu", id: 1, name: "c" },
        { region: "eu", id: 2, name: "b" },
        { region: "us", id: 1, name: "b" },
        { region: "us", id: 2, name: "c" },
      ],
    });
  });

  it("drops every older file of a merge table on a full refresh", async () => {
    await datatap({ destination: destination() }).run(itemsResource(1));
    await datatap({ destination: destination() }).run(itemsResource(2));

    await datatap({ destination: destination() }).run(itemsResource(3), { fullRefresh: true });

    expect({
      rows: await readTable(storage(), "items", format),
      onDisk: filesOnDisk("items"),
    }).toStrictEqual({
      rows: [{ id: 3 }],
      onDisk: (await manifestOf(storage(), "items"))?.files ?? [],
    });
  });

  it("fails with the read error when an older file cannot be read and no other run committed", async () => {
    await datatap({ destination: destination() }).run(itemsResource(1));
    const unreadable: Storage = {
      ...storage(),
      readRange: async () => {
        throw new Error("the disk is gone");
      },
    };

    await expect(
      datatap({ destination: filesystem({ storage: unreadable, format }) }).run(itemsResource(1)),
    ).rejects.toMatchObject({ kind: "unknown" });
  });

  it("fails with the read error when an older file and the state object cannot be read again", async () => {
    await datatap({ destination: destination() }).run(itemsResource(1));
    const inner = storage();
    let diskGone = false;
    const unreadable: Storage = {
      ...inner,
      read: async (key) => {
        if (diskGone) {
          throw new Error("the state cannot be read again");
        }

        return inner.read(key);
      },
      readRange: async () => {
        diskGone = true;
        throw new Error("the disk is gone");
      },
    };

    await expect(
      datatap({ destination: filesystem({ storage: unreadable, format }) }).run(itemsResource(1)),
    ).rejects.toMatchObject({ message: expect.stringContaining("the disk is gone") });
  });

  it("fails with a data error when the state object is not datatap state", async () => {
    mkdirSync(join(directory, "_datatap"));
    writeFileSync(join(directory, "_datatap", "rows.json"), "not json");
    const rows = resource("rows", { load: () => [{ id: 1 }] });

    await expect(datatap({ destination: destination() }).run(rows)).rejects.toMatchObject({
      cause: {
        _tag: "DestinationError",
        kind: "data",
        hint: expect.stringContaining("Restore it from a backup"),
      },
    });
  });

  it("names each file after the table and the load id", async () => {
    const rows = resource("rows", { load: () => [{ id: 1 }] });

    const result = await datatap({ destination: destination() }).run(rows);

    expect((await manifestOf(storage(), "rows"))?.files).toStrictEqual([
      expect.stringMatching(new RegExp(`^rows/${result.loadId}-[0-9a-z]{6}\\.${format}$`)),
    ]);
  });

  it("names the folder of a table with letters outside ASCII exactly as the table", async () => {
    const rows = resource("Café Orders", { load: () => [{ id: 1 }] });

    await datatap({ destination: destination() }).run(rows);

    expect(readdirSync(directory).toSorted()).toStrictEqual(["_datatap", "café_orders"]);
  });

  it("writes one file for many batches of the same columns", async () => {
    const rows = resource("rows", { load: () => [{ id: 1 }, { id: 2 }, { id: 3 }] });

    await datatap({ destination: destination(), batchSize: 1 }).run(rows);

    expect({
      files: (await manifestOf(storage(), "rows"))?.files,
      rows: await readTable(storage(), "rows", format),
    }).toStrictEqual({
      files: [expect.stringMatching(fileKey("rows", format))],
      rows: [{ id: 1 }, { id: 2 }, { id: 3 }],
    });
  });

  it("empties a replace resource when a run loads no rows", async () => {
    const tap = datatap({ destination: destination() });
    let run = 0;
    const plans = resource("plans", {
      write: "replace",
      load: () => {
        run += 1;

        return run === 1 ? [{ id: 1 }] : [];
      },
    });

    await tap.run(plans);
    await tap.run(plans);

    expect(await readTable(storage(), "plans", format)).toStrictEqual([]);
    expect(readdirSync(join(directory, "plans"))).toStrictEqual([]);
  });

  it("removes the files it completed when a later file fails to complete", async () => {
    const connection = await filesystem({
      storage: failingSecondCompletion(storage()),
      format,
    }).connect();
    const transaction = await connection.begin();
    await transaction.claim("notes", new AbortController().signal);
    await transaction.insert(notes, [{ _datatap_load_id: "a", id: 1 }]);
    await transaction.insert({ ...notes, name: "other" }, [{ _datatap_load_id: "a", id: 2 }]);
    await transaction.writeState("notes", "{}");

    await expect(transaction.commit(new AbortController().signal)).rejects.toThrow(
      "second completion failed",
    );
    await transaction.rollback();
    await connection.close();

    expect({
      notes: readdirSync(join(directory, "notes")),
      tmp: readdirSync(join(directory, "_datatap", "tmp")),
      manifest: await manifestOf(storage(), "notes"),
    }).toStrictEqual({ notes: [], tmp: [], manifest: undefined });
  });
});

describe("filesystem destination when a batch adds a column", () => {
  const events = resource("events", {
    load: () => [{ id: 1 }, { id: 2, kind: "push" }],
  });

  it("starts a new Parquet file for the new schema", async () => {
    await datatap({
      destination: filesystem({ storage: storage(), format: "parquet" }),
      batchSize: 1,
    }).run(events);

    expect({
      files: (await manifestOf(storage(), "events"))?.files,
      rows: await readTable(storage(), "events", "parquet"),
    }).toStrictEqual({
      files: [
        expect.stringMatching(fileKey("events", "parquet")),
        expect.stringMatching(fileKey("events", "parquet")),
      ],
      rows: [{ id: 1 }, { id: 2, kind: "push" }],
    });
  });

  it("starts a new Parquet file when a value of another type makes a variant column", async () => {
    const codes = resource("codes", {
      load: () => [
        { id: 1, code: 7 },
        { id: 2, code: "x7" },
      ],
    });

    await datatap({
      destination: filesystem({ storage: storage(), format: "parquet" }),
      batchSize: 1,
    }).run(codes);

    expect(await readTable(storage(), "codes", "parquet")).toStrictEqual([
      { id: 1, code: 7 },
      { id: 2, code: null, code__v_text: "x7" },
    ]);
  });

  it("keeps writing the same JSON Lines file", async () => {
    await datatap({
      destination: filesystem({ storage: storage(), format: "jsonl" }),
      batchSize: 1,
    }).run(events);

    expect({
      files: (await manifestOf(storage(), "events"))?.files,
      rows: await readTable(storage(), "events", "jsonl"),
    }).toStrictEqual({
      files: [expect.stringMatching(fileKey("events", "jsonl"))],
      rows: [{ id: 1 }, { id: 2, kind: "push" }],
    });
  });
});

describe("filesystem destination merging JSON Lines", () => {
  it("merges rows whose numbers JSON spells with an exponent", async () => {
    const tap = datatap({ destination: filesystem({ storage: storage(), format: "jsonl" }) });
    const amounts = resource("amounts", {
      write: "merge",
      primaryKey: "id",
      load: () => [{ id: 1, amount: 1e21 }],
    });

    await tap.run(amounts);
    await tap.run(amounts);

    expect(await readTable(storage(), "amounts", "jsonl")).toStrictEqual([{ id: 1, amount: 1e21 }]);
  });
});

describe("filesystem destination writing parquet", () => {
  it("annotates columns so other readers see text, JSON and UTC timestamps", async () => {
    const events = resource("events", {
      load: () => [{ name: "push", at: "2026-01-02T03:04:05.123456+02:00", tags: ["infra"] }],
    });

    await datatap({
      destination: filesystem({ storage: storage(), format: "parquet" }),
    }).run(events);
    const body = await readFirstFile(storage(), "events");
    const buffer = new ArrayBuffer(body?.length ?? 0);
    new Uint8Array(buffer).set(body ?? new Uint8Array());
    const columns = Object.fromEntries(
      (await parquetMetadataAsync(buffer)).schema.map((element) => [element.name, element]),
    );

    expect({
      name: columns["name"]?.converted_type?.toLowerCase(),
      tags: columns["tags"]?.converted_type,
      at: columns["at"]?.logical_type,
      rows: await parquetReadObjects({ file: buffer, columns: ["at", "tags"], utf8: true }),
    }).toStrictEqual({
      name: "utf8",
      tags: "JSON",
      at: { type: "TIMESTAMP", isAdjustedToUTC: true, unit: "MICROS" },
      rows: [{ at: new Date("2026-01-02T01:04:05.123Z"), tags: ["infra"] }],
    });
  });

  it("rejects a value that does not fit its column as a data error", async () => {
    const connection = await filesystem({
      storage: localDirectory(directory),
      format: "parquet",
    }).connect();
    const transaction = await connection.begin();

    await expect(
      transaction.insert(notes, [{ _datatap_load_id: "x", id: "seven" }]),
    ).rejects.toMatchObject({
      _tag: "UnwritableValue",
      kind: "data",
      hint: expect.stringContaining("Convert the value where the resource builds its records"),
    });
    await transaction.rollback();
    await connection.close();
  });
});

const MINUTE_MS = 60_000;

const placeFile = (key: string, ageMs: number) => {
  const path = join(directory, key);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, "{}\n");
  const modified = new Date(Date.now() - ageMs);
  utimesSync(path, modified, modified);
};

const filesUnder = (folder: string) =>
  readdirSync(join(directory, folder))
    .map((name) => `${folder}/${name}`)
    .toSorted();

const placeOrphans = () => {
  placeFile("notes/old-aaaaaa.jsonl", 2 * 60 * MINUTE_MS);
  placeFile("notes/young-bbbbbb.jsonl", 10 * MINUTE_MS);
  placeFile("notes/readme.txt", 2 * 60 * MINUTE_MS);
  placeFile("_datatap/tmp/stale-upload", 2 * 60 * MINUTE_MS);
};

const bloomColumns = async () => {
  const keys = (await manifestOf(storage(), "accounts"))?.files ?? [];

  return Promise.all(
    keys.map(async (key) => {
      const body = (await storage().read(key))?.body ?? new Uint8Array();
      const buffer = new ArrayBuffer(body.length);
      new Uint8Array(buffer).set(body);
      const metadata = await parquetMetadataAsync(buffer);

      return (metadata.row_groups[0]?.columns ?? []).flatMap((column) =>
        column.meta_data?.bloom_filter_offset === undefined
          ? []
          : column.meta_data.path_in_schema.join("."),
      );
    }),
  );
};

const ledgerTable: TableSchema = {
  name: "ledger",
  writeDisposition: "merge",
  columns: [
    { name: "_datatap_load_id", type: "text", primaryKey: false },
    { name: "id", type: "bigint", primaryKey: true },
    { name: "deleted", type: "bool", primaryKey: false },
  ],
};

const ledgerResource = (ids: ReadonlyArray<number>, deleted: boolean) =>
  resource("ledger", {
    write: "merge",
    primaryKey: "id",
    deleted: (record: { readonly deleted: boolean }) => record.deleted,
    load: () => ids.map((id) => ({ id, deleted })),
  });

const ledgerFiles = async () => ((await manifestOf(storage(), "ledger"))?.files ?? []).toSorted();

describe.each(FORMATS)("filesystem destination deleting rows from %s files", (format) => {
  const destination = () => filesystem({ storage: storage(), format });

  const ledgerIds = async () =>
    (await readTable(storage(), "ledger", format))
      .map((row) => Number(row["id"]))
      .toSorted((left, right) => left - right);

  const seed = () => datatap({ destination: destination() }).run(ledgerResource([1, 2], false));

  it("removes its rewritten copy and fails as transient when another run commits during a delete-only rewrite", async () => {
    await seed();
    const signal = new AbortController().signal;
    const connection = await destination().connect();
    const slow = await connection.begin();
    const fast = await connection.begin();
    await slow.claim("ledger", signal);
    await fast.claim("ledger", signal);
    await fast.upsert(ledgerTable, [{ _datatap_load_id: "fast", id: 3, deleted: false }]);
    await fast.writeState("ledger", "{}");
    await fast.commit(signal);
    expect(slow.delete).toBeTypeOf("function");
    await slow.delete?.(ledgerTable, [{ id: 1 }]);
    await slow.writeState("ledger", "{}");

    await expect(slow.commit(signal)).rejects.toMatchObject({
      _tag: "StateConflict",
      kind: "transient",
    });
    await connection.close();

    expect({ ids: await ledgerIds(), onDisk: filesOnDisk("ledger") }).toStrictEqual({
      ids: [1, 2, 3],
      onDisk: await ledgerFiles(),
    });
  });

  it("commits a delete-only run when the state write fails after the state was written", async () => {
    await seed();

    await datatap({
      destination: filesystem({ storage: failingAfterStateWrite(storage()), format }),
    }).run(ledgerResource([1], true));

    expect({ ids: await ledgerIds(), onDisk: filesOnDisk("ledger") }).toStrictEqual({
      ids: [2],
      onDisk: await ledgerFiles(),
    });
  });

  it("keeps the older files when the state write of a delete-only run fails before the state was written", async () => {
    await seed();
    const before = await ledgerFiles();

    await expect(
      datatap({
        destination: filesystem({ storage: failingStateWrite(storage(), false), format }),
      }).run(ledgerResource([1, 2], true)),
    ).rejects.toMatchObject({ _tag: "RunError" });

    expect({
      ids: await ledgerIds(),
      onDisk: filesOnDisk("ledger"),
      files: await ledgerFiles(),
    }).toStrictEqual({
      ids: [1, 2],
      onDisk: before,
      files: before,
    });
  });

  it.each([
    { gone: [1], left: [2], files: 1 },
    { gone: [1, 2], left: [], files: 0 },
  ])(
    "cleans up the older file of a delete-only run that removes $gone when its delete fails",
    async ({ gone, left, files }) => {
      await seed();
      filesUnder("ledger").forEach((key) => {
        const modified = new Date(Date.now() - 2 * 60 * MINUTE_MS);
        utimesSync(join(directory, key), modified, modified);
      });

      await datatap({
        destination: filesystem({ storage: failingFirstDelete(storage()), format }),
      }).run(ledgerResource(gone, true));

      expect({ ids: await ledgerIds(), onDisk: filesOnDisk("ledger") }).toStrictEqual({
        ids: left,
        onDisk: await ledgerFiles(),
      });
      expect(await ledgerFiles()).toHaveLength(files);
    },
  );
});

describe("filesystem destination cleaning up orphaned files", () => {
  const notesResource = resource("notes", { load: () => [{ id: 1 }] });

  it("removes datatap files older than an hour that the state does not list, and staged files", async () => {
    placeOrphans();

    await datatap({ destination: filesystem({ storage: storage(), format: "jsonl" }) }).run(
      notesResource,
    );

    expect({ notes: filesUnder("notes"), staged: filesUnder("_datatap/tmp") }).toStrictEqual({
      notes: [
        ...((await manifestOf(storage(), "notes"))?.files ?? []),
        "notes/readme.txt",
        "notes/young-bbbbbb.jsonl",
      ].toSorted(),
      staged: [],
    });
  });

  it("keeps the files another run committed after this run wrote its state", async () => {
    const other = datatap({ destination: filesystem({ storage: storage(), format: "jsonl" }) });

    await datatap({
      destination: filesystem({
        storage: beforeFirstList(storage(), async () => {
          await other.run(resource("notes", { load: () => [{ id: 2 }] }));
          const modified = new Date(Date.now() - 2 * 60 * MINUTE_MS);
          filesUnder("notes").forEach((key) => {
            utimesSync(join(directory, key), modified, modified);
          });
        }),
        format: "jsonl",
      }),
    }).run(notesResource);

    expect(await readTable(storage(), "notes", "jsonl")).toStrictEqual([{ id: 1 }, { id: 2 }]);
  });

  it("removes younger orphans when the minimum age is lower", async () => {
    placeOrphans();

    await datatap({
      destination: filesystem({
        storage: storage(),
        format: "jsonl",
        orphanCleanup: { minAgeMs: 5 * MINUTE_MS },
      }),
    }).run(notesResource);

    expect(filesUnder("notes")).toStrictEqual(
      [...((await manifestOf(storage(), "notes"))?.files ?? []), "notes/readme.txt"].toSorted(),
    );
  });

  it("keeps every orphan when orphan cleanup is off", async () => {
    placeOrphans();

    await datatap({
      destination: filesystem({ storage: storage(), format: "jsonl", orphanCleanup: false }),
    }).run(notesResource);

    expect({ notes: filesUnder("notes"), staged: filesUnder("_datatap/tmp") }).toStrictEqual({
      notes: [
        ...((await manifestOf(storage(), "notes"))?.files ?? []),
        "notes/old-aaaaaa.jsonl",
        "notes/readme.txt",
        "notes/young-bbbbbb.jsonl",
      ].toSorted(),
      staged: ["_datatap/tmp/stale-upload"],
    });
  });
});

const loadTwice = async (bloomFilter: boolean | undefined) => {
  const tap = datatap({
    destination: filesystem({ storage: storage(), format: "parquet", bloomFilter }),
  });
  await tap.run(
    accountsResource([
      { region: "eu", id: 1, name: "Ada" },
      { region: "eu", id: 2, name: "Lin" },
    ]),
  );
  await tap.run(accountsResource([{ region: "eu", id: 2, name: "Grace" }]));
};

describe("filesystem destination writing bloom filters", () => {
  it("writes them by default on the primary-key columns only, in new and rewritten files", async () => {
    await loadTwice(undefined);

    expect(await bloomColumns()).toStrictEqual([
      ["region", "id"],
      ["region", "id"],
    ]);
  });

  it("writes none when bloom filters are off", async () => {
    await loadTwice(false);

    expect(await bloomColumns()).toStrictEqual([[], []]);
  });
});

describe("committedFiles", () => {
  it("rejects with the state object's error when it is not datatap state", async () => {
    mkdirSync(join(directory, "_datatap"));
    writeFileSync(join(directory, "_datatap", "notes.json"), "not json");

    await expect(committedFiles(storage(), "notes")).rejects.toMatchObject({
      _tag: "InvalidStateObject",
    });
  });

  it("is undefined for a table that has no state", async () => {
    expect(await committedFiles(storage(), "notes")).toBeUndefined();
  });

  it("lists the committed files of a table with the path a reader opens", async () => {
    await datatap({ destination: filesystem({ storage: storage(), format: "jsonl" }) }).run(
      resource("notes", { load: () => [{ id: 1 }] }),
    );

    expect(await committedFiles(storage(), "notes")).toStrictEqual(
      ((await manifestOf(storage(), "notes"))?.files ?? []).map((key) => ({
        key,
        location: join(directory, key),
      })),
    );
  });
});

describe("listAll", () => {
  it.effect("wraps a failing async iterable into a DriverError with the cause", () =>
    Effect.gen(function* () {
      const cause = new Error("listing failed");
      const broken: AsyncIterable<never> = {
        [Symbol.asyncIterator]: () => ({
          next: () => Promise.reject(cause),
        }),
      };
      const failure = yield* Effect.flip(listAll(broken));

      expect(failure).toBeInstanceOf(DriverError);
      expect(failure.cause).toBe(cause);
    }),
  );
});
