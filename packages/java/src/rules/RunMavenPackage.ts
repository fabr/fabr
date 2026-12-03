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
 * The maven_package[run] rule: start the class the jar's manifest names
 * (`Main-Class`), with the package the target builds under `build` and every
 * package it requires on the classpath. A `jar_package` has its own rule,
 * which reads `main_class`.
 */

import { BUILD_OVERRIDE, defineRule, FabrError, PackageFileSet } from "@fabr-build/core";
import { manifestProgram } from "../JarPackage";
import { MAVEN_FORMAT } from "../MavenProtocol";

/** The `maven_package` rule, under `run`. */
export default defineRule({
  /* Require this package under `build`, in this target's `run` collection, so
   * what it requires is resolved for its runtime, permissively: a program is a
   * sealed install, so versions that conflict do not refuse it. */
  requirements(context) {
    return {
      run: { pkg: context.getPackageSelf(BUILD_OVERRIDE, MAVEN_FORMAT) },
      permissive: true,
    };
  },
  evaluateMaterialized(context, { pkg }) {
    const built = pkg.find((source): source is PackageFileSet => source instanceof PackageFileSet);
    if (!built) {
      throw new FabrError(`internal: ${context.name} did not build a package under build`);
    }
    return manifestProgram(context, built);
  },
});
