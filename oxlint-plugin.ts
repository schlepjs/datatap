interface Reported {
  readonly type: string;
  readonly callee?: { readonly type?: string; readonly name?: string };
}

interface LintContext {
  report(diagnostic: { node: Reported; messageId: "plain" }): void;
}

const noPlainError = {
  meta: {
    type: "problem" as const,
    messages: {
      plain:
        "Throw a Schema.TaggedError. For a message and an optional cause, use DescribedError from @datatap/core. Do not write new Error() in library source.",
    },
  },
  create(context: LintContext) {
    return {
      NewExpression(node: Reported) {
        if (node.callee?.type === "Identifier" && node.callee.name === "Error") {
          context.report({ node, messageId: "plain" });
        }
      },
    };
  },
};

const plugin = {
  meta: { name: "datatap" },
  rules: {
    "no-plain-error": noPlainError,
  },
};

export default plugin;
