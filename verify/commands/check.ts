import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { options } from "../options.ts";
import { isNumber, isString, read } from "../read.ts";
import { sourceRowCounts, sourceTarget } from "../sql-source/database.ts";

export const check = async (step: string | undefined) => {
  const evidence = options.evidence;

  if (step === undefined || evidence === undefined) {
    console.error(
      "Usage: check <journey>/<step> --evidence DIR (--sqlite FILE | --postgres URL | --mysql URL [--database NAME] | --duckdb FILE | --clickhouse URL [--database NAME] | --redis URL [--key-prefix NAME] | --filesystem DIR | --s3 URL --bucket NAME)",
    );
    process.exit(2);
  }

  const [{ snapshotOf }, { checkStep }] = await Promise.all([
    import("../snapshot.ts"),
    import("../checks.ts"),
  ]);
  const taken = await snapshotOf();
  const source = sourceTarget();
  const sourceTables = source === undefined ? undefined : await sourceRowCounts(source);
  const prefix = step.replace("/", "-");
  const { ordersEvidence } = await import("../rows/orders.ts");
  const orders = await ordersEvidence(step, evidence, source);

  writeFileSync(
    join(evidence, `${prefix}.dump.json`),
    `${JSON.stringify(taken.snapshot, null, 2)}\n`,
  );

  const { results, notes } = checkStep(step, {
    ...taken,
    sourceTables,
    ...orders,
    previousLoadIds: (previous, table) => {
      const path = join(evidence, `${previous.replace("/", "-")}.dump.json`);
      const stored: unknown = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;

      return (read(Array.isArray, stored, "tables", table, "loadIds") ?? []).filter(isString);
    },
    previousRows: (previous, table) => {
      const path = join(evidence, `${previous.replace("/", "-")}.dump.json`);
      const stored: unknown = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
      const rows = read(isNumber, stored, "tables", table, "rows");

      return rows === undefined
        ? undefined
        : rows + (read(isNumber, stored, "tables", table, "pendingRows") ?? 0);
    },
    previousProgressLoadId: (previous, table) => {
      const path = join(evidence, `${previous.replace("/", "-")}.dump.json`);
      const stored: unknown = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;

      return read(isString, stored, "state", table, "progress", "loadId");
    },
    log: (name) => {
      const path = join(evidence, `${name}.log`);

      return existsSync(path) ? readFileSync(path, "utf8").split("\n") : [];
    },
  });

  for (const result of results) {
    console.log(
      result.pass
        ? `PASS ${result.name}`
        : `FAIL ${result.name}: expected ${result.expected}, got ${result.actual}`,
    );
  }

  for (const note of notes) {
    console.log(note);
  }

  process.exitCode = results.every((result) => result.pass) ? 0 : 1;
};
