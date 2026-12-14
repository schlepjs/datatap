import { datatap, resource } from "@datatap/core";
import type { Resource } from "@datatap/core";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { filesystem } from "./filesystem.ts";
import { readTable } from "./filesystem.test-utils.ts";
import { localDirectory } from "./local-directory.ts";
import { outcome, signalingClaim } from "./overlap.test-utils.ts";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "datatap-overlap-"));
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

const heldResource = (name: string, id: number, release: Promise<void>) =>
  resource(name, {
    async *load() {
      yield { id };
      await release;
    },
  });

const overlap = async (held: (release: Promise<void>) => Resource, other: Resource) => {
  const claimed = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const storage = localDirectory(directory);
  const target = held(release.promise);
  const first = outcome(
    datatap({
      destination: filesystem({
        storage: signalingClaim(storage, target.table, claimed),
        format: "jsonl",
      }),
      batchSize: 1,
    }).run(target),
  );

  await claimed.promise;
  const second = await outcome(
    datatap({ destination: filesystem({ storage, format: "jsonl" }) }).run(other),
  );
  release.resolve();

  return { first: await first, second, storage };
};

describe("overlapping runs on the filesystem destination", () => {
  it("commits both runs when they load different tables", async () => {
    const { first, second, storage } = await overlap(
      (release) => heldResource("orders", 1, release),
      resource("customers", { load: () => [{ id: 2 }] }),
    );

    expect({
      first,
      second,
      states: readdirSync(join(directory, "_datatap"))
        .filter((name) => name.endsWith(".json"))
        .toSorted(),
      orders: await readTable(storage, "orders", "jsonl"),
      customers: await readTable(storage, "customers", "jsonl"),
    }).toStrictEqual({
      first: "committed",
      second: "committed",
      states: ["customers.json", "orders.json"],
      orders: [{ id: 1 }],
      customers: [{ id: 2 }],
    });
  });
});
