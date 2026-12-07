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
import { FabrResult, runFabr, STUB_TSC, STUB_TSC_CONFIG } from "./harness";

/* `fabr deps` prints the dependency tree of what each name denotes. A target's
 * tree is read from what its rule says it requires, so it follows whichever
 * rule the name's configuration selects. Nothing is built, since each package
 * a target depends on is stated by its own rule. */
const PROJECT =
  "plugin @fabr-build/js;\n\n" +
  STUB_TSC_CONFIG +
  "\njs_package deps_base { srcs = base:**; }\n" +
  "js_package deps_helper { srcs = helper:**; }\n" +
  "js_package deps_lib { srcs = lib:**; deps = deps_base; }\n" +
  "js_package deps_app { srcs = app:**; tests = app:**/*.test.ts; deps = deps_lib deps_base; test_deps = deps_helper; }\n" +
  "js_script deps_tool { entry = tool/main.ts; deps = deps_lib; }\n" +
  "catalog @deps_cat { deps = deps_lib; }\n" +
  "js_package deps_viacat { srcs = viacat:**; deps = @deps_cat:deps_lib; }\n" +
  "DEPS_ALL = deps_lib deps_helper;\n" +
  "targetdef deps_bundle_type { deps = PACKAGES; }\n" +
  "rule deps_bundle_type b = inst { js_installation inst { deps = b.deps deps_helper; } }\n" +
  "deps_bundle_type deps_bundle { deps = deps_lib; }\n" +
  "npm_package deps_vendored { srcs = vendored:**; deps = deps_base; }\n" +
  "js_package deps_onvendored { srcs = onvendored:**; deps = deps_vendored; }\n";
const FILES = {
  ...STUB_TSC,
  /* Type-free "TypeScript": the stub tsc copies it to .js verbatim. */
  "base/index.ts": 'exports.base = "deps e2e base";\n',
  "helper/index.ts": 'exports.helper = "deps e2e helper";\n',
  "lib/index.ts": 'exports.lib = "deps e2e lib";\n',
  "app/index.ts": 'exports.app = "deps e2e app";\n',
  "app/index.test.ts": 'it("deps e2e", () => {});\n',
  "tool/main.ts": 'process.stdout.write("deps e2e tool\\n");\n',
  "viacat/index.ts": 'exports.viacat = "deps e2e viacat";\n',
  /* Its manifest lists a requirement its target does not write: the package requires what `deps` writes. */
  "vendored/package.json": JSON.stringify({ name: "vendored", version: "1.0.0", dependencies: { "deps-unread": "^9.0.0" } }),
  "vendored/index.js": 'exports.vendored = "deps e2e vendored";\n',
  "onvendored/index.ts": 'exports.onvendored = "deps e2e onvendored";\n',
};

/* The names whose trees are asked for together, in one `fabr deps`. */
const ASKED = [
  "deps_app",
  "deps_onvendored",
  "deps_app<BUILD_OPERATION=test>",
  "deps_lib<BUILD_OPERATION=run>",
  "deps_tool",
  "deps_base",
  "deps_files",
  "deps_bundle",
  "deps_viacat",
  "DEPS_ALL",
  "@deps_cat",
];

/**
 * Get the trees of `names`, consecutive among `asked`, from the output of one
 * `fabr deps` of every name in `asked`: from the line naming the first to the
 * end of the last's tree, as `fabr deps` of those names alone prints them.
 */
function treesOf(stdout: string, asked: string[], names: string[]): string {
  const starts: number[] = [];
  for (const name of asked) {
    const leading = starts.length === 0 && stdout.startsWith(`${name}\n`);
    const line = leading ? -1 : stdout.indexOf(`\n${name}\n`, starts[starts.length - 1] ?? 0);
    expect(leading || line >= 0, `the tree of ${name} in:\n${stdout}`).to.equal(true);
    starts.push(line + 1);
  }
  const first = asked.indexOf(names[0]);
  const last = first + names.length - 1;
  expect(asked.slice(first, last + 1)).to.deep.equal(names);
  if (last === asked.length - 1) {
    return stdout.slice(starts[first]);
  }
  const trees = stdout.slice(starts[first], starts[last + 1]);
  expect(trees.endsWith("\n\n"), `the blank line after ${names[names.length - 1]}`).to.equal(true);
  return trees.slice(0, -1);
}

describe("e2e: fabr deps", () => {
  let asked: FabrResult;
  beforeAll(() => {
    asked = runFabr(
      {
        "PROJECT.fabr": PROJECT + "script deps_files { entry = ./tool.sh; deps = deps_lib:**; }\n",
        ...FILES,
        "tool.sh": "echo tool\n",
      },
      ["-DJS_TARGET=es2020", "deps", ...ASKED]
    );
  });

  /** @return the trees of `names`, consecutive in {@link ASKED}, as the one `fabr deps` printed them. */
  function askedTrees(...names: string[]): string {
    expect(asked.status, asked.stderr).to.equal(0);
    return treesOf(asked.stdout, ASKED, names);
  }

  it("shows each catalog a name names with what it pins, one or several", () => {
    const catalogs = {
      ...FILES,
      "PROJECT.fabr": `${PROJECT}catalog cats/c { deps = deps_lib; }\ncatalog cats/d { deps = deps_helper; }\nCATS = cats/c cats/d;\n`,
    };
    const names = ["cats/*", "CATS"];
    const result = runFabr(catalogs, ["deps", ...names]);
    expect(result.status, result.stderr).to.equal(0);
    for (const name of names) {
      const tree = treesOf(result.stdout, names, [name]);
      expect(tree, name).to.match(/cats\/c\n│ +└── deps_lib/);
      expect(tree, name).to.match(/cats\/d\n +└── deps_helper/);
    }
  });

  it("prints a target's dependency tree without building the target", () => {
    expect(askedTrees("deps_app")).to.equal(
      /* A build reads `test_deps` for its loose files alone, so it resolves none
       * of the packages they name. Those are the test's (see the next case). */
      [
        "deps_app",
        "deps",
        "├── deps_lib<JS_TARGET=es2020>",
        "│   └── deps_base<JS_TARGET=es2020>",
        "└── deps_base<JS_TARGET=es2020>",
        "",
      ].join("\n")
    );
    expect(asked.stderr, "nothing is compiled, the packages it depends on included").to.not.contain("Compiling");
  });

  it("shows a package made from its files as requiring what is written for it, not what its manifest says", () => {
    expect(askedTrees("deps_onvendored")).to.equal(
      ["deps_onvendored", "deps", "└── deps_vendored<JS_TARGET=es2020>", "    └── deps_base<JS_TARGET=es2020>", ""].join("\n")
    );
  });

  it("asks under the configuration a name requires", () => {
    expect(askedTrees("deps_app<BUILD_OPERATION=test>")).to.equal(
      [
        "deps_app<BUILD_OPERATION=test>",
        "deps",
        "├── deps_lib<JS_TARGET=es2020>",
        "│   └── deps_base<JS_TARGET=es2020>",
        "└── deps_base<JS_TARGET=es2020>",
        "test_deps",
        "└── deps_helper<JS_TARGET=es2020>",
        "",
      ].join("\n")
    );
    expect(asked.stderr, "no test is run").to.not.contain("Testing deps_app");
    expect(asked.stderr).to.not.contain("Compiling");
  });

  it("shows a target whose rule requires it under another operation by what it requires there", () => {
    expect(askedTrees("deps_lib<BUILD_OPERATION=run>")).to.equal(
      ["deps_lib<BUILD_OPERATION=run>", "deps", "└── deps_base<JS_TARGET=es2020>", ""].join("\n")
    );
    expect(asked.stderr).to.not.contain("Compiling");
  });

  it("asks a target with no build rule under the operation it has", () => {
    expect(askedTrees("deps_tool", "deps_base")).to.equal(
      [
        "deps_tool",
        "deps",
        "└── deps_lib<JS_TARGET=es2020>",
        "    └── deps_base<JS_TARGET=es2020>",
        "",
        "deps_base",
        "No dependencies",
        "",
      ].join("\n")
    );
  });

  it("shows a target another reads for its files as part of it, with everything it requires", () => {
    expect(askedTrees("deps_files")).to.equal(
      ["deps_files", "deps", "└── deps_lib<JS_TARGET=es2020>", "    └── deps_base<JS_TARGET=es2020>", ""].join("\n")
    );
    expect(asked.stderr).to.not.contain("Compiling");
  });

  it("shows a target a rule written in .fabr builds by the target's properties and the rule", () => {
    expect(askedTrees("deps_bundle")).to.equal(
      [
        "deps_bundle",
        "deps",
        "└── deps_lib<JS_TARGET=es2020>",
        "    └── deps_base<JS_TARGET=es2020>",
        "required by deps_bundle_type rule",
        "└── deps_helper<JS_TARGET=es2020>",
        "",
      ].join("\n")
    );
    expect(asked.stderr).to.not.contain("Compiling");
  });

  it("reads through a catalog and a global, and shows a catalog by its requirements, still building nothing", () => {
    expect(askedTrees("deps_viacat", "DEPS_ALL", "@deps_cat")).to.equal(
      [
        "deps_viacat",
        "deps",
        "└── deps_lib<JS_TARGET=es2020>",
        "    └── deps_base<JS_TARGET=es2020>",
        "",
        "DEPS_ALL",
        "├── deps_lib<JS_TARGET=es2020>",
        "│   └── deps_base<JS_TARGET=es2020>",
        "└── deps_helper<JS_TARGET=es2020>",
        "",
        "@deps_cat",
        "deps",
        "└── deps_lib<JS_TARGET=es2020>",
        "    └── deps_base<JS_TARGET=es2020>",
        "",
      ].join("\n")
    );
    expect(asked.stderr).to.not.contain("Compiling");
  });

  it("marks the versions that conflict, without failing, where a build refuses them", () => {
    /* Each line names the configuration a target is built in, so the two
     * builds of deps_base read apart on the lines as in the note. */
    const project =
      PROJECT +
      "js_package deps_lib2 { srcs = helper:**; deps = deps_base<JS_TARGET=es2022>; }\n" +
      "js_package deps_conf { srcs = app:**; deps = deps_lib deps_lib2; }\n" +
      "DEPS_CONF = deps_lib deps_lib2;\n";
    const shown = runFabr({ "PROJECT.fabr": project, ...FILES }, ["-DJS_TARGET=es2020", "deps", "deps_conf"]);
    /* A name that is no target is one unnamed section, its conflicts marked the same. */
    const global = runFabr({ "PROJECT.fabr": project, ...FILES }, ["-DJS_TARGET=es2020", "deps", "DEPS_CONF"]);
    expect(global.status, global.stderr).to.equal(0);
    expect(global.stdout).to.contain("│   └── deps_base<JS_TARGET=es2020> (!)\n");
    expect(global.stdout).to.contain(
      "(!) conflicting in DEPS_CONF:\n  deps_base: deps_base<JS_TARGET=es2020>, deps_base<JS_TARGET=es2022>\n"
    );
    expect(shown.status, shown.stderr).to.equal(0);
    expect(shown.stdout).to.equal(
      [
        "deps_conf",
        "deps",
        "├── deps_lib<JS_TARGET=es2020>",
        "│   └── deps_base<JS_TARGET=es2020> (!)",
        "└── deps_lib2<JS_TARGET=es2020>",
        "    └── deps_base<JS_TARGET=es2022> (!)",
        "",
        "(!) conflicting in deps_conf:",
        "  deps_base: deps_base<JS_TARGET=es2020>, deps_base<JS_TARGET=es2022>",
        "",
        "(!) - conflicting versions: refused where the target is built",
        "",
      ].join("\n")
    );
    const built = runFabr({ "PROJECT.fabr": project, ...FILES }, ["-DJS_TARGET=es2020", "build", "deps_conf"]);
    expect(built.status).to.not.equal(0);
    expect(built.stderr).to.contain("deps_base is required as 'deps_base<JS_TARGET=es2020>' and as 'deps_base<JS_TARGET=es2022>'");
  });

  it("builds through a catalog what it resolved as stated", () => {
    /* The catalog resolves `deps_lib` as its rule states it, and the consumer
     * is given its build. The two must be one package, requirements included. */
    const result = runFabr({ "PROJECT.fabr": PROJECT, ...FILES }, ["-DJS_TARGET=es2020", "build", "deps_viacat"]);
    expect(result.status, result.stderr).to.equal(0);
    expect(result.stderr).to.contain("Compiling deps_lib");
  });

  it("reports a package that fails to build through a catalog as that package's failure", () => {
    const result = runFabr(
      {
        "PROJECT.fabr":
          PROJECT +
          "js_package deps_bad { srcs = bad:**; }\ncatalog @deps_badcat { deps = deps_bad; }\njs_package deps_usesbad { srcs = app:**; deps = @deps_badcat:deps_bad; }\n",
        ...FILES,
        "bad/index.ts": 'exports.bad = "deps e2e bad";\n',
        "bad/package.json": "{ not json",
      },
      ["-DJS_TARGET=es2020", "build", "deps_usesbad"]
    );
    expect(result.status).to.not.equal(0);
    expect(result.stderr).to.contain("package.json");
    expect(result.stderr).to.contain("deps_bad");
    expect(result.stderr).to.contain("required by deps_usesbad");
  });

  it("names every package between a dependency that fails to build and the one asked for", () => {
    /* The package asked for holds the whole graph and builds each package in
     * it, so the failure reaches it both along the chain and straight from the
     * package that failed. One route is reported, and it is the whole chain. */
    const result = runFabr(
      {
        "PROJECT.fabr":
          PROJECT +
          "js_package deps_bad { srcs = bad:**; }\n" +
          "js_package deps_one { srcs = lib:**; deps = deps_bad; }\n" +
          "js_package deps_two { srcs = helper:**; deps = deps_one; }\n" +
          "js_package deps_three { srcs = app:**; deps = deps_two; }\n",
        ...FILES,
        "bad/index.ts": 'exports.bad = "deps e2e bad";\n',
        "bad/package.json": "{ not json",
      },
      ["-DJS_TARGET=es2020", "build", "deps_three"]
    );
    expect(result.status).to.not.equal(0);
    const hops = [...result.stderr.matchAll(/required by (\S+(?: \S+)?)$/gm)].map(match => match[1]);
    expect(hops).to.deep.equal(["deps_one deps", "deps_two deps", "deps_three deps"]);
  });

  it("refuses a path, which names files rather than a target, and a pattern matching nothing", () => {
    for (const [name, message] of [
      ["./app", "'./app' names files, not a target or a package"],
      ["deps_*", "'deps_*' matched nothing"],
    ]) {
      const result = runFabr({ "PROJECT.fabr": PROJECT, ...FILES }, ["-DJS_TARGET=es2020", "deps", name]);
      expect(result.status).to.not.equal(0);
      expect(result.stderr).to.contain(message);
      expect(result.stdout).to.not.contain("No dependencies");
    }
  });
});
