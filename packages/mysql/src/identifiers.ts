import { hash32 } from "@datatap/sql";

const MAX_IDENTIFIER_CHARACTERS = 64;

const HASH_SUFFIX_CHARACTERS = 9;

export const identifier = (name: string) => {
  if (name.length <= MAX_IDENTIFIER_CHARACTERS) {
    return name;
  }

  const characters = Array.from(name);

  return characters.length <= MAX_IDENTIFIER_CHARACTERS
    ? name
    : `${characters.slice(0, MAX_IDENTIFIER_CHARACTERS - HASH_SUFFIX_CHARACTERS).join("")}_${hash32(name)}`;
};

export const quote = (name: string) => `\`${identifier(name).replaceAll("`", "``")}\``;
