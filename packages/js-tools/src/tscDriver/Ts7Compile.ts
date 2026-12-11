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
 * The compile by a TypeScript 7 compiler that drives itself as this driver
 * does (tsfabr), run as a process: the incremental plan is made here
 * (Planning.ts), and the compiler checks and emits the plan's wave and reports
 * what it learned, which is merged into the memo here.
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as nodeModule from "node:module";
import * as path from "node:path";
import * as url from "node:url";
import { CHANGES_FLAG, STATE_DIR_FLAG } from "../pnp/ReadSet";
import { isJsonObject, parseJson } from "../support/Json";
import { argOf, EXIT_OK, nodeNamer, planFromHandover, writeDriverState } from "./Driver";
import { DriverMemo, ICompilePlan, IMemoFile, mergeMemo, serializeDriverMemo, SOURCE_DECLARATIONS_FLAG } from "./Planning";

/** The field of a `typescript` package's manifest saying its compiler is
 * native and drives itself as this driver does: the module, relative to the
 * package, whose default export returns the compiler's executable given node's
 * `fs`, `module`, `path` and `url`. */
export const NATIVE_COMPILER_FIELD = "fabr-compiler";

/**
 * @return the executable of the `typescript` package this driver is installed
 * with, where its manifest names one ({@link NATIVE_COMPILER_FIELD}); undefined
 * for a compiler this driver drives itself. Throws where the field names no
 * module whose default export is a function, or that function fails.
 */
export function nativeCompilerOf(): string | undefined {
  const manifestPath = require.resolve("typescript/package.json");
  const manifest = parseJson(fs.readFileSync(manifestPath), manifestPath, json => {
    if (!isJsonObject(json)) {
      throw new Error("expected a JSON object");
    }
    return json;
  });
  const locator = manifest[NATIVE_COMPILER_FIELD];
  if (locator === undefined) {
    return undefined;
  }
  if (typeof locator !== "string") {
    throw new Error(`tsc-driver: ${manifestPath}: '${NATIVE_COMPILER_FIELD}' must name a module`);
  }
  // The module is the package's own, found by its path: its exports need not list it.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const located = require(path.resolve(path.dirname(manifestPath), locator)) as { default?: unknown };
  if (typeof located.default !== "function") {
    throw new Error(`tsc-driver: ${locator} in ${manifestPath} has no default export locating the compiler`);
  }
  return (located.default as (modules: unknown) => string)({ fs, module: nodeModule, path, url });
}

/** The argument asking a native compiler for fabr's compile. */
const FABR_MODE = "--fabr";
/** The flags naming the plan the compiler is handed, and the file it writes
 * the memo lines it learned to. */
const PLAN_FLAG = "--plan";
const WAVE_RESULT_FLAG = "--wave-result";
/** The flag asking the compiler to write the project's files and directories
 * to a file, in place of compiling it. */
const PROJECT_FILES_FLAG = "--project-files";
/** What a native compiler's refusal starts with on stderr. */
const REFUSAL = "tsfabr:";

/**
 * Compile the project in the current directory with the native compiler at
 * `compiler`, given the driver's arguments `argv`, and return `tsc`'s exit
 * code. The compiler's diagnostics are written to stdout.
 *
 * Without `--state-dir` or `--source-declarations` the compiler is run as it
 * is. Otherwise the compile is planned here: the compiler reads the project's
 * files and directories from its tsconfig, the staged base output is
 * prepared, and where the change reaches no file this compile checks, the base
 * output and memo stand and the compiler is not run. The compiler is otherwise
 * handed the plan, and the memo lines it learned are merged into the memo it
 * was handed. Where the tsconfig has errors the compiler reports them and its
 * exit code is returned.
 *
 * Throws where the compiler refuses the compile or fails, and as
 * {@link planFromHandover} does.
 */
export function compileTs7(compiler: string, argv: string[]): number {
  const root = process.cwd();
  if (argOf(argv, STATE_DIR_FLAG) === undefined && argOf(argv, SOURCE_DECLARATIONS_FLAG) === undefined) {
    return runCompiler(compiler, argv);
  }
  /* Scratch files go in the step's own work directory. */
  const work = fs.mkdtempSync(path.join(root, ".fabr-tsc-"));
  try {
    const projectFile = path.join(work, "project.json");
    const listed = runCompiler(compiler, [...argv, PROJECT_FILES_FLAG, projectFile]);
    if (listed !== EXIT_OK) {
      /* The tsconfig has errors, which the compiler reported. */
      return listed;
    }
    const project = readProject(projectFile);
    const handedOver = planFromHandover(argv, root, project.options, project.fileNames, nodeNamer(root, undefined));
    if (handedOver === undefined) {
      /* The compiler is not run. */
      return EXIT_OK;
    }
    const { plan, declared, moved } = handedOver;
    const stateDirectory = argOf(argv, STATE_DIR_FLAG);
    const planFile = path.join(work, "plan.json");
    const resultFile = path.join(work, "learned.json");
    fs.writeFileSync(planFile, JSON.stringify(planDocument(plan, declared, moved)));
    const status = runCompiler(compiler, [...argv, PLAN_FLAG, planFile, WAVE_RESULT_FLAG, resultFile]);
    if (plan !== undefined && stateDirectory !== undefined) {
      const learned = parseJson(fs.readFileSync(resultFile), resultFile, toLearnedMemo);
      writeDriverState(path.resolve(root, stateDirectory), serializeDriverMemo(mergeMemo(plan.memo, plan.deleted, learned)));
    }
    return status;
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

/** The driver's options that its planning reads, each taking a value, which
 * the compiler is not given. */
const PLANNING_FLAGS = new Set([STATE_DIR_FLAG, CHANGES_FLAG, SOURCE_DECLARATIONS_FLAG]);

/** Run the compiler at `compiler` in fabr's mode with `argv`, less the options
 * the planning reads, write its diagnostics to stdout, and return its exit
 * code. Throws where it refuses the compile, or writes anything else to
 * stderr. */
function runCompiler(compiler: string, argv: string[]): number {
  const given = argv.filter((arg, at) => !PLANNING_FLAGS.has(arg) && !PLANNING_FLAGS.has(argv[at - 1]));
  const run = spawnSync(compiler, [FABR_MODE, ...given], { encoding: "utf8", maxBuffer: 1 << 30 });
  if (run.error !== undefined) {
    throw new Error(`tsc-driver: cannot run ${compiler} (${run.error.message})`);
  }
  if (run.status === null) {
    throw new Error(`tsc-driver: ${compiler} ended by ${String(run.signal)}: ${run.stderr}`);
  }
  if (run.stderr.startsWith(REFUSAL)) {
    throw new Error(run.stderr.slice(REFUSAL.length).trim());
  }
  if (run.stderr !== "") {
    throw new Error(`tsc-driver: ${compiler} failed (exit status ${run.status}): ${run.stderr}`);
  }
  process.stdout.write(run.stdout);
  return run.status;
}

/** @return the plan document a native compiler is handed: the plan's seeds and
 * roots (null for every project file), its memo, and the declared sources. */
function planDocument(plan: ICompilePlan | undefined, declared: ReadonlyMap<string, string>, moved: ReadonlySet<string>): unknown {
  return {
    seeds: plan?.seeds === undefined ? null : [...plan.seeds].sort(),
    roots: plan?.roots === undefined ? null : [...plan.roots].sort(),
    memo: Object.fromEntries(plan?.memo ?? []),
    declared: Object.fromEntries(declared),
    moved: [...moved].sort(),
  };
}

/** @return the memo lines a native compiler's result document says it learned.
 * Throws where it is not a map of memo lines. */
function toLearnedMemo(json: unknown): DriverMemo {
  if (!isJsonObject(json) || !isJsonObject(json.memo)) {
    throw new Error("expected an object with a 'memo' object");
  }
  const memo: DriverMemo = new Map();
  for (const [name, line] of Object.entries(json.memo)) {
    memo.set(name, toMemoFile(line, name));
  }
  return memo;
}

/** @return a memo line. Throws where `json` is not one. */
function toMemoFile(json: unknown, name: string): IMemoFile {
  const edges = (value: unknown): IMemoFile["use"] => {
    if (!Array.isArray(value)) {
      throw new Error(`expected '${name}' to have lists of edges`);
    }
    return value.map(edge => {
      if (
        !isJsonObject(edge) ||
        typeof edge.specifier !== "string" ||
        (edge.target !== undefined && typeof edge.target !== "string")
      ) {
        throw new Error(`expected each edge of '${name}' to have a specifier`);
      }
      return edge.target === undefined ? { specifier: edge.specifier } : { specifier: edge.specifier, target: edge.target };
    });
  };
  const names = (value: unknown): string[] | undefined => {
    if (value === undefined) {
      return undefined;
    }
    if (!Array.isArray(value) || !value.every(each => typeof each === "string")) {
      throw new Error(`expected '${name}' to have lists of names`);
    }
    return value as string[];
  };
  if (!isJsonObject(json) || typeof json.global !== "boolean") {
    throw new Error(`expected '${name}' to be a memo line`);
  }
  const outputs = names(json.outputs);
  const failed = names(json.failed);
  return {
    global: json.global,
    use: edges(json.use),
    forwarding: edges(json.forwarding),
    ...(outputs === undefined ? {} : { outputs }),
    ...(failed === undefined ? {} : { failed }),
  };
}

/** A project as the compiler reads its tsconfig: its root files, and its
 * `rootDir` and `outDir` where it states them, as absolute paths. */
interface IProject {
  fileNames: string[];
  options: { rootDir?: string; outDir?: string };
}

/** @return the project the document at `file`, which the compiler wrote for
 * {@link PROJECT_FILES_FLAG}, describes. Throws where it is not one. */
function readProject(file: string): IProject {
  return parseJson(fs.readFileSync(file), file, json => {
    const directory = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
    if (
      !isJsonObject(json) ||
      !Array.isArray(json.fileNames) ||
      !json.fileNames.every(each => typeof each === "string") ||
      (json.rootDir !== null && typeof json.rootDir !== "string") ||
      (json.outDir !== null && typeof json.outDir !== "string")
    ) {
      throw new Error("expected an object with 'fileNames', 'rootDir' and 'outDir'");
    }
    const rootDir = directory(json.rootDir);
    const outDir = directory(json.outDir);
    return {
      fileNames: json.fileNames as string[],
      options: { ...(rootDir === undefined ? {} : { rootDir }), ...(outDir === undefined ? {} : { outDir }) },
    };
  });
}
