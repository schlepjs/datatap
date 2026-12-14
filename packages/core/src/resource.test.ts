import { describe, expect, expectTypeOf, it } from "@effect/vitest";
import { Schema } from "effect";

import { datatap } from "./datatap.ts";
import { memory } from "./memory.ts";
import { position } from "./position.ts";
import type { Position } from "./position.ts";
import { resource } from "./resource.ts";
import type { RowOf } from "./resource.ts";

const sampleLoad = () => [{ id: 1, region: "eu" }];

const ids = (count: number) => Array.from({ length: count }, (_, index) => ({ id: index + 1 }));

describe("resource", () => {
  it("normalizes the table name and defaults to append", () => {
    const issues = resource("openIssues", { load: () => [] });

    expect(issues).toMatchObject({
      table: "open_issues",
      write: "append",
      primaryKey: [],
      cursor: undefined,
    });
  });

  it("rejects a blank name", () => {
    expect(() => resource(" ", { load: () => [] })).toThrow("A resource needs a non-empty name.");
  });

  it("keeps the row type of a source that also yields positions", () => {
    expectTypeOf<RowOf<AsyncGenerator<Position | { readonly id: number }>>>().toEqualTypeOf<{
      readonly id: number;
    }>();
    expectTypeOf<
      RowOf<Iterable<Position | ReadonlyArray<{ readonly id: number }>>>
    >().toEqualTypeOf<{
      readonly id: number;
    }>();

    const issues = resource("issues", {
      primaryKey: "id",
      cursor: { field: "id" },
      async *load() {
        yield { id: 1 };
        yield position("1");
      },
    });

    expect(issues.cursor).toStrictEqual({ field: "id", start: undefined });
  });

  const Options = Schema.Struct({
    write: Schema.Literals(["append", "replace", "merge"]),
    primaryKey: Schema.Array(Schema.Literals(["id", "region"])).check(Schema.isMaxLength(2)),
  });

  it.prop(
    "throws a TypeError for write: merge with no key columns, and accepts every other write and key",
    [Options],
    ([{ write, primaryKey }]) => {
      let outcome = "accepted";

      try {
        resource(
          "items",
          write === "merge"
            ? { write, primaryKey, load: sampleLoad }
            : { write, primaryKey, load: sampleLoad },
        );
      } catch (error) {
        outcome = error instanceof TypeError ? "TypeError" : String(error);
      }

      expect(outcome).toBe(write === "merge" && primaryKey.length === 0 ? "TypeError" : "accepted");
    },
  );

  it("keys stored state by table name, not resource name", async () => {
    const tap = datatap({ destination: memory() });

    await tap.run(
      resource("users", { table: "accounts", cursor: { field: "id" }, load: () => ids(5) }),
    );

    const result = await tap.run(
      resource("accounts", { table: "people", cursor: { field: "id" }, load: () => ids(105) }),
    );

    expect(result.resources[0]?.rowCount).toBe(105);
  });
});
