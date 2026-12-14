import { datatap, memory } from "@datatap/core";
import type { MemoryDestination, Resource } from "@datatap/core";
import { Predicate, Schema } from "effect";

import { readDecodedState } from "../state.ts";
import type { SourceHarness } from "./harness.ts";
import type { ResumeScenario } from "./scenarios.ts";
import { byId, labelOf, storedRows } from "./support.ts";

const PositionKey = Schema.fromJsonString(
  Schema.Struct({ version: Schema.Literal(1), after: Schema.Tuple([Schema.Finite]) }),
);

const storedPosition = async (destination: MemoryDestination, table: string) =>
  (await readDecodedState(destination, table))?.progress?.position;

const idsFrom = async (resource: Resource, resumeFrom: string | undefined) => {
  const ids: Array<number> = [];

  for await (const page of resource.load({
    lastValue: undefined,
    resumeFrom,
    signal: new AbortController().signal,
    setEstimatedTotal: () => {},
  })) {
    if (Array.isArray(page)) {
      for (const row of page) {
        if (Predicate.hasProperty(row, "id")) {
          ids.push(Number(row.id));
        }
      }
    }
  }

  return ids;
};

async function* crashingAfter(items: AsyncIterable<object> | Iterable<object>, crashAt: number) {
  let yielded = 0;

  for await (const page of items) {
    for (const item of Array.isArray(page) ? page : [page]) {
      if (yielded === crashAt) {
        throw new Error("The source crashed.");
      }

      yielded += 1;

      yield item;
    }
  }
}

export const checkResume = async (harness: SourceHarness, scenario: typeof ResumeScenario.Type) => {
  const ids = [...new Set(scenario.ids)].toSorted((left, right) => left - right);
  const items = ids.length + Math.floor(ids.length / scenario.pageSize);
  const resource = harness.source.table("items", {
    primaryKey: ["id"],
    pageSize: scenario.pageSize,
  });
  const crashing: Resource = {
    ...resource,
    load: (context) => crashingAfter(resource.load(context), scenario.crashAt % items),
  };
  const destination = memory();
  const reference = memory();

  await harness.createTable(
    "items",
    [
      { name: "id", type: "int64" },
      { name: "label", type: "text" },
    ],
    ["id"],
  );
  await harness.insertRows(
    "items",
    ids.map((id) => ({ id: BigInt(id), label: labelOf(id) })),
  );
  await datatap({ destination: reference, batchSize: 1 }).run(resource);
  await datatap({ destination, batchSize: 1 })
    .run(crashing)
    .then(
      () => "completed",
      () => "crashed",
    );

  const position = await storedPosition(destination, "items");
  const resumedFrom =
    position === undefined ? undefined : Schema.decodeSync(PositionKey)(position).after[0];
  const resumedIds = await idsFrom(resource, position);

  await datatap({ destination, batchSize: 1 }).run(resource);

  return {
    actual: { rows: byId(storedRows(destination, "items")), resumedIds },
    expected: {
      rows: byId(storedRows(reference, "items")),
      resumedIds: ids.filter((id) => resumedFrom === undefined || id > resumedFrom),
    },
  };
};
