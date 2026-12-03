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

import { expect } from "chai";
import { Computable } from "./Computable";
import { EMPTY_FILESET, FileSet } from "./FileSet";
import { MemoryFile } from "./MemoryFS";
import { ISourcePathStep, SOURCE_PATH_PROVENANCE } from "./Provenance";
import { PackageFileSet, PackageGraphBuilder } from "./PackageFileSet";
import { StringReader } from "../support/StringReader";
import {
  ActionConfig,
  ActionFileInputs,
  BuildAction,
  configDigest,
  configFiles,
  declIdentity,
  IBuildActionDefinition,
  manifestFileInputs,
} from "./BuildAction";

import { DeclKind, ITargetDecl } from "../model/AST";
import { parseName } from "../model/Parser";
import { dependenciesOn } from "./ResolvableRef";

const STEP: IBuildActionDefinition = { id: "test:compile", version: 1, run: () => Computable.resolve({ result: EMPTY_FILESET }) };

function decl(name: string, file: string): ITargetDecl {
  return {
    kind: DeclKind.Target,
    type: "js_package",
    typeOffset: 0,
    name: parseName(name),
    properties: [],
    source: { fs: EMPTY_FILESET, file, reader: new StringReader("") },
    offset: 0,
  };
}

function sources(content: string): FileSet {
  return new FileSet(new Map([["src/index.ts", MemoryFile.from(content)]]));
}

/** The action's input bags, any of them omitted — the test fixture's shorthand. */
interface ActionParts {
  inputs?: ActionFileInputs;
  config?: ActionConfig;
  discoverable?: ActionFileInputs;
  sourcePathInputs?: string[];
}

function action(parts: ActionParts, step = STEP): BuildAction {
  return new BuildAction(step, parts.inputs ?? {}, parts.config ?? {}, {
    discoverable: parts.discoverable,
    label: "compile",
    sourcePathInputs: parts.sourcePathInputs,
  });
}

describe("target-key identity", () => {
  const owner = decl("mylib", "packages/mylib/PROJECT.fabr");

  it("survives an edit to the sources it is compiling", () => {
    /* A target key names "this compile, across edits", so the build state
     * recorded under it is still the right one to diff the next edit against. */
    const before = action({ inputs: { srcs: sources("one") }, config: { argv: ["tsc"] } }).targetKey(owner);
    const after = action({ inputs: { srcs: sources("two") }, config: { argv: ["tsc"] } }).targetKey(owner);
    expect(after).to.equal(before);
  });

  it("survives a source being added or removed", () => {
    const one = action({ inputs: { srcs: sources("one") } }).targetKey(owner);
    const two = action({
      inputs: {
        srcs: new FileSet(
          new Map([
            ["src/index.ts", MemoryFile.from("one")],
            ["src/extra.ts", MemoryFile.from("x")],
          ])
        ),
      },
    }).targetKey(owner);
    expect(two).to.equal(one);
  });

  it("separates the compiles one target legitimately runs", () => {
    /* A dual-format package builds its ESM and CommonJS emits from one
     * declaration: they differ in their generated configuration, which is what
     * the digest is for. Sharing one would thrash a single graph into perpetual
     * full compiles. */
    const esm = action({ inputs: { srcs: sources("one") }, config: { argv: ["tsc", "--emit-extension", ".mjs"] } }).targetKey(owner);
    const cjs = action({ inputs: { srcs: sources("one") }, config: { argv: ["tsc"] } }).targetKey(owner);
    expect(esm).to.not.equal(cjs);
  });

  it("separates targets and steps", () => {
    const base = action({ inputs: { srcs: sources("one") } });
    const key = base.targetKey(owner);
    expect(base.targetKey(decl("other", "packages/mylib/PROJECT.fabr")), "a target").to.not.equal(key);
    expect(base.targetKey(decl("mylib", "elsewhere/PROJECT.fabr")), "the file it was declared in").to.not.equal(key);
    expect(action({ inputs: { srcs: sources("one") } }, { ...STEP, version: 2 }).targetKey(owner), "a step version").to.not.equal(key);
  });

  it("is the same wherever a configuration changed nothing the action consumes", () => {
    /* A target is identified by what it CONSUMES, and everything consumed is
     * already an input — so a `-D` naming the value the shipped default already
     * had produces a bit-identical action and must land on the same one. Keying it
     * apart would put the memo where the next build does not look. */
    const inputs = { inputs: { srcs: sources("one") }, config: { argv: ["tsc"], strict: "on" } };
    expect(action(inputs).targetKey(owner)).to.equal(action({ ...inputs }).targetKey(owner));
  });

  it("is different where a configuration moved something the action consumes", () => {
    /* The other half: a constraint a rule actually READ has reached the action
     * as a scalar input, and so reaches the key through the digest — which is
     * the read-trace of exactly that. */
    const srcs = { srcs: sources("one") };
    const key = action({ inputs: srcs, config: { argv: ["tsc"], strict: "on" } }).targetKey(owner);
    expect(action({ inputs: srcs, config: { argv: ["tsc"], strict: "off" } }).targetKey(owner), "a switch the rule read").to.not.equal(
      key
    );
    expect(
      action({ inputs: srcs, config: { argv: ["tsc", "--target", "es5"], strict: "on" } }).targetKey(owner),
      "a target the rule read"
    ).to.not.equal(key);
  });

  it("ignores the action's display label, and keys the sub-target label it is given", () => {
    /* The action's own label is display text; the SUB-TARGET label is part of
     * the coordinate, separating same-stepped sub-targets of one owner whose
     * configs coincide (the CJS test compile beside the CJS package compile). */
    const inputs: ActionFileInputs = { srcs: sources("one") };
    const labelled = new BuildAction(STEP, inputs, {}, { label: "compiling for the browser" });
    expect(labelled.targetKey(owner), "the action label").to.equal(new BuildAction(STEP, inputs, {}).targetKey(owner));
    expect(labelled.targetKey(owner, "Compiling"), "a labelled sub-target").to.not.equal(labelled.targetKey(owner));
    expect(labelled.targetKey(owner, "Compiling tests for"), "two labels").to.not.equal(labelled.targetKey(owner, "Compiling"));
    expect(labelled.targetKey(owner, "Compiling"), "the same label").to.equal(labelled.targetKey(owner, "Compiling"));
  });

  it("separates configurations carried as generated config files", () => {
    /* The tsconfig case: the document stages for the tool to read, but it is
     * configuration — each distinct document is its own target key, never a
     * changed file in the next build's diff. */
    const tsconfig = (module: string): FileSet => new FileSet(new Map([["tsconfig.json", MemoryFile.from(`{"module":"${module}"}`)]]));
    const srcs = { srcs: sources("one") };
    const cjs = action({ inputs: srcs, config: { argv: ["tsc"], config: tsconfig("commonjs") } }).targetKey(owner);
    expect(
      action({ inputs: srcs, config: { argv: ["tsc"], config: tsconfig("esnext") } }).targetKey(owner),
      "a different document"
    ).to.not.equal(cjs);
    expect(
      action({ inputs: srcs, config: { argv: ["tsc"], config: tsconfig("commonjs") } }).targetKey(owner),
      "the same document"
    ).to.equal(cjs);
  });

  it("names a declaration by its target and the file it was written in", () => {
    /* Process-stable on purpose: in-memory decl identity would do for one run
     * and is worthless across two, which is the only span a target key exists
     * over. */
    expect(declIdentity(owner)).to.equal("mylib@packages/mylib/PROJECT.fabr");
  });
});

describe("the config digest", () => {
  it("holds everything that is not per-file material", () => {
    const digest = (parts: ActionParts): string => configDigest(action(parts));
    const srcs = { srcs: sources("one") };
    const base = { inputs: srcs, config: { argv: ["tsc"], layout: "pnp" } };
    expect(digest(base), "a string input").to.not.equal(digest({ inputs: srcs, config: { argv: ["tsc"], layout: "flat" } }));
    expect(digest(base), "a string list").to.not.equal(digest({ inputs: srcs, config: { argv: ["tsc", "--strict"], layout: "pnp" } }));
    expect(digest(base), "a projection").to.not.equal(digest({ ...base, config: { ...base.config, output: parseName("build:**") } }));
  });

  it("reads nothing but the options — per-file inputs and the pool are not identity", () => {
    /* The digest reads only `config`: per-file inputs, packages among them,
     * and the discoverable deps reach the key through the action key, never
     * through the digest. */
    const dep = (content: string): PackageFileSet =>
      new PackageFileSet(new Map([["index.d.ts", MemoryFile.from(content)]]), "left-pad", "1.0.0", []);
    const base = { inputs: { srcs: sources("one") }, config: { argv: ["tsc"] } };
    expect(configDigest(action(base)), "an edited source").to.equal(
      configDigest(action({ ...base, inputs: { srcs: sources("edited") } }))
    );
    expect(configDigest(action(base)), "a list of filesets").to.equal(
      configDigest(action({ ...base, inputs: { ...base.inputs, extra: [sources("a"), sources("b")] } }))
    );
    expect(configDigest(action(base)), "a package input").to.equal(
      configDigest(action({ ...base, inputs: { ...base.inputs, tools: dep("one") } }))
    );
    expect(configDigest(action({ ...base, discoverable: { deps: [dep("one")] } })), "the discoverable deps").to.equal(
      configDigest(action({ ...base, discoverable: { deps: [dep("two")] } }))
    );
  });

  it("unions the file-shaped members for staging and nothing else", () => {
    const tsconfig = new FileSet(new Map([["tsconfig.json", MemoryFile.from("{}")]]));
    const rewrites = new FileSet(new Map([["rewrites.json", MemoryFile.from("[]")]]));
    const act = action({ config: { argv: ["tsc"], config: tsconfig, rewrites } });
    expect([...configFiles(act)].map(([name]) => name).sort()).to.deep.equal(["rewrites.json", "tsconfig.json"]);
    expect(configFiles(action({ config: { argv: ["tsc"] } })).isEmpty()).to.equal(true);
  });
});

describe("the key fold over package inputs", () => {
  /** a → b, as a delivery would carry it. */
  function graph(bTag: string): { a: PackageFileSet; b: PackageFileSet } {
    const builder = new PackageGraphBuilder();
    const a = builder.node(new Map([["index.js", MemoryFile.from("// a")]]), "a", "1.0.0");
    const b = builder.node(new Map([["index.js", MemoryFile.from(`// ${bTag}`)]]), "b", "1.0.0");
    builder.wire(a, dependenciesOn(b));
    builder.wire(b, []);
    builder.seal();
    return { a, b };
  }
  const keyOf = (deps: FileSet[]): string => manifestFileInputs({ deps });

  it("is stable for an unchanged closure, and names a transitive by the path it is reached by", () => {
    expect(keyOf([graph("b").a])).to.equal(keyOf([graph("b").a]));
    const { a, b } = graph("b");
    expect(keyOf([a])).to.contain(`a b ${b.toManifestHash()}`);
  });

  it("turns over when a TRANSITIVE package's content changes", () => {
    /* The point of walking the graph: the key must still turn over when a
     * package the step will mount changes, even though the direct member's own
     * name doesn't. */
    expect(keyOf([graph("b").a])).to.not.equal(keyOf([graph("b changed").a]));
  });

  it("turns over when an edge is rebound, contents unchanged", () => {
    const unbound = new PackageFileSet(new Map([["index.js", MemoryFile.from("// a")]]), "a", "1.0.0");
    expect(keyOf([unbound]), "a dropped edge is a different graph").to.not.equal(keyOf([graph("b").a]));
  });

  it("DOES distinguish direct from transitive — what a package is reached by is what a mount sees", () => {
    /* The node_modules top level and the pnp table both decide visibility
     * from the direct list — the pnp top-level row is `dependencyList(roots)` — so the same instances reached
     * two ways are not the same input: dropping a declared dep that survives
     * transitively must move the key. */
    const { a, b } = graph("b");
    expect(keyOf([a, b])).to.not.equal(keyOf([a]));
    expect(keyOf([a, b]), "the direct member is named by a length-one path").to.contain(`b ${b.toManifestHash()}`);
  });

  it("is order-canonical, packages and loose members alike", () => {
    /* No assembled outcome depends on list order: conflicts fire regardless of
     * it, and the pnp table sorts. */
    const x = new PackageFileSet(new Map([["index.js", MemoryFile.from("// x")]]), "x", "1.0.0");
    const y = new PackageFileSet(new Map([["index.js", MemoryFile.from("// y")]]), "y", "1.0.0");
    expect(keyOf([x, y])).to.equal(keyOf([y, x]));
    const loose = (tag: string): FileSet => new FileSet(new Map([[`${tag}.txt`, MemoryFile.from(tag)]]));
    expect(keyOf([loose("p"), loose("q")])).to.equal(keyOf([loose("q"), loose("p")]));
  });

  it("keeps a loose member's files form beside the graph lines", () => {
    const pkg = new PackageFileSet(new Map([["index.js", MemoryFile.from("// p")]]), "p", "1.0.0");
    const loose = new FileSet(new Map([["config.json", MemoryFile.from("{}")]]));
    const manifest = keyOf([pkg, loose]);
    expect(manifest).to.contain(`p ${pkg.toManifestHash()}`);
    expect(manifest).to.contain("config.json");
  });

  it("records each package's edges once, at its first-seen path", () => {
    /* a → b, a → c, b → c, c → d: c's edges are walked where c was first seen,
     * so `a c d` is present and `a b c d` is not — one line per edge rather
     * than one per route, which a shared graph makes exponential. */
    const builder = new PackageGraphBuilder();
    const node = (tag: string): PackageFileSet => builder.node(new Map([["index.js", MemoryFile.from(`// ${tag}`)]]), tag, "1.0.0");
    const [a, b, c, d] = [node("a"), node("b"), node("c"), node("d")];
    builder.wire(a, dependenciesOn(b, c));
    builder.wire(b, dependenciesOn(c));
    builder.wire(c, dependenciesOn(d));
    builder.wire(d, []);
    builder.seal();
    const paths = keyOf([a])
      .split("\n")
      .map(line => line.split(" ").slice(0, -1).join(" "))
      .filter(path => path.length > 0 && !path.startsWith("{"));
    expect(paths).to.deep.equal(["a", "a b", "a c", "a b c", "a c d"]);
  });
});

describe("the action key", () => {
  it("omits the discoverable deps — names as well as contents — unconditionally", () => {
    /* The anchor is structural: an action carrying discoverable deps keys
     * without them, so adding an unrelated one is a no-op, and two different
     * sets under one anchor are told apart by the precise key alone. */
    const dep = (content: string): PackageFileSet =>
      new PackageFileSet(new Map([["index.d.ts", MemoryFile.from(content)]]), "left-pad", "1.0.0", []);
    const srcs = { srcs: sources("one") };
    const anchored = action({ inputs: srcs, discoverable: { deps: [dep("one")] } }).actionKey();
    expect(action({ inputs: srcs, discoverable: { deps: [dep("two")] } }).actionKey(), "a dep's content").to.equal(anchored);
    expect(action({ inputs: srcs }).actionKey(), "even their presence").to.equal(anchored);
    expect(action({ inputs: { ...srcs, deps: [dep("one")] } }).actionKey(), "an ordinary input is key material").to.not.equal(
      anchored
    );
  });

  it("keys an input on its source path where the step hands its tool source paths", () => {
    /* One file, named by provenance as the reference `sourcePath` names it. */
    const named = (sourcePath: string): FileSet => {
      const step: ISourcePathStep = { kind: SOURCE_PATH_PROVENANCE, sourcePath };
      return new FileSet(new Map([["src/index.ts", MemoryFile.from("h")]]), step);
    };
    const at = (sourcePath: string, sourcePathInputs = ["srcs"]): string =>
      action({ inputs: { srcs: named(sourcePath) }, sourcePathInputs }).actionKey();
    expect(at("a"), "built by another").to.not.equal(at("b"));
    expect(at("a"), "built by the same").to.equal(at("a"));
    expect(at("a", []), "source paths the tool is not given").to.equal(at("b", []));
    const pkg = (sourcePath: string, sourcePathInputs = ["deps"]): string =>
      action({
        inputs: { deps: [new PackageFileSet(named(sourcePath), "p", "1.0.0", [], named(sourcePath).origin)] },
        sourcePathInputs,
      }).actionKey();
    expect(pkg("a"), "a package from another").to.not.equal(pkg("b"));
    expect(pkg("a", []), "a package whose source paths the tool is not given").to.equal(pkg("b", []));
  });

  it("keys a linked install by its hash alone, in a section of its own", () => {
    const install = (content: string): FileSet => new FileSet(new Map([["bin/tool.js", MemoryFile.from(content)]]));
    const linked = (links: Record<string, FileSet>): string =>
      new BuildAction(STEP, { srcs: sources("x") }, {}, { links }).actionKey();
    expect(linked({ ".tools": install("one") })).to.contain(`\n# links\n.tools=${install("one").toManifestHash()}`);
    expect(linked({ ".tools": install("one") }), "its content").to.not.equal(linked({ ".tools": install("two") }));
    expect(linked({ ".tools": install("one") }), "its name").to.not.equal(linked({ ".runner": install("one") }));
    expect(linked({ b: install("one"), a: install("two") }), "in one order").to.equal(
      linked({ a: install("two"), b: install("one") })
    );
    expect(linked({}), "none, and a config member of the name").to.not.equal(
      new BuildAction(STEP, { srcs: sources("x") }, { links: ".tools" }).actionKey()
    );
  });

  it("keeps same-named members apart across the two sections", () => {
    /* The sections are rendered with their own headers even when empty, so a
     * member cannot slide from one section to the other and land on the same
     * key text. */
    const asInput = action({ inputs: { files: sources("x") } }).actionKey();
    const asOption = action({ config: { files: "x" } }).actionKey();
    expect(asInput).to.not.equal(asOption);
  });
});
