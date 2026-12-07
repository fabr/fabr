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

/* `fabr test` and `fabr run` of a browser_test, over a stand-in runner and
 * browser, so nothing is downloaded. */

/* jest caps each test at `testTimeout` (30s); the fabr runner bounds tests
 * itself. Called as a BARE `jest`: under real jest the object is injected into
 * MODULE scope and is not on globalThis. `@types/jest` rides the e2e target's
 * deps, so the bare name type-checks under the fabr compile too. */
jest.setTimeout(90000);

/** The declarations a browser test fixture shares: `BROWSER_TEST.fabr`, by a
 * pattern matching it in the devchain's package and in fabr's own; a stand-in
 * runner for Playwright's, `runner:run.js`; and a local stand-in browser,
 * `fakebrowser:chrome`, a program whose one entry is named `chrome`, so no
 * browser is fetched. */
const BROWSER_FIXTURE =
  "include @fabr-build/js:**/BROWSER_TEST.fabr;\n" +
  "js_script fixture_runner { deps = runner:**; entry = runner:run.js; }\n" +
  "JS_PLAYWRIGHT_RUNNER = fixture_runner;\n" +
  "js_script chrome { entry = fakebrowser:chrome; }\n";

/** The stand-in browser's program, never run. */
const FAKE_BROWSER = "process.exit(0);\n";

describe("e2e: fabr test of a browser test", () => {
  it("keeps the files a runner keeps of its tests with the result, and copies them out with --artifacts", () => {
    /* A runner for a framework whose runs keep files (Playwright's), honouring
     * the contract: it is given `--artifacts=<dir>`, keeps a file there, and
     * attaches it to its failed test by its path within the directory. */
    const runner = `const fs = require("fs"), path = require("path");
const args = process.argv.slice(2);
const option = name => (args.find(a => a.startsWith("--" + name + "=")) || "").slice(name.length + 3);
fs.mkdirSync(path.join(option("artifacts"), "failed"), { recursive: true });
fs.writeFileSync(path.join(option("artifacts"), "failed", "trace.txt"), "what happened\\n");
fs.writeFileSync(option("report"), JSON.stringify({ results: { tool: { name: "fixture" }, summary:
  { tests: 1, passed: 0, failed: 1, pending: 0, skipped: 0, other: 0, start: 0, stop: 1 },
  tests: [{ name: "fails", status: "failed", duration: 1, message: "on purpose",
    attachments: [{ name: "trace", contentType: "text/plain", path: "failed/trace.txt" }] }] } }));
`;
    const files = {
      ...STUB_TSC,
      "PROJECT.fabr":
        "plugin @fabr-build/js;\n\n" +
        STUB_TSC_CONFIG +
        BROWSER_FIXTURE +
        "browser_test browser {\n  tests = src:**/*.spec.ts;\n  browser = chrome;\n}\n",
      "runner/run.js": runner,
      "fakebrowser/chrome": FAKE_BROWSER,
      "src/a.spec.ts": "exports.value = 1;\n",
      /* Left by an earlier run: the target's directory is emptied first. */
      "out/browser/stale.txt": "from an earlier run\n",
    };
    const kept = "out/browser/failed/trace.txt";
    for (const run of ["first", "cached"]) {
      const result = runFabr(files, ["-DJS_TARGET=es2020", "test", "--artifacts=out", "browser"], [kept, "out/browser/stale.txt"]);
      expect(result.status, `${run}: ${result.stderr}`).to.not.equal(0);
      expect(result.stderr).to.contain("Copied 1 test artifact(s) to out");
      expect(result.files?.[kept], `${run}: ${result.stderr}`).to.equal("what happened\n");
      expect(result.files?.["out/browser/stale.txt"], run).to.equal(undefined);
    }
  });

  it("gives a runner that schedules the files itself every file in one invocation, its browser and its retries", () => {
    /* The runner records each invocation's retries option and test files. */
    const { marker, ran } = runMarker();
    const runner = `const fs = require("fs");
const args = process.argv.slice(2);
const report = args.find(a => a.startsWith("--report=")).slice("--report=".length);
const retries = args.find(a => a.startsWith("--retries="));
const browser = args.filter(a => a.startsWith("--browser")).map(a => a.replace(/=[^=]*$/, m => fs.existsSync(m.slice(1)) ? "=<executable>" : m));
const files = args.filter(a => !a.startsWith("-"));
fs.appendFileSync(process.env.MARKER, [retries, ...browser, ...files].join(" ") + "\\n");
fs.writeFileSync(report, JSON.stringify({ results: { tool: { name: "fixture" }, summary:
  { tests: 1, passed: 1, failed: 0, pending: 0, skipped: 0, other: 0, start: 0, stop: 1 },
  tests: [{ name: "settles", status: "passed", duration: 1 }] } }));
`;
    const files = (stability: string): Record<string, string> => ({
      ...STUB_TSC,
      "PROJECT.fabr":
        "plugin @fabr-build/js;\n\n" +
        STUB_TSC_CONFIG +
        BROWSER_FIXTURE +
        `browser_test browser {\n  tests = src:**/*.spec.ts;\n  browser = chrome;\n  viewport = 400x800;\n  stability = ${stability};\n  env = { MARKER = '${marker}'; }\n}\n`,
      "runner/run.js": runner,
      "fakebrowser/chrome": FAKE_BROWSER,
      "src/a.spec.ts": "exports.a = 1;\n",
      "src/b.spec.ts": "exports.b = 1;\n",
    });
    const flaky = runFabr(files("flaky"), ["-DJS_TARGET=es2020", "-DTEST_FLAKE_RETRIES=3", "test", "browser"]);
    expect(flaky.status, flaky.stderr).to.equal(0);
    /* The browser is linked beside the runner and named by its executable, with its settings. */
    expect(ran()).to.deep.equal([
      "--retries=3 --browser=browser=chromium --browser-executable=browser=<executable> --browser-viewport=browser=400x800 a.spec.js b.spec.js",
    ]);
    const selected = runFabr(files("stable"), ["-DJS_TARGET=es2020", "test", "-T", "**/b.spec.ts", "browser"]);
    expect(selected.status, selected.stderr).to.equal(0);
    expect(ran()).to.deep.equal([
      "--retries=0 --browser=browser=chromium --browser-executable=browser=<executable> --browser-viewport=browser=400x800 b.spec.js",
    ]);
  });

  it("runs a browser test's framework interactively under fabr run, the caller's arguments last", () => {
    /* The runner records where it starts, whether the browser it is given is there, and its arguments from --interactive on. */
    const { marker, ran } = runMarker();
    const runner = `const fs = require("fs");
const args = process.argv.slice(2);
const executable = args.find(a => a.startsWith("--browser-executable=")).replace(/^(?:[^=]*=){2}/, "");
fs.appendFileSync(process.env.MARKER, [fs.existsSync("build/a.spec.js"), fs.existsSync(executable), ...args.slice(args.indexOf("--interactive"))].join(" ") + "\\n");
`;
    const result = runFabr(
      {
        ...STUB_TSC,
        "PROJECT.fabr":
          "plugin @fabr-build/js;\n\n" +
          STUB_TSC_CONFIG +
          BROWSER_FIXTURE +
          `browser_test browser {\n  tests = src:**/*.spec.ts;\n  browser = chrome;\n  env = { MARKER = '${marker}'; }\n}\n`,
        "runner/run.js": runner,
        "fakebrowser/chrome": FAKE_BROWSER,
        "src/a.spec.ts": "exports.a = 1;\n",
      },
      ["-DJS_TARGET=es2020", "run", "browser", "--headed"]
    );
    expect(result.status, result.stderr).to.equal(0);
    /* Started in the installation, the browser reached through the tree pool beside it. */
    expect(ran()).to.deep.equal(["true true --interactive build a.spec.js -- --headed"]);
  });

  it("says no test is selected where fabr run of a browser test selects none", () => {
    const result = runFabr(
      {
        ...STUB_TSC,
        "PROJECT.fabr":
          "plugin @fabr-build/js;\n\n" +
          STUB_TSC_CONFIG +
          BROWSER_FIXTURE +
          "browser_test browser {\n  tests = src:**/*.spec.ts;\n  browser = chrome;\n}\n",
        "runner/run.js": "",
        "fakebrowser/chrome": FAKE_BROWSER,
        "src/a.spec.ts": "exports.a = 1;\n",
      },
      ["-DJS_TARGET=es2020", "-DTEST_FILE_PATTERN=**/nothing.spec.ts", "run", "browser"]
    );
    expect(result.status).to.not.equal(0);
    expect(result.stderr).to.contain("No test file matches the pattern '**/nothing.spec.ts'");
  });

  it("refuses a browser test framework on a target that supplies no browser", () => {
    const result = runFabr(
      {
        ...STUB_TSC,
        "PROJECT.fabr":
          "plugin @fabr-build/js;\n\n" +
          STUB_TSC_CONFIG +
          "\njs_test e2e {\n  framework = playwright;\n  tests = src:**/*.spec.ts;\n}\n",
        "src/a.spec.ts": "exports.a = 1;\n",
      },
      ["-DJS_TARGET=es2020", "test", "e2e"]
    );
    expect(result.status).to.not.equal(0);
    expect(result.stderr).to.contain("'playwright' tests drive a browser, which a browser_test supplies");
  });

  it("refuses a browser setting its framework does not run, and a second browser", () => {
    const refused = (framework: string, settings: string): string => {
      const result = runFabr(
        {
          ...STUB_TSC,
          "PROJECT.fabr":
            "plugin @fabr-build/js;\n\n" +
            STUB_TSC_CONFIG +
            BROWSER_FIXTURE +
            "js_script other { entry = fakebrowser:chrome; }\n" +
            `browser_test e2e {\n  framework = ${framework};\n  tests = src:**/*.spec.ts;\n  ${settings}\n}\n`,
          "runner/run.js": "",
          "fakebrowser/chrome": FAKE_BROWSER,
          "src/a.spec.ts": "exports.a = 1;\n",
        },
        ["-DJS_TARGET=es2020", "test", "e2e"]
      );
      expect(result.status, result.stderr).to.not.equal(0);
      return result.stderr;
    };
    expect(refused("cypress", "browser = playwright/chromium;")).to.contain(
      "'playwright/chromium' is a Playwright build, which this framework does not run"
    );
    expect(refused("cypress", 'browser = chrome; device = "iPhone 15";')).to.contain("this framework runs no devices");
    expect(refused("playwright", "browser = chrome other;")).to.contain("a browser test runs in one browser");
    expect(refused("playwright", "browser = chrome; viewport = wide;")).to.contain("'wide' is not a viewport");
  });
});
