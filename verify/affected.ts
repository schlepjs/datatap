import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { isObject, isString, read } from "./read.ts";

interface VerifyTarget {
  readonly target: string;
  readonly args: string;
}

export interface SelectionPlan {
  readonly full: boolean;
  readonly nodeMatrix: ReadonlyArray<string>;
  readonly corePackages: ReadonlyArray<string>;
  readonly sqlPackages: ReadonlyArray<string>;
  readonly fsPackages: ReadonlyArray<string>;
  readonly build: boolean;
  readonly formal: boolean;
  readonly verifyTargets: ReadonlyArray<VerifyTarget>;
  readonly verifyPostgres: boolean;
  readonly verifyMysql: boolean;
  readonly verifyS3: boolean;
  readonly verifyClickhouse: boolean;
  readonly verifyRedis: boolean;
}

const CORE_SHARD: ReadonlyArray<string> = ["core", "rest", "graphql", "datatap"];
const SQL_SHARD: ReadonlyArray<string> = [
  "clickhouse",
  "duckdb",
  "mysql",
  "postgres",
  "sqlite",
  "sql",
];
const SQL_TEST_JOBS: ReadonlyArray<ReadonlyArray<string>> = [
  ["duckdb"],
  ["mysql"],
  ["clickhouse", "postgres", "sqlite", "sql"],
];
const FS_SHARD: ReadonlyArray<string> = ["filesystem", "redis"];
const ALL_VERIFY_NON_DOCKER: ReadonlyArray<VerifyTarget> = [
  { target: "sqlite", args: "--destination sqlite" },
  { target: "duckdb", args: "--destination duckdb" },
  { target: "filesystem", args: "--destination filesystem" },
  { target: "filesystem-parquet", args: "--destination filesystem-parquet" },
];
const SAFE_NON_CODE_FILES = new Set(["README.md", "LICENSE", "CLAUDE.md", "AGENTS.md"]);
const SAFE_NON_CODE_PREFIXES: ReadonlyArray<string> = [
  "docs/",
  ".changeset/",
  "assets/",
  "examples/",
];
const FORMAL_PREFIXES: ReadonlyArray<string> = [
  ".agents/skills/clickhouse-commit-protocol/",
  ".agents/skills/filesystem-commit-protocol/",
  ".agents/skills/mysql-commit-protocol/",
  ".agents/skills/redis-commit-protocol/",
  ".agents/skills/rest-token-cache-protocol/",
  ".agents/skills/engine-load-protocol/",
  ".agents/skills/sql-transaction-protocol/",
  ".agents/skills/postgres-changes-protocol/",
  ".agents/skills/mysql-changes-protocol/",
  "verify/formal/",
];

const depKeysOf = (manifest: unknown, field: string): ReadonlyArray<string> => {
  const section = read(isObject, manifest, field);
  return section === undefined ? [] : Object.keys(section);
};

const readWorkspaceGraph = (root: string) => {
  const packagesDir = join(root, "packages");
  const dirToName = new Map<string, string>();
  const nameToDir = new Map<string, string>();
  const depsByDir = new Map<string, ReadonlyArray<string>>();

  for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      continue;
    }
    const pkgPath = join(packagesDir, entry.name, "package.json");
    if (!existsSync(pkgPath)) {
      continue;
    }
    const parsed: unknown = JSON.parse(readFileSync(pkgPath, "utf8"));
    const pkgName = read(isString, parsed, "name");
    if (pkgName === undefined) {
      continue;
    }
    dirToName.set(entry.name, pkgName);
    nameToDir.set(pkgName, entry.name);
    depsByDir.set(entry.name, [
      ...depKeysOf(parsed, "dependencies"),
      ...depKeysOf(parsed, "devDependencies"),
      ...depKeysOf(parsed, "peerDependencies"),
      ...depKeysOf(parsed, "optionalDependencies"),
    ]);
  }

  const reverseDeps = new Map<string, Set<string>>(
    [...dirToName.keys()].map((dir) => [dir, new Set<string>()]),
  );
  for (const [dir, deps] of depsByDir) {
    for (const depName of deps) {
      const targetDir = nameToDir.get(depName);
      if (targetDir !== undefined) {
        reverseDeps.get(targetDir)?.add(dir);
      }
    }
  }

  const allAssigned = new Set([...CORE_SHARD, ...SQL_SHARD, ...FS_SHARD]);
  const unlisted = [...dirToName.keys()].filter((dir) => !allAssigned.has(dir));
  if (unlisted.length > 0) {
    throw new Error(
      `Add packages/${unlisted.join(", packages/")} to CORE_SHARD, SQL_SHARD, or FS_SHARD in verify/affected.ts.`,
    );
  }

  return { reverseDeps };
};

const transitiveClosure = (
  seeds: ReadonlySet<string>,
  reverseDeps: ReadonlyMap<string, ReadonlySet<string>>,
): Set<string> => {
  const visited = new Set(seeds);
  const queue = [...seeds];
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) {
      continue;
    }
    for (const dependent of reverseDeps.get(current) ?? []) {
      if (!visited.has(dependent)) {
        visited.add(dependent);
        queue.push(dependent);
      }
    }
  }
  return visited;
};

const isSafeNonCode = (file: string): boolean =>
  SAFE_NON_CODE_FILES.has(file) || SAFE_NON_CODE_PREFIXES.some((prefix) => file.startsWith(prefix));

const isFormalPath = (file: string): boolean =>
  FORMAL_PREFIXES.some((prefix) => file.startsWith(prefix));

export const planSelection = ({
  event,
  changedFiles,
  root,
}: {
  readonly event: string;
  readonly changedFiles: ReadonlyArray<string> | null;
  readonly root: string;
}): SelectionPlan => {
  const { reverseDeps } = readWorkspaceGraph(root);
  const full: SelectionPlan = {
    full: true,
    nodeMatrix: event === "pull_request" ? ["26"] : ["22", "24", "26"],
    corePackages: CORE_SHARD,
    sqlPackages: SQL_SHARD,
    fsPackages: FS_SHARD,
    build: true,
    formal: true,
    verifyTargets: ALL_VERIFY_NON_DOCKER,
    verifyPostgres: true,
    verifyMysql: true,
    verifyS3: true,
    verifyClickhouse: true,
    verifyRedis: true,
  };

  if (event !== "pull_request" || changedFiles === null || changedFiles.length === 0) {
    return full;
  }

  const directPackages = new Set<string>();
  let formalDirect = false;

  for (const file of changedFiles) {
    if (file.startsWith("packages/")) {
      const pkgDir = file.split("/")[1];
      if (pkgDir !== undefined && reverseDeps.has(pkgDir)) {
        directPackages.add(pkgDir);
        continue;
      }
      return full;
    }
    if (isFormalPath(file)) {
      formalDirect = true;
      continue;
    }
    if (isSafeNonCode(file)) {
      continue;
    }
    return full;
  }

  const affected = transitiveClosure(directPackages, reverseDeps);
  const corePackages = CORE_SHARD.filter((pkg) => affected.has(pkg));
  const sqlPackages = SQL_SHARD.filter((pkg) => affected.has(pkg));
  const fsPackages = FS_SHARD.filter((pkg) => affected.has(pkg));
  const verifyAllDests =
    affected.has("core") ||
    affected.has("rest") ||
    affected.has("graphql") ||
    affected.has("datatap");

  const verifyTargets = ALL_VERIFY_NON_DOCKER.filter(({ target }) => {
    if (verifyAllDests) {
      return true;
    }
    if (target === "sqlite") {
      return affected.has("sqlite");
    }
    if (target === "duckdb") {
      return affected.has("duckdb");
    }
    return affected.has("filesystem");
  });

  return {
    full: false,
    nodeMatrix: ["26"],
    corePackages,
    sqlPackages,
    fsPackages,
    build: affected.size > 0,
    formal:
      formalDirect ||
      affected.has("clickhouse") ||
      affected.has("filesystem") ||
      affected.has("redis") ||
      affected.has("rest") ||
      sqlPackages.length > 0,
    verifyTargets,
    verifyPostgres: verifyAllDests || affected.has("postgres"),
    verifyMysql: verifyAllDests || affected.has("mysql"),
    verifyS3: verifyAllDests || affected.has("filesystem"),
    verifyClickhouse: verifyAllDests || affected.has("clickhouse"),
    verifyRedis: verifyAllDests || affected.has("redis"),
  };
};

export const sqlTestJobsOf = (
  sqlPackages: ReadonlyArray<string>,
): ReadonlyArray<ReadonlyArray<string>> =>
  SQL_TEST_JOBS.flatMap((job) => {
    const selected = job.filter((pkg) => sqlPackages.includes(pkg));

    return selected.length === 0 ? [] : [selected];
  });

const testArgsFor = (packages: ReadonlyArray<string>): string => {
  const paths = packages.map((pkg) => `packages/${pkg}`).join(" ");
  const includes = packages.map((pkg) => `--coverage.include='packages/${pkg}/src/**'`).join(" ");
  return `${paths} --coverage ${includes}`;
};

export const readChangedFiles = (
  base: string,
  head: string,
  cwd?: string,
): ReadonlyArray<string> | null => {
  try {
    const out = execFileSync("git", ["diff", "--no-renames", "--name-only", `${base}...${head}`], {
      encoding: "utf8",
      cwd,
    });
    return out
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");
  } catch {
    return null;
  }
};

const argValue = (args: ReadonlyArray<string>, flag: string): string | undefined => {
  const idx = args.indexOf(flag);
  return idx === -1 ? undefined : args[idx + 1];
};

const main = () => {
  const args = process.argv.slice(2);
  const event = argValue(args, "--event") ?? process.env["GITHUB_EVENT_NAME"] ?? "push";
  const base = argValue(args, "--base");
  const head = argValue(args, "--head") ?? "HEAD";
  const filesArg = argValue(args, "--files");
  const changedFiles =
    filesArg !== undefined
      ? filesArg
          .split(",")
          .map((file) => file.trim())
          .filter((file) => file !== "")
      : event === "pull_request" && base !== undefined
        ? readChangedFiles(base, head)
        : null;

  const plan = planSelection({ event, changedFiles, root: process.cwd() });
  const sqlTestJobs = sqlTestJobsOf(plan.sqlPackages).map((packages) => ({
    packages: packages.join(", "),
    args: testArgsFor(packages),
  }));
  const outputs = {
    full: String(plan.full),
    node_matrix: JSON.stringify(plan.nodeMatrix),
    run_test_core: String(plan.corePackages.length > 0),
    test_core_args: testArgsFor(plan.corePackages),
    run_test_sql: String(plan.sqlPackages.length > 0),
    test_sql_jobs: JSON.stringify(sqlTestJobs),
    run_test_fs: String(plan.fsPackages.length > 0),
    test_fs_args: testArgsFor(plan.fsPackages),
    run_build: String(plan.build),
    run_formal: String(plan.formal),
    verify_targets: JSON.stringify(plan.verifyTargets),
    run_verify_postgres: String(plan.verifyPostgres),
    run_verify_mysql: String(plan.verifyMysql),
    run_verify_s3: String(plan.verifyS3),
    run_verify_clickhouse: String(plan.verifyClickhouse),
    run_verify_redis: String(plan.verifyRedis),
  };

  const githubOutput = process.env["GITHUB_OUTPUT"];
  if (args.includes("--github-output") && githubOutput !== undefined) {
    const lines = Object.entries(outputs).map(([key, value]) => `${key}=${value}`);
    appendFileSync(githubOutput, `${lines.join("\n")}\n`);
  }

  console.log(JSON.stringify({ event, changedFiles, plan, outputs }, null, 2));
};

if (process.argv[1] !== undefined && import.meta.url === `file://${process.argv[1]}`) {
  main();
}
