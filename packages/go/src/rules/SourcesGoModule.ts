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
 * The go_module[sources] rule: the module as a source package, which is what
 * a Go module is to whatever builds with it: the sources and the go.mod the
 * target writes for them: the module path (the target's name), the language
 * version its `go<version>` flag states, a requirement for each module
 * among its `deps`, read under `sources` too, and the `godebug` settings its
 * `GODEBUG` flags state. What `tests` and `test_resources` hold is left out;
 * go_module[test] lays it in.
 */

import {
  BUILD_OVERRIDE,
  Computable,
  declaredRequirement,
  defineRule,
  Dependency,
  FabrError,
  FileSet,
  Flag,
  isBuildVersion,
  isPackage,
  MemoryFile,
  PackageFileSet,
  TargetContext,
} from "@fabr-build/core";
import { IGoModReplacement, IGoModRequirement, prunesModuleGraph, writeGoMod } from "../GoMod";
import { GO_FORMAT } from "../GoProtocol";
import { languageVersion } from "../MainModule";
import { MODULE_FILES, UNVERSIONED } from "../Vendor";

/** The `go_module` rule, under `sources`. */
export default defineRule({
  requirements(context) {
    return context.getPackageProperty("deps", undefined, GO_FORMAT).then(dependencies => ({
      build: {
        srcs: context.getFileProperty("srcs", BUILD_OVERRIDE),
        tests: context.getFileProperty("tests", BUILD_OVERRIDE),
        test_resources: context.getFileProperty("test_resources", BUILD_OVERRIDE),
        dependencies,
      },
      result: { package: context.name, format: GO_FORMAT },
      intransitive: prunesModuleGraph(languageVersion(dependencies.sources)),
    }));
  },
  evaluateResolved(context, requirements) {
    const entries = requirements.resolved.entries.get("dependencies") ?? [];
    const flags = entries.map(({ source }) => source).filter((dep): dep is Flag => dep instanceof Flag);
    /* Each module among the deps, as the edge to it: carried as its
     * reference, for whatever builds the module to resolve. */
    const dependencies = entries.flatMap(({ source, reference }): Dependency[] =>
      reference !== undefined && isPackage(source) ? [{ reference, package: source }] : []
    );
    return Computable.forAll(
      [requirements.materialize("srcs"), requirements.materialize("tests"), requirements.materialize("test_resources")],
      (srcs, tests, testResources) =>
        goModOf(context, dependencies, languageVersion(flags), godebugSettings(context, flags)).then(goMod => {
          const testOnly = new Set([...tests, ...testResources].flatMap(set => [...set].map(([name]) => name)));
          const files = FileSet.unionAll(...srcs).remap(name => (MODULE_FILES.has(name) || testOnly.has(name) ? undefined : name));
          return new PackageFileSet(
            FileSet.unionAll(files, new FileSet(new Map([["go.mod", MemoryFile.from(goMod)]]))),
            context.name,
            undefined,
            dependencies.map(({ reference }) => ({ reference }))
          );
        })
    );
  },
});

/** The `GODEBUG` flags: `go/<setting>` sets it to 1, `go/no-<setting>` to 0. */
const GODEBUG_FLAG = /^go\/(no-)?(\w+)$/;

/** @return the `godebug` settings the `GODEBUG` flags among `flags` state, `<key>=<value>`, by key. Throws where a setting is both turned on and off. */
function godebugSettings(context: TargetContext, flags: readonly Flag[]): string[] {
  const settings = new Map<string, string>();
  for (const flag of flags) {
    const match = GODEBUG_FLAG.exec(flag.name);
    if (match === null) {
      continue;
    }
    const [, off, key] = match;
    const value = off === undefined ? "1" : "0";
    if (settings.get(key) === (off === undefined ? "0" : "1")) {
      throw new FabrError(`${context.name}'s deps set the GODEBUG setting ${key} both on and off`).withHelp(
        `keep one of go/${key} and go/no-${key}`
      );
    }
    settings.set(key, value);
  }
  return [...settings.keys()].sort().map(key => `${key}=${settings.get(key)!}`);
}

/**
 * Write the module's go.mod: its path, its language version where one is
 * stated, each dependency's declared requirement (a build in the project at
 * {@link UNVERSIONED}), and its `godebug` settings. A requirement renamed
 * (`@go:example.com/fork:v1.0.0 -> example.com/x`) is required under its new
 * path and replaced by the module it names, as `replace` writes it.
 */
function goModOf(
  context: TargetContext,
  dependencies: readonly Dependency[],
  go: string | undefined,
  godebug: readonly string[]
): Computable<string> {
  return Computable.forAll(
    dependencies.map(dependency => declaredRequirement(dependency)),
    (...declared) => {
      const require: IGoModRequirement[] = [];
      const replace: IGoModReplacement[] = [];
      declared.forEach((requirement, i) => {
        const name = requirement?.name ?? dependencies[i].package?.packageName;
        if (name === undefined) {
          throw new FabrError(`${context.name} requires something that is not a Go module`);
        }
        const stated = requirement?.versionConstraint;
        const version = stated === undefined || [stated].some(isBuildVersion) ? UNVERSIONED : stated.replace(/^=/, "");
        const path = requirement?.renameTo ?? name;
        require.push({ path, version });
        if (path !== name && version !== UNVERSIONED) {
          replace.push({ path, by: { path: name, version } });
        }
      });
      const byPath = <T extends { path: string }>(a: T, b: T): number => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
      return writeGoMod({
        module: context.name,
        ...(go === undefined ? {} : { go }),
        require: require.sort(byPath),
        replace: replace.sort(byPath),
        godebug,
      });
    }
  );
}
