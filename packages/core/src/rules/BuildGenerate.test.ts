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
import { Computable } from "../core/Computable";
import { BuildCache } from "../core/BuildCache";
import { EMPTY_FILESET, FileSet, IFile } from "../core/FileSet";
import { MemoryFile } from "../core/MemoryFS";
import { RunnableFileSet } from "../core/RunnableFileSet";
import { HostLink } from "../core/SymlinkFile";
import type { TargetContext } from "../context/index";
import { INameValue, syntheticValue } from "../model/AST";
import { BUILD_OPERATION, Constraints } from "../model/Constraints";
import { reportFailure } from "../model/ErrorFormatter";
import { ExecutionContext } from "../model/ExecutionContext";
import { hostDeclarations } from "../model/HostDeclarations";
import { toBuildModel } from "../model/ModelBuilder";
import { parseBuildString, parseName } from "../model/Parser";
import { LogFormatter, LogLevel } from "../support/Log";
import { hostTriple } from "../support/Platform";
import { toPosix } from "../support/Paths";
import { StringReader } from "../support/StringReader";
import { PluginContribution } from "./Types";
import generate from "./BuildGenerate";
import hostSearchPath from "./HostSearchPath";

/* The scripts the `test_node` targets run, by target name. */
const SCRIPTS = new Map<string, string>([
  ["emit", "process.stdout.write('hello\\n');\nprocess.stderr.write('noise');\n"],
  ["upper", "let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>process.stdout.write(d.toUpperCase()));\n"],
  ["writer", "require('fs').writeFileSync('made.txt','content\\n');\n"],
  ["shout", "process.stdout.write(require('fs').readFileSync(process.argv[2], 'utf8').toUpperCase());\n"],
  ["boom", "process.exit(3);\n"],
  ["args", "process.stdout.write(process.argv.slice(2).join('\\n'));\n"],
  ["echoarg", "process.stdout.write(process.argv.slice(2).join('|'));\n"],
  [
    "show",
    "process.stdout.write([process.env.GREETING, process.env.LEVEL, String(process.env.FABR_GENERATE_TEST_LEAK), String(process.env.PATH || undefined)].join('|'));\n",
  ],
  ["both", "require('fs').writeFileSync('made.txt','written\\n');\nprocess.stdout.write('printed\\n');\n"],
  ["lister", "for (const file of process.argv.slice(2)) console.log(`checked ${file}`);\n"],
  [
    "keeper",
    'const fs = require("fs");\n' +
      'fs.mkdirSync(".state", { recursive: true });\n' +
      'fs.writeFileSync(".state/seen", fs.existsSync(".fabr-changes") ? fs.readFileSync(".fabr-changes") : "cold\\n");\n' +
      'const count = fs.existsSync(".state/count") ? Number(fs.readFileSync(".state/count", "utf8")) : 0;\n' +
      'fs.writeFileSync(".state/count", `${count + 1}\\n`);\n' +
      'fs.writeFileSync("out.txt", fs.readFileSync(".state/count", "utf8") + fs.readFileSync(".state/seen", "utf8"));\n',
  ],
  ["appender", 'const fs = require("fs");\nfs.appendFileSync("log.txt", fs.readFileSync("data.txt"));\n'],
]);

/* A runnable whose entry is the script of its name, run by the node running these tests. */
const contributions: PluginContribution[] = [
  {
    rules: [
      { type: "generate", properties: { [BUILD_OPERATION]: "build" }, ...generate },
      {
        type: "test_node",
        properties: {},
        evaluate: (context: TargetContext) =>
          Computable.resolve(
            RunnableFileSet.forEntry(
              new FileSet(new Map([[`${context.name}.js`, MemoryFile.from(SCRIPTS.get(context.name) ?? "")]])),
              `${context.name}.js`,
              [],
              new HostLink("node", process.execPath)
            )
          ),
      },
    ],
    repositories: [{ type: "host_searchpath", provider: hostSearchPath.provider }],
  },
];

/* `generate`'s targetdef as STD.fabr declares it, and a `test_node` target per script. */
const PREAMBLE =
  "default BUILD_OPERATION = build;\n" +
  "targetdef generate { srcs = FILES; run = REQUIRED COMMAND; output = STRING; incremental = STRING; changes = STRING; env = MAP; }\n" +
  "targetdef test_node { }\n" +
  "targetdef host_searchpath { }\n" +
  "host_searchpath @host { }\n" +
  [...SCRIPTS.keys()].map(name => `test_node ${name} { }\n`).join("");

/** Make `name` a reference written on the command line. */
function writtenOnCommandLine(name: string): INameValue {
  const source = { fs: EMPTY_FILESET, file: "<command-line>", reader: new StringReader(name) };
  return syntheticValue(parseName(name), source, 0, name.length);
}

/** @return a tree of `files`, each name to its text. */
function treeOf(files: ReadonlyMap<string, string> = new Map()): FileSet {
  return new FileSet(new Map<string, IFile>([...files].map(([name, text]) => [name, MemoryFile.from(text)])));
}

describe("generate", () => {
  const log = new LogFormatter(LogLevel.Warn, () => undefined);
  const cacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), "fabr-generate-test-"));
  afterAll(() => fs.rmSync(cacheRoot, { recursive: true, force: true }));
  const execution = new ExecutionContext(new BuildCache(cacheRoot, log), log, EMPTY_FILESET, EMPTY_FILESET);
  /* The lines the steps wrote, as the driver is shown them. */
  const output: string[] = [];
  execution.onBuildEvent(
    event => {
      if (event.kind === "task-output") {
        output.push(event.line);
      }
    },
    { output: true }
  );

  /** Build `name` in a project of `source`, over `tree`, with the variables of `environment`, and @return its files. */
  async function build(
    source: string,
    name: string,
    tree: FileSet = EMPTY_FILESET,
    environment: ReadonlyMap<string, string> = new Map()
  ): Promise<FileSet> {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const model = toBuildModel(
      [...hostDeclarations(hostTriple(), environment), parseBuildString(tree, "PROJECT.fabr", PREAMBLE + source, logger)],
      logger,
      contributions
    );
    expect(errors).to.deep.equal([]);
    const sources = await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine(name));
    return FileSet.unionAll(...(sources as FileSet[]));
  }

  /** Build `name` as {@link build} does, and @return its failure as the driver reports it. */
  async function failure(source: string, name: string, tree?: FileSet, environment?: ReadonlyMap<string, string>): Promise<string> {
    const err = await build(source, name, tree, environment).then(
      () => expect.fail(`expected building '${name}' to fail`),
      (error: Error) => error
    );
    const lines: string[] = [];
    reportFailure(new LogFormatter(LogLevel.Info, msg => lines.push(msg)), err);
    return lines.join("\n");
  }

  const names = (files: FileSet): string[] => [...files].map(([file]) => file).sort();
  const text = async (files: FileSet, file: string): Promise<string> => {
    expect(files.getFile(file), `expected '${file}' among ${names(files).join(", ")}`).to.not.equal(undefined);
    return files.getFile(file)!.readString();
  };

  it("runs a program of the host as a command", async () => {
    const files = await build(
      `generate g { run = @host:'${toPosix(process.execPath)}' -e "process.stdout.write(process.execPath)" > out.txt; }\n`,
      "g"
    );
    expect(await text(files, "out.txt")).to.equal(process.execPath);
  });

  it("runs pipelines joined by '&&' in order, a later one reading what an earlier one kept", async () => {
    const files = await build("generate g { run = emit > a.txt && shout a.txt > b.txt; }\n", "g");
    expect(names(files)).to.deep.equal(["a.txt", "b.txt"]);
    expect(await text(files, "b.txt")).to.equal("HELLO\n");
  });

  it("reads words joined by '&&' as a command list, keeping only the captures", async () => {
    const files = await build("generate g { run = writer && shout made.txt > b.txt; }\n", "g");
    /* What `writer` wrote is no capture, so it is no part of the result. */
    expect(names(files)).to.deep.equal(["b.txt"]);
    expect(await text(files, "b.txt")).to.equal("CONTENT\n");
  });

  it("stops at the first command that fails", async () => {
    output.length = 0;
    const report = await failure("generate g { run = boom && emit > out.txt; }\n", "g");
    expect(report).to.match(/error code 3/);
    /* `emit` writes `noise` to stderr wherever it runs. */
    expect(report).to.not.contain("noise");
    expect(output.join("\n")).to.not.contain("noise");
  });

  it("rejects a '&&' with no command beside it, at the '&&'", async () => {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    toBuildModel(
      [parseBuildString(EMPTY_FILESET, "PROJECT.fabr", PREAMBLE + "generate g { run = emit &&; }\n", logger)],
      logger,
      contributions
    );
    expect(errors.join("\n")).to.contain("empty command (nothing beside '&&')");
    expect(errors.join("\n")).to.contain(`PROJECT.fabr:${PREAMBLE.split("\n").length}:25`);
  });

  it("refuses two redirections keeping one name", async () => {
    expect(await failure("generate g { run = emit > a.txt && emit > a.txt; }\n", "g")).to.contain(
      "'a.txt' is kept by two redirections of the command"
    );
  });

  it("merges stdout and stderr with '&>'", async () => {
    const both = await text(await build("generate g { run = emit &> both.txt; }\n", "g"), "both.txt");
    expect(both).to.contain("hello");
    expect(both).to.contain("noise");
  });

  it("passes a quoted argument's metacharacters through verbatim", async () => {
    const files = await build('generate g { run = args "Fast (and small)!" "a|b" "a * b" "[x]" > out.txt; }\n', "g");
    expect(await text(files, "out.txt")).to.equal("Fast (and small)!\na|b\na * b\n[x]");
  });

  it("runs a reusable command defined in a standalone property", async () => {
    const files = await build("shared_cmd = emit | upper > out.txt;\ngenerate g { run = shared_cmd; }\n", "g");
    expect(await text(files, "out.txt")).to.equal("HELLO\n");
  });

  it("substitutes ${vars} in a command name", async () => {
    const files = await build("TOOL = emit;\ngenerate g { run = ${TOOL} > out.txt; }\n", "g");
    expect(await text(files, "out.txt")).to.equal("hello\n");
  });

  it("resolves a command written as a projection of a runnable", async () => {
    const files = await build("generate g { run = emit:emit.js > out.txt; }\n", "g");
    expect(await text(files, "out.txt")).to.equal("hello\n");
  });

  it("positions an unresolvable command name at the command word", async () => {
    const report = await failure("generate g { run = nosuchtool > out.txt; }\n", "g");
    expect(report).to.match(/Unknown name 'nosuchtool'/);
    expect(report).to.contain("^^^^^^^^^^");
  });

  it("reads stdin from a file path ('< path')", async () => {
    const files = await build(
      "generate g { run = upper < src/input.txt > out.txt; }\n",
      "g",
      treeOf(new Map([["src/input.txt", "hello\n"]]))
    );
    expect(await text(files, "out.txt")).to.equal("HELLO\n");
  });

  it("renames the files the command wrote by an 'output' rename projection", async () => {
    const files = await build("generate g { run = writer; output = *.txt -> dist/*.txt; }\n", "g");
    expect(names(files)).to.deep.equal(["dist/made.txt"]);
    expect(await text(files, "dist/made.txt")).to.equal("content\n");
  });

  it("errors when the 'output' glob matches nothing the command wrote", async () => {
    const report = await failure("generate g { run = writer; output = dist:**; }\n", "g");
    expect(report).to.match(/no files matching output pattern 'dist:\*\*'/);
    expect(report).to.match(/help:/);
  });

  it("runs the commands with the 'env' variables, and no others", async () => {
    /* Set in this process, so a step inheriting fabr's environment would see it. */
    process.env.FABR_GENERATE_TEST_LEAK = "leaked";
    try {
      const files = await build("generate g { run = show > out.txt; env = { GREETING = hello there; LEVEL = 3; } }\n", "g");
      expect(await text(files, "out.txt")).to.equal("hello there|3|undefined|undefined");
    } finally {
      delete process.env.FABR_GENERATE_TEST_LEAK;
    }
  });

  it("selects a redirect with 'output', renamed like a written file", async () => {
    const files = await build("generate g { run = emit > out.txt; output = *.txt -> dist/*.txt; }\n", "g");
    expect(names(files)).to.deep.equal(["dist/out.txt"]);
    expect(await text(files, "dist/out.txt")).to.equal("hello\n");
  });

  it("collects only what 'output' selects, leaving out a redirect it does not", async () => {
    const files = await build("generate g { run = both > log.txt; output = made.txt; }\n", "g");
    expect(names(files)).to.deep.equal(["made.txt"]);
  });

  it("reports a redirect named like a written file 'output' selects as a conflict", async () => {
    const report = await failure("generate g { run = both > made.txt; output = made.txt; }\n", "g");
    expect(report).to.contain("made.txt");
    expect(report).to.match(/conflict/i);
  });

  it("hands a command what it kept from its last successful run, and what changed since", async () => {
    const source =
      "generate kept_state_probe { srcs = data:**; run = keeper; output = out.txt; incremental = .state/**; changes = .fabr-changes; }\n";
    const run = async (data: Record<string, string>): Promise<FileSet> =>
      build(source, "kept_state_probe", treeOf(new Map(Object.entries(data).map(([name, content]) => [`data/${name}`, content]))));
    expect(await text(await run({ "a.txt": "1" }), "out.txt")).to.equal("1\ncold\n");
    expect(await text(await run({ "a.txt": "2" }), "out.txt")).to.equal("2\nM\ta.txt\n");
    expect(await text(await run({ "a.txt": "2", "b.txt": "b" }), "out.txt")).to.equal("3\nA\tb.txt\n");
    const last = await run({ "b.txt": "b" });
    expect(await text(last, "out.txt")).to.equal("4\nD\ta.txt\n");
    /* What it keeps is not what it delivers. */
    expect(names(last)).to.deep.equal(["out.txt"]);
  });

  it("delivers a file both output and kept, and hands it back to the next run", async () => {
    const source = "generate kept_output_probe { srcs = data:**; run = appender; output = log.txt; incremental = log.txt; }\n";
    const run = async (data: string): Promise<string> =>
      text(await build(source, "kept_output_probe", treeOf(new Map([["data/data.txt", data]]))), "log.txt");
    expect(await run("one\n")).to.equal("one\n");
    expect(await run("two\n")).to.equal("one\ntwo\n");
  });

  it("is built by a rule written in .fabr for each target the rule matches, from its own properties", async () => {
    const source =
      "targetdef lintable { srcs = FILES; }\n" +
      "rule lintable pkg<BUILD_OPERATION=lint> = lint<BUILD_OPERATION=build> {\n" +
      "    generate lint {\n" +
      "        srcs = pkg.srcs;\n" +
      "        run = lister **/*.ts > lint.txt;\n" +
      "    }\n" +
      "}\n" +
      "lintable app { srcs = src:**/*.ts; }\n" +
      "lintable lib { srcs = libsrc:**/*.ts; }\n";
    const tree = treeOf(
      new Map([
        ["src/a.ts", "a"],
        ["src/b.ts", "b"],
        ["libsrc/c.ts", "c"],
      ])
    );
    expect(await text(await build(source, "app<BUILD_OPERATION=lint>", tree), "lint.txt")).to.equal("checked a.ts\nchecked b.ts\n");
    expect(await text(await build(source, "lib<BUILD_OPERATION=lint>", tree), "lint.txt")).to.equal("checked c.ts\n");
  });

  describe("with environment variables", () => {
    const ENVIRONMENT = new Map([["TOKEN", "s3cret-value"]]);

    it("runs the command with the variable's value", async () => {
      const files = await build("generate g { run = echoarg --token=${ENV.TOKEN} > out.txt; }\n", "g", EMPTY_FILESET, ENVIRONMENT);
      expect(await text(files, "out.txt")).to.equal("--token=s3cret-value");
    });

    it("substitutes a default for a variable that is not set", async () => {
      const files = await build(
        "generate g { run = echoarg ${ENV.UNSET_VARIABLE:-fallback} ${ENV.TOKEN:+set} > out.txt; }\n",
        "g",
        EMPTY_FILESET,
        ENVIRONMENT
      );
      expect(await text(files, "out.txt")).to.equal("fallback|set");
    });

    it("refuses a variable that is not set", async () => {
      const report = await failure("generate g { run = echoarg ${ENV.UNSET_VARIABLE} > out.txt; }\n", "g", EMPTY_FILESET, ENVIRONMENT);
      expect(report).to.contain("'ENV' has no key 'UNSET_VARIABLE'");
    });
  });
});
