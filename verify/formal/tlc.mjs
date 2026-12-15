#!/usr/bin/env node

import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// 1.7.4 is the last release whose jar never changes. The v1.8.0 jar is rebuilt in place, which breaks a pinned checksum.
const TLC_VERSION = "1.7.4";
const TLC_SHA256 = "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88";
const TLC_URL = `https://github.com/tlaplus/tlaplus/releases/download/v${TLC_VERSION}/tla2tools.jar`;
const JRE_FEATURE = 21;

const here = dirname(fileURLToPath(import.meta.url));
const cache = join(here, "..", "..", "node_modules", ".cache", "tlc");

const download = async (url, file) => {
  const response = await fetch(url);

  if (!response.ok) {
    throw new Error(`Downloading ${url} failed with status ${response.status}.`);
  }

  const bytes = Buffer.from(await response.arrayBuffer());

  writeFileSync(file, bytes);

  return bytes;
};

const jarPath = async () => {
  if (process.env.TLA2TOOLS) {
    return process.env.TLA2TOOLS;
  }

  const jar = join(cache, `tla2tools-${TLC_VERSION}.jar`);

  if (!existsSync(jar)) {
    mkdirSync(cache, { recursive: true });

    const sha = createHash("sha256").update(await download(TLC_URL, jar)).digest("hex");

    if (sha !== TLC_SHA256) {
      rmSync(jar);

      throw new Error(`tla2tools.jar has checksum ${sha}, expected ${TLC_SHA256}.`);
    }
  }

  return jar;
};

const runs = (java) => {
  try {
    execFileSync(java, ["-version"], { stdio: "ignore" });

    return true;
  } catch {
    return false;
  }
};

const cachedJava = () => {
  const root = join(cache, "jre");
  const home = existsSync(root) ? readdirSync(root)[0] : undefined;

  if (home === undefined) {
    return undefined;
  }

  return [join(root, home, "bin", "java"), join(root, home, "Contents", "Home", "bin", "java")].find(
    existsSync,
  );
};

const javaPath = async () => {
  if (process.env.JAVA) {
    return process.env.JAVA;
  }

  if (runs("java")) {
    return "java";
  }

  const cached = cachedJava();

  if (cached !== undefined) {
    return cached;
  }

  const os = { darwin: "mac", linux: "linux" }[process.platform];
  const arch = { arm64: "aarch64", x64: "x64" }[process.arch];

  if (os === undefined || arch === undefined) {
    throw new Error("TLC needs Java 11 or later. Install one, or set JAVA to a java binary.");
  }

  const archive = join(cache, "jre.tar.gz");

  mkdirSync(join(cache, "jre"), { recursive: true });
  await download(
    `https://api.adoptium.net/v3/binary/latest/${JRE_FEATURE}/ga/${os}/${arch}/jre/hotspot/normal/eclipse`,
    archive,
  );
  execFileSync("tar", ["xzf", archive, "-C", join(cache, "jre")]);
  rmSync(archive);

  return cachedJava();
};

const cfgOf = (model, config, variant) =>
  [
    "INIT Init",
    "NEXT Next",
    ...Object.entries({ ...config.constants, Variant: JSON.stringify(variant) }).map(
      ([name, value]) => `CONSTANT ${name} = ${value}`,
    ),
    ...model.invariants.map((invariant) => `INVARIANT ${invariant}`),
    ...(model.symmetry === undefined ? [] : [`SYMMETRY ${model.symmetry}`]),
    "",
  ].join("\n");

const tlc = (tools, dir, model, config, variant, workers) =>
  new Promise((resolve) => {
    const work = mkdtempSync(join(tmpdir(), "datatap-tlc-"));
    const cfg = join(work, "model.cfg");

    writeFileSync(cfg, cfgOf(model, config, variant));
    execFile(
      tools.java,
      [
        "-XX:+UseParallelGC",
        // TLC unpacks its standard modules into java.io.tmpdir, so parallel runs sharing it read each other's half-written files.
        `-Djava.io.tmpdir=${work}`,
        "-cp",
        tools.jar,
        "tlc2.TLC",
        "-config",
        cfg,
        "-metadir",
        join(work, "states"),
        "-workers",
        workers,
        `${model.module}.tla`,
      ],
      { cwd: dir, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        rmSync(work, { recursive: true, force: true });

        const invariant = /Invariant (\w+) is violated/.exec(stdout)?.[1];
        const deadlock = stdout.includes("Deadlock reached");
        const states = Number([...stdout.matchAll(/(\d+) distinct states found/g)].at(-1)?.[1] ?? 0);
        const finished = stdout.includes("Model checking completed. No error has been found.");

        resolve({
          config: config.name,
          states,
          violated: invariant ?? (deadlock ? "NoDeadlock" : undefined),
          broken: !finished && invariant === undefined && !deadlock,
          path: [...stdout.matchAll(/^State \d+: <(\w+(?:\([^)]*\))?) line/gm)].map(
            ([, action]) => action,
          ),
          last: stdout.split(/^State \d+: .*$/m).at(-1)?.split("\n\n")[0]?.trim(),
          output: `${stdout}${stderr}${error && !invariant && !deadlock && !finished ? error.message : ""}`,
        });
      },
    );
  });

const pooled = async (tasks) => {
  const results = [];
  let next = 0;

  await Promise.all(
    Array.from({ length: Math.min(tasks.length, availableParallelism()) }, async () => {
      while (next < tasks.length) {
        const index = next;

        next += 1;
        results[index] = await tasks[index]();
      }
    }),
  );

  return results;
};

const report = (variant, results) => {
  const broken = results.find((result) => result.broken);

  if (broken !== undefined) {
    console.log(`ERROR [${variant}] TLC did not finish on config "${broken.config}":`);
    console.log(broken.output);

    return "ERROR";
  }

  const failed = results.find((result) => result.violated !== undefined);
  const states = results.reduce((sum, result) => sum + result.states, 0);

  if (failed === undefined) {
    console.log(`PASS [${variant}] configs=${results.length} states=${states}`);

    return null;
  }

  console.log(`FAIL [${variant}] ${failed.violated} is violated [config: ${failed.config}]`);
  console.log(`  shortest path (${failed.path.length} steps):`);

  for (const [index, action] of failed.path.entries()) {
    console.log(`    ${String(index + 1).padStart(2)}. ${action}`);
  }

  console.log(`  last state:\n${failed.last.replace(/^/gm, "    ")}`);

  return failed.violated;
};

const main = async () => {
  const [name, ...args] = process.argv.slice(2);
  const tools = { jar: await jarPath(), java: await javaPath() };

  if (name === "--env") {
    console.log(`export TLA2TOOLS=${tools.jar}\nexport JAVA=${tools.java}`);

    return;
  }

  const dir = join(here, name ?? "");

  if (name === undefined || !existsSync(join(dir, "model.json"))) {
    console.error("Usage: node verify/formal/tlc.mjs <model> [--variant <name> | --verify-variants | --list-variants] [--deep]");
    console.error("       node verify/formal/tlc.mjs --env");
    process.exitCode = 2;

    return;
  }

  const model = JSON.parse(readFileSync(join(dir, "model.json"), "utf8"));
  const scenarios = model.variants;
  const check = async (variant) => {
    const results = [];
    const { expected, config: first } = scenarios[variant];
    const workers = expected === null ? "auto" : "1";
    const configs = model.configs.filter(({ deep }) => !deep || args.includes("--deep"));

    if (first !== undefined && !configs.some(({ name }) => name === first)) {
      throw new Error(`Variant "${variant}" names config "${first}", which ${model.module} does not run.`);
    }

    // A broken variant runs on one worker, so trying the config that catches it first saves running the others in full.
    for (const config of configs.toSorted((left, right) => Number(right.name === first) - Number(left.name === first))) {
      const result = await tlc(tools, dir, model, config, variant, workers);

      results.push(result);

      if (result.broken || result.violated !== undefined) {
        break;
      }
    }

    return results;
  };

  if (args.includes("--list-variants")) {
    for (const [variant, { description, expected }] of Object.entries(scenarios)) {
      console.log(`${variant} (expected: ${expected ?? "PASS"}): ${description}`);
    }

    return;
  }

  if (args.includes("--verify-variants")) {
    const names = Object.keys(scenarios);
    const passing = names.filter((variant) => scenarios[variant].expected === null);
    const failing = names.filter((variant) => scenarios[variant].expected !== null);
    const results = new Map();

    for (const variant of passing) {
      results.set(variant, await check(variant));
    }

    for (const [index, result] of (
      await pooled(failing.map((variant) => () => check(variant)))
    ).entries()) {
      results.set(failing[index], result);
    }

    let matched = true;

    for (const variant of names) {
      const { expected } = scenarios[variant];
      const actual = report(variant, results.get(variant));

      console.log(
        actual === expected
          ? `  OK: ${expected === null ? "holds" : `caught as ${expected}`}`
          : `  MISMATCH: expected ${expected ?? "PASS"}, got ${actual ?? "PASS"}`,
      );
      matched &&= actual === expected;
    }

    process.exitCode = matched ? 0 : 1;

    return;
  }

  const variant = args.includes("--variant") ? args[args.indexOf("--variant") + 1] : "baseline";

  if (!Object.hasOwn(scenarios, variant ?? "")) {
    console.error(`Unknown variant "${variant}". Available: ${Object.keys(scenarios).join(", ")}`);
    process.exitCode = 2;

    return;
  }

  process.exitCode = report(variant, await check(variant)) === null ? 0 : 1;
};

await main();
