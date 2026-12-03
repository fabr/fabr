/*
 * Copyright (c) 2022 Nathan Keynes <nkeynes@deadcoderemoval.net>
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
 * The npm_package[build] rule: the npm package named as the target whose
 * files are `srcs`, named from the package's root. It requires the packages
 * written in `deps`, `provided_deps` and `optional_provided_deps`, the latter
 * two as provided; its manifest's own requirements are not read. Its version
 * is `version`, or else its manifest's, or none.
 */

import {
  Computable,
  defineRule,
  FileSet,
  PackageSources,
  readJsonFile,
  ResolutionSpec,
  SourceRef,
  TargetContext,
  toJsonObject,
} from "@fabr-build/core";
import { packageOf } from "../JSPackage";
import { assertPackageVersion, NPM_FORMAT } from "../NPMProtocol";

/** The requirements of an npm package's build. */
type PackageRequirements = {
  srcs: Computable<SourceRef[]>;
  dependencies: Computable<PackageSources>;
  provided: Computable<PackageSources>;
  optional_provided: Computable<PackageSources>;
};

/** The `npm_package` rule, under `build`. */
export default defineRule({
  /**
   * State the package's files and what it passes on as one collection.
   * Rejects where `version` is not a valid npm version.
   */
  requirements(context: TargetContext): Computable<ResolutionSpec<PackageRequirements>> {
    return context.getProperty("version").then(version => {
      const written = version?.toString().toUnmaskedString();
      assertPackageVersion(written);
      return {
        build: {
          srcs: context.getFileProperty("srcs"),
          dependencies: context.getPackageProperty("deps", undefined, NPM_FORMAT),
          provided: context.getPackageProperty("provided_deps", undefined, NPM_FORMAT),
          optional_provided: context.getPackageProperty("optional_provided_deps", undefined, NPM_FORMAT),
        },
        result: { package: context.name, format: NPM_FORMAT, ...(written === undefined ? {} : { version: written }) },
      };
    });
  },
  evaluateResolved(context, requirements) {
    return Computable.forAll(
      [
        requirements.materialize("srcs"),
        requirements.packages("dependencies"),
        requirements.packages("provided"),
        requirements.packages("optional_provided"),
        context.getProperty("version"),
      ],
      (srcs, dependencies, provided, optional_provided, version) => {
        const files = FileSet.unionAll(...srcs);
        return getVersion(files, version?.toString().toUnmaskedString()).then(found =>
          packageOf(context, files, found, { dependencies, provided, optional_provided })
        );
      }
    );
  },
});

/** Get the version of the package whose files are `files`: `written`, or else
 * the version its `package.json` declares, or undefined where it declares none.
 * Rejects where the declared version is not a valid npm version. */
function getVersion(files: FileSet, written: string | undefined): Computable<string | undefined> {
  const manifest = files.getFile("package.json");
  if (written !== undefined || manifest === undefined) {
    return Computable.resolve(written);
  }
  return readJsonFile(manifest, toJsonObject).then(({ version }) => {
    if (version === undefined) {
      return undefined;
    }
    const text = String(version);
    assertPackageVersion(text);
    return text;
  });
}
