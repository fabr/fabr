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
import { runFabr, STUB_TSC, STUB_TSC_CONFIG } from "./harness";

/* A js_package's `exports` names its public entry points as the sources they
 * compile from; fabr publishes each at the subpath its emitted file already sits
 * at. Declaring none leaves the package as it was — main/types by convention and
 * every emitted file reachable. */
describe("e2e: js_package exports", () => {
  const base = {
    ...STUB_TSC,
    "src/index.ts": "export const x = 1;\n",
    "src/internal.ts": "export const secret = 2;\n",
    "src/api/v1.ts": "export const v = 1;\n",
  };

  it("compiles an entry point that srcs does not cover", () => {
    /* `exports` is a compile input in its own right (js_bundle's `entry` has the
     * same relation to its `srcs`), so a package may name one that `srcs` misses.
     * Naming a file BOTH ways is not a conflict — a union is by file identity. */
    const project = {
      ...base,
      "PROJECT.fabr":
        "plugin @fabr-build/js;\n\n" +
        STUB_TSC_CONFIG +
        "\njs_package thing { srcs = src:index.ts; exports = src:index.ts src:api/v1.ts; }\n",
    };
    const listed = runFabr(project, ["-DJS_TARGET=es2020", "ls", "thing"]);
    expect(listed.status).to.equal(0);
    const files = listed.stdout.split("\n");
    expect(files).to.contain("api/v1.js");
    expect(files).to.not.contain("internal.js");
    /* A single-format build ships one format: nothing of a dual build's. */
    expect(files).to.contain("index.js");
    expect(files.filter(name => name.endsWith(".mjs"))).to.have.length(0);

    const pkg = JSON.parse(runFabr(project, ["-DJS_TARGET=es2020", "cat", "thing:package.json"]).stdout);
    expect(Object.keys(pkg.exports)).to.deep.equal([".", "./api/v1", "./package.json"]);
  });

  it("publishes an entry point renamed in exports at the subpath its new name gives", () => {
    /* The renamed files stay where `srcs` and `resources` put them; only the
     * subpaths they are published at change. */
    const project = {
      ...base,
      "lib/version.cjs": "exports.version = 1;\n",
      "PROJECT.fabr":
        "plugin @fabr-build/js;\n\n" +
        STUB_TSC_CONFIG +
        "\njs_package thing { srcs = src:**/*.ts; resources = lib/version.cjs;\n" +
        "  exports = src:api/v1.ts -> v1.ts lib/version.cjs -> index.cjs; }\n",
    };
    const listed = runFabr(project, ["-DJS_TARGET=es2020", "ls", "thing"]);
    expect(listed.status, listed.stderr).to.equal(0);
    const files = listed.stdout.split("\n");
    expect(files).to.contain("api/v1.js");
    expect(files).to.contain("lib/version.cjs");
    expect(files).to.not.contain("v1.js");

    const pkg = JSON.parse(runFabr(project, ["-DJS_TARGET=es2020", "cat", "thing:package.json"]).stdout);
    expect(Object.keys(pkg.exports)).to.deep.equal([".", "./v1", "./package.json"]);
    expect(pkg.exports["."]).to.equal("./lib/version.cjs");
    expect(JSON.stringify(pkg.exports["./v1"])).to.contain('"./api/v1.js"');
  });
});
