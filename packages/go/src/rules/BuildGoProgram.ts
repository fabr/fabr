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
 * for (`buildTypeFlags`). It yields the binary, named as the target is (its
 * last part).
 */

import * as path from "path";
import {
  Computable,
  defineRule,
  FabrError,
  PackageFileSet,
  PackageSources,
  SOURCES_OVERRIDE,
  TARGET,
  TargetContext,
  TREE_MOUNT,
} from "@fabr-build/core";
import { buildTypeFlags, createGoBuildAction } from "../GoBuildAction";
import { goTargetEnvironment } from "../GoToolchain";
import { GO_FORMAT } from "../GoProtocol";
import { mainModuleRequirements, namedModule } from "../MainModule";
import { mainModuleOf, mainPackagesOf, vendoredTree } from "../Vendor";

/** Where the step's `go build` writes the binary. */
const BINARY_DIR = ".fabr-bin";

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
      ],
      (go, target, buildType, main) => {
        const built = mainModuleOf(context, module);
        const environment = goTargetEnvironment(target);
        const mainPackage = packagePathOf(context, main?.toString().toUnmaskedString() ?? ".");
        const windows = environment.some(([name, value]) => name === "GOOS" && value === "windows");
        const binary = `${path.posix.basename(context.name)}${windows ? ".exe" : ""}`;
        return Computable.forAll(
          [vendoredTree(built), mainPackagesOf(built), context.execution.buildCache.ensureTree(go)],
          (files, mains) => {
            checkMainPackage(context, built, mainPackage, mains);
            /* Written apart from the module's files, which may hold a directory of the binary's name. */
            const flags = buildTypeFlags(buildType.toUnmaskedString());
            const argv = go.toCommandLine(
              ["build", "-trimpath", "-buildvcs=false", ...flags, "-o", `${BINARY_DIR}/${binary}`, mainPackage],
              {
                base: path.posix.join(TREE_MOUNT, go.toManifestHash()),
              }
            );
            return createGoBuildAction(files, argv, environment, `${BINARY_DIR}:${binary}`);
          }
        );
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

/** Check that `main`, a `go build` package argument, names one of `mains`, the
 * directories of `module` holding a main package. Throws where it does not. */
function checkMainPackage(context: TargetContext, module: PackageFileSet, main: string, mains: readonly string[]): void {
  const dir = main === "." ? "" : main.substring("./".length);
  if (mains.includes(dir)) {
    return;
  }
  const shown = (each: string): string => (each === "" ? "the module's root" : each);
  throw new FabrError(`${module.packageName} has no main package in ${shown(dir)}, which ${context.name} builds`).withHelp(
    mains.length === 0
      ? `${module.packageName} has no main package to build`
      : `its main packages are in ${mains.map(shown).join(", ")}`
  );
}
