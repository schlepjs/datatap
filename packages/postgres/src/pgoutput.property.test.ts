import { describe, expect, it } from "@effect/vitest";

import { decodeMessage } from "./pgoutput.ts";
import { encodeMessage, Message } from "./pgoutput.test-utils.ts";
import { Schema } from "effect";

describe("pgoutput decoding", () => {
  it.prop("reads back every message that was written", [Message], ([message]) => {
    expect(decodeMessage(encodeMessage(message))).toEqual(message);
  });

  it.prop(
    "reports a message cut short as malformed, never as another message",
    [Message, Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1000 }))],
    ([message, cut]) => {
      const bytes = encodeMessage(message);
      const kept = bytes.subarray(0, cut % bytes.length);

      expect(decodeMessage(kept).kind).toBe("malformed");
    },
  );

  it.prop("reports a message with bytes after its end as malformed", [Message], ([message]) => {
    const bytes = encodeMessage(message);
    const longer = new Uint8Array(bytes.length + 1);

    longer.set(bytes);

    expect(decodeMessage(longer).kind).toBe("malformed");
  });
});
