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
import { copiedFile, FabrResult, runFabr, STUB_TSC, STUB_TSC_CONFIG } from "./harness";

/** @return the file `name` a `cp` copied, failing with the run's stderr where it copied none. */
/* `js_bundle` resolves its bundler through the `JS_BUNDLER` global as a
 * runnable (fabr's own esbuild driver by default, declared in JS.fabr), so
 * overriding the global swaps the whole driver — exercised here with a
 * project-declared stub that honors the options-manifest contract (read
 * bundle-options.json, write each entry's output under the outdir), keeping
 * the test offline (the real driver needs the npm-fetched esbuild). */
describe("e2e: js_bundle driver", () => {
  /* Reads the manifest the rule stages and emits each entry with a marker, so
   * the assertion proves the rule invoked the runnable over the staged tree. */
  const stubDriver = `const fs = require("fs"), path = require("path");
const optsArg = process.argv.find(a => a.startsWith("--options="));
const opts = JSON.parse(fs.readFileSync(optsArg.slice("--options=".length), "utf8"));
for (const entry of opts.entries) {
  const out = path.join(opts.outdir, opts.entryNames.replace("[dir]/", "").replace("[name]", entry.out).replace("[hash]", "HASH") + ".js");
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, "// stub-bundled\\n" + fs.readFileSync(entry.in, "utf8"));
}
`;

  /* All-JavaScript, so no tsc is configured (nor needed): the bundle compiles
   * only what requires it — TypeScript or JSX — and hands plain JS to the
   * bundler as written. */
  const project = {
    "PROJECT.fabr": [
      "plugin @fabr-build/js;",
      "js_script my_bundler { entry = ./fake-bundler.js; }",
      "JS_BUNDLER = my_bundler;",
      "js_bundle app { entry = ./main.js; }",
      "",
    ].join("\n"),
    "fake-bundler.js": stubDriver,
    "main.js": 'console.log("hello");\n',
  };

  /* A mixed tree DOES compile (TypeScript needs checking), and its plain
   * JavaScript goes in as a compile input so the `./util.js` import resolves —
   * but the compiler's copy of that file is dropped again and the ORIGINAL is
   * what reaches the bundler.
   *
   * This needs its own tsc stub rather than the shared one: the shared stub
   * copies verbatim, so the compiled and original `util.js` would be identical
   * and the assertion could not tell which survived. This one marks whatever it
   * emits, so the marker's ABSENCE is the evidence. */
  const markingTsc = `const fs = require("fs"), path = require("path");
const cfg = JSON.parse(fs.readFileSync("tsconfig.json", "utf8")).compilerOptions || {};
const rootDir = cfg.rootDir || "src", outDir = cfg.outDir || "build";
for (const name of fs.readdirSync(rootDir)) {
  const src = path.join(rootDir, name);
  const out = path.join(outDir, name.replace(/\\.tsx?$/, ".js"));
  fs.mkdirSync(outDir, { recursive: true });
  if (name.endsWith(".ts")) {
    fs.writeFileSync(out, fs.readFileSync(src, "utf8"));
    fs.writeFileSync(path.join(outDir, name.replace(/\\.ts$/, ".d.ts")), "export {};\\n");
  } else if (cfg.allowJs && /\\.jsx?$/.test(name)) {
    fs.writeFileSync(out, "COMPILED:" + fs.readFileSync(src, "utf8"));
  }
}
`;
  /* Emits the staged `util.js` as the bundle, so the test can inspect which
   * copy of it the rule staged. */
  const echoUtil = `const fs = require("fs"), path = require("path");
const opts = JSON.parse(fs.readFileSync(process.argv.find(a => a.startsWith("--options=")).slice(10), "utf8"));
for (const entry of opts.entries) {
  const out = path.join(opts.outdir, opts.entryNames.replace("[dir]/", "").replace("[name]", entry.out).replace("[hash]", "HASH") + ".js");
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, fs.readFileSync("util.js", "utf8"));
}
`;

  it("stages the ORIGINAL JavaScript, not the compiler's copy, when a TS source imports it", () => {
    const mixed = {
      "PROJECT.fabr": [
        "plugin @fabr-build/js;",
        "js_script marking_tsc { entry = ./marking-tsc.js; }",
        /* The driver is the whole toolchain — it carries the compiler as its
         * own dependency — so standing in for the compiler is one line (see
         * STUB_TSC_CONFIG). */
        "TSC_DRIVER = marking_tsc;",
        "js_script my_bundler { entry = ./echo-util.js; }",
        "JS_BUNDLER = my_bundler;",
        "js_bundle app { entry = ./main.ts; srcs = ./util.js; }",
        "",
      ].join("\n"),
      "marking-tsc.js": markingTsc,
      "echo-util.js": echoUtil,
      "main.ts": 'require("./util.js");\n',
      "util.js": 'console.log("util");\n',
    };
    const result = runFabr(mixed, ["cat", "app:main-HASH.js"]);
    expect(result.status).to.equal(0);
    expect(result.stdout).to.equal('console.log("util");\n');
  });

  /* A projection over a PACKAGE is contained: the package mounts like any other
   * bundled input and the entry is located inside it, so its relative imports
   * resolve among its siblings and its self-references are ordinary bare
   * specifiers. The bundler is handed the mounted path, while the artifact keeps
   * the name the reference gave it. */
  const echoEntry = `const fs = require("fs"), path = require("path");
const opts = JSON.parse(fs.readFileSync(process.argv.find(a => a.startsWith("--options=")).slice(10), "utf8"));
for (const entry of opts.entries) {
  const out = path.join(opts.outdir, opts.entryNames.replace("[dir]/", "").replace("[name]", entry.out).replace("[hash]", "HASH") + ".js");
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, "ENTRY=" + entry.in + "\\n" + fs.readFileSync(entry.in, "utf8"));
}
`;

  it("locates a package entry inside its mount, keeping the projected name for the output", () => {
    const project = {
      ...STUB_TSC,
      "PROJECT.fabr": [
        "plugin @fabr-build/js;",
        STUB_TSC_CONFIG,
        "js_script my_bundler { entry = ./echo-entry.js; }",
        "JS_BUNDLER = my_bundler;",
        "js_package @scope/thing { version = 1.0.0; srcs = pkg/src:**; }",
        "js_bundle app { entry = @scope/thing:index.js; }",
        "",
      ].join("\n"),
      "echo-entry.js": echoEntry,
      "pkg/src/index.ts": 'const hello = "world";\n',
    };
    const result = runFabr(project, ["cat", "app:index-HASH.js"]);
    expect(result.status).to.equal(0);
    /* `in` is the path where the package's files are staged — not a copy
     * restaged at the bundle root. Under the default (manifest) resolution that
     * is its tree in the pool beside the working directory. */
    expect(result.stdout).to.match(/ENTRY=\.\.\/\.fabr-tree\/[0-9a-f]{64}\/index\.js/);
    expect(result.stdout).to.contain('const hello = "world";');
  });

  it("fails on a literal package entry that names nothing, even alongside a good one", () => {
    /* The miss judgment belongs to the ref (which holds the written reference's
     * error), not to each locate caller, so a literal entry naming nothing fails
     * the bundle even beside one that resolves. */
    const project = {
      ...STUB_TSC,
      "PROJECT.fabr": [
        "plugin @fabr-build/js;",
        STUB_TSC_CONFIG,
        "js_script my_bundler { entry = ./echo-entry.js; }",
        "JS_BUNDLER = my_bundler;",
        "js_package @scope/thing { version = 1.0.0; srcs = pkg/src:**; }",
        "js_bundle app { entry = @scope/thing:index.js @scope/thing:nope.js; }",
        "",
      ].join("\n"),
      "echo-entry.js": echoEntry,
      "pkg/src/index.ts": 'const hello = "world";\n',
    };
    const result = runFabr(project, ["cat", "app:index-HASH.js"]);
    expect(result.status).to.not.equal(0);
    expect(result.stderr).to.contain("Unable to resolve '@scope/thing:nope.js'");
  });

  it("runs the JS_BUNDLER runnable over the staged options manifest", () => {
    const result = runFabr(project, ["cat", "app:main-HASH.js"]);
    expect(result.stderr).to.match(/Building app/);
    expect(result.status).to.equal(0);
    expect(result.stdout).to.equal('// stub-bundled\nconsole.log("hello");\n');
  });

  /* What the rule STAGES for the bundler, in each resolution mode. esbuild's
   * own half — that it reads this manifest and resolves through it — is its
   * native PnP support, exercised by the real driver; what fabr owes it is a
   * table whose locations exist, which is what this asserts. */
  const inspectingBundler = `const fs = require("fs"), path = require("path");
const optsArg = process.argv.find(a => a.startsWith("--options="));
const opts = JSON.parse(fs.readFileSync(optsArg.slice("--options=".length), "utf8"));
const BREAK = String.fromCharCode(10);
const report = ["manifest=" + fs.existsSync(".pnp.data.json"), "node_modules=" + fs.existsSync("node_modules")];
if (fs.existsSync(".pnp.data.json")) {
  const state = JSON.parse(fs.readFileSync(".pnp.data.json", "utf8"));
  for (const [name, rows] of state.packageRegistryData) {
    if (name === null) continue;
    for (const [, info] of rows) {
      report.push("row=" + name + " resolves=" + fs.existsSync(path.join(info.packageLocation, "package.json")));
    }
  }
}
report.push("external=" + JSON.stringify(opts.external));
for (const entry of opts.entries) {
  const out = path.join(opts.outdir, opts.entryNames.replace("[dir]/", "").replace("[name]", entry.out).replace("[hash]", "HASH") + ".js");
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, report.join(BREAK) + BREAK);
}
`;

  /* Two bundles over packages of their own, copied out by one `cp`: each case
   * reads only the report its own bundle wrote. */
  const staging = {
    ...STUB_TSC,
    "PROJECT.fabr": [
      "plugin @fabr-build/js;",
      STUB_TSC_CONFIG,
      "js_script my_bundler { entry = ./inspect-bundler.js; }",
      "JS_BUNDLER = my_bundler;",
      "js_package @scope/thing { version = 1.0.0; srcs = pkg/src:**; }",
      "js_package simple { version = 2.0.0; srcs = simplepkg/src:**; }",
      "js_bundle app { entry = ./main.js; srcs = @scope/thing simple; deps = @scope/absent; }",
      "js_package @scope/absent { version = 3.0.0; srcs = absent/src:**; }",
      "js_package @other/shared { version = 1.0.0; srcs = othershared/src:**; }",
      "js_package @other/thing { version = 1.0.0; srcs = otherpkg/src:**; deps = @other/shared; }",
      "js_package @other/absent { version = 3.0.0; srcs = otherabsent/src:**; deps = @other/shared; }",
      "js_bundle shared_app { entry = @other/thing:index.js; deps = @other/absent; }",
      "",
    ].join("\n"),
    "inspect-bundler.js": inspectingBundler,
    "main.js": 'console.log("hello");\n',
    "pkg/src/index.ts": 'export const hello = "world";\n',
    "simplepkg/src/index.ts": "export const simple = 1;\n",
    "absent/src/index.ts": "export const absent = 1;\n",
    "othershared/src/index.ts": "export const shared = 1;\n",
    "otherpkg/src/index.ts": 'export const hello = "world";\n',
    "otherabsent/src/index.ts": "export const absent = 1;\n",
  };
  let staged: FabrResult;
  beforeAll(() => {
    staged = runFabr(staging, ["cp", "app", "shared_app", "out"], ["out/app/main-HASH.js", "out/shared_app/index-HASH.js"]);
  });

  it("stages a resolvable manifest and the tree-pool mount, and no node_modules at all", () => {
    const report = copiedFile(staged, "out/app/main-HASH.js");
    expect(staged.status, staged.stderr).to.equal(0);
    /* The table replaces the tree: every package the bundle inlines has a row,
     * and every row's location resolves — through the one pool link staged
     * beside it. A scoped name and a plain one alike. */
    expect(report).to.contain("manifest=true");
    expect(report).to.contain("node_modules=false");
    expect(report).to.contain("row=@scope/thing resolves=true");
    expect(report).to.contain("row=simple resolves=true");
    /* A declared dep is externalized, never resolved — so it is not in the
     * table, and its import survives the bundle. */
    expect(report).to.not.contain("row=@scope/absent");
    expect(report).to.contain('external=["@scope/absent"]');
  });

  it("bundles what the entry's package requires even where a dep requires it too", () => {
    /* @other/shared reaches the bundle through the entry's package and through
     * the dep alike, so only the dep itself is left external. */
    const report = copiedFile(staged, "out/shared_app/index-HASH.js");
    expect(staged.status, staged.stderr).to.equal(0);
    expect(report).to.contain('external=["@other/absent"]');
    expect(report).to.contain("row=@other/shared resolves=true");
  });

  /* `js/node_globals` is a source fact the BUNDLE acts on: it reports what fabr
   * asked the bundler to do (inject + define) and what it staged for it. esbuild's
   * own half — filling free identifiers from an injected module's exports — is
   * esbuild's, so what fabr owes is a glue module that exports the right names. */
  const globalsBundler = `const fs = require("fs"), path = require("path");
const optsArg = process.argv.find(a => a.startsWith("--options="));
const opts = JSON.parse(fs.readFileSync(optsArg.slice("--options=".length), "utf8"));
const BREAK = String.fromCharCode(10);
const report = [
  "inject=" + JSON.stringify(opts.inject || []),
  "global=" + ((opts.define || {}).global || "(unset)"),
  "dirname=" + ((opts.define || {})["import.meta.dirname"] || "(unset)"),
];
for (const name of opts.inject || []) {
  report.push("glue<<" + fs.readFileSync(name, "utf8").split(BREAK).join(" ") + ">>");
}
for (const entry of opts.entries) {
  const out = path.join(opts.outdir, opts.entryNames.replace("[dir]/", "").replace("[name]", entry.out).replace("[hash]", "HASH") + ".js");
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, report.join(BREAK) + BREAK);
}
`;

  /** A project of `bundles`, all built for `target`. */
  const nodeGlobals = (target: string, bundles: string[]): Record<string, string> => ({
    "PROJECT.fabr": [
      "plugin @fabr-build/js;",
      `JS_TARGET = ${target};`,
      "js_script my_bundler { entry = ./globals-bundler.js; }",
      "JS_BUNDLER = my_bundler;",
      ...bundles,
      "",
    ].join("\n"),
    "globals-bundler.js": globalsBundler,
    "main.js": 'console.log("hello");\n',
  });

  /** @return a bundle `name` carrying the node-globals flag. */
  const flagged = (name: string): string => `js_bundle ${name} { entry = ./main.js; srcs = js/node_globals; }`;
  /** @return a bundle `name` carrying no flag. */
  const bare = (name: string): string => `js_bundle ${name} { entry = ./main.js; }`;

  /** @return the bundles `names` of `project`, built by one `cp`, each read under its own name. */
  const copyBundles = (project: Record<string, string>, names: string[]): FabrResult =>
    runFabr(
      project,
      ["cp", ...names, "out"],
      names.map(name => `out/${name}/main-HASH.js`)
    );

  let browser: FabrResult;
  let esmNode: FabrResult;
  let cjsNode: FabrResult;
  beforeAll(() => {
    browser = copyBundles(
      nodeGlobals("es2021-esm-browser", [
        flagged("flagged"),
        "js_bundle declared { entry = ./main.js; srcs = js/node_globals; defines = { global = window; } }",
        bare("bare"),
      ]),
      ["flagged", "declared", "bare"]
    );
    esmNode = copyBundles(nodeGlobals("es2021-esm-node", [flagged("flagged"), bare("bare")]), ["flagged", "bare"]);
    cjsNode = copyBundles(nodeGlobals("es2021-commonjs-node", [bare("bare")]), ["bare"]);
  });

  it("stages the node-globals glue and asks for it, for a browser bundle", () => {
    const report = copiedFile(browser, "out/flagged/main-HASH.js");
    expect(browser.status, browser.stderr).to.equal(0);
    expect(report).to.contain('inject=[".fabr-node-globals.js"]');
    /* The glue must EXPORT the names: an injected module that only imports its
     * shims binds nothing while still costing every byte of them. */
    expect(report).to.contain('glue<<export { Buffer } from "buffer"; export { default as process } from "process"; >>');
    /* `global` needs no package, so it rides the define instead. */
    expect(report).to.contain("global=globalThis");
  });

  it("does nothing for a node bundle, which is already given them", () => {
    const report = copiedFile(esmNode, "out/flagged/main-HASH.js");
    expect(esmNode.status, esmNode.stderr).to.equal(0);
    expect(report).to.contain("inject=[]");
    expect(report).to.contain("global=(unset)");
  });

  it("leaves an explicitly declared `global` define alone", () => {
    const report = copiedFile(browser, "out/declared/main-HASH.js");
    expect(browser.status, browser.stderr).to.equal(0);
    expect(report).to.contain("global=window");
  });

  it("gives import.meta its CommonJS equivalents in a cjs bundle for node", () => {
    const report = copiedFile(cjsNode, "out/bare/main-HASH.js");
    expect(cjsNode.status, cjsNode.stderr).to.equal(0);
    expect(report).to.contain('inject=[".fabr-import-meta.js"]');
    expect(report).to.contain('glue<<export const import_meta_url = require("url").pathToFileURL(__filename).href; >>');
    expect(report).to.contain("dirname=__dirname");
  });

  it("leaves import.meta alone in an ES module bundle", () => {
    const report = copiedFile(esmNode, "out/bare/main-HASH.js");
    expect(esmNode.status, esmNode.stderr).to.equal(0);
    expect(report).to.contain("inject=[]");
    expect(report).to.contain("dirname=(unset)");
  });

  it("injects nothing when the flag is absent", () => {
    const report = copiedFile(browser, "out/bare/main-HASH.js");
    expect(browser.status, browser.stderr).to.equal(0);
    expect(report).to.contain("inject=[]");
    expect(report).to.contain("global=(unset)");
  });
});
