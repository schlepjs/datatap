export const MAX_NESTING_DEPTH = 5;

const SIMPLE_SNAKE = /^[a-z][a-z\d]*(?:_[a-z\d]+)*$/;
const ACRONYM_BOUNDARY = /([A-Z]+)([A-Z][a-z])/g;
const CASE_BOUNDARY = /([a-z\d])([A-Z])/g;
const INVALID_CHARACTERS = /[^\p{L}\p{M}\p{N}_]+/gu;
const REPEATED_UNDERSCORES = /_+/g;
const TRAILING_UNDERSCORES = /_+$/;
const LEADING_DIGIT = /^\d/;

const NESTING_SEPARATOR = "__";

export const normalizeIdentifier = (identifier: string) => {
  if (SIMPLE_SNAKE.test(identifier)) {
    return identifier;
  }

  const snake = identifier
    .normalize("NFC")
    .replaceAll(ACRONYM_BOUNDARY, "$1_$2")
    .replaceAll(CASE_BOUNDARY, "$1_$2")
    .toLowerCase()
    .replaceAll(INVALID_CHARACTERS, "_")
    .replaceAll(REPEATED_UNDERSCORES, "_")
    .replace(TRAILING_UNDERSCORES, "");

  if (snake === "") {
    return "_";
  }

  return LEADING_DIGIT.test(snake) ? `_${snake}` : snake;
};

export const nestedIdentifier = (
  parent: string,
  child: string,
  normalize: (identifier: string) => string = normalizeIdentifier,
) => `${parent}${NESTING_SEPARATOR}${normalize(child)}`;

export const memoizedNormalizer = () => {
  const names = new Map<string, string>();

  return (identifier: string) => {
    const known = names.get(identifier);

    if (known !== undefined) {
      return known;
    }

    const name = normalizeIdentifier(identifier);

    names.set(identifier, name);

    return name;
  };
};

export const variantIdentifier = (column: string, type: string) =>
  `${column}${NESTING_SEPARATOR}v_${type}`;

export const requireName = (kind: string, name: string) => {
  if (name.trim() === "") {
    throw new TypeError(`A ${kind} needs a non-empty name.`);
  }

  return name;
};
