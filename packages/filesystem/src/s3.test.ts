import {
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import { datatap, resource } from "@datatap/core";
import { describe, expect, inject, it } from "vite-plus/test";

import { filesystem } from "./filesystem.ts";
import { manifestOf, readTable } from "./filesystem.test-utils.ts";
import { PART_SIZE, s3 } from "./s3.ts";
import { freshBucket, testClient } from "./s3.test-utils.ts";
import { listAll, describeStorage } from "./storage.test-utils.ts";

const client = testClient(inject("s3Endpoint"));

describeStorage("s3", async () =>
  s3({ bucket: await freshBucket(client), prefix: "lake/raw", client }),
);

describe("filesystem destination on s3", () => {
  it("loads resources into Parquet files under the prefix", async () => {
    const storage = s3({ bucket: await freshBucket(client), prefix: "/lake/", client });
    const issues = resource("issues", { load: () => [{ id: 1, title: "Crash" }] });

    await datatap({
      destination: filesystem({ storage, format: "parquet" }),
    }).run(issues);

    expect(await readTable(storage, "issues", "parquet")).toStrictEqual([
      { id: 1, title: "Crash" },
    ]);
  });

  it("removes orphaned data files under the prefix and keeps every other object", async () => {
    const bucket = await freshBucket(client);
    const put = (key: string) =>
      client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: "{}\n" }));
    await Promise.all(
      [
        "lake/raw/notes/old-aaaaaa.jsonl",
        "lake/raw/notes/readme.txt",
        "lake/notes/old-bbbbbb.jsonl",
      ].map(put),
    );
    const storage = s3({ bucket, prefix: "lake/raw", client });

    await datatap({
      destination: filesystem({ storage, format: "jsonl", orphanCleanup: { minAgeMs: 0 } }),
    }).run(resource("notes", { load: () => [{ id: 1 }] }));

    expect((await keysIn(bucket))?.toSorted()).toStrictEqual(
      [
        ...((await manifestOf(storage, "notes"))?.files ?? []).map((key) => `lake/raw/${key}`),
        "lake/notes/old-bbbbbb.jsonl",
        "lake/raw/_datatap/notes.json",
        "lake/raw/notes/readme.txt",
      ].toSorted(),
    );
  });

  it("fails with a data error when the bucket does not exist", async () => {
    const storage = s3({ bucket: `missing-${crypto.randomUUID()}`, client });
    const rows = resource("rows", { load: () => [{ id: 1 }] });

    await expect(
      datatap({
        destination: filesystem({ storage, format: "jsonl" }),
      }).run(rows),
    ).rejects.toMatchObject({ cause: { _tag: "DestinationError", kind: "data" } });
  });
});

const keysIn = async (bucket: string) =>
  (await client.send(new ListObjectsV2Command({ Bucket: bucket }))).Contents?.map(
    (object) => object.Key,
  );

const uploadsIn = async (bucket: string) =>
  (await client.send(new ListMultipartUploadsCommand({ Bucket: bucket }))).Uploads?.length ?? 0;

describe("s3 storage", () => {
  it.each([
    ["//lake/raw//", ["lake/raw/t/a.jsonl"]],
    [undefined, ["t/a.jsonl"]],
  ])("stores keys under the prefix %s", async (prefix, keys) => {
    const bucket = await freshBucket(client);
    const upload = await s3({ bucket, prefix, client }).upload("t/a.jsonl");
    await upload.part(new Uint8Array([1]));

    await upload.complete();

    expect(await keysIn(bucket)).toStrictEqual(keys);
  });

  it.each([
    ["lake/raw", "s3://b/lake/raw/orders/a.parquet"],
    [undefined, "s3://b/orders/a.parquet"],
  ])("locates a key under the prefix %s", (prefix, location) => {
    expect(s3({ bucket: "b", prefix, client }).locate("orders/a.parquet")).toBe(location);
  });

  it("lists every page of a prefix with more objects than one page holds", async () => {
    const bucket = await freshBucket(client);
    const keys = Array.from({ length: 1001 }, (_, index) => `t/${String(index).padStart(4, "0")}`);
    await Promise.all(
      keys.map((key) =>
        client.send(new PutObjectCommand({ Bucket: bucket, Key: `lake/${key}`, Body: "x" })),
      ),
    );

    const listed = await listAll(s3({ bucket, prefix: "lake", client }).list("t/"));

    expect(listed.map((object) => object.key).toSorted()).toStrictEqual(keys);
  });

  it("starts a multipart upload once a part is full and aborts it", async () => {
    const bucket = await freshBucket(client);
    const upload = await s3({ bucket, client }).upload("t/big.parquet");
    await upload.part(new Uint8Array(PART_SIZE));
    const started = await uploadsIn(bucket);

    await upload.abort();

    expect([started, await uploadsIn(bucket), await keysIn(bucket)]).toStrictEqual([
      1,
      0,
      undefined,
    ]);
  });

  it("reports a missing bucket on read and write instead of a missing object", async () => {
    const storage = s3({ bucket: `missing-${crypto.randomUUID()}`, client });

    await expect(storage.read("state.json")).rejects.toMatchObject({ name: "NoSuchBucket" });
    await expect(
      storage.write("state.json", new Uint8Array([1]), { ifVersion: null }),
    ).rejects.toMatchObject({ name: "NoSuchBucket" });
  });
});
