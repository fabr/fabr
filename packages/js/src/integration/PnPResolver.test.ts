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

/* The resolver is @fabr-build/js-tools'. Most tables here are hand-written in
 * the generator's shape; the virtual-wiring cases build theirs with this
 * package's `pnpManifestOf`, so the writer and the reader are checked against
 * each other there: an integration test of the two packages, so it lives with
 * the plugin. */

import { expect } from "chai";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { FileSet, IFile, MemoryFile, PackageFileSet, dependenciesOn } from "@fabr-build/core";
import { pnpManifestOf, treeMountOf } from "../PnPManifest";
import {
  type ExportsValue,
  type IPnpPackageInfo,
  type IPnpSerializedState,
  PnpResolver,
  realpathKeepingVirtual,
  splitSpecifier,
  typesPackageName,
} from "@fabr-build/js-tools";

const ROOT = path.resolve("/workspace");

/** A manifest of the shape the generator emits, with the rows a test names. */
function manifest(
  rows: Array<[string, string, Record<string, string>]>,
  fallback: Record<string, string> = {},
  topLevel: Record<string, string> = {}
): IPnpSerializedState {
  return {
    __info: [],
    dependencyTreeRoots: [],
    enableTopLevelFallback: true,
    ignorePatternData: null,
    fallbackExclusionList: [],
    fallbackPool: Object.entries(fallback),
    packageRegistryData: [
      [null, [[null, { packageLocation: "./", packageDependencies: Object.entries(topLevel), linkType: "SOFT" }]]],
      ...rows.map(([name, reference, dependencies]): [string, Array<[string, IPnpPackageInfo]>] => [
        name,
        [
          [
            reference,
            {
              packageLocation: `./.fabr-tree/${reference}/`,
              packageDependencies: Object.entries(dependencies),
              linkType: "HARD" as const,
            },
          ],
        ],
      ]),
    ],
  };
}

describe("splitSpecifier", () => {
  it("splits a package name from its subpath, scoped names included", () => {
    expect(splitSpecifier("three")).to.deep.equal({ name: "three", subpath: "" });
    expect(splitSpecifier("three/examples/loader")).to.deep.equal({ name: "three", subpath: "examples/loader" });
    expect(splitSpecifier("@radix-ui/react-slot")).to.deep.equal({ name: "@radix-ui/react-slot", subpath: "" });
    expect(splitSpecifier("@radix-ui/react-slot/dist/x")).to.deep.equal({ name: "@radix-ui/react-slot", subpath: "dist/x" });
  });

  it("declines anything that is not a package reference", () => {
    /* Relative, rooted and subpath-import specifiers are the compiler's to
     * resolve against the filesystem — the table never sees them. */
    expect(splitSpecifier("./sibling")).to.equal(undefined);
    expect(splitSpecifier("../up")).to.equal(undefined);
    expect(splitSpecifier("/abs/path")).to.equal(undefined);
    expect(splitSpecifier("#internal")).to.equal(undefined);
  });
});

describe("typesPackageName", () => {
  it("names the sidecar in npm's mangled spelling", () => {
    expect(typesPackageName("three")).to.equal("@types/three");
    expect(typesPackageName("@babel/traverse")).to.equal("@types/babel__traverse");
  });
});

describe("PnpResolver", () => {
  it("answers a package with what its own row binds", () => {
    const resolver = new PnpResolver(
      manifest([
        ["postprocessing", "ref-pp", { postprocessing: "ref-pp", three: "ref-three" }],
        ["three", "ref-three", { three: "ref-three" }],
      ]),
      ROOT,
      []
    );
    const issuer = path.join(ROOT, ".fabr-tree/ref-pp/index.d.ts");
    expect(resolver.locationOf("three", issuer)).to.equal(path.join(ROOT, ".fabr-tree/ref-three"));
  });

  it("locates no package for a path its ignore pattern names, as Yarn's runtime does", () => {
    const state = {
      ...manifest([["three", "ref-three", { three: "ref-three" }]], {}, { three: "ref-three" }),
      ignorePatternData: "^\\.tools(/|$)",
    };
    const resolver = new PnpResolver(state, ROOT, []);
    expect(resolver.findPackageLocator(path.join(ROOT, ".tools/node_modules/x/index.js"))).to.equal(null);
    expect(resolver.findPackageLocator(path.join(ROOT, "build/index.js"))).to.deep.equal({ name: null, reference: null });
  });

  it("falls back to the declared surface for a name the issuer never declared", () => {
    /* The postprocessing/three case: a package's typings import a peer it did
     * not declare, whose types the CONSUMER declared. A tree forgave this
     * ambiently; the pool forgives it deliberately, and only within the surface
     * the consumer wrote down. */
    const resolver = new PnpResolver(
      manifest(
        [
          ["postprocessing", "ref-pp", { postprocessing: "ref-pp" }],
          ["@types/three", "ref-types", { "@types/three": "ref-types" }],
        ],
        { "@types/three": "ref-types" },
        { "@types/three": "ref-types" }
      ),
      ROOT,
      []
    );
    const issuer = path.join(ROOT, ".fabr-tree/ref-pp/index.d.ts");
    expect(resolver.locationOf("@types/three", issuer)).to.equal(path.join(ROOT, ".fabr-tree/ref-types"));
    /* With no pool, the same lookup finds nothing — the fallback is the whole
     * difference. */
    const strict = new PnpResolver(manifest([["postprocessing", "ref-pp", { postprocessing: "ref-pp" }]], {}, {}), ROOT, []);
    expect(strict.locationOf("@types/three", issuer)).to.equal(undefined);
  });

  it("treats a file under no package location as the compilation itself", () => {
    const resolver = new PnpResolver(manifest([["left-pad", "ref-lp", {}]], {}, { "left-pad": "ref-lp" }), ROOT, []);
    expect(resolver.locationOf("left-pad", path.join(ROOT, "src/index.ts"))).to.equal(path.join(ROOT, ".fabr-tree/ref-lp"));
  });

  it("gives an unsatisfied peer no binding, so it falls back like any undeclared name", () => {
    const state = manifest([["plugin", "ref-plugin", { plugin: "ref-plugin" }]], { react: "ref-react" }, {});
    state.packageRegistryData[1][1][0][1].packageDependencies.push(["react", null]);
    state.packageRegistryData.push([
      "react",
      [["ref-react", { packageLocation: "./.fabr-tree/ref-react/", packageDependencies: [], linkType: "HARD" }]],
    ]);
    const resolver = new PnpResolver(state, ROOT, []);
    expect(resolver.locationOf("react", path.join(ROOT, ".fabr-tree/ref-plugin/index.js"))).to.equal(
      path.join(ROOT, ".fabr-tree/ref-react")
    );
  });

  it("gives the pool to a delivered package and withholds it from the sources", () => {
    /* The split that decides where strictness pays. A DELIVERED package that
       imports what it never declared is npm's problem, not this build's — no
       amount of refusing fixes `reactcss`, and it resolves everywhere else. The
       SOURCES are the opposite: an undeclared import there means the package
       this build is about to publish is broken, and its author can fix it. */
    const resolver = new PnpResolver(
      manifest(
        [
          ["postprocessing", "ref-pp", { postprocessing: "ref-pp" }],
          ["three", "ref-three", { three: "ref-three" }],
        ],
        { three: "ref-three" },
        {}
      ),
      ROOT,
      []
    );
    expect(resolver.locationOf("three", path.join(ROOT, ".fabr-tree/ref-pp/index.js"))).to.equal(
      path.join(ROOT, ".fabr-tree/ref-three")
    );
    /* The same name, asked from the sources, is not answered: their declared
       surface is exactly what this project wrote down. */
    expect(resolver.locationOf("three", path.join(ROOT, "src/index.ts"))).to.equal(undefined);
  });

  it("withholds the pool from a package the manifest excludes", () => {
    /* The manifest bars the packages this project built. Their own row still
       answers everything they declared — the exclusion is about the pool, not
       about the package. */
    const state = manifest(
      [
        ["@shorthand/ui", "ref-ui", { "@shorthand/ui": "ref-ui", lodash: "ref-lodash" }],
        ["lodash", "ref-lodash", {}],
        ["three", "ref-three", {}],
      ],
      { three: "ref-three" },
      {}
    );
    state.fallbackExclusionList = [["@shorthand/ui", ["ref-ui"]]];
    const resolver = new PnpResolver(state, ROOT, []);
    const inside = path.join(ROOT, ".fabr-tree/ref-ui/index.js");
    /* Declared: answered by its own row. */
    expect(resolver.locationOf("lodash", inside)).to.equal(path.join(ROOT, ".fabr-tree/ref-lodash"));
    /* Undeclared: not answered, though the pool holds it. */
    expect(resolver.locationOf("three", inside)).to.equal(undefined);
  });

  it("merges the tables of rows that share a location, so both names work inside it", () => {
    /* An alias and the real package are one directory; a file inside it cannot
     * say which row it is, and both spellings must resolve. */
    const state = manifest([
      ["stream", "ref-alias", { stream: "ref-alias" }],
      ["stream-browserify", "ref-real", { "stream-browserify": "ref-real" }],
    ]);
    state.packageRegistryData[2][1][0][1].packageLocation = "./.fabr-tree/ref-alias/";
    const resolver = new PnpResolver(state, ROOT, []);
    const inside = path.join(ROOT, ".fabr-tree/ref-alias/index.js");
    expect(resolver.locationOf("stream", inside)).to.equal(path.join(ROOT, ".fabr-tree/ref-alias"));
    expect(resolver.locationOf("stream-browserify", inside)).to.equal(path.join(ROOT, ".fabr-tree/ref-alias"));
  });
});

/**
 * The location index: every which-package-holds-this-path question is answered
 * by walking the path upward through an index rather than by scanning the
 * table. Innermost wins, and every stored row is nameable — the instance name
 * is the row's own name and reference, so there is no unnameable case. The
 * fixture table is built to have every edge of that rule at once.
 */
describe("PnpResolver's containing-package questions", () => {
  const STORE = path.resolve("/workspace/.fabr-tree");

  /** A table whose locations nest: `outer` holds `inner` inside it, holds a
   * source row inside it, and sits beside a package whose name starts the
   * same. */
  function nested(): PnpResolver {
    const row = (location: string, linkType: "HARD" | "SOFT"): IPnpPackageInfo => ({
      packageLocation: location,
      packageDependencies: [],
      linkType,
    });
    const state: IPnpSerializedState = {
      __info: [],
      dependencyTreeRoots: [],
      enableTopLevelFallback: false,
      ignorePatternData: null,
      fallbackExclusionList: [],
      fallbackPool: [],
      packageRegistryData: [
        [null, [[null, row("./", "SOFT")]]],
        ["outer", [["r1", row("./.fabr-tree/outer/", "HARD")]]],
        ["inner", [["r2", row("./.fabr-tree/outer/vendor/inner/", "HARD")]]],
        /* Not a delivered package: a place in this build, nested inside one. */
        ["sources", [["r4", row("./.fabr-tree/outer/generated/", "SOFT")]]],
        /* The sibling whose name starts the same as `outer`. */
        ["outerly", [["r5", row("./.fabr-tree/outerly/", "HARD")]]],
      ],
    };
    return new PnpResolver(state, ROOT, []);
  }

  it("answers with the innermost package holding a file", () => {
    const resolver = nested();
    expect(resolver.instanceNameOf(path.join(STORE, "outer/vendor/inner/lib/a.d.ts"))).to.equal("inner#r2/lib/a.d.ts");
    expect(resolver.instanceNameOf(path.join(STORE, "outer/lib/a.d.ts"))).to.equal("outer#r1/lib/a.d.ts");
    expect(resolver.packageOf(path.join(STORE, "outer/vendor/inner/lib/a.d.ts"))?.name).to.equal("inner");
  });

  it("names a package root as the instance itself", () => {
    expect(nested().instanceNameOf(path.join(STORE, "outer"))).to.equal("outer#r1");
  });

  it("does not mistake a sibling whose name starts the same", () => {
    /* The separator is what makes this the different package it is: without it
     * `.fabr-tree/outerly/` reads as a path inside `.fabr-tree/outer`. */
    expect(nested().instanceNameOf(path.join(STORE, "outerly/lib/a.d.ts"))).to.equal("outerly#r5/lib/a.d.ts");
  });

  it("looks outward past a source row to the package holding it", () => {
    /* A SOFT row is a place in this build, not a delivered instance — the walk
     * continues outward, and the file is the enclosing package's. */
    expect(nested().instanceNameOf(path.join(STORE, "outer/generated/a.d.ts"))).to.equal("outer#r1/generated/a.d.ts");
  });

  it("answers nothing for a path outside every package", () => {
    const resolver = nested();
    expect(resolver.instanceNameOf(path.join(ROOT, "src/index.ts"))).to.equal(undefined);
    expect(resolver.instanceNameOf(path.resolve("/elsewhere/a.d.ts"))).to.equal(undefined);
  });

  it("derives the tree roots once and keeps answering the same", () => {
    /* Read per file during a compile, so it is derived rather than rebuilt —
     * which is only sound because the table cannot change after construction. */
    const resolver = nested();
    expect(resolver.treeRoots).to.deep.equal(resolver.treeRoots);
    /* A root is where a delivered package SITS — the store itself, holding
     * `outer` and `outerly`, and `outer/vendor`, holding `inner`.
     * `outer/` is not one: the only row directly inside it is the source row,
     * which is a place in this build rather than a package in a tree. */
    expect([...resolver.treeRoots].sort()).to.deep.equal([withSep(STORE), withSep(path.join(STORE, "outer/vendor"))].sort());
  });
});

/** A directory as the resolver spells one. */
function withSep(directory: string): string {
  return directory.endsWith(path.sep) ? directory : directory + path.sep;
}

describe("PnpResolver, resolving a specifier in full", () => {
  /** The conditions a compiler resolves under, which is the world these cases
   * are written in. */
  const CONDITIONS = ["types", "import", "node"];
  let store: string;

  beforeEach(() => {
    store = fs.mkdtempSync(path.join(os.tmpdir(), "fabr-pnpexports-"));
  });

  afterEach(() => {
    fs.rmSync(store, { recursive: true, force: true });
  });

  /** A package in the store under `reference`, carrying the manifest fields a
   * case is about. */
  function pkg(reference: string, json: { exports?: ExportsValue; imports?: ExportsValue } = {}): void {
    fs.mkdirSync(path.join(store, reference), { recursive: true });
    fs.writeFileSync(path.join(store, reference, "package.json"), JSON.stringify({ name: reference, version: "1.0.0", ...json }));
  }

  /** A resolver over `store`, with a row per package named and every name
   * declared by the top level. */
  function resolving(...names: Array<[string, string]>): PnpResolver {
    return resolvingIn(CONDITIONS, ...names);
  }

  /** {@link resolving}, in a world satisfying `conditions`. */
  function resolvingIn(conditions: string[], ...names: Array<[string, string]>): PnpResolver {
    const rows = names.map(([name, reference]): [string, string, Record<string, string>] => [name, reference, { [name]: reference }]);
    const declared = Object.fromEntries(names);
    const state = manifest(rows, declared, declared);
    /* Locations relative to the store, which is where the fixture writes the
     * manifests this reads. */
    for (const [, references] of state.packageRegistryData) {
      for (const [, info] of references) {
        info.packageLocation = info.packageLocation.replace("./.fabr-tree/", "./");
      }
    }
    return new PnpResolver(state, store, conditions);
  }

  const from = (): string => path.join(store, "src/index.ts");

  it("answers a trailing-slash directory for a package with no exports, whatever the conditions", () => {
    /* `require("buffer/")` loads the directory of a package with no `exports`,
     * and so do Yarn's runtime and a `bundler`-resolution compile under the
     * `import` condition; a package with a map publishes no directory subpath,
     * though `mapped/` still names the package itself. */
    pkg("ref-plain");
    pkg("ref-mapped", { exports: { ".": "./index.js", "./*": "./lib/*.js" } });
    const names: Array<[string, string]> = [
      ["plain", "ref-plain"],
      ["mapped", "ref-mapped"],
    ];
    const cjs = resolvingIn(["types", "require"], ...names);
    expect(cjs.resolveAll("plain/", from())).to.deep.equal([path.join(store, "ref-plain")]);
    expect(cjs.resolveAll("mapped/", from())).to.deep.equal([path.join(store, "ref-mapped/index.js")]);
    expect(cjs.resolveAll("mapped/sub/", from())).to.deep.equal([]);
    const esm = resolvingIn(["types", "import"], ...names);
    expect(esm.resolveAll("plain/", from())).to.deep.equal([path.join(store, "ref-plain")]);
    expect(esm.resolveAll("mapped/", from())).to.deep.equal([path.join(store, "ref-mapped/index.js")]);
    expect(esm.resolveAll("mapped/sub/", from())).to.deep.equal([]);
  });

  it("hands back the directory for a package that publishes no exports", () => {
    pkg("ref-plain");
    const resolver = resolving(["plain", "ref-plain"]);
    expect(resolver.resolveSpecifier("plain", from())).to.equal(path.join(store, "ref-plain"));
    /* And a subpath appended to it, for the caller to probe — which is all node
     * ever did before `exports` existed. */
    expect(resolver.resolveSpecifier("plain/deep/thing", from())).to.equal(path.join(store, "ref-plain/deep/thing"));
  });

  it("answers with the file a package's exports map publishes", () => {
    pkg("ref-modern", {
      exports: { ".": { types: "./dist/index.d.ts", default: "./dist/index.js" }, "./client": "./dist/client/index.js" },
    });
    const resolver = resolving(["modern", "ref-modern"]);
    expect(resolver.resolveSpecifier("modern", from())).to.equal(path.join(store, "ref-modern/dist/index.d.ts"));
    expect(resolver.resolveSpecifier("modern/client", from())).to.equal(path.join(store, "ref-modern/dist/client/index.js"));
  });

  it("refuses a subpath the package does not publish, rather than probing for it", () => {
    /* The difference an exports map makes: the file is right there, and has no
     * name. Falling back to the path would resolve something the package's own
     * consumers cannot resolve. */
    pkg("ref-modern", { exports: { ".": "./dist/index.js" } });
    const resolver = resolving(["modern", "ref-modern"]);
    expect(resolver.resolveSpecifier("modern/dist/index.js", from())).to.equal(undefined);
    expect(resolver.resolveSpecifier("modern/internal", from())).to.equal(undefined);
  });

  it("answers a private #specifier from the map of the package that wrote it", () => {
    pkg("ref-private", { imports: { "#state": "./src/state.js", "#helper": "helper/deep" } });
    pkg("ref-helper", { exports: { "./deep": "./lib/deep.js" } });
    const resolver = resolving(["private", "ref-private"], ["helper", "ref-helper"]);
    const inside = path.join(store, "ref-private/src/app.js");
    expect(resolver.resolveSpecifier("#state", inside)).to.equal(path.join(store, "ref-private/src/state.js"));
    /* A redirection to another package resolves from the same issuer, so it
     * sees exactly what the package that wrote it may see. */
    expect(resolver.resolveSpecifier("#helper", inside)).to.equal(path.join(store, "ref-helper/lib/deep.js"));
    /* And a `#` name means nothing outside the package that declared it. */
    expect(resolver.resolveSpecifier("#state", from())).to.equal(undefined);
  });

  it("reads an imports target naming another #specifier as nothing, as node does", () => {
    /* node resolves a bare target as a package, never through the map again, so
     * neither a chain nor a cycle is followed. */
    pkg("ref-private", { imports: { "#self": "#self", "#chain": "#state", "#state": "./src/state.js" } });
    const resolver = resolving(["private", "ref-private"]);
    const inside = path.join(store, "ref-private/src/app.js");
    expect(resolver.resolveSpecifier("#self", inside)).to.equal(undefined);
    expect(resolver.resolveSpecifier("#chain", inside)).to.equal(undefined);
  });

  it("answers a #specifier from the nearest package.json, as node does", () => {
    /* A nested `package.json` inside the package scopes the files below it. */
    pkg("ref-private", { imports: { "#x": "./outer.js" } });
    fs.mkdirSync(path.join(store, "ref-private/dist"), { recursive: true });
    fs.writeFileSync(path.join(store, "ref-private/dist/package.json"), JSON.stringify({ imports: { "#x": "./inner.js" } }));
    const resolver = resolving(["private", "ref-private"]);
    expect(resolver.resolveSpecifier("#x", path.join(store, "ref-private/dist/i.js"))).to.equal(
      path.join(store, "ref-private/dist/inner.js")
    );
    expect(resolver.resolveSpecifier("#x", path.join(store, "ref-private/lib/i.js"))).to.equal(
      path.join(store, "ref-private/outer.js")
    );
  });

  it("answers a #specifier for files above any package row from the workspace's own package.json", () => {
    /* The sources' own row sits at `./src/`; their `package.json` is the
     * workspace root's. */
    fs.writeFileSync(path.join(store, "package.json"), JSON.stringify({ imports: { "#y": "./src/y.js" } }));
    const resolver = resolving();
    expect(resolver.resolveSpecifier("#y", from())).to.equal(path.join(store, "src/y.js"));
  });

  it("answers the bare name with a trailing slash as the package itself, exports or not", () => {
    pkg("ref-mapped", { exports: { ".": "./index.js" } });
    const resolver = resolving(["mapped", "ref-mapped"]);
    expect(resolver.resolveAll("mapped/", from())).to.deep.equal([path.join(store, "ref-mapped/index.js")]);
  });

  it("offers every candidate a #specifier names, through a redirection too", () => {
    /* A `types` key listed after `import`, in the private map and in the map of
     * the package it redirects to: both stay candidates for a caller asking for
     * declarations. */
    pkg("ref-private", { imports: { "#x": { import: "./x.mjs", types: "./x.d.ts" }, "#dep": "helper" } });
    pkg("ref-helper", { exports: { ".": { import: "./h.mjs", types: "./h.d.ts" } } });
    const resolver = resolving(["private", "ref-private"], ["helper", "ref-helper"]);
    const inside = path.join(store, "ref-private/src/app.js");
    expect(resolver.resolveAll("#x", inside)).to.deep.equal([
      path.join(store, "ref-private/x.mjs"),
      path.join(store, "ref-private/x.d.ts"),
    ]);
    expect(resolver.resolveAll("#dep", inside)).to.deep.equal([
      path.join(store, "ref-helper/h.mjs"),
      path.join(store, "ref-helper/h.d.ts"),
    ]);
  });

  it("names a file by the subpath its package publishes, not by where it sits", () => {
    pkg("ref-modern", { exports: { ".": "./dist/index.d.ts", "./client": "./dist/client/index.d.ts" } });
    const resolver = resolving(["modern", "ref-modern"]);
    expect(resolver.packageOf(path.join(store, "ref-modern/dist/client/index.d.ts"))).to.deep.equal({
      name: "modern",
      subpath: "client",
    });
    expect(resolver.packageOf(path.join(store, "ref-modern/dist/index.d.ts"))).to.deep.equal({ name: "modern", subpath: "" });
    /* A file with no published name keeps its path: unnameable either way, and
     * the path at least says which file it was. */
    expect(resolver.packageOf(path.join(store, "ref-modern/dist/internal.d.ts"))).to.deep.equal({
      name: "modern",
      subpath: "dist/internal.d.ts",
    });
  });

  it("names the first candidate its package publishes a name for that is accepted", () => {
    pkg("ref-shaped", { exports: { ".": { require: "./dist/index.cjs", import: "./dist/types/index.js" } } });
    const resolver = resolving(["shaped", "ref-shaped"]);
    const written = path.join(store, "ref-shaped/dist/types");
    const candidates = [path.join(store, "ref-shaped/dist/types/index.js"), path.join(store, "ref-shaped/dist/types/index.d.ts")];
    /* The subpath is published under the conditions asked for, not the
     * resolver's own; where none is published, or none accepted, the written
     * path stands. */
    expect(resolver.packageOf(written, new Set(["import"]), candidates)).to.deep.equal({ name: "shaped", subpath: "" });
    expect(resolver.packageOf(written, new Set(["require"]), candidates)).to.deep.equal({ name: "shaped", subpath: "dist/types" });
    const asked: Array<[string, string]> = [];
    const refusing = (specifier: string, issuer: string): boolean => {
      asked.push([specifier, issuer]);
      return false;
    };
    expect(resolver.packageOf(written, new Set(["import"]), candidates, refusing)).to.deep.equal({
      name: "shaped",
      subpath: "dist/types",
    });
    expect(asked).to.deep.equal([["shaped", path.join(store, "ref-shaped/package.json")]]);
  });

  it("reports which package an invalid exports map belongs to", () => {
    pkg("ref-broken", { exports: { ".": "./index.js", import: "./esm.js" } });
    const resolver = resolving(["broken", "ref-broken"]);
    expect(() => resolver.resolveSpecifier("broken", from())).to.throw(/ref-broken.package.json: .*cannot be mixed/);
  });
});

describe("PnpResolver over one package wired two ways", () => {
  /* The manifest gives each wiring of `shared` its own virtual location over
   * one physical tree; a file reached through each must resolve `dep` through
   * its own row. */
  let root: string;

  beforeEach(() => {
    /* A step's working directory, in a directory of its own for the tree pool. */
    root = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "fabr-pnpvariant-")), "work");
    fs.mkdirSync(root);
  });

  afterEach(() => {
    fs.rmSync(path.dirname(root), { recursive: true, force: true });
  });

  const files = (tag: string): Map<string, IFile> =>
    new Map([
      ["index.js", MemoryFile.from(`// ${tag}`)],
      ["package.json", MemoryFile.from(JSON.stringify({ name: tag.split("@")[0] }))],
    ]);
  const pkg = (name: string, version: string, deps: PackageFileSet[] = []): PackageFileSet =>
    new PackageFileSet(files(`${name}@${version}`), name, version, dependenciesOn(...deps));

  /** The shared content wired two ways, its manifest materialized as the step
   * does: one physical tree per content, whatever its rows' locations. */
  const staged = (): { left: PackageFileSet; right: PackageFileSet; manifest: ReturnType<typeof pnpManifestOf> } => {
    const content = files("shared@1.0.0");
    const left = new PackageFileSet(content, "shared", "1.0.0", dependenciesOn(pkg("dep", "1.0.0")));
    const right = new PackageFileSet(content, "shared", "1.0.0", dependenciesOn(pkg("dep", "2.0.0")));
    const manifest = pnpManifestOf([pkg("left", "1.0.0", [left]), pkg("right", "1.0.0", [right])]);
    for (const each of manifest.packages) {
      const dir = path.join(root, treeMountOf(each));
      fs.mkdirSync(dir, { recursive: true });
      for (const [name] of each as FileSet) {
        fs.writeFileSync(path.join(dir, name), "");
      }
    }
    return { left, right, manifest };
  };

  it("answers each wiring's lookups from that wiring's own table", () => {
    const { left, right, manifest } = staged();
    const resolver = new PnpResolver(manifest.state, root, ["types", "require"]);
    const inside = (which: PackageFileSet): string => path.join(root, manifest.mountOf(which), "index.js");
    expect(manifest.mountOf(left)).to.not.equal(manifest.mountOf(right));
    expect(resolver.locationOf("dep", inside(left))).to.equal(path.join(root, manifest.mountOf(left.packages[0])));
    expect(resolver.locationOf("dep", inside(right))).to.equal(path.join(root, manifest.mountOf(right.packages[0])));
  });

  it("keeps a virtual location virtual under realpath", () => {
    const { left, manifest } = staged();
    const resolver = new PnpResolver(manifest.state, root, ["types", "require"]);
    const real = path.join(realpathKeepingVirtual(path.join(root, manifest.mountOf(left))), "index.js");
    expect(real).to.include(`${path.sep}__virtual__${path.sep}`);
    expect(resolver.locationOf("dep", real)).to.equal(path.join(root, manifest.mountOf(left.packages[0])));
  });

  it("refuses the physical tree no row owns", () => {
    const { left, manifest } = staged();
    const resolver = new PnpResolver(manifest.state, root, ["types", "require"]);
    const physical = path.join(root, treeMountOf(left), "index.js");
    expect(() => resolver.locationOf("dep", physical)).to.throw(/the manifest locates virtually/);
    expect(() => resolver.pathNameOf(physical)).to.throw(/the manifest locates virtually/);
  });
});
