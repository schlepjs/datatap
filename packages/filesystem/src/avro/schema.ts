import { formatUtcTimestampMicros } from "@datatap/core/internal";
import { Predicate } from "effect";

import { AvroError, fail, SHORT, Tap } from "./tap.ts";

type Long = number | bigint;

type Reader<A = unknown> = (tap: Tap) => A;

interface Node {
  readonly type?: unknown;
  readonly name?: unknown;
  readonly namespace?: unknown;
  readonly fields?: unknown;
  readonly symbols?: unknown;
  readonly size?: unknown;
  readonly items?: unknown;
  readonly values?: unknown;
  readonly logicalType?: unknown;
  readonly scale?: unknown;
}

type Make<A> = (read: Reader<A>, node: Node) => Reader | undefined;

interface Slot {
  read: Reader;
}

type Names = Map<string, Slot>;

const UNRESOLVED: Reader = () => null;

const MILLIS_PER_DAY = 86_400_000;

const base64 = (bytes: Uint8Array) => {
  let binary = "";

  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary);
};

const decimalText = (bytes: Uint8Array, scale: number) => {
  let unscaled = 0n;

  for (const byte of bytes) {
    unscaled = (unscaled << 8n) | BigInt(byte);
  }

  if (((bytes[0] ?? 0) & 0x80) !== 0) {
    unscaled -= 1n << BigInt(bytes.length * 8);
  }

  const digits = (unscaled < 0n ? -unscaled : unscaled).toString().padStart(scale + 1, "0");
  const sign = unscaled < 0n ? "-" : "";

  return scale === 0
    ? `${sign}${digits}`
    : `${sign}${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
};

const floorDivide = (value: bigint, divisor: bigint) =>
  (value - (((value % divisor) + divisor) % divisor)) / divisor;

const instant =
  (toMicros: (value: bigint) => bigint): Make<Long> =>
  (read) =>
  (tap) =>
    formatUtcTimestampMicros(toMicros(BigInt(read(tap))));

const INSTANTS: ReadonlyMap<string, Make<Long>> = new Map([
  ["timestamp-millis", instant((value) => value * 1000n)],
  ["timestamp-micros", instant((value) => value)],
  ["timestamp-nanos", instant((value) => floorDivide(value, 1000n))],
]);

const DATES: ReadonlyMap<string, Make<Long>> = new Map([
  [
    "date",
    (read) => (tap) =>
      new Date(Number(read(tap)) * MILLIS_PER_DAY).toISOString().slice(0, "YYYY-MM-DD".length),
  ],
]);

const DECIMALS: ReadonlyMap<string, Make<Uint8Array>> = new Map([
  [
    "decimal",
    (read, node) => {
      const scale = node.scale ?? 0;

      return typeof scale === "number" && Number.isInteger(scale) && scale >= 0
        ? (tap) => decimalText(read(tap), scale)
        : undefined;
    },
  ],
]);

const PRIMITIVES: ReadonlyMap<string, Reader> = new Map<string, Reader>([
  ["null", () => null],
  ["boolean", (tap) => tap.take(1)[0] === 1],
  ["float", (tap) => tap.float()],
  ["double", (tap) => tap.double()],
  ["string", (tap) => tap.text()],
]);

const long: Reader<Long> = (tap) => tap.long();

const blob: Reader<Uint8Array> = (tap) => tap.blob();

const logical = <A>(
  table: ReadonlyMap<unknown, Make<A>>,
  read: Reader<A>,
  node: Node,
  plain: Reader,
): Reader => {
  return table.get(node.logicalType)?.(read, node) ?? plain;
};

const binary = (read: Reader<Uint8Array>, node: Node) =>
  logical(DECIMALS, read, node, (tap) => base64(read(tap)));

const declare = (node: Node, names: Names, enclosing: string) => {
  const name = node.name;

  if (typeof name !== "string" || name === "") {
    return fail("has a schema with a named type that has no name.");
  }

  const dot = name.lastIndexOf(".");
  const given = node.namespace;
  const namespace =
    dot === -1 ? (typeof given === "string" ? given : enclosing) : name.slice(0, dot);
  const short = name.slice(dot + 1);
  const full = namespace === "" ? short : `${namespace}.${short}`;

  if (names.has(full)) {
    return fail(`has a schema that defines the type "${full}" twice.`);
  }

  const slot: Slot = { read: UNRESOLVED };
  names.set(full, slot);

  return { namespace, slot };
};

const reference = (name: string, names: Names, enclosing: string): Reader => {
  const slot = name.includes(".")
    ? names.get(name)
    : (names.get(`${enclosing}.${name}`) ?? names.get(name));

  return slot === undefined
    ? fail(`has a schema that names the type "${name}" but never defines it.`)
    : (tap) => slot.read(tap);
};

const compileRecord = (node: Node, names: Names, enclosing: string): Reader<object> => {
  const { namespace, slot } = declare(node, names, enclosing);
  const fields = node.fields;

  if (!Array.isArray(fields)) {
    return fail("has a schema with a record that has no list of fields.");
  }

  const readers = fields.map((field: unknown) => {
    if (!Predicate.isObject(field) || typeof field["name"] !== "string") {
      return fail("has a schema with a record field that has no name.");
    }

    return [field["name"], compile(field["type"], names, namespace)] as const;
  });
  const read: Reader<object> = (tap) =>
    Object.fromEntries(readers.map(([name, readField]) => [name, readField(tap)]));
  slot.read = read;

  return read;
};

const compileNode = (node: Node, names: Names, enclosing: string): Reader => {
  const type = node.type;

  if (typeof type !== "string") {
    return compile(type, names, enclosing);
  }

  switch (type) {
    case "record":
    case "error":
      return compileRecord(node, names, enclosing);
    case "enum": {
      const { slot } = declare(node, names, enclosing);
      const symbols = node.symbols;

      if (!Array.isArray(symbols) || !symbols.every((symbol) => typeof symbol === "string")) {
        return fail("has a schema with an enum that has no list of symbols.");
      }

      slot.read = (tap) =>
        symbols[Number(tap.long())] ?? fail("holds an enum symbol that its schema does not have.");

      return slot.read;
    }
    case "fixed": {
      const { slot } = declare(node, names, enclosing);
      const size = node.size;

      if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) {
        return fail("has a schema with a fixed type that has no size.");
      }

      slot.read = binary((tap) => tap.take(size), node);

      return slot.read;
    }
    case "array": {
      const item = compile(node.items, names, enclosing);

      return (tap) => {
        const items: Array<unknown> = [];
        tap.each(() => items.push(item(tap)));

        return items;
      };
    }
    case "map": {
      const value = compile(node.values, names, enclosing);

      return (tap) => {
        const entries: Array<readonly [string, unknown]> = [];
        tap.each(() => entries.push([tap.text(), value(tap)]));

        return Object.fromEntries(entries);
      };
    }
    case "int":
      return logical(DATES, long, node, long);
    case "long":
      return logical(INSTANTS, long, node, long);
    case "bytes":
      return binary(blob, node);
    default:
      return PRIMITIVES.get(type) ?? reference(type, names, enclosing);
  }
};

const compile = (node: unknown, names: Names, enclosing: string): Reader => {
  if (typeof node === "string") {
    return compileNode({ type: node }, names, enclosing);
  }

  if (Array.isArray(node)) {
    const branches = node.map((branch: unknown) => compile(branch, names, enclosing));

    return (tap) =>
      (branches[Number(tap.long())] ?? fail("holds a union branch that its schema does not have."))(
        tap,
      );
  }

  return Predicate.isObject(node)
    ? compileNode(node, names, enclosing)
    : fail("has a schema with a type that is not a name, a list or an object.");
};

export const compileRoot = (source: string) => {
  const parsed = (() => {
    try {
      return JSON.parse(source) as unknown;
    } catch (error) {
      return fail(
        `has a schema that is not valid JSON: ${Predicate.isError(error) ? error.message : String(error)}`,
      );
    }
  })();

  if (!Predicate.isObject(parsed) || parsed["type"] !== "record") {
    return fail(
      "has a schema that is not a record.",
      "Write the file with a record as its schema.",
    );
  }

  const read = compileRecord(parsed, new Map(), "");

  return (body: Uint8Array, count: number): ReadonlyArray<object> => {
    try {
      // shortcut: a block of zero-width records holds more records than bytes and is rejected, upgrade when a real file holds one
      if (count > body.length) {
        throw SHORT;
      }

      const tap = new Tap(body);
      const rows = Array.from({ length: count }, () => read(tap));

      return tap.at === body.length ? rows : fail("has a block whose records do not fill it.");
    } catch (error) {
      return error instanceof AvroError
        ? fail(error.reason, error.hint)
        : fail(
            `holds a value that cannot be read: ${Predicate.isError(error) ? error.message : String(error)}`,
          );
    }
  };
};
