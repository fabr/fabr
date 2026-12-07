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
import { runFabr, runMarker, STUB_TSC, STUB_TSC_CONFIG } from "./harness";

/* `fabr test` keys a test file's run on what it read of its packages, under
 * each layout: each run's sources are unique to it, so its first run is a
 * miss, and each test records that it ran in a marker file outside the project. */

/* jest caps each test at `testTimeout` (30s); the fabr runner bounds tests
 * itself. Called as a BARE `jest`: under real jest the object is injected into
 * MODULE scope and is not on globalThis. `@types/jest` rides the e2e target's
 * deps, so the bare name type-checks under the fabr compile too. */
jest.setTimeout(90000);

describe("e2e: fabr test keys a run on the packages it read", () => {
  for (const layout of ["node_modules", "pnp"]) {
    it(`serves a test run from the cache when a dependency changes only in files no test read (layout/${layout})`, () => {
      const { marker, ran } = runMarker();
      const unique = `${process.pid}-${Date.now()}`;
      const files = (other: string): Record<string, string> => ({
        ...STUB_TSC,
        "PROJECT.fabr":
          "plugin @fabr-build/js;\n\n" +
          STUB_TSC_CONFIG +
          "\njs_package lib { srcs = libsrc:**/*.ts; }\n" +
          `js_package thing {\n  srcs = src:**/*.ts;\n  tests = src:**/*.test.ts;\n  deps = lib;\n  test_deps = layout/${layout};\n  test_env = { MARKER = '${marker}'; }\n}\n`,
        "libsrc/index.ts": `exports.greeting = "${unique}";\n`,
        "libsrc/other.ts": `exports.other = "${other}";\n`,
        "src/a.test.ts":
          'require("lib");\nrequire("fs").appendFileSync(process.env.MARKER, "a\\n");\ndescribe("a", () => { it("is", () => {}); });\n',
      });
      expect(runFabr(files(unique), ["-DJS_TARGET=es2020", "test", "thing"]).status).to.equal(0);
      expect(ran()).to.deep.equal(["a"]);
      /* The package changed, in a file the test never loaded: the run's key
       * names what was read, so the entry stands and nothing runs. */
      const changed = runFabr(files(`${unique}-changed`), ["-DJS_TARGET=es2020", "test", "thing"]);
      expect(changed.status, changed.stderr).to.equal(0);
      expect(ran(), "no test read the changed file").to.deep.equal([]);
      expect(changed.stderr).to.contain("1 test passed");
    });
  }

  for (const layout of ["node_modules", "pnp"]) {
    it(`runs again a test that looked for a package it did not find, once the package is there (layout/${layout})`, () => {
      const { marker, ran } = runMarker();
      const unique = `${process.pid}-${Date.now()}`;
      const files = (withOpt: boolean): Record<string, string> => ({
        ...STUB_TSC,
        "PROJECT.fabr":
          "plugin @fabr-build/js;\n\n" +
          STUB_TSC_CONFIG +
          "\njs_package lib { srcs = libsrc:**/*.ts; }\n" +
          (withOpt ? "js_package opt { srcs = optsrc:**/*.ts; }\n" : "") +
          `js_package thing {\n  srcs = src:**/*.ts;\n  tests = src:**/*.test.ts;\n  deps = lib${withOpt ? " opt" : ""};\n  test_deps = layout/${layout};\n  test_env = { MARKER = '${marker}'; }\n}\n`,
        "libsrc/index.ts": `exports.greeting = "${unique}";\n`,
        "optsrc/index.ts": 'exports.v = "opt";\n',
        "src/a.test.ts":
          'require("lib");\nlet v; try { v = require("opt").v; } catch { v = "none"; }\n' +
          'require("fs").appendFileSync(process.env.MARKER, "a:" + v + "\\n");\ndescribe("a", () => { it("is", () => {}); });\n',
      });
      expect(runFabr(files(false), ["-DJS_TARGET=es2020", "test", "thing"]).status).to.equal(0);
      expect(ran()).to.deep.equal(["a:none"]);
      /* The lookup that found nothing is a row of the key, absent; the package
       * appearing makes it present. */
      const added = runFabr(files(true), ["-DJS_TARGET=es2020", "test", "thing"]);
      expect(added.status, added.stderr).to.equal(0);
      expect(ran(), "the test looked for the package").to.deep.equal(["a:opt"]);
    });
  }

  for (const layout of ["node_modules", "pnp"]) {
    it(`keys a test that probed a directory within a package on that directory, not the whole input (layout/${layout})`, () => {
      const { marker, ran } = runMarker();
      const unique = `${process.pid}-${Date.now()}`;
      const files = (other: string): Record<string, string> => ({
        ...STUB_TSC,
        "PROJECT.fabr":
          "plugin @fabr-build/js;\n\n" +
          STUB_TSC_CONFIG +
          "\njs_package lib { srcs = libsrc:**/*.ts; }\n" +
          `js_package thing {\n  srcs = src:**/*.ts;\n  tests = src:**/*.test.ts;\n  deps = lib;\n  test_deps = layout/${layout};\n  test_env = { MARKER = '${marker}'; }\n}\n`,
        "libsrc/index.ts": `exports.greeting = "${unique}";\n`,
        "libsrc/sub/a.ts": "exports.a = 1;\n",
        "libsrc/sub/zz.ts": `exports.other = "${other}";\n`,
        "src/a.test.ts":
          'const fs = require("fs"); const path = require("path");\n' +
          'const present = fs.existsSync(path.join(path.dirname(require.resolve("lib")), "sub"));\n' +
          'fs.appendFileSync(process.env.MARKER, "a:" + present + "\\n");\ndescribe("a", () => { it("is", () => {}); });\n',
      });
      expect(runFabr(files(unique), ["-DJS_TARGET=es2020", "test", "thing"]).status).to.equal(0);
      expect(ran()).to.deep.equal(["a:true"]);
      /* The probe found a directory within the package: it is read as the
       * least file there, which the change does not touch. */
      const changed = runFabr(files(`${unique}-changed`), ["-DJS_TARGET=es2020", "test", "thing"]);
      expect(changed.status, changed.stderr).to.equal(0);
      expect(ran(), "the probe reads no changed file").to.deep.equal([]);
    });
  }
});
