import { Context, Effect, Layer } from "effect";

import { describeCause } from "../failure.ts";
import type { ResourceError } from "../run-error.ts";

export type ProgressEvent =
  | { readonly kind: "resource-started"; readonly resource: string }
  | {
      readonly kind: "batch-loaded";
      readonly resource: string;
      readonly rows: number;
      readonly totalRows: number;
      readonly estimatedTotal: number | undefined;
    }
  | {
      readonly kind: "resource-checkpointed";
      readonly resource: string;
      readonly totalRows: number;
    }
  | { readonly kind: "resource-finished"; readonly resource: string; readonly totalRows: number }
  | { readonly kind: "resource-partial"; readonly resource: string; readonly totalRows: number }
  | { readonly kind: "resource-failed"; readonly resource: string; readonly error: ResourceError };

export class Progress extends Context.Service<
  Progress,
  { readonly report: (event: ProgressEvent) => Effect.Effect<void> }
>()("@datatap/core/engine/progress") {
  static readonly layer = (onProgress: ((event: ProgressEvent) => void) | undefined) =>
    Layer.succeed(Progress)(
      Progress.of({
        report: (event) =>
          onProgress === undefined
            ? Effect.void
            : Effect.try({ try: () => onProgress(event), catch: describeCause }).pipe(
                Effect.ignore({ log: "Warn", message: "onProgress threw; the run continues" }),
              ),
      }),
    );
}
