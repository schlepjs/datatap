import type { Destination, Row } from "@datatap/core";
import { Effect } from "effect";

import type { RowIdentity } from "./differential.ts";

export interface TimestampColumnReading {
  readonly isTimestamp: boolean;
  readonly values: ReadonlyArray<string | null>;
  readonly orderedValues?: ReadonlyArray<string | null>;
}

export interface DestinationHarness {
  readonly destination: Destination;
  readonly readRows: (table: string) => Promise<ReadonlyArray<Row>>;
  readonly readStateTables?: () => Promise<ReadonlyArray<string>>;
  readonly readTimestampColumn?: (table: string, column: string) => Promise<TimestampColumnReading>;
  readonly dropTable?: (table: string) => Promise<void>;
  readonly dropState?: (table: string) => Promise<void>;
  readonly createTable?: (
    table: string,
    columns: ReadonlyArray<string>,
    primaryKey: ReadonlyArray<string>,
  ) => Promise<void>;
  readonly dropColumn?: (table: string, column: string) => Promise<void>;
  readonly close?: () => Promise<void>;
}

export interface ContractRuns {
  readonly differential?: number;
  readonly text?: number;
  readonly int64?: number;
  readonly timestamp?: number;
  readonly drift?: number;
}

export interface DestinationContract {
  readonly name: string;
  readonly supportsMerge: boolean;
  readonly supportsDelete?: boolean;
  readonly supportsDrift?: boolean;
  readonly supportsHandEdits?: boolean;
  readonly rowIdentity?: RowIdentity;
  readonly runs?: ContractRuns;
  readonly create: () => Promise<DestinationHarness>;
}

export const withHarness = Effect.fnUntraced(function* <
  H extends { readonly close?: () => Promise<void> },
  A,
>(create: () => Promise<H>, work: (harness: H) => Promise<A>) {
  const harness = yield* Effect.acquireRelease(Effect.promise(create), (opened) =>
    Effect.promise(async () => {
      await opened.close?.();
    }),
  );

  return yield* Effect.promise(() => work(harness));
}, Effect.scoped);
