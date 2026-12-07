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

/* `fabr test` of what a run keeps: a red run's result, kept until
 * --retry-failed, and the test stabilities that run a file again or every
 * time. Each test records that it ran in a marker file outside the project. */

/* jest caps each test at `testTimeout` (30s); the fabr runner bounds tests
 * itself. Called as a BARE `jest`: under real jest the object is injected into
 * MODULE scope and is not on globalThis. `@types/jest` rides the e2e target's
 * deps, so the bare name type-checks under the fabr compile too. */
jest.setTimeout(90000);

describe("e2e: fabr test, red runs and test stability", () => {
  it("keeps a red run as its result, reported from the cache until --retry-failed runs its failed files again", () => {
    /* Unique to this run, so the first run is a miss whatever the shared cache holds. */
    const { marker, ran } = runMarker();
    const files = {
      ...STUB_TSC,
      "PROJECT.fabr":
        "plugin @fabr-build/js;\n\n" +
        STUB_TSC_CONFIG +
        `\njs_package thing {\n  srcs = src:**/*.ts;\n  tests = src:**/*.test.ts;\n  test_env = { MARKER = '${marker}'; }\n}\n`,
      "src/red.test.ts":
        'const assert = require("node:assert");\nrequire("fs").appendFileSync(process.env.MARKER, "red\\n");\n' +
        `describe("red", () => { it("fails on purpose ${process.pid}-${Date.now()}", () => { assert.equal(1, 2); }); });\n`,
      "src/green.test.ts":
        'require("fs").appendFileSync(process.env.MARKER, "green\\n");\ndescribe("green", () => { it("holds", () => {}); });\n',
    };
    const first = runFabr(files, ["-DJS_TARGET=es2020", "test", "thing"]);
    expect(first.status).to.not.equal(0);
    expect(first.stderr).to.contain("fails on purpose");
    expect(first.stderr, "the run is announced").to.match(/Testing thing/);
    expect(ran()).to.deep.equal(["green", "red"]);

    const cached = runFabr(files, ["-DJS_TARGET=es2020", "test", "thing"]);
    expect(cached.status, "the cached failure still fails the command").to.not.equal(0);
    expect(cached.stderr).to.contain("fails on purpose");
    expect(cached.stderr, "nothing is run").to.not.match(/^.*Testing thing.*\(\d/m);
    expect(ran()).to.deep.equal([]);

    const retried = runFabr(files, ["-DJS_TARGET=es2020", "test", "--retry-failed", "thing"]);
    expect(retried.status).to.not.equal(0);
    expect(retried.stderr, "the run is performed again, and marked as failed").to.match(/✗ Testing thing.*\(\d/);
    expect(ran(), "only the file that failed").to.deep.equal(["red"]);
  });

  it("runs a failed test file of a flaky target again, reports what passed on a retry as flaky, and caches it", () => {
    const { marker, ran } = runMarker();
    const unique = `${process.pid}-${Date.now()}`;
    const files = {
      ...STUB_TSC,
      "PROJECT.fabr":
        "plugin @fabr-build/js;\n\n" +
        STUB_TSC_CONFIG +
        `\njs_package thing {\n  srcs = src:**/*.ts;\n  tests = src:**/*.test.ts;\n  test_stability = flaky;\n  test_env = { MARKER = '${marker}'; }\n}\n`,
      /* Fails the first time it runs, and passes after. */
      "src/flaky.test.ts":
        'const fs = require("fs");\nconst count = process.env.MARKER + ".count";\n' +
        'const n = fs.existsSync(count) ? Number(fs.readFileSync(count, "utf8")) : 0;\nfs.writeFileSync(count, String(n + 1));\n' +
        'fs.appendFileSync(process.env.MARKER, "flaky\\n");\n' +
        `describe("flaky", () => { it("passes the second time ${unique}", () => { if (n === 0) throw new Error("first time"); }); });\n`,
      "src/steady.test.ts":
        'require("fs").appendFileSync(process.env.MARKER, "steady\\n");\ndescribe("steady", () => { it("holds", () => {}); });\n',
    };
    const first = runFabr(files, ["-DJS_TARGET=es2020", "test", "thing"]);
    expect(first.status, first.stderr).to.equal(0);
    expect(first.stderr).to.contain("2 tests passed (1 flaky)");
    expect(first.stderr).to.contain(`passes the second time ${unique} (`);
    expect(first.stderr).to.contain("passed after 1 retry");
    expect(ran(), "the failed file twice, the other once").to.deep.equal(["flaky", "flaky", "steady"]);

    const cached = runFabr(files, ["-DJS_TARGET=es2020", "test", "thing"]);
    expect(cached.status, cached.stderr).to.equal(0);
    expect(cached.stderr, "served as it last succeeded").to.contain("2 tests passed (1 flaky)");
    expect(ran()).to.deep.equal([]);
  });

  it("fails a flaky target's test file that fails on every retry, after TEST_FLAKE_RETRIES more runs", () => {
    const { marker, ran } = runMarker();
    const files = {
      ...STUB_TSC,
      "PROJECT.fabr":
        "plugin @fabr-build/js;\n\n" +
        STUB_TSC_CONFIG +
        `\njs_package thing {\n  srcs = src:**/*.ts;\n  tests = src:**/*.test.ts;\n  test_stability = flaky;\n  test_env = { MARKER = '${marker}'; }\n}\n`,
      "src/red.test.ts":
        'const assert = require("node:assert");\nrequire("fs").appendFileSync(process.env.MARKER, "red\\n");\n' +
        `describe("red", () => { it("fails on purpose ${process.pid}-${Date.now()}", () => { assert.equal(1, 2); }); });\n`,
    };
    const result = runFabr(files, ["-DJS_TARGET=es2020", "-DTEST_FLAKE_RETRIES=1", "test", "thing"]);
    expect(result.status).to.not.equal(0);
    expect(result.stderr).to.contain("fails on purpose");
    expect(ran(), "the first run and one retry").to.deep.equal(["red", "red"]);
  });

  it("runs every test file of an unstable target on every run, caching nothing", () => {
    const { marker, ran } = runMarker();
    const files = {
      ...STUB_TSC,
      "PROJECT.fabr":
        "plugin @fabr-build/js;\n\n" +
        STUB_TSC_CONFIG +
        `\njs_test evals {\n  tests = src:**/*.test.ts;\n  stability = unstable;\n  env = { MARKER = '${marker}'; }\n}\n`,
      "src/a.test.ts": 'require("fs").appendFileSync(process.env.MARKER, "a\\n");\ndescribe("a", () => { it("is", () => {}); });\n',
      "src/b.test.ts": 'require("fs").appendFileSync(process.env.MARKER, "b\\n");\ndescribe("b", () => { it("is", () => {}); });\n',
    };
    for (const run of ["first", "unchanged"]) {
      const result = runFabr(files, ["-DJS_TARGET=es2020", "test", "evals"]);
      expect(result.status, result.stderr).to.equal(0);
      expect(result.stderr).to.contain("2 tests passed");
      expect(ran(), `the ${run} run runs every file`).to.deep.equal(["a", "b"]);
    }
  });

  it("runs an unstable flaky target on every run, retrying a failed test file within each", () => {
    const { marker, ran } = runMarker();
    const files = {
      ...STUB_TSC,
      "PROJECT.fabr":
        "plugin @fabr-build/js;\n\n" +
        STUB_TSC_CONFIG +
        `\njs_test evals {\n  tests = src:**/*.test.ts;\n  stability = flaky unstable;\n  env = { MARKER = '${marker}'; }\n}\n`,
      /* Fails on each run's first try, and passes on its retry. */
      "src/a.test.ts":
        'const fs = require("fs");\nconst count = process.env.MARKER + ".count";\n' +
        'const n = fs.existsSync(count) ? Number(fs.readFileSync(count, "utf8")) : 0;\nfs.writeFileSync(count, String(n + 1));\n' +
        'fs.appendFileSync(process.env.MARKER, "a\\n");\n' +
        'describe("a", () => { it("passes on a retry", () => { if (n % 2 === 0) throw new Error("first try"); }); });\n',
    };
    for (const run of ["first", "unchanged"]) {
      const result = runFabr(files, ["-DJS_TARGET=es2020", "test", "evals"]);
      expect(result.status, result.stderr).to.equal(0);
      expect(result.stderr).to.contain("1 test passed (1 flaky)");
      expect(ran(), `the ${run} run runs the file, and once more after it fails`).to.deep.equal(["a", "a"]);
    }
  });

  it("refuses a test stability it does not know, naming those there are", () => {
    const result = runFabr(
      {
        ...STUB_TSC,
        "PROJECT.fabr":
          "plugin @fabr-build/js;\n\n" + STUB_TSC_CONFIG + "\njs_test evals {\n  tests = src:**/*.test.ts;\n  stability = shaky;\n}\n",
        "src/a.test.ts": 'describe("a", () => { it("is", () => {}); });\n',
      },
      ["-DJS_TARGET=es2020", "test", "evals"]
    );
    expect(result.status).to.not.equal(0);
    expect(result.stderr).to.contain("'shaky' is not a test stability (stable, flaky, unstable)");
  });

  it("builds everything a test target's run needs on `fabr build`, running no test", () => {
    const { marker, ran } = runMarker();
    const files = {
      ...STUB_TSC,
      "PROJECT.fabr":
        "plugin @fabr-build/js;\n\n" +
        STUB_TSC_CONFIG +
        `\njs_test prepared {\n  tests = src:**/*.test.ts;\n  env = { MARKER = '${marker}'; }\n}\n`,
      "src/a.test.ts": 'require("fs").appendFileSync(process.env.MARKER, "a\\n");\ndescribe("a", () => { it("is", () => {}); });\n',
    };
    const built = runFabr(files, ["-DJS_TARGET=es2020", "build", "prepared"]);
    expect(built.status, built.stderr).to.equal(0);
    expect(built.stderr).to.contain("Compiling tests for prepared");
    expect(built.stderr).not.to.contain("Testing prepared");
    expect(ran()).to.deep.equal([]);
    /* The run then only runs the tests: the compile is the one `build` made. */
    const tested = runFabr(files, ["-DJS_TARGET=es2020", "test", "prepared"]);
    expect(tested.status, tested.stderr).to.equal(0);
    expect(tested.stderr).not.to.contain("Compiling tests for prepared");
    expect(ran()).to.deep.equal(["a"]);
  });
});
