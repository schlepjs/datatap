import { hash32, quoteDouble } from "@datatap/sql";

const MAX_IDENTIFIER_BYTES = 63;

const byteLength = (text: string) => Buffer.byteLength(text);

const prefixWithinBytes = (text: string, limit: number) => {
  let prefix = "";
  let bytes = 0;

  for (const character of text) {
    const next = byteLength(character);

    if (bytes + next > limit) {
      return prefix;
    }

    prefix += character;
    bytes += next;
  }

  return prefix;
};

export const identifier = (name: string) =>
  name.length <= 21 || byteLength(name) <= MAX_IDENTIFIER_BYTES
    ? name
    : `${prefixWithinBytes(name, MAX_IDENTIFIER_BYTES - 9)}_${hash32(name)}`;

export const quote = (name: string) => quoteDouble(identifier(name));
