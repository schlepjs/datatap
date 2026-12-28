import type { CreateBucketCommandInput } from "@aws-sdk/client-s3";
import { committedFiles, filesystem, localDirectory } from "datatap/filesystem";
import type { FileFormat, Storage } from "datatap/filesystem";
import { existsSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";

import { isObject, isString, read } from "./read.ts";
import { parseState } from "./report.ts";
import { SNAPSHOT_TABLES } from "./rows/tables.ts";
import type { Snapshot, StoredState } from "./report.ts";
import { idsOf, statsOf, toStoredRow } from "./rows/stored.ts";
import type { StoredRow } from "./rows/stored.ts";

export type FilesystemTarget =
  | { readonly kind: "local"; readonly directory: string }
  | { readonly kind: "s3"; readonly endpoint: string; readonly bucket: string };

interface TargetOptions {
  readonly filesystem?: string | undefined;
  readonly s3?: string | undefined;
  readonly bucket?: string | undefined;
}

const stateKey = (table: string) => `_datatap/${table}.json`;

export const filesystemTarget = (options: TargetOptions): FilesystemTarget | undefined => {
  if (options.filesystem !== undefined) {
    return { kind: "local", directory: options.filesystem };
  }

  if (options.s3 === undefined) {
    return undefined;
  }

  if (options.bucket === undefined) {
    console.error("Pass --bucket <name> with --s3 <endpoint>");
    return process.exit(2);
  }

  return { kind: "s3", endpoint: options.s3, bucket: options.bucket };
};

const REAL_AWS = "aws";

const s3Client = async (endpoint: string) => {
  const { S3Client } = await import("@aws-sdk/client-s3");

  return endpoint === REAL_AWS
    ? new S3Client({ maxAttempts: 1 })
    : new S3Client({
        endpoint,
        region: "us-east-1",
        forcePathStyle: true,
        credentials: { accessKeyId: "verify", secretAccessKey: "verify" },
        maxAttempts: 1,
      });
};

const storageOf = async (target: FilesystemTarget): Promise<Storage> => {
  if (target.kind === "local") {
    return localDirectory(target.directory);
  }

  const [{ s3 }, client] = await Promise.all([
    import("datatap/filesystem/s3"),
    s3Client(target.endpoint),
  ]);

  return s3({ bucket: target.bucket, client });
};

export const filesystemDestination = async (target: FilesystemTarget, format: FileFormat) =>
  filesystem({ storage: await storageOf(target), format });

export const createBucket = async (options: TargetOptions) => {
  const target = filesystemTarget(options);

  if (target?.kind !== "s3") {
    console.error("Usage: create-bucket --s3 <endpoint> --bucket <name>");
    process.exitCode = 2;
    return;
  }

  const [{ BucketLocationConstraint, CreateBucketCommand }, client] = await Promise.all([
    import("@aws-sdk/client-s3"),
    s3Client(target.endpoint),
  ]);
  const region = await client.config.region();
  const input: CreateBucketCommandInput = { Bucket: target.bucket };
  const constraint = Object.values(BucketLocationConstraint).find((known) => known === region);

  if (constraint !== undefined) {
    input.CreateBucketConfiguration = { LocationConstraint: constraint };
  }

  await client.send(new CreateBucketCommand(input));
  console.log(`created bucket ${target.bucket}`);
};

const dataKeys = async (target: FilesystemTarget) => {
  if (target.kind === "local") {
    return existsSync(target.directory)
      ? readdirSync(target.directory, { recursive: true, withFileTypes: true })
          .filter((entry) => entry.isFile())
          .map((entry) => relative(target.directory, join(entry.parentPath, entry.name)))
      : [];
  }

  const [{ ListObjectsV2Command }, client] = await Promise.all([
    import("@aws-sdk/client-s3"),
    s3Client(target.endpoint),
  ]);
  const listed = await client.send(new ListObjectsV2Command({ Bucket: target.bucket }));

  return (listed.Contents ?? []).flatMap((object) =>
    object.Key === undefined ? [] : [object.Key],
  );
};

interface Manifest {
  readonly state: string | undefined;
  readonly files: ReadonlyArray<string>;
}

const manifestOf = async (storage: Storage, table: string, json: string): Promise<Manifest> => ({
  state: read(isString, JSON.parse(json), "state"),
  files: ((await committedFiles(storage, table)) ?? []).map((file) => file.key),
});

const rowReader =
  (storage: Storage) =>
  async (key: string): Promise<ReadonlyArray<object>> => {
    const object = await storage.read(key);

    if (object === undefined) {
      throw new Error(`${key} is listed in a state object but does not exist`);
    }

    if (key.endsWith(".parquet")) {
      const { parquetReadObjects } = await import("hyparquet");
      const buffer = new ArrayBuffer(object.body.length);
      new Uint8Array(buffer).set(object.body);
      const rows = await parquetReadObjects({ file: buffer, utf8: true });

      return rows;
    }

    if (key.endsWith(".jsonl")) {
      return new TextDecoder()
        .decode(object.body)
        .split("\n")
        .filter((line) => line !== "")
        .flatMap((line) => {
          const row = read(isObject, JSON.parse(line));

          return row === undefined ? [] : [row];
        });
    }

    throw new Error(`Unsupported file format for ${key}`);
  };

export const committedRows = async (target: FilesystemTarget, table: string) => {
  const storage = await storageOf(target);
  const files = (await committedFiles(storage, table)) ?? [];

  return (await Promise.all(files.map((file) => rowReader(storage)(file.key)))).flat();
};

export const snapshotFilesystem = async (target: FilesystemTarget): Promise<Snapshot> => {
  const storage = await storageOf(target);
  const readRows = rowReader(storage);
  const manifests = new Map(
    (
      await Promise.all(
        SNAPSHOT_TABLES.map(async (table) => {
          const stored = await storage.read(stateKey(table));

          return stored === undefined
            ? []
            : [
                [
                  table,
                  await manifestOf(storage, table, new TextDecoder().decode(stored.body)),
                ] as const,
              ];
        }),
      )
    ).flat(),
  );
  const rows = new Map(
    await Promise.all(
      [...manifests].map(async ([table, manifest]): Promise<[string, ReadonlyArray<StoredRow>]> => [
        table,
        (await Promise.all(manifest.files.map(readRows))).flat().map(toStoredRow),
      ]),
    ),
  );
  const orders = rows.get("orders") ?? [];
  const listed = new Set([...manifests.values()].flatMap((manifest) => manifest.files));
  const states: StoredState = Object.fromEntries(
    [...manifests].flatMap(([table, manifest]) =>
      manifest.state === undefined ? [] : [[table, parseState(manifest.state)]],
    ),
  );

  return {
    tables: Object.fromEntries(
      SNAPSHOT_TABLES.map((table) => {
        const tableRows = rows.get(table);

        return [table, tableRows === undefined ? "missing" : statsOf(table, tableRows)];
      }),
    ),
    refunded: idsOf(orders.filter((row) => row.status === "refunded")),
    orderIds: idsOf(orders),
    sample: idsOf(orders)
      .slice(0, 3)
      .map((id) => {
        const row = orders.findLast((candidate) => candidate.id === id);

        return `${id} ${String(row?.status)} ${String(row?.updatedAt)}`;
      }),
    misparented: (rows.get("notes") ?? []).filter(
      (row) => row.id === undefined || row.customersId !== Math.trunc(row.id / 100),
    ).length,
    state: manifests.size === 0 ? "missing" : states,
    strays: (await dataKeys(target))
      .filter((key) => !key.startsWith("_datatap/") && !listed.has(key))
      .toSorted(),
  };
};
