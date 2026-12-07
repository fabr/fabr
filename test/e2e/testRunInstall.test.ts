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

/* `fabr test` of what a test process is given: the install its tests run in,
 * its environment and its setup. Every target here passes, so they are tested
 * by one run, each test reading its own target's summary line from it. */

/* jest caps each test at `testTimeout` (30s); the fabr runner bounds tests
 * itself. Called as a BARE `jest`: under real jest the object is injected into
 * MODULE scope and is not on globalThis. `@types/jest` rides the e2e target's
 * deps, so the bare name type-checks under the fabr compile too. */
jest.setTimeout(90000);

/* Windows has no signals: a process sent one is terminated outright. */
const SIGNALS = process.platform !== "win32";

/** A test of `name` that asserts with node:assert. */
const asserting = (name: string, test: string, body: string): string =>
  `const assert = require("node:assert");\ndescribe("${name}", () => { it("${test}", () => {\n${body}}); });\n`;

/** An environment test, expecting `GREETING` to be `expected`. */
const envTest = (expected: string): string =>
  'const assert = require("node:assert");\n' +
  'describe("env", () => { it("sees its target\'s variables only", () => {\n' +
  `  assert.equal(process.env.GREETING, "${expected}");\n` +
  '  assert.match(process.env.NODE_OPTIONS, /^--max-old-space-size=512 --no-warnings( --require "[^"]+")*$/);\n' +
  "  assert.equal(process.env.PATH || undefined, undefined);\n" +
  "}); });\n";

/** Each target's declarations, a source directory of its own, and its files. */
const PARTS: Array<{ targets: string[]; decls: string; files: Record<string, string> }> = [
  ...(SIGNALS
    ? [
        {
          targets: ["signalled"],
          decls: "js_package signalled {\n  srcs = signalled_src:**/*.ts;\n  tests = signalled_src:**/*.test.ts;\n}\n",
          files: {
            "signalled_src/a.test.ts": asserting(
              "a",
              "sees its child killed by SIGTERM",
              '  const child = require("child_process").spawnSync(process.execPath, ["-e", "process.kill(process.pid, \'SIGTERM\'); setTimeout(() => {}, 5000);"]);\n' +
                '  assert.equal(child.signal, "SIGTERM");\n' +
                "  assert.equal(child.status, null);\n"
            ),
          },
        },
      ]
    : []),
  {
    targets: ["child_thing"],
    decls:
      "js_package child_lib { srcs = child_libsrc:**/*.ts; resources = child_libres:**; }\n" +
      "js_package child_thing {\n  srcs = child_src:**/*.ts;\n  tests = child_src:**/*.test.ts;\n  deps = child_lib;\n  test_deps = layout/pnp;\n}\n",
    files: {
      "child_libsrc/index.ts": 'exports.greeting = "hello";\n',
      /* A script of the package, run in a node process of its own, as
       * aws-param-store runs its ssm_sync. */
      "child_libres/child.js": 'process.stdout.write(require("child_lib").greeting);\n',
      "child_src/a.ts": 'exports.a = require("child_lib").greeting;\n',
      "child_src/a.test.ts": asserting(
        "a",
        "starts node on a script of its dependency",
        '  const script = require.resolve("child_lib/child.js");\n' +
          '  assert.equal(require("child_process").execFileSync(process.execPath, [script]).toString(), "hello");\n'
      ),
    },
  },
  {
    targets: ["pnp_thing"],
    decls:
      "js_package pnp_lib { srcs = pnp_libsrc:**/*.ts; }\n" +
      "js_package pnp_thing {\n  srcs = pnp_src:**/*.ts;\n  tests = pnp_src:**/*.test.ts;\n  deps = pnp_lib;\n  test_deps = layout/pnp;\n}\n",
    files: {
      "pnp_libsrc/index.ts": 'exports.greeting = "hello";\n',
      "pnp_src/a.ts": 'exports.a = require("pnp_lib").greeting;\n',
      "pnp_src/a.test.ts": asserting(
        "a",
        "loads its dependency and its own package by name",
        '  assert.equal(require("./a").a, "hello");\n' +
          '  assert.equal(require("pnp_thing/a").a, "hello");\n' +
          '  assert.equal(require("pnp_lib"), require("pnp_lib/index.js"), "one file is one module, however it is named");\n'
      ),
    },
  },
  {
    targets: ["dom_package", "dom_test"],
    decls:
      "js_package dom_package { srcs = dom_package_src:**/*.ts; tests = dom_package_src:**/*.test.ts; compile_deps = dom; }\n" +
      "js_test dom_test { tests = dom_test_src:**/*.test.ts; compile_deps = dom; }\n",
    files: Object.fromEntries(
      ["dom_package", "dom_test"].map(dir => [
        `${dir}_src/thing.test.ts`,
        asserting("thing", "has no DOM", '  assert.equal(typeof document, "undefined");\n'),
      ])
    ),
  },
  {
    targets: ["passing"],
    decls: "js_package passing { srcs = passing_src:**/*.ts; tests = passing_src:**/*.test.ts; }\n",
    files: { "passing_src/thing.test.ts": asserting("thing", "holds", "  assert.equal(1, 1);\n") },
  },
  {
    /* Both targetdefs: a js_package's `test_env` and a js_test's `env`. */
    targets: ["env_package", "env_test"],
    decls:
      "js_package env_package {\n  srcs = env_src:**/*.ts;\n  tests = env_src:**/*.test.ts;\n" +
      '  test_env = { GREETING = hello; NODE_OPTIONS = "--max-old-space-size=512 --no-warnings"; }\n}\n' +
      "js_test env_test {\n  tests = env_it:**/*.test.ts;\n" +
      '  env = { GREETING = howdy; NODE_OPTIONS = "--max-old-space-size=512 --no-warnings"; }\n}\n',
    files: { "env_src/thing.test.ts": envTest("hello"), "env_it/alone.test.ts": envTest("howdy") },
  },
  {
    targets: ["resourced"],
    decls:
      "js_package resourced { srcs = resourced_src:**/*.ts; tests = resourced_src:**/*.test.ts; deps = resourced_data:config.json; }\n",
    files: {
      "resourced_src/thing.test.ts":
        'const assert = require("node:assert");\nconst cfg = require("./config.json");\n' +
        'describe("thing", () => { it("reads its resource dep", () => { assert.equal(cfg.answer, 42); }); });',
      "resourced_data/config.json": '{ "answer": 42 }\n',
    },
  },
  {
    targets: ["shipping"],
    decls:
      "js_package shipping { srcs = shipping_src:**/*.ts; tests = shipping_src:**/*.test.ts; resources = shipping_src:**/*.txt; }\n",
    files: {
      "shipping_src/sub/thing.test.ts":
        'const assert = require("node:assert");\nconst fs = require("node:fs");\nconst path = require("node:path");\n' +
        'describe("thing", () => { it("reads its shipped resource", () => { ' +
        'assert.equal(fs.readFileSync(path.join(__dirname, "../notes/readme.txt"), "utf8"), "shipped\\n"); }); });',
      "shipping_src/notes/readme.txt": "shipped\n",
    },
  },
  {
    /* The build reads test_deps only for the source files it names, so the
     * support package's dependency on `supported` is an edge of the test alone. */
    targets: ["supported"],
    decls:
      "js_package supported { srcs = ./supported/src:**/*.ts; tests = ./supported/src:**/*.test.ts; test_deps = supported_support; }\n" +
      "js_package supported_support { srcs = ./support/src:**/*.ts; deps = supported; }\n",
    files: {
      "supported/src/index.ts": "exports.value = 1;\n",
      "support/src/index.ts": 'const { value } = require("supported");\nexports.helper = () => value + 1;\n',
      "supported/src/thing.test.ts":
        'const assert = require("node:assert");\nconst { helper } = require("supported_support");\n' +
        'describe("thing", () => { it("is helped", () => { assert.equal(helper(), 2); }); });',
    },
  },
  {
    targets: ["stubbed"],
    decls:
      "js_package stubbed { srcs = stubbed_src:**/*.ts; tests = stubbed_src:**/*.test.ts; test_resources = stubbed_src:theme.css; }\n",
    files: {
      "stubbed_src/thing.test.ts":
        'const assert = require("node:assert");\nconst styles = require("./theme.css");\nconst logo = require("./logo.png");\n' +
        'describe("assets", () => { it("yield their stubs", () => { assert.equal(styles.title, "title"); assert.equal(logo, "logo.png"); }); });',
      "stubbed_src/theme.css": ".title { color: red }\n",
    },
  },
  {
    targets: ["setup"],
    decls: "js_package setup { srcs = setup_src:**/*.ts; tests = setup_src:**/*.test.ts; }\n",
    files: {
      /* `describe` proves the runner's own globals are installed first. */
      "setup_src/setupTests.ts": "globalThis.ranSetup = typeof describe;\nglobalThis.Polyfilled = class {};\n",
      "setup_src/thing.test.ts": asserting(
        "setup",
        "ran before the test file",
        '  assert.equal(globalThis.ranSetup, "function");\n  assert.equal(typeof globalThis.Polyfilled, "function");\n'
      ),
    },
  },
];

const FILES: Record<string, string> = Object.assign(
  {
    ...STUB_TSC,
    "PROJECT.fabr": "plugin @fabr-build/js;\n\n" + STUB_TSC_CONFIG + "\n" + PARTS.map(part => part.decls).join(""),
  },
  ...PARTS.map(part => part.files)
);

/** Assert that `result` reports `summary` for the target `name`, on its own line. */
function expectSummary(result: FabrResult, name: string, summary: string): void {
  expect(result.stderr).to.match(new RegExp(`^info:${name}: ${summary}`, "m"), result.stderr);
}

describe("e2e: fabr test of what a test process is given", () => {
  let tested: FabrResult;
  beforeAll(() => {
    tested = runFabr(FILES, ["-DJS_TARGET=es2020", "test", ...PARTS.flatMap(part => part.targets)]);
  });

  (SIGNALS ? it : it.skip)("lets a node process a test starts end by a signal, as it would unrecorded", () => {
    expectSummary(tested, "signalled", "1 test passed");
    expect(tested.status, tested.stderr).to.equal(0);
  });

  it("resolves the packages of a node process a test starts through the table under layout/pnp", () => {
    expectSummary(tested, "child_thing", "1 test passed");
    expect(tested.status, tested.stderr).to.equal(0);
  });

  it("resolves the tests' packages through a PnP table under layout/pnp", () => {
    expectSummary(tested, "pnp_thing", "1 test passed");
    expect(tested.status, tested.stderr).to.equal(0);
  });

  it("runs the tests under node where dom is only among the compile_deps", () => {
    for (const name of ["dom_package", "dom_test"]) {
      expectSummary(tested, name, "1 test passed");
    }
    expect(tested.status, tested.stderr).to.equal(0);
  });

  it("passes cleanly when the tests pass", () => {
    expectSummary(tested, "passing", "1 test passed");
    expect(tested.status).to.equal(0);
  });

  it("runs the tests with the declared environment, and nothing else", () => {
    /* Nothing of fabr's own environment arrives, bar the runner's preloads
     * after the declared NODE_OPTIONS. */
    expectSummary(tested, "env_package", "1 test passed");
    expectSummary(tested, "env_test", "1 test passed");
    expect(tested.status).to.equal(0);
  });

  it("stages a non-package resource dep at the install root for a test to read", () => {
    /* A loose resource dep (a .json tsc reads but never emits) is carried into
     * the test install at the root — next to the compiled tests — while packages
     * mount under node_modules, as RunJSScript does. */
    expectSummary(tested, "resourced", "1 test passed");
    expect(tested.status).to.equal(0);
  });

  it("stages the package's own resources where it ships them, for its tests to read", () => {
    /* The tests run against the package as it ships: a file it ships as it is
     * sits beside its compiled code, so a test reads it relative to itself. */
    expectSummary(tested, "shipping", "1 test passed");
    expect(tested.status, tested.stderr).to.equal(0);
  });

  it("runs tests against a test-support package that depends on the package it supports", () => {
    expectSummary(tested, "supported", "1 test passed");
    expect(tested.status, tested.stderr).to.equal(0);
    const built = runFabr(FILES, ["-DJS_TARGET=es2020", "build", "supported"]);
    expect(built.status, built.stderr).to.equal(0);
  });

  it("stubs stylesheet and binary imports under the node framework", () => {
    /* A stylesheet in the install is parsed as JavaScript by node's loader,
     * and one NOT in the install (the image) does not resolve at all; the
     * runner's preload makes both yield their stubs instead. The real css
     * pipeline is not involved: the stylesheet rides as a resource. */
    expectSummary(tested, "stubbed", "1 test passed");
    expect(tested.status).to.equal(0);
  });

  it("loads a conventional setupTests script into every test process", () => {
    /* The convention's whole contract: a `setupTests` at the root of the source
     * tree runs before the test file, with the runner's globals already
     * installed. A polyfill is the usual content — a browser API the
     * environment lacks — so the fixture asserts on exactly that shape. */
    expectSummary(tested, "setup", "1 test passed");
    expect(tested.status).to.equal(0);
  });
});
