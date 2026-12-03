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
 * The maven_package[build] rule: the Maven package named as the target whose
 * files are `srcs` (its jar, and its POM where it has one). It requires the
 * packages written in `deps`, `provided_deps`, `optional_provided_deps`,
 * `compile_api_deps` and `runtime_deps`; its POM's own dependencies are not
 * read. Its version is its POM's, or none.
 */

import { Computable, defineRule, FabrError, FileSet, IFile } from "@fabr-build/core";
import { packageWithEdges } from "../JarPackage";
import { MAVEN_FORMAT } from "../MavenProtocol";
import { pomVersion } from "../Pom";

/** The `maven_package` rule, under `build`. */
export default defineRule({
  /* `runtime` is passed on to a consumer's `run` collection alone, so it is
   * resolved on the `run` side. */
  requirements(context) {
    return {
      build: {
        srcs: context.getFileProperty("srcs"),
        dependencies: context.getPackageProperty("deps", undefined, MAVEN_FORMAT),
        provided: context.getPackageProperty("provided_deps", undefined, MAVEN_FORMAT),
        optional_provided: context.getPackageProperty("optional_provided_deps", undefined, MAVEN_FORMAT),
        compile: context.getPackageProperty("compile_api_deps", undefined, MAVEN_FORMAT),
      },
      run: {
        runtime: context.getPackageProperty("runtime_deps", undefined, MAVEN_FORMAT),
      },
      result: { package: context.name, format: MAVEN_FORMAT },
    };
  },
  evaluateResolved(context, requirements) {
    return Computable.forAll(
      [
        requirements.materialize("srcs"),
        requirements.packages("dependencies"),
        requirements.packages("provided"),
        requirements.packages("optional_provided"),
        requirements.packages("compile"),
        requirements.packages("runtime"),
      ],
      (srcs, dependencies, provided, optional_provided, compile, runtime) => {
        const files = FileSet.unionAll(...srcs);
        return getVersion(context.name, files).then(version =>
          packageWithEdges(context, files, version, { dependencies, provided, optional_provided, compile, runtime })
        );
      }
    );
  },
});

/** Get the version declared by the POM among `files`, the files of the
 * package `name`, or undefined where there is no POM or it declares none.
 * Rejects where there are several POMs. */
function getVersion(name: string, files: FileSet): Computable<string | undefined> {
  const poms = [...files].filter(([file]) => file.endsWith(".pom"));
  if (poms.length > 1) {
    return Computable.reject(
      new FabrError(`'${name}' has several POMs: ${poms.map(([file]) => `'${file}'`).join(", ")}`).withHelp(
        "a Maven package's files hold one POM, which gives its version"
      )
    );
  }
  const [pom]: Array<[string, IFile]> = poms;
  return pom === undefined
    ? Computable.resolve(undefined)
    : pom[1].readString().then(text => pomVersion(text, pom[1].getDisplayName()));
}
