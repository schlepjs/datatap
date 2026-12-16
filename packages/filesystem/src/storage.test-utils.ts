import { Predicate } from "effect";
import { describe, expect, it } from "vite-plus/test";

import { PART_SIZE } from "./s3.ts";
import type { Storage } from "./storage.ts";

export const listAll = async <A>(items: AsyncIterable<A>) => {
  const collected: Array<A> = [];

  for await (const item of items) {
    collected.push(item);
  }

  return collected;
};

const bytes = (value: string) => new TextEncoder().encode(value);

const textOf = (stored: { readonly body: Uint8Array } | undefined) =>
  stored === undefined ? undefined : new TextDecoder().decode(stored.body);

const conflict = { _tag: "StateConflict", kind: "transient" };

const store = async (storage: Storage, key: string, value: string) => {
  const upload = await storage.upload(key);
  await upload.part(bytes(value));
  await upload.complete();
};

const listed = async (storage: Storage, prefix: string) =>
  (await listAll(storage.list(prefix)))
    .map(({ key, lastModified, size }) => ({ key, dated: Predicate.isDate(lastModified), size }))
    .toSorted((left, right) => left.key.localeCompare(right.key));

const rangeText = async (storage: Storage, key: string, start: number, end: number) =>
  new TextDecoder().decode(await storage.readRange(key, start, end));

export const describeStorage = (name: string, makeStorage: () => Promise<Storage>) => {
  describe(`${name} storage`, () => {
    it("reads nothing for a key that was never written", async () => {
      const storage = await makeStorage();

      expect(await storage.read("missing.json")).toBeUndefined();
    });

    it("creates an object only when none exists", async () => {
      const storage = await makeStorage();

      await storage.write("state.json", bytes("first"), { ifVersion: null });

      await expect(
        storage.write("state.json", bytes("second"), { ifVersion: null }),
      ).rejects.toMatchObject(conflict);
      expect(textOf(await storage.read("state.json"))).toBe("first");
    });

    it("replaces an object only at the version it read", async () => {
      const storage = await makeStorage();
      await storage.write("state.json", bytes("first"), { ifVersion: null });
      const first = await storage.read("state.json");
      await storage.write("state.json", bytes("second"), { ifVersion: first?.version ?? null });

      await expect(
        storage.write("state.json", bytes("third"), { ifVersion: first?.version ?? null }),
      ).rejects.toMatchObject(conflict);
      expect(textOf(await storage.read("state.json"))).toBe("second");
    });

    it("rejects a write at a version of an object that no longer exists", async () => {
      const storage = await makeStorage();
      await storage.write("state.json", bytes("first"), { ifVersion: null });
      const first = await storage.read("state.json");
      await storage.delete("state.json");

      await expect(
        storage.write("state.json", bytes("second"), { ifVersion: first?.version ?? null }),
      ).rejects.toMatchObject(conflict);
    });

    it("lets exactly one of many writers at the same version win", async () => {
      const storage = await makeStorage();
      await storage.write("state.json", bytes("base"), { ifVersion: null });
      const base = await storage.read("state.json");
      const writers = Array.from({ length: 8 }, (_, index) =>
        storage.write("state.json", bytes(`writer ${index}`), { ifVersion: base?.version ?? null }),
      );

      const outcomes = await Promise.allSettled(writers);
      const winners = outcomes.flatMap((outcome, index) =>
        outcome.status === "fulfilled" ? [index] : [],
      );

      expect({
        winners: winners.length,
        stored: textOf(await storage.read("state.json")),
      }).toStrictEqual({ winners: 1, stored: `writer ${winners[0]}` });
    });

    it("keeps an upload invisible until it completes", async () => {
      const storage = await makeStorage();
      const upload = await storage.upload("table/file.jsonl");
      await upload.part(bytes("a\n"));
      await upload.part(bytes("b\n"));

      expect(await storage.read("table/file.jsonl")).toBeUndefined();
      await upload.complete();
      expect(textOf(await storage.read("table/file.jsonl"))).toBe("a\nb\n");
    });

    it("leaves nothing behind when an upload is aborted", async () => {
      const storage = await makeStorage();
      const upload = await storage.upload("table/file.jsonl");
      await upload.part(bytes("a\n"));

      await upload.abort();

      expect(await storage.read("table/file.jsonl")).toBeUndefined();
    });

    it("joins uploads larger than one part in order", async () => {
      const storage = await makeStorage();
      const upload = await storage.upload("table/large.bin");
      const chunks = [PART_SIZE - 1, 2, PART_SIZE, 3].map((size, index) =>
        new Uint8Array(size).fill(index + 1),
      );

      for (const chunk of chunks) {
        await upload.part(chunk);
      }
      await upload.complete();

      const stored = await storage.read("table/large.bin");
      const expected = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.length, 0));
      chunks.reduce((offset, chunk) => {
        expected.set(chunk, offset);
        return offset + chunk.length;
      }, 0);
      expect(Buffer.compare(stored?.body ?? new Uint8Array(), expected)).toBe(0);
    });

    it("lists the objects whose keys start with a prefix, with their modification time", async () => {
      const storage = await makeStorage();
      await Promise.all(
        ["a/1.jsonl", "a/deep/2.jsonl", "ab/3.jsonl", "b/4.jsonl"].map((key) =>
          store(storage, key, key),
        ),
      );

      expect({
        folder: await listed(storage, "a/"),
        partial: await listed(storage, "a"),
        missing: await listed(storage, "c/"),
      }).toStrictEqual({
        folder: [
          { key: "a/1.jsonl", dated: true, size: 9 },
          { key: "a/deep/2.jsonl", dated: true, size: 14 },
        ],
        partial: [
          { key: "a/1.jsonl", dated: true, size: 9 },
          { key: "a/deep/2.jsonl", dated: true, size: 14 },
          { key: "ab/3.jsonl", dated: true, size: 10 },
        ],
        missing: [],
      });
    });

    it("reads a byte range of an object, cut at the end of the object", async () => {
      const storage = await makeStorage();
      await store(storage, "t/digits.txt", "0123456789");

      expect({
        middle: await rangeText(storage, "t/digits.txt", 2, 5),
        empty: await rangeText(storage, "t/digits.txt", 5, 5),
        tail: await rangeText(storage, "t/digits.txt", 8, 20),
      }).toStrictEqual({ middle: "234", empty: "", tail: "89" });
    });

    it("deletes an object, and deleting a missing key succeeds", async () => {
      const storage = await makeStorage();
      await storage.write("state.json", bytes("first"), { ifVersion: null });

      await storage.delete("state.json");
      await storage.delete("state.json");

      expect(await storage.read("state.json")).toBeUndefined();
    });
  });
};
