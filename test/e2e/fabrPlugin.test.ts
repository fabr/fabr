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
import { copiedFile, runFabr, STUB_TSC, STUB_TSC_CONFIG } from "./harness";

/* A plugin a project builds itself: a `fabr_plugin` of its code, the
 * `js_package` it extends. The stub compiler copies sources verbatim, so the rule module is
 * written as the CommonJS it is built as. */
const GREETING_RULE = `const core = require("@fabr-build/core");
exports.default = {
  evaluate: context =>
    context.getProperty("text").then(text => new core.FileSet(new Map([["greeting.txt", core.MemoryFile.from(text.toString().toUnmaskedString() + "\\n")]]))),
};
`;

/** A project using the plugin `greeter` it builds, with `extra` appended to its PROJECT.fabr. */
function project(extra = ""): Record<string, string> {
  return {
    ...STUB_TSC,
    "PROJECT.fabr":
      "plugin @fabr-build/js;\nplugin greeter;\n\n" +
      STUB_TSC_CONFIG +
      "JS_TARGET = es2020;\n" +
      "fabr_plugin greeter { srcs = plugin/src:**/*.ts; exports = plugin/src:rules/*.ts; libs = plugin/lib/GREET.fabr; }\n" +
      "greeting hello { text = Hello; }\n" +
      "notes = notes.txt;\n" +
      extra,
    "plugin/src/rules/Greeting.ts": GREETING_RULE,
    "plugin/lib/GREET.fabr": "targetdef greeting {\n  text = STRING;\n}\n\nrule greeting g = greeter:rules/Greeting;\n",
    "notes.txt": "notes\n",
  };
}

/** @return the file `name` a `cp` copied, failing with the run's stderr where it copied none. */
describe("e2e: a plugin built in the project", () => {
  it("builds the plugin's code when its rule is first used, and builds a target with it", () => {
    const result = runFabr(project(), ["cat", "hello:greeting.txt"]);
    expect(result.stderr).to.not.match(/^error/m);
    expect(result.status).to.equal(0);
    expect(result.stdout).to.equal("Hello\n");
  });

  it("builds a plugin's resources with its own rules, used at a stage without them", () => {
    const files = project("STAGE = 1;\ngreeting welcome { text = Welcome; }\n");
    files["PROJECT.fabr"] = files["PROJECT.fabr"]
      .replace("plugin greeter;", "plugin greeter<STAGE=0>;")
      .replace("libs = plugin/lib/GREET.fabr; }", "libs = plugin/lib/GREET.fabr; resources<STAGE=1> = welcome; }");
    const result = runFabr(files, ["cat", "greeter:greeting.txt"]);
    expect(result.stderr).to.not.match(/^error/m);
    expect(result.status).to.equal(0);
    expect(result.stdout).to.equal("Welcome\n");
  });

  it("reports a plugin whose resources need its own rules, unstaged, as a cycle", () => {
    const files = project("greeting welcome { text = Welcome; }\n");
    files["PROJECT.fabr"] = files["PROJECT.fabr"].replace(
      "libs = plugin/lib/GREET.fabr; }",
      "libs = plugin/lib/GREET.fabr; resources = welcome; }"
    );
    const result = runFabr(files, ["cat", "hello:greeting.txt"]);
    expect(result.status).to.not.equal(0);
    expect(result.stderr).to.match(/[Cc]ircular|cycle/);
  });

  it("builds nothing of the plugin where nothing uses its rules", () => {
    const result = runFabr(project(), ["cat", "notes"]);
    expect(result.status).to.equal(0);
    expect(result.stdout).to.equal("notes\n");
    expect(result.stderr).to.not.match(/(Building|Compiling) greeter/);
  });

  it("packages the plugin as its code with its .fabr files, its package.json naming it a plugin", () => {
    const copied = runFabr(
      project(),
      ["cp", "greeter", "out"],
      ["out/greeter/plugin/lib/GREET.fabr", "out/greeter/rules/Greeting.js", "out/greeter/package.json"]
    );
    for (const name of ["plugin/lib/GREET.fabr", "rules/Greeting.js", "package.json"]) {
      copiedFile(copied, `out/greeter/${name}`);
    }
    expect(copied.status).to.equal(0);
    const manifest = JSON.parse(copiedFile(copied, "out/greeter/package.json"));
    expect(manifest.name).to.equal("greeter");
    expect(manifest["@fabr-build/plugin"]).to.deep.equal({ libs: ["plugin/lib/GREET.fabr"] });
  });

  it("lists a plugin's optional libs in its package.json, and reads one only where it is included", () => {
    const files = project("include greeter:plugin/lib/opt/farewell.fabr;\nfarewell bye { text = Goodbye; }\n");
    files["PROJECT.fabr"] = files["PROJECT.fabr"].replace(
      "libs = plugin/lib/GREET.fabr;",
      "libs = plugin/lib/GREET.fabr; optional_libs = plugin/lib/opt/*.fabr;"
    );
    files["plugin/lib/opt/farewell.fabr"] = "targetdef farewell {\n  text = STRING;\n}\n\nrule farewell f = greeter:rules/Greeting;\n";
    /* Not valid fabr: the project would fail to load if it were read. */
    files["plugin/lib/opt/unused.fabr"] = "{ not fabr\n";
    const result = runFabr(files, ["cp", "greeter", "bye", "out"], ["out/greeter/package.json", "out/bye/greeting.txt"]);
    const manifest = JSON.parse(copiedFile(result, "out/greeter/package.json"));
    expect(manifest["@fabr-build/plugin"]).to.deep.equal({
      libs: ["plugin/lib/GREET.fabr"],
      optional_libs: ["plugin/lib/opt/farewell.fabr", "plugin/lib/opt/unused.fabr"],
    });
    expect(result.stderr).to.not.match(/^error/m);
    expect(copiedFile(result, "out/bye/greeting.txt")).to.equal("Goodbye\n");
  });

  it("lists each type with the plugin it comes from, and an optional lib's with its include, where asked to read them", () => {
    const files = project();
    files["PROJECT.fabr"] = files["PROJECT.fabr"].replace(
      "libs = plugin/lib/GREET.fabr;",
      "libs = plugin/lib/GREET.fabr; optional_libs = plugin/lib/opt/*.fabr;"
    );
    files["plugin/lib/opt/farewell.fabr"] = "targetdef farewell {\n  text = STRING;\n}\n\nrule farewell f = greeter:rules/Greeting;\n";
    const typesOf = (args: string[]): Map<string, { plugin?: string; include?: string }> => {
      const result = runFabr(files, args);
      expect(result.stderr).to.not.match(/^error/m);
      const doc = JSON.parse(result.stdout) as { targetdefs: Array<{ name: string; plugin?: string; include?: string }> };
      return new Map(doc.targetdefs.map(({ name, plugin, include }) => [name, { plugin, include }]));
    };
    const plain = typesOf(["list-all", "--json"]);
    expect(plain.get("greeting")).to.deep.equal({ plugin: "greeter", include: undefined });
    expect(plain.get("generate")).to.deep.equal({ plugin: undefined, include: undefined });
    expect(plain.has("farewell")).to.equal(false);
    const all = typesOf(["list-all", "--include-optional", "--json"]);
    expect(all.get("farewell")).to.deep.equal({ plugin: "greeter", include: "greeter:plugin/lib/opt/farewell.fabr" });
    expect(all.get("greeting")).to.deep.equal({ plugin: "greeter", include: undefined });
  });

  it("uses an installed plugin by a name the project gives it, its rules naming it as itself", () => {
    const files = {
      ...STUB_TSC,
      "PROJECT.fabr":
        "@boot = @fabr-home:@fabr-build;\nplugin @boot/js;\n\n" + STUB_TSC_CONFIG + "js_package lib { srcs = src:**/*.ts; }\n",
      "src/index.ts": "exports.x = 1;\n",
    };
    const result = runFabr(files, ["ls", "lib"]);
    expect(result.stderr).to.not.match(/^error/m);
    expect(result.status).to.equal(0);
    expect(result.stdout.split("\n")).to.include("index.js");
  });

  it("uses an installed plugin named through @fabr-home", () => {
    const files = {
      ...STUB_TSC,
      "PROJECT.fabr": "plugin @fabr-home:@fabr-build/js;\n\n" + STUB_TSC_CONFIG + "js_package lib { srcs = src:**/*.ts; }\n",
      "src/index.ts": "exports.x = 1;\n",
    };
    const result = runFabr(files, ["ls", "lib"]);
    expect(result.stderr).to.not.match(/^error/m);
    expect(result.status).to.equal(0);
    expect(result.stdout.split("\n")).to.include("index.js");
  });

  it("refuses two uses of one plugin under different names", () => {
    const files = {
      "PROJECT.fabr": "@boot = @fabr-home:@fabr-build;\nplugin @boot/js;\nplugin @fabr-build/js;\n",
      "notes.txt": "x\n",
    };
    const result = runFabr(files, ["cat", "notes.txt"]);
    expect(result.status).to.not.equal(0);
    expect(result.stderr).to.match(/Plugin '@fabr-build\/js' is a second plugin named '@fabr-build\/js'/);
  });

  it("refuses an installed package its package.json does not mark a plugin", () => {
    const result = runFabr({ "PROJECT.fabr": "plugin @fabr-build/js-tools;\n", "notes.txt": "x\n" }, ["cat", "notes.txt"]);
    expect(result.status).to.not.equal(0);
    expect(result.stderr).to.match(
      /Package '@fabr-build\/js-tools' is not a fabr plugin: its package.json has no "@fabr-build\/plugin"/
    );
  });

  it("reports why a plugin's code failed to build where its rule is used", () => {
    const files = project();
    files["PROJECT.fabr"] = files["PROJECT.fabr"].replace("fabr_plugin greeter {", "fabr_plugin greeter { deps = no_such_dep;");
    const result = runFabr(files, ["cat", "hello:greeting.txt"]);
    expect(result.status).to.not.equal(0);
    expect(result.stderr).to.match(/no_such_dep/);
  });

  it("refuses a plugin name that is a scope rather than a package", () => {
    const result = runFabr({ "PROJECT.fabr": "plugin @fabr-home:@fabr-build;\n", "notes.txt": "x\n" }, ["cat", "notes.txt"]);
    expect(result.status).to.not.equal(0);
    expect(result.stderr).to.match(/Plugin '@fabr-home:@fabr-build' names no package/);
  });

  it("reports libs that name no file at the plugin's declaration of them", () => {
    const files = project();
    delete files["plugin/lib/GREET.fabr"];
    const result = runFabr(files, ["cat", "hello:greeting.txt"]);
    expect(result.status).to.not.equal(0);
    expect(result.stderr).to.match(/Included file not found: plugin\/lib\/GREET\.fabr/);
  });
});
