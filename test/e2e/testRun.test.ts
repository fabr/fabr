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
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runFabr, STUB_TSC, STUB_TSC_CONFIG } from "./harness";

/* `fabr test` end to end: compile a package's tests and run them under fabr's
 * own runner (sourced from the installed @fabr-build/js-tools — no runner
 * configuration, no npm), proving both outcomes through the real CLI. The fixture asserts with
 * node:assert so it needs no downloaded assertion library; the stub tsc copies
 * the type-free test verbatim. A red run must fail the command AND render the
 * failure as a test outcome, not a build error. */

/* jest caps each test at `testTimeout` (30s); the fabr runner bounds tests
 * itself. Called as a BARE `jest`: under real jest the object is injected into
 * MODULE scope and is not on globalThis. `@types/jest` rides the e2e target's
 * deps, so the bare name type-checks under the fabr compile too. */
jest.setTimeout(90000);

describe("e2e: fabr test (runner from @fabr-build/js)", () => {
  const project = (body: string): Record<string, string> => ({
    ...STUB_TSC,
    "PROJECT.fabr":
      "plugin @fabr-build/js;\n\n" + STUB_TSC_CONFIG + "\njs_package thing { srcs = src:**/*.ts; tests = src:**/*.test.ts; }\n",
    "src/thing.test.ts": `const assert = require("node:assert");\n${body}\n`,
  });

  it("fails the command and reports the failing test when a test fails", () => {
    const result = runFabr(project('describe("thing", () => { it("fails on purpose", () => { assert.equal(1, 2); }); });'), [
      "-DJS_TARGET=es2020",
      "test",
      "thing",
    ]);
    expect(result.status).to.not.equal(0);
    /* rendered as a test outcome (name + message), not a build failure */
    expect(result.stderr).to.contain("test failed");
    expect(result.stderr).to.contain("fails on purpose");
  });

  it("runs a focused test alone by default, every test under ignore, and fails the file under forbid", () => {
    const files = project('describe("thing", () => { it.only("focused", () => {}); it("other", () => {}); });');
    const allowed = runFabr(files, ["-DJS_TARGET=es2020", "test", "thing"]);
    expect(allowed.status, allowed.stderr).to.equal(0);
    expect(allowed.stderr).to.contain("thing: 1 test passed");
    const ignored = runFabr(files, ["-DJS_TARGET=es2020", "-DTEST_ONLY_HANDLING=ignore", "test", "thing"]);
    expect(ignored.status, ignored.stderr).to.equal(0);
    expect(ignored.stderr).to.contain("thing: 2 tests passed");
    const forbidden = runFabr(files, ["-DJS_TARGET=es2020", "-DTEST_ONLY_HANDLING=forbid", "test", "thing"]);
    expect(forbidden.status).to.not.equal(0);
    expect(forbidden.stderr).to.contain("src/thing.test.ts focuses tests with .only, which TEST_ONLY_HANDLING=forbid refuses");
    const unknown = runFabr(files, ["-DJS_TARGET=es2020", "-DTEST_ONLY_HANDLING=maybe", "test", "thing"]);
    expect(unknown.stderr).to.contain("'maybe' is not a value of TEST_ONLY_HANDLING (allow, ignore, forbid)");
  });

  it("writes a failing run's results with --report, as CTRF or JUnit, and still fails the command", () => {
    const files = project(
      'describe("thing", () => { it("holds", () => {}); it("fails on purpose", () => { assert.equal(1, 2); }); });'
    );
    const ctrf = runFabr(files, ["-DJS_TARGET=es2020", "test", "--report", "out/report.json", "thing"], ["out/report.json"]);
    expect(ctrf.status).to.not.equal(0);
    expect(ctrf.stderr).to.contain("fails on purpose");
    const report = JSON.parse(ctrf.files?.["out/report.json"] ?? "{}");
    expect(report.results.summary).to.include({ tests: 2, passed: 1, failed: 1 });

    const junit = runFabr(
      files,
      ["-DJS_TARGET=es2020", "test", "--report=out/junit.xml", "--format", "junit", "thing"],
      ["out/junit.xml"]
    );
    expect(junit.status).to.not.equal(0);
    const xml = junit.files?.["out/junit.xml"] ?? "";
    expect(xml).to.match(/<testsuites [^>]*tests="2" failures="1"/);
    expect(xml).to.match(/<testcase name="[^"]*fails on purpose"[^>]*>\s*<failure/);
    expect(xml).to.match(/<testcase name="[^"]*holds"[^>]*\/>/);
  });

  it("copies out a failing run's report, since the report is the run's result", () => {
    const result = runFabr(
      project('describe("thing", () => { it("fails on purpose", () => { assert.equal(1, 2); }); });'),
      ["-DJS_TARGET=es2020", "cp", "thing<BUILD_OPERATION=test>:ctrf-report.json", "out"],
      ["out/ctrf-report.json"]
    );
    expect(result.status, result.stderr).to.equal(0);
    expect(JSON.parse(result.files?.["out/ctrf-report.json"] ?? "{}").results.summary.failed).to.equal(1);
  });

  it("reports WHY a test file could not be loaded, not just that it failed", () => {
    /* A file that throws while loading registers no tests, so node:test reports
     * it with no diagnosis of its own — its `cause` is the bare string "test
     * failed" — and streams the real error to the child's stderr. The runner
     * captures that and attaches it, or the user is told only "test failed". */
    const result = runFabr(
      {
        ...STUB_TSC,
        "PROJECT.fabr":
          "plugin @fabr-build/js;\n\n" + STUB_TSC_CONFIG + "\njs_package thing { srcs = src:**/*.ts; tests = src:**/*.test.ts; }\n",
        "src/thing.test.ts": 'require("./nonexistent-module");\ndescribe("thing", () => { it("never runs", () => {}); });\n',
      },
      ["-DJS_TARGET=es2020", "test", "thing"]
    );
    expect(result.status).to.not.equal(0);
    expect(result.stderr).to.contain("Cannot find module");
    expect(result.stderr).to.contain("nonexistent-module");
  });

  it("reports the tests that ran where another target the name reaches fails to build", () => {
    const files = {
      ...STUB_TSC,
      "PROJECT.fabr":
        "plugin @fabr-build/js;\n\n" +
        STUB_TSC_CONFIG +
        "\njs_package thing { srcs = src:**/*.ts; tests = src:**/*.test.ts; }\n" +
        "js_script fail { entry = ./fail.js; }\ngenerate gen { run = fail > broken.ts; }\n" +
        "js_package broken { srcs = gen:*.ts; tests = t:*.test.ts; }\n" +
        "all = thing broken;\n" +
        "js_test standalone { tests = it:**/*.test.ts; }\n",
      "src/thing.test.ts":
        'const assert = require("node:assert");\ndescribe("thing", () => { it("fails on purpose", () => { assert.equal(1, 2); }); });\n',
      "fail.js": 'console.error("generator broke");\nprocess.exit(3);\n',
      "t/broken.test.ts": 'describe("broken", () => { it("never runs", () => {}); });\n',
      "it/standalone.test.ts": 'describe("standalone", () => { it("holds", () => {}); });\n',
    };
    const result = runFabr(files, ["-DJS_TARGET=es2020", "test", "all", "standalone"]);
    expect(result.status).to.not.equal(0);
    expect(result.stderr).to.contain("fails on purpose");
    expect(result.stderr).to.contain("standalone: 1 test passed");
    expect(result.stderr).to.contain("generator broke");
  });

  it("runs only the tests whose full names match -t, and fails where none does", () => {
    /* The unmatched test would fail, so a green run shows it was not run; the
     * pattern spans the suite and test names, joined by a space. */
    const files = project(
      'describe("dates", () => { it("parse iso", () => {}); it("format", () => { assert.equal(1, 2); }); });\n' +
        'describe("other", () => { it("parse", () => { assert.equal(1, 2); }); });'
    );
    const matched = runFabr(files, ["-DJS_TARGET=es2020", "test", "-t", "dates parse", "thing"]);
    expect(matched.status, matched.stderr).to.equal(0);
    expect(matched.stderr).to.contain("1 test passed (filtered)");
    const none = runFabr(files, ["-DJS_TARGET=es2020", "test", "-t", "nothing like it", "thing"]);
    expect(none.status).to.not.equal(0);
    expect(none.stderr).to.contain("No test's name matches the pattern 'nothing like it'");
    /* Given twice, a test runs where either matches; a pattern's own `|` stays its own. */
    const either = runFabr(files, ["-DJS_TARGET=es2020", "test", "-t", "dates parse", "-t", "^nothing$|other zzz", "thing"]);
    expect(either.status, either.stderr).to.equal(0);
    expect(either.stderr).to.contain("1 test passed (filtered)");
    const neither = runFabr(files, ["-DJS_TARGET=es2020", "test", "-t", "nothing", "-t", "zzz", "thing"]);
    expect(neither.stderr).to.contain("No test's name matches any of the patterns 'nothing' and 'zzz'");
  });

  it("runs only the test files whose source paths match -T, composing with -t, and fails where none does", () => {
    const failing = 'const assert = require("node:assert");\ndescribe("b", () => { it("fails", () => { assert.equal(1, 2); }); });\n';
    const files = {
      ...STUB_TSC,
      "PROJECT.fabr": "plugin @fabr-build/js;\n\n" + STUB_TSC_CONFIG + "\njs_test suite { tests = src:**/*.test.ts; }\n",
      "src/dates/a.test.ts": 'describe("a", () => { it("parses", () => {}); it("formats", () => {}); });\n',
      "src/b.test.ts": failing,
    };
    const matched = runFabr(files, ["-DJS_TARGET=es2020", "test", "-T", "src/dates/**", "suite"]);
    expect(matched.status, matched.stderr).to.equal(0);
    expect(matched.stderr).to.contain("2 tests passed (filtered)");
    const both = runFabr(files, ["-DJS_TARGET=es2020", "test", "-T", "**/a.test.ts", "-t", "parses", "suite"]);
    expect(both.status, both.stderr).to.equal(0);
    expect(both.stderr).to.contain("1 test passed (filtered)");
    const none = runFabr(files, ["-DJS_TARGET=es2020", "test", "-T", "**/nothing*", "suite"]);
    expect(none.status).to.not.equal(0);
    expect(none.stderr).to.contain("No test file matches the pattern '**/nothing*'");
    /* Given twice, a file runs where either matches, as with a -D of patterns separated by spaces. */
    const either = runFabr(files, ["-DJS_TARGET=es2020", "test", "-T", "src/dates/**", "-T", "**/b.test.ts", "suite"]);
    expect(either.status).to.not.equal(0);
    expect(either.stderr).to.contain("1 of 3 tests failed");
    const spelled = runFabr(files, ["-DJS_TARGET=es2020", "-DTEST_FILE_PATTERN=src/dates/** **/nothing*", "test", "suite"]);
    expect(spelled.status, spelled.stderr).to.equal(0);
    expect(spelled.stderr).to.contain("2 tests passed (filtered)");
    const neither = runFabr(files, ["-DJS_TARGET=es2020", "test", "-T", "**/x*", "-T", "**/y*", "suite"]);
    expect(neither.stderr).to.contain("No test file matches any of the patterns '**/x*' and '**/y*'");
  });

  it("reports an invalid environment variable name at its entry", () => {
    const result = runFabr(
      {
        ...STUB_TSC,
        "PROJECT.fabr":
          "plugin @fabr-build/js;\n\n" +
          STUB_TSC_CONFIG +
          "\njs_test standalone {\n  tests = it:**/*.test.ts;\n  env = { 'A=B' = x; }\n}\n",
        "it/alone.test.ts": 'describe("x", () => { it("y", () => {}); });\n',
      },
      ["-DJS_TARGET=es2020", "test", "standalone"]
    );
    expect(result.status).to.not.equal(0);
    expect(result.stderr).to.contain("'A=B' is not a valid environment variable name");
  });

  it("survives ill-behaved test code: leaked handles don't hang, spawned processes are reaped", async () => {
    /* Adversarial test code, both ways it can hurt: (1) it leaks live handles
     * (an interval, a child's pipes) — without the runner's forceExit the
     * test-file process would idle forever and hang `fabr test` at the
     * stream-close wait; (2) it spawns a long-lived process and never kills it
     * — without the action-boundary group sweep, an orphan. The fixture test
     * PASSES, so no timeout/failure path is involved: good behavior is simply
     * never relied upon. The straggler's pid goes to a fixed temp path (the
     * runner gives tests a clean env and a staged cwd, so the project dir is
     * unreachable from inside). */
    const pidPath = path.join(os.tmpdir(), "fabr-e2e-straggler.pid");
    fs.rmSync(pidPath, { force: true });
    const body =
      'describe("thing", () => { it("misbehaves after passing", () => {' +
      "setInterval(() => undefined, 1000);" +
      'const child = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });' +
      `require("node:fs").writeFileSync(${JSON.stringify(pidPath)}, String(child.pid));` +
      "assert.equal(1, 1);" +
      "}); });";
    try {
      const result = runFabr(project(body), ["-DJS_TARGET=es2020", "test", "thing"]);
      /* (1) completed at all — no hang (a regression trips runFabr's 180s
       * SIGKILL cap into status -1) — and green: the test itself passed. */
      expect(result.status).to.equal(0);
      expect(result.stderr).to.contain("1 test passed");
      /* (2) the spawned straggler did not outlive the run — reaped by the
       * group sweep, which needs POSIX process groups, so not on Windows. */
      if (process.platform !== "win32") {
        const pid = Number(fs.readFileSync(pidPath, "utf8"));
        const deadline = Date.now() + 8000;
        let alive = true;
        while (alive && Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 200));
          try {
            process.kill(pid, 0);
          } catch {
            alive = false;
          }
        }
        expect(alive).to.equal(false);
      }
    } finally {
      fs.rmSync(pidPath, { force: true });
    }
  });

  it("reads a test's files as its results", () => {
    const files = {
      ...STUB_TSC,
      "PROJECT.fabr": "plugin @fabr-build/js;\n\n" + STUB_TSC_CONFIG + "\njs_test standalone {\n  tests = it:**/*.test.ts;\n}\n",
      "it/alone.test.ts":
        'const assert = require("node:assert");\ndescribe("x", () => { it("passes", () => { assert.ok(true); }); });\n',
    };
    const listed = runFabr(files, ["-DJS_TARGET=es2020", "ls", "standalone"]);
    expect(listed.status, listed.stderr).to.equal(0);
    expect(listed.stdout.split("\n")).to.include("ctrf-report.json");
  });
});
