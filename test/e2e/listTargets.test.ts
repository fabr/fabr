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
import { FabrResult, runFabr } from "./harness";

/* `fabr list-targets`: the model-query verb that prints the targets declared in
 * the project (name, type and the operations its type has rules for),
 * recursively across namespaces, without building. */
describe("e2e: list-targets", () => {
  /* A `/`-qualified name (`tools/inner`) puts a target in a sub-namespace —
   * there is no `namespace` keyword; the namespace tree is formed from names. */
  const project = {
    "PROJECT.fabr": [
      "zip hello { srcs = wibble; }",
      "zip world { srcs = wobble; }",
      "zip tools/inner { srcs = deep; }",
      "script tools/run { entry = ./run.sh; }",
      "flag fast { }",
      "",
    ].join("\n"),
  };

  /* System-contributed targets (declared in core's / a plugin's lib files —
   * e.g. fabr's own driver tools in JS.fabr) are origin-filtered from the
   * default listing: it shows *your* targets. `--all` lifts the filter, and an
   * explicitly-named system target always shows (naming it is explicit
   * interest). */
  const withPlugin = {
    "PROJECT.fabr": "plugin @fabr-build/js;\nzip only { srcs = x; }\n",
  };

  /* The listing with no filter, of both projects above as one, which the
   * first tests below read. */
  let listed: FabrResult;
  beforeAll(() => {
    listed = runFabr({ "PROJECT.fabr": withPlugin["PROJECT.fabr"] + project["PROJECT.fabr"] }, ["list-targets"]);
  });

  it("lists declared targets with their types and operations, sub-namespaces qualified", () => {
    const result = listed;
    expect(result.status).to.equal(0);
    expect(result.stdout).to.match(/^hello\s+zip\s+\[build\]$/m);
    expect(result.stdout).to.match(/^world\s+zip\s+\[build\]$/m);
    /* A target in a sub-namespace carries its namespace path. */
    expect(result.stdout).to.match(/^tools\/inner\s+zip\s+\[build\]$/m);
    /* A flag is no target. */
    expect(result.stdout).not.to.match(/^fast/m);
    expect(result.stdout).to.match(/^tools\/run\s+script\s+\[run\]$/m);
    /* Nothing was built. */
    expect(result.stderr).not.to.match(/Building/);
  });

  it("excludes repository instances (not buildable targets)", () => {
    /* Declaring the js plugin brings in its `npm_repository @npm` — a repository
     * instance, which shares the target-decl shape but is not a build target, so
     * it must not appear in the target listing. */
    const result = listed;
    expect(result.status).to.equal(0);
    expect(result.stdout).to.match(/^only\s+zip\s+\[build\]$/m);
    expect(result.stdout).not.to.match(/@npm/);
  });

  it("adds source locations under -l and filters by name", () => {
    const result = runFabr(project, ["list-targets", "-l", "tools/inner"]);
    expect(result.status).to.equal(0);
    /* The filter narrows to the one named target, with its file:line:column
     * (the name `tools/inner` begins at column 5, after `zip `). */
    expect(result.stdout).to.match(/^tools\/inner\s+zip\s+\[build\]\s+PROJECT\.fabr:3:5$/m);
    expect(result.stdout).not.to.match(/^hello/m);
  });

  it("--json emits structured data (name, type, operations, location)", () => {
    const result = runFabr(project, ["list-targets", "--json"]);
    expect(result.status).to.equal(0);
    const parsed = JSON.parse(result.stdout);
    const names = parsed.targets.map((t: { name: string }) => t.name);
    expect(names).to.include.members(["hello", "world", "tools/inner"]);
    const hello = parsed.targets.find((t: { name: string }) => t.name === "hello");
    expect(hello.type).to.equal("zip");
    expect(hello.location).to.match(/PROJECT\.fabr:\d+:\d+/);
    const run = parsed.targets.find((t: { name: string }) => t.name === "tools/run");
    expect(run.operations).to.deep.equal(["run"]);
  });

  it("filters by a glob over target names, '*' within one namespace level", () => {
    const result = runFabr(project, ["list-targets", "tools/*"]);
    expect(result.status).to.equal(0);
    expect(
      result.stdout
        .trim()
        .split("\n")
        .map(line => line.split(/\s+/)[0])
    ).to.deep.equal(["tools/inner", "tools/run"]);
    const top = runFabr(project, ["list-targets", "*"]);
    expect(top.stdout).to.match(/^hello\s/m);
    expect(top.stdout).not.to.match(/^tools\//m);
  });

  it("lists nothing, without error, for a pattern matching no target", () => {
    const result = runFabr(project, ["list-targets", "nonesuch*"]);
    expect(result.status).to.equal(0);
    expect(result.stdout).to.equal("");
  });

  it("--operation keeps the targets whose type has a rule for the operation", () => {
    const result = runFabr(project, ["list-targets", "--operation", "run"]);
    expect(result.status).to.equal(0);
    expect(result.stdout).to.match(/^tools\/run\s+script\s+\[run\]$/m);
    expect(result.stdout).not.to.match(/zip/);
    const none = runFabr(project, ["list-targets", "--operation=test"]);
    expect(none.status).to.equal(0);
    expect(none.stdout).to.equal("");
  });

  it("hides system-contributed targets by default and shows them under --all", () => {
    const hidden = listed;
    expect(hidden.status).to.equal(0);
    expect(hidden.stdout).to.match(/^only\s+zip\s+\[build\]$/m);
    expect(hidden.stdout).not.to.match(/POSTCSS_DRIVER|ts\/nostrict/);
    const all = runFabr(withPlugin, ["list-targets", "--all"]);
    expect(all.status).to.equal(0);
    expect(all.stdout).to.match(/^only\s+zip\s+\[build\]$/m);
    expect(all.stdout).to.match(/^JS_BUNDLER\s+js_script\s+\[run\]$/m);
    expect(all.stdout).to.match(/^POSTCSS_DRIVER\s+js_script\s+\[run\]$/m);
  });

  it("matches system targets by a pattern only under --all", () => {
    const hidden = runFabr(withPlugin, ["list-targets", "POSTCSS_*"]);
    expect(hidden.status).to.equal(0);
    expect(hidden.stdout).to.equal("");
    const all = runFabr(withPlugin, ["list-targets", "--all", "POSTCSS_*"]);
    expect(all.stdout).to.match(/^POSTCSS_DRIVER\s+js_script\s+\[run\]$/m);
  });

  it("shows an explicitly-named system target without --all", () => {
    const result = runFabr(withPlugin, ["list-targets", "POSTCSS_DRIVER"]);
    expect(result.status).to.equal(0);
    expect(result.stdout).to.match(/^POSTCSS_DRIVER\s+js_script\s+\[run\]$/m);
    expect(result.stdout).not.to.match(/^only/m);
  });

  it("--json carries each target's origin ('system' or 'project')", () => {
    const result = runFabr(withPlugin, ["list-targets", "--json", "--all"]);
    expect(result.status).to.equal(0);
    const parsed = JSON.parse(result.stdout);
    const own = parsed.targets.find((t: { name: string }) => t.name === "only");
    expect(own.origin).to.equal("project");
    const driver = parsed.targets.find((t: { name: string }) => t.name === "POSTCSS_DRIVER");
    expect(driver.origin).to.equal("system");
  });

  it("errors on an unknown target name rather than exiting empty", () => {
    const result = runFabr(project, ["list-targets", "nonesuch"]);
    expect(result.status).to.equal(1);
    expect(result.stdout).to.equal("");
    expect(result.stderr).to.match(/No such target: nonesuch/);
  });

  it("says a name no file but one sees is private to it", () => {
    const result = runFabr({ "PROJECT.fabr": "include ./sub/BUILD.fabr;\n", "sub/BUILD.fabr": "private zip hidden { srcs = x; }\n" }, [
      "list-targets",
      "hidden",
    ]);
    expect(result.status).to.equal(1);
    expect(result.stderr).to.match(/No such target: hidden/);
    expect(result.stderr).to.match(/'hidden' is private to \S*BUILD\.fabr/);
  });
});
