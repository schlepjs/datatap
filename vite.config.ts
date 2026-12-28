import { availableParallelism } from "node:os";
import { defineConfig } from "vite-plus";

import { ignorePatterns, lint } from "./lint.config.ts";

export default defineConfig({
  staged: {
    "*": "vp check --fix",
  },

  fmt: {
    ignorePatterns,
    sortPackageJson: true,
  },

  lint,

  test: {
    projects: [
      "packages/*",
      {
        test: {
          name: "testing",
          sequence: { groupOrder: 13, shuffle: { tests: true } },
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
          "node verify/formal/tlc.mjs filesystem-commit --verify-variants && node verify/formal/tlc.mjs clickhouse-commit --verify-variants && node verify/formal/tlc.mjs redis-commit --verify-variants && node verify/formal/tlc.mjs mysql-commit --verify-variants && node verify/formal/tlc.mjs rest-token-cache --verify-variants && node verify/formal/tlc.mjs engine-load --verify-variants && node verify/formal/tlc.mjs sql-transaction --verify-variants && node verify/formal/tlc.mjs postgres-changes --verify-variants && node verify/formal/tlc.mjs mysql-changes --verify-variants",
        cache: false,
      },
    },
  },
});
