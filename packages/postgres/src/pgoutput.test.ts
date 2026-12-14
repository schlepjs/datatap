import { describe, expect, it } from "vite-plus/test";

import { decodeMessage } from "./pgoutput.ts";

const bytes = (...parts: ReadonlyArray<number | string>) =>
  Uint8Array.from(
    parts.flatMap((part) =>
      typeof part === "string" ? Array.from(part, (c) => c.charCodeAt(0)) : [part],
    ),
  );

const reasonOf = (message: Uint8Array) => {
  const decoded = decodeMessage(message);

  return decoded.kind === "malformed" ? decoded.reason : `was read as ${decoded.kind}`;
};

describe("pgoutput messages that are not well formed", () => {
  it("reports an empty message", () => {
    expect(reasonOf(new Uint8Array())).toBe("it is empty");
  });

  it("reports a relation that stops inside a name", () => {
    expect(reasonOf(bytes("R", 0, 0, 0, 1, "public", 0, "orders"))).toContain("without its end");
  });

  it("reports text that is not UTF-8", () => {
    expect(reasonOf(bytes("I", 0, 0, 0, 1, "N", 0, 1, "t", 0, 0, 0, 1, 0xff))).toMatch(/UTF/);
  });

  it("reports a column that is neither null, unchanged nor text", () => {
    expect(reasonOf(bytes("I", 0, 0, 0, 1, "N", 0, 1, "b"))).toContain("not text");
  });

  it("reports an insert without its new row", () => {
    expect(reasonOf(bytes("I", 0, 0, 0, 1, "X", 0, 0))).toMatch(/^it has an insert/);
  });

  it("reports an update without its new row", () => {
    expect(reasonOf(bytes("U", 0, 0, 0, 1, "X", 0, 0))).toMatch(/^it has an update/);
  });

  it("reports a delete without its key", () => {
    expect(reasonOf(bytes("D", 0, 0, 0, 1, "X", 0, 0))).toMatch(/^it has a delete/);
  });

  it("reads a message of a kind it does not follow as other, whatever follows its tag", () => {
    expect(reasonOf(bytes("Y", 1, 2, 3, 4, 5))).toBe("was read as other");
  });

  it("reads a delete that carries its whole old row", () => {
    expect(reasonOf(bytes("D", 0, 0, 0, 1, "O", 0, 0))).toBe("was read as delete");
  });
});
