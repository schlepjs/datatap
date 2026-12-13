import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";

const repoRoot = import.meta.dirname;
const byName = (left: string, right: string) => left.localeCompare(right);
const packagesDir = path.join(repoRoot, "packages");
const internalOnlyPackages = new Set(["@datatap/sql"]);
const forbiddenPublicEffectTypes =
  /\b(?:Effect|Layer|Scope|Stream|Deferred|Fiber|Ref|Semaphore|EffectConnection|EffectTransaction)\b/;
const forbiddenInternalModules = /"@datatap\/(?:core\/internal|rest\/internal|sql)"/;

interface PackageManifest {
  readonly name: string | undefined;
  readonly type: string | undefined;
  readonly sideEffects: boolean | undefined;
  readonly dependencies: ReadonlyArray<readonly [string, string]>;
  readonly exports: ReadonlyArray<readonly [string, unknown]>;
}

interface PackageLayoutEntry {
  readonly dir: string;
  readonly manifest: PackageManifest;
  readonly tsconfigExtends: string | undefined;
  readonly hasViteConfig: boolean;
}

interface ParsedDts {
  readonly declarations: ReadonlyMap<string, { readonly text: string; readonly exported: boolean }>;
  readonly imports: ReadonlyMap<string, { readonly target: string; readonly importedName: string }>;
  readonly reexports: ReadonlyMap<
    string,
    { readonly target: string; readonly importedName: string }
  >;
  readonly starReexports: ReadonlyArray<string>;
  readonly localExports: ReadonlyArray<string>;
}

const isPlainObject = (value: unknown): value is object =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const stringEntries = (value: unknown): ReadonlyArray<readonly [string, string]> => {
  if (!isPlainObject(value)) {
    return [];
  }

  return Object.entries(value).flatMap(([key, entry]) =>
    typeof entry === "string" ? [[key, entry] as const] : [],
  );
};

const exportEntries = (value: unknown): ReadonlyArray<readonly [string, unknown]> => {
  if (!isPlainObject(value)) {
    return [];
  }

  return Object.entries(value).map(([key, entry]) => [key, entry] as const);
};

const isSupportedExportTarget = (value: unknown): boolean =>
  (typeof value === "string" && value.length > 0) || isPlainObject(value);

const readManifest = (filePath: string): PackageManifest => {
  const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));

  if (!isPlainObject(parsed)) {
    throw new Error(`Expected JSON object in ${filePath}`);
  }

  const entries = new Map<string, unknown>(Object.entries(parsed));
  const name = entries.get("name");
  const type = entries.get("type");
  const sideEffects = entries.get("sideEffects");

  return {
    name: typeof name === "string" ? name : undefined,
    type: typeof type === "string" ? type : undefined,
    sideEffects: typeof sideEffects === "boolean" ? sideEffects : undefined,
    dependencies: stringEntries(entries.get("dependencies")),
    exports: exportEntries(entries.get("exports")),
  };
};

const readTsconfigExtends = (filePath: string): string | undefined => {
  const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));

  if (!isPlainObject(parsed)) {
    return undefined;
  }

  const value = new Map<string, unknown>(Object.entries(parsed)).get("extends");

  return typeof value === "string" ? value : undefined;
};

const findManifestViolations = (
  umbrella: PackageManifest,
  packages: ReadonlyArray<PackageLayoutEntry>,
): ReadonlyArray<string> => {
  const umbrellaDeps = new Map(umbrella.dependencies);
  const umbrellaExports = new Map(umbrella.exports);
  const violations: Array<string> = [];

  for (const { dir, manifest, tsconfigExtends, hasViteConfig } of packages) {
    const pkgExports = new Map(manifest.exports);

    if (manifest.type !== "module") {
      violations.push(`${dir}: type must be "module"`);
    }

    if (manifest.sideEffects !== false) {
      violations.push(`${dir}: sideEffects must be false`);
    }

    if (pkgExports.get(".") !== "./src/index.ts") {
      violations.push(`${dir}: exports["."] must be "./src/index.ts"`);
    }

    for (const [subpath, target] of manifest.exports) {
      if (!isSupportedExportTarget(target)) {
        violations.push(`${dir}: exports["${subpath}"] has unsupported target shape`);
      }
    }

    if (tsconfigExtends !== "../../tsconfig.base.json") {
      violations.push(`${dir}: tsconfig.json must extend "../../tsconfig.base.json"`);
    }

    if (!hasViteConfig) {
      violations.push(`${dir}: missing vite.config.ts`);
    }

    if (dir === "datatap") {
      continue;
    }

    if (manifest.name === undefined) {
      violations.push(`${dir}: missing package name`);
      continue;
    }

    if (internalOnlyPackages.has(manifest.name)) {
      if (umbrellaDeps.has(manifest.name)) {
        violations.push(`datatap must not depend on internal package ${manifest.name}`);
      }

      if (umbrellaExports.has(`./${dir}`)) {
        violations.push(`datatap must not export internal package ./${dir}`);
      }

      continue;
    }

    if (!umbrellaDeps.has(manifest.name)) {
      violations.push(`datatap must depend on public package ${manifest.name}`);
    }

    for (const subpath of pkgExports.keys()) {
      if (subpath === "./package.json" || subpath === "./internal") {
        continue;
      }

      const expected =
        dir === "core" && subpath === "."
          ? "."
          : subpath === "."
            ? `./${dir}`
            : `./${dir}/${subpath.slice(2)}`;

      if (!umbrellaExports.has(expected)) {
        violations.push(
          `datatap missing umbrella export "${expected}" for ${manifest.name} (${subpath})`,
        );
      }
    }
  }

  if (umbrellaExports.has("./internal")) {
    violations.push('datatap must not export "./internal"');
  }

  if (umbrellaExports.has("./sql")) {
    violations.push('datatap must not export "./sql"');
  }

  return violations;
};

const parseNamedSpecifiers = (
  raw: string,
): ReadonlyArray<{ readonly imported: string; readonly local: string }> =>
  raw
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .map((part) => part.replace(/^type\s+/, ""))
    .map((part) => {
      const [importedPart, localPart] = part.split(/\s+as\s+/);
      const imported = importedPart?.trim() ?? "";
      const local = localPart?.trim() ?? imported;

      return { imported, local };
    })
    .filter(({ imported, local }) => imported.length > 0 && local.length > 0);

const parseDts = (source: string): ParsedDts => {
  const declarations = new Map<string, { readonly text: string; readonly exported: boolean }>();
  const imports = new Map<string, { readonly target: string; readonly importedName: string }>();
  const reexports = new Map<string, { readonly target: string; readonly importedName: string }>();
  const starReexports: Array<string> = [];
  const localExports: Array<string> = [];

  for (const match of source.matchAll(/^import\s+(?:type\s+)?\{([^}]+)\}\s+from\s+"([^"]+)";/gm)) {
    const rawNames = match[1];
    const target = match[2];

    if (rawNames === undefined || target === undefined) {
      continue;
    }

    for (const { imported, local } of parseNamedSpecifiers(rawNames)) {
      imports.set(local, { target, importedName: imported });
    }
  }

  for (const match of source.matchAll(
    /^import\s+(?:type\s+)?\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s+"([^"]+)";/gm,
  )) {
    const local = match[1];
    const target = match[2];

    if (local !== undefined && target !== undefined) {
      imports.set(local, { target, importedName: "*" });
    }
  }

  for (const match of source.matchAll(/^export\s+(?:type\s+)?\{([^}]+)\}\s+from\s+"([^"]+)";/gm)) {
    const rawNames = match[1];
    const target = match[2];

    if (rawNames === undefined || target === undefined) {
      continue;
    }

    for (const { imported, local } of parseNamedSpecifiers(rawNames)) {
      reexports.set(local, { target, importedName: imported });
    }
  }

  for (const match of source.matchAll(/^export\s+(?:type\s+)?\*\s+from\s+"([^"]+)";/gm)) {
    const target = match[1];

    if (target !== undefined) {
      starReexports.push(target);
    }
  }

  for (const match of source.matchAll(/^export\s+(?:type\s+)?\{([^}]+)\};/gm)) {
    const rawNames = match[1];

    if (rawNames === undefined) {
      continue;
    }

    for (const { imported } of parseNamedSpecifiers(rawNames)) {
      localExports.push(imported);
    }
  }

  const topLevelStarts = Array.from(
    source.matchAll(
      /^(?:export|declare|import|type|interface|const|function|class|enum|namespace)\b/gm,
    ),
    (match) => match.index,
  );
  const declHeader =
    /^(export\s+)?(?:declare\s+)?(?:const|function|class|interface|type|enum|namespace)\s+([A-Za-z_$][\w$]*)\b/;

  for (const [index, start] of topLevelStarts.entries()) {
    const end = topLevelStarts[index + 1] ?? source.length;
    const block = source.slice(start, end);
    const header = declHeader.exec(block);

    if (header === null) {
      continue;
    }

    const exported = header[1] !== undefined;
    const name = header[2];

    if (name === undefined) {
      continue;
    }

    const existing = declarations.get(name);
    declarations.set(name, {
      text: existing === undefined ? block : `${existing.text}\n${block}`,
      exported: (existing?.exported ?? false) || exported,
    });
  }

  return { declarations, imports, reexports, starReexports, localExports };
};

const resolveRelativeDts = (fromFile: string, specifier: string): string =>
  path.resolve(path.dirname(fromFile), specifier.replace(/\.(?:[cm]?ts|[cm]?js)$/, ".d.ts"));

const isInternalSpecifier = (specifier: string): boolean =>
  specifier === "@datatap/core/internal" || specifier === "@datatap/sql";

const isEffectSpecifier = (specifier: string): boolean =>
  specifier === "effect" || specifier.startsWith("effect/");

const readDtsFromDisk = (filePath: string): string | undefined =>
  existsSync(filePath) ? readFileSync(filePath, "utf8") : undefined;

const findEffectLeaksInDtsGraph = (
  readDts: (filePath: string) => string | undefined,
  entryPath: string,
  entryLabel: string,
): ReadonlyArray<string> => {
  const parsedCache = new Map<string, ParsedDts | undefined>();
  const leaks: Array<string> = [];
  const visitedSymbols = new Set<string>();
  const visitedStarFiles = new Set<string>();
  const queue: Array<{
    readonly filePath: string;
    readonly symbolName: string;
    readonly trail: string;
  }> = [];

  const getParsed = (filePath: string): ParsedDts | undefined => {
    if (parsedCache.has(filePath)) {
      return parsedCache.get(filePath);
    }

    const raw = readDts(filePath);
    const parsed = raw === undefined ? undefined : parseDts(raw);
    parsedCache.set(filePath, parsed);

    return parsed;
  };

  const enqueueAllExportsOf = (filePath: string, trail: string): void => {
    if (visitedStarFiles.has(filePath)) {
      return;
    }

    visitedStarFiles.add(filePath);
    const parsed = getParsed(filePath);

    if (parsed === undefined) {
      leaks.push(`${trail} -> missing declaration file ${filePath}`);
      return;
    }

    for (const [name, decl] of parsed.declarations) {
      if (decl.exported) {
        queue.push({ filePath, symbolName: name, trail: `${trail} -> ${name}` });
      }
    }

    for (const name of parsed.localExports) {
      queue.push({ filePath, symbolName: name, trail: `${trail} -> ${name}` });
    }

    for (const name of parsed.reexports.keys()) {
      queue.push({ filePath, symbolName: name, trail: `${trail} -> ${name}` });
    }

    for (const target of parsed.starReexports) {
      if (isInternalSpecifier(target) || isEffectSpecifier(target)) {
        leaks.push(`${trail} -> forbidden star re-export from "${target}"`);
        continue;
      }

      if (target.startsWith(".")) {
        enqueueAllExportsOf(resolveRelativeDts(filePath, target), `${trail} -> *(${target})`);
      }
    }
  };

  enqueueAllExportsOf(entryPath, entryLabel);

  while (queue.length > 0) {
    const item = queue.shift();

    if (item === undefined) {
      continue;
    }

    const visitKey = `${item.filePath}#${item.symbolName}`;

    if (visitedSymbols.has(visitKey)) {
      continue;
    }

    visitedSymbols.add(visitKey);
    const parsed = getParsed(item.filePath);

    if (parsed === undefined) {
      leaks.push(`${item.trail} -> missing declaration file ${item.filePath}`);
      continue;
    }

    const reexport = parsed.reexports.get(item.symbolName);

    if (reexport !== undefined) {
      if (isInternalSpecifier(reexport.target)) {
        leaks.push(`${item.trail} re-exports internal module "${reexport.target}"`);
      } else if (
        isEffectSpecifier(reexport.target) &&
        forbiddenPublicEffectTypes.test(reexport.importedName)
      ) {
        leaks.push(
          `${item.trail} re-exports Effect type "${reexport.importedName}" from "${reexport.target}"`,
        );
      } else if (reexport.target.startsWith(".")) {
        queue.push({
          filePath: resolveRelativeDts(item.filePath, reexport.target),
          symbolName: reexport.importedName,
          trail: `${item.trail} (${reexport.target})`,
        });
      }

      continue;
    }

    const decl = parsed.declarations.get(item.symbolName);

    if (decl === undefined) {
      for (const target of parsed.starReexports) {
        if (target.startsWith(".")) {
          queue.push({
            filePath: resolveRelativeDts(item.filePath, target),
            symbolName: item.symbolName,
            trail: `${item.trail} (${target})`,
          });
        }
      }

      continue;
    }

    if (forbiddenPublicEffectTypes.test(decl.text) || forbiddenInternalModules.test(decl.text)) {
      leaks.push(`${item.trail} leaks Effect or internal runtime type`);
    }

    const referencedIds = new Set(decl.text.match(/[A-Za-z_$][\w$]*/g) ?? []);

    for (const id of referencedIds) {
      if (id === item.symbolName) {
        continue;
      }

      if (parsed.declarations.has(id)) {
        queue.push({
          filePath: item.filePath,
          symbolName: id,
          trail: `${item.trail} -> ${id}`,
        });
        continue;
      }

      const imported = parsed.imports.get(id);

      if (imported === undefined) {
        continue;
      }

      if (isInternalSpecifier(imported.target)) {
        leaks.push(`${item.trail} -> ${id} imports internal module "${imported.target}"`);
      } else if (
        isEffectSpecifier(imported.target) &&
        (imported.importedName === "*" || forbiddenPublicEffectTypes.test(imported.importedName))
      ) {
        leaks.push(
          `${item.trail} -> ${id} imports Effect type "${imported.importedName}" from "${imported.target}"`,
        );
      } else if (imported.target.startsWith(".")) {
        const targetPath = resolveRelativeDts(item.filePath, imported.target);

        if (imported.importedName === "*") {
          enqueueAllExportsOf(targetPath, `${item.trail} -> ${id}`);
        } else {
          queue.push({
            filePath: targetPath,
            symbolName: imported.importedName,
            trail: `${item.trail} -> ${imported.importedName} (${imported.target})`,
          });
        }
      }
    }
  }

  return leaks;
};

const findStalePatches = (root: string, patchDir: string): ReadonlyArray<string> =>
  readdirSync(path.join(root, patchDir))
    .filter((file) => file.endsWith(".patch"))
    .sort()
    .flatMap((file) => {
      const patchPath = path.join(root, patchDir, file);

      try {
        execFileSync("git", ["apply", "--check", patchPath], { cwd: root, stdio: "pipe" });

        return [];
      } catch {
        const targets = Array.from(
          readFileSync(patchPath, "utf8").matchAll(/^\+\+\+ b\/(.+)$/gm),
          (match) => match[1],
        ).join(", ");

        return [
          `${patchDir}/${file} no longer applies to ${targets}. Regenerate it against the current source.`,
        ];
      }
    });

const patchRemoving = (line: string) =>
  [
    "description: removes one line",
    "--- a/source.ts",
    "+++ b/source.ts",
    "@@ -1,2 +1,1 @@",
    " const kept = 1;",
    `-${line}`,
    "",
  ].join("\n");

const ForbiddenEffectTypeName = Schema.Literals([
  "Effect",
  "Layer",
  "Scope",
  "Stream",
  "Deferred",
  "Fiber",
  "Ref",
  "Semaphore",
  "EffectConnection",
  "EffectTransaction",
]);

const SubpathName = Schema.String.check(Schema.isPattern(/^[a-z]{2,10}$/));

const ChainDepth = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4 }));

describe("workspace architecture contracts", () => {
  it("enforces package layout and umbrella re-export completeness", () => {
    const umbrella = readManifest(path.join(packagesDir, "datatap/package.json"));
    const packageDirs = readdirSync(packagesDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    const packages: ReadonlyArray<PackageLayoutEntry> = packageDirs.map((dir) => ({
      dir,
      manifest: readManifest(path.join(packagesDir, dir, "package.json")),
      tsconfigExtends: readTsconfigExtends(path.join(packagesDir, dir, "tsconfig.json")),
      hasViteConfig: existsSync(path.join(packagesDir, dir, "vite.config.ts")),
    }));

    expect(findManifestViolations(umbrella, packages)).toStrictEqual([]);
  });

  it("keeps an example that imports every umbrella subpath", () => {
    const umbrella = readManifest(path.join(packagesDir, "datatap/package.json"));
    const examplesDir = path.join(repoRoot, "examples");
    const examples = readdirSync(examplesDir)
      .filter((file) => file.endsWith(".ts"))
      .map((file) => readFileSync(path.join(examplesDir, file), "utf8"))
      .join("\n");
    const missing = umbrella.exports
      .map(([subpath]) => subpath.replace(/^\.\/?/, ""))
      .filter((subpath) => subpath !== "" && subpath !== "package.json")
      .filter((subpath) => !examples.includes(`from "datatap/${subpath}"`))
      .map((subpath) => `add an examples/*.ts program that imports "datatap/${subpath}"`);

    expect(missing).toStrictEqual([]);
  });

  it.prop(
    "detects missing umbrella exports even when a package uses conditional object exports",
    [SubpathName, SubpathName, Schema.Literals(["import-only", "types-and-import", "string"])],
    ([pkgDir, subpath, shape]) => {
      const target =
        shape === "string"
          ? `./src/${subpath}.ts`
          : shape === "import-only"
            ? { import: `./src/${subpath}.ts` }
            : { types: `./src/${subpath}.d.ts`, import: `./src/${subpath}.ts` };
      const pkgManifest: PackageManifest = {
        name: `@datatap/${pkgDir}`,
        type: "module",
        sideEffects: false,
        dependencies: [],
        exports: [
          [".", "./src/index.ts"],
          [`./${subpath}`, target],
        ],
      };
      const baseUmbrella: PackageManifest = {
        name: "datatap",
        type: "module",
        sideEffects: false,
        dependencies: [[`@datatap/${pkgDir}`, "workspace:*"]],
        exports: [
          [".", "./src/index.ts"],
          [`./${pkgDir}`, `./src/${pkgDir}.ts`],
        ],
      };
      const completeUmbrella: PackageManifest = {
        ...baseUmbrella,
        exports: [
          ...baseUmbrella.exports,
          [`./${pkgDir}/${subpath}`, `./src/${pkgDir}-${subpath}.ts`],
        ],
      };
      const entry: PackageLayoutEntry = {
        dir: pkgDir,
        manifest: pkgManifest,
        tsconfigExtends: "../../tsconfig.base.json",
        hasViteConfig: true,
      };

      const missingViolations = findManifestViolations(baseUmbrella, [entry]);

      expect(
        missingViolations.some((message) =>
          message.includes(`missing umbrella export "./${pkgDir}/${subpath}"`),
        ),
      ).toBe(true);
      expect(findManifestViolations(completeUmbrella, [entry])).toStrictEqual([]);
    },
  );

  describe("public declaration surface", () => {
    const publicEntries: ReadonlyArray<{ readonly pkg: string; readonly entry: string }> = [
      { pkg: "core", entry: "src/index.d.ts" },
      { pkg: "rest", entry: "src/index.d.ts" },
      { pkg: "graphql", entry: "src/index.d.ts" },
      { pkg: "sqlite", entry: "src/index.d.ts" },
      { pkg: "postgres", entry: "src/index.d.ts" },
      { pkg: "mysql", entry: "src/index.d.ts" },
      { pkg: "duckdb", entry: "src/index.d.ts" },
      { pkg: "clickhouse", entry: "src/index.d.ts" },
      { pkg: "redis", entry: "src/index.d.ts" },
      { pkg: "filesystem", entry: "src/index.d.ts" },
      { pkg: "filesystem", entry: "src/s3.d.ts" },
    ];
    let outRoot = "";

    beforeAll(() => {
      outRoot = mkdtempSync(path.join(tmpdir(), "datatap-dts-contract-"));
      const tscBin = path.join(repoRoot, "node_modules/.bin/tsc");
      const uniquePkgs = Array.from(new Set(publicEntries.map(({ pkg }) => pkg)));

      for (const pkg of uniquePkgs) {
        execFileSync(
          tscBin,
          [
            "--project",
            path.join(packagesDir, pkg, "tsconfig.json"),
            "--noEmit",
            "false",
            "--declaration",
            "--emitDeclarationOnly",
            "--outDir",
            path.join(outRoot, pkg),
          ],
          { cwd: repoRoot, stdio: "pipe" },
        );
      }
    });

    afterAll(() => {
      if (outRoot.length > 0) {
        rmSync(outRoot, { recursive: true, force: true });
      }
    });

    it("keeps Effect runtime types out of emitted public declarations and referenced helper types", () => {
      const leaks = publicEntries.flatMap(({ pkg, entry }) =>
        findEffectLeaksInDtsGraph(
          readDtsFromDisk,
          path.join(outRoot, pkg, entry),
          `${pkg}/${entry}`,
        ),
      );

      expect(leaks).toStrictEqual([]);
    });

    it.prop(
      "detects indirect Effect type leaks through private helper chains of any depth",
      [ForbiddenEffectTypeName, ChainDepth],
      ([effectType, depth]) => {
        const helpers: Array<string> = [];

        for (let step = 1; step < depth; step += 1) {
          helpers.push(`type Helper${step} = Helper${step + 1};`);
        }

        helpers.push(`type Helper${depth} = { readonly leaked: ${effectType}<string> };`);
        const files = new Map<string, string>([
          ["/virtual/index.d.ts", 'export type { PublicApi } from "./types.ts";'],
          [
            "/virtual/types.d.ts",
            [...helpers, "export interface PublicApi { readonly inner: Helper1; }"].join("\n"),
          ],
        ]);
        const leaks = findEffectLeaksInDtsGraph(
          (filePath) => files.get(filePath),
          "/virtual/index.d.ts",
          "virtual/index.d.ts",
        );

        expect(leaks.length).toBeGreaterThan(0);
      },
    );

    it.prop(
      "detects indirect Effect leaks across files even when aliased on import",
      [ForbiddenEffectTypeName],
      ([effectType]) => {
        const files = new Map<string, string>([
          ["/virtual/index.d.ts", 'export type { PublicApi } from "./public.ts";'],
          [
            "/virtual/public.d.ts",
            [
              'import type { RequestShape } from "./private.ts";',
              "export interface PublicApi { readonly shape: RequestShape; }",
            ].join("\n"),
          ],
          [
            "/virtual/private.d.ts",
            [
              `import type { ${effectType} as HiddenType } from "effect";`,
              "export type RequestShape = { readonly value: HiddenType<string> };",
            ].join("\n"),
          ],
        ]);
        const leaks = findEffectLeaksInDtsGraph(
          (filePath) => files.get(filePath),
          "/virtual/index.d.ts",
          "virtual/index.d.ts",
        );

        expect(leaks.length).toBeGreaterThan(0);
      },
    );

    it.prop(
      "ignores unreferenced sibling declarations while accepting clean helper chains",
      [ForbiddenEffectTypeName, ChainDepth],
      ([effectType, depth]) => {
        const helpers: Array<string> = [];

        for (let step = 1; step < depth; step += 1) {
          helpers.push(`type Clean${step} = Clean${step + 1};`);
        }

        helpers.push("type Clean" + String(depth) + " = { readonly id: string };");
        const files = new Map<string, string>([
          ["/virtual/index.d.ts", 'export type { PublicApi } from "./types.ts";'],
          [
            "/virtual/types.d.ts",
            [
              `type UnreferencedInternal = ${effectType}<string>;`,
              ...helpers,
              "export interface PublicApi { readonly ok: Clean1; }",
            ].join("\n"),
          ],
        ]);
        const leaks = findEffectLeaksInDtsGraph(
          (filePath) => files.get(filePath),
          "/virtual/index.d.ts",
          "virtual/index.d.ts",
        );

        expect(leaks).toStrictEqual([]);
      },
    );
  });

  describe("verify mutation patches", () => {
    let stale: ReadonlyArray<string> = [];
    let seeded: ReadonlyArray<string> = [];
    let seededRoot = "";

    beforeAll(() => {
      stale = findStalePatches(repoRoot, "verify/mutations");
      seededRoot = mkdtempSync(path.join(tmpdir(), "datatap-stale-patch-"));
      mkdirSync(path.join(seededRoot, "mutations"));
      writeFileSync(path.join(seededRoot, "source.ts"), "const kept = 1;\nconst removed = 2;\n");
      writeFileSync(
        path.join(seededRoot, "mutations/fresh.patch"),
        patchRemoving("const removed = 2;"),
      );
      writeFileSync(
        path.join(seededRoot, "mutations/stale.patch"),
        patchRemoving("const renamed = 2;"),
      );
      seeded = findStalePatches(seededRoot, "mutations");
    });

    afterAll(() => {
      if (seededRoot.length > 0) {
        rmSync(seededRoot, { recursive: true, force: true });
      }
    });

    it("all apply to the current source", () => {
      expect(stale).toStrictEqual([]);
    });

    it("are reported with the patch and the source file once the line they remove is gone", () => {
      expect(seeded).toStrictEqual([
        "mutations/stale.patch no longer applies to source.ts. Regenerate it against the current source.",
      ]);
    });
  });

  it("checks every formal model once in verify:formal and once across the CI shards", () => {
    const models = readdirSync(path.join(repoRoot, "verify/formal"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map(({ name }) => name)
      .toSorted(byName);
    const local = [
      ...readFileSync(path.join(repoRoot, "vite.config.ts"), "utf8").matchAll(
        /tlc\.mjs ([\w-]+) --verify-variants/g,
      ),
    ].map(([, name = ""]) => name);
    const sharded = [
      ...readFileSync(path.join(repoRoot, ".github/workflows/ci.yml"), "utf8").matchAll(
        /^\s+models: (.+)$/gm,
      ),
    ].flatMap(([, names = ""]) => names.trim().split(/\s+/));

    expect(local.toSorted(byName)).toStrictEqual(models);
    expect(sharded.toSorted(byName)).toStrictEqual(models);
  });

  it("keeps .agents/skills and .claude/skills symlinks valid and in sync", () => {
    const agentsSkillsDir = path.join(repoRoot, ".agents/skills");
    const claudeSkillsDir = path.join(repoRoot, ".claude/skills");
    const issues: Array<string> = [];

    const agentSkills = existsSync(agentsSkillsDir)
      ? readdirSync(agentsSkillsDir, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name)
          .sort()
      : [];

    for (const skill of agentSkills) {
      const linkPath = path.join(claudeSkillsDir, skill);

      if (!existsSync(linkPath) || !lstatSync(linkPath).isSymbolicLink()) {
        issues.push(`.claude/skills/${skill} must be a symlink to .agents/skills/${skill}`);
        continue;
      }

      if (realpathSync(linkPath) !== realpathSync(path.join(agentsSkillsDir, skill))) {
        issues.push(`.claude/skills/${skill} resolves to wrong target`);
      }
    }

    if (existsSync(claudeSkillsDir)) {
      for (const entry of readdirSync(claudeSkillsDir, { withFileTypes: true })) {
        const entryPath = path.join(claudeSkillsDir, entry.name);

        if (!existsSync(entryPath)) {
          issues.push(`.claude/skills/${entry.name} is a broken symlink`);
        }
      }
    }

    expect(issues).toStrictEqual([]);
  });
});
