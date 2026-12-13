import { describe, expect, it } from "vite-plus/test";

import { DescribedError } from "./errors.ts";
import { memory } from "./memory.ts";
import type { TableSchema } from "./schema/types.ts";

const table: TableSchema = {
  name: "rows",
  writeDisposition: "append",
  columns: [{ name: "id", type: "bigint", primaryKey: true }],
};

const openTransaction = async () => {
  const destination = memory();
  const connection = await destination.connect();

  return { destination, connection, transaction: await connection.begin() };
};

describe("memory destination", () => {
  it("allows one open transaction at a time and frees it on commit or rollback", async () => {
    const { connection, transaction } = await openTransaction();

    await expect(connection.begin()).rejects.toMatchObject({
      _tag: "DescribedError",
      message: "The memory destination supports one open transaction at a time.",
    });
    await transaction.rollback();

    const second = await connection.begin();

    await second.commit(new AbortController().signal);
    await expect(connection.begin()).resolves.toBeDefined();
  });

  it("refuses to create a table twice", async () => {
    const { transaction } = await openTransaction();

    await transaction.applySchemaChanges([{ kind: "create-table", table }]);

    await expect(transaction.applySchemaChanges([{ kind: "create-table", table }])).rejects.toEqual(
      new DescribedError({ message: 'Table "rows" already exists.' }),
    );
  });

  it.each(["truncate", "insert", "upsert"] as const)(
    "refuses to %s a table that does not exist",
    async (operation) => {
      const { transaction } = await openTransaction();
      const attempt =
        operation === "truncate"
          ? transaction.truncate(table)
          : transaction[operation](table, [{ id: 1 }]);

      await expect(attempt).rejects.toEqual(
        new DescribedError({ message: 'Table "rows" does not exist.' }),
      );
    },
  );

  it("refuses to read rows of a table that was never committed", async () => {
    const { destination, transaction } = await openTransaction();

    await transaction.applySchemaChanges([{ kind: "create-table", table }]);

    expect(() => destination.rows("rows")).toThrow(
      new DescribedError({ message: 'Table "rows" does not exist.' }),
    );
  });
});

const commit = (transaction: { readonly commit: (signal: AbortSignal) => Promise<void> }) =>
  transaction.commit(new AbortController().signal);

describe("memory destination drift", () => {
  it("sees a table, its rows and its state through the transaction that wrote them only after the commit", async () => {
    const { connection, transaction } = await openTransaction();

    await transaction.applySchemaChanges([{ kind: "create-table", table }]);
    await transaction.insert(table, [{ id: 1 }]);
    await transaction.writeState("rows", "state");

    expect(await transaction.observe(table)).toStrictEqual({ kind: "present", drift: [] });
    expect(await transaction.hasRows("rows")).toBe(true);
    expect(await connection.observe(table, new AbortController().signal)).toStrictEqual({
      kind: "absent",
    });

    await commit(transaction);

    expect(await connection.observe(table, new AbortController().signal)).toStrictEqual({
      kind: "present",
      drift: [],
    });
  });

  it("reports a created table with no rows as empty, and one that was truncated too", async () => {
    const { transaction } = await openTransaction();

    expect(await transaction.hasRows("rows")).toBe(false);

    await transaction.applySchemaChanges([{ kind: "create-table", table }]);

    expect(await transaction.hasRows("rows")).toBe(false);

    await transaction.insert(table, [{ id: 1 }]);
    await transaction.truncate(table);

    expect(await transaction.hasRows("rows")).toBe(false);
  });

  it("drops a table and its rows, and the next observation says absent", async () => {
    const { destination, connection, transaction } = await openTransaction();

    await transaction.applySchemaChanges([{ kind: "create-table", table }]);
    await transaction.insert(table, [{ id: 1 }]);
    await commit(transaction);
    destination.dropTable("rows");

    expect(destination.tables()).toStrictEqual([]);
    expect(await connection.observe(table, new AbortController().signal)).toStrictEqual({
      kind: "absent",
    });
    expect(() => destination.rows("rows")).toThrow('Table "rows" does not exist.');
  });

  it("drops a table out from under the transaction that is open, and the claim sees it gone", async () => {
    const { destination, connection, transaction } = await openTransaction();

    await transaction.applySchemaChanges([{ kind: "create-table", table }]);
    await transaction.insert(table, [{ id: 1 }]);
    await commit(transaction);

    const open = await connection.begin();

    destination.dropTable("rows");

    expect(await open.observe(table)).toStrictEqual({ kind: "absent" });
    await expect(open.insert(table, [{ id: 2 }])).rejects.toThrow('Table "rows" does not exist.');
    await open.rollback();
  });

  it("drops a state, also from the transaction that is open, and keeps the rows", async () => {
    const { destination, connection, transaction } = await openTransaction();

    await transaction.applySchemaChanges([{ kind: "create-table", table }]);
    await transaction.insert(table, [{ id: 1 }]);
    await transaction.writeState("rows", "state");
    await commit(transaction);

    const open = await connection.begin();

    destination.dropState("rows");

    expect(await open.claim("rows", new AbortController().signal)).toBeUndefined();
    expect(await connection.readState("rows", new AbortController().signal)).toBeUndefined();
    expect(destination.rows("rows")).toStrictEqual([{ id: 1 }]);
    await open.rollback();
  });

  it.each(["dropTable", "dropState"] as const)(
    "refuses %s of a name it does not hold",
    (method) => {
      expect(() => memory()[method]("rows")).toThrow("rows");
    },
  );
});
