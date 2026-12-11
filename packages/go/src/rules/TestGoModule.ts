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
 * The go_module[test] rule: run the module's tests with `go test` over the
 * module as go_module[sources] makes it, with its `tests` and
 * `test_resources` laid in beside its sources, and every module it and its
 * `test_deps` reach, vendored, for the machine fabr runs on. `TEST_NAME_PATTERN` is `go test`'s `-run`. It
 * yields the CTRF report, and under `COVERAGE=on` the lcov report of the
 * module's own packages beside it; Go's own test-result cache, kept in fabr's store,
 * replays the results of each package nothing it reads has changed for.
 */

import * as path from "path";
import {
  BUILD_OVERRIDE,
  Computable,
  COVERAGE,
  COVERAGE_ON,
  defineRule,
  FabrError,
  FileSet,
  MemoryFile,
  PackageFileSet,
  secure,
  SOURCES_OVERRIDE,
  HOST,
  TargetContext,
  TEST_NAME_PATTERN,
  TREE_MOUNT,
} from "@fabr-build/core";
import { GO_FORMAT } from "../GoProtocol";
import { mainModuleRequirements } from "../MainModule";
import { COVERAGE_PROFILE_FILE, COVERAGE_SOURCES_FILE, createGoTestAction, tagFlags } from "../GoBuildAction";
import { goTargetEnvironment } from "../GoToolchain";
import { mainModuleOf, vendoredTree } from "../Vendor";

/**
 * @return the table a coverage profile's files are named through, as JSON:
 * each of `module`'s Go sources but its tests, by the name the profile gives
 * it (`<module path>/<file>`), mapped to its source path; a file with none is
 * left out.
 */
function coverageSources(module: PackageFileSet): string {
  const entries = [...module]
    .map(([name]) => name)
    .filter(name => name.endsWith(".go") && !name.endsWith("_test.go"))
    .flatMap((name): Array<[string, string]> => {
      const source = module.sourcePathOf(name);
      return source === undefined ? [] : [[`${module.packageName!}/${name}`, source]];
    })
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return JSON.stringify(Object.fromEntries(entries));
}

/** @return the modules among `testDeps`; throws where it holds anything else. */
function testModulesOf(context: TargetContext, testDeps: readonly FileSet[]): PackageFileSet[] {
  const modules = testDeps.filter((source): source is PackageFileSet => source instanceof PackageFileSet);
  if (modules.length !== testDeps.length) {
    throw new FabrError(`${context.name}'s test_deps must be Go modules`).withHelp("files the tests read go in `test_resources`");
  }
  return modules;
}

/** The `go_module` rule, under `test`. */
export default defineRule({
  requirements(context) {
    return Computable.forAll(
      [
        mainModuleRequirements(context, context.getPackageSelf(SOURCES_OVERRIDE, GO_FORMAT)),
        context.getPackageProperty("test_deps", SOURCES_OVERRIDE, GO_FORMAT),
      ],
      (spec, test_deps) => ({
        ...spec,
        build: {
          ...spec.build,
          test_deps,
          tests: context.getFileProperty("tests", BUILD_OVERRIDE),
          test_resources: context.getFileProperty("test_resources", BUILD_OVERRIDE),
        },
      })
    );
  },
  evaluateMaterialized(context, { module, test_deps, tests, test_resources }) {
    const built = mainModuleOf(context, module);
    const testModules = testModulesOf(context, test_deps);
    return Computable.forAll(
      [
        context.getGlobalRunnable("GO"),
        context.getGlobalString(HOST),
        context.getGlobalString(TEST_NAME_PATTERN),
        context.getGlobalString(COVERAGE),
        context.getGlobalString("GO_TAGS"),
      ],
      (go, host, pattern, coverage, tags) => {
        const environment = goTargetEnvironment(host);
        const measured = coverage.equals(COVERAGE_ON);
        return Computable.forAll([vendoredTree(built, testModules), context.execution.buildCache.ensureTree(go)], vendored => {
          const tree = FileSet.unionAll(vendored, ...tests, ...test_resources);
          const selection = pattern.length === 0 ? [] : [secure`-run=${pattern}`];
          const measuring = measured ? ["-covermode=count", `-coverprofile=${COVERAGE_PROFILE_FILE}`] : [];
          const argv = go.toCommandLine(
            [
              "test",
              "-json",
              "-trimpath",
              "-buildvcs=false",
              ...tagFlags(tags.toUnmaskedString()),
              ...selection,
              ...measuring,
              "./...",
            ],
            {
              base: path.posix.join(TREE_MOUNT, go.toManifestHash()),
            }
          );
          const files = measured
            ? FileSet.unionAll(tree, new FileSet(new Map([[COVERAGE_SOURCES_FILE, MemoryFile.from(coverageSources(built))]])))
            : tree;
          return createGoTestAction(files, argv, environment, measured);
        });
      }
    );
  },
});
