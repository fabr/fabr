/*
 * Copyright (c) 2026 Nathan Keynes <nkeynes@deadcoderemoval.net>
 *
 * This file is part of Fabr.
 *
 * Fabr is free software: you can redistribute it and/or modify it under the
 * terms of the GNU General Public License as published by the Free Software
 * Foundation, either version 3 of the License, or (at your option) any later
 * version.
 *
 * Fabr is distributed in the hope that it will be useful, but WITHOUT ANY
 * WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS
 * FOR A PARTICULAR PURPOSE. See the GNU General Public License for more
 * details.
 *
 * You should have received a copy of the GNU General Public License along with
 * Fabr. If not, see <https://www.gnu.org/licenses/>.
 */

/*
 * PnP tables staged on disk, and the queries to ask of a resolver over each,
 * for the tests comparing fabr's PnpResolver with another implementation of
 * it: Yarn's own runtime (PnPCompatibility.test.ts) and the Go port in
 * packages/pnp-go (GoConformance.test.ts).
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  FileSet,
  IFile,
  MemoryFile,
  PACKAGE_RESOLUTION_PROVENANCE,
  PackageFileSet,
  TREE_MOUNT,
  dependenciesOn,
} from "@fabr-build/core";
import { type ISelfPackage, pnpManifestOf } from "@fabr-build/js";
import {
  type IPnpSerializedState,
  type PackageLocator,
  type PnpDependencyTarget,
  PnpResolver,
  type ResolveRequestOptions,
  resolveVirtual,
} from "@fabr-build/js-tools";

/** One query of a resolver: the method asked and its arguments. */
export interface IQuery {
  readonly api: string;
  readonly args: unknown[];
}

/** One query's outcome, comparable across implementations. */
export type Outcome = { value: unknown } | { error: string };

/** @return what `ask` answers, normalized, or the code of what it threw:
 * `pnpCode`, else `code`, else `Error`. */
export function outcome(ask: () => unknown): Outcome {
  try {
    return { value: normalize(ask()) };
  } catch (err: unknown) {
    const failure = err as { pnpCode?: string; code?: string };
    return { error: failure.pnpCode ?? failure.code ?? "Error" };
  }
}

/** @return `value` with Maps and Sets as sorted arrays and object keys sorted,
 * so deep equality compares contents; `undefined` as `null`. */
export function normalize(value: unknown): unknown {
  if (value === undefined) {
    return null;
  }
  if (value instanceof Map) {
    return [...value].map(([key, entry]) => [key, normalize(entry)]).sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1));
  }
  if (value instanceof Set) {
    return [...value].sort();
  }
  if (Array.isArray(value)) {
    return value.map(normalize);
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, entry]) => [key, normalize(entry)])
    );
  }
  return value;
}

/** A table to stage, by name: `stage` writes its files under the workspace
 * root it is given and returns the table. */
export interface IScenario {
  readonly name: string;
  stage(root: string): IPnpSerializedState;
}

/** Make a fresh workspace, by its real path (answers are compared as strings,
 * so a symlinked tmpdir would differ in spelling only): a step's working
 * directory, `<dir>/work`, in a directory of its own for the tree pool beside
 * it. Remove `path.dirname` of it when done. */
export function makeWorkspace(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fabr-pnp-")));
  const root = path.join(dir, "work");
  fs.mkdirSync(root);
  return root;
}

/** @return the real path of the workspace `root`'s tree pool, with a trailing
 * separator, where the pool is a link; otherwise undefined. */
export function poolRealpath(root: string): string | undefined {
  const pool = path.join(root, TREE_MOUNT);
  const real = fs.existsSync(pool) ? fs.realpathSync(pool) : undefined;
  return real === undefined || real === pool ? undefined : real + path.sep;
}

/** The files a fixture package carries, with its own manifest fields. */
function packageFiles(name: string, version: string, fields: Record<string, unknown> = {}): Map<string, string> {
  return new Map([
    ["package.json", JSON.stringify({ name, version, ...fields })],
    ["index.js", `module.exports = ${JSON.stringify(`${name}@${version}`)};\n`],
    ["lib/a.js", "module.exports = 'a';\n"],
    ["lib/b.json", "{}\n"],
    ["lib/deep/x.js", "module.exports = 'x';\n"],
    ["sub/index.js", "module.exports = 'sub';\n"],
    ["_partial.scss", "a { b: c }\n"],
    ["features/f.js", "module.exports = 'f';\n"],
  ]);
}

/** Write files at a (possibly virtual) location's physical directory. */
function writeAt(root: string, location: string, files: Map<string, string>): void {
  const directory = resolveVirtual(path.join(root, location));
  for (const [name, content] of files) {
    fs.mkdirSync(path.dirname(path.join(directory, name)), { recursive: true });
    fs.writeFileSync(path.join(directory, name), content);
  }
}

/** A hand-written row: `[name, reference, location, deps, flags]`. */
export type Row = [
  string | null,
  string | null,
  string,
  Array<[string, PnpDependencyTarget]>,
  Partial<{ soft: boolean; discard: boolean; peers: string[] }>?,
];

/** Stage a hand-written table, each HARD row with its fixture files. */
export function handWritten(
  root: string,
  rows: Row[],
  extra: Partial<Pick<IPnpSerializedState, "fallbackPool" | "fallbackExclusionList" | "enableTopLevelFallback">> = {},
  fields: Map<string, Record<string, unknown>> = new Map()
): IPnpSerializedState {
  const registry = new Map<string | null, Array<[string | null, IPnpSerializedState["packageRegistryData"][0][1][0][1]]>>();
  for (const [name, reference, location, dependencies, flags] of rows) {
    const held = registry.get(name) ?? [];
    registry.set(name, held);
    held.push([
      reference,
      {
        packageLocation: location,
        packageDependencies: dependencies,
        linkType: flags?.soft === true || name === null ? "SOFT" : "HARD",
        ...(flags?.discard === true ? { discardFromLookup: true } : {}),
        ...(flags?.peers ? { packagePeers: flags.peers } : {}),
      },
    ]);
    if (name !== null && flags?.soft !== true) {
      writeAt(root, location, packageFiles(name, "1.0.0", fields.get(`${name}#${reference}`) ?? {}));
    }
  }
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "src", "a.js"), "");
  return {
    __info: [],
    dependencyTreeRoots: [],
    enableTopLevelFallback: extra.enableTopLevelFallback ?? true,
    ignorePatternData: null,
    fallbackExclusionList: extra.fallbackExclusionList ?? [],
    fallbackPool: extra.fallbackPool ?? [],
    packageRegistryData: [...registry],
  };
}

/** Stage fabr's own table for a delivered graph: each content's physical tree
 * once, where its rows' locations resolve. */
export function generated(root: string, roots: FileSet[], self?: ISelfPackage, linkedPool = false): IPnpSerializedState {
  const manifest = pnpManifestOf(roots, self);
  if (linkedPool) {
    fs.mkdirSync(path.join(root, "store"));
    fs.symlinkSync(path.join(root, "store"), path.join(root, TREE_MOUNT));
  }
  for (const pkg of manifest.packages) {
    const files = new Map<string, string>();
    for (const [name, file] of pkg as FileSet) {
      files.set(name, ((file as MemoryFile).getBuffer().value as Buffer).toString("utf8"));
    }
    writeAt(root, manifest.mountOf(pkg), files);
  }
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "src", "a.js"), "");
  return manifest.state;
}

/** A delivered package with the fixture files. */
export function delivered(
  name: string,
  version: string,
  deps: PackageFileSet[] = [],
  fields: Record<string, unknown> = {}
): PackageFileSet {
  const files = new Map<string, IFile>([...packageFiles(name, version, fields)].map(([file, text]) => [file, MemoryFile.from(text)]));
  return new PackageFileSet(files, name, version, dependenciesOn(...deps)).withOrigin({ kind: PACKAGE_RESOLUTION_PROVENANCE });
}

/** `shared` at 1.0.0 requiring `dep`: one content, wired by its dependency. */
export function sharedOver(dep: PackageFileSet): PackageFileSet {
  return new PackageFileSet(new Map([...delivered("shared", "1.0.0")]), "shared", "1.0.0", dependenciesOn(dep)).withOrigin({
    kind: PACKAGE_RESOLUTION_PROVENANCE,
  });
}

/** Two packages over one content wired two ways. */
export function twoWirings(): { left: PackageFileSet; right: PackageFileSet } {
  return {
    left: delivered("left", "1.0.0", [sharedOver(delivered("dep", "1.0.0"))]),
    right: delivered("right", "1.0.0", [sharedOver(delivered("dep", "2.0.0"))]),
  };
}

/**
 * A small delivered graph from `seed`: a few names at a few versions, random
 * acyclic edges, the occasional alias, and one content wired two ways.
 */
function randomGraph(seed: number): PackageFileSet[] {
  let state = seed;
  const next = (bound: number): number => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state % bound;
  };
  const names = ["a", "b", "@s/c", "d", "e"];
  const built: PackageFileSet[] = [];
  for (let index = 0; index < 8; index++) {
    const name = names[next(names.length)];
    const version = `${1 + next(2)}.0.0`;
    const candidates = built.filter(pkg => pkg.packageName !== name);
    const deps: PackageFileSet[] = [];
    for (let edge = next(3); edge > 0 && candidates.length > 0; edge--) {
      const dep = candidates[next(candidates.length)];
      if (!deps.some(held => held.packageName === dep.packageName)) {
        deps.push(next(5) === 0 ? dep.withPackageName(`${dep.packageName.replace("@s/", "")}-alias`) : dep);
      }
    }
    const fields = next(3) === 0 ? { exports: { ".": "./index.js", "./lib/*": "./lib/*.js" } } : {};
    const exists = built.find(pkg => pkg.packageName === name && pkg.version === version);
    built.push(
      exists !== undefined
        ? new PackageFileSet(new Map([...exists]), name, version, dependenciesOn(...deps)).withOrigin({
            kind: PACKAGE_RESOLUTION_PROVENANCE,
          })
        : delivered(name, version, deps, fields)
    );
  }
  return built.slice(-3);
}

/** The exports/imports fixture's manifest fields, by `<name>#<reference>`. */
const MAP_FIELDS = new Map<string, Record<string, unknown>>([
  ["patterned#1", { exports: { ".": "./index.js", "./lib/*": "./lib/*.js", "./sub": null } }],
  ["conditional#1", { exports: { ".": { import: "./lib/a.js", require: "./index.js", default: "./index.js" } } }],
  ["styled#1", { exports: { ".": { sass: "./_partial.scss", default: "./index.js" }, "./package.json": "./package.json" } }],
  ["fallback#1", { exports: { ".": ["./nope.js", "./index.js"] } }],
  ["mixed#1", { exports: { ".": "./index.js", import: "./lib/a.js" } }],
  ["slashed#1", { exports: { "./features/": "./features/" } }],
  ["mains#1", { main: "./lib/a" }],
  ["importing#1", { imports: { "#internal": "./lib/a.js", "#dep": "dep" } }],
]);

/** Every scenario both comparisons run. */
export const SCENARIOS: IScenario[] = [
  {
    name: "hand-written: own bindings, aliases, peers and the fallback pool",
    stage: root =>
      handWritten(
        root,
        [
          [
            null,
            null,
            "./",
            [
              ["app", "1"],
              ["alias", ["real", "1"]],
              ["pooled", "1"],
            ],
          ],
          [
            "app",
            "1",
            "./pkgs/app/",
            [
              ["app", "1"],
              ["dep", "1"],
              ["peer", null],
              ["alias", ["real", "1"]],
            ],
          ],
          ["dep", "1", "./pkgs/dep/", [["dep", "1"]]],
          ["real", "1", "./pkgs/real/", [["real", "1"]]],
          ["pooled", "1", "./pkgs/pooled/", [["pooled", "1"]]],
          ["loner", "1", "./pkgs/loner/", [["loner", "1"]]],
          ["peer", "1", "./pkgs/peer/", [["peer", "1"]]],
        ],
        {
          fallbackPool: [
            ["pooled", "1"],
            ["peer", "1"],
          ],
          fallbackExclusionList: [["loner", ["1"]]],
        }
      ),
  },
  {
    name: "hand-written: the top-level fallback disabled",
    stage: root =>
      handWritten(
        root,
        [
          [
            null,
            null,
            "./",
            [
              ["app", "1"],
              ["dep", "1"],
            ],
          ],
          ["app", "1", "./pkgs/app/", [["app", "1"]]],
          ["dep", "1", "./pkgs/dep/", [["dep", "1"]]],
        ],
        { enableTopLevelFallback: false, fallbackPool: [["app", "1"]] }
      ),
  },
  {
    name: "hand-written: a workspace row sharing the top level's location",
    stage: root =>
      handWritten(root, [
        [null, null, "./", [["app", "1"]]],
        [
          "ws",
          "1",
          "./",
          [
            ["ws", "1"],
            ["extra", "1"],
          ],
        ],
        ["app", "1", "./pkgs/app/", [["app", "1"]]],
        ["extra", "1", "./pkgs/extra/", [["extra", "1"]]],
      ]),
  },
  {
    name: "hand-written: nested package locations, discarded rows and named soft rows",
    stage: root =>
      handWritten(root, [
        [
          null,
          null,
          "./",
          [
            ["outer", "1"],
            ["ws", "1"],
          ],
        ],
        [
          "outer",
          "1",
          "./pkgs/outer/",
          [
            ["outer", "1"],
            ["inner", "1"],
          ],
        ],
        ["inner", "1", "./pkgs/outer/lib/inner/", [["inner", "1"]]],
        ["hidden", "1", "./pkgs/hidden/", [["hidden", "1"]], { discard: true }],
        [
          "ws",
          "1",
          "./src/",
          [
            ["ws", "1"],
            ["outer", "1"],
          ],
          { soft: true },
        ],
      ]),
  },
  {
    name: "hand-written: exports and imports maps",
    stage: root => {
      const names = [...MAP_FIELDS.keys()].map(key => key.split("#")[0]);
      const state = handWritten(
        root,
        [
          [null, null, "./", names.map((name): [string, string] => [name, "1"])],
          ...names.map((name): Row => [
            name,
            "1",
            `./pkgs/${name}/`,
            [
              [name, "1"],
              ["dep", "1"],
            ],
          ]),
          ["dep", "1", "./pkgs/dep/", [["dep", "1"]]],
        ],
        {},
        MAP_FIELDS
      );
      /* A nested package.json scopes the files below it: `#internal` from
       * `lib/deep/x.js` is answered by `lib/`'s map, not the package root's. */
      fs.writeFileSync(
        path.join(root, "pkgs/importing/lib/package.json"),
        JSON.stringify({ imports: { "#internal": "./deep/x.js" } })
      );
      return state;
    },
  },
  {
    name: "generated: a graph with aliases and a self row",
    stage: root => {
      const real = delivered("stream-browserify", "3.0.0");
      const user = delivered("user", "1.0.0", [real.withPackageName("stream"), delivered("leaf", "1.0.0")]);
      return generated(root, [user, real], { name: "self-pkg", location: "./src/" });
    },
  },
  {
    name: "generated: one content wired two ways through its virtual locations",
    stage: root => {
      const { left, right } = twoWirings();
      return generated(root, [left, right]);
    },
  },
  {
    name: "generated: a linked tree pool, as fabr stages one",
    stage: root => {
      const { left, right } = twoWirings();
      return generated(root, [left, right], undefined, true);
    },
  },
  ...Array.from({ length: 12 }, (_, index): IScenario => ({
    name: `generated: seeded random graph ${index + 1}`,
    stage: root => generated(root, randomGraph(index + 1)),
  })),
];

/** What the queries over a table range over: its locations, the names it
 * mentions, its locators, and issuers at and below each location. */
interface ITableParts {
  locations: string[];
  names: string[];
  locators: PackageLocator[];
  issuers: string[];
}

/** @return the parts of `state`, staged at `root`, that queries range over. */
function partsOf(root: string, state: IPnpSerializedState): ITableParts {
  const locations = new Set<string>();
  const names = new Set<string>(["unknown-package", "@scope/unknown"]);
  const locators: PackageLocator[] = [{ name: null, reference: null }];
  for (const [name, references] of state.packageRegistryData) {
    if (name !== null) {
      names.add(name);
    }
    for (const [reference, info] of references) {
      locations.add(path.join(root, info.packageLocation));
      if (name !== null && reference !== null) {
        locators.push({ name, reference });
      }
      for (const [dependency] of info.packageDependencies) {
        names.add(dependency);
      }
    }
  }
  for (const [name] of state.fallbackPool) {
    names.add(name);
  }
  const issuers = [...locations].flatMap(location => [
    location,
    path.join(location, "index.js"),
    path.join(location, "lib", "deep", "x.js"),
  ]);
  issuers.push(path.join(root, "src", "a.js"), path.join(path.dirname(root), "outside", "x.js"));
  const real = poolRealpath(root);
  if (real !== undefined) {
    const pool = `${path.join(root, TREE_MOUNT)}/`;
    issuers.push(...issuers.filter(issuer => issuer.startsWith(pool)).map(issuer => real + issuer.slice(pool.length)));
  }
  return { locations: [...locations], names: [...names], locators, issuers };
}

/** @return the requests to resolve for `names`: each name with subpaths of
 * every kind, then paths, builtins and `#` imports. */
function requestsFor(names: string[]): string[] {
  const requests = names.flatMap(name => [
    name,
    `${name}/`,
    `${name}/lib/`,
    `${name}/lib/a`,
    `${name}/lib/a.js`,
    `${name}/sub`,
    `${name}/missing`,
    `${name}/package.json`,
  ]);
  requests.push("fs", "node:fs", "./lib/a", "../x", path.resolve("/abs/x"), "#internal", "#dep", "#missing");
  return requests;
}

/** Every query of Yarn's PnP API that `state`, staged at `root`, suggests. */
export function queriesFor(root: string, state: IPnpSerializedState): IQuery[] {
  const { locations, names, locators, issuers } = partsOf(root, state);
  const requests = requestsFor(names);
  const requestOptions: ResolveRequestOptions[] = [
    {},
    { considerBuiltins: false },
    { conditions: new Set(["import"]) },
    { conditions: new Set(["sass", "style"]), extensions: [] },
    { extensions: [".js"] },
  ];
  const queries: IQuery[] = [
    { api: "getDependencyTreeRoots", args: [] },
    { api: "getAllLocators", args: [] },
    ...locators.map(locator => ({ api: "getPackageInformation", args: [locator] })),
    { api: "getPackageInformation", args: [{ name: "unknown-package", reference: "nothing" }] },
    ...issuers.map(issuer => ({ api: "findPackageLocator", args: [issuer] })),
    ...issuers.map(issuer => ({ api: "resolveVirtual", args: [issuer] })),
  ];
  for (const issuer of issuers) {
    for (const request of requests) {
      if (!request.startsWith("#")) {
        queries.push({ api: "resolveToUnqualified", args: [request, issuer] });
        queries.push({ api: "resolveToUnqualified", args: [request, issuer, { considerBuiltins: false }] });
      }
      for (const options of requestOptions) {
        queries.push({ api: "resolveRequest", args: [request, issuer, options] });
      }
    }
  }
  for (const location of locations) {
    for (const suffix of ["", "index", "index.js", "lib/a", "sub", "missing"]) {
      queries.push({ api: "resolveUnqualified", args: [path.join(location, suffix)] });
      queries.push({ api: "resolveUnqualified", args: [path.join(location, suffix), { extensions: [".json"] }] });
    }
  }
  return queries;
}

/**
 * Every query of fabr's own resolver API (PnpResolver's methods beyond Yarn's)
 * that `state`, staged at `root`, suggests, in an order that makes the
 * lookups the recording queries at the end (`edges`, `readSetOf`) read back.
 */
export function fabrQueriesFor(root: string, state: IPnpSerializedState): IQuery[] {
  const { names, issuers, locators } = partsOf(root, state);
  const requests = requestsFor(names);
  const queries: IQuery[] = [{ api: "treeRoots", args: [] }];
  for (const issuer of issuers) {
    queries.push({ api: "packageOf", args: [issuer] });
    queries.push({ api: "instanceNameOf", args: [issuer] });
    queries.push({ api: "pathNameOf", args: [issuer] });
    for (const name of names) {
      queries.push({ api: "locationOf", args: [name, issuer] });
      queries.push({ api: "sourceLocationOf", args: [name, issuer] });
      queries.push({ api: "hasExportsMap", args: [name, issuer] });
    }
    for (const request of requests) {
      queries.push({ api: "resolveAll", args: [request, issuer] });
      queries.push({ api: "resolveAll", args: [request, issuer, new Set(["import", "types"])] });
      queries.push({ api: "failedLookupOf", args: [request, issuer] });
    }
  }
  for (const { name, reference } of locators) {
    queries.push({ api: "routeOf", args: [name === null ? "" : `${name}#${reference}`] });
  }
  queries.push({ api: "routeOf", args: ["unknown-package#nothing"] });
  queries.push({ api: "edges", args: [] });
  queries.push({ api: "manifestsConsulted", args: [] });
  queries.push({ api: "readSetOf", args: [issuers] });
  return queries;
}

/** @return `resolver`'s answer to `query`, as {@link outcome} makes it. */
export function ask(resolver: PnpResolver, query: IQuery): Outcome {
  if (query.api === "treeRoots") {
    return outcome(() => resolver.treeRoots);
  }
  return outcome(() => (resolver as unknown as Record<string, (...args: unknown[]) => unknown>)[query.api](...query.args));
}
