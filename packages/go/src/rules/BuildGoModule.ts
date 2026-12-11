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
 * `BUILD_TYPE` asks for and the build tags `GO_TAGS` names (`buildFlags`).
 * It yields each main package's binary at the package's directory
 * (`cmd/stringer`), the root package's at its program name; a module with no
 * main package builds to nothing.
 */

import * as path from "path";
import { Computable, defineRule, SOURCES_OVERRIDE, TARGET, TREE_MOUNT } from "@fabr-build/core";
import { buildFlags, createGoBuildAction } from "../GoBuildAction";
import { GO_FORMAT } from "../GoProtocol";
import { mainModuleRequirements } from "../MainModule";
import { goTargetEnvironment } from "../GoToolchain";
import { mainModuleOf, vendoredTree } from "../Vendor";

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
      [
        context.getGlobalRunnable("GO"),
        context.getGlobalString(TARGET),
        context.getGlobalString("BUILD_TYPE"),
        context.getGlobalString("GO_TAGS"),
      ],
      (go, target, buildType, tags) =>
        Computable.forAll([vendoredTree(built), context.execution.buildCache.ensureTree(go)], files => {
          const flags = buildFlags(buildType.toUnmaskedString(), tags.toUnmaskedString());
          const argv = go.toCommandLine([], { base: path.posix.join(TREE_MOUNT, go.toManifestHash()) });
          return createGoBuildAction(files, argv, flags, goTargetEnvironment(target), built.packageName!);
        })
    );
  },
});
