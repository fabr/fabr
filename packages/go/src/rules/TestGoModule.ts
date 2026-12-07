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
 * module as go_module[sources] makes it and every module it reaches, vendored,
 * for the machine fabr runs on. `TEST_NAME_PATTERN` is `go test`'s `-run`. It
 * yields the CTRF report, and under `COVERAGE=on` the lcov report of the
 * module's own packages beside it; Go's own test-result cache, kept in fabr's store,
 * replays the results of each package nothing it reads has changed for.
 */

import * as path from "path";
import {
  Computable,
  COVERAGE,
  COVERAGE_ON,
  defineRule,
  FileSet,
  MemoryFile,
  PackageFileSet,
  secure,
  SOURCES_OVERRIDE,
  HOST,
  TEST_NAME_PATTERN,
  TREE_MOUNT,
} from "@fabr-build/core";
import { GO_FORMAT } from "../GoProtocol";
import { mainModuleRequirements } from "../MainModule";
import { COVERAGE_PROFILE_FILE, COVERAGE_SOURCES_FILE, createGoTestAction } from "../GoBuildAction";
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

/** The `go_module` rule, under `test`. */
export default defineRule({
  requirements(context) {
    return mainModuleRequirements(context, context.getPackageSelf(SOURCES_OVERRIDE, GO_FORMAT));
  },
  evaluateMaterialized(context, { module }) {
    const built = mainModuleOf(context, module);
    return Computable.forAll(
      [
        context.getGlobalRunnable("GO"),
        context.getGlobalString(HOST),
        context.getGlobalString(TEST_NAME_PATTERN),
        context.getGlobalString(COVERAGE),
      ],
      (go, host, pattern, coverage) => {
        const environment = goTargetEnvironment(host);
        const measured = coverage.equals(COVERAGE_ON);
        return Computable.forAll([vendoredTree(built), context.execution.buildCache.ensureTree(go)], tree => {
          const selection = pattern.length === 0 ? [] : [secure`-run=${pattern}`];
          const measuring = measured ? ["-covermode=count", `-coverprofile=${COVERAGE_PROFILE_FILE}`] : [];
          const argv = go.toCommandLine(["test", "-json", "-trimpath", "-buildvcs=false", ...selection, ...measuring, "./..."], {
            base: path.posix.join(TREE_MOUNT, go.toManifestHash()),
          });
          const files = measured
            ? FileSet.unionAll(tree, new FileSet(new Map([[COVERAGE_SOURCES_FILE, MemoryFile.from(coverageSources(built))]])))
            : tree;
          return createGoTestAction(files, argv, environment, measured);
        });
      }
    );
  },
});
