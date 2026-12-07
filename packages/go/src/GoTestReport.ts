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
 * `go test -json`'s events (`cmd/test2json`), converted to the CTRF report a
 * test run yields: one result per test and subtest, named as Go names it
 * (`TestSub/b`), its `filePath` its package's import path, and one failed
 * result per package that failed with no failed test of its own (a build
 * failure, a panic or exit outside any test).
 */

import { FabrError, ITestReport, ITestResult, TestStatus, toJsonObject } from "@fabr-build/core";

/** One event, as far as fabr reads it. */
interface ITestEvent {
  readonly time?: number;
  readonly action: string;
  readonly package?: string;
  readonly test?: string;
  readonly elapsed?: number;
  readonly output?: string;
  /** `frame` for a line `go test` frames a test's output with (`=== RUN`, `--- FAIL`); `error` for a test's failure line. */
  readonly outputType?: string;
  /** A build's import path, on a `build-output` or `build-fail` event. */
  readonly importPath?: string;
  /** The build whose failure failed a package, on its `fail` event. */
  readonly failedBuild?: string;
}

/** Convert one line of `go test -json` output to its event. */
function toTestEvent(json: unknown): ITestEvent {
  const { Time, Action, Package, Test, Elapsed, Output, OutputType, ImportPath, FailedBuild } = toJsonObject(json);
  if (typeof Action !== "string") {
    throw new FabrError("expected an event with an 'Action'");
  }
  const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
  const time = typeof Time === "string" ? Date.parse(Time) : NaN;
  return {
    action: Action,
    ...(Number.isNaN(time) ? {} : { time }),
    ...(text(Package) === undefined ? {} : { package: text(Package) }),
    ...(text(Test) === undefined ? {} : { test: text(Test) }),
    ...(typeof Elapsed === "number" ? { elapsed: Elapsed } : {}),
    ...(text(Output) === undefined ? {} : { output: text(Output) }),
    ...(text(OutputType) === undefined ? {} : { outputType: text(OutputType) }),
    ...(text(ImportPath) === undefined ? {} : { importPath: text(ImportPath) }),
    ...(text(FailedBuild) === undefined ? {} : { failedBuild: text(FailedBuild) }),
  };
}

/** What is gathered of one test, or of a package's own events. */
interface IGathered {
  status?: TestStatus;
  elapsed: number;
  /** Its output lines, less `go test`'s framing, each without its newline. */
  readonly lines: string[];
  /** Its failure lines (`OutputType` `error`). */
  readonly errors: string[];
}

/** What is gathered of a package's own events: as of a test's, and the build whose failure failed it. */
interface IPackageGathered extends IGathered {
  failedBuild?: string;
}

const STATUSES = new Map<string, TestStatus>([
  ["pass", "passed"],
  ["fail", "failed"],
  ["skip", "skipped"],
]);

/** @return a failed result's one-line message and trace from its failure lines and output. */
function failureOf(gathered: IGathered, fallback: string): { message: string; trace?: string } {
  const [first, ...rest] = (gathered.errors.length > 0 ? gathered.errors : gathered.lines).map(line => line.trim());
  const trace = [...rest, ...(gathered.errors.length > 0 ? gathered.lines.filter(line => !gathered.errors.includes(line)) : [])]
    .map(line => line.trim())
    .filter(line => line !== "");
  return { message: first ?? fallback, ...(trace.length === 0 ? {} : { trace: trace.join("\n") }) };
}

/**
 * Convert `go test -json` output (one event per line) to a CTRF report.
 * Throws where a line is not an event.
 */
export function toGoTestReport(text: string): ITestReport {
  const tests = new Map<string, { pkg: string; test: string; gathered: IGathered }>();
  const packages = new Map<string, IPackageGathered>();
  const builds = new Map<string, string[]>();
  let start: number | undefined;
  let stop: number | undefined;
  const fresh = (): IGathered => ({ elapsed: 0, lines: [], errors: [] });
  text.split("\n").forEach((line, index) => {
    if (line.trim() === "") {
      return;
    }
    let event: ITestEvent;
    try {
      event = toTestEvent(JSON.parse(line));
    } catch (err) {
      throw new FabrError(`line ${index + 1} of go test's output is not a test event: ${(err as Error).message}`);
    }
    if (event.time !== undefined) {
      start = Math.min(start ?? event.time, event.time);
      stop = Math.max(stop ?? event.time, event.time);
    }
    if (event.action === "build-output" && event.importPath !== undefined) {
      builds.set(event.importPath, [...(builds.get(event.importPath) ?? []), (event.output ?? "").replace(/\n$/, "")]);
      return;
    }
    if (event.package === undefined) {
      return;
    }
    let gathered: IGathered;
    if (event.test === undefined) {
      const own: IPackageGathered = packages.get(event.package) ?? fresh();
      packages.set(event.package, own);
      own.failedBuild ??= event.failedBuild;
      gathered = own;
    } else {
      const key = `${event.package}\n${event.test}`;
      const held = tests.get(key) ?? { pkg: event.package, test: event.test, gathered: fresh() };
      tests.set(key, held);
      gathered = held.gathered;
    }
    if (event.action === "output" && event.output !== undefined && event.outputType !== "frame") {
      const output = event.output.replace(/\n$/, "");
      gathered.lines.push(output);
      if (event.outputType === "error") {
        gathered.errors.push(output);
      }
    }
    const status = STATUSES.get(event.action);
    if (status !== undefined) {
      gathered.status = status;
      gathered.elapsed = event.elapsed ?? 0;
    }
  });
  const results: ITestResult[] = [...tests.values()]
    .filter(({ gathered }) => gathered.status !== undefined)
    .map(({ pkg, test, gathered }) => ({
      name: test,
      status: gathered.status!,
      duration: Math.round(gathered.elapsed * 1000),
      filePath: pkg,
      ...(gathered.status === "failed" ? failureOf(gathered, "a subtest failed") : {}),
    }));
  for (const [pkg, gathered] of packages) {
    if (gathered.status !== "failed" || results.some(result => result.filePath === pkg && result.status === "failed")) {
      continue;
    }
    const build = gathered.failedBuild;
    const own =
      build === undefined ? gathered : { ...fresh(), lines: (builds.get(build) ?? []).filter(line => !line.startsWith("# ")) };
    results.push({
      name: pkg,
      status: "failed",
      duration: Math.round(gathered.elapsed * 1000),
      filePath: pkg,
      ...failureOf(own, build === undefined ? "the package's tests failed outside any test" : "the package did not build"),
    });
  }
  const count = (status: TestStatus): number => results.filter(result => result.status === status).length;
  return {
    results: {
      tool: { name: "go test" },
      summary: {
        tests: results.length,
        passed: count("passed"),
        failed: count("failed"),
        pending: count("pending"),
        skipped: count("skipped"),
        other: count("other"),
        start: start ?? 0,
        stop: stop ?? 0,
      },
      tests: results,
    },
  };
}
