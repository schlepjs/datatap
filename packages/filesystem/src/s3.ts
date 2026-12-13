import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import type { CompletedPart } from "@aws-sdk/client-s3";
import { DescribedError } from "@datatap/core";
import type { FailureClassification } from "@datatap/core";
import { Predicate } from "effect";

import { StateConflict } from "./errors.ts";
import type { ListedObject, Storage, Upload, WriteCondition } from "./storage.ts";

export interface S3Options {
  readonly bucket: string;
  readonly prefix?: string | undefined;
  readonly client?: S3Client | undefined;
}

export const PART_SIZE = 8 * 1024 * 1024;

const nameOf = (error: unknown) =>
  Predicate.hasProperty(error, "name") && Predicate.isString(error.name) ? error.name : undefined;

const statusOf = (error: unknown) =>
  Predicate.hasProperty(error, "$metadata") &&
  Predicate.hasProperty(error.$metadata, "httpStatusCode") &&
  Predicate.isNumber(error.$metadata.httpStatusCode)
    ? error.$metadata.httpStatusCode
    : undefined;

const REJECTED_CREDENTIALS: FailureClassification = {
  kind: "auth",
  hint: "S3 rejected the credentials or their permissions. Check the credentials the S3 client resolves, and that they allow s3:GetObject, s3:PutObject, s3:DeleteObject and s3:AbortMultipartUpload on the bucket and prefix.",
};

const THROTTLED: FailureClassification = {
  kind: "rate-limit",
  hint: "S3 is throttling requests to this prefix. Run again later, or spread loads across prefixes.",
};

const UNAVAILABLE: FailureClassification = {
  kind: "transient",
  hint: "S3 failed or timed out. Run again.",
};

const NO_BUCKET: FailureClassification = {
  kind: "data",
  hint: "The bucket does not exist in the account and region the S3 client uses. Check bucket, region and endpoint.",
};

const BY_NAME: ReadonlyMap<string, FailureClassification> = new Map([
  ["AccessDenied", REJECTED_CREDENTIALS],
  ["InvalidAccessKeyId", REJECTED_CREDENTIALS],
  ["SignatureDoesNotMatch", REJECTED_CREDENTIALS],
  ["ExpiredToken", REJECTED_CREDENTIALS],
  ["CredentialsProviderError", REJECTED_CREDENTIALS],
  ["SlowDown", THROTTLED],
  ["ThrottlingException", THROTTLED],
  ["TimeoutError", UNAVAILABLE],
  ["RequestTimeout", UNAVAILABLE],
  ["InternalError", UNAVAILABLE],
  ["NoSuchBucket", NO_BUCKET],
]);

const UNREACHABLE: FailureClassification = {
  kind: "transient",
  hint: "S3 could not be reached. Check the network and the endpoint the S3 client uses, then run again.",
};

const NETWORK_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE", "EAI_AGAIN"]);

const codeOf = (error: unknown) =>
  Predicate.hasProperty(error, "code") && Predicate.isString(error.code) ? error.code : undefined;

const SERVER_ERROR = 500;

export const classifyS3Error = (error: unknown): FailureClassification | undefined => {
  const name = nameOf(error);
  const byName = name === undefined ? undefined : BY_NAME.get(name);

  if (byName !== undefined) {
    return byName;
  }

  const code = codeOf(error);

  if (code !== undefined && NETWORK_CODES.has(code)) {
    return UNREACHABLE;
  }

  const status = statusOf(error);

  return status !== undefined && status >= SERVER_ERROR ? UNAVAILABLE : undefined;
};

const CONFLICTS = new Set(["PreconditionFailed", "ConditionalRequestConflict", "NoSuchKey"]);

const isConflict = (error: unknown) => {
  const name = nameOf(error);

  return name !== undefined && CONFLICTS.has(name);
};

export const s3 = (options: S3Options): Storage => {
  const { bucket } = options;
  const client = options.client ?? new S3Client({});
  const prefix = options.prefix?.replaceAll(/^\/+|\/+$/g, "") ?? "";
  const objectKey = (key: string) => (prefix === "" ? key : `${prefix}/${key}`);

  const read = async (key: string) => {
    try {
      const response = await client.send(
        new GetObjectCommand({ Bucket: bucket, Key: objectKey(key) }),
      );
      const body = await response.Body?.transformToByteArray();

      return body === undefined || response.ETag === undefined
        ? undefined
        : { body, version: response.ETag };
    } catch (error) {
      if (nameOf(error) === "NoSuchKey") {
        return undefined;
      }

      throw error;
    }
  };

  const write = async (key: string, body: Uint8Array, condition: WriteCondition) => {
    try {
      await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: objectKey(key),
          Body: body,
          ContentType: "application/json",
          ...(condition.ifVersion === null
            ? { IfNoneMatch: "*" }
            : { IfMatch: condition.ifVersion }),
        }),
      );
    } catch (error) {
      if (isConflict(error)) {
        throw new StateConflict({
          key,
          message: `The state object ${objectKey(key)} changed since this run read it.`,
        });
      }

      throw error;
    }
  };

  const upload = async (key: string): Promise<Upload> => {
    const Key = objectKey(key);
    const buffered: Array<Uint8Array> = [];
    const parts: Array<CompletedPart> = [];
    let bufferedSize = 0;
    let uploadId: string | undefined;

    const startedUpload = async () => {
      if (uploadId !== undefined) {
        return uploadId;
      }

      const created = await client.send(new CreateMultipartUploadCommand({ Bucket: bucket, Key }));

      if (created.UploadId === undefined) {
        throw new DescribedError({ message: `S3 returned no upload id for ${Key}.` });
      }

      uploadId = created.UploadId;

      return uploadId;
    };

    const sendPart = async () => {
      const UploadId = await startedUpload();
      const PartNumber = parts.length + 1;
      const Body = Buffer.concat(buffered);
      buffered.length = 0;
      bufferedSize = 0;
      const sent = await client.send(
        new UploadPartCommand({ Bucket: bucket, Key, UploadId, PartNumber, Body }),
      );
      parts.push({ PartNumber, ETag: sent.ETag });
    };

    return {
      part: async (bytes) => {
        buffered.push(bytes);
        bufferedSize += bytes.length;

        if (bufferedSize >= PART_SIZE) {
          await sendPart();
        }
      },
      complete: async () => {
        if (uploadId === undefined) {
          await client.send(
            new PutObjectCommand({ Bucket: bucket, Key, Body: Buffer.concat(buffered) }),
          );

          return;
        }

        if (bufferedSize > 0) {
          await sendPart();
        }

        await client.send(
          new CompleteMultipartUploadCommand({
            Bucket: bucket,
            Key,
            UploadId: uploadId,
            MultipartUpload: { Parts: parts },
          }),
        );
      },
      abort: async () => {
        if (uploadId !== undefined) {
          await client.send(
            new AbortMultipartUploadCommand({ Bucket: bucket, Key, UploadId: uploadId }),
          );
        }
      },
    };
  };

  async function* list(listPrefix: string): AsyncIterable<ListedObject> {
    const stripped = prefix === "" ? 0 : prefix.length + 1;
    let ContinuationToken: string | undefined;

    do {
      const page = await client.send(
        new ListObjectsV2Command({
          Bucket: bucket,
          Prefix: objectKey(listPrefix),
          ContinuationToken,
        }),
      );

      for (const object of page.Contents ?? []) {
        if (
          object.Key !== undefined &&
          object.LastModified !== undefined &&
          object.Size !== undefined
        ) {
          yield {
            key: object.Key.slice(stripped),
            lastModified: object.LastModified,
            size: object.Size,
          };
        }
      }

      ContinuationToken = page.NextContinuationToken;
    } while (ContinuationToken !== undefined);
  }

  const readRange = async (key: string, start: number, end: number) => {
    if (end <= start) {
      return new Uint8Array();
    }

    const response = await client.send(
      new GetObjectCommand({
        Bucket: bucket,
        Key: objectKey(key),
        Range: `bytes=${start}-${end - 1}`,
      }),
    );

    return (await response.Body?.transformToByteArray()) ?? new Uint8Array();
  };

  return {
    read,
    write,
    upload,
    list,
    readRange,
    locate: (key) => `s3://${bucket}/${objectKey(key)}`,
    delete: async (key) => {
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: objectKey(key) }));
    },
    classify: classifyS3Error,
  };
};
