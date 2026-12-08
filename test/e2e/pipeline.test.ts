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
import * as fs from "fs";
import * as path from "path";
import { FabrResult, runFabr } from "./harness";

/* `generate` as a command pipeline: commands are fabr runnables,
 * streams are wired with `|`, and `>`/`2>`/`&>` capture output as content. Two
 * loose js_script tools — `emit` writes to stdout, `upper` uppercases stdin —
 * exercise redirects and piping through the real CLI. */
const TOOLS = "plugin @fabr-build/js;\n" + "js_script emit { entry = src:emit.js; }\n" + "js_script upper { entry = src:upper.js; }\n";
const TOOL_FILES = {
  "src/emit.js": "process.stdout.write('hello\\n');\nprocess.stderr.write('noise');\n",
  "src/upper.js": "let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>process.stdout.write(d.toUpperCase()));\n",
};

/* A tool that WRITES A FILE (rather than to a stream), to exercise the `output`
 * glob that collects files the command wrote. */
const WRITER = "plugin @fabr-build/js;\njs_script writer { entry = src:writer.js; }\n";
const WRITER_FILES = { "src/writer.js": "require('fs').writeFileSync('made.txt','content\\n');\n" };

describe("e2e: generate command pipelines", () => {
  it("starts a slot server where none answers, and takes the pipeline's slot from it", function () {
    if (process.platform === "win32") {
      /* The server's path there is a named pipe, not a file to look for. */
      return;
    }
    /* In /tmp: a socket's path must be short. */
    const dir = fs.mkdtempSync("/tmp/fabr-e2e-slots-");
    try {
      const socket = path.join(dir, "slots.sock");
      const result = runFabr(
        { "PROJECT.fabr": TOOLS + "generate g { run = emit > out.txt; }\n", ...TOOL_FILES },
        ["cat", "g:out.txt"],
        undefined,
        undefined,
        { FABR_SOCKET: "", FABR_SLOT_SERVER: socket }
      );
      expect(result.status).to.equal(0);
      expect(result.stdout).to.equal("hello\n");
      expect(result.stderr).not.to.contain("not shared");
      expect(fs.readFileSync(path.join(dir, "fabr-slots-v1.log"), "utf8")).to.contain(`listening at ${socket}`);
    } finally {
      /* The server exits once its socket is gone. */
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("captures a command's stdout as content ('> name')", () => {
    const result = runFabr({ "PROJECT.fabr": TOOLS + "generate g { run = emit > out.txt; }\n", ...TOOL_FILES }, ["cat", "g:out.txt"]);
    expect(result.status).to.equal(0);
    expect(result.stdout).to.equal("hello\n");
  });

  it("pipes one stage's stdout into the next, capturing the result", () => {
    /* The docgen shape: produce | transform > file. */
    const result = runFabr({ "PROJECT.fabr": TOOLS + "generate g { run = emit | upper > out.txt; }\n", ...TOOL_FILES }, [
      "cat",
      "g:out.txt",
    ]);
    expect(result.status).to.equal(0);
    expect(result.stdout).to.equal("HELLO\n");
  });

  it("keeps command operators words in a property that is no command", () => {
    const result = runFabr(
      {
        "PROJECT.fabr":
          "plugin @fabr-build/js;\njs_script args { entry = src:args.js; args = x && y | z > w 2>&1; }\ngenerate g { run = args > out.txt; }\n",
        "src/args.js": "process.stdout.write(process.argv.slice(2).join('|'));\n",
      },
      ["cat", "g:out.txt"]
    );
    expect(result.status, result.stderr).to.equal(0);
    expect(result.stdout).to.equal("x|&&|y|||z|>|w|2>&1");
  });

  it("fails the build when any stage exits non-zero (pipefail)", () => {
    const result = runFabr(
      {
        "PROJECT.fabr": "plugin @fabr-build/js;\njs_script boom { entry = src:boom.js; }\ngenerate g { run = boom > out.txt; }\n",
        "src/boom.js": "process.exit(3);\n",
      },
      ["build", "g"]
    );
    expect(result.status).to.not.equal(0);
    expect(result.stderr).to.match(/error code 3/);
  });

  it("collects files the command wrote via the 'output' glob", () => {
    const result = runFabr({ "PROJECT.fabr": WRITER + "generate g { run = writer; output = made.txt; }\n", ...WRITER_FILES }, [
      "cat",
      "g:made.txt",
    ]);
    expect(result.status).to.equal(0);
    expect(result.stdout).to.equal("content\n");
  });

  it("reports an invalid 'env' entry at the entry, not at the target", () => {
    const result = runFabr(
      {
        "PROJECT.fabr":
          "plugin @fabr-build/js;\njs_script show { entry = src:show.js; }\n" +
          "generate g {\n  run = show > out.txt;\n  env = {\n    OK = fine;\n    '=' = bad;\n  }\n}\n",
        "src/show.js": "process.stdout.write('x');\n",
      },
      ["build", "g"]
    );
    expect(result.status).to.not.equal(0);
    expect(result.stderr).to.contain("'=' is not a valid environment variable name");
    /* Line 7 is the entry itself; the target is declared on line 3. */
    expect(result.stderr).to.match(/PROJECT\.fabr:7:\d+/);
    expect(result.stderr).to.not.match(/PROJECT\.fabr:3:\d+/);
  });

  it("streams a successful command's output to stderr by default, suppressed with -q", () => {
    /* A successful step's un-redirected output is shown live on fabr's stderr, and
     * -q silences it. Each run uses a DISTINCT marker so both are genuine cache
     * misses (the e2e cache is shared + content-addressed — an identical build
     * would be a hit and run nothing, forwarding nothing regardless of -q). */
    const project = (marker: string): Record<string, string> => ({
      "PROJECT.fabr": "plugin @fabr-build/js;\njs_script noisy { entry = src:noisy.js; }\ngenerate g { run = noisy > out.txt; }\n",
      "src/noisy.js": `process.stderr.write(${JSON.stringify(marker)});\n`,
    });
    const shown = runFabr(project("MARK-SHOWN-a1b2"), ["build", "g"]);
    expect(shown.status).to.equal(0);
    expect(shown.stderr).to.contain("MARK-SHOWN-a1b2");

    const quiet = runFabr(project("MARK-QUIET-c3d4"), ["build", "-q", "g"]);
    expect(quiet.status).to.equal(0);
    expect(quiet.stderr).to.not.contain("MARK-QUIET-c3d4");
  });

  it("reads command operators in a standalone property as words where it is substituted", () => {
    const result = runFabr(
      {
        "PROJECT.fabr":
          "plugin @fabr-build/js;\nLINE = a | b > c;\njs_script args { entry = src:args.js; }\ngenerate g { run = args ${LINE} > out.txt; }\n",
        "src/args.js": "process.stdout.write(process.argv.slice(2).join('|'));\n",
      },
      ["cat", "g:out.txt"]
    );
    expect(result.status, result.stderr).to.equal(0);
    /* `${LINE}` substitutes one word, its text. */
    expect(result.stdout).to.equal("a | b > c");
  });
});

describe("e2e: a rule written in .fabr", () => {
  /* A lint operation on js_package, written in the project: one `generate`,
   * built under `build` (`generate` has no `lint` rule), over the target's own
   * sources, its report the target's result. */
  const PROJECT =
    "plugin @fabr-build/js;\n" +
    "js_script lister { entry = tool:list.js; }\n" +
    "rule js_package pkg<BUILD_OPERATION=lint> = lint<BUILD_OPERATION=build> {\n" +
    "    generate lint {\n" +
    "        srcs = pkg.srcs;\n" +
    "        run = lister **/*.ts > lint.txt;\n" +
    "    }\n" +
    "}\n" +
    "js_package app { srcs = src:**/*.ts; }\n" +
    "js_package lib { srcs = libsrc:**/*.ts; }\n";
  const FILES = {
    "PROJECT.fabr": PROJECT,
    "tool/list.js": "for (const file of process.argv.slice(2)) console.log(`checked ${file}`);\n",
    "src/a.ts": "export const a = 1;\n",
    "src/b.ts": "export const b = 2;\n",
    "libsrc/c.ts": "export const c = 3;\n",
  };

  it("lists the operation with the operations of the plugin's types", () => {
    const result = runFabr(FILES, ["list-operations"]);
    expect(result.status, result.stderr).to.equal(0);
    expect(result.stdout).to.match(/^lint +js_package, fabr_plugin$/m);
    expect(result.stdout).to.match(/^build +.*js_package/m);
  });

  it("builds targets under the operation when its name is the command", () => {
    /* A checker that fails, so only the lint operation (not a build) fails. */
    const failing = { ...FILES, "tool/list.js": "console.error(`bad ${process.argv[2]}`);\nprocess.exit(1);\n" };
    const result = runFabr(failing, ["lint", "app"]);
    expect(result.status).to.not.equal(0);
    expect(result.stderr).to.contain("bad a.ts");
    expect(runFabr(failing, ["build", "app"]).status).to.equal(0);
  });
});

describe("e2e: environment variables in a command", () => {
  const SECRET = "s3cret-value";
  const FILES = {
    "src/fail.js": "process.exit(3);\n",
    "src/echoarg.js": "process.stdout.write(process.argv.slice(2).join('|'));\n",
  };
  const project = (body: string): Record<string, string> => ({
    "PROJECT.fabr":
      "plugin @fabr-build/js;\njs_script fail { entry = src:fail.js; }\njs_script echoarg { entry = src:echoarg.js; }\n" + body,
    ...FILES,
  });
  const run = (body: string, args: string[]): FabrResult => runFabr(project(body), args, undefined, undefined, { TOKEN: SECRET });

  it("shows the variable as written where the command fails, through another property too", () => {
    const direct = run("generate g { run = fail --token=${ENV.TOKEN} > out.txt; }\n", ["build", "g"]);
    expect(direct.status).to.equal(1);
    expect(direct.stderr).to.contain("--token=${ENV.TOKEN}");
    expect(direct.stderr).not.to.contain(SECRET);
    const through = run("TOKEN = ${ENV.TOKEN};\ngenerate g { run = fail --token=${TOKEN} > out.txt; }\n", ["build", "g"]);
    expect(through.status).to.equal(1);
    expect(through.stderr).to.contain("--token=${ENV.TOKEN}");
    expect(through.stderr).not.to.contain(SECRET);
  });

  it("runs the command again where the variable's value changed", () => {
    const body = "generate g { run = echoarg ${ENV.TOKEN} > out.txt; }\n";
    const unique = `${process.pid}-${Date.now()}`;
    const first = runFabr(project(body), ["cat", "g:out.txt"], undefined, undefined, { TOKEN: `one-${unique}` });
    const second = runFabr(project(body), ["cat", "g:out.txt"], undefined, undefined, { TOKEN: `two-${unique}` });
    expect([first.stdout, second.stdout]).to.deep.equal([`one-${unique}`, `two-${unique}`]);
  });

  it("refuses the environment spliced whole, into a target or a map", () => {
    for (const body of ["ENV; run = echoarg > out.txt;", "run = echoarg > out.txt; env = { ENV; };"]) {
      const result = run(`generate g { ${body} }\n`, ["build", "g"]);
      expect(result.status).to.equal(1);
      expect(result.stderr).to.contain("'ENV' is read only an entry at a time, so it cannot be used as a whole map");
      expect(result.stderr).not.to.contain(SECRET);
    }
  });

  it("refuses a variable as a constraint's value", () => {
    const result = run("generate g { run = echoarg > out.txt; }\nG = g<MODE=${ENV.TOKEN}>;\n", ["ls", "G"]);
    expect(result.status).to.equal(1);
    expect(result.stderr).to.contain("'MODE=${ENV.TOKEN}' may hold a secret");
    expect(result.stderr).not.to.contain(SECRET);
  });
});
