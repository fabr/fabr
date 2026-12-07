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
 * The tree a Go build runs over, in vendor mode: the main module at the root,
 * its go.mod requiring every other module at the version fabr selected, and
 * each other module under `vendor/`, listed in `vendor/modules.txt`.
 */

import * as path from "path";
import { Computable, FabrError, FileSet, IFile, MemoryFile, PackageFileSet, TargetContext } from "@fabr-build/core";
import { IGoMod, IGoModRequirement, parseGoMod, writeGoMod } from "./GoMod";

/** The version a module built in the project is vendored at: Go's placeholder for a version not yet known. */
export const UNVERSIONED = "v0.0.0-00010101000000-000000000000";

/** @return true if `name`, a main module's file, is staged as it is, otherwise false: its go.mod is written afresh, and its go.sum, workspace and vendor tree mean nothing to a vendored build. */
function isStaged(name: string): boolean {
  return name !== "go.mod" && name !== "go.sum" && name !== "go.work" && name !== "go.work.sum" && !name.startsWith("vendor/");
}

/**
 * @return the directories of a module's files that hold a package: those with
 * a `.go` file other than a test, outside any directory Go passes over
 * (`testdata`, `vendor`, one starting with `.` or `_`, or one holding a
 * go.mod of its own, and everything below it), `""` for the root.
 */
export function packageDirectoriesOf(files: Iterable<string>): string[] {
  const names = [...files];
  /* A directory below the root holding a go.mod is another module's. */
  const nested = names.filter(name => name.endsWith("/go.mod")).map(name => path.posix.dirname(name));
  const dirs = new Set<string>();
  for (const name of names) {
    if (nested.some(root => name.startsWith(`${root}/`))) {
      continue;
    }
    if (!name.endsWith(".go") || name.endsWith("_test.go")) {
      continue;
    }
    const dir = path.posix.dirname(name);
    const elements = dir === "." ? [] : dir.split("/");
    if (
      elements.some(element => element === "testdata" || element === "vendor" || element.startsWith(".") || element.startsWith("_"))
    ) {
      continue;
    }
    if (path.posix.basename(name).startsWith(".") || path.posix.basename(name).startsWith("_")) {
      continue;
    }
    dirs.add(dir === "." ? "" : dir);
  }
  return [...dirs].sort();
}

/** A module as the vendored tree holds it: its path, the version it is required at, its language version, and the directories holding its packages. */
export interface IVendoredModule {
  readonly path: string;
  readonly version: string;
  readonly go?: string;
  readonly packages: readonly string[];
}

/** Write `vendor/modules.txt` for `modules`, in the order given: each one's header, `## explicit` with its language version, and its packages. */
export function writeModulesTxt(modules: readonly IVendoredModule[]): string {
  return modules
    .map(({ path: modulePath, version, go, packages }) =>
      [
        `# ${modulePath} ${version}`,
        go === undefined ? "## explicit" : `## explicit; go ${go}`,
        ...packages.map(dir => (dir === "" ? modulePath : `${modulePath}/${dir}`)),
      ].join("\n")
    )
    .map(block => block + "\n")
    .join("");
}

/** Read the go.mod a module's files hold; throws where they hold none. */
function goModOf(module: PackageFileSet): Computable<IGoMod> {
  const file = module.getFile("go.mod");
  const name = `${module.packageName ?? "a module"}${module.version === undefined ? "" : `@${module.version}`}`;
  if (file === undefined) {
    return Computable.reject(new FabrError(`${name} holds no go.mod`));
  }
  return file.readString().then(text => parseGoMod(text, `${name}/go.mod`));
}

/**
 * @return `main` and every module it reaches through its dependencies, each
 * once, `main` first; throws where two modules of one path are reached (two
 * versions, or two builds of different content).
 */
function closureOf(main: PackageFileSet): PackageFileSet[] {
  const seen = new Map<string, PackageFileSet>();
  const queue = [main];
  while (queue.length > 0) {
    const next = queue.shift()!;
    const name = next.packageName;
    if (name === undefined) {
      throw new FabrError("internal: a Go module with no module path");
    }
    const held = seen.get(name);
    if (held !== undefined) {
      /* Two builds, neither versioned, are one module where their content is one. */
      const differ =
        held !== next &&
        (held.version !== next.version || (held.version === undefined && held.toManifestHash() !== next.toManifestHash()));
      if (differ) {
        throw new FabrError(
          held.version === next.version
            ? `${name} is required as two different builds`
            : `${name} is required at both ${held.version ?? "its build"} and ${next.version ?? "its build"}`
        );
      }
      continue;
    }
    seen.set(name, next);
    queue.push(...next.packages);
  }
  return [...seen.values()];
}

/** @return the main-module-only directives `goMod` holds, as a message names them (`replace and exclude directives`). */
function mainModuleOnly(goMod: IGoMod): string {
  return `${goMod.mainModuleOnly.join(" and ")} directives`;
}

/**
 * Make the tree `go build` runs over for `main` and the modules it reaches:
 * `main`'s files at the root, but for its go.mod, which is written to require
 * every other module at the version selected (a module built in the project
 * at {@link UNVERSIONED}), keeping `main`'s language version, `godebug`
 * settings and `ignore` paths; each other
 * module's files at `vendor/<path>/`; and `vendor/modules.txt`. Rejects
 * where `main` is a published version whose go.mod holds `replace` or
 * `exclude`, as `go install` refuses one: they cannot be honoured outside the
 * module's own source. A module of the project's has its go.mod written from
 * its deps, which the vendored modules already follow.
 */
export function vendoredTree(main: PackageFileSet): Computable<FileSet> {
  const modules = closureOf(main);
  const [, ...others] = modules;
  const sorted = [...others].sort((a, b) => (a.packageName! < b.packageName! ? -1 : a.packageName! > b.packageName! ? 1 : 0));
  return Computable.forAll([goModOf(main), ...sorted.map(goModOf)], (mainMod: IGoMod, ...mods: IGoMod[]) => {
    if (main.version !== undefined && mainMod.mainModuleOnly.length > 0) {
      throw new FabrError(
        `${main.packageName!}@${main.version} cannot be built as a program: its go.mod has ${mainModuleOnly(mainMod)}, which apply only where it is built from its own source`
      ).withHelp(
        "declare a go_module of the module's source, and write what the directives say in its deps (a `!` version, a `-> <path>` rename, a target of the module's name)"
      );
    }
    const vendored = sorted.map((module, i): IVendoredModule => ({
      path: module.packageName!,
      version: module.version ?? UNVERSIONED,
      ...(mods[i].go === undefined ? {} : { go: mods[i].go }),
      packages: packageDirectoriesOf([...module].map(([name]) => name)),
    }));
    const require = vendored.map(({ path: modulePath, version }): IGoModRequirement => ({ path: modulePath, version }));
    /* The main module's own settings for the program: its `godebug`
     * defaults and the directories `./...` leaves out. */
    const goMod = writeGoMod({
      module: main.packageName!,
      ...(mainMod.go === undefined ? {} : { go: mainMod.go }),
      require,
      godebug: mainMod.godebug,
      ignore: mainMod.ignore,
    });
    const staged = new FileSet(new Map([...main].filter(([name]) => isStaged(name)) as Array<[string, IFile]>));
    return FileSet.unionAll(
      staged,
      ...sorted.map(module => module.mountedAt(`vendor/${module.packageName!}`)),
      new FileSet(
        new Map<string, IFile>([
          ["go.mod", MemoryFile.from(goMod)],
          ["vendor/modules.txt", MemoryFile.from(writeModulesTxt(vendored))],
        ])
      )
    );
  });
}

/**
 * Read the directories of `module` holding a main package: those with a
 * non-test `.go` file declaring `package main`, but for one excluded from
 * every build (`//go:build ignore`, or `// +build ignore`) and one its
 * go.mod's `ignore` paths leave out ({@link isIgnored}).
 */
export function mainPackagesOf(module: PackageFileSet): Computable<string[]> {
  const dirs = new Set(packageDirectoriesOf([...module].map(([name]) => name)));
  const candidates = [...module]
    .map(([name]) => name)
    .filter(name => name.endsWith(".go") && !name.endsWith("_test.go"))
    .filter(name => dirs.has(directoryOf(name)));
  return goModOf(module).then(goMod => {
    const kept = candidates.filter(name => !isIgnored(directoryOf(name), goMod.ignore));
    return Computable.forAll(
      kept.map(name => module.readFile(name)),
      (...texts: string[]) => [...new Set(kept.filter((_, i) => isMainPackage(texts[i])).map(directoryOf))].sort()
    );
  });
}

/** @return the directory of the file `name` within its module, `""` for its root. */
function directoryOf(name: string): string {
  return path.posix.dirname(name) === "." ? "" : path.posix.dirname(name);
}

/**
 * @return true if `dir`, a directory of a module (`""` for its root), is left
 * out of `./...` by one of `ignore`, its go.mod's `ignore` paths, as Go reads
 * them, otherwise false: a path starting `./` names that directory of the
 * module and everything under it; any other path names every directory at
 * that path, at any depth, and everything under it.
 */
export function isIgnored(dir: string, ignore: readonly string[]): boolean {
  const within = (prefix: string): boolean => dir === prefix || dir.startsWith(`${prefix}/`);
  return ignore.some(entry => {
    const pattern = entry.replace(/\/+$/, "");
    if (pattern.startsWith("./")) {
      return within(path.posix.normalize(pattern));
    }
    const parts = dir.split("/");
    const wanted = pattern.split("/");
    return parts.some((_, start) => wanted.every((part, i) => parts[start + i] === part));
  });
}

/** @return true if a Go source file's package clause is `package main` and no build constraint excludes it from every build, otherwise false. */
function isMainPackage(text: string): boolean {
  if (/^\/\/(?:go:build|\s*\+build)\s+ignore\b/m.test(text)) {
    return false;
  }
  const withoutComments = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  return /^\s*package\s+main\b/m.test(withoutComments);
}

/** @return the one module among `module`; throws where there is none or several. */
export function mainModuleOf(context: TargetContext, module: FileSet[]): PackageFileSet {
  const modules = module.filter((source): source is PackageFileSet => source instanceof PackageFileSet);
  if (modules.length !== 1 || modules.length !== module.length) {
    throw new FabrError(`${context.name}'s module must be one Go module, a go_module or a reference to one`).withHelp(
      "the module must be one go_module target or one module published to a proxy (`@go:<path>:<version>`)"
    );
  }
  return modules[0];
}
