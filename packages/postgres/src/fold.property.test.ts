import type { SourceValue } from "@datatap/sql";
import { compareCursorValues } from "@datatap/core/internal";
import { describe, expect, it } from "@effect/vitest";

import { foldChanges } from "./fold.ts";
import { FirstLsn, Identity, simulate, Transactions } from "./fold.test-utils.ts";

const parse = (oid: number) => (oid === 20 ? Number : String);

const fold = (transactions: typeof Transactions.Type, firstLsn: bigint, identity: Identity) => {
  const { messages, expected } = simulate(transactions, firstLsn, new Map([[1, "seed"]]), identity);
  const folded = foldChanges(messages, { schema: "public", name: "orders" }, ["id"], parse);

  if (folded.kind !== "ok") {
    throw new Error(folded.message);
  }

  return { folded, expected, count: transactions.length };
};

describe("folding changes", () => {
  it.prop(
    "gives the same rows when its records are merged as when the operations are applied",
    [Transactions, FirstLsn, Identity],
    ([transactions, firstLsn, identity]) => {
      const { folded, expected } = fold(transactions, firstLsn, identity);
      const merged = new Map<number, SourceValue | undefined>([[1, "seed"]]);

      for (const record of folded.records) {
        const key = Number(record["id"]);

        if (folded.deletes.has(record)) {
          merged.delete(key);
        } else {
          merged.set(key, record["v"]);
        }
      }

      expect(merged).toStrictEqual(expected);
    },
  );

  it.prop(
    "emits a position that grows with every record",
    [Transactions, FirstLsn, Identity],
    ([transactions, firstLsn, identity]) => {
      const { folded } = fold(transactions, firstLsn, identity);
      const positions = folded.records.map((record) => {
        const position = record["_lsn"];

        return typeof position === "string" ? position : "";
      });

      expect(
        positions.every(
          (position, index) =>
            index === 0 || compareCursorValues(positions[index - 1] ?? "", position) === -1,
        ),
      ).toBe(true);
    },
  );

  it.prop(
    "ends at the last commit whatever the transactions held",
    [Transactions, FirstLsn, Identity],
    ([transactions, firstLsn, identity]) => {
      const { folded, count } = fold(transactions, firstLsn, identity);

      expect(folded.lastCommit).toBe(count === 0 ? undefined : firstLsn + BigInt(count - 1) * 40n);
    },
  );

  it.prop(
    "reads a key column as the key of a delete and nothing else",
    [Transactions, FirstLsn, Identity],
    ([transactions, firstLsn, identity]) => {
      const { folded } = fold(transactions, firstLsn, identity);

      for (const record of folded.deletes) {
        expect(Object.keys(record).toSorted()).toStrictEqual(["_lsn", "id"]);
      }
    },
  );
});
