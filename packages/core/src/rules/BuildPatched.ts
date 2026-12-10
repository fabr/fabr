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
 * The `patched[build]` rule: `srcs` with `patches` applied, then the `run`
 * command run over the files, which it changes in place. Where `srcs` is one
 * package, the result is a package named as this target is, at that package's
 * version and with its requirements, its files changed; otherwise it is the
 * changed union of the files. Named after the package it patches, it takes
 * that package's place for everything built with it.
 *
 * `srcs` is the target's `extends` requirement: resolved on its own, as the
 * package it is made from, its requirements left for whatever requires the
 * target to resolve. A patch changes files only; a change to the manifest
 * changes the file, not the requirements. `fixes` names the advisories the
 * change fixes in that package, which `fabr audit` reads.
 */

import * as fs from "fs";
import * as path from "path";
import { ActionContext, TREE_MOUNT } from "../core/BuildCache";
import {
  BuildAction,
  BuildResult,
  fileSetInput,
  IBuildActionDefinition,
  IStagedStep,
  stringConfig,
  stringListConfig,
} from "../core/BuildAction";
import { Computable } from "../core/Computable";
import { FabrError, MultiError, toError } from "../core/Errors";
import { DEFAULT_FILE_MODE, EMPTY_FILESET, FileSet, IFile } from "../core/FileSet";
import { MemoryFile } from "../core/MemoryFS";
import { PackageFileSet } from "../core/PackageFileSet";
import { getResultFileSet, writeFileSet } from "../core/Staging";
import { SymlinkFile } from "../core/SymlinkFile";
import { MaterializedCommandList, TargetContext, toEnvironment } from "../context/index";
import { Property } from "../model/Property";
import { foundStage, ITaskReport } from "../support/Execute";
import { SecureString } from "../core/SecureString";
import { FilePatch, parsePatchFile } from "../support/Patch";
import {
  envConfig,
  envEntries,
  pipelineConfig,
  pipelineSpecs,
  runCommandList,
  selectedCaptures,
  stagedStdins,
  stagePipeline,
  stdinInputs,
} from "../core/PipelineAction";
import { defineRule, RuleResult } from "./Types";

/** The `patched` rule. */
export default defineRule({
  /* `srcs` as `extends`: one package patched is a package again, at the
   * version and with the requirements of the one it was made from. */
  requirements(context) {
    return context.getProperty("fixes").then(fixes => ({
      build: { extends: context.getPackageProperty("srcs"), patches: context.getFileProperty("patches") },
      fixes: (fixes?.getValues() ?? []).map(id => id.toUnmaskedString()),
    }));
  },
  evaluateMaterialized(context, { extends: srcs, patches }) {
    return patched(context, { srcs, patches });
  },
});

/** The path components a patch's names lose: the `a/`…`b/` git writes. */
const STRIP = 1;

/** The directory of the step's work directory the files are changed in. */
const FILES_DIR = "files";

/**
 * Make the patch action of the `patched` target `context` evaluates, reshaped
 * to a package where `srcs` is one package. Throws where there are neither
 * `patches` nor `run`, or where `fixes` is given and `srcs` is not one package.
 */
function patched(context: TargetContext, { srcs, patches }: { srcs: FileSet[]; patches: FileSet[] }): Computable<RuleResult> {
  const files = FileSet.unionAll(...srcs);
  return Computable.forAll(
    [context.getCommandProperty("run", files), context.getMap("env").then(toEnvironment), context.getProperty("fixes")],
    (pipelines: MaterializedCommandList, env: ReadonlyMap<string, SecureString>, fixes: Property | undefined) => {
      if (patches.length === 0 && pipelines.length === 0) {
        throw new FabrError("a 'patched' target requires 'patches' or 'run'");
      }
      if (fixes !== undefined && fixes.getValues().length > 0 && !(srcs.length === 1 && srcs[0] instanceof PackageFileSet)) {
        throw new FabrError("a 'patched' target's 'fixes' are advisories of a package, but its 'srcs' are not one package").withHelp(
          "name the package the patches fix as 'srcs', or leave 'fixes' out"
        );
      }
      /* Written order: each patch applies to what the ones before it left. */
      const order = patches.flatMap(set => [...set].map(([name]) => name).sort());
      /* The command's tools are mounted beside the directory holding the files
       * it changes, so it sees none of them there. */
      const command = pipelines.length === 0 ? undefined : stagePipeline(pipelines, EMPTY_FILESET, { apart: true, cwd: FILES_DIR });
      const action = new BuildAction(
        PATCH_ACTION,
        {
          files,
          patches: FileSet.unionAll(...patches),
          ...(command === undefined ? {} : { tools: command.files }),
          ...stdinInputs(pipelines.map(stages => stages[0].stdin)),
        },
        {
          order,
          strip: String(STRIP),
          ...(command === undefined ? {} : pipelineConfig(command.specs)),
          ...(env.size > 0 ? { env: envEntries(env) } : {}),
        }
      );
      /* One package in is that package out, its files the patched ones,
       * named as this target is. */
      const [only] = srcs;
      return srcs.length === 1 && only instanceof PackageFileSet
        ? action.withReshape(changed => only.withContent(changed).withPackageName(context.name))
        : action;
    }
  );
}

/**
 * Apply the patches, then run the command, if there is one, over the files as
 * they leave them, and collect the files with the command's captures.
 */
function runPatch(action: BuildAction, ctx: ActionContext, report: ITaskReport): Computable<BuildResult> {
  const patching = ctx.admit(report, () => patchedFiles(action));
  if (typeof action.config.spec !== "string") {
    return patching.then(result => ({ result }));
  }
  const dir = path.join(ctx.workDir, FILES_DIR);
  return patching.then(patched => {
    const links = linksOf(patched);
    return ctx
      .admit(report, () => stageFiles(patched, dir))
      .then(() => ctx.admit(report, () => writeFileSet(ctx.workDir, fileSetInput(action, "tools"))))
      .then(() => runCommandList(action, ctx, pipelineSpecs(action), dir, report))
      .then(({ captured }) =>
        ctx
          .admit(report, () => getResultFileSet(dir, "**"))
          .then(result => {
            const written = FileSet.unionAll(result, links);
            return { result: FileSet.unionAll(written, selectedCaptures(captured, written)) };
          })
      );
  });
}

/** @return the symbolic links among `files`, which are staged nowhere and kept as they are. */
function linksOf(files: FileSet): FileSet {
  return new FileSet(new Map([...files].filter(([, file]) => file instanceof SymlinkFile)));
}

/** Write `files` except their symbolic links into `dir`, as writable copies. */
function stageFiles(files: FileSet, dir: string): Computable<void> {
  fs.mkdirSync(dir, { recursive: true });
  return writeFileSet(dir, new FileSet(new Map([...files].filter(([, file]) => !(file instanceof SymlinkFile)))), { copy: true });
}

/**
 * Apply the action's patches to its files, in written order, each to what the
 * ones before it left. Only the files a patch changes are read; every other
 * file is passed through as it is. Every failed change is reported together.
 * @return the files as the patches leave them.
 */
function patchedFiles(action: BuildAction): Computable<FileSet> {
  const files = fileSetInput(action, "files");
  const patches = fileSetInput(action, "patches");
  const strip = Number(stringConfig(action, "strip"));
  const texts = stringListConfig(action, "order").map(name =>
    patches
      .getFile(name)!
      .readString()
      .then(text => ({ name, text }))
  );
  return Computable.forAll(texts, (...read: { name: string; text: string }[]) =>
    read.map(({ name, text }) => {
      try {
        return { name, changes: parsePatchFile(text, `patch '${name}'`, strip) };
      } catch (err) {
        return { name, error: toError(err) };
      }
    })
  ).then(parsed => {
    const changed = new Set(
      parsed.flatMap(patch => patch.changes?.flatMap(change => (change.from === undefined ? [] : [change.from])) ?? [])
    );
    const reads = [...changed].flatMap(name => {
      const file = files.getFile(name);
      return file === undefined || file instanceof SymlinkFile
        ? []
        : [file.getBuffer().then((buffer): [string, Buffer] => [name, buffer])];
    });
    return Computable.forAll(reads, (...contents: [string, Buffer][]) => {
      const tree: PatchTree = { files: new Map(files), contents: new Map(contents) };
      const failures: Error[] = [];
      for (const patch of parsed) {
        for (const change of patch.changes ?? []) {
          try {
            applyChange(tree, change, patch.name);
          } catch (err) {
            failures.push(toError(err));
          }
        }
        if (patch.error !== undefined) {
          failures.push(patch.error);
        }
      }
      if (failures.length > 0) {
        throw MultiError.of(failures);
      }
      return new FileSet(tree.files);
    });
  });
}

/** Stage the step into `dir` as it runs: the files, patched, in its files
 * directory, where its command runs, and the command's tools beside it. Its
 * standard input is read from the cache's tree pool through the link beside
 * `dir`, as the run reads it from the cache rather than the work directory. */
function stagePatchStep(
  action: BuildAction,
  dir: string,
  ensureTree: (files: FileSet) => Computable<string>
): Computable<IStagedStep> {
  const specs = typeof action.config.spec === "string" ? pipelineSpecs(action) : [];
  const cwd = path.join(dir, FILES_DIR);
  const tools =
    typeof action.config.spec === "string" ? writeFileSet(dir, fileSetInput(action, "tools")) : Computable.resolve(undefined);
  return Computable.forAll(
    [
      stagedStdins(action, specs.length, path.posix.join("..", TREE_MOUNT), ensureTree),
      patchedFiles(action).then(patched => stageFiles(patched, cwd)),
      tools,
    ],
    (stdins: (string | undefined)[]): IStagedStep => ({
      cwd: FILES_DIR,
      commands: specs.map((stages, index) => ({
        stages: stages.map(spec => foundStage(spec, cwd)),
        ...(stdins[index] === undefined ? {} : { stdin: stdins[index] }),
      })),
      env: envConfig(action),
    })
  );
}

/** The files patches are applied to, by name, and the content of every file a change reads or writes. */
interface PatchTree {
  readonly files: Map<string, IFile>;
  readonly contents: Map<string, Buffer>;
}

/** Apply one file's change to `tree`. */
function applyChange(tree: PatchTree, change: FilePatch, patch: string): void {
  const refuse = (name: string, why: string): never => {
    throw new FabrError(`patch '${patch}' does not apply to '${name}': ${why}`);
  };
  const { from, to } = change;
  for (const name of [from, to]) {
    if (name !== undefined && tree.files.get(name) instanceof SymlinkFile) {
      refuse(name, "it is a symbolic link");
    }
  }
  if (from !== undefined && !tree.files.has(from)) {
    refuse(from, "there is no such file");
  }
  if (to !== undefined && to !== from && tree.files.has(to)) {
    refuse(to, from === undefined ? "the file it creates already exists" : `the file it renames '${from}' to already exists`);
  }
  const before = from === undefined ? Buffer.alloc(0) : tree.contents.get(from)!;
  const text = before.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(before)) {
    refuse(from!, "it is not a text file");
  }
  const after = Buffer.from(change.apply(text), "utf8");
  const mode = change.mode ?? (from === undefined ? undefined : tree.files.get(from)!.mode);
  if (to !== undefined && to !== from) {
    /* A renamed file's own name makes way for its new one. */
    const prefix = `${to}/`;
    const parts = to.split("/");
    const above = parts
      .slice(1)
      .map((_, index) => parts.slice(0, index + 1).join("/"))
      .find(dir => dir !== from && tree.files.has(dir));
    if (above !== undefined) {
      refuse(to, `'${above}' is ${tree.files.get(above) instanceof SymlinkFile ? "a symbolic link" : "a file"}`);
    }
    if ([...tree.files.keys()].some(name => name !== from && name.startsWith(prefix))) {
      refuse(to, "there is a directory of that name");
    }
  }
  if (from !== undefined && from !== to) {
    tree.files.delete(from);
    tree.contents.delete(from);
  }
  if (to === undefined) {
    return;
  }
  tree.files.set(to, new MemoryFile(after, mode !== undefined && (mode & 0o100) !== 0 ? 0o755 : DEFAULT_FILE_MODE));
  tree.contents.set(to, after);
}

export const PATCH_ACTION: IBuildActionDefinition = { id: "core:patch", version: 6, run: runPatch, stage: stagePatchStep };
