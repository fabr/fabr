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
 */

/**
 * What the TypeScript driver's two compiles (Ts6Compile.ts, Ts7Compile.ts)
 * share: the driver's arguments and exit codes, its memo and the plan made
 * from it, and the staged output tree the plan prepares.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { PnpResolver } from "../pnp/PnPResolver";
import {
  CHANGES_FLAG,
  DEPS_REPORT_FLAG,
  IChangeLists,
  parseChangesDocument,
  serializeRunReport,
  STATE_DIR_FLAG,
} from "../pnp/ReadSet";
import { posixRelative } from "../support/Paths";
import {
  DECLARATION_EXTENSION,
  DriverMemo,
  ICompilePlan,
  ICompileTelemetry,
  normalizeName,
  parseDriverMemo,
  planCompile,
  serializeDriverMemo,
  SOURCE_DECLARATIONS_FLAG,
  sourceStem,
} from "./Planning";

/** A project's compiler options, as the compiler's API and a tsconfig state
 * them. */
export type CompilerOptions = Record<string, unknown>;

/**
 * A declaration file's name, in each of TypeScript's spellings: `x.d.ts`,
 * `x.d.mts`, `x.d.cts`, and the arbitrary-extension form `x.d.<ext>.ts` (5.0),
 * as `logo.d.svg.ts` declares what importing `logo.svg` yields.
 *
 * @fabr-build/js's JSPackage.ts and tsfabr's emit package hold the same
 * pattern: keep them in step (this driver must not import fabr's modules at
 * runtime).
 */
export const DECLARATION_FILE = /\.d\.(?:[cm]?ts|[^./]+\.ts)$/;

/** tsc's own exit codes, which fabr's step reports as the tool's outcome. */
export const EXIT_OK = 0;
export const EXIT_ERRORS_NO_OUTPUT = 1;
export const EXIT_ERRORS = 2;

/** @return the compile's output directory as a prefix on node names (`build/`),
 * or the empty string where output lands beside its sources. */
export function emitDirectoryOf(options: CompilerOptions, root: string): string {
  const outDir = options.outDir;
  if (typeof outDir !== "string") {
    return "";
  }
  const relative = posixRelative(root, path.resolve(root, outDir));
  return relative === "" || relative.startsWith("..") ? "" : `${relative}/`;
}

/** Make the function naming a file in the graph: a dependency's file by the
 * path it is reached by (PnpResolver.pathNameOf), a file of the workspace by
 * its path relative to `root`, the names the read set and the change lists
 * use. It returns undefined for any other file (the compiler's own
 * libraries). */
export function nodeNamer(root: string, resolver: PnpResolver | undefined): (file: string) => string | undefined {
  return file => {
    const reached = resolver?.pathNameOf(file);
    if (reached !== undefined) {
      return reached;
    }
    const relative = posixRelative(root, path.resolve(file));
    return relative.startsWith("..") || path.isAbsolute(relative) ? undefined : relative;
  };
}

/** @return the compile's source root as a node-name prefix (`src`), or
 * undefined where the project states none (every change is then a full
 * compile). */
export function sourceRootOf(options: CompilerOptions, root: string): string | undefined {
  const rootDir = options.rootDir;
  if (typeof rootDir !== "string") {
    return undefined;
  }
  const relative = posixRelative(root, path.resolve(root, rootDir));
  return relative === "" || relative.startsWith("..") ? undefined : relative;
}

/**
 * Make the staged base output tree agree with the plan before anything emits:
 * for a full compile (no seeds), remove it; for a wave, remove the outputs the
 * memo attributes to deleted sources and to sources another compile now
 * declares (`declared`).
 */
export function prepareEmitTree(root: string, emitDirectory: string, plan: ICompilePlan, declared: ReadonlyMap<string, string>): void {
  if (plan.seeds === undefined) {
    wipeEmitTree(root, emitDirectory);
    return;
  }
  for (const name of [...plan.deleted, ...declared.keys()]) {
    for (const output of plan.memo.get(name)?.outputs ?? []) {
      const file = path.resolve(root, emitDirectory, output);
      /* Never remove outside the workspace, whatever a damaged memo says. */
      if (file.startsWith(path.resolve(root) + path.sep)) {
        fs.rmSync(file, { force: true });
      }
    }
  }
}

/** Remove the staged base output directory; nothing where the compile emits
 * beside its sources. */
export function wipeEmitTree(root: string, emitDirectory: string): void {
  if (emitDirectory === "") {
    return;
  }
  const dir = path.resolve(root, emitDirectory);
  if (dir.startsWith(path.resolve(root) + path.sep)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * @return each of the project's files `fileNames` another compile emitted a
 * declaration for, by node name, with that declaration's path:
 * `<directory>/a/x.d.ts` declares the source at `<rootDir>/a/x.ts` (or `.tsx`,
 * `.js`, `.jsx`), a `.d.mts` an `.mts` or `.mjs`, a `.d.cts` a `.cts` or
 * `.cjs`. None where the project states no `rootDir`.
 */
export function sourceDeclarationsOf(
  root: string,
  directory: string,
  rootDir: unknown,
  fileNames: readonly string[],
  namer: (file: string) => string | undefined
): Map<string, string> {
  const declared = new Map<string, string>();
  if (typeof rootDir !== "string") {
    return declared;
  }
  for (const file of fileNames) {
    const extension = path.extname(file);
    const declarationExtension = DECLARATION_EXTENSION.get(extension);
    const name = namer(file);
    if (declarationExtension === undefined || DECLARATION_FILE.test(file) || name === undefined) {
      continue;
    }
    const relative = path.relative(path.resolve(root, rootDir), file);
    const declaration = path.resolve(root, directory, relative.slice(0, -extension.length) + declarationExtension);
    if (fs.existsSync(declaration)) {
      declared.set(name, declaration);
    }
  }
  return declared;
}

/**
 * Fold the changes to the declarations under `directory` into the changes to
 * the sources they declare: a declaration's own name is no file of this
 * compile's graph, while the source it declares is, and whether its interface
 * moved is whether the declaration did. `moved` is every project source a
 * changed or deleted declaration declares; each is seeded as changed.
 */
export function withDeclarationChanges(
  changes: IChangeLists,
  directory: string,
  projectFiles: ReadonlySet<string>,
  sourceRoot: string | undefined
): { changes: IChangeLists; moved: Set<string> } {
  const prefix = `${normalizeName(directory)}/`;
  const isDeclaration = (name: string): boolean => name.startsWith(prefix);
  const declaredBy = (name: string): string[] => {
    const stem = sourceStem(name.slice(prefix.length));
    return [...DECLARATION_EXTENSION]
      .filter(([, declarationExtension]) => name.endsWith(declarationExtension))
      .map(([extension]) => `${sourceRoot}/${stem}${extension}`)
      .filter(source => projectFiles.has(source));
  };
  const moved = new Set(
    sourceRoot === undefined ? [] : [...changes.changed, ...changes.deleted].filter(isDeclaration).flatMap(declaredBy)
  );
  const changed = changes.changed.filter(name => !isDeclaration(name));
  const deleted = changes.deleted.filter(name => !isDeclaration(name));
  return { changes: { changed: [...new Set([...changed, ...moved])].sort(), deleted }, moved };
}

/**
 * @return true if the changes `plan` starts from can reach a file this compile
 * checks, otherwise false: they can wherever there is no bound, a deletion, or
 * a seed that is not a declared source, whose declaration moved, that the memo
 * does not know, or that affects global scope (a declared source passes a
 * change on only where its declaration moved).
 */
export function reachesCheckedFiles(plan: ICompilePlan, declared: ReadonlyMap<string, string>, moved: ReadonlySet<string>): boolean {
  return (
    plan.seeds === undefined ||
    plan.deleted.size > 0 ||
    [...plan.seeds].some(
      name => !declared.has(name) || moved.has(name) || !plan.memo.has(name) || plan.memo.get(name)?.global === true
    )
  );
}

/** The file this driver keeps in its state directory: its memo of the last
 * green build. */
const DRIVER_MEMO_FILE = "memo";

/**
 * Read what incremental mode was handed about the last green build: the change
 * lists (`--changes`) and this driver's memo from the state directory.
 *
 * @return undefined without `--state-dir`; `{}` where no change-lists file
 * exists (a cold build, which writes the first memo); otherwise the change
 * lists, with the memo where one is present and parses (a memo this build
 * cannot parse, or none, means a cold compile).
 *
 * Throws where a memo is present but no change-lists file is, or where the
 * change lists cannot be read.
 */
export function memoHandoverOf(argv: string[], root: string): { changes?: IChangeLists; memo?: DriverMemo } | undefined {
  const stateDirectory = argOf(argv, STATE_DIR_FLAG);
  if (stateDirectory === undefined) {
    return undefined;
  }
  let memoText: string | undefined;
  try {
    memoText = fs.readFileSync(path.resolve(root, stateDirectory, DRIVER_MEMO_FILE), "utf8");
  } catch {
    memoText = undefined;
  }
  /* The change-lists file, not the flag, says there is a base: the caller
   * names the location either way, and writes the file only where it has
   * one. */
  const changesPath = argOf(argv, CHANGES_FLAG);
  if (changesPath === undefined || !fs.existsSync(path.resolve(root, changesPath))) {
    if (memoText !== undefined) {
      throw new Error(`tsc-driver: state was handed back without ${CHANGES_FLAG}, so nothing says what it is still good for`);
    }
    /* No base: a cold build that still leaves the first memo. */
    return {};
  }
  let changes: IChangeLists;
  try {
    changes = parseChangesDocument(fs.readFileSync(path.resolve(root, changesPath), "utf8"));
  } catch (err: unknown) {
    throw new Error(`tsc-driver: unreadable change lists at ${changesPath} (${err instanceof Error ? err.message : String(err)})`);
  }
  const memo = memoText === undefined ? undefined : parseDriverMemo(memoText);
  return { changes, memo };
}

/** Leave the memo the next run works from, in the directory the caller named.
 * The directory need not exist yet — a first build is handed none. */
export function writeDriverState(directory: string, memo: string): void {
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, DRIVER_MEMO_FILE), memo);
}

/** @return a flag's value, or undefined for an absent flag; a flag with nothing
 * after it is an error naming the flag. */
export function argOf(argv: string[], flag: string): string | undefined {
  const at = argv.indexOf(flag);
  if (at < 0) {
    return undefined;
  }
  const value = argv[at + 1];
  if (value === undefined) {
    throw new Error(`tsc-driver: ${flag} needs a value`);
  }
  return value;
}

/** @return the project to compile: `--project <path>`/`-p <path>` as the CLI
 * spells it, else `tsconfig.json` in the working directory. */
export function projectOf(argv: string[]): string {
  const flag = argv.findIndex(arg => arg === "--project" || arg === "-p");
  return flag >= 0 && argv[flag + 1] !== undefined ? argv[flag + 1] : "tsconfig.json";
}

/** A compile's plan, with what it was made from. */
export interface IHandedOverPlan {
  /** The plan, or undefined for a compile of every file (no `--state-dir`). */
  plan: ICompilePlan | undefined;
  /** Each project file another compile emitted a declaration for
   * ({@link sourceDeclarationsOf}). */
  declared: Map<string, string>;
  /** Each project source whose declaration changed or was deleted
   * ({@link withDeclarationChanges}). */
  moved: Set<string>;
}

/**
 * Plan the compile of the project whose options are `options` and files
 * `fileNames` from what `argv` hands over (`--state-dir`, `--changes`,
 * `--source-declarations`), naming files by `namer` ({@link nodeNamer}), and
 * make the staged base output tree agree with the plan
 * ({@link prepareEmitTree}).
 *
 * @return the plan, or undefined where the change reaches no file this compile
 * checks: the last green build's output and memo then stand, and the run's
 * report and memo are written here.
 *
 * Throws where `--state-dir` is given without `--deps-report`, and as
 * {@link memoHandoverOf} does.
 */
export function planFromHandover(
  argv: string[],
  root: string,
  options: CompilerOptions,
  fileNames: readonly string[],
  namer: (file: string) => string | undefined
): IHandedOverPlan | undefined {
  const handover = memoHandoverOf(argv, root);
  const reportPath = argOf(argv, DEPS_REPORT_FLAG);
  if (handover !== undefined && reportPath === undefined) {
    throw new Error(`tsc-driver: ${STATE_DIR_FLAG} needs ${DEPS_REPORT_FLAG}, which is where the run's reads are reported`);
  }
  const declarationDirectory = argOf(argv, SOURCE_DECLARATIONS_FLAG);
  const declared =
    declarationDirectory === undefined
      ? new Map<string, string>()
      : sourceDeclarationsOf(root, declarationDirectory, options.rootDir, fileNames, namer);
  const projectNames = new Set(fileNames.map(namer).filter((name): name is string => name !== undefined));
  const sourceRoot = sourceRootOf(options, root);
  const { changes, moved } =
    handover?.changes === undefined || declarationDirectory === undefined
      ? { changes: handover?.changes, moved: new Set<string>() }
      : withDeclarationChanges(handover.changes, declarationDirectory, projectNames, sourceRoot);
  if (handover === undefined) {
    return { plan: undefined, declared, moved };
  }
  const plan = planCompile(changes, handover.memo, projectNames, sourceRoot);
  prepareEmitTree(root, emitDirectoryOf(options, root), plan, declared);
  if (reportPath !== undefined && !reachesCheckedFiles(plan, declared, moved)) {
    const compile: ICompileTelemetry = { wave: [...(plan.seeds ?? [])].sort(), emitted: [], diagnostics: [] };
    fs.writeFileSync(path.resolve(root, reportPath), serializeRunReport([], [], { compile }));
    const stateDirectory = argOf(argv, STATE_DIR_FLAG);
    if (stateDirectory !== undefined) {
      writeDriverState(path.resolve(root, stateDirectory), serializeDriverMemo(plan.memo));
    }
    return undefined;
  }
  return { plan, declared, moved };
}
