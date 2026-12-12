import { Effect, Pull } from "effect";
import type { NonEmptyReadonlyArray } from "effect/Array";

export interface ItemReader<E> {
  readonly next: Effect.Effect<ReadonlyArray<unknown> | undefined, E>;
  readonly unread: (items: ReadonlyArray<unknown>) => void;
}

export const itemReader = <E>(
  pull: Pull.Pull<NonEmptyReadonlyArray<unknown>, E>,
): ItemReader<E> => {
  let leftover: ReadonlyArray<unknown> = [];

  return {
    next: Effect.suspend(() => {
      const unread = leftover;

      leftover = [];

      return unread.length > 0
        ? Effect.succeed(unread)
        : pull.pipe(Pull.catchDone(() => Effect.undefined));
    }),
    unread: (items: ReadonlyArray<unknown>) => {
      leftover = items;
    },
  };
};
