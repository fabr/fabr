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
import { runFabr } from "./harness";

/* Command substitution: `` `cmd` `` runs a fabr runnable and substitutes its
 * stdout as text, in any name position — a name part like `${...}`, not a value.
 *
 * The tools are loose js_scripts. `ver` prints a version-ish string; `multi`
 * prints several whitespace-separated words over several lines; `noisy` writes
 * to both streams; `echoarg` prints its arguments `|`-joined, so a substituted
 * value's exact text — and its word boundaries — are visible through `cat`. */
const TOOLS =
  "plugin @fabr-build/js;\n" +
  "js_script ver { entry = src:ver.js; }\n" +
  "js_script multi { entry = src:multi.js; }\n" +
  "js_script noisy { entry = src:noisy.js; }\n" +
  "js_script echoarg { entry = src:echoarg.js; }\n";
const TOOL_FILES = {
  "src/ver.js": "process.stdout.write('1.2.3\\n');\n",
  "src/multi.js": "process.stdout.write('-I/a\\n\\n  -I/b \\n');\n",
  "src/noisy.js": "process.stdout.write('out');\nprocess.stderr.write('err');\n",
  "src/echoarg.js": "process.stdout.write(process.argv.slice(2).join('|'));\n",
  "src/upper.js":
    "let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>process.stdout.write(d.trim().toUpperCase()));\n",
};

/** A `generate` target per case, `case_<name>`, its command the case's spec,
 *  each capturing to a file named for the case. They are built together, by one `fabr cp` of
 *  every capture, and each case reads its own file back. */
const SPECS = new Map<string, string>([
  ["plain", "echoarg `ver`"],
  ["adjacent", "echoarg v`ver`-final"],
  ["whitespace", "echoarg `multi`"],
  ["noisy", "echoarg `noisy`"],
  ["dupd", "echoarg `noisy 2>&1`"],
  ["global", "echoarg ${VERSION}"],
  ["quoted", "echoarg '`ver`'"],
  ["piped", "echoarg `noisy | upper`"],
  ["sequenced", "echoarg `ver && noisy`"],
  ["command_var", "echoarg `${TOOL}`"],
  ["argument_var", "echoarg `echoarg ${WHAT}`"],
  ["redirect_log", "echoarg `noisy 2> log`"],
  ["redirect_stdout", "echoarg `noisy 2> stdout`"],
  ["redirect_value", "echoarg `noisy 2> value`"],
  ["redirected", "echoarg x`ver > gone`y"],
]);
const BATCH = {
  "PROJECT.fabr":
    TOOLS +
    "js_script upper { entry = src:upper.js; }\n" +
    "VERSION = `ver`;\n" +
    "TOOL = ver;\n" +
    "WHAT = hello;\n" +
    "WHICH = 1.2.3;\n" +
    [...SPECS].map(([name, spec]) => `generate case_${name} { run = ${spec} > ${name}.txt; }\n`).join("") +
    /* Feature detection's shape: a probe decides which declaration is in force.
     * Guards filter rather than rank, so the alternatives must be disjoint. */
    "generate case_guarded { run<WHICH=`ver`> = echoarg matched > guarded.txt;\n" +
    "                        run<WHICH=9.9.9> = echoarg other > guarded.txt; }\n",
  ...TOOL_FILES,
};
const NAMES = [...SPECS.keys(), "guarded"];

describe("e2e: command substitution", () => {
  let batch: ReturnType<typeof runFabr>;
  beforeAll(() => {
    batch = runFabr(
      BATCH,
      ["cp", ...NAMES.map(name => `case_${name}:${name}.txt`), "out"],
      NAMES.map(name => `out/${name}.txt`)
    );
  });

  /** @return what the target `name` captured, asserting the batch built it. */
  function captured(name: string): string | undefined {
    const value = batch.files?.[`out/${name}.txt`];
    expect(value, `${name}: ${batch.stderr}`).to.be.a("string");
    expect(batch.status, batch.stderr).to.equal(0);
    return value;
  }

  it("substitutes a command's stdout as text", () => {
    expect(captured("plain")).to.equal("1.2.3");
  });

  it("composes with adjacent text, as a part rather than a whole value", () => {
    /* A substitution concatenates with adjacent text exactly as `${...}` does,
     * and the result stays ONE argument. */
    expect(captured("adjacent")).to.equal("v1.2.3-final");
  });

  it("trims and collapses whitespace runs, as a shell does", () => {
    /* `-I/a\n\n  -I/b \n` becomes `-I/a -I/b`: trailing newlines gone, internal
     * runs (newlines included) collapsed to single spaces. It stays one
     * argument — substitution is text into a name, and the name was written as
     * one word; there is no word-splitting to re-split it. */
    expect(captured("whitespace")).to.equal("-I/a -I/b");
  });

  it("keeps stderr out of the value until it is dup'd in", () => {
    expect(captured("noisy")).to.equal("out");
    /* `2>&1` is the whole of "modulo redirection": it folds the diagnostic
     * stream into the value. */
    expect(captured("dupd")).to.equal("outerr");
  });

  it("runs in a global, which has no owning target", () => {
    /* The target-free demand path: a global belongs to no target, so the
     * substitution describes its own work item rather than borrowing a name. */
    expect(captured("global")).to.equal("1.2.3");
  });

  it("is inert inside single quotes, which are literal-only", () => {
    expect(captured("quoted")).to.equal("`ver`");
  });

  it("runs a pipeline inside a substitution", () => {
    /* `noisy` rather than `ver` so the second stage visibly does something —
     * uppercasing a version number proves nothing. */
    expect(captured("piped")).to.equal("OUT");
  });

  it("runs pipelines joined by '&&', their outputs taken in order", () => {
    expect(captured("sequenced")).to.equal("1.2.3 out");
  });

  it("substitutes variables inside the command itself", () => {
    /* A command's own words are ordinary names, substituted before it runs — so
     * a tool named by a global is how you would actually write this. */
    expect(captured("command_var")).to.equal("1.2.3");
  });

  it("substitutes variables in a command's arguments", () => {
    expect(captured("argument_var")).to.equal("hello");
  });

  it("runs in a guard, deciding which declaration applies", () => {
    expect(captured("guarded")).to.equal("matched");
  });

  it("reports a failing command against the command", () => {
    const result = runFabr({ "PROJECT.fabr": TOOLS + "generate g { run = echoarg `nosuchtool` > out.txt; }\n", ...TOOL_FILES }, [
      "cat",
      "g:out.txt",
    ]);
    expect(result.status).to.not.equal(0);
    expect(result.stderr).to.contain("nosuchtool");
  });

  it("treats a named redirect inside a substitution as /dev/null", () => {
    /* The FileSet a substitution's pipeline produces is read for one entry and
     * dropped, so a redirect target is meaningless as a *name* and means only
     * "not on my terminal" — `2> log` silences stderr and writes nothing. */
    expect(captured("redirect_log")).to.equal("out");
  });

  it("cannot have its value displaced by a redirect naming the capture", () => {
    /* A redirect inside a substitution is captured under a generated name,
     * whatever it names, so no redirect target can name the value's capture. */
    expect(captured("redirect_stdout")).to.equal("out");
    expect(captured("redirect_value")).to.equal("out");
  });

  it("yields an empty value when the command redirects its own stdout", () => {
    /* As `$(cmd > f)` is in a shell: the value IS stdout, so sending it
     * elsewhere leaves nothing behind. */
    expect(captured("redirected")).to.equal("xy");
  });

  it("shows a substitution over a variable as written, where its output is used", () => {
    const files = {
      "PROJECT.fabr": TOOLS + "js_script fail { entry = src:fail.js; }\ngenerate g { run = fail `echoarg ${ENV.TOKEN}` > out.txt; }\n",
      ...TOOL_FILES,
      "src/fail.js": "process.exit(3);\n",
    };
    const result = runFabr(files, ["build", "g"], undefined, undefined, { TOKEN: "s3cret-value" });
    expect(result.status).to.equal(1);
    expect(result.stderr).to.contain("`echoarg ${ENV.TOKEN}`");
    expect(result.stderr).not.to.contain("s3cret-value");
  });
});
