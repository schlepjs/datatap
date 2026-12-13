type FiniteRule = {
  readonly kind: "finite";
  readonly minimum: number;
  readonly exclusive: boolean;
  readonly text: string;
};

type IntegerRule = {
  readonly kind: "safe-integer" | "integer";
  readonly minimum: number;
  readonly text: string;
};

type NumberRule = FiniteRule | IntegerRule;

const accepts = (rule: NumberRule, value: number) => {
  switch (rule.kind) {
    case "finite":
      return (
        Number.isFinite(value) && (rule.exclusive ? value > rule.minimum : value >= rule.minimum)
      );
    case "safe-integer":
      return Number.isSafeInteger(value) && value >= rule.minimum;
    case "integer":
      return Number.isInteger(value) && value >= rule.minimum;
  }
};

export const invalidNumber = (
  label: string,
  value: number | undefined,
  rule: NumberRule,
): TypeError | undefined =>
  value !== undefined && !accepts(rule, value)
    ? new TypeError(`${label} must be ${rule.text}, got ${String(value)}.`)
    : undefined;

export const requireNumber = (label: string, value: number | undefined, rule: NumberRule) => {
  const problem = invalidNumber(label, value, rule);

  if (problem !== undefined) {
    throw problem;
  }
};

export const positiveFinite = (text = "a positive number"): FiniteRule => ({
  kind: "finite",
  minimum: 0,
  exclusive: true,
  text,
});

export const nonNegativeFinite = (text = "zero or more"): FiniteRule => ({
  kind: "finite",
  minimum: 0,
  exclusive: false,
  text,
});

export const safeIntegerAtLeast = (
  minimum: number,
  text = `an integer of ${minimum} or more`,
): IntegerRule => ({
  kind: "safe-integer",
  minimum,
  text,
});

export const integerAtLeast = (minimum: number, text: string): IntegerRule => ({
  kind: "integer",
  minimum,
  text,
});
