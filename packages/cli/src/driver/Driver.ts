/*
 * Copyright (c) 2022 Nathan Keynes <nkeynes@deadcoderemoval.net>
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

import {
  affectsAny,
  audit,
  auditSarif,
  BUILD_OPERATION,
  BuildContext,
  BuildModel,
  buildOperation,
  Computable,
  ComputableHandle,
  Constraints,
  COVERAGE_REPORT_FILENAME,
  coverageTotals,
  declName,
  declPosn,
  describeOperation,
  Diagnostic,
  ExecutionContext,
  Fabr,
  FABR_SOCKET_VARIABLE,
  FabrError,
  FileSource,
  IncompleteRef,
  NamespaceRef,
  FILES_OPERATION,
  FileSet,
  forceTargets,
  formatFlakyTests,
  formatTestFailures,
  formatTestSummary,
  getCoverageReports,
  getTestArtifacts,
  getTestReport,
  globMatcher,
  hashString,
  helpOf,
  ICoverageTotal,
  IDiagnosticDetail,
  IFile,
  IPropertyDecl,
  IResolvedWriteBack,
  ISarifLocation,
  isFileSource,
  isGlob,
  isNameValue,
  ISourceSpan,
  isPropertyDecl,
  ITargetDecl,
  ITargetDefDecl,
  ITestReport,
  JsonRpcConnection,
  lcovOf,
  Log,
  LogFormatter,
  LogLevel,
  mapComputable,
  MemoryFile,
  mergeCoverage,
  mergeTestReports,
  MultiError,
  Name,
  osvServer,
  parseJson,
  parseLcov,
  parseName,
  patternsText,
  prepareOperation,
  Property,
  propertyTypeName,
  PublishableFileSet,
  purgeCache,
  Reference,
  refuseNamespaces,
  reportFailure,
  resolvedName,
  ResolvedName,
  sarifLocation,
  sbom,
  signalInteractiveChild,
  SlotServerClient,
  slotServerPath,
  SlotSource,
  sourcePathOf,
  spawnSlotServer,
  SourceRef,
  childPath,
  expandNamespaces,
  targetsReadWithin,
  TEST_FILE_PATTERN,
  TEST_NAME_PATTERN,
  testFilePatternsOf,
  testOperation,
  TestsFailedError,
  toError,
  toJUnitXml,
  toPosix,
  toRunnable,
  toVexStatements,
  VexStatement,
  writeBackCandidates,
  writeFileSet,
  getVersionString,
} from "@fabr-build/core";
import { runInteractive, RunSupervisor } from "./RunHandler";
import { shellInto } from "./ShellHandler";
import { DependencyTree, renderAudit, renderDependencyTrees, sectionsOf } from "./DepsTree";
import { publishSync } from "./SyncHandler";
import { BspServer } from "./BspServer";
import { LanguageServer } from "./LanguageServer";
import { completeCommandLine, Mode, Options } from "./Command";
import { getSourceRoot, getBuildCacheRoot } from "./Environment";
import { IInvocationSite } from "./CommandLineSource";
import { TerminalInteraction } from "./Interaction";
import { identityProviderOf } from "./Identity";
import { ProgressReporter } from "./Progress";
import { TraceWriter } from "./Trace";
import { setActiveTerminal, TerminalStream } from "./Terminal";
import * as fs from "node:fs";
import * as path from "node:path";

const DIAG_FAILED = Diagnostic.Error<{ work: string }>("{work} failed");
const DIAG_ERROR = Diagnostic.Error<{ message: string }>("{message}");
const DIAG_TEST_RESULT = Diagnostic.Info<{ name: string; summary: string }>("{name}: {summary}");
const DIAG_COVERAGE = Diagnostic.Info<{ lines: string; functions: string; branches: string }>(
  "Coverage: lines {lines}, functions {functions}, branches {branches}"
);
const DIAG_COVERAGE_WRITTEN = Diagnostic.Info<{ file: string }>("Coverage report written to {file}");
const DIAG_SLOTS_UNSHARED = Diagnostic.Warn<{ message: string }>("{message}");
const DIAG_TRACE_UNWRITTEN = Diagnostic.Warn<{ file: string; message: string }>("Could not write the trace to {file}: {message}");
const DIAG_TEST_REPORT_WRITTEN = Diagnostic.Info<{ file: string }>("Test report written to {file}");
const DIAG_ARTIFACTS_WRITTEN = Diagnostic.Info<{ count: number; dir: string }>("Copied {count} test artifact(s) to {dir}");
const DIAG_CACHE_IN_USE = Diagnostic.Error<{ root: string; processes: string }>(
  "fabr's cache at {root} is in use by other fabr processes ({processes})"
);
const DIAG_CACHE_PURGED_IN_USE = Diagnostic.Warn<{ root: string; processes: string }>(
  "fabr's cache at {root} was in use by other fabr processes ({processes}); they may fail"
);
const DIAG_ARTIFACTS_NONE = Diagnostic.Info<Record<string, never>>("No test run kept any artifacts");
const DIAG_COVERAGE_NONE = Diagnostic.Warn<Record<string, never>>("No test target measured any coverage");
/* Measured files whose source maps name no source, which the report leaves out. */
const DIAG_COVERAGE_UNPLACEABLE = Diagnostic.Warn<{ count: number; examples: string }>(
  "Left {count} file(s) out of the coverage report, their source maps naming no source: {examples}"
);
/* A target declares it fixes an advisory that does not affect the package it
 * is made from (a stale or misspelt id). */
const DIAG_AUDIT_UNMATCHED_FIX = Diagnostic.Warn<{ target: string; id: string; pkg: string }>(
  "'{target}' declares it fixes {id}, which is not an advisory affecting {pkg}"
);
const DIAG_AUDIT_UNATTACHED_FIX = Diagnostic.Warn<{ target: string; id: string }>(
  "'{target}' declares it fixes {id}, but is made from no published package for an advisory to affect"
);
const DIAG_WATCHING = Diagnostic.Info<Record<string, never>>("Watching for changes (Ctrl-C to stop)");
const DIAG_UNHANDLED = Diagnostic.Warn<{ message: string }>("Unhandled error: {message}");
const DIAG_COPIED = Diagnostic.Info<{ count: number; dest: string }>("Copied {count} file(s) to {dest}");
const DIAG_EXPECTATION_UPDATED = Diagnostic.Info<{ file: string }>("Updated {file}");
/* A refreshed record whose test has no place in the source tree, which is
 * not written. */
const DIAG_EXPECTATION_UNPLACEABLE = Diagnostic.Warn<{ test: string }>(
  "Refreshed the recorded expectation for {test}, but it is not a source-tree file — there is nowhere to write it back to"
);
/* Two test runs offered different refreshed content for one destination
 * (environment-dependent output, say); the first offer is written. */
const DIAG_EXPECTATION_CONFLICT = Diagnostic.Warn<{ file: string }>(
  "Conflicting updates for {file} from different test runs; keeping the first"
);

/** How long a signalled watch process's teardown may take before the process
 * is made to exit (status 1). */
const SHUTDOWN_GRACE_MS = 5000;

/**
 * Ignore EPIPE errors on fabr's own stdout and stderr, which a consumer closing
 * the pipe early causes (`fabr cat … | head`); rethrow any other stream error.
 * Do not exit here: the command still runs to its own {@link flushAndExit}, so
 * the exit status is its outcome (a failing build whose stderr pipe broke still
 * exits 1). Later writes to the closed stream fail the same way, and their
 * callbacks still fire.
 */
function ignorePipeErrors(): void {
  const onError = (err: NodeJS.ErrnoException): void => {
    if (err.code !== "EPIPE") {
      throw err;
    }
  };
  process.stdout.on("error", onError);
  process.stderr.on("error", onError);
}

/**
 * Exit with `code` once stdout and stderr have drained: `process.exit()` alone
 * discards what is still buffered for a pipe (truncating a piped `fabr cat`).
 * Exits from the callback of a zero-length write to each stream, which fires
 * once everything queued ahead of it has flushed.
 */
function flushAndExit(code: number): void {
  let pending = 2;
  const done = (): void => {
    if (--pending === 0) {
      process.exit(code);
    }
  };
  process.stdout.write("", done);
  process.stderr.write("", done);
}

/**
 * @return the slots this run shares with others: those of the fabr whose build
 *   step started this one (`FABR_SOCKET`), else, unless `-J` or
 *   `FABR_SLOT_SERVER=off` says not to, those of the slot server at the socket
 *   `FABR_SLOT_SERVER` names, or this user's, started where none runs; none
 *   where the server's directory is not one only this user can open.
 */
function sharedSlots(log: Log, options: Options): SlotSource | undefined {
  const warn = (message: string): void => log.log(DIAG_SLOTS_UNSHARED, { message });
  const parent = process.env[FABR_SOCKET_VARIABLE] ?? "";
  const hash = parent.lastIndexOf("#");
  if (hash > 0) {
    return new SlotServerClient({ path: parent.slice(0, hash), token: parent.slice(hash + 1), warn });
  }
  const server = process.env.FABR_SLOT_SERVER ?? "";
  if (server === "off" || options.slotServer === false) {
    return undefined;
  }
  try {
    const socket = server === "" ? slotServerPath() : path.resolve(server);
    return new SlotServerClient({ path: socket, start: () => spawnSlotServer(socket), warn });
  } catch (err) {
    warn(`${toError(err).message}: process slots are not shared with other runs of fabr`);
    return undefined;
  }
}

/**
 * Run `fabr cache purge`: remove the build cache ({@link purgeCache}), or,
 * where another fabr process is using it, remove nothing and fail naming them,
 * unless `force` (`-f`), which removes it anyway and warns naming them.
 */
function purgeBuildCache(force: boolean): Promise<void> {
  const log = new LogFormatter(
    LogLevel.Info,
    line => process.stderr.write(line.endsWith("\n") ? line : line + "\n"),
    process.stderr.isTTY === true && !process.env.NO_COLOR
  );
  const root = getBuildCacheRoot();
  const live = purgeCache(root, force);
  const processes = live.join(", ");
  if (live.length > 0 && force) {
    log.log(DIAG_CACHE_PURGED_IN_USE, { root, processes });
  } else if (live.length > 0) {
    log.log(DIAG_CACHE_IN_USE, {
      root,
      processes,
      help: ["stop them and try again, or remove it anyway with `fabr cache purge -f` (they may then fail)"],
    });
    return new Promise(() => flushAndExit(1));
  }
  process.stderr.write(`Removed fabr's cache at ${root}\n`);
  return new Promise(() => flushAndExit(0));
}

/** A command's work on the loaded model, run by {@link runWith}. `execution`
 * holds the run's log, cache and progress; `site` is where the invocation was
 * run, which a name given on the command line is written in. Resolves a
 * {@link Takeover} where the command takes over the process afterwards. */
export type Operation = (model: BuildModel, execution: ExecutionContext, site: IInvocationSite) => Computable<void | Takeover>;

/** What a command does once its evaluation has settled and its cycle closed:
 *  launch `fabr run`'s program, query `fabr audit`'s advisory database.
 *  Resolves the run's exit status, which {@link runWith} exits with after the
 *  cache trim. */
export type Takeover = () => Computable<number>;

/**
 * Run the CLI: run `options.command`, as an {@link Operation} over the loaded
 * model, through {@link runWith}. `build`, `test` and `run` take target names,
 * built under `BUILD_OPERATION` set to the command (a `-DBUILD_OPERATION` takes
 * precedence); `ls`, `cat` and `cp` materialize each whole name (a target and
 * its projection, `pkg:build/*.js`) under the `files` operation
 * ({@link resolveNames}). A line with no command is finished once the model is
 * loaded ({@link runInferred}).
 */
export function runFabr(options: Options): Promise<void> {
  ignorePipeErrors();
  /* `-w` applies to build, test and run (relaunching the program on change);
   * every other command runs once. */
  const watch =
    options.mode === Mode.Watch && (options.command === "build" || options.command === "test" || options.command === "run");
  switch (options.command) {
    case "ls":
      return runWith(options, (model, execution, site) =>
        Computable.forAll(elementsOf(model, options, execution, site), (...results) => listTargets(options, results))
      );
    case "cat":
      return runWith(options, (model, execution, site) =>
        Computable.forAll(elementsOf(model, options, execution, site), (...results) => catTarget(options, results))
      );
    case "cp":
      return runWith(options, (model, execution, site) =>
        Computable.forAll(elementsOf(model, options, execution, site), (...results) =>
          laidOutElements(configFor(model, options, execution, FILES_OPERATION), results).then(laidOut =>
            copyTarget(options, execution, laidOut)
          )
        )
      );
    case "deps":
      return runWith(options, (model, execution, site) => printDependencies(model, options, execution, site));
    case "audit":
      return runWith(options, (model, execution, site) => auditDependencies(model, options, execution, site));
    case "sbom":
      return runWith(options, (model, execution, site) => writeSbom(model, options, execution, site));
    case "test":
      return runWith(options, (model, execution, site) => runTest(model, options, execution, site, options.targets), watch);
    case "run": {
      const supervisors = new Supervisors();
      return runWith(options, (model, execution, site) => runProgram(model, options, execution, site, watch, supervisors), watch);
    }
    case "shell":
      return runWith(options, (model, execution, site) => shellTarget(model, options, execution, site));
    case "sync":
      return runWith(options, (model, execution, site) => syncTargets(model, options, execution, site));
    case "cache":
      return purgeBuildCache(options.force);
    case "build-server": {
      /* One server for the run, across every model a reload makes. */
      return getSourceRoot().then(root => {
        /* End the run as a signal does, so the watchers shut down first. */
        const end = (): void => void process.kill(process.pid, "SIGTERM");
        const connection = new JsonRpcConnection(process.stdout);
        const server = new BspServer(root, connection, end);
        const language = new LanguageServer(root, connection, uri => server.isServed(uri));
        connection.listen(process.stdin, end);
        /* The driver's own log, which a describe failure is reported to, set
         * by the run's setup before the operation runs. The run's log, made
         * from it, also collects the diagnostics of loading the build files. */
        let reporting: Log | undefined;
        return runWith(
          options,
          (model, execution, site) => {
            language.useModel(model);
            const describing = describeOperation(
              model,
              operation => configFor(model, options, execution, operation),
              name => options.commandLine.refFor(name, site),
              execution
            );
            server.serve(describing, reporting!, {
              build: name => buildOperation(configFor(model, options, execution, "build"), [options.commandLine.refFor(name, site)]),
              test: name => testOperation(configFor(model, options, execution, "test"), [options.commandLine.refFor(name, site)]),
            });
            return describing.settled;
          },
          true,
          {
            log: log => {
              reporting = log;
              return language.observe(log);
            },
            execution: execution => {
              server.attach(execution);
              language.attach(execution);
            },
          }
        );
      });
    }
    case "list-targets":
      return runWith(options, (model, execution) => listDeclaredTargets(model, options, execution));
    case "list-targetdefs":
      return runWith(options, model => listTargetDefs(model, options));
    case "list-operations":
      return runWith(options, model => listOperations(model, options));
    case "list-properties":
      return runWith(options, model => listProperties(model, options));
    case "list-all":
      return runWith(options, model => listAll(model));
    default:
      /* build, or no command at all */
      if (options.deferred) {
        const supervisors = new Supervisors();
        return runWith(
          options,
          (model, execution, site) => runInferred(model, options, execution, site, options.mode === Mode.Watch, supervisors),
          watch
        );
      }
      return runWith(options, (model, execution, site) => runBuild(model, options, execution, site, options.targets), watch);
  }
}

/**
 * A watched run's supervisors, by target, kept for the whole run. Keep them
 * outside the operation: it is evaluated again on each model load (a build file
 * edited under watch), and must reach the supervisor of the program already
 * running, or a second copy would start beside it.
 */
class Supervisors {
  private readonly byTarget = new Map<string, RunSupervisor>();

  /** Get the supervisor of `target`, made on first ask. */
  public of(execution: ExecutionContext, key: string, target: string, args: string[]): RunSupervisor {
    let supervisor = this.byTarget.get(target);
    if (supervisor === undefined) {
      supervisor = new RunSupervisor(execution.buildCache, key, target, args, execution.log);
      this.byTarget.set(target, supervisor);
    }
    return supervisor;
  }
}

/** Build `names` under `operation` (`fabr build`, or an operation a rule
 *  declares: `fabr lint app`) through core's {@link buildOperation}. */
function runBuild(
  model: BuildModel,
  options: Options,
  execution: ExecutionContext,
  site: IInvocationSite,
  names: string[],
  operation = "build"
): Computable<void> {
  markForced(model, options, execution, names);
  /* `build` of a target whose type only runs builds its program, not starting
   * it, and of one whose type only tests builds what its test run needs, not
   * running it. */
  const operationFor = (name: string): string => (operation === "build" ? buildingOperation(model, name) : operation);
  const operations = [...new Set(names.map(operationFor))];
  return Computable.forAll(
    operations.map(each => {
      const config = configFor(model, options, execution, each);
      const refs = names.filter(name => operationFor(name) === each).map(name => options.commandLine.refFor(name, site));
      return each === "test" ? prepareOperation(config, refs) : buildOperation(config, refs);
    }),
    () => undefined
  );
}

/**
 * @return the operation `fabr build` and `fabr shell` build `name` under:
 * `build` where the type of the target it names has a rule for `build`, else
 * `run` where it has one for `run`, else `test` where it has one for `test`,
 * else `build`.
 */
function buildingOperation(model: BuildModel, name: string): string {
  const target = model.getReferencedTarget(name);
  const operations = target === undefined ? [] : model.getOperations(target.type);
  if (operations.some(operation => operation === "build" || operation === "*")) {
    return "build";
  }
  return operations.includes("run") ? "run" : operations.includes("test") ? "test" : "build";
}

/** Run `fabr test <targets>` through core's {@link testOperation}, then, each
 * time a watch cycle changes the results: log the summary of each target whose
 * tests ran, write `--report`'s file from those, write refreshed expectations
 * back where no test failed and every target was built, report coverage, and
 * copy `--artifacts`' files. Fails where any test failed or any target failed
 * to build, after the reports are written, or where `-t` or `-T` matched no
 * test. */
function runTest(
  model: BuildModel,
  options: Options,
  execution: ExecutionContext,
  site: IInvocationSite,
  names: string[]
): Computable<void> {
  markForced(model, options, execution, names);
  execution.retryFailed = options.retryFailed;
  const refs = names.map(name => options.commandLine.refFor(name, site));
  return testOperation(configFor(model, options, execution, "test"), refs).then(tested => {
    const results = tested.map(({ sources }) => sources);
    const unbuilt = tested.flatMap(({ failures }) => failures);
    return Computable.forAll(
      results.map(sources => getTestReport(sources)),
      (...reports: (ITestReport | undefined)[]) => reports
    ).then(reports => {
      const failure = reportTestResults(
        execution.log,
        names,
        reports,
        tested.map(({ failures }) => failures.length > 0),
        options.testNamePatterns.length > 0 ? options.testNamePatterns : nonEmpty([options.properties.get(TEST_NAME_PATTERN) ?? ""]),
        testFilePatternsOf(options.properties.get(TEST_FILE_PATTERN) ?? "")
      );
      const failures = [...unbuilt, ...(failure === undefined ? [] : [failure])];
      return (
        options.reportFile === undefined
          ? Computable.resolve(undefined)
          : writeTestReport(execution, site, options.reportFile, options.format, reports)
      )
        .then(() => (failures.length === 0 ? applyExpectationUpdates(execution, site, results) : undefined))
        .then(() =>
          options.coverageDir === undefined ? undefined : reportCoverage(model, execution, site, options.coverageDir, results)
        )
        .then(() =>
          options.artifactsDir === undefined ? undefined : writeTestArtifacts(model, execution, options.artifactsDir, names, results)
        )
        .then(() => {
          if (failures.length > 0) {
            throw MultiError.of(failures);
          }
        });
    });
  });
}

/**
 * Copy the files each tested name's runs kept of its tests into `dir`, under
 * `<target>/`, the name of the target it names as declared (the name as written
 * where it names none), each named as it is within the runs' artifacts
 * directory ({@link getTestArtifacts}). Each name's directory is emptied
 * first, so it holds this run's files alone. Call it whether or not tests
 * failed.
 */
function writeTestArtifacts(
  model: BuildModel,
  execution: ExecutionContext,
  dir: string,
  names: string[],
  results: SourceRef[][]
): Computable<void> {
  const declared = (name: string): string => {
    const target = model.getReferencedTarget(name);
    return target === undefined ? name : declName(target);
  };
  const all = results.map((sources, i): [string, FileSet] => [declared(names[i]), getTestArtifacts(sources)]);
  for (const [name] of all) {
    fs.rmSync(path.resolve(dir, name), { recursive: true, force: true });
  }
  const kept = all.filter(([, files]) => !files.isEmpty());
  if (kept.length === 0) {
    execution.log.log(DIAG_ARTIFACTS_NONE, {});
    return Computable.resolve(undefined);
  }
  const laidOut = FileSet.unionAll(...kept.map(([name, files]) => files.mountedAt(name)));
  return writeFileSet(path.resolve(dir), laidOut, { copy: true }).then(() =>
    execution.log.log(DIAG_ARTIFACTS_WRITTEN, { count: laidOut.size, dir })
  );
}

/** Write the run's test results, every name's merged into one report, to `file`, as CTRF or (`junit`) JUnit XML. */
function writeTestReport(
  execution: ExecutionContext,
  site: IInvocationSite,
  file: string,
  format: Options["format"],
  reports: (ITestReport | undefined)[]
): Computable<void> {
  const present = reports.filter((report): report is ITestReport => report !== undefined);
  const report = present.length === 0 ? emptyTestReport() : present.length === 1 ? present[0] : mergeTestReports(present);
  const text = format === "junit" ? toJUnitXml(report) : `${JSON.stringify(report, null, 2)}\n`;
  return site.sourceFileSource
    .writeFile(path.resolve(file), MemoryFile.from(text))
    .then(() => execution.log.log(DIAG_TEST_REPORT_WRITTEN, { file }));
}

/** @return a report of a run that ran no tests. */
function emptyTestReport(): ITestReport {
  const now = Date.now();
  return {
    results: {
      tool: { name: "fabr" },
      summary: { tests: 0, passed: 0, failed: 0, pending: 0, skipped: 0, other: 0, start: now, stop: now },
      tests: [],
    },
  };
}

/** Format a coverage total as the summary shows it: the percentage, then the counts. */
function coverageText({ covered, total }: ICoverageTotal): string {
  return total === 0 ? "n/a" : `${((covered / total) * 100).toFixed(2)}% (${covered}/${total})`;
}

/**
 * Merge the coverage every test result carries, log its totals, and write it as
 * `<dir>/lcov.info`, naming each source by its source path: a file of the
 * project's tree by its path in the project, a file a target generated as
 * written (`schema_validation:index.ts`). A source that is a file of a
 * repository's package (`@npm:geoip-lite:2.0.2:lib/geoip.js`, which a target
 * rebuilt or patched) is not the project's code and is left out, and so, with
 * a warning, is a file whose source map names no source. Where no result
 * carries coverage, a warning is logged and nothing written.
 *
 * Written through the source tree, as an expectation update is, so a watching
 * run recognises a write inside the tree as its own.
 */
function reportCoverage(
  model: BuildModel,
  execution: ExecutionContext,
  site: IInvocationSite,
  dir: string,
  results: SourceRef[][]
): Computable<void> {
  return Computable.forAll(
    results.map(sources => getCoverageReports(sources)),
    (...documents: string[][]): Computable<void> | void => {
      const measured = documents.flat();
      if (measured.length === 0) {
        execution.log.log(DIAG_COVERAGE_NONE, {});
        return;
      }
      const sources = site.sourceFileSource;
      const placed = [];
      const unplaced = [];
      for (const record of mergeCoverage(measured.map(parseLcov)).values()) {
        const located = sources.locate(record.source);
        if (located !== undefined) {
          placed.push({ ...record, source: toPosix(path.relative(sources.root, located)) });
        } else if (path.isAbsolute(record.source)) {
          /* The driver names a file whose map names no source by its own path. */
          unplaced.push(record.source);
        } else if (!isRepositorySource(model, record.source)) {
          placed.push(record);
        }
      }
      if (unplaced.length > 0) {
        execution.log.log(DIAG_COVERAGE_UNPLACEABLE, { count: unplaced.length, examples: unplaced.slice(0, 3).join(", ") });
      }
      const destination = path.resolve(dir, COVERAGE_REPORT_FILENAME);
      const totals = coverageTotals(placed);
      execution.log.log(DIAG_COVERAGE, {
        lines: coverageText(totals.lines),
        functions: coverageText(totals.functions),
        branches: coverageText(totals.branches),
      });
      return site.sourceFileSource
        .writeFile(destination, MemoryFile.from(lcovOf(placed)))
        .then(() => execution.log.log(DIAG_COVERAGE_WRITTEN, { file: path.join(dir, COVERAGE_REPORT_FILENAME) }));
    }
  );
}

/** @return true if the source path `source` names a file of a repository's
 *  package (its leading name is a repository's), otherwise false. */
function isRepositorySource(model: BuildModel, source: string): boolean {
  try {
    const decl = model.getReferencedTarget(source);
    return decl !== undefined && model.hasRepositoryType(decl.type);
  } catch {
    /* A source path that does not parse as a reference names no repository. */
    return false;
  }
}

/**
 * Write the refreshed test expectations (snapshots) the results offer back into
 * the source tree; call it only after a green run. Each offered file lands
 * beside the source of the input it belongs to, at its path relative to that
 * input. An offer whose input has no place in the source tree is skipped, with
 * a warning. Identical offers for one destination are written once; where two
 * differ, the first is written and the conflict warned about. Each file
 * written is logged.
 *
 * Only a run under `TEST_EXPECTATIONS=update`, however it was set, offers
 * anything, so no flag is checked here.
 */
function applyExpectationUpdates(execution: ExecutionContext, site: IInvocationSite, results: SourceRef[][]): Computable<void> {
  /* The writes, by destination. */
  const writes = new Map<string, IResolvedWriteBack>();
  for (const { files, belongsTo, origin } of results.flatMap(sources => writeBackCandidates(sources))) {
    /* `files` are named as the inputs are; `belongsTo` maps each name to the
     * input it belongs to. */
    const belongs = belongsTo.makeProjector();
    for (const [name, file] of files) {
      const input = belongs(name);
      if (input === undefined) {
        /* `belongsTo` names no input for this file: warn, naming the file. */
        execution.log.log(DIAG_EXPECTATION_UNPLACEABLE, { test: name });
        continue;
      }
      const sourcePath = sourcePathOf(origin, input);
      const source = sourcePath === undefined ? undefined : site.sourceFileSource.locate(sourcePath);
      if (source === undefined) {
        execution.log.log(DIAG_EXPECTATION_UNPLACEABLE, { test: input });
        continue;
      }
      /* The file goes at its path relative to the input's directory, beside the
       * input's source. Deduplicate by destination: two targets covering one
       * tree (a js_test beside a js_package) offer the same record, and two
       * writes to one path would collide on the temp sibling. */
      const destination = path.join(path.dirname(source), path.relative(path.dirname(input), name));
      const existing = writes.get(destination);
      if (existing === undefined) {
        writes.set(destination, { file, destination });
      } else if (existing.file.hash !== file.hash) {
        execution.log.log(DIAG_EXPECTATION_CONFLICT, { file: toPosix(path.relative(site.sourceFileSource.root, destination)) });
      }
    }
  }
  if (writes.size === 0) {
    return Computable.resolve(undefined);
  }
  /* Write through the source tree, not straight to the filesystem, so a
   * watching run recognises the resulting events as its own and does not
   * rebuild the target that produced them. */
  return site.sourceFileSource.applyWriteBack([...writes.values()]).then((written: string[]) => {
    for (const destination of written) {
      execution.log.log(DIAG_EXPECTATION_UPDATED, { file: toPosix(path.relative(site.sourceFileSource.root, destination)) });
    }
  });
}

/**
 * Run a command-less invocation (`fabr docs_serve`): finish the command line
 * now that the model is loaded ({@link completeCommandLine}), then build, test
 * and run each group of targets as the explicit command would. Under watch the
 * groups run side by side, each re-settling on its own; keep them so, not
 * chained one after another. A one-shot run's program comes after the rest, as
 * the run's {@link Takeover}.
 */
function runInferred(
  model: BuildModel,
  options: Options,
  execution: ExecutionContext,
  site: IInvocationSite,
  watch: boolean,
  supervisors: Supervisors
): Computable<void | Takeover> {
  const plan = completeCommandLine(options, name => operationsOf(model, name), declaredOperations(model));
  const groups: Computable<void>[] = [];
  if (plan.operation !== undefined) {
    groups.push(runBuild(model, options, execution, site, plan.operation.targets, plan.operation.name));
  }
  if (plan.build.length > 0) {
    groups.push(runBuild(model, options, execution, site, plan.build));
  }
  if (plan.test.length > 0) {
    groups.push(runTest(model, options, execution, site, plan.test));
  }
  const run = plan.run;
  if (!run) {
    return Computable.forAll(groups, () => undefined);
  }
  const program = (): Computable<void | Takeover> =>
    runProgram(model, options, execution, site, watch, supervisors, run.target, run.args);
  if (watch) {
    return Computable.forAll([...groups, program()], () => undefined);
  }
  /* One-shot: build the groups, then the run target, in one evaluation; the
   * program's launch is its takeover, after the status marker. */
  return Computable.forAll(groups, () => undefined).then(program);
}

/**
 * @return the operations a rule declares that a command can name: each a rule's
 * guard names literally, other than those the commands already are (`build`,
 * `test`, `run`) and `files`, which `ls`, `cat` and `cp` read under.
 */
function declaredOperations(model: BuildModel): Set<string> {
  const builtIn = new Set(["build", "test", "run", FILES_OPERATION]);
  const declared = model.getTargetDefs().flatMap(def => model.getOperations(def.name));
  return new Set(declared.filter(operation => !builtIn.has(operation) && !/[*?[\]{}!]/.test(operation)));
}

/** @return the operations the named target's type supports, or none at all if
 * the name doesn't name a declared target (an unknown name, or a property):
 * the caller then asks for a build and gets the ordinary resolution failure. */
function operationsOf(model: BuildModel, name: string): string[] {
  const decl = model.getTargetDecl(name);
  return decl ? model.getOperations(decl.type) : [];
}

/**
 * Run `fabr run <target> [args…]`: build the target under `run`, for the host,
 * and launch the program. One-shot, resolve a {@link Takeover} that stages the
 * program and runs it interactively, its exit status the run's. Under watch,
 * hand each runnable the evaluation settles to to the target's
 * {@link RunSupervisor}, which relaunches the program, or updates the content
 * it serves, as the build changes. Rejects where the name matches no files or
 * is not runnable.
 */
function runProgram(
  model: BuildModel,
  options: Options,
  execution: ExecutionContext,
  site: IInvocationSite,
  watch: boolean,
  supervisors: Supervisors,
  target: string = options.targets[0],
  args: string[] = options.runArgs ?? []
): Computable<void | Takeover> {
  /* The program runs on this machine, so it is resolved as a rule's tool is:
   * for HOST, whatever TARGET was given. */
  const config = configFor(model, options, execution, "run").getRunContext();
  markForced(model, options, execution, [target]);
  const key = programKey(site, options, target);
  const supervisor = watch ? supervisors.of(execution, key, target, args) : undefined;
  /* The name is the program (`fabr run @npm:http-server:14.1.1`): under `run` a
   * version is a target, whose `run` rule collects its closure permissively. */
  return config.materialize(options.commandLine.refFor(target, site)).then<void | Takeover>(materialized => {
    const sources = refuseNamespacesHere(materialized);
    /* A projected runnable (`fabr run pkg:tsc`) arrives with its projection
     * pending: collapse it to its launcher. */
    const runnable = sources.map(toRunnable).find(Boolean);
    if (!runnable) {
      /* A projection that matched nothing is the "matched no files" error, as
       * for cat and ls; content that is not runnable is another. */
      const files = FileSet.unionAll(...sources.filter((s): s is FileSet => s instanceof FileSet));
      throw files.isEmpty()
        ? matchedNoFiles(target)
        : new FabrError(`'${target}' is not runnable (it has no BUILD_OPERATION=run result)`);
    }
    if (supervisor) {
      /* Return the supervisor's update within the evaluation, so the cycle's
       * end, and its marker, come after it. */
      return supervisor.update(runnable);
    }
    /* One-shot: launch once the evaluation has settled and its cycle closed,
     * as the run's takeover. */
    const takeover: Takeover = () => runInteractive(execution.buildCache, key, runnable, args);
    return takeover;
  });
}

/** Make the key the cache keeps the installs of a program `fabr run` launches
 * under: a hash of the project root, the name run and the properties set on the
 * command line. */
function programKey(site: IInvocationSite, options: Options, target: string): string {
  const properties = [...options.properties].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return hashString(JSON.stringify([fs.realpathSync(site.sourceFileSource.root), target, properties]));
}

/**
 * Run `fabr shell <target>`: get the target's build action, without running
 * it, under the operation `fabr build` builds it under
 * ({@link buildingOperation}), and resolve a {@link Takeover} that stages its
 * sandbox and opens a shell in it ({@link shellInto}), the shell's exit status
 * the run's.
 */
function shellTarget(
  model: BuildModel,
  options: Options,
  execution: ExecutionContext,
  site: IInvocationSite
): Computable<void | Takeover> {
  const config = configFor(model, options, execution, buildingOperation(model, options.targets[0]));
  return config.getAction(options.commandLine.refFor(options.targets[0], site)).then<void | Takeover>(action => {
    /* A takeover, like run's program: the shell starts once the evaluation
     * has settled. */
    const takeover: Takeover = () => shellInto(execution.buildCache, options.targets[0], action, execution.log);
    return takeover;
  });
}

/**
 * Run `fabr sync <name>…`: build each name under `build`, as `fabr build`
 * does ({@link buildOperation}), and publish what it built, each member
 * through its destination's own publish ({@link publishSync}). A name may be
 * a release, all of whose members are published in publish order, or a
 * member within one (`release:@npm:x:1.0.0`), published alone; a name that
 * builds anything else is an error.
 */
function syncTargets(model: BuildModel, options: Options, execution: ExecutionContext, site: IInvocationSite): Computable<void> {
  const config = configFor(model, options, execution, "build");
  const refs = options.targets.map(name => options.commandLine.refFor(name, site));
  return buildOperation(config, refs).then(built =>
    publishSync(
      execution,
      built.flatMap((sources, i) => getPublishedMembers(sources, options.targets[i]))
    )
  );
}

/** @return the members to publish among `sources`, what `name` built. Throws where any of them is no member. */
function getPublishedMembers(sources: ReadonlyArray<SourceRef>, name: string): PublishableFileSet[] {
  if (!sources.every(source => source instanceof PublishableFileSet)) {
    throw new FabrError(`'${name}' is not a sync target`);
  }
  return sources as PublishableFileSet[];
}

/** What a verb adds around its run: what it observes of the run's log, and of its execution once made. */
interface IRunSetup {
  /** The log the run reports to, made from the driver's own. */
  log?: (log: Log) => Log;
  /** Called with the run's execution, before anything is loaded. */
  execution?: (execution: ExecutionContext) => void;
}

/**
 * Run one command: set up the run (the stderr log and progress display, the
 * {@link Fabr} facade with its cache and source tree, the trace, the terminal
 * interaction and the CI identity), load the project and evaluate `operation`
 * on it. `setup` adds what the command observes of the run's log and
 * execution.
 *
 * One-shot, it exits 0 on success, or with the status of the operation's
 * {@link Takeover} once that has run, the cache trim done first. A failure,
 * including one setting up the run (no project found), renders the failure
 * tree and exits 1. A drained event loop with no exit is reported as an
 * internal error (exit 2). With `watch`, {@link runWatched} takes over and
 * never exits on its own.
 */
async function runWith(options: Options, operation: Operation, watch = false, setup: IRunSetup = {}): Promise<void> {
  /* Diagnostics and progress go to stderr, a command's data (ls listings, cat
   * contents) to stdout. Colour stderr on a tty unless NO_COLOR is set to
   * anything non-empty; when off, colour in captured tool output is stripped. */
  const color = process.stderr.isTTY === true && !process.env.NO_COLOR;
  /* Write everything fabr renders to stderr (diagnostics, and the build steps'
   * forwarded output) through one TerminalStream, so its live pane can erase
   * and repaint around each block. The pane shows on a tty, unless `-q` (which
   * also drops the streamed step output) or `--no-progress`. */
  const terminal = new TerminalStream(process.stderr, process.stderr.isTTY === true && !options.quiet && options.progress);
  const log = new LogFormatter(LogLevel.Info, line => terminal.write(line), color);
  /* For the code that hands the terminal over rather than writes to it (a
   * prompt, an interactive child): see withTerminalSuspended. */
  setActiveTerminal(terminal);

  Computable.onUnhandledError = err => log.log(DIAG_UNHANDLED, { message: err.message });

  /* Guard against a stall one-shot only: under watch a drained event loop is
   * the normal idle state. */
  if (!watch) {
    process.on("beforeExit", () => {
      log.log(DIAG_ERROR, { message: "Internal error: the build stalled without completing" });
      process.exit(2);
    });
  }

  try {
    const sourceRoot = await getSourceRoot();
    const fabr = new Fabr({
      sourceRoot,
      cacheRoot: getBuildCacheRoot(),
      log: setup.log?.(log) ?? log,
      watch,
      environment: new Map(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
      includeOptionalLibs: options.includeOptional,
      refresh: options.refresh,
      processSlots: options.jobs,
      sharedSlots: sharedSlots(log, options),
    });
    const execution = fabr.execution;
    setup.execution?.(execution);
    /* Where the user typed the command, in the source tree's own namespace: a
     * name given on the command line resolves its bare paths from here, as a
     * name written in a build file resolves them from that file's directory. */
    const site: IInvocationSite = {
      sourceFileSource: fabr.sourceFileSource,
      invocationDir: toPosix(path.relative(sourceRoot, process.cwd())),
    };
    /* Build events become the log's start/completion lines, the pane, and the
     * prefixed step-output lines. Under -q the subscription asks for no output
     * events, so steps show output only inside a failure. */
    const progress = new ProgressReporter(log, {
      terminal,
      color,
      quiet: options.quiet,
      markers: showsMarkers(options.command, watch),
    });
    execution.onBuildEvent(progress.buildListener, { output: !options.quiet });
    if (options.traceFile !== undefined) {
      /* Each cycle's events are added at its end; the trace is finished from
       * an exit hook, since process.exit runs no continuation. */
      const traceFile = path.resolve(process.cwd(), options.traceFile);
      const trace = new TraceWriter(traceFile, {
        onError: err => log.log(DIAG_TRACE_UNWRITTEN, { file: traceFile, message: err.message }),
      });
      execution.onBuildEvent(trace.buildListener);
      process.on("exit", () => trace.write());
    }
    /* A terminal to ask on (an npm publish's second factor), only where stdin
     * and stderr are both ttys. Without one, a caller that must ask fails with
     * an error. */
    if (process.stdin.isTTY === true && process.stderr.isTTY === true) {
      execution.interaction = new TerminalInteraction(log);
    }
    execution.identityProvider = identityProviderOf(process.env);

    if (fabr.controller) {
      return runWatched(operation, fabr, site, log);
    }

    /* One-shot, route termination signals through process.exit, with status
     * 128+signal: build steps run in their own process groups (Execute.ts) and
     * do not see the terminal's Ctrl-C, so the exit hooks (Execute's group
     * sweep, the run supervisor's cleanup) are what stop them, and a process
     * killed by a signal's default action runs none. (runWatched routes its
     * own.)
     *
     * While an interactive program (`fabr run`, `fabr shell`) runs, the signal
     * is offered to it first, and fabr waits for it to end the run. A second
     * signal is not offered, and exits. */
    for (const [signal, code] of [
      ["SIGINT", 130],
      ["SIGTERM", 143],
      ["SIGHUP", 129],
    ] as const) {
      process.on(signal, () => {
        if (!signalInteractiveChild(signal)) {
          process.exit(code);
        }
      });
    }
    /* No terminal delivers a disconnect to the program: it is always sent on. */
    onParentDisconnect(() => {
      if (!signalInteractiveChild("SIGTERM", false)) {
        process.exit(143);
      }
    });

    return fabr
      .evaluate(
        model => operation(model, execution, site),
        /* The evaluation has settled and its cycle closed: hand the process to
         * the takeover, if any, for its exit status. */
        takeover => (takeover ? takeover() : Computable.resolve(0))
      )
      .then(code =>
        /* Run the daily cache trim last, after a takeover's program has
         * exited; it skips itself when not due. */
        fabr.maybeCollectGarbage().then(() => flushAndExit(code))
      )
      .catch(err => {
        reportFailure(log, err);
        log.log(DIAG_FAILED, { work: failedWork(options.command) });
        flushAndExit(1);
      });
  } catch (err) {
    /* A failure setting up the run, before the evaluation (no project at or
     * above the cwd, an unusable cache directory): report it like any other. */
    reportFailure(log, toError(err));
    log.log(DIAG_FAILED, { work: failedWork(options.command) });
    flushAndExit(1);
  }
}

/** @return what a run of `command` that failed says failed: `Audit` for an audit, otherwise `Build`. */
function failedWork(command: string): string {
  return command === "audit" ? "Audit" : "Build";
}

/** @return true if runs of `command` render the per-cycle status marker
 * ("Built X" / "Already up to date"), otherwise false: build and test do, and
 * run only under watch. */
function showsMarkers(command: string, watch: boolean): boolean {
  if (command === "run") {
    return watch;
  }
  return command === "build" || command === "test";
}

/**
 * On Windows, call `stop` when the parent that started fabr with an IPC channel
 * closes it, as it would a SIGTERM: the one way to stop fabr cleanly there,
 * where a process can be sent no signal, only terminated outright. The channel
 * does not keep fabr running. Does nothing elsewhere, or where there is no
 * channel.
 */
function onParentDisconnect(stop: () => void): void {
  if (process.platform !== "win32" || process.channel === undefined) {
    return;
  }
  process.channel.unref();
  process.on("disconnect", stop);
}

/**
 * Run `operation` under watch: evaluate it, then report each time the
 * evaluation settles again after a change. A new failure is rendered and the
 * run keeps watching; "Watching for changes" is logged at the start, after each
 * new failure, and on recovering from one. SIGINT, SIGTERM and SIGHUP close the
 * watchers and exit (status 0, or 1 where teardown overruns
 * {@link SHUTDOWN_GRACE_MS}). The returned promise never resolves.
 */
function runWatched(operation: Operation, fabr: Fabr, site: IInvocationSite, log: Log): Promise<void> {
  const controller = fabr.controller!;
  const shutdown = (): void => {
    /* Exit 1 where teardown has not finished in time (a hung native
     * unsubscribe). Unref'd, so the deadline itself never holds the loop. */
    setTimeout(() => process.exit(1), SHUTDOWN_GRACE_MS).unref();
    /* Await teardown before exiting: unsubscribe stops a native watcher
     * thread, and exiting mid-flight crashes the kqueue backend (SIGABRT). The
     * explicit process.exit then runs the 'exit' hooks, a RunSupervisor's child
     * cleanup among them, which a signal's default action would skip. */
    void controller.close().finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("SIGHUP", shutdown);
  onParentDisconnect(shutdown);

  /* Observe the evaluation's settling, not its value: a rebuild that comes to
   * the same value, or the same failure, notifies no `then`, but a handle's
   * onSettled fires once per applied batch. The execution observes it too (the
   * cycle-end and its marker); this handle renders the failure tree and the
   * watching announcements. */
  const outcome = fabr
    .evaluate(model => operation(model, fabr.execution, site))
    .then(
      () => undefined,
      (err: Error) => err
    );
  /* The text of the failure report last printed, or undefined after a success. */
  let lastReport: string | undefined;
  let announced = false;
  const observer = new ComputableHandle<Error | undefined>(source => {
    const result = source.value;
    if (result instanceof Error) {
      /* Print a failure report only where its text differs from the last one:
       * a cycle that re-ran to the same failure prints nothing. */
      const report = recordedReport(result);
      if (report.text !== lastReport) {
        report.replay(log);
        log.log(DIAG_FAILED, { work: "Build" });
        log.log(DIAG_WATCHING, {});
      }
      lastReport = report.text;
    } else {
      if (!announced || lastReport !== undefined) {
        /* Announce once, and again on recovering from a failure. */
        log.log(DIAG_WATCHING, {});
      }
      lastReport = undefined;
    }
    announced = true;
  });
  observer.seat(outcome);
  return new Promise<void>(() => {});
}

/** Report `err`'s failure into a record: its text as plain log lines, and a function logging it to a log. */
function recordedReport(err: Error): { text: string; replay(log: Log): void } {
  const entries: Array<[Diagnostic<Record<string, unknown>>, Record<string, unknown> & IDiagnosticDetail]> = [];
  reportFailure({ log: (diagnostic, params) => void entries.push([diagnostic, params]) }, err);
  const lines: string[] = [];
  const formatter = new LogFormatter(LogLevel.Debug, line => lines.push(line));
  for (const [diagnostic, params] of entries) {
    formatter.log(diagnostic, params);
  }
  return {
    text: lines.join("\n"),
    replay: log => entries.forEach(([diagnostic, params]) => log.log(diagnostic, params)),
  };
}

/** Get the configuration for `operation`: `BUILD_OPERATION`, and the command line's properties, which take precedence. */
function configFor(model: BuildModel, options: Options, execution: ExecutionContext, operation: string): BuildContext {
  return model.getConfig(Constraints.of({ [BUILD_OPERATION]: operation, ...Object.fromEntries(options.properties) }), execution);
}

/** Apply `-f`'s force marks for `names` (see core's {@link forceTargets}). */
function markForced(model: BuildModel, options: Options, execution: ExecutionContext, names: string[]): void {
  if (options.force) {
    forceTargets(model, execution, names);
  }
}

/** One element of a name ({@link BuildContext.materializeElements}) as `ls`, `cat` and `cp` take it: the text it was written as, its files opened out ({@link openedOut}), the namespace it is, where it is one, and the errors of what failed in it. */
interface IElement {
  readonly written: Name;
  readonly files: FileSet[];
  readonly namespace?: IncompleteRef | NamespaceRef;
  readonly failures: Error[];
}

/** Materialize each name given under the `files` operation, an element at a
 * time ({@link BuildContext.materializeElements}): an `@npm:` reference gives
 * the package's own files, without its dependencies, and a declared target is
 * built. Each is read as written on the command line
 * ({@link CommandLineSource}), so a bare path names files as it would in a
 * build file there. */
function elementsOf(
  model: BuildModel,
  options: Options,
  execution: ExecutionContext,
  site: IInvocationSite
): Computable<IElement[]>[] {
  const config = configFor(model, options, execution, FILES_OPERATION);
  return options.targets.map(name =>
    config.materializeElements(options.commandLine.refFor(name, site)).then(elements =>
      Computable.forAll(
        elements.map(({ written, sources, failures }) => {
          const namespace = sources.find((source): source is IncompleteRef | NamespaceRef => source instanceof Reference);
          const content = sources.filter((source): source is FileSource => !(source instanceof Reference));
          return openedAll(content).then((opened): IElement => ({
            written,
            files: opened.filter((source): source is FileSet => source instanceof FileSet),
            namespace,
            failures,
          }));
        }),
        (...each: IElement[]) => each
      )
    )
  );
}

/**
 * Make the error refusing `namespace` where files are wanted, as
 * {@link NamespaceRef.refused} does, its help saying how to name the files at
 * the namespace's path where the working directory holds a directory of its
 * name.
 */
function namespaceRefusal(namespace: IncompleteRef | NamespaceRef): Error {
  const err = namespace.refused();
  return namespace instanceof NamespaceRef && isDirectory(path.resolve(namespace.name)) && err instanceof FabrError
    ? err.withHelp([
        ...helpOf(err),
        `a name declared in the project is read before a path: './${namespace.name}' names the files at that path`,
      ])
    : err;
}

/** Get `sources` as content, throwing {@link namespaceRefusal} for the first namespace among them. */
function refuseNamespacesHere<T>(sources: ReadonlyArray<T | IncompleteRef | NamespaceRef>): T[] {
  const refused = sources.find(
    (source): source is IncompleteRef | NamespaceRef => source instanceof Reference && source.namesNamespace()
  );
  if (refused !== undefined) {
    throw namespaceRefusal(refused);
  }
  return sources as T[];
}

/** @return true if `location` is a directory, otherwise false. */
function isDirectory(location: string): boolean {
  try {
    return fs.statSync(location).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Lay each namespace among `names`' elements out as `cp` copies it: its
 * children ({@link expandNamespaces}) in turn, a whole child's files under the
 * child's name, one directory per level of it ({@link childPath}), with the
 * errors of the children that failed, or of the namespace where it cannot be
 * expanded.
 */
function laidOutElements(config: BuildContext, names: IElement[][]): Computable<IElement[][]> {
  return Computable.forAll(
    names.map(elements =>
      Computable.forAll(
        elements.map((element): Computable<IElement> => {
          const { namespace } = element;
          if (namespace === undefined) {
            return Computable.resolve(element);
          }
          return expandNamespaces(config, [namespace]).then(
            expanded =>
              Computable.forAll(
                expanded.children.flatMap(({ name, whole, sources }) =>
                  sources.map(source =>
                    openedOut(source).then(files => (whole && files instanceof FileSet ? files.mountedAt(childPath(name)) : files))
                  )
                ),
                (...laidOut: SourceRef[]): IElement => ({
                  ...element,
                  files: [...element.files, ...laidOut.filter((source): source is FileSet => source instanceof FileSet)],
                  failures: [...element.failures, ...expanded.failures],
                })
              ),
            (err: unknown): IElement => ({ ...element, failures: [...element.failures, toError(err)] })
          );
        }),
        (...each: IElement[]) => each
      )
    ),
    (...each: IElement[][]) => each
  );
}

/** Open out each of `sources` (see {@link openedOut}). */
function openedAll(sources: SourceRef[]): Computable<SourceRef[]> {
  return Computable.forAll(sources.map(openedOut), (...opened: SourceRef[]) => opened);
}

/** Throw the errors in `failures`, where there are any. */
function refuseAllFailures(failures: Error[]): void {
  if (failures.length > 0) {
    throw MultiError.of(failures);
  }
}

/** @return the files of `elements`, throwing {@link matchedNoFiles} for `name` where they hold none and nothing failed. */
function filesOf(name: string, elements: IElement[]): FileSet[] {
  const files = elements.flatMap(element => element.files);
  if (
    files.every(set => set.isEmpty()) &&
    elements.every(element => element.failures.length === 0 && element.namespace === undefined)
  ) {
    throw matchedNoFiles(name);
  }
  return files;
}

/** The selector `**`, which {@link openedOut} asks a source for. */
const ALL_FILES = parseName("**");

/**
 * Open out one materialized source to its files, for the commands that want
 * files: a FileSet, or anything that is no FileSource, as it is; any other
 * FileSource (a `sync` release namespace, a `fetch` table) asked for all its
 * files, as `<name>/**` would. A FileSet is left as it is because a
 * RunnableFileSet reads a projection as selecting its entry.
 */
function openedOut(source: SourceRef): Computable<SourceRef> {
  if (source instanceof FileSet || !isFileSource(source)) {
    return Computable.resolve(source);
  }
  return source.find(ALL_FILES).then(files => files);
}

/**
 * Write the contents of each materialized name's files to stdout (`fabr cat`):
 * in argument order, then source order within a name, then file name order
 * within a source. A name matching no files is an error, raised before
 * anything is written.
 */
function catTarget(options: Options, results: IElement[][]): Computable<void> {
  /* Collect every name's files first, synchronously, so a name matching
   * nothing fails before anything is written. */
  const files: IFile[] = [];
  results.forEach((elements, i) => {
    for (const set of filesOf(options.targets[i], elements)) {
      for (const [, file] of [...set].sort(([a], [b]) => a.localeCompare(b))) {
        files.push(file);
      }
    }
  });
  /* A namespace is a directory: refused, as a failure of its own, once the files are written. */
  const failures = results.flatMap(elements =>
    elements.flatMap(({ namespace, failures: failed }) => [
      ...failed,
      ...(namespace === undefined ? [] : [namespaceRefusal(namespace)]),
    ])
  );
  /* Write the files one at a time, reading the next only once the last is
   * flushed, so the set is never held in memory at once and a slow consumer
   * applies backpressure. */
  return mapComputable(files, file => file.getBuffer().then(buffer => writeStdout(Uint8Array.from(buffer))), 1).then(() =>
    refuseAllFailures(failures)
  );
}

/** Write `bytes` to stdout, resolving from the write callback so a slow (or
 * closing) consumer applies backpressure — the next read waits for this flush. */
function writeStdout(bytes: Uint8Array): Computable<void> {
  return Computable.from(resolve => {
    process.stdout.write(bytes, () => resolve(undefined));
  });
}

/**
 * Run `fabr cp <source…> <dest>`: copy the files of each source name,
 * materialized as `cat`'s are, into `dest`, a filesystem path resolved against
 * the cwd and created if absent. Each is named by `cp`'s rule for a file or a
 * directory ({@link remapCopyTargetName}): a name of a target, package or
 * directory copies into a subdirectory named after it (`fabr cp @scope/core
 * out` to `out/core/…`), a single file or a glob flat. Files already in `dest`
 * are left alone, and the copies are real copies, not links into the cache. A
 * source matching no files is an error, raised before anything is written.
 */
function copyTarget(options: Options, execution: ExecutionContext, results: IElement[][]): Computable<void> {
  const sets: FileSet[] = results.flatMap((elements, i) => {
    filesOf(options.targets[i], elements);
    /* Each element is named as it was written, as it would be named alone. */
    return elements.flatMap(({ written, files }) => {
      const rename = remapCopyTargetName(written, files);
      return files.map(set => set.rename(rename));
    });
  });
  const merged = FileSet.unionAll(...sets);
  const dest = path.resolve(options.dest!);
  const failures = results.flatMap(elements => elements.flatMap(element => element.failures));
  return writeFileSet(dest, merged, { copy: true }).then(() => {
    if (merged.size > 0 || failures.length === 0) {
      execution.log.log(DIAG_COPIED, { count: merged.size, dest: options.dest! });
    }
    refuseAllFailures(failures);
  });
}

/**
 * Make the naming of one `cp` source's files under the destination, as
 * `cp -R` names what it copies: by the reference as written, never by the
 * package it resolves to (`@npm:esbuild:0.28.1` copies to `0.28.1/`).
 * - A name with a rename (`-> tmpl`) keeps the names the rename gave.
 * - A name ending in a glob (`pkg:build/*.js`) or a `/` copies flat: each file
 *   without the name's literal leading directories ({@link selectorBase}),
 *   keeping what the wildcards matched (`build/**` keeps the structure below
 *   `build/`).
 * - A name whose one file has the name's last component as its basename
 *   (`files:a.txt`) copies to that basename.
 * - Any other name copies under its last component (`cp -r dir out` to
 *   `out/dir/`), read without the `<k=v>` constraints
 *   (`mylib<BUILD_TYPE=release>` copies under `mylib`).
 *
 * Writing a path with `:` or `/` makes no difference to where its files land.
 */
export function remapCopyTargetName(name: Name, sets: FileSet[]): (fileName: string) => string {
  /* Drop the `<k=v>` constraints: only the name is inspected. */
  const parsed = name.withConstraints([]);
  /* A rename gave the files their names: keep them, without stripping the
   * selector's literal prefix. */
  if (parsed.getRenameTo() !== undefined) {
    return fileName => fileName;
  }
  const selector = parsed.toUnmaskedString();
  const leaf = leafOf(selector);
  const fileNames = sets.flatMap(set => [...set].map(([fileName]) => fileName));
  if (parsed.hasGlob() || selector.endsWith("/")) {
    const base = selectorBase(parsed, fileNames);
    return base === "" ? filename => filename : fileName => fileName.slice(base.length);
  }
  const isLoneFile = fileNames.length === 1 && fileNames[0].split("/").pop() === leaf;
  /* A named file lands under its basename, whether the directories it was
   * reached through were written with `:` or `/`. */
  return isLoneFile ? () => leaf : fileName => `${leaf}/${fileName}`;
}

/** @return the last level of `selector`, a name as written: what `cp` copies a whole thing it names under (`tools/a` → `a`, `@npm:esbuild:0.28.1` → `0.28.1`). */
function leafOf(selector: string): string {
  return selector.replace(/\/+$/, "").split(/[/:]/).filter(Boolean).pop() ?? "";
}

/**
 * Get the directory prefix `cp` strips from a flat source's file names: the
 * longest trailing run of segments of the name's literal leading path
 * ({@link Name.getLiteralPathPrefix}, `:` and `/` alike) that every one of
 * `names` starts with, or `""` where there is none. So `pkg:build/*.js` (files
 * named `build/a.js`) and `pkg/build/*.js` (`pkg/build/a.js`) both strip to
 * `a.js`.
 */
function selectorBase(selector: Name, names: string[]): string {
  const dirs = selector.getLiteralPathPrefix().split(/[/:]/).filter(Boolean);
  /* Trailing runs, longest first — a repeated segment (`a/a/**`) must not match short. */
  const candidates = dirs.map((_, from) => `${dirs.slice(from).join("/")}/`);
  return candidates.find(base => names.every(name => name.startsWith(base))) ?? "";
}

/**
 * Make the error for a name whose projection matched no files, which `cat`,
 * `cp` and a `fabr run` whose entry missed all raise.
 */
function matchedNoFiles(name: string): Error {
  return new FabrError(`'${name}' matched no files`);
}

/**
 * Print the `fabr ls` listing to stdout: each name's files sorted by name, each
 * source apart, separated by a blank line, or the children of the namespace it
 * names; each under a `name:` header where more than one name was given.
 */
function listTargets(options: Options, results: IElement[][]): Computable<void> {
  /* Each element's listings (its files', its namespace's names) and the errors of what failed in it. */
  const listed = (element: IElement, several: boolean): Computable<{ listings: string[][]; failures: Error[] }> => {
    const { written, files, namespace, failures } = element;
    const ofFiles = files.map(set => renderListing(set, options.longListing));
    /* A namespace lists its names, under its own where the name named several elements. */
    const leaf = leafOf(written.withConstraints([]).toUnmaskedString());
    const under = several ? `${leaf}/` : "";
    const ofNamespace =
      namespace === undefined
        ? Computable.resolve({ names: [] as string[], failures: [] as Error[] })
        : namespace.list().then(
            names => ({ names: names.map(each => `${under}${each}`), failures: [] as Error[] }),
            (err: unknown) => ({ names: [] as string[], failures: [toError(err)] })
          );
    return Computable.forAll(
      [Computable.forAll(ofFiles, (...each: string[][]) => each), ofNamespace] as const,
      (fileListings, names) => ({
        listings: [...fileListings, names.names].filter(lines => lines.length > 0),
        failures: [...failures, ...names.failures],
      })
    );
  };
  return Computable.forAll(
    results.map(elements =>
      Computable.forAll(
        elements.map(element => listed(element, elements.length > 1)),
        (...each: Array<{ listings: string[][]; failures: Error[] }>) => each
      )
    ),
    (...perName: Array<Array<{ listings: string[][]; failures: Error[] }>>) => {
      perName.forEach((elements, i) => {
        if (perName.length > 1) {
          console.log(`${i > 0 ? "\n" : ""}${options.targets[i]}:`);
        }
        elements
          .flatMap(element => element.listings)
          .flatMap((lines, at) => (at > 0 ? ["", ...lines] : lines))
          .forEach(line => console.log(line));
      });
      refuseAllFailures(perName.flat().flatMap(element => element.failures));
    }
  );
}

/**
 * Print the dependency tree of each name (`fabr deps`) to stdout: what a target
 * or a catalog requires, resolved and not built, or what any other name
 * resolves to. A target is resolved under the operation {@link resolvedNames}
 * chooses, unless the name requires another (`pkg<BUILD_OPERATION=test>`).
 */
function printDependencies(model: BuildModel, options: Options, execution: ExecutionContext, site: IInvocationSite): Computable<void> {
  return resolvedNames(model, options, execution, site)
    .then(names =>
      Computable.forAll(
        names.map(({ title, resolved }) => targetsReadWithin(resolved).then(read => sectionsOf(title, resolved, read))),
        (...blocks: DependencyTree[]) => blocks
      )
    )
    .then(blocks => {
      renderDependencyTrees(blocks, stdoutStyle()).forEach(line => console.log(line));
    });
}

/**
 * Resolve the names on the command line, as `fabr deps` and `fabr audit` read
 * them, each under the operation its name is asked under: a type with no build
 * rule and one operation of its own (a `js_script` runs, a `js_test` tests) is
 * asked under that one, anything else under `build`.
 */
function resolvedNames(
  model: BuildModel,
  options: Options,
  execution: ExecutionContext,
  site: IInvocationSite
): Computable<ResolvedName[]> {
  const operationFor = (name: string): string => {
    const target = model.getReferencedTarget(name);
    const operations = target === undefined ? [] : model.getOperations(target.type);
    return operations.length === 1 && operations[0] !== "*" ? operations[0] : "build";
  };
  return Computable.forAll(
    options.targets.map(name =>
      resolvedName(configFor(model, options, execution, operationFor(name)), options.commandLine.refFor(name, site), name)
    ),
    (...names: ResolvedName[]) => names
  );
}

/** @return the painter for stdout: SGR codes on a terminal, like every other
 * colour decision here (NO_COLOR is any non-empty value), and none otherwise. */
function stdoutStyle(): ((code: string, text: string) => string) | undefined {
  const color = process.stdout.isTTY === true && !process.env.NO_COLOR;
  return color ? (code, text) => `\x1b[${code}m${text}\x1b[0m` : undefined;
}

/**
 * Write the bill of materials of the names (`fabr sbom`) to stdout, as one
 * CycloneDX document (core's {@link sbom}): what `fabr deps` prints, resolved
 * and not built, with each published package's licence and digests from its
 * metadata.
 */
function writeSbom(model: BuildModel, options: Options, execution: ExecutionContext, site: IInvocationSite): Computable<void> {
  return resolvedNames(model, options, execution, site)
    .then(names => sbom(names, { version: getVersionString() }))
    .then(bom => {
      console.log(JSON.stringify(bom, undefined, 2));
    });
}

/** The property naming the OpenVEX documents whose statements suppress advisories in `fabr audit`. */
const ADVISORIES_SUPPRESSION_FILE = "ADVISORIES_SUPPRESSION_FILE";

/**
 * Read the statements of the OpenVEX documents `ADVISORIES_SUPPRESSION_FILE`
 * names, in the order it names them.
 */
function vexStatements(config: BuildContext, options: Options, site: IInvocationSite): Computable<VexStatement[]> {
  return config
    .materialize(options.commandLine.refFor(ADVISORIES_SUPPRESSION_FILE, site))
    .then(sources => openedAll(refuseNamespaces(sources)))
    .then(sources => {
      const files = sources.flatMap(source => (source instanceof FileSet ? [...source] : []));
      return Computable.forAll(
        files.map(([name, file]) => file.getBuffer().then(text => parseJson(text, name, toVexStatements(name)))),
        (...documents: VexStatement[][]) => documents.flat()
      );
    });
}

/**
 * Check the dependencies of each name (`fabr audit`) against the advisory
 * database `ADVISORIES_URL` names (core's {@link audit}): each published package
 * `fabr deps` shows, resolved and not built, at its exact version. Resolves a
 * {@link Takeover}, run once the evaluation has settled, which queries the
 * database, writes the report to stdout (text, or SARIF with `--format
 * sarif`), warns of each declared fix that matches no advisory, and resolves
 * the exit status: 1 where any advisory affects a package, other than one a
 * patched target fixes or a statement of `ADVISORIES_SUPPRESSION_FILE`'s
 * documents suppresses, otherwise 0.
 */
function auditDependencies(
  model: BuildModel,
  options: Options,
  execution: ExecutionContext,
  site: IInvocationSite
): Computable<Takeover> {
  const config = configFor(model, options, execution, "build");
  return Computable.forAll(
    [resolvedNames(model, options, execution, site), config.getProperty("ADVISORIES_URL"), vexStatements(config, options, site)],
    (names: ResolvedName[], advisories: Property, statements: VexStatement[]): Takeover =>
      () =>
        audit(names, osvServer(advisories.toString()), statements).then(report => {
          if (options.format === "sarif") {
            /* Locate a reference only where it was written in the project's
             * own tree, not in a plugin's file or on the command line. */
            const locate = (site: ISourceSpan): ISarifLocation | undefined =>
              site.fs === execution.sourceFileSource ? sarifLocation(site) : undefined;
            console.log(JSON.stringify(auditSarif(report, { version: getVersionString() }, locate), undefined, 2));
          } else {
            renderAudit(report, stdoutStyle()).forEach(line => console.log(line));
          }
          report.unmatched.forEach(({ target, id, pkg }) =>
            pkg === undefined
              ? execution.log.log(DIAG_AUDIT_UNATTACHED_FIX, { target, id })
              : execution.log.log(DIAG_AUDIT_UNMATCHED_FIX, { target, id, pkg: `${pkg.packageName}@${pkg.version}` })
          );
          return affectsAny(report) ? 1 : 0;
        })
  );
}

/**
 * Print the declared targets (`fabr list-targets`) to stdout, by name, across
 * every namespace: each with its type and the operations its type has rules for
 * (so a rule guarded on a target's own properties counts for every target of
 * the type). Building nothing. Repositories are left out, and, without
 * `--all`, so are the targets core's and the plugins' files declare.
 *
 * A name given lists its target whatever `--all` says, and is an error where no
 * target has it (with a hint where it is private to a file); a glob lists the
 * targets it matches under the `--all` rule, and may match none.
 * `--operation` keeps the targets whose type has a rule for one of those
 * operations; `-l` adds where each is declared; `--json` writes `{ targets }`,
 * each with its `operations`, `origin` (`system` or `project`) and `location`.
 */
function listDeclaredTargets(model: BuildModel, options: Options, execution: ExecutionContext): Computable<void> {
  /* A system declaration is one not read from the project's tree: core's or a plugin's file. */
  const isSystem = (decl: ITargetDecl): boolean => decl.source.fs !== execution.sourceFileSource;
  const named = new Set(options.targets.filter(name => !isGlob(name)));
  const patterns = options.targets.filter(isGlob).map(globMatcher);
  const listed = (name: string, decl: ITargetDecl): boolean =>
    named.has(name) || ((options.all || !isSystem(decl)) && (options.targets.length === 0 || patterns.some(matches => matches(name))));
  const wanted = options.operations;
  const targets = model
    .getTargets()
    .filter(({ name, decl }) => listed(name, decl))
    .map(({ name, decl }) => ({ name, decl, operations: model.getOperations(decl.type) }))
    .filter(({ operations }) => !wanted || operations.some(operation => wanted.includes(operation)))
    .sort((a, b) => a.name.localeCompare(b.name));
  const missing = [...named].filter(name => !model.getTargets().some(target => target.name === name));
  if (missing.length > 0) {
    const hints = missing.flatMap(name => {
      const files = model.getPrivateFiles(name);
      return files.length === 0 ? [] : [`'${name}' is private to ${files.join(", ")}`];
    });
    const err = new FabrError(`No such target: ${missing.join(", ")}`);
    throw hints.length === 0 ? err : err.withHelp(hints);
  }
  if (options.json) {
    const json = targets.map(({ name, decl, operations }) => ({
      name,
      type: decl.type,
      operations,
      origin: isSystem(decl) ? "system" : "project",
      location: formatDeclLocation(decl),
    }));
    console.log(JSON.stringify({ targets: json }, undefined, 2));
    return Computable.resolve(undefined);
  }
  const nameWidth = Math.max(0, ...targets.map(target => target.name.length));
  const typeWidth = Math.max(0, ...targets.map(target => target.decl.type.length));
  /* In long mode a source location trails the operations, so pad that column
   * too for the locations to line up; without it the operations end the line. */
  const operationsOf = (operations: string[]): string => (operations.length > 0 ? `[${operations.join(", ")}]` : "");
  const operationsWidth = options.longListing ? Math.max(0, ...targets.map(target => operationsOf(target.operations).length)) : 0;
  for (const { name, decl, operations } of targets) {
    const location = options.longListing ? "  " + formatDeclLocation(decl) : "";
    const line = `${name.padEnd(nameWidth)}  ${decl.type.padEnd(typeWidth)}  ${operationsOf(operations).padEnd(
      operationsWidth
    )}${location}`;
    console.log(line.trimEnd());
  }
  return Computable.resolve(undefined);
}

/** @return a `file:line:column` reference to where a declaration was written. */
function formatDeclLocation(decl: ITargetDecl | ITargetDefDecl | IPropertyDecl): string {
  const span = declPosn(decl);
  const pos = span.reader.resolvePosition(span.offset);
  return pos ? `${span.file}:${pos.line}:${pos.column}` : span.file;
}

/**
 * Print the target types (`fabr list-targetdefs`) to stdout, in declaration
 * order: each with the operations its rules support and its properties (name,
 * type, whether REQUIRED, default). Building nothing. Names given select those
 * types, and one no type has is an error. `-l` adds where each type is
 * declared; `--json` writes the structured form, descriptions included
 * ({@link targetDefJson}).
 */
function listTargetDefs(model: BuildModel, options: Options): Computable<void> {
  const wanted = new Set(options.targets);
  /* Declaration order, as the lib files place them; list-all uses the same. */
  const defs = model.getTargetDefs().filter(def => wanted.size === 0 || wanted.has(def.name));
  /* A name no targetdef has is an error, naming each. */
  const missing = [...wanted].filter(name => !defs.some(def => def.name === name));
  if (missing.length > 0) {
    throw new FabrError(`No such target type: ${missing.join(", ")}`);
  }
  if (options.json) {
    console.log(JSON.stringify({ targetdefs: defs.map(def => targetDefJson(model, def)) }, undefined, 2));
    return Computable.resolve(undefined);
  }
  defs.forEach((def, i) => {
    if (i > 0) {
      console.log("");
    }
    const location = options.longListing ? "  " + formatDeclLocation(def) : "";
    console.log(renderTargetDefHeader(def, model.getOperations(def.name)) + location);
    const props = [...def.properties];
    const width = Math.max(0, ...props.map(([name]) => name.length));
    for (const [name, schema] of props) {
      const type = (schema.required ? "REQUIRED " : "") + propertyTypeName(schema);
      const fallback = schema.default ? ` default ${renderPropertyValue(schema.default)}` : "";
      console.log(`  ${name.padEnd(width)}  ${type}${fallback}`);
    }
  });
  return Computable.resolve(undefined);
}

/**
 * Print each operation a rule names (`fabr list-operations`) to stdout, in name
 * order, with the target types it has rules for. Building nothing. `--json`
 * writes `{ operations: [{ name, types }] }`.
 */
function listOperations(model: BuildModel, options: Options): Computable<void> {
  const types = new Map<string, string[]>();
  for (const def of model.getTargetDefs()) {
    for (const operation of model.getOperations(def.name).filter(operation => operation !== "*")) {
      types.set(operation, [...(types.get(operation) ?? []), def.name]);
    }
  }
  const operations = [...types.keys()].sort().map(name => ({ name, types: types.get(name)! }));
  if (options.json) {
    console.log(JSON.stringify({ operations }, undefined, 2));
    return Computable.resolve(undefined);
  }
  const width = Math.max(0, ...operations.map(({ name }) => name.length));
  for (const { name, types } of operations) {
    console.log(`${name.padEnd(width)}  ${types.join(", ")}`);
  }
  return Computable.resolve(undefined);
}

/**
 * Print the documented global properties (`fabr list-properties`: `BUILD_TYPE`,
 * `JS_TARGET`, …) with their values, then the flags (`ts/no_strict`, …), to
 * stdout. Building nothing. `-l` adds where each is declared; `--json`
 * writes `{ properties, flags }`, each with its location and description.
 */
function listProperties(model: BuildModel, options: Options): Computable<void> {
  const properties = configPropertiesJson(model);
  const flags = flagsJson(model);
  if (options.json) {
    console.log(JSON.stringify({ properties, flags }, undefined, 2));
    return Computable.resolve(undefined);
  }
  const width = Math.max(0, ...properties.map(prop => prop.name.length));
  properties.forEach(prop => {
    const location = options.longListing ? "  " + prop.location : "";
    console.log(`${prop.name.padEnd(width)} = ${prop.value}${location}`);
  });
  if (flags.length > 0) {
    console.log("\nFlags:");
    flags.forEach(flag => console.log(`  ${flag.name}${options.longListing ? "  " + flag.location : ""}`));
  }
  return Computable.resolve(undefined);
}

/**
 * Write the whole vocabulary (`fabr list-all`) to stdout as one JSON document,
 * for tooling such as docs generation: `{ targetdefs, properties, flags,
 * targets }`, the last the documented declared targets
 * ({@link providedTargetsJson}).
 */
function listAll(model: BuildModel): Computable<void> {
  const defs = model.getTargetDefs(); /* declaration order — see listTargetDefs */
  console.log(
    JSON.stringify(
      {
        targetdefs: defs.map(def => targetDefJson(model, def)),
        properties: configPropertiesJson(model),
        flags: flagsJson(model),
        targets: providedTargetsJson(model),
      },
      undefined,
      2
    )
  );
  return Computable.resolve(undefined);
}

/** @return the declared targets carrying a doc comment (a repository such as
 * `@npm`, a driver tool), in declaration order, each with its written
 * properties, location and description. */
function providedTargetsJson(model: BuildModel): Record<string, unknown>[] {
  return model
    .getDeclaredTargets()
    .filter(({ decl }) => decl.docComment !== undefined)
    .map(({ name, decl }) => ({
      name,
      type: decl.type,
      properties: decl.properties.map(item =>
        isPropertyDecl(item)
          ? { name: item.name.toBaseString(), value: renderPropertyValue(item) }
          : { splice: item.ref.toDisplayString() }
      ),
      location: formatDeclLocation(decl),
      ...contributionJson(model, decl),
      description: decl.docComment ?? null,
    }));
}

/** @return the full structured form of a targetdef for `--json` — its
 * operations, source location, description, and per-property schema with
 * descriptions (doc comments; null when a decl carries none). */
function targetDefJson(model: BuildModel, def: ITargetDefDecl): Record<string, unknown> {
  return {
    name: def.name,
    operations: model.getOperations(def.name),
    location: formatDeclLocation(def),
    ...contributionJson(model, def),
    description: def.docComment ?? null,
    properties: [...def.properties].map(([name, schema]) => ({
      name,
      type: propertyTypeName(schema),
      required: schema.required === true,
      default: schema.default ? renderPropertyValue(schema.default) : null,
      description: schema.docComment ?? null,
    })),
  };
}

/** One entry of the properties listing: a documented global property, or a
 * flag. */
interface IConfigEntry extends IContribution {
  name: string;
  location: string;
  description: string | null;
}

/** Where a declaration comes from, in `--json`: the plugin whose files hold it
 * (absent for core's and the project's own), and for one of its optional libs,
 * the include that reads that lib. */
interface IContribution {
  plugin?: string;
  include?: string;
}

/** @return where `decl` comes from (see {@link IContribution}). */
function contributionJson(model: BuildModel, decl: ITargetDecl | ITargetDefDecl | IPropertyDecl): IContribution {
  const file = declPosn(decl).file;
  for (const plugin of model.getPlugins()) {
    if (plugin.files.includes(file)) {
      return { plugin: plugin.name };
    }
    const lib = plugin.optionalLibs.find(optional => optional.file === file);
    if (lib !== undefined) {
      return { plugin: plugin.name, include: `${plugin.name}:${lib.name}` };
    }
  }
  return {};
}

/** @return the documented global configuration properties (`BUILD_TYPE`,
 * `JS_TARGET`, `TYPESCRIPT`, …) — only those carrying a doc comment, each with its
 * default value, source location, and description — for docs generation. */
function configPropertiesJson(model: BuildModel): Array<IConfigEntry & { value: string }> {
  return model
    .getProperties()
    .filter(({ decl }) => decl.docComment !== undefined)
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(({ name, decl }) => ({
      name,
      value: renderPropertyValue(decl),
      location: formatDeclLocation(decl),
      ...contributionJson(model, decl),
      description: decl.docComment ?? null,
    }));
}

/** @return the flags (source-mode switches like `ts/no_strict`) with their
 * descriptions — the flags a user lists in a target's `deps`. */
function flagsJson(model: BuildModel): IConfigEntry[] {
  return model
    .getFlags()
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(({ name, decl }) => ({
      name,
      location: formatDeclLocation(decl),
      ...contributionJson(model, decl),
      description: decl.docComment ?? null,
    }));
}

/** @return a property's written value as a display string (its name-valued
 * words joined; non-scalar values omitted) — the default shown in the config
 * reference (`JS_TARGET` → `es6-esm`, `TARGET` → `${HOST}`). */
function renderPropertyValue(decl: IPropertyDecl): string {
  return decl.values
    .filter(isNameValue)
    .map(value => value.value.toDisplayString())
    .join(" ");
}

/** @return the header line for a targetdef: its name, and the operations it
 * supports in `[...]` (omitted when it has none — e.g. a repository type). */
function renderTargetDefHeader(def: ITargetDefDecl, operations: string[]): string {
  return operations.length > 0 ? `${def.name} [${operations.join(", ")}]` : def.name;
}

/**
 * @return the listing lines: names only, or `hash size name` for the long
 * form (hashes abbreviated, sizes right-aligned).
 */
function renderListing(files: FileSet, longListing: boolean): Computable<string[]> {
  const entries = [...files].sort(([a], [b]) => a.localeCompare(b));
  if (!longListing) {
    return Computable.resolve(entries.map(([name]) => name));
  }
  return mapComputable(entries, ([, file]) => file.getBuffer().then(buffer => buffer.byteLength)).then(sizes => {
    const width = sizes.reduce((widest, size) => Math.max(widest, String(size).length), 1);
    return entries.map(([name, file], i) => `${file.hash.substring(0, 12)} ${String(sizes[i]).padStart(width)} ${name}`);
  });
}

/** @return `values` without its empty strings. */
function nonEmpty(values: readonly string[]): string[] {
  return values.filter(value => value !== "");
}

/**
 * Log the test summary of each name a run tested, from its report (whether
 * freshly run or cached), and return the failure of the names whose tests
 * failed, or undefined where none did: their summaries and failed tests, which
 * the failure is reported as. A name with no report that `unbuilt` marks as
 * having a target that failed to build logs nothing. A run given `-t` or `-T`
 * marks each summary filtered, and fails where its patterns ran no test in any
 * of the targets and every target was built.
 */
function reportTestResults(
  log: Log,
  names: string[],
  reports: (ITestReport | undefined)[],
  unbuilt: boolean[],
  namePatterns: readonly string[],
  filePatterns: readonly string[]
): TestsFailedError | undefined {
  const namePattern = namePatterns.length === 0 ? undefined : patternsText(namePatterns);
  const filePattern = filePatterns.length === 0 ? undefined : patternsText(filePatterns);
  const filtered = namePattern === undefined && filePattern === undefined ? "" : " (filtered)";
  const failures: string[] = [];
  let failed = 0;
  let tests = 0;
  reports.forEach((report, i) => {
    if (report !== undefined && report.results.summary.failed > 0) {
      /* The summary line, the failed tests, then the summary line again, so a long list ends with what it added up to. */
      const summary = `${names[i]}: ${formatTestSummary(report)}${filtered}`;
      failures.push(summary, ...formatTestFailures(report).split("\n").slice(1), summary);
      failed += report.results.summary.failed;
      tests += report.results.summary.tests;
    } else if (report !== undefined || !unbuilt[i]) {
      /* A passing run names its flaky tests beneath its summary. */
      const flaky = report ? formatFlakyTests(report) : [];
      log.log(DIAG_TEST_RESULT, {
        name: names[i],
        summary: [(report ? formatTestSummary(report) : "no tests") + filtered, ...flaky].join("\n"),
      });
    }
  });
  /* With a file pattern alone, a file matched where it reported any test,
   * skipped ones included; with a name pattern, where a test ran. */
  const filesOnly = filePattern !== undefined && namePattern === undefined;
  const ran = reports.reduce((count, report) => {
    const summary = report?.results.summary;
    return count + (summary === undefined ? 0 : filesOnly ? summary.tests : summary.passed + summary.failed);
  }, 0);
  if ((namePattern !== undefined || filePattern !== undefined) && ran === 0 && !unbuilt.some(failed => failed)) {
    throw new FabrError(
      filePattern === undefined
        ? `No test's name matches ${namePattern}`
        : namePattern === undefined
          ? `No test file matches ${filePattern}`
          : `No test matches both the file ${filePattern} and the name ${namePattern}`
    );
  }
  return failures.length === 0 ? undefined : new TestsFailedError(failures.join("\n"), failed, tests);
}
