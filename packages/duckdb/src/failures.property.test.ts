import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";

import { classifyDuckdbError } from "./failures.ts";

const ANCHORED = [
  ["TransactionContext Error: Conflict on ", "transient"],
  ["TransactionContext Error: Catalog write-write conflict on ", "transient"],
  [
    "TransactionContext Error: Failed to commit: PRIMARY KEY or UNIQUE constraint violation",
    "transient",
  ],
  ["IO Error: Could not set lock on file ", "transient"],
  [
    'IO Error: Failed to attach DuckLake MetaData "__ducklake_metadata_lake" at path + "lake"Could not set lock on file ',
    "transient",
  ],
  ["IO Error: Cannot open file ", "auth"],
  ["Constraint Error: ", "data"],
  ["Conversion Error: ", "data"],
  ["Out of Range Error: ", "data"],
] as const;

const Anchored = Schema.Literals(ANCHORED.map(([prefix]) => prefix));

const kindOf = (prefix: (typeof ANCHORED)[number][0]) =>
  ANCHORED.find(([known]) => known === prefix)?.[1];

const messageOf = (prefix: (typeof ANCHORED)[number][0], rest: string) =>
  prefix === "IO Error: Cannot open file "
    ? `${prefix}"${rest}": Permission denied`
    : prefix + rest;

const Rest = Schema.String;

const Foreign = Schema.Literals([
  "Catalog Error: ",
  "Parser Error: ",
  "Binder Error: ",
  "Invalid Input Error: ",
  "IO Error: ",
]);

describe("classifyDuckdbError", () => {
  it.prop(
    "classifies a message by the prefix DuckDB gives its error class",
    [Anchored, Rest],
    ([prefix, rest]) => {
      expect(classifyDuckdbError(new Error(messageOf(prefix, rest)))?.kind).toBe(kindOf(prefix));
    },
  );

  it.prop(
    "classifies a read-only database as auth whatever statement and database it names",
    [Rest, Rest],
    ([statement, database]) => {
      expect(
        classifyDuckdbError(
          new Error(
            `Invalid Input Error: Cannot execute statement of type "${statement}" on database "${database}" which is attached in read-only mode!`,
          ),
        )?.kind,
      ).toBe("auth");
    },
  );

  it.prop(
    "ignores a known message that follows another error's prefix",
    [Foreign, Anchored, Rest],
    ([foreign, prefix, rest]) => {
      expect(classifyDuckdbError(new Error(foreign + messageOf(prefix, rest)))).toBeUndefined();
    },
  );

  it.prop("leaves other error classes unclassified", [Foreign, Rest], ([foreign, rest]) => {
    expect(
      classifyDuckdbError(new Error(foreign + rest.replaceAll("read-only", ""))),
    ).toBeUndefined();
  });

  it.prop(
    "leaves a commit that failed for a reason other than a duplicate key unclassified",
    [Foreign, Rest],
    ([foreign, rest]) => {
      expect(
        classifyDuckdbError(
          new Error(
            `TransactionContext Error: Failed to commit: ${foreign}${rest.replaceAll("read-only", "")}`,
          ),
        ),
      ).toBeUndefined();
    },
  );

  it.prop("gives every class a hint that says what to do", [Anchored, Rest], ([prefix, rest]) => {
    expect(
      (classifyDuckdbError(new Error(messageOf(prefix, rest)))?.hint ?? "").length,
    ).toBeGreaterThan(20);
  });

  it.prop(
    "leaves anything that is not an Error unclassified",
    [Schema.Union([Schema.String, Schema.Finite, Schema.Null, Schema.Undefined])],
    ([value]) => {
      expect(classifyDuckdbError(value)).toBeUndefined();
    },
  );

  it.prop("names the other process in the hint of a locked file", [Rest], ([rest]) => {
    expect(
      classifyDuckdbError(new Error(`IO Error: Could not set lock on file ${rest}`))?.hint,
    ).toContain("Another process");
  });

  it.prop(
    "names the writer outside datatap's lock in the hint of a failed commit",
    [Rest],
    ([rest]) => {
      expect(
        classifyDuckdbError(
          new Error(
            `TransactionContext Error: Failed to commit: PRIMARY KEY or UNIQUE constraint violation${rest}`,
          ),
        )?.hint,
      ).toContain("outside datatap's lock");
    },
  );
});
