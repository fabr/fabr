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

import { execFileSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { expect } from "chai";
import { copiedFile, FabrResult, HOST_NODE, runFabr, runFabrSequence, STUB_TSC, STUB_TSC_CONFIG } from "./harness";

/** @return the file `name` a batched `cp` copied, failing with the run's stderr where it copied none. */
/* The `generate` cases below share settings, so each set is one project of
 * targets with names of their own, built by one `cp` of them all: a case reads
 * only what its own target wrote, laid out under that target's name. */

/* Built under the default JS_TARGET. */
let defaultTargetRun: FabrResult;
beforeAll(() => {
  defaultTargetRun = runFabr(
    {
      ...STUB_TSC,
      "PROJECT.fabr":
        "plugin @fabr-build/js;\n\n" +
        STUB_TSC_CONFIG +
        "\njs_script run_prog { entry = runsrc:gen.js; }\n" +
        "generate run_gen { run = run_prog Ada Lovelace; output = out:**; }\n" +
        "js_script env_greet { entry = envsrc:greet.js; env = { GREETING = hello; WHO = script; } }\n" +
        "generate env_gen { run = env_greet > out.txt; env = { WHO = target; } }\n" +
        "js_script esm_prog { entry = esmsrc:gen.ts; }\n" +
        "generate esm_gen { run = esm_prog; output = out:**; }\n",
      "runsrc/gen.js":
        'require("fs").mkdirSync("out", { recursive: true });\n' +
        'require("fs").writeFileSync("out/run.json", JSON.stringify([process.version, process.execPath, process.argv.slice(2)]));\n',
      "envsrc/greet.js": "process.stdout.write(`${process.env.GREETING} ${process.env.WHO}`);\n",
      "esmsrc/gen.ts":
        'import { mkdirSync, writeFileSync } from "fs";\nmkdirSync("out", { recursive: true });\nwriteFileSync("out/msg.txt", "esm ran\\n");\n',
    },
    ["cp", "run_gen", "env_gen", "esm_gen", "dest"],
    ["dest/run_gen/run.json", "dest/env_gen/out.txt", "dest/esm_gen/msg.txt"]
  );
});

/* Built under JS_TARGET=es2020 (commonjs). */
let es2020Run: FabrResult;
beforeAll(() => {
  es2020Run = runFabr(
    {
      ...STUB_TSC,
      "PROJECT.fabr":
        "plugin @fabr-build/js;\n\n" +
        STUB_TSC_CONFIG +
        "\njs_package greeter { srcs = pkgsrc:**; }\n" +
        "js_script greeter_prog { entry = greeter; }\n" +
        "generate greet { run = greeter_prog; output = out:**; }\n" +
        "js_package multi { srcs = multisrc:**; }\n" +
        "js_script one_prog { entry = multi:one; }\n" +
        "generate one { run = one_prog; output = out:**; }\n" +
        "js_script cjs_prog { entry = cjssrc:gen.ts; }\n" +
        "generate cjs_gen { run = cjs_prog; output = out:**; }\n" +
        "js_script deps_prog { entry = depssrc:gen.ts; deps = depssrc:util.ts; }\n" +
        "generate deps_gen { run = deps_prog; output = out:**; }\n" +
        "js_script tsdeps_prog { entry = tools/gen.js; deps = Lib.js src/Names.ts; }\n" +
        "generate tsdeps_gen { run = tsdeps_prog; output = out:**; }\n" +
        "js_script json_prog { entry = jsonsrc:gen.ts; deps = data:config.json; }\n" +
        "generate json_gen { run = json_prog; output = out:**; }\n" +
        "js_package lib { srcs = libsrc:**/*.ts; }\n" +
        "js_package pnp_greeter { srcs = greetersrc:**/*.ts; deps = lib; }\n" +
        "js_script pnp_greeter_prog { entry = pnp_greeter; deps = layout/pnp; }\n" +
        "generate pnp_greet { run = pnp_greeter_prog; output = out:**; }\n",
      /* type-free "TypeScript": the stub tsc copies these to .js verbatim */
      "pkgsrc/bin/cli.ts":
        'const { greet } = require("../util");\nrequire("fs").mkdirSync("out", { recursive: true });\nrequire("fs").writeFileSync("out/greeting.txt", greet("Ada"));\n',
      "pkgsrc/util.ts": 'exports.greet = (name) => "hello, " + name + "!";\n',
      "multisrc/bin/one.ts":
        'require("fs").mkdirSync("out", { recursive: true });\nrequire("fs").writeFileSync("out/which.txt", "ran one");\n',
      "multisrc/bin/two.ts":
        'require("fs").mkdirSync("out", { recursive: true });\nrequire("fs").writeFileSync("out/which.txt", "ran two");\n',
      "cjssrc/gen.ts":
        'require("fs").mkdirSync("out", { recursive: true });\nrequire("fs").writeFileSync("out/msg.txt", "ts ran\\n");\n',
      "depssrc/gen.ts":
        'const { greet } = require("./util");\nrequire("fs").mkdirSync("out", { recursive: true });\nrequire("fs").writeFileSync("out/msg.txt", greet("Ada"));\n',
      "depssrc/util.ts": 'exports.greet = (name) => "hello, " + name + "!";\n',
      "tools/gen.js":
        'const { greet } = require("../Lib");\nrequire("fs").mkdirSync("out", { recursive: true });\nrequire("fs").writeFileSync("out/msg.txt", greet());\n',
      "Lib.js": 'const { NAME } = require("./src/Names");\nexports.greet = () => "hello, " + NAME + "!";\n',
      "src/Names.ts": 'exports.NAME = "Ada";\n',
      "jsonsrc/gen.ts":
        'const cfg = require("./config.json");\nrequire("fs").mkdirSync("out", { recursive: true });\nrequire("fs").writeFileSync("out/msg.txt", cfg.greeting);\n',
      "data/config.json": '{ "greeting": "hello from json" }\n',
      "libsrc/index.ts": 'exports.greeting = "hello";\n',
      "greetersrc/bin/cli.ts":
        'const fs = require("fs");\nfs.mkdirSync("out", { recursive: true });\n' +
        'fs.writeFileSync("out/greeting.txt", require("lib").greeting + " from " + (/[\\\\/](tree|\\.fabr-tree)[\\\\/][0-9a-f]{64}[\\\\/]bin$/.test(__dirname) ? "the pool" : __dirname));\n',
    },
    ["-DJS_TARGET=es2020", "cp", "greet", "one", "cjs_gen", "deps_gen", "tsdeps_gen", "json_gen", "pnp_greet", "dest"],
    [
      "dest/greet/greeting.txt",
      "dest/one/which.txt",
      "dest/cjs_gen/msg.txt",
      "dest/deps_gen/msg.txt",
      "dest/tsdeps_gen/msg.txt",
      "dest/json_gen/msg.txt",
      "dest/pnp_greet/greeting.txt",
    ]
  );
});

/* A js_script defines a runnable; the generic `generate` target executes it and
 * collects output. These cases exercise that pair through the real CLI. */
describe("e2e: js_script (runnable) + generate", () => {
  it("runs a loose script on the node NODE names, through the tree pool, with the command's args, and collects its output", () => {
    /* The harness points a js-plugin fixture's NODE at the node running this
     * suite; the program runs as that file, from its tree in the cache's pool. */
    const [version, execPath, args] = JSON.parse(copiedFile(defaultTargetRun, "dest/run_gen/run.json"));
    expect(version).to.equal(process.version);
    expect(execPath, "reached through the tree pool's link").to.match(
      /[\\/](?:tree|\.fabr-tree)[\\/][0-9a-f]{64}[\\/]\.fabr-host-node$/
    );
    expect(args).to.deep.equal(["Ada", "Lovelace"]);
    expect(defaultTargetRun.status, defaultTargetRun.stderr).to.equal(0);
  });

  it("runs on a program of the host NODE names, where it lies rather than through a link", () => {
    const result = runFabr(
      {
        "PROJECT.fabr":
          "plugin @fabr-build/js;\n\n" +
          `NODE = ${HOST_NODE};\n` +
          "js_script gen_prog { entry = src:gen.js; }\n" +
          "generate gen { run = gen_prog; output = out:**; }\n",
        "src/gen.js":
          'require("fs").mkdirSync("out", { recursive: true });\n' +
          'require("fs").writeFileSync("out/node.txt", process.version + " " + process.execPath);\n',
      },
      ["cat", "gen:node.txt"]
    );
    expect(result.status, result.stderr).to.equal(0);
    expect(result.stdout).to.equal(`${process.version} ${process.execPath}`);
  });

  it("launches the program with the target's env", () => {
    const result = runFabr(
      {
        "PROJECT.fabr":
          "plugin @fabr-build/js;\n\n" + 'js_script greet { entry = src:greet.js; env = { GREETING = "hello there"; } }\n',
        "src/greet.js": "process.stdout.write(process.env.GREETING);\n",
      },
      ["run", "greet"]
    );
    expect(result.status).to.equal(0);
    expect(result.stdout).to.equal("hello there");
  });

  it("launches the program with its env as a generate command, the generate target's env set over it", () => {
    expect(copiedFile(defaultTargetRun, "dest/env_gen/out.txt")).to.equal("hello target");
    expect(defaultTargetRun.status, defaultTargetRun.stderr).to.equal(0);
  });

  it("runs a built package as the entry via its declared bin (relative imports resolve)", () => {
    /* Package-mode entry: the package joins the install and its (generated,
     * by-convention) package.json bin is the entry — launched from its
     * node_modules mount, so its relative imports resolve. */
    expect(copiedFile(es2020Run, "dest/greet/greeting.txt")).to.equal("hello, Ada!");
    expect(es2020Run.status, es2020Run.stderr).to.equal(0);
  });

  it("selects a built package's bin by projection on the entry (local, multi-bin)", () => {
    /* A projection on a package entry means the RUNNABLE's entry (the written
     * form's `fabr run` meaning) — here selecting one of two by-convention
     * bins of a locally built package. */
    expect(copiedFile(es2020Run, "dest/one/which.txt")).to.equal("ran one");
    expect(es2020Run.status, es2020Run.stderr).to.equal(0);
  });

  it("compiles a TypeScript entry file and runs it (commonjs)", () => {
    /* File-mode with a `.ts` entry: it is compiled through js_compile (here the
     * stub tsc, copying .ts→.js) and its emitted `.js` is launched. es2020 is
     * commonjs, so the install's package.json type lets `require` work. */
    expect(copiedFile(es2020Run, "dest/cjs_gen/msg.txt")).to.equal("ts ran\n");
    expect(es2020Run.status, es2020Run.stderr).to.equal(0);
  });

  it("runs an ESM TypeScript entry under node (module type honored)", () => {
    /* The default target (es6-esm) makes the install ESM; the staged
     * package.json `type: module` is what lets node run the emitted `.js` with
     * `import` rather than treating it as CommonJS. */
    expect(copiedFile(defaultTargetRun, "dest/esm_gen/msg.txt")).to.equal("esm ran\n");
    expect(defaultTargetRun.status, defaultTargetRun.stderr).to.equal(0);
  });

  it("compiles source deps alongside a TypeScript entry", () => {
    /* A source (non-package) dep is a compile input: it is compiled with the
     * entry and importable as a sibling in the install. */
    expect(copiedFile(es2020Run, "dest/deps_gen/msg.txt")).to.equal("hello, Ada!");
    expect(es2020Run.status, es2020Run.stderr).to.equal(0);
  });

  it("compiles TypeScript deps of a JavaScript entry", () => {
    /* The entry and its JavaScript dep are installed as written; the
     * TypeScript dep the JavaScript requires is compiled beside them. */
    expect(copiedFile(es2020Run, "dest/tsdeps_gen/msg.txt")).to.equal("hello, Ada!");
    expect(es2020Run.status, es2020Run.stderr).to.equal(0);
  });

  it("ships a non-compilable resource dep alongside a TypeScript entry", () => {
    /* A runtime data file in `deps` (a .json tsc reads but never emits) is
     * carried into the TS-entry install at the package root, next to the compiled
     * entry, so a relative require resolves. */
    expect(copiedFile(es2020Run, "dest/json_gen/msg.txt")).to.equal("hello from json");
    expect(es2020Run.status, es2020Run.stderr).to.equal(0);
  });
});

describe("e2e: fabr run a package's bin", () => {
  it("runs a js_package via its single declared bin", () => {
    const result = runFabr(
      {
        ...STUB_TSC,
        "PROJECT.fabr": "plugin @fabr-build/js;\n\n" + STUB_TSC_CONFIG + "\njs_package tool { srcs = src:**; }\n",
        "src/bin/mytool.ts": 'process.stdout.write("tool:" + process.argv.slice(2).join(","));\n',
      },
      ["-DJS_TARGET=es2020", "run", "tool", "a", "b"]
    );
    expect(result.status).to.equal(0);
    expect(result.stdout).to.equal("tool:a,b");
  });

  it("runs a package made from its files via the bin its package.json declares", () => {
    const result = runFabr(
      {
        "PROJECT.fabr": "plugin @fabr-build/js;\n\nnpm_package vendored { srcs = vendor:**; }\n",
        "vendor/package.json": JSON.stringify({ name: "vendored", version: "1.0.0", bin: { greet: "cli.js" } }),
        "vendor/cli.js": 'process.stdout.write("greet:" + process.argv.slice(2).join(","));\n',
      },
      ["run", "vendored", "x"]
    );
    expect(result.status, result.stderr).to.equal(0);
    expect(result.stdout).to.equal("greet:x");
  });

  it("errors clearly when a package declares no bin", () => {
    const result = runFabr(
      {
        ...STUB_TSC,
        "PROJECT.fabr": "plugin @fabr-build/js;\n\n" + STUB_TSC_CONFIG + "\njs_package lib { srcs = src:**; }\n",
        "src/index.ts": "exports.x = 1;\n",
      },
      ["-DJS_TARGET=es2020", "run", "lib"]
    );
    expect(result.status).to.not.equal(0);
    expect(result.stderr).to.contain("not runnable");
  });
});

describe("e2e: fabr run — selecting an entry (multi-bin)", () => {
  const project = {
    ...STUB_TSC,
    "PROJECT.fabr": "plugin @fabr-build/js;\n\n" + STUB_TSC_CONFIG + "\njs_package multi { srcs = src:**; }\n",
    "src/bin/one.ts": 'process.stdout.write("ran one");\n',
    "src/bin/two.ts": 'process.stdout.write("ran two");\n',
  };

  it("selects a bin by its command name (package.json bin as a symlink)", () => {
    const result = runFabr(project, ["-DJS_TARGET=es2020", "run", "multi:one"]);
    expect(result.status).to.equal(0);
    expect(result.stdout).to.equal("ran one");
  });

  it("errors, naming the choices, when several bins and none selected", () => {
    const result = runFabr(project, ["-DJS_TARGET=es2020", "run", "multi"]);
    expect(result.status).to.not.equal(0);
    expect(result.stderr).to.contain("'multi' has 2 candidate entries");
    expect(result.stderr).to.contain("one");
    expect(result.stderr).to.contain("two");
  });

  it("reports a missing entry through the shared name-resolution path", () => {
    /* A literal selecting nothing is an unresolvable reference wherever it is
     * written — the same report as `cat pkg:missing`, not a runnable-specific
     * error. A glob is lenient, as everywhere, and reports as an empty result. */
    const literal = runFabr(project, ["-DJS_TARGET=es2020", "run", "multi:nope"]);
    expect(literal.status).to.not.equal(0);
    expect(literal.stderr).to.contain("Unable to resolve 'multi:nope'");
    const glob = runFabr(project, ["-DJS_TARGET=es2020", "run", "multi:bin/*.mjs"]);
    expect(glob.status).to.not.equal(0);
    expect(glob.stderr).to.contain("matched no files");
  });
});

describe("e2e: fabr run", () => {
  const project = {
    "PROJECT.fabr": "plugin @fabr-build/js;\n\njs_script hello { entry = src:hello.js; }\n",
    "src/hello.js":
      'process.stdout.write("hi " + process.argv.slice(2).join(" "));\nprocess.exit(process.argv.includes("--fail") ? 7 : 0);\n',
  };

  it("runs a runnable, passing args through to stdout", () => {
    const result = runFabr(project, ["run", "hello", "Ada", "Lovelace"]);
    expect(result.status).to.equal(0);
    expect(result.stdout).to.equal("hi Ada Lovelace");
  });

  it("propagates the program's exit code (and passes flags through)", () => {
    const result = runFabr(project, ["run", "hello", "--fail"]);
    expect(result.status).to.equal(7);
    expect(result.stdout).to.equal("hi --fail");
  });
});

describe("e2e: js_script under layout/pnp", () => {
  /* A program reading its packages through the table: what it resolved, and
   * what it can see of a node_modules tree, written to stdout. */
  const PROGRAM =
    'const fs = require("fs"), path = require("path");\n' +
    "const report = {\n" +
    '  greeting: require("lib").greeting,\n' +
    '  resolved: require.resolve("lib"),\n' +
    '  tree: fs.existsSync(path.join(__dirname, "node_modules")),\n' +
    "  pnp: process.versions.pnp,\n" +
    '  api: typeof require("pnpapi").resolveRequest,\n' +
    "};\n" +
    "process.stdout.write(JSON.stringify(report));\n";

  const project = (program: string, extra: Record<string, string> = {}): Record<string, string> => ({
    ...STUB_TSC,
    "PROJECT.fabr":
      "plugin @fabr-build/js;\n\n" +
      STUB_TSC_CONFIG +
      "\njs_package lib { srcs = libsrc:**/*.ts; }\n" +
      "js_script prog { entry = src:prog.js; deps = lib layout/pnp; }\n" +
      (extra["PROJECT.fabr"] ?? ""),
    "libsrc/index.ts": 'exports.greeting = "hello";\n',
    "src/prog.js": program,
    ...Object.fromEntries(Object.entries(extra).filter(([name]) => name !== "PROJECT.fabr")),
  });

  it("resolves the program's packages through a PnP table, with no node_modules tree", () => {
    const result = runFabr(project(PROGRAM), ["-DJS_TARGET=es2020", "run", "prog"]);
    expect(result.status, result.stderr).to.equal(0);
    const report = JSON.parse(result.stdout);
    expect(report.greeting).to.equal("hello");
    expect(report.resolved, "a tree in the pool").to.match(/[\\/](?:tree|\.fabr-tree)[\\/][0-9a-f]{64}[\\/]index\.js$/);
    expect(report.tree).to.equal(false);
    expect(report.pnp).to.equal("3");
    expect(report.api).to.equal("function");
  });

  it("resolves the packages of a node process the program starts through the same table", () => {
    const parent =
      'const { execFileSync } = require("child_process");\n' +
      'process.stdout.write(execFileSync(process.execPath, [require("path").join(__dirname, "child.js")]));\n';
    const result = runFabr(
      project(parent, {
        "PROJECT.fabr": "js_script parent { entry = src:prog.js; deps = lib layout/pnp src:child.js; }\n",
        "src/child.js": 'process.stdout.write(require("lib").greeting);\n',
      }),
      ["-DJS_TARGET=es2020", "run", "parent"]
    );
    expect(result.status, result.stderr).to.equal(0);
    expect(result.stdout).to.equal("hello");
  });

  it("runs a package entry from its tree in the pool, its dependencies resolved through the table", () => {
    expect(copiedFile(es2020Run, "dest/pnp_greet/greeting.txt")).to.equal("hello from the pool");
    expect(es2020Run.status, es2020Run.stderr).to.equal(0);
  });

  it("runs as a serve target's tool, at its install's root", () => {
    const result = runFabr(
      project('process.stdout.write(require("lib").greeting + " " + require("fs").readFileSync("page.txt", "utf8"));\n', {
        "PROJECT.fabr": "serve site { tool = prog; files = content:**; }\n",
        "content/page.txt": "page",
      }),
      ["-DJS_TARGET=es2020", "run", "site"]
    );
    expect(result.status, result.stderr).to.equal(0);
    expect(result.stdout).to.equal("hello page");
  });

  it("lays out packages holding native addons side by side under node_modules, where one requires the other", () => {
    /* Where the addon package lies, and what lies beside it there. */
    const program =
      'const fs = require("fs"), path = require("path");\n' +
      'const root = require("addon").root;\n' +
      "process.stdout.write(JSON.stringify({\n" +
      "  root,\n" +
      '  addon: fs.existsSync(path.join(root, "lib", "addon.node")),\n' +
      '  sibling: fs.existsSync(path.join(root, "..", "vips", "lib", "libvips.txt")),\n' +
      '  lib: require.resolve("lib"),\n' +
      "}));\n";
    const result = runFabr(
      project(program, {
        "PROJECT.fabr":
          "js_package vips { srcs = vipssrc:**/*.ts; resources = vipsres:**; }\n" +
          "js_package addon { srcs = addonsrc:**/*.ts; resources = addonres:**; deps = vips; }\n" +
          "js_script native { entry = src:prog.js; deps = addon lib layout/pnp; }\n",
        "vipssrc/index.ts": "exports.vips = true;\n",
        "vipsres/lib/libvips.txt": "vips",
        "vipsres/lib/libvips.node": "not really an addon either",
        "addonsrc/index.ts":
          'const fs = require("fs"), path = require("path");\n' +
          'let root = __dirname;\nwhile (!fs.existsSync(path.join(root, "package.json"))) root = path.dirname(root);\n' +
          "exports.root = root;\n",
        "addonres/lib/addon.node": "not really an addon",
      }),
      ["-DJS_TARGET=es2020", "run", "native"]
    );
    expect(result.status, result.stderr).to.equal(0);
    const report = JSON.parse(result.stdout);
    expect(report.root).to.match(/[\\/][0-9a-f]{64}[\\/]node_modules[\\/]addon$/);
    expect(report.addon).to.equal(true);
    expect(report.sibling).to.equal(true);
    expect(report.lib, "a package with no addon stays a tree of its own").to.match(/[\\/][0-9a-f]{64}[\\/]index\.js$/);
  });

  it("refuses to run staged inside another install, as a pipeline's stage is", () => {
    const result = runFabr(
      project('process.stdout.write("ran");\n', {
        "PROJECT.fabr": "generate piped { run = prog | prog; output = out:**; }\n",
      }),
      ["-DJS_TARGET=es2020", "build", "piped"]
    );
    expect(result.status).to.not.equal(0);
    expect(result.stderr).to.contain("A layout/pnp program runs only as a program of its own");
  });
});

describe("e2e: js_installation without links", () => {
  /** @return the symlinks under `dir`, relative to it. */
  const linksUnder = (dir: string): string[] =>
    fs
      .readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isSymbolicLink())
      .map(entry => path.relative(dir, path.join(entry.parentPath, entry.name)));

  /** A copied installation's symlinks, and what its `app` package printed when run. */
  interface ICopiedInstallation {
    links: string[];
    output: string;
  }

  /* One project holding an installation per layout, copied out by one `cp`;
   * each is then run with `node`, given the arguments its layout asks for. */
  const nodeArgs = new Map<string, (installed: string) => string[]>([
    ["inst_hoisted", () => []],
    ["inst_pnp", installed => ["--require", path.join(installed, ".fabr-pnp.cjs")]],
  ]);
  let copied: FabrResult;
  const installations = new Map<string, ICopiedInstallation | Error>();
  beforeAll(() => {
    [copied] = runFabrSequence(
      {
        ...STUB_TSC,
        "PROJECT.fabr":
          "plugin @fabr-build/js;\n\n" +
          STUB_TSC_CONFIG +
          "\njs_package lib { srcs = libsrc:**/*.ts; }\n" +
          "js_package app { srcs = appsrc:**/*.ts; deps = lib; }\n" +
          "js_installation inst_hoisted { deps = layout/hoisted app; }\n" +
          "js_installation inst_pnp { deps = layout/pnp app; }\n",
        "libsrc/index.ts": 'exports.greeting = "hello";\n',
        "appsrc/index.ts": 'process.stdout.write(require("lib").greeting);\n',
      },
      [
        ["-DJS_TARGET=es2020", "cp", ...nodeArgs.keys(), "out"],
        dir => {
          for (const [name, args] of nodeArgs) {
            const installed = path.join(dir, "out", name);
            try {
              const links = linksUnder(installed);
              const output = execFileSync(
                process.execPath,
                [...args(installed), path.join(installed, "node_modules", "app", "index.js")],
                {
                  cwd: dir,
                  env: {},
                }
              ).toString();
              installations.set(name, { links, output });
            } catch (e) {
              installations.set(name, e as Error);
            }
          }
        },
      ]
    );
  });

  /** @return what running the copied installation `name` gave, failing with why it could not be copied or run. */
  const runCopied = (name: string): ICopiedInstallation => {
    const installation = installations.get(name);
    if (installation instanceof Error) {
      throw new Error(`${installation.message}\n${copied.stderr}`);
    }
    expect(installation, copied.stderr).to.not.equal(undefined);
    expect(copied.status, copied.stderr).to.equal(0);
    return installation as ICopiedInstallation;
  };

  it("lays out layout/hoisted as a node_modules tree that runs as it is", () => {
    expect(runCopied("inst_hoisted")).to.deep.equal({ links: [], output: "hello" });
  });

  it("lays out layout/pnp as a PnP installation holding its trees, run with its preload", () => {
    expect(runCopied("inst_pnp")).to.deep.equal({ links: [], output: "hello" });
  });
});
