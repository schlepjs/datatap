import { Schema } from "effect";

import { FailureKind, isRetryableKind } from "./failure.ts";

export class DescribedError extends Schema.TaggedError<
  DescribedError,
  { readonly brand: unique symbol }
>()("DescribedError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export class ExtractError extends Schema.TaggedError<
  ExtractError,
  { readonly brand: unique symbol }
>()("ExtractError", {
  resource: Schema.String,
  message: Schema.String,
  kind: FailureKind,
  hint: Schema.optional(Schema.String),
  cause: Schema.Defect(),
}) {
  get retryable() {
    return isRetryableKind(this.kind);
  }
}

export class DataError extends Schema.TaggedError<DataError, { readonly brand: unique symbol }>()(
  "DataError",
  {
    resource: Schema.String,
    message: Schema.String,
    hint: Schema.optional(Schema.String),
  },
) {
  get kind(): FailureKind {
    return "data";
  }

  get retryable() {
    return isRetryableKind(this.kind);
  }
}

export class DestinationError extends Schema.TaggedError<
  DestinationError,
  { readonly brand: unique symbol }
>()("DestinationError", {
  destination: Schema.String,
  operation: Schema.String,
  message: Schema.String,
  kind: FailureKind,
  hint: Schema.optional(Schema.String),
  cause: Schema.Defect(),
}) {
  get retryable() {
    return isRetryableKind(this.kind);
  }
}

export class StateError extends Schema.TaggedError<StateError, { readonly brand: unique symbol }>()(
  "StateError",
  {
    table: Schema.String,
    message: Schema.String,
    hint: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {
  get kind(): FailureKind {
    return "data";
  }

  get retryable() {
    return isRetryableKind(this.kind);
  }
}

export class TableTakenOver extends Schema.TaggedError<
  TableTakenOver,
  { readonly brand: unique symbol }
>()("TableTakenOver", {
  table: Schema.String,
}) {}
