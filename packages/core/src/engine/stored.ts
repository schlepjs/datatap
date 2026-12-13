import { Effect, Schema } from "effect";

import { StateError } from "../errors.ts";
import type { StoredState } from "../schema/types.ts";
import { StateJson } from "../state.ts";

export type StoredProgress = NonNullable<StoredState["progress"]>;

export const sameProgress = (left: StoredProgress | undefined, right: StoredProgress | undefined) =>
  left?.loadId === right?.loadId && left?.position === right?.position;

export const EMPTY_STATE: StoredState = { version: 2 };

export const decodeState = (table: string, stored: string | undefined) =>
  stored === undefined
    ? Effect.succeed(EMPTY_STATE)
    : Schema.decodeEffect(StateJson)(stored).pipe(
        Effect.mapError(
          (cause) =>
            new StateError({
              table,
              message: `The stored state of table "${table}" is not valid datatap state.`,
              cause,
            }),
        ),
      );

export const serializeState = (table: string, state: StoredState) =>
  Schema.encodeEffect(StateJson)(state).pipe(
    Effect.mapError(
      (cause) =>
        new StateError({
          table,
          message: `The state of table "${table}" could not be serialized.`,
          cause,
        }),
    ),
  );
