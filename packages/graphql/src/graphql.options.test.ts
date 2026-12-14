import { resource as coreResource } from "@datatap/core";
import { rest } from "@datatap/rest";
import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";

import { Word } from "./connection.test-utils.ts";
import { API, ISSUES_QUERY } from "./graphql.test-utils.ts";
import { graphql } from "./index.ts";

const api = graphql({ url: API });
const issues = api.resource("issues", { query: ISSUES_QUERY });

const resourceWith = (...fields: ReadonlyArray<ReadonlyArray<unknown>>) =>
  api.resource("issues", Object.fromEntries([["query", ISSUES_QUERY], ...fields]));

const childWith = (...fields: ReadonlyArray<ReadonlyArray<unknown>>) =>
  api.resource("comments", Object.fromEntries([["query", "query ($n: Int!) { x }"], ...fields]));

const Name = Schema.String.check(Schema.isPattern(/^[a-z]{2,4}$/));

describe("graphql().resource()", () => {
  it.each([
    ["empty", ""],
    ["number", 5],
    ["null", null],
    ["missing", undefined],
    ["list", ["query"]],
    ["object", { text: "query" }],
  ])("throws a TypeError for bad query (%s)", (_name, query) => {
    expect(() => resourceWith(["query", query])).toThrow(TypeError);
    expect(() => resourceWith(["query", query])).toThrow(/query must be a non-empty string/);
  });

  it.each([
    ["text", "text"],
    ["number", 5],
    ["null", null],
    ["boolean", true],
    ["list", ["a"]],
    ["date", { when: new Date(0) }],
    ["function", { nested: { fn: () => 1 } }],
    ["bigint", { big: 1n }],
    ["undefined", { missing: undefined }],
  ])("throws a TypeError for bad variables (%s)", (_name, variables) => {
    expect(() => resourceWith(["variables", variables])).toThrow(TypeError);
    expect(() => resourceWith(["variables", variables])).toThrow(/variables/);
  });

  it.each([
    ["empty dataPath", [["dataPath", ""]], /dataPath must be a non-empty string/],
    [
      "empty cursor variable",
      [["cursor", { field: "updatedAt", variable: "" }]],
      /cursor\.variable/,
    ],
    [
      "after cursor variable",
      [["cursor", { field: "updatedAt", variable: "after" }]],
      /cursor\.variable/,
    ],
    ["merge without primaryKey", [["write", "merge"]], /primaryKey/],
  ] as const)("throws a TypeError for %s", (_what, fields, pattern) => {
    expect(() => resourceWith(...fields)).toThrow(TypeError);
    expect(() => resourceWith(...fields)).toThrow(pattern);
  });

  it.prop(
    "accepts variables of JSON values, an after variable, and any other cursor variable",
    [
      Word,
      Schema.Array(Schema.Tuple([Word, Schema.Union([Schema.String, Schema.Int, Schema.Null])])),
    ],
    ([variable, entries]) => {
      const variables = Object.fromEntries([...entries, ["after", "start"]]);

      expect(
        resourceWith(
          ["variables", variables],
          ["dataPath", "a.b"],
          ["cursor", { field: "updatedAt", variable }],
        ),
      ).toMatchObject({ name: "issues", table: "issues" });
    },
  );
});

describe("graphql().resource() with a parent", () => {
  it.each([
    [
      "parentVariables without parent",
      [["parentVariables", { n: "number" }]],
      /parentVariables but no parent/,
    ],
    [
      "include without parent",
      [["include", ["number"]]],
      /includes parent fields but has no parent/,
    ],
    [
      "parent without parentVariables",
      [["parent", issues]],
      /the parent "issues" but no parentVariables, so every parent record would send the same request/,
    ],
    [
      "parent with empty parentVariables",
      [
        ["parent", issues],
        ["parentVariables", {}],
      ],
      /the parent "issues" but no parentVariables, so every parent record would send the same request/,
    ],
    [
      "rest parent",
      [
        ["parent", rest({ baseUrl: API }).resource("issues")],
        ["parentVariables", { n: "number" }],
      ],
      /parent that graphql\(\)\.resource\(\) did not create/,
    ],
    [
      "core parent",
      [
        ["parent", coreResource("issues", { load: () => [] })],
        ["parentVariables", { n: "number" }],
      ],
      /parent that graphql\(\)\.resource\(\) did not create/,
    ],
    [
      "plain object parent",
      [
        ["parent", { name: "issues" }],
        ["parentVariables", { n: "number" }],
      ],
      /parent that graphql\(\)\.resource\(\) did not create/,
    ],
    [
      "after variable",
      [
        ["parent", issues],
        ["parentVariables", { after: "number" }],
      ],
      /parentVariables must not name "after"/,
    ],
    [
      "cursor variable collision",
      [
        ["parent", issues],
        ["parentVariables", { since: "number" }],
        ["cursor", { field: "id", variable: "since" }],
      ],
      /parentVariables must not name "since"/,
    ],
    [
      "static variable collision",
      [
        ["parent", issues],
        ["parentVariables", { org: "number" }],
        ["variables", { org: 1 }],
      ],
      /parentVariables must not name "org"/,
    ],
  ] as const)("throws a TypeError for %s", (_what, fields, pattern) => {
    expect(() => childWith(...fields)).toThrow(TypeError);
    expect(() => childWith(...fields)).toThrow(pattern);
  });

  it.prop(
    "accepts any other variable name, a parent from another graphql() client and a grandparent chain",
    [Name, Name],
    ([name, other]) => {
      const parent = graphql({ url: API }).resource("issues", { query: ISSUES_QUERY });
      const child = childWith(
        ["parent", parent],
        ["parentVariables", { [`v_${name}`]: "number" }],
        ["variables", { [`s_${name}`]: 1 }],
        ["cursor", { field: "id", variable: `c_${other}` }],
        ["include", ["number"]],
      );

      expect(
        childWith(["parent", child], ["parentVariables", { [`g_${other}`]: "id" }]),
      ).toMatchObject({ name: "comments" });
    },
  );
});

describe("graphql()", () => {
  it.each([
    "",
    "not a url",
    "ftp://api.example.com/graphql",
    "https://user:pw@api.example.com/graphql",
  ])("throws a TypeError naming url for %j", (url) => {
    expect(() => graphql({ url })).toThrow(TypeError);
    expect(() => graphql({ url })).toThrow(/^url /);
  });

  it.each([
    ["rps-zero", { requestsPerSecond: 0 }],
    ["rps-nan", { requestsPerSecond: Number.NaN }],
    ["negative retries", { retry: { maxRetries: -1 } }],
  ])("throws a TypeError for %s", (_what, options) => {
    expect(() => graphql({ url: API, ...options })).toThrow(TypeError);
  });
});
