import { order } from "../shop.fixture.ts";
import { connect } from "./database.ts";
import type { SourceTarget } from "./database.ts";

const ids = (first: number, last: number) =>
  Array.from({ length: last - first + 1 }, (_unused, index) => first + index);

const editor = (database: Awaited<ReturnType<typeof connect>>) => {
  const orders = database.table("orders");
  const { marker } = database;

  return {
    status: async (status: string, changed: ReadonlyArray<number>) => {
      for (const id of changed) {
        await database.run(`UPDATE ${orders} SET status = ${marker(1)} WHERE id = ${marker(2)}`, [
          status,
          id,
        ]);
      }
    },
    items: (id: number) =>
      database.run(
        `UPDATE ${orders} SET items = ${database.json(1)}, updated_at = ${database.timestamp(2)} WHERE id = ${marker(3)}`,
        [JSON.stringify([{ sku: "é '\\", quantity: 2 }]), "2026-03-01T10:11:12.123Z", id],
      ),
    remove: async (removed: ReadonlyArray<number>) => {
      for (const id of removed) {
        await database.run(`DELETE FROM ${orders} WHERE id = ${marker(1)}`, [id]);
      }
    },
    rekey: (from: number, to: number) =>
      database.run(`UPDATE ${orders} SET id = ${marker(1)} WHERE id = ${marker(2)}`, [to, from]),
    add: async (added: ReadonlyArray<number>) => {
      for (const id of added) {
        await database.insert(order(id, 0, 0));
      }
    },
  };
};

type Editor = ReturnType<typeof editor>;

const ROUNDS = {
  "during-copy": async (edit) => {
    await edit.status("during-copy", [1, 201]);
    await edit.remove([2, 200]);
    await edit.rekey(3, 2000);
    await edit.add([251]);
  },
  change: async (edit) => {
    await edit.status("refunded", [1, 4, 8]);
    await edit.items(9);
    await edit.remove([5, 6, 8]);
    await edit.rekey(7, 1007);
    await edit.add([8, 252, 253]);
  },
  bulk: async (edit) => {
    await edit.status("bulk", ids(101, 180));
    await edit.remove(ids(181, 190));
    await edit.rekey(191, 1191);
    await edit.add(ids(301, 320));
  },
  overlap: async (edit) => {
    await edit.status("overlap", ids(10, 90));
    await edit.remove(ids(91, 100));
    await edit.rekey(202, 1202);
    await edit.add(ids(401, 410));
  },
  "after-truncate": (edit) => edit.add([1, 2, 3]),
  "before-expiry": (edit) => edit.add([5]),
  "after-recover": async (edit) => {
    await edit.status("recovered", [1]);
    await edit.remove([2]);
    await edit.rekey(3, 30);
    await edit.add([4]);
  },
} satisfies Record<string, (edit: Editor) => Promise<void>>;

const STATEMENTS = new Set(["truncate", "recreate", "expire"]);

const isRound = (round: string): round is keyof typeof ROUNDS => Object.hasOwn(ROUNDS, round);

export const mutateSource = async (target: SourceTarget, round: string) => {
  const apply = isRound(round) ? ROUNDS[round] : undefined;

  if (target.kind === "files" || (apply === undefined && !STATEMENTS.has(round))) {
    throw new TypeError(`--mutate takes ${[...STATEMENTS, ...Object.keys(ROUNDS)].join(", ")}`);
  }

  const database = await connect(target);

  try {
    if (round === "truncate") {
      await database.run(`TRUNCATE TABLE ${database.table("orders")}`);
    } else if (round === "recreate") {
      await database.run("BEGIN");
      await database.run(`DROP TABLE ${database.table("orders")}`);
      await database.createOrders();
      await editor(database).add([1, 2, 3]);
      await database.run("COMMIT");
    } else if (round === "expire") {
      await database.run("CALL ducklake_expire_snapshots(current_database(), older_than => now())");
    } else if (apply !== undefined) {
      await database.run("BEGIN");
      await apply(editor(database));
      await database.run("COMMIT");

      if (round === "bulk") {
        await database.flush();
      }
    }
  } finally {
    await database.close();
  }
};
