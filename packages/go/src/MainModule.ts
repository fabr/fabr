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
 * A Go build's main module: what its build requires, and whether its
 * resolution is intransitive, as its go.mod's `go` line says.
 */

import {
  Computable,
  FabrError,
  Flag,
  PackageSources,
  Reference,
  ResolvableRef,
  ResolvedNode,
  ResolvedRequirements,
  SOURCES_OVERRIDE,
  SourceRef,
  TargetContext,
  TargetRef,
  Unbuilt,
} from "@fabr-build/core";
import { prunesModuleGraph } from "./GoMod";
import { parseGoModuleVersion } from "./GoModuleVersion";
import { GO_FORMAT } from "./GoProtocol";

/**
 * @return the one module a `go_program`'s `srcs` names, read under `sources`,
 * or undefined where `srcs` holds files alone: the program's own sources.
 * Rejects where `srcs` names more than one thing that is not a file, or such a
 * thing beside files.
 */
export function namedModule(context: TargetContext): Computable<PackageSources | undefined> {
  return context.getPackageProperty("srcs", SOURCES_OVERRIDE, GO_FORMAT).then(srcs => {
    const references = srcs.sources.filter(source => source instanceof Reference && source.whole);
    if (references.length === 0) {
      return undefined;
    }
    if (references.length > 1 || srcs.sources.length > 1) {
      throw new FabrError(`${context.name}'s srcs must be one module or the program's own Go sources, not both`).withHelp(
        "write `srcs = <go_module target>;`, `srcs = @go:<path>:<version>;`, or the program's sources and their modules in `deps`"
      );
    }
    return srcs;
  });
}

/**
 * @return the requirements of a build of `module`, read under `sources`, as
 * the main module: `module` with the target's own `deps`, read under
 * `sources` too, so a version they force with `!` holds throughout the
 * build, resolved intransitively where the main module's go.mod is at Go 1.17
 * or later ({@link prunesModuleGraph}), as Go prunes its module graph.
 */
export function mainModuleRequirements(
  context: TargetContext,
  module: Computable<PackageSources>
): Computable<{ build: { module: PackageSources; deps: PackageSources }; intransitive: boolean }> {
  return Computable.forAll([module, context.getPackageProperty("deps", SOURCES_OVERRIDE, GO_FORMAT)], (main, deps) =>
    prunesGraphOf(main).then(intransitive => ({ build: { module: main, deps }, intransitive }))
  );
}

/**
 * @return true if the go.mod of the one module among `main` has a pruned
 * module graph: a `go_module`'s by its `go<version>` flag, a published
 * version's as its reader reads it; otherwise false.
 */
function prunesGraphOf(main: PackageSources): Computable<boolean> {
  return main.sources.length === 1 ? prunesSourceGraph(main.sources[0]) : Computable.resolve(false);
}

/** @return {@link prunesGraphOf} the module `source` is. */
function prunesSourceGraph(source: SourceRef | Unbuilt): Computable<boolean> {
  if (source instanceof ResolvableRef) {
    return listsEveryModule(source);
  }
  if (source instanceof TargetRef) {
    return source.nodes().then(nodes => (nodes.length === 1 ? prunesSourceGraph(nodes[0]) : false));
  }
  return source instanceof ResolvedNode ? prunesNodeGraph(source) : Computable.resolve(false);
}

/** @return {@link prunesGraphOf} the module `node` is: a target's by the flags its requirements hold, a selection's by its reader. */
function prunesNodeGraph(node: ResolvedNode): Computable<boolean> {
  const { requirements, selection } = node.content;
  if (requirements instanceof ResolvedRequirements) {
    const flags = (requirements.entries.get("dependencies") ?? []).map(({ source }) => source);
    return Computable.resolve(prunesModuleGraph(languageVersion(flags)));
  }
  return selection === undefined ? Computable.resolve(false) : listsEveryModule(selection);
}

/** @return true if the go.mod of the version `ref` names, read by its reader, lists every module its packages need, otherwise false. */
function listsEveryModule(ref: ResolvableRef): Computable<boolean> {
  const version = ref.versionConstraint?.replace(/^=/, "");
  const listsEvery = ref.source.listsEveryRequirement?.bind(ref.source);
  return version === undefined || listsEvery === undefined || ref.source.format !== GO_FORMAT
    ? Computable.resolve(false)
    : listsEvery(ref.name, parseGoModuleVersion(version));
}

/** The `go<version>` flags stating the language version a module is written for. */
const LANGUAGE_FLAG = /^go(\d+\.\d+)$/;

/** @return the language version the `go<version>` flags among `sources` state, the latest where there are several, or undefined where none does. */
export function languageVersion(sources: readonly unknown[]): string | undefined {
  const versions = sources
    .filter((source): source is Flag => source instanceof Flag)
    .map(flag => LANGUAGE_FLAG.exec(flag.name)?.[1])
    .filter((version): version is string => version !== undefined);
  return versions.sort((a, b) => {
    const [aMajor, aMinor] = a.split(".").map(Number);
    const [bMajor, bMinor] = b.split(".").map(Number);
    return aMajor - bMajor || aMinor - bMinor;
  })[versions.length - 1];
}
