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
 * The go_program[build] rule: build the main package `main` of its module
 * ({@link programModule}) with `GO`, for the target platform, over the module
 * and every module it reaches,
 * each read as its sources, in vendor mode, with the flags `BUILD_TYPE` asks
 * for and the build tags `GO_TAGS` names (`buildFlags`). It yields the
 * binary, named as the target is (its last part).
 */

import * as path from "path";
import {
  Computable,
  defineRule,
  FabrError,
  PackageSources,
  SOURCES_OVERRIDE,
  TARGET,
  TargetContext,
  TREE_MOUNT,
} from "@fabr-build/core";
import { buildFlags, createGoBuildAction } from "../GoBuildAction";
import { goTargetEnvironment } from "../GoToolchain";
import { GO_FORMAT } from "../GoProtocol";
import { mainModuleRequirements, namedModule } from "../MainModule";
import { mainModuleOf, vendoredTree } from "../Vendor";

/** The `go_program` rule, under `build`. */
export default defineRule({
  requirements(context) {
    return mainModuleRequirements(context, programModule(context)).then(spec => ({
      ...spec,
      result: "files" as const,
    }));
  },
  evaluateMaterialized(context, { module }) {
    return Computable.forAll(
      [
        context.getGlobalRunnable("GO"),
        context.getGlobalString(TARGET),
        context.getGlobalString("BUILD_TYPE"),
        context.getProperty("main"),
        context.getGlobalString("GO_TAGS"),
      ],
      (go, target, buildType, main, tags) => {
        const built = mainModuleOf(context, module);
        const environment = goTargetEnvironment(target);
        const mainPackage = packagePathOf(context, main?.toString().toUnmaskedString() ?? ".");
        const windows = environment.some(([name, value]) => name === "GOOS" && value === "windows");
        const binary = `${path.posix.basename(context.name)}${windows ? ".exe" : ""}`;
        return Computable.forAll([vendoredTree(built), context.execution.buildCache.ensureTree(go)], files => {
          const flags = buildFlags(buildType.toUnmaskedString(), tags.toUnmaskedString());
          const argv = go.toCommandLine([], { base: path.posix.join(TREE_MOUNT, go.toManifestHash()) });
          return createGoBuildAction(files, argv, flags, environment, built.packageName!, { main: mainPackage, binary });
        });
      }
    );
  },
});

/**
 * @return the module the program is built from, read under `sources`: the one
 * module `srcs` names ({@link namedModule}), or the program itself, a module
 * of its own (go_program[sources]). Rejects where `srcs` names a module and
 * `deps` holds a flag, which only a module of the program's own takes.
 */
function programModule(context: TargetContext): Computable<PackageSources> {
  return namedModule(context).then(module => {
    if (module === undefined) {
      return context.getPackageSelf(SOURCES_OVERRIDE, GO_FORMAT);
    }
    return context.getFlags("deps").then(flags => {
      if (flags.length > 0) {
        throw new FabrError(
          `${context.name}'s deps hold ${flags.map(flag => flag.name).join(", ")}, which its module's own go.mod decides`
        ).withHelp("set the flags on the module, or give the program its own Go sources in srcs");
      }
      return module;
    });
  });
}

/** @return the `go build` argument naming the package in directory `main` of the main module (`.` for its root); throws where `main` leaves it. */
function packagePathOf(context: TargetContext, main: string): string {
  const normal = path.posix.normalize(main);
  if (path.posix.isAbsolute(normal) || normal === ".." || normal.startsWith("../")) {
    throw new FabrError(`${context.name}'s main, '${main}', is not a directory of its module`);
  }
  return normal === "." ? "." : `./${normal}`;
}
