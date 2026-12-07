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
 * `fabr_home`: the packages installed with fabr itself, found as node finds
 * them from fabr's own code, as plugins are. A reference names a package
 * by its full name (`@fabr-home:@fabr-build/sass-pnp-importer`); STD.fabr makes
 * its `@fabr-build` scope the `@fabr-build` namespace's fallback, so
 * `@fabr-build/<package>` resolves here unless the project declares the name.
 *
 * A reference resolves to the installed package's files (less its nested
 * `node_modules`), with, as its dependencies, the installed packages node would
 * load for it. No version is chosen.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { FILES_OPERATION } from "../model/Constraints";
import { publishesNothingFor } from "../resolver/PackageResolver";
import { Computable } from "../core/Computable";
import { FabrError, toError } from "../core/Errors";
import { FileSet, FileSource, IFile } from "../core/FileSet";
import { Name, NamePartKind } from "../core/Name";
import { IncompleteRef } from "../core/IncompleteRef";
import { PackageFileSet, PackageGraphBuilder, ResolvedNode } from "../core/PackageFileSet";
import { TargetRef, TargetSource } from "../core/TargetRef";
import { FABR_HOME_PROVENANCE, IFabrHomeOrigin } from "../model/Plugin";
import { DefaultNamespace } from "../core/DefaultNamespace";
import { compareText } from "../support/Functional";
import { isJsonObject, readJsonFile, toJsonObject } from "../support/Json";
import type { TargetContext } from "../context/index";
import { RepositoryImplementation, RepositoryRegistration } from "./Types";
import { toPosix } from "../support/Paths";

/** The operations an installed package is answered under: built against, run, and read for its files. */
const FABR_HOME_OPERATIONS = new Set(["build", "run", FILES_OPERATION]);

/** The directory lookups of the packages installed with fabr start from:
 *  fabr's own code, where the plugin loader starts too. */
export const INSTALLED_FROM = __dirname;

/** What an installed package's manifest says: its version, and the names it
 *  depends on. A name in both `dependencies` and `optionalDependencies` is
 *  optional, as npm reads it. */
interface IInstalledManifest {
  readonly version?: string;
  readonly required: string[];
  readonly optional: string[];
}

/** Read an installed package's `package.json`. Throws where `version` is not a string. */
function toInstalledManifest(json: unknown): IInstalledManifest {
  const manifest = toJsonObject(json);
  if (manifest.version !== undefined && typeof manifest.version !== "string") {
    throw new FabrError("'version' is not a string");
  }
  const names = (field: string): string[] => {
    const block = manifest[field];
    return isJsonObject(block) ? Object.keys(block) : [];
  };
  const optional = names("optionalDependencies");
  return { version: manifest.version, required: names("dependencies").filter(name => !optional.includes(name)), optional };
}

/**
 * Locate the directory of the package `name` installed where node would look
 * for it from `from`: the real path of the first `node_modules/<name>` holding a
 * `package.json`, from `from` up, or undefined if there is none. The package's
 * `exports` play no part: no module of it is resolved.
 */
function locate(name: string, from: string): string | undefined {
  for (let dir = path.resolve(from); ; dir = path.dirname(dir)) {
    if (path.basename(dir) !== "node_modules") {
      const candidate = path.join(dir, "node_modules", name);
      if (fs.existsSync(path.join(candidate, "package.json"))) {
        return fs.realpathSync(candidate);
      }
    }
    if (path.dirname(dir) === dir) {
      return undefined;
    }
  }
}

/** List the names of the packages installed in `scope`, in every
 *  `node_modules` node's search from `from` would look in. */
function installedIn(scope: string, from: string): string[] {
  const found = new Set<string>();
  for (let dir = path.resolve(from); ; dir = path.dirname(dir)) {
    if (path.basename(dir) !== "node_modules") {
      const scopeDir = path.join(dir, "node_modules", scope);
      const entries = fs.existsSync(scopeDir) ? fs.readdirSync(scopeDir) : [];
      for (const entry of entries) {
        if (fs.existsSync(path.join(scopeDir, entry, "package.json"))) {
          found.add(entry);
        }
      }
    }
    if (path.dirname(dir) === dir) {
      return [...found];
    }
  }
}

/** Read the package installed at `directory` through `files` (a source over
 *  absolute paths): its manifest, and its files less its `node_modules`. */
function readInstalled(files: FileSource, directory: string): Computable<{ manifest: IInstalledManifest; files: FileSet }> {
  /* `files` names a file by its path from its filesystem root (`/`, `C:\`). */
  const posixDirectory = toPosix(directory);
  const prefix = `${toPosix(path.relative(path.parse(directory).root, directory))}/`;
  const everything = new Name([
    { kind: NamePartKind.Literal, value: `${posixDirectory}/` },
    { kind: NamePartKind.Glob, value: "**" },
  ]);
  return Computable.forAll(
    [files.find(everything), files.get(path.join(directory, "package.json"))],
    (tree: FileSet, manifest: IFile | undefined) => {
      if (manifest === undefined) {
        throw new FabrError(`${directory} has no package.json`);
      }
      return readJsonFile(manifest, toInstalledManifest).then(read => ({
        manifest: read,
        files: tree.remap(name => {
          const own = name.startsWith(prefix) ? name.substring(prefix.length) : "node_modules";
          return own === "node_modules" || own.startsWith("node_modules/") ? undefined : own;
        }),
      }));
    }
  );
}

/**
 * Resolve the node of the installed package `name` at `directory`, keyed by
 * its files, with the node of every package it depends on wired as its
 * dependencies, each located as node locates it from the requiring package's
 * own directory. A dependency's edge is a reference by name to this
 * repository. Rejects where a required dependency is not installed; a missing
 * optional one is left out.
 */
function installedPackage(
  repository: FabrHomeRepository,
  files: FileSource,
  name: string,
  directory: string
): Computable<ResolvedNode> {
  const found = new Map<string, { name: string; version?: string; files: FileSet; deps: Array<[string, string]> }>();
  const started = new Set<string>();
  const visit = (pkgName: string, pkgDir: string): Computable<void> => {
    if (started.has(pkgDir)) {
      return Computable.resolve(undefined);
    }
    started.add(pkgDir);
    return readInstalled(files, pkgDir).then(({ manifest, files: own }) => {
      const deps: Array<[string, string]> = [];
      found.set(pkgDir, { name: pkgName, version: manifest.version, files: own, deps });
      for (const [dep, optional] of [
        ...manifest.required.map(dep => [dep, false] as const),
        ...manifest.optional.map(dep => [dep, true] as const),
      ]) {
        const depDir = locate(dep, pkgDir);
        if (depDir === undefined && !optional) {
          throw new FabrError(`${pkgName} requires ${dep}, which is not installed with fabr (looked from ${pkgDir})`);
        }
        if (depDir !== undefined && !deps.some(([held]) => held === dep)) {
          deps.push([dep, depDir]);
        }
      }
      return Computable.forAll(
        deps.map(([dep, depDir]) => visit(dep, depDir)),
        () => Computable.resolve(undefined)
      );
    });
  };
  return visit(name, directory).then(() => {
    const builder = new PackageGraphBuilder();
    const nodes = new Map<string, ResolvedNode>();
    for (const [pkgDir, pkg] of found) {
      const origin: IFabrHomeOrigin = { kind: FABR_HOME_PROVENANCE, directory: pkgDir };
      const own = new PackageFileSet(pkg.files, pkg.name, pkg.version, [], origin);
      nodes.set(
        pkgDir,
        builder.resolved({ key: own.toManifestHash(), files: () => Computable.resolve(own) }, pkg.name, pkg.version, origin)
      );
    }
    for (const [pkgDir, { deps }] of found) {
      builder.wire(
        nodes.get(pkgDir)!,
        deps.map(([dep, depDir]) => {
          const node = nodes.get(depDir)!;
          /* A reference by name to this repository, bound to the installed package. */
          return {
            reference: repository.targetRef(dep),
            package: node.packageName === dep ? node : node.withPackageName(dep),
          };
        })
      );
    }
    builder.seal();
    return Computable.resolve(nodes.get(directory)!);
  });
}

/**
 * The repository a `fabr_home` declaration is: a reference names an installed
 * package (`@fabr-build/sass-pnp-importer`), with an optional `:projection`
 * into it, as a target of this repository; a bare scope (`@fabr-build`) names
 * the scope, for a package name to go on from. An installed package's node is
 * the package as installed, the same under every operation, with the
 * installed packages node would load for it as its dependencies.
 */
export class FabrHomeRepository extends DefaultNamespace implements TargetSource {
  /** `files` is a source over absolute paths whose files are copied into the
   *  blob pool (the run's `installedFileSource`); packages are looked up as
   *  node looks them up from `resolveFrom`. */
  constructor(
    private readonly context: TargetContext,
    private readonly files: FileSource,
    private readonly resolveFrom: string = INSTALLED_FROM
  ) {
    super();
  }

  /** @return the reference to the installed package `name`. */
  public targetRef(name: string): TargetRef {
    return new TargetRef(this, name);
  }

  /** An installed package is not resolved, so a marker on it is refused. */
  protected override readonly unmarked = "installed with fabr";

  /** Look up the installed package `name` names (`@fabr-build/js`, a scope
   *  and the package written after a `/` or `:`, or an unscoped package), or
   *  the namespace of a bare scope (`@fabr-build`). */
  protected lookup(name: string): TargetRef | IncompleteRef | undefined {
    if (/^@[^/:]+$/.test(name)) {
      return new IncompleteRef(this, name);
    }
    const scoped = /^(@[^/:]+)[/:]([^/:]+)$/.exec(name);
    if (scoped !== null) {
      return this.targetRef(`${scoped[1]}/${scoped[2]}`);
    }
    return name.startsWith("@") || name.includes(":") ? undefined : this.targetRef(name);
  }

  /** Get the names of the packages installed in the scope `within`, found as
   *  {@link locate} finds each, in code-unit order; none under an operation it
   *  answers nothing for ({@link FABR_HOME_OPERATIONS}). Fabr's whole
   *  installation cannot be listed. */
  protected override getNames(within: string): string[] | Computable<string[]> {
    if (!FABR_HOME_OPERATIONS.has(this.context.operation)) {
      return [];
    }
    if (within === "") {
      return Computable.reject(
        new FabrError("fabr's whole installation cannot be listed").withHelp(
          "name a scope to list its packages, as in '@fabr-home:@fabr-build'"
        )
      );
    }
    try {
      return installedIn(within, this.resolveFrom).sort(compareText);
    } catch (err) {
      return Computable.reject(toError(err));
    }
  }

  /** Get the node of the installed package the target `name` is, read the
   *  first time it is asked for. Rejects where it is not installed. */
  public resolvedTarget(name: string): Computable<ResolvedNode> {
    const { operation } = this.context;
    if (!FABR_HOME_OPERATIONS.has(operation)) {
      return Computable.reject(publishesNothingFor(this.context, name, operation));
    }
    return this.context.resolvedTarget(`${this.context.name}:${name}`, () => {
      const directory = locate(name, this.resolveFrom);
      if (directory === undefined) {
        throw new FabrError(`${name} is not installed with fabr (looked from ${this.resolveFrom})`);
      }
      return installedPackage(this, this.files, name, directory);
    });
  }
}

/** @return the registration of the `fabr_home` repository type, looking packages up from fabr's own code. */
function fabrHomeRegistration(): RepositoryRegistration {
  return {
    type: "fabr_home",
    provider: (context: TargetContext) =>
      Computable.resolve(new FabrHomeRepository(context, context.execution.installedFileSource, INSTALLED_FROM)),
  };
}

/** The implementation STD.fabr's `repository` declaration names. */
export default { provider: fabrHomeRegistration().provider } satisfies RepositoryImplementation;
