import type { Resource } from "@datatap/core";
import type { JsonObject, JsonValue } from "@datatap/rest";
import { describeValue, planOf, readField } from "@datatap/rest/internal";
import type { InvalidEndpoint, ParentLink, RestRecord } from "@datatap/rest/internal";

export interface ParentOptions {
  readonly parent?: Resource | undefined;
  readonly parentVariables?: Readonly<Record<string, string>> | undefined;
  readonly include?: ReadonlyArray<string> | undefined;
}

export interface ParentUse {
  readonly link: ParentLink | undefined;
  readonly mapping: ReadonlyArray<readonly [string, string]>;
}

export const parentOf = (
  name: string,
  { parent, parentVariables, include = [] }: ParentOptions,
  reserved: ReadonlyMap<string, string>,
): ParentUse => {
  const mapping = Object.entries(parentVariables ?? {});

  if (parent === undefined) {
    if (parentVariables !== undefined) {
      throw new TypeError(
        `Resource "${name}" has parentVariables but no parent. Add a parent resource or remove parentVariables.`,
      );
    }

    if (include.length > 0) {
      throw new TypeError(`Resource "${name}" includes parent fields but has no parent.`);
    }

    return { link: undefined, mapping };
  }

  const plan = planOf(parent, "graphql");

  if (plan === undefined) {
    throw new TypeError(
      `Resource "${name}" has a parent that graphql().resource() did not create. Pass a resource from graphql().resource() as the parent.`,
    );
  }

  if (mapping.length === 0) {
    throw new TypeError(
      `Resource "${name}" has the parent "${plan.name}" but no parentVariables, so every parent record would send the same request.`,
    );
  }

  for (const [variable] of mapping) {
    const reason = reserved.get(variable);

    if (reason !== undefined) {
      throw new TypeError(
        `Resource "${name}" parentVariables must not name "${variable}", ${reason}.`,
      );
    }
  }

  return { link: { plan, include }, mapping };
};

type ParentVariablesRead =
  | { readonly kind: "variables"; readonly variables: JsonObject }
  | InvalidEndpoint;

const scalarOf = (value: unknown) => {
  if (typeof value === "string" || typeof value === "boolean") {
    return { kind: "scalar", value } as const;
  }

  if (typeof value !== "number") {
    return {
      kind: "problem",
      text: `is ${describeValue(value)} in the parent record, not a string, number or boolean`,
    } as const;
  }

  return Number.isInteger(value) && !Number.isSafeInteger(value)
    ? ({
        kind: "problem",
        text: `is ${String(value)}, an integer beyond the range a JavaScript number holds exactly, so it lost precision when the response was parsed`,
      } as const)
    : ({ kind: "scalar", value } as const);
};

export const parentVariablesOf = (
  mapping: ReadonlyArray<readonly [string, string]>,
  record: RestRecord | undefined,
): ParentVariablesRead => {
  const variables: Record<string, JsonValue> = {};

  for (const [variable, field] of mapping) {
    const read = scalarOf(readField(record, field));

    if (read.kind === "problem") {
      return {
        kind: "invalid",
        what: "its variables",
        message: `$${variable} reads the parent field "${field}", which ${read.text}`,
      };
    }

    variables[variable] = read.value;
  }

  return { kind: "variables", variables };
};
