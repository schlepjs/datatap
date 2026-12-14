import cloudflare from "@cloudflare/oxlint-config/vite-plus";
import { strict as effectStrict } from "@effect/tsgo/oxlint-presets";
import landminesPedantic from "@interfere/landmines/configs/pedantic.json" with { type: "json" };
import landminesRecommended from "@interfere/landmines/configs/recommended.json" with { type: "json" };
import landminesRestriction from "@interfere/landmines/configs/restriction.json" with { type: "json" };
import { availableParallelism } from "node:os";
import { defineConfig } from "vite-plus";
import type { OxlintConfig } from "vite-plus/lint";

type LandminesPreset = Pick<typeof landminesRecommended, "jsPlugins"> & {
  rules: Record<string, string>;
};

const asErrors = (preset: LandminesPreset): OxlintConfig => ({
  jsPlugins: preset.jsPlugins,
  rules: Object.fromEntries(Object.keys(preset.rules).map((rule) => [rule, "error" as const])),
});

const effectVitestBlocks = [
  "it.effect",
  "it.live",
  "it.layer",
  "it.prop",
  "it.effect.each",
  "it.effect.prop",
];

const testOnlyImports = [
  "@datatap/testing",
  "@effect/vitest",
  "@testcontainers/mysql",
  "@testcontainers/postgresql",
  "msw",
  "testcontainers",
  "vite-plus/test",
].map((name) => ({
  name,
  message:
    "Test helpers and test packages belong in *.test.ts, *.test-utils.ts, or *.fixture.ts files.",
}));

const nodeProtocolRestriction = {
  regex: "^node:",
  message:
    "@datatap/core, @datatap/sql, @datatap/rest, @datatap/redis, and @datatap/graphql must stay runtime-agnostic (Node, Bun, Deno, Workers). Put platform code in a platform package.",
};

const mswDelayRestriction = {
  name: "msw",
  importNames: ["delay"],
  message: "Avoid wall-clock delays in tests. Await a real signal or use Effect TestClock instead.",
};

const abortSignalTimeoutRestriction = {
  object: "AbortSignal",
  property: "timeout",
  message:
    "Use Effect.timeout* with an AbortController so timeouts run on Effect Clock and work with TestClock.",
};

const effectRunRestrictions = [
  "runCallback",
  "runCallbackWith",
  "runFork",
  "runForkWith",
  "runPromise",
  "runPromiseExit",
  "runPromiseExitWith",
  "runPromiseWith",
  "runSync",
  "runSyncExit",
  "runSyncExitWith",
  "runSyncWith",
].map((property) => ({
  object: "Effect",
  property,
  message:
    "Only packages/core/src/datatap.ts and packages/core/src/internal.ts run Effects. Return the Effect, or cross to a Promise with run or fromEffect from @datatap/core/internal.",
}));

const ignorePatterns = [
  ...cloudflare.ignorePatterns,
  "**/dist/**",
  "**/coverage/**",
  ".changeset/**",
  ".claude/**",
  ".agents/**",
  "verify/formal/**",
];

export default defineConfig({
  staged: {
    "*": "vp check --fix",
  },

  fmt: {
    ignorePatterns,
    sortPackageJson: true,
  },

  lint: {
    extends: [
      cloudflare,
      effectStrict,
      asErrors(landminesRecommended),
      asErrors(landminesRestriction),
      asErrors(landminesPedantic),
    ],
    env: cloudflare.env,
    ignorePatterns,
    jsPlugins: [
      { name: "vite-plus", specifier: "vite-plus/oxlint-plugin" },
      { name: "datatap", specifier: "./oxlint-plugin.ts" },
    ],
    options: {
      typeAware: true,
      typeCheck: true,
      reportUnusedDisableDirectives: "error",
    },
    rules: {
      "vite-plus/prefer-vite-plus-imports": "error",

      "typescript/no-unnecessary-condition": "error",
      "typescript/strict-boolean-expressions": ["error", { allowNullableBoolean: true }],
      "typescript/prefer-nullish-coalescing": "error",
      "typescript/prefer-optional-chain": "error",
      "typescript/restrict-template-expressions": "error",
      "typescript/no-base-to-string": "error",
      "typescript/prefer-promise-reject-errors": "error",
      "typescript/no-deprecated": "error",
      "typescript/no-unnecessary-boolean-literal-compare": "error",
      "typescript/no-unnecessary-template-expression": "error",
      "typescript/no-unnecessary-type-arguments": "error",
      "typescript/no-meaningless-void-operator": "error",
      "typescript/consistent-type-exports": "error",

      "import/no-cycle": "error",
      "import/no-default-export": "error",
      "import/no-duplicates": "error",
      "unicorn/prefer-node-protocol": "error",
      "no-new": "error",
      "no-param-reassign": "error",
      "no-var": "error",
      "prefer-const": "error",
      "object-shorthand": "error",

      "vitest/expect-expect": ["error", { additionalTestBlockFunctions: effectVitestBlocks }],
      "vitest/no-disabled-tests": "error",
      "vitest/no-identical-title": "error",
      "vitest/no-standalone-expect": [
        "error",
        { additionalTestBlockFunctions: effectVitestBlocks },
      ],
      "vitest/valid-expect": "error",
      "vitest/no-conditional-tests": "error",

      "landmines/no-comments": ["error", { publicApi: [], allow: ["shortcut"] }],
      "typescript/ban-ts-comment": [
        "error",
        { "ts-expect-error": true, "ts-ignore": true, "ts-nocheck": true, "ts-check": true },
      ],
      "landmines/package-scripts": ["error", { names: ["knip", "sherif", "changeset"] }],

      "effecttsgo/crypto-random-uuid-in-effect": "error",
      "effecttsgo/extends-native-error": "error",
      "effecttsgo/global-console-in-effect": "error",
      "effecttsgo/global-date-in-effect": "error",
      "effecttsgo/global-random-in-effect": "error",
      "effecttsgo/global-timers-in-effect": "error",
      "effecttsgo/prefer-schema-tagged-error": "error",
      "effecttsgo/prefer-typed-schema-decoder": "error",
      "effecttsgo/process-env-in-effect": "error",
      "effecttsgo/promise-all-in-effect": "error",
      "effecttsgo/promise-race-in-effect": "error",
      "effecttsgo/service-not-as-class": "error",
      "effecttsgo/strict-effect-provide": "error",
    },
    overrides: [
      {
        files: [
          "*.config.ts",
          "packages/*/*.config.ts",
          "verify/packed/worker.ts",
          "oxlint-plugin.ts",
        ],
        rules: {
          "import/no-default-export": "off",
        },
      },
      {
        files: ["packages/*/src/**/*.ts"],
        rules: {
          "datatap/no-plain-error": "error",
        },
      },
      {
        files: [
          "packages/*/src/**/*.test.ts",
          "packages/*/src/**/*.test-utils.ts",
          "packages/*/src/**/*.fixture.ts",
        ],
        rules: {
          "datatap/no-plain-error": "off",
        },
      },
      {
        files: ["examples/**", "verify/**"],
        rules: {
          "no-console": "off",
          "no-restricted-imports": [
            "error",
            {
              paths: [
                {
                  name: "effect",
                  message:
                    "Public examples and verify harness must use only the Promise-based public API, not Effect.",
                },
                {
                  name: "@datatap/core/internal",
                  message:
                    "@datatap/core/internal is for first-party datatap packages only, not examples or verify.",
                },
                {
                  name: "@datatap/sql",
                  message:
                    "@datatap/sql is for first-party SQL destination packages only, not examples or verify.",
                },
                {
                  name: "@datatap/rest/internal",
                  message:
                    "@datatap/rest/internal is for first-party datatap packages only, not examples or verify.",
                },
              ],
            },
          ],
        },
      },
      {
        files: [
          "packages/*/src/index.ts",
          "packages/core/src/internal.ts",
          "packages/rest/src/internal.ts",
        ],
        rules: {
          "landmines/max-exports-per-module": "off",
        },
      },
      {
        files: [
          "packages/core/src/datatap.ts",
          "packages/rest/src/rest.ts",
          "packages/rest/src/facade/shared.ts",
        ],
        rules: {
          "effecttsgo/strict-effect-provide": "off",
        },
      },
      {
        files: ["packages/*/src/**"],
        rules: {
          "no-restricted-imports": ["error", { paths: testOnlyImports }],
          "no-restricted-properties": [
            "error",
            abortSignalTimeoutRestriction,
            ...effectRunRestrictions,
          ],
        },
      },
      {
        files: ["packages/core/src/datatap.ts", "packages/core/src/internal.ts"],
        rules: {
          "no-restricted-properties": ["error", abortSignalTimeoutRestriction],
        },
      },
      {
        files: ["packages/datatap/src/**"],
        rules: {
          "no-restricted-imports": [
            "error",
            {
              paths: [
                ...testOnlyImports,
                {
                  name: "effect",
                  message:
                    "The umbrella datatap package only re-exports the Promise-based public API, not Effect.",
                },
                {
                  name: "@datatap/core/internal",
                  message:
                    "The umbrella datatap package must never re-export @datatap/core/internal.",
                },
                {
                  name: "@datatap/sql",
                  message: "The umbrella datatap package must never re-export @datatap/sql.",
                },
              ],
            },
          ],
        },
      },
      {
        files: [
          "packages/core/src/**",
          "packages/sql/src/**",
          "packages/rest/src/**",
          "packages/redis/src/**",
          "packages/graphql/src/**",
        ],
        rules: {
          "no-restricted-imports": [
            "error",
            {
              paths: testOnlyImports,
              patterns: [nodeProtocolRestriction],
            },
          ],
          "no-restricted-globals": [
            "error",
            {
              name: "Buffer",
              message:
                "@datatap/core, @datatap/sql, @datatap/rest, @datatap/redis, and @datatap/graphql must stay runtime-agnostic (Node, Bun, Deno, Workers). Avoid Node globals.",
            },
            {
              name: "process",
              message:
                "@datatap/core, @datatap/sql, @datatap/rest, @datatap/redis, and @datatap/graphql must stay runtime-agnostic (Node, Bun, Deno, Workers). Avoid Node globals.",
            },
            {
              name: "__dirname",
              message:
                "@datatap/core, @datatap/sql, @datatap/rest, @datatap/redis, and @datatap/graphql must stay runtime-agnostic (Node, Bun, Deno, Workers). Avoid Node globals.",
            },
            {
              name: "__filename",
              message:
                "@datatap/core, @datatap/sql, @datatap/rest, @datatap/redis, and @datatap/graphql must stay runtime-agnostic (Node, Bun, Deno, Workers). Avoid Node globals.",
            },
          ],
        },
      },
      {
        files: ["**/*.test-utils.ts", "**/*.fixture.ts"],
        rules: {
          "no-restricted-globals": "off",
          "no-restricted-imports": ["error", { paths: [mswDelayRestriction] }],
          "no-restricted-properties": "off",
        },
      },
      {
        files: ["**/*.test.ts", "testing/src/**"],
        rules: {
          "effecttsgo/crypto-random-uuid-in-effect": "off",
          "effecttsgo/global-date-in-effect": "off",
          "effecttsgo/promise-all-in-effect": "off",
          "effecttsgo/strict-effect-provide": "off",
          "effecttsgo/unstable-api-usage": "off",
          "no-restricted-imports": ["error", { paths: [mswDelayRestriction] }],
          "no-restricted-properties": [
            "error",
            {
              object: "Effect",
              property: "runPromise",
              message: "Use it.effect / TestClock instead of Effect.runPromise in tests.",
            },
          ],
          "no-restricted-globals": [
            "error",
            {
              name: "setTimeout",
              message:
                "Avoid timers in tests. Await a real signal or use Effect TestClock instead.",
            },
            {
              name: "setInterval",
              message:
                "Avoid timers in tests. Await a real signal or use Effect TestClock instead.",
            },
          ],
        },
      },
      {
        files: [
          "packages/core/src/**/*.test.ts",
          "packages/core/src/**/*.test-utils.ts",
          "packages/core/src/**/*.fixture.ts",
          "packages/sql/src/**/*.test.ts",
          "packages/sql/src/**/*.test-utils.ts",
          "packages/sql/src/**/*.fixture.ts",
          "packages/rest/src/**/*.test.ts",
          "packages/rest/src/**/*.test-utils.ts",
          "packages/rest/src/**/*.fixture.ts",
          "packages/graphql/src/**/*.test.ts",
          "packages/graphql/src/**/*.test-utils.ts",
          "packages/graphql/src/**/*.fixture.ts",
        ],
        rules: {
          "no-restricted-imports": [
            "error",
            { paths: [mswDelayRestriction], patterns: [nodeProtocolRestriction] },
          ],
        },
      },
      {
        files: ["verify/**/*.test.ts"],
        rules: {
          "no-restricted-imports": "off",
        },
      },
    ],
  },

  test: {
    projects: [
      "packages/*",
      {
        test: {
          name: "testing",
          sequence: { groupOrder: 13, shuffle: { files: true, tests: true } },
          include: ["testing/src/**/*.test.ts"],
          isolate: false,
          expect: {
            requireAssertions: true,
          },
        },
      },
      {
        test: {
          name: "workspace",
          sequence: { groupOrder: 8 },
          include: ["workspace.contract.test.ts"],
          expect: {
            requireAssertions: true,
          },
        },
      },
      {
        test: {
          name: "verify",
          sequence: { groupOrder: 9 },
          include: ["verify/**/*.test.ts"],
          isolate: false,
          expect: {
            requireAssertions: true,
          },
        },
      },
    ],
    isolate: false,
    maxWorkers: availableParallelism(),
    sequence: {
      shuffle: { files: true, tests: true },
    },
    coverage: {
      provider: "v8",
      include: ["packages/*/src/**"],
      exclude: ["packages/*/src/container.test-utils.ts"],
      thresholds: {
        lines: 80,
        functions: 80,
        branches: 80,
        statements: 80,
      },
    },
  },

  run: {
    cache: true,
    tasks: {
      mutate: {
        command: "stryker run",
        cache: false,
      },
      "mutate:diff": {
        command: "sh scripts/mutate-diff.sh",
        cache: false,
      },
      "verify:all": {
        command: "sh scripts/verify-all.sh",
        cache: false,
      },
      "verify:packed": {
        command: "sh verify/scripts/packed.sh",
        cache: false,
      },
      "verify:formal": {
        command:
          "node verify/formal/tlc.mjs filesystem-commit --verify-variants && node verify/formal/tlc.mjs clickhouse-commit --verify-variants && node verify/formal/tlc.mjs redis-commit --verify-variants && node verify/formal/tlc.mjs mysql-commit --verify-variants && node verify/formal/tlc.mjs rest-token-cache --verify-variants && node verify/formal/tlc.mjs engine-load --verify-variants && node verify/formal/tlc.mjs sql-transaction --verify-variants && node verify/formal/tlc.mjs postgres-changes --verify-variants",
        cache: false,
      },
    },
  },
});
