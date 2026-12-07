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

import { Computable } from "../core/Computable";
import { FabrError } from "../core/Errors";
import { FileSet } from "../core/FileSet";
import type { FileSetRef } from "../core/FileSetRef";
import {
  Builds,
  Dependency,
  dependencyName,
  isPackage,
  NodeFields,
  PackageContent,
  PackageFileSet,
  ResolvedNode,
} from "../core/PackageFileSet";

import { SourceRef } from "../core/Namespace";
import { TargetRef } from "../core/TargetRef";
import { BUILD_OPERATION, FILES_OPERATION, shownConstraints } from "../model/Constraints";
import { ITargetOrigin, TARGET_PROVENANCE } from "../model/Target";
import {
  COMPILE_KEY,
  DEPENDENCIES_KEY,
  EXTENDS_KEY,
  OPTIONAL_PROVIDED_KEY,
  PROVIDED_KEY,
  ResolvedRequirements,
  RUNTIME_KEY,
} from "./Collection";
import { NameLabel } from "../model/Errors";
import type { TargetContext } from "./TargetContext";

/** A target's context, with the name that tells its build apart from every other. */
export type NodeContext = TargetContext & { readonly scopedName: string };

/** What a target passes on to whatever requires it. */
export type Stated = Pick<NodeFields, "version" | "dependencies">;

/**
 * Get what a target passes on to whatever requires it, from its requirements:
 * where its `extends` (`made`) is one package, that package's version and
 * requirements; otherwise the edges `edgesOf` gives for its `dependencies`,
 * `provided`, `optional_provided`, `runtime` and `compile`, the second and
 * third named provided, the last two passed on to the `run` and the `build`
 * collection alone.
 */
export function passedOn(made: ReadonlyArray<unknown>, edgesOf: (name: string) => Dependency[]): Stated {
  const [only, ...others] = made;
  if (others.length === 0 && isPackage(only)) {
    return { version: only.version, dependencies: only.dependencies };
  }
  const provided = edgesOf(PROVIDED_KEY);
  const optional = edgesOf(OPTIONAL_PROVIDED_KEY);
  const runtime = edgesOf(RUNTIME_KEY);
  const compile = edgesOf(COMPILE_KEY);
  const marked = (deps: Dependency[], mark: Pick<Dependency, "provided" | "usage">): Dependency[] =>
    deps.map(dep => ({ ...dep, ...mark }));
  return {
    dependencies: [
      ...edgesOf(DEPENDENCIES_KEY),
      ...marked(provided, { provided: "expected" }),
      ...marked(optional, { provided: "optional" }),
      ...marked(runtime, { usage: "run" }),
      ...marked(compile, { usage: "build" }),
    ],
  };
}

/**
 * @return what a target whose rule declares nothing builds, where it is made
 * from `made` (its `extends`): from exactly one package, a package named
 * `name` in that package's format, as {@link passedOn} passes on its version
 * and requirements; otherwise undefined, known when it is built.
 */
function madeFrom(name: string, made: ReadonlyArray<unknown>): Builds | undefined {
  const [only, ...others] = made;
  if (others.length > 0 || !isPackage(only)) {
    return undefined;
  }
  const format = only instanceof ResolvedNode ? only.format : undefined;
  return { package: name, ...(format === undefined ? {} : { format }) };
}

/** A target's requirements and how to build it: what its node and
 * every copy of the node share. */
class TargetBuild {
  private materialized?: Computable<Array<SourceRef | FileSetRef>>;
  /** The label on the build, which a dependency cycle through it is reported
   * by. */
  private readonly label: NameLabel;

  constructor(
    public readonly context: NodeContext,
    public readonly resolved: ResolvedRequirements,
    private readonly evaluate: () => Computable<Array<SourceRef | FileSetRef>>
  ) {
    this.label = new NameLabel(context.name, context.getDeclaredContext().target);
  }

  /** Build the target and return its result. Built on first demand, once. */
  public materialize(): Computable<Array<SourceRef | FileSetRef>> {
    return (this.materialized ??= Computable.detached(() => this.evaluate()).labelled(this.label));
  }

  /**
   * Get what the target passes on to whatever requires it (see
   * {@link passedOn}): each package among the requirements it passes on, as a
   * `Dependency` on the reference it was resolved for. A dependency on a
   * target (a {@link TargetRef}) is bound to the target's node; any other is
   * left unbound, for the consumer to resolve the reference with its own
   * requirements. A package the target is made from (`extends`) passes on its
   * dependencies as it has them, bindings included. Throws where a package among them was resolved
   * for no reference.
   */
  public stated(): Stated {
    const carried = (name: string): Dependency[] => {
      return (this.resolved.entries.get(name) ?? []).flatMap(({ source, reference }): Dependency[] => {
        /* A target known to build files (a `generate` declaring files) passes on no package. */
        if (!isPackage(source) || (source instanceof ResolvedNode && source.content.plain === true)) {
          return [];
        }
        if (reference === undefined) {
          throw new FabrError(
            `internal: '${source.packageId}' among '${name}' of '${this.context.name}' was resolved for no reference`
          );
        }
        return [reference instanceof TargetRef ? { reference, package: source } : { reference }];
      });
    };
    return passedOn(this.resolved.getSources(EXTENDS_KEY), carried);
  }

  /**
   * Build the target for whatever requires it: the package it builds, or
   * where it builds none, or `plain` asks for files alone, its sources as they
   * stand, each package among them as plain files. Unless `plain`, rejects
   * where what it built is not what its rule declares
   * ({@link ResolvedRequirements.result}); and rejects where it built a
   * package beside other sources, or a package requiring a name the target
   * did not state as passed on ({@link stated}).
   */
  public built(plain: boolean): Computable<PackageFileSet | Array<SourceRef | FileSetRef>> {
    const name = this.context.name;
    return this.materialize().then((sources): PackageFileSet | Array<SourceRef | FileSetRef> => {
      const pkg = sources.find((source): source is PackageFileSet => source instanceof PackageFileSet);
      if (!plain) {
        this.checkDeclared(pkg);
      }
      if (pkg === undefined || plain) {
        return sources.map(source => (source instanceof PackageFileSet ? new FileSet(source, source.origin) : source));
      }
      /* What a rule yields wrongly is its target's own failure. */
      if (sources.length > 1) {
        throw this.context.failure(
          new FabrError(`'${name}' builds a package and other things beside it`).withHelp(
            "what a target builds is a package or it is files: a rule yields one package alone"
          )
        );
      }
      const stated = new Set(this.stated().dependencies.map(dependencyName));
      const unstated = pkg.dependencies.map(dependencyName).filter(dep => !stated.has(dep));
      if (unstated.length > 0) {
        throw this.context.failure(
          new FabrError(
            `'${name}' builds a package requiring ${unstated.map(dep => `'${dep}'`).join(", ")}, which its rule does not state`
          ).withHelp(
            "a rule states what its target's package requires in `requirements`, as `dependencies` and `provided` (or the package it is made from, as `extends`), so that what depends on the target is resolved with it"
          )
        );
      }
      return pkg;
    });
  }

  /** Check that what the target built, the package `pkg` or files where there
   * is none, is what its rule declares it builds: the package's name, and
   * its version where the rule declares one. Throws the target's failure
   * where it is not. */
  private checkDeclared(pkg: PackageFileSet | undefined): void {
    const declared = this.resolved.result;
    const name = this.context.name;
    const refuse = (message: string): never => {
      throw this.context.failure(
        new FabrError(`'${name}' ${message}`).withHelp(
          "a rule declares what its target builds in `requirements` (`builds`), so that whatever requires the target is resolved with it as it is; what it builds must be that"
        )
      );
    };
    if (declared === undefined) {
      return;
    }
    if (declared === "files") {
      if (pkg !== undefined) {
        refuse(`builds the package '${pkg.packageName}', though its rule declares it builds files`);
      }
      return;
    }
    if (pkg === undefined) {
      return refuse(`builds files, though its rule declares the package '${declared.package}'`);
    }
    if (pkg.packageName !== declared.package) {
      refuse(`builds the package '${pkg.packageName}', though its rule declares '${declared.package}'`);
    }
    if (declared.version !== undefined && pkg.version !== declared.version) {
      refuse(`builds '${pkg.packageName}' at ${pkg.version ?? "no version"}, though its rule declares ${declared.version}`);
    }
  }
}

/**
 * Make the node of the target `context` names, resolved: what its
 * requirements resolved to (`resolved`, which it holds), every reference bound
 * to a selected version and nothing fetched or built, in `context`'s
 * configuration; `evaluate` builds it when it is materialized.
 *
 * To whatever requires it, it is a node named as the target is, requiring
 * what its rule states as passed on: its `dependencies`, `provided`,
 * `optional_provided`, `runtime` and `compile`, or the version and
 * requirements of the one package it `extends`, or nothing. What it builds, a
 * package or files, is what its rule declares
 * (`ResolvedRequirements.result`), checked when it is built, or otherwise
 * known only then. Where it is made from exactly one version a reader chose,
 * the node carries that version's selection (`PackageContent.selection`).
 */
export function targetNode(
  context: NodeContext,
  resolved: ResolvedRequirements,
  evaluate: () => Computable<Array<SourceRef | FileSetRef>>,
  describe?: () => Computable<FileSet>
): ResolvedNode {
  const build = new TargetBuild(context, resolved, evaluate);
  const stated = build.stated();
  const made = resolved.getSources(EXTENDS_KEY);
  const declared = resolved.result ?? madeFrom(context.name, made);
  /* A target made from one version a resolution chose is built from that
   * version: its selection, with a build of its own. */
  const [only, ...others] = made;
  const selection = others.length === 0 && only instanceof ResolvedNode ? only.content.selection : undefined;
  return new ResolvedNode(
    {
      ...targetContent(context, plain => build.built(plain), declared, describe),
      build: () => build.materialize(),
      requirements: resolved,
      ...(selection === undefined ? {} : { selection }),
    },
    declaredName(context, declared),
    stated.version ?? declaredVersion(declared),
    stated.dependencies,
    targetOrigin(context)
  );
}

/** Get the requirements of the target `node` stands for, as its
 * configuration resolved them. Throws where `node` holds none: it is not a
 * target's node, or is a block target's ({@link blockTargetNode}). */
export function getResolvedRequirements(node: ResolvedNode): ResolvedRequirements {
  const { requirements } = node.content;
  if (!(requirements instanceof ResolvedRequirements)) {
    throw new FabrError(`internal: '${node.packageName}' is no target's node`);
  }
  return requirements;
}

/** Make the provenance of the node of the target `context` names. */
function targetOrigin(context: TargetContext): ITargetOrigin {
  return { kind: TARGET_PROVENANCE, decl: context.getDeclaredContext().target };
}

/** @return the name of the node of the target `context` names: the package its rule declares it builds, or the target's own. */
function declaredName(context: TargetContext, declared: Builds | undefined): string {
  return declared === undefined || declared === "files" ? context.name : declared.package;
}

/** @return the version of the package a rule declares its target builds, where it declares one. */
function declaredVersion(declared: Builds | undefined): string | undefined {
  return declared === undefined || declared === "files" ? undefined : declared.version;
}

/** @return the configuration `context` is evaluated in as a key's text: each of its constraints as `key=value`, sorted. */
export function getConfigurationKey(context: TargetContext): string {
  return [...context.taskDescription().constraints]
    .map(([key, value]) => `${key}=${value}`)
    .sort()
    .join(",");
}

/**
 * Make the content of the node of the target `context` names, in its
 * configuration: what `built` builds, told whether it is plain, and what its
 * rule declares it builds (`declared`), where it does. A target declared to
 * build files is plain, and so is one read under `files`, for its files alone.
 */
function targetContent(
  context: NodeContext,
  built: (plain: boolean) => Computable<PackageFileSet | Array<SourceRef | FileSetRef>>,
  declared?: Builds,
  describe?: () => Computable<FileSet>
): PackageContent {
  let described: Computable<FileSet> | undefined;
  const constraints = context.taskDescription().constraints;
  /* One target under two configurations is two nodes. */
  const configuration = getConfigurationKey(context);
  const plain = declared === "files" || constraints.get(BUILD_OPERATION) === FILES_OPERATION;
  const shown = shownConstraints(constraints)
    .map(([key, value]) => `${key}=${value}`)
    .sort()
    .join(", ");
  return {
    key: `built ${context.scopedName} ${configuration}`,
    files: () => built(plain),
    builds: context.name,
    configuration: shown,
    ...(plain ? { plain: true as const } : {}),
    ...(declared === undefined || declared === "files"
      ? {}
      : { declared: declared.format === undefined ? {} : { format: declared.format } }),
    ...(describe === undefined ? {} : { describe: () => (described ??= Computable.detached(describe)) }),
  };
}

/**
 * Make the node of the target of a rule's block `context` names, its
 * requirements left unresolved: its edges the references among what it passes
 * on (`stated`), which the collection that requires it resolves, and its build
 * the target's own, resolved where it is built (`target`). Its requirements are
 * the matched target's, so it holds none of its own.
 */
export function blockTargetNode(
  context: NodeContext,
  stated: Stated,
  target: () => Computable<ResolvedNode>,
  declared?: Builds
): ResolvedNode {
  return new ResolvedNode(
    {
      ...targetContent(
        context,
        () => target().then(resolved => resolved.content.files() as Computable<PackageFileSet | Array<SourceRef | FileSetRef>>),
        declared
      ),
      build: () => target().then(resolved => resolved.materialize()),
    },
    declaredName(context, declared),
    stated.version ?? declaredVersion(declared),
    stated.dependencies,
    targetOrigin(context)
  );
}
