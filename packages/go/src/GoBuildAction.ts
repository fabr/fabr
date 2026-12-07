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

/**
 * The `go:build` and `go:test` steps: run `go build`, or `go test -json`,
 * over a staged module tree in vendor mode, with an environment of their own,
 * and collect the binary, or the test report. `go`'s build cache, its test
 * results among them, is fabr's store: its GOCACHEPROG program
 * (`cacheprog/`) reads and writes each action's output through the fabr
 * socket's `cache/get` and `cache/put`, in the namespace `go`, keyed by Go's
 * action id.
 */

import * as fs from "fs";
import * as path from "path";
import {
  ActionContext,
  BuildAction,
  BuildResult,
  commandLineConfig,
  Computable,
  execute,
  executePipeline,
  FabrError,
  fileSetInput,
  FileSet,
  getResultFileSet,
  IBuildActionDefinition,
  ITaskReport,
  RunnableArgument,
  stringConfig,
  stringListConfig,
  COVERAGE_REPORT_FILENAME,
  TEST_REPORT_FILENAME,
  testFailureOf,
  toArgv,
  writeFileSet,
} from "@fabr-build/core";
import { toLcov } from "./GoCoverage";
import { toGoTestReport } from "./GoTestReport";

/**
 * Where, within the step's directory and beside its work directory, `go`
 * keeps its build cache and module root: never in the work directory, which
 * `./...` walks.
 */
const GO_STATE_DIR = "../.go";

/**
 * Where, within the work directory, `go` and its cache program write their
 * temporary files: there so that a file the cache program stores through
 * the fabr socket lies in the process's working directory, as `cache/put`
 * requires; hidden, so `./...` passes over it, and collected by no pattern.
 */
const GO_TEMP_DIR = ".fabr-go-tmp";

/**
 * The environment every `go build` runs with, besides the target platform
 * and the step's own directories: nothing fetched, the toolchain given used
 * whatever a go.mod asks for, the vendored modules alone, no C toolchain.
 */
const BUILD_ENVIRONMENT: ReadonlyArray<readonly [string, string]> = [
  ["GOTOOLCHAIN", "local"],
  ["GOFLAGS", "-mod=vendor"],
  ["GOPROXY", "off"],
  ["GOSUMDB", "off"],
  ["GOWORK", "off"],
  ["GOENV", "off"],
  ["GO111MODULE", "on"],
  ["CGO_ENABLED", "0"],
];

/**
 * @return `arg` as Go's `quoted` splitting reads one word of a command line
 * (GOCACHEPROG): as it is where it holds no space or quote, otherwise in single
 * quotes or, where it holds one, double quotes, Go reading no escapes in
 * either. Throws where it holds both quotes.
 */
export function goQuoted(arg: string): string {
  if (!/[\s'"]/.test(arg)) {
    return arg;
  }
  if (!arg.includes("'")) {
    return `'${arg}'`;
  }
  if (!arg.includes('"')) {
    return `"${arg}"`;
  }
  throw new FabrError(`'${arg}' cannot be quoted for Go: it holds both kinds of quote`);
}

/** The GOCACHEPROG program, beside this module once built. */
const CACHE_PROGRAM = path.join(__dirname, "cacheprog", "fabr-go-cacheprog.js");

/** A `go` run's command and environment in a step's work directory, staged. */
interface IGoRun {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Record<string, string>;
}

/**
 * Stage `action`'s files in the step's work directory, and make the `go`
 * command's run there: its own environment (the action's `env`, its GOROOT,
 * its state beside the work directory, and the cache program, which keeps
 * Go's build cache in fabr's through the step's socket cache).
 */
function stageGoRun(action: BuildAction, ctx: ActionContext, report: ITaskReport): Computable<IGoRun> {
  const files = fileSetInput(action, "files");
  const argv = toArgv(commandLineConfig(action, "argv")).map(arg => arg.toUnmaskedString());
  const state = path.resolve(ctx.workDir, GO_STATE_DIR);
  const env: Record<string, string> = {
    ...Object.fromEntries(
      stringListConfig(action, "env").map(entry => [entry.substring(0, entry.indexOf("=")), entry.substring(entry.indexOf("=") + 1)])
    ),
    /* `go` finds its GOROOT from where it lies; stated, a tree-pool link cannot mislead it. */
    GOROOT: path.resolve(ctx.workDir, path.dirname(path.dirname(argv[0]))),
    GOCACHE: path.join(state, "cache"),
    GOPATH: path.join(state, "path"),
    GOMODCACHE: path.join(state, "path", "mod"),
    GOTMPDIR: path.resolve(ctx.workDir, GO_TEMP_DIR),
    PATH: "",
    ...(fs.existsSync(CACHE_PROGRAM) ? { GOCACHEPROG: `${goQuoted(process.execPath)} ${goQuoted(CACHE_PROGRAM)}` } : {}),
  };
  return ctx
    .admit(report, () =>
      writeFileSet(ctx.workDir, files).then(() => {
        fs.mkdirSync(env.GOTMPDIR, { recursive: true });
      })
    )
    .then(() => ({
      command: path.resolve(ctx.workDir, argv[0]),
      args: argv.slice(1),
      env,
    }));
}

function runGoBuild(action: BuildAction, ctx: ActionContext, report: ITaskReport): Computable<BuildResult> {
  const output = stringConfig(action, "output");
  return stageGoRun(action, ctx, report)
    .then(({ command, args, env }) => execute(ctx.processLimit, ctx.socket, command, args, ctx.workDir, env, report))
    .then(() => ctx.admit(report, () => getResultFileSet(ctx.workDir, output)))
    .then(result => ({ result }));
}

/** Where `go test -json` writes its events, in the work directory. */
const TEST_EVENTS_FILE = ".go-test-events.jsonl";

/** Where a measured run's `go test` writes its coverage profile, in the work directory. */
export const COVERAGE_PROFILE_FILE = ".go-cover.out";

/** The table naming each file a coverage profile may name (`<module path>/<file>`) by its source path, staged as JSON. */
export const COVERAGE_SOURCES_FILE = ".go-cover-sources.json";

/**
 * Run `go test -json` and yield its events as the CTRF report
 * ({@link toGoTestReport}), and for a measured run its coverage profile as
 * lcov beside it ({@link toLcov}). A run whose tests failed is a result: its
 * task ends as failed. A run that wrote no event, or where `go` failed and no
 * test did, fails with `go`'s own output.
 */
function runGoTest(action: BuildAction, ctx: ActionContext, report: ITaskReport): Computable<BuildResult> {
  const events = path.join(ctx.workDir, TEST_EVENTS_FILE);
  const measured = stringConfig(action, "measured", "off") === "on";
  return stageGoRun(action, ctx, report)
    .then(({ command, args, env }) =>
      executePipeline(
        ctx.processLimit,
        ctx.socket,
        [{ argv: [command, ...args], stdoutFile: TEST_EVENTS_FILE }],
        ctx.workDir,
        () => ctx.createOutput(),
        undefined,
        report,
        new Map(Object.entries(env))
      ).then(
        () => undefined,
        (err: Error) => err
      )
    )
    .then(failure => {
      const text = fs.existsSync(events) ? fs.readFileSync(events, "utf8") : "";
      if (text.trim() === "") {
        throw failure ?? new FabrError("go test reported nothing");
      }
      const tested = toGoTestReport(text);
      fs.writeFileSync(path.join(ctx.workDir, TEST_REPORT_FILENAME), JSON.stringify(tested, undefined, 2));
      const profile = path.join(ctx.workDir, COVERAGE_PROFILE_FILE);
      if (measured && fs.existsSync(profile)) {
        const sourcePaths = new Map(
          Object.entries(JSON.parse(fs.readFileSync(path.join(ctx.workDir, COVERAGE_SOURCES_FILE), "utf8")) as Record<string, string>)
        );
        fs.writeFileSync(path.join(ctx.workDir, COVERAGE_REPORT_FILENAME), toLcov(fs.readFileSync(profile, "utf8"), sourcePaths));
      }
      const failed = testFailureOf(tested);
      /* `go` failing where no test did failed outside the tests (a package
       * that does not build, a crash before any test ran). */
      if (failure !== undefined && failed === undefined) {
        throw failure;
      }
      if (failed !== undefined) {
        report.fail(failed);
      }
      return ctx.admit(report, () =>
        getResultFileSet(ctx.workDir, measured ? [TEST_REPORT_FILENAME, COVERAGE_REPORT_FILENAME] : TEST_REPORT_FILENAME)
      );
    })
    .then(result => ({ result }));
}

/* Bump the version when what the step does changes. */
const GO_TEST_STEP: IBuildActionDefinition = { id: "go:test", version: 2, run: runGoTest };

/**
 * @return the action running `go test` with `argv` (the `go` command and its
 * `test` arguments, `-json` among them) in a work directory holding `files`,
 * under `env` beside the step's own environment, yielding the CTRF report;
 * `measured`, with `files` holding {@link COVERAGE_SOURCES_FILE} and the
 * arguments writing {@link COVERAGE_PROFILE_FILE}, the lcov report too.
 */
export function createGoTestAction(
  files: FileSet,
  argv: readonly RunnableArgument[],
  env: ReadonlyArray<readonly [string, string]>,
  measured: boolean
): BuildAction {
  return new BuildAction(
    GO_TEST_STEP,
    { files },
    {
      argv,
      env: [...BUILD_ENVIRONMENT, ...env].map(([name, value]) => `${name}=${value}`),
      ...(measured ? { measured: "on" } : {}),
    }
  );
}

/* Bump the version when what the step does changes. */
const GO_BUILD_STEP: IBuildActionDefinition = { id: "go:build", version: 1, run: runGoBuild };

/**
 * @return the `go build` flags `buildType` (`BUILD_TYPE`) asks for: under
 * `debug`, no optimization or inlining, so a debugger can step through the
 * code and read its variables; under `release`, no symbol table or debug
 * information; under any other, none.
 */
export function buildTypeFlags(buildType: string): string[] {
  return buildType === "debug" ? ["-gcflags=all=-N -l"] : buildType === "release" ? ["-ldflags=-s -w"] : [];
}

/**
 * @return the action building with `argv` (the `go` command and its `build`
 * arguments) in a work directory holding `files`, under `env` (each
 * `NAME=value`) beside the step's own environment, and collecting `output`.
 */
export function createGoBuildAction(
  files: FileSet,
  argv: readonly RunnableArgument[],
  env: ReadonlyArray<readonly [string, string]>,
  output: string
): BuildAction {
  return new BuildAction(
    GO_BUILD_STEP,
    { files },
    { argv, output, env: [...BUILD_ENVIRONMENT, ...env].map(([name, value]) => `${name}=${value}`) }
  );
}
