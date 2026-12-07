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
 * The go_module[build] rule: build the module as the main module, with `GO`,
 * for the target platform: every package compiled, at the versions the
 * module's own requirements select, over the module and every module it
 * reaches, each read as its sources, in vendor mode, with the flags
 * `BUILD_TYPE` asks for (`buildTypeFlags`). It yields each main package's
 * binary at the package's directory (`cmd/stringer`), the root package's at
 * its program name; a module with no main package builds to nothing.
 */

import * as path from "path";
import { Computable, defineRule, FabrError, FileSet, SOURCES_OVERRIDE, TARGET, TREE_MOUNT } from "@fabr-build/core";
import { buildTypeFlags, createGoBuildAction } from "../GoBuildAction";
import { GO_FORMAT, programName } from "../GoProtocol";
import { mainModuleRequirements } from "../MainModule";
import { goTargetEnvironment } from "../GoToolchain";
import { mainModuleOf, mainPackagesOf, vendoredTree } from "../Vendor";

/** Where the step's `go build` writes the binaries, each named by its program name. */
const BINARY_DIR = ".fabr-bin";

/** The `go_module` rule, under `build`. */
export default defineRule({
  requirements(context) {
    return mainModuleRequirements(context, context.getPackageSelf(SOURCES_OVERRIDE, GO_FORMAT)).then(spec => ({
      ...spec,
      result: "files" as const,
    }));
  },
  evaluateMaterialized(context, { module }) {
    const built = mainModuleOf(context, module);
    return Computable.forAll(
      [context.getGlobalRunnable("GO"), context.getGlobalString(TARGET), context.getGlobalString("BUILD_TYPE"), mainPackagesOf(built)],
      (go, target, buildType, mains) => {
        const environment = goTargetEnvironment(target);
        const windows = environment.some(([name, value]) => name === "GOOS" && value === "windows");
        const suffix = windows ? ".exe" : "";
        /* `go build -o <dir>/` names each binary by its program name. */
        const named = new Map<string, string>();
        for (const dir of mains) {
          const binary = `${programName(built.packageName!, dir === "" ? "." : dir)}${suffix}`;
          const other = named.get(binary);
          if (other !== undefined) {
            throw new FabrError(
              `${context.name}'s main packages ${other || "(the root)"} and ${dir || "(the root)"} both build a binary named ${binary}`
            ).withHelp("build one of them with a go_program, whose binary is named as the target is");
          }
          named.set(binary, dir === "" ? binary : `${dir}${suffix}`);
        }
        return Computable.forAll([vendoredTree(built), context.execution.buildCache.ensureTree(go)], files => {
          const flags = buildTypeFlags(buildType.toUnmaskedString());
          /* With no main package `-o` is refused: the build then only compiles, and yields no binary. */
          const output = mains.length === 0 ? [] : ["-o", `${BINARY_DIR}/`];
          const argv = go.toCommandLine(["build", "-trimpath", "-buildvcs=false", ...flags, ...output, "./..."], {
            base: path.posix.join(TREE_MOUNT, go.toManifestHash()),
          });
          return createGoBuildAction(files, argv, environment, `${BINARY_DIR}:*`).withReshape((binaries: FileSet): FileSet =>
            binaries.remap(name => named.get(name))
          );
        });
      }
    );
  },
});
