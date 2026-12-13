interface Reported {
  readonly type: string;
  readonly value?: unknown;
}

interface LintContext {
  report(diagnostic: {
    node: Reported;
    messageId: "inline";
    data: { readonly phrase: string };
  }): void;
}

const PHRASES = [
  "must be a positive",
  "must be a non-negative",
  "must be an integer of",
  "must be zero or more",
  "must be a whole number",
] as const;

const textOf = (node: Reported) => {
  if (node.type === "Literal" && typeof node.value === "string") {
    return node.value;
  }

  if (typeof node.value === "object" && node.value !== null && "raw" in node.value) {
    const { raw } = node.value;

    return typeof raw === "string" ? raw : undefined;
  }

  return undefined;
};

const noInlineNumberCheck = {
  meta: {
    type: "problem" as const,
    messages: {
      inline:
        "Use requireNumber from @datatap/core/internal for this number. Do not hand-write a '{{phrase}}' check.",
    },
  },
  create(context: LintContext) {
    const check = (node: Reported) => {
      const text = textOf(node);
      const phrase = text === undefined ? undefined : PHRASES.find((item) => text.includes(item));

      if (phrase === undefined) {
        return;
      }

      context.report({ node, messageId: "inline", data: { phrase } });
    };

    return {
      Literal: check,
      TemplateElement: check,
    };
  },
};

const plugin = {
  meta: { name: "datatap" },
  rules: {
    "no-inline-number-check": noInlineNumberCheck,
  },
};

export default plugin;
