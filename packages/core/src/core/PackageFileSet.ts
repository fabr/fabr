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

import { Computable } from "./Computable";
import { ConflictError, FabrError, TargetNotPackageError, toleratingFailure } from "./Errors";
import { FileSet, IFile } from "./FileSet";
import type { FileSetRef } from "./FileSetRef";
import { hashString } from "./FSWrapper";
import { IProvenanceStep, rootedAt } from "./Provenance";
/* Type-only: importing Reference's values here would make a module cycle. */
import type { IProjection, Miss, Reference } from "./Reference";
import { ResolvableRef } from "./ResolvableRef";
import type { Materialized, SourceRef } from "./Namespace";
import type { TargetRef } from "./TargetRef";
import type { Requirement } from "../resolver/Types";
import type { Conflicts } from "../resolver/StrictCollection";
import type { PackageFormat } from "../resolver/PackageFormat";
import type { Resolution } from "../resolver/PackageResolver";

/** How strongly a provided requirement is expected (see Requirement.provided). */
export type Provided = NonNullable<Requirement["provided"]>;

/** The one collection of a consumer's that a package's dependency is passed
 * on to, where not both: what the consumer compiles against (`build`), or
 * what it runs with (`run`). */
export type UsedFor = "build" | "run";

/**
 * What a package says about itself for publishing, beyond its name, version
 * and dependencies (a description, a licence, where its source is): the
 * `metadata` its target declares, a MAP property's value. Each entry is a
 * string list, a nested map, or a list of maps.
 */
export type MetadataMap = ReadonlyMap<string, MetadataValue>;
export type MetadataValue = readonly string[] | MetadataMap | readonly MetadataMap[];

const NO_METADATA: MetadataMap = new Map();

/**
 * A package without its files: its name, its version, its direct
 * dependencies and what each is bound to, and where it came from. A
 * resolution produces it, and reading a package graph needs nothing more. A {@link ResolvedNode} is this alone; a
 * {@link PackageFileSet} is this with the files.
 */
export interface PackageMetadata {
  readonly packageName: string;
  readonly version?: string;
  /** Its direct dependencies, each the reference that asked, what it is
   *  bound to, whether it is provided, and the usage it is passed on for. */
  readonly dependencies: ReadonlyArray<Dependency>;
  readonly origin?: IProvenanceStep;
  /** `name@version`, the package's identity. */
  readonly packageId: string;
  /** The packages its dependencies are bound to. */
  readonly packages: readonly Package[];
}

/**
 * What a target's rule required, resolved, as a node holds it
 * ({@link PackageContent.requirements}): each requirement's sources with the
 * written reference each was resolved for, what conflicts among them, and
 * what the rule declares of its build.
 */
export interface NodeRequirements {
  readonly entries: ReadonlyMap<string, ReadonlyArray<{ readonly source: Resolved; readonly reference?: Reference }>>;
  readonly conflicts: Conflicts;
  readonly fixes: ReadonlyArray<string>;
  readonly result?: Builds;
  /** Get the sources of the requirement `name`: an empty list where it is none of these. */
  getSources(name: string): Resolved[];
}

/** @return true if `pkg` is the node of a target whose own rule's
 * requirements were resolved, otherwise false. */
export function hasOwnRequirements(pkg: unknown): pkg is ResolvedNode {
  return ownRequirements(pkg) !== undefined;
}

/** @return the requirements of `pkg`'s own rule, where it is a target's node that has them, otherwise undefined. */
export function ownRequirements(pkg: unknown): NodeRequirements | undefined {
  return pkg instanceof ResolvedNode ? pkg.content.requirements : undefined;
}

/** A package at either level: resolved, or resolved and holding its files. */
export type Package = ResolvedNode | PackageFileSet;

/**
 * One of a package's direct dependencies: the reference that asked for it,
 * and the package it is bound to, where something has bound it. It is named
 * by its reference ({@link dependencyName}).
 */
export interface Dependency<P extends Package = Package> {
  readonly reference: Reference;
  readonly package?: P;
  /** Set where it is a provided requirement: bound by the package's consumer,
   * with how strongly it is expected. */
  readonly provided?: Provided;
  /** Set where it is passed on to one of a consumer's collections only: a
   * collection of the other usage leaves it out. */
  readonly usage?: UsedFor;
}

/** @return true if any of `pkg`'s dependencies is a provided requirement, otherwise false. */
export function hasProvided(pkg: PackageMetadata): boolean {
  return pkg.dependencies.some(dep => dep.provided !== undefined);
}

/** List the names of `pkg`'s dependencies that are provided requirements. */
export function providedNames(pkg: PackageMetadata): string[] {
  return pkg.dependencies.flatMap(dep => (dep.provided === undefined ? [] : [dependencyName(dep)]));
}

/** Make `dep` bound to `pkg`, keeping what else it says. */
export function boundTo<P extends Package>(dep: Dependency, pkg: P): Dependency<P> {
  return { ...dep, package: pkg } as Dependency<P>;
}

/** Make `dep` unbound, keeping what else it says. */
export function unbound<P extends Package>(dep: Dependency): Dependency<P> {
  return { ...dep, package: undefined } as Dependency<P>;
}

/**
 * What a target builds, as its rule declares it before it is built: a package
 * of that name, in that format and, where the rule knows it, at that version;
 * or plain files. Resolution uses it for the target's node, and what the
 * target builds is checked against it.
 */
export type Builds =
  { readonly package: string; readonly format?: PackageFormat<unknown, unknown>; readonly version?: string } | "files";

/** How the files of a package that does not hold them are had. */
export interface PackageContent {
  /** Names the files without reading them: one key, one set of files. */
  readonly key: string;
  /** The selection the node is, or with {@link builds} is built from: its
   * exact reference, the package's published name at exactly the version a
   * resolution chose, addressed to the {@link RepositoryReader} that chose it
   * and renamed as it is required. A collection that reaches a node with a
   * selection and no build through a dependency already bound to it takes it
   * as an exact requirement (a `Pin`) of its own resolution for that reader. */
  readonly selection?: ResolvableRef;
  /** The resolution that chose {@link selection}, where one did. */
  readonly resolution?: Resolution;
  /** Get the files, fetching or building them on first demand: one set, or,
   * where a target's build is no package, its sources as they stand. */
  files(): Computable<FileSet | ReadonlyArray<SourceRef | FileSetRef>>;
  /**
   * The target whose build the files are, by name. What the target builds is
   * what its rule declares ({@link declared}), and otherwise known once it is
   * built: the node is a package where the build is one, and plain files
   * otherwise.
   */
  readonly builds?: string;
  /** The configuration the target is built under, as a message shows it
   * (`BUILD_TYPE=release`): empty where it is the ambient one. */
  readonly configuration?: string;
  /** Set where the build is known to be no package (the target was read for
   * its files, or its rule declares it builds files). Such a node claims no
   * package name. */
  readonly plain?: true;
  /** Set where the target's rule declares it builds a package (named and
   * versioned as the node is), with the package's format where the rule
   * states it. */
  readonly declared?: { readonly format?: PackageFormat<unknown, unknown> };
  /**
   * Get the target's description (see context/Description), where its rule
   * describes it: what {@link describePackages} gives the node in place of
   * its files.
   */
  describe?(): Computable<FileSet>;
  /**
   * Build what the node stands for and return it as its rule yields it, not
   * yet checked against what the rule states (what `fabr build` of the target
   * gives). Built on first demand, once. Absent, {@link ResolvedNode.materialize}
   * returns the node's files.
   */
  build?(): Computable<Array<SourceRef | FileSetRef>>;
  /** Set where the node is a target whose own rule's requirements were
   * resolved: those requirements. */
  readonly requirements?: NodeRequirements;
}

/** @return the packages `dependencies` are bound to, in order. */
function packagesOf<P extends Package>(dependencies: ReadonlyArray<Dependency<P>>): P[] {
  return dependencies.flatMap(dep => (dep.package === undefined ? [] : [dep.package]));
}

/** @return the packages `dependencies` are bound to, frozen, where
 * `dependencies` is frozen and so can no longer change; otherwise undefined. */
function boundPackages<P extends Package>(dependencies: ReadonlyArray<Dependency<P>>): readonly P[] | undefined {
  return Object.isFrozen(dependencies) ? Object.freeze(packagesOf(dependencies)) : undefined;
}

/** What a {@link ResolvedNode} is made of. */
export interface NodeFields {
  readonly content: PackageContent;
  readonly packageName: string;
  readonly version?: string;
  readonly dependencies: ReadonlyArray<Dependency>;
  readonly origin?: IProvenanceStep;
}

/**
 * A node of a resolved graph: a name, a version where one is known, its
 * dependencies, each bound where something has bound it, and no files, only
 * how to have them ({@link content}), which materialization calls and nothing
 * that reads the graph does. A reader's node is a package. A target's node
 * is whatever the target builds, a package or plain files, which its rule
 * declares or which is known once it is built ({@link PackageContent.builds}).
 * The graph may be cyclic; build one with a {@link PackageGraphBuilder}.
 */
export class ResolvedNode implements PackageMetadata {
  constructor(
    public readonly content: PackageContent,
    public readonly packageName: string,
    public readonly version?: string,
    public readonly dependencies: ReadonlyArray<Dependency> = [],
    public readonly origin?: IProvenanceStep
  ) {}

  public get packageId(): string {
    return `${this.packageName}@${this.version ?? "*"}`;
  }

  /** The format the package is in, where it is known: its reader's, or the one its target's rule declares. */
  public get format(): PackageFormat<unknown, unknown> | undefined {
    const { selection, declared } = this.content;
    return selection?.source.format ?? declared?.format;
  }

  /** The packages its dependencies are bound to, provided ones included: made
   *  once, and kept, once its dependencies are frozen (a builder's node,
   *  sealed); read-only. The freeze is of the list, not of each
   *  {@link Dependency}: a dependency's `package` is never set after it. */
  public get packages(): readonly Package[] {
    return (this.bound ??= boundPackages(this.dependencies)) ?? packagesOf(this.dependencies);
  }

  /** {@link packages}, once its dependencies are frozen. */
  private bound?: readonly Package[];

  public withOrigin(origin: IProvenanceStep): ResolvedNode {
    return this.copy({ origin });
  }

  /** Make a copy whose files are had as `content` says. */
  public withContent(content: PackageContent): ResolvedNode {
    return this.copy({ content });
  }

  /**
   * Make a copy named `packageName`, its content renamed with it: a
   * package renamed is a package of its own, which its key says.
   */
  public withPackageName(packageName: string): ResolvedNode {
    if (packageName === this.packageName) {
      return this;
    }
    const { content } = this;
    /* A rename names a package: where the build is not known to be files, the
     * node is then declared one (its name the new one, as the node's is). */
    const declared = content.plain === true ? content.declared : (content.declared ?? {});
    return this.copy({
      packageName,
      content: {
        ...content,
        key: `${content.key} -> ${packageName}`,
        files: () => content.files().then(files => (files instanceof PackageFileSet ? files.withPackageName(packageName) : files)),
        ...(content.build === undefined
          ? {}
          : {
              build: () =>
                content.build!().then(sources =>
                  sources.map(source => (source instanceof PackageFileSet ? source.withPackageName(packageName) : source))
                ),
            }),
        declared,
      },
    });
  }

  /** Make a copy with `changes` made, of the same kind as this node. */
  public copy(changes: Partial<NodeFields>): ResolvedNode {
    const fields = { ...this.fields(), ...changes };
    return new ResolvedNode(fields.content, fields.packageName, fields.version, fields.dependencies, fields.origin);
  }

  /** Get what this node is made of, for a copy. */
  protected fields(): NodeFields {
    return {
      content: this.content,
      packageName: this.packageName,
      version: this.version,
      dependencies: this.dependencies,
      origin: this.origin,
    };
  }

  /** Build what the node stands for and return it: its content's
   * {@link PackageContent.build}, or else its files. */
  public materialize(): Computable<Array<SourceRef | FileSetRef>> {
    const { build, files } = this.content;
    return build !== undefined ? build() : files().then(made => (made instanceof FileSet ? [made] : [...made]));
  }

  public getDependency(name: string): Dependency | undefined {
    return this.dependencies.find(dep => dependencyName(dep) === name);
  }
}

/** @return true if `pkg` is the node of a target built in the project, otherwise false. */
export function isBuild(pkg: unknown): pkg is ResolvedNode {
  return pkg instanceof ResolvedNode && pkg.content.builds !== undefined;
}

/** @return true if `pkg` is a version a resolution chose (a node with a
 * selection and no build), otherwise false. */
export function isSelection(pkg: unknown): pkg is ResolvedNode {
  return pkg instanceof ResolvedNode && pkg.content.selection !== undefined && pkg.content.builds === undefined;
}

/** @return true if `source` is a package at either level, otherwise false. */
export function isPackage(source: unknown): source is Package {
  return source instanceof ResolvedNode || source instanceof PackageFileSet;
}

/** Make the content of a package whose files are in hand. */
export function contentOf(pkg: Package): PackageContent {
  return pkg instanceof ResolvedNode ? pkg.content : { key: pkg.toManifestHash(), files: () => Computable.resolve(pkg) };
}

/**
 * A class of package: {@link PackageFileSet} or a subclass, made with its
 * constructor's arguments. A subclass carries what it adds from the package
 * it is made from (`files`), as {@link PackageFileSet.metadata} is carried.
 */
type PackageClass = new (...args: ConstructorParameters<typeof PackageFileSet>) => PackageFileSet;

/**
 * A FileSet that is a package: files named relative to the package root, with
 * its name, version and direct dependencies, each the reference that asked for
 * it and the package it is bound to, where something has bound it.
 *
 * - A package built in the project lists its own dependencies: built packages
 *   as packages, and external requirements as references or as the packages a
 *   collection point bound them to.
 * - A package from a reader lists every one of its dependencies, each bound
 *   to the instance the resolution chose ({@link edgeBinding}). This graph may
 *   be cyclic (made with a {@link PackageGraphBuilder}), so a walk over it
 *   must be cycle-safe. The consumer lays the packages out from these
 *   bindings.
 *
 * A dependency is named by its reference's local name ({@link dependencyName}),
 * the name its requirer knows it by. A derivation of a package's content
 * (`find`, `remap`, `minus`, …) is a plain FileSet.
 */
export class PackageFileSet extends FileSet {
  /** What the package says about itself for publishing: given, or else that
   *  of the package it is made from. */
  public readonly metadata: MetadataMap;

  constructor(
    files: Iterable<[string, IFile]>,
    public readonly packageName: string,
    public readonly version?: string,
    public readonly dependencies: ReadonlyArray<Dependency<PackageFileSet>> = [],
    origin?: IProvenanceStep,
    metadata?: MetadataMap
  ) {
    /* An existing FileSet's content is shared, not copied or checked; any
     * other iterable is new names. */
    super(files instanceof FileSet ? files : new Map(files), origin ?? (files instanceof FileSet ? files.origin : undefined));
    this.metadata = metadata ?? (files instanceof PackageFileSet ? files.metadata : NO_METADATA);
  }

  /** The name its requirers' dependencies call it by, which a discovered-deps
   * walk follows. It holds no version ({@link FileSet.name}). */
  public override get name(): string {
    return this.packageName;
  }

  /** The package's `name@version` identity. Compare packages by this, not by
   * object: every resolution makes instances of its own. */
  public get packageId(): string {
    return `${this.packageName}@${this.version ?? "*"}`;
  }

  /** The packages its dependencies are bound to, provided ones included: made
   *  once, and kept, once its dependencies are frozen (a builder's package,
   *  sealed); read-only. The freeze is of the list, not of each
   *  {@link Dependency}: a dependency's `package` is never set after it. */
  public get packages(): readonly PackageFileSet[] {
    return (this.bound ??= boundPackages(this.dependencies)) ?? packagesOf(this.dependencies);
  }

  /** {@link packages}, once its dependencies are frozen. */
  private bound?: readonly PackageFileSet[];

  public withOrigin(origin: IProvenanceStep): PackageFileSet {
    return this.remade(this.packageName, origin);
  }

  /**
   * @return a copy named `packageName` instead of its own: the name a consumer
   * lays it out under. Its content, version and dependencies are unchanged, as
   * an npm alias (`"stream": "npm:stream-browserify@^3"`) changes only where
   * the package is installed.
   */
  public withPackageName(packageName: string): PackageFileSet {
    return this.remade(packageName, this.origin);
  }

  /** @return this package with `files` in place of its own: its class, name,
   * version, dependencies, origin and metadata kept. */
  public withContent(files: FileSet): PackageFileSet {
    return new (this.constructor as PackageClass)(
      files,
      this.packageName,
      this.version,
      this.dependencies,
      this.origin,
      this.metadata
    );
  }

  /** @return a copy of this package, of its own class, under `packageName` and `origin`. */
  private remade(packageName: string, origin: IProvenanceStep | undefined): PackageFileSet {
    return new (this.constructor as PackageClass)(this, packageName, this.version, this.dependencies, origin);
  }

  public getDependency(name: string): Dependency<PackageFileSet> | undefined {
    return this.dependencies.find(dep => dependencyName(dep) === name);
  }
}

/** Get the name a dependency is required under: its reference's local name. */
export function dependencyName(dep: Dependency): string {
  return dep.reference.localName;
}

/**
 * Flatten `sets` to everything they reach: the given sets in order, then each
 * further package a package's bound dependencies reach, breadth-first, each
 * instance once. Loose sets are kept; only packages have dependencies to
 * follow. Cycle-safe.
 */
export function flattenFileSetArray(sets: ReadonlyArray<FileSet>): FileSet[] {
  const seen = new Set<FileSet>(sets);
  const result = [...sets];
  for (let i = 0; i < result.length; i++) {
    const item = result[i];
    if (item instanceof PackageFileSet) {
      item.packages.forEach(dep => {
        if (!seen.has(dep)) {
          result.push(dep);
          seen.add(dep);
        }
      });
    }
  }
  return result;
}

/** Get every package `sets` are or reach, breadth-first, each instance once:
 * {@link flattenFileSetArray} without the loose sets. Do not depend on the
 * order; sort where it matters. */
export function reachablePackages(sets: ReadonlyArray<FileSet>): PackageFileSet[] {
  return flattenFileSetArray(sets).filter((set): set is PackageFileSet => set instanceof PackageFileSet);
}

/** Get each package `roots` are or reach, once, at either level. */
export function reachableNodes(roots: ReadonlyArray<Package>): Package[] {
  const seen = new Set<Package>(roots);
  const result = [...seen];
  for (let i = 0; i < result.length; i++) {
    for (const dep of result[i].packages) {
      if (!seen.has(dep)) {
        seen.add(dep);
        result.push(dep);
      }
    }
  }
  return result;
}

/**
 * Partition `packages` into classes of structural equality (the same package,
 * its dependencies bound to the same packages all the way down, cycles
 * included): each package's class, as an opaque string. Packages start in
 * classes by id and content key, which split by their dependencies' classes
 * until no class splits.
 */
function structuralClasses(packages: ReadonlyArray<Package>): Map<Package, string> {
  const children = (pkg: Package): readonly Package[] => pkg.packages;
  let color = new Map(packages.map(pkg => [pkg, `${pkg.packageId} ${contentOf(pkg).key}`]));
  let groups = new Set(color.values()).size;
  /* Each package alone in its class: the classes as they start. */
  if (groups === packages.length) {
    return color;
  }
  for (;;) {
    const refined = new Map(
      packages.map(pkg => [
        pkg,
        hashString(
          `${color.get(pkg)}|${children(pkg)
            .map(dep => `${dep.packageName}=${color.get(dep)}`)
            .sort()
            .join(",")}`
        ),
      ])
    );
    const refinedGroups = new Set(refined.values()).size;
    if (refinedGroups === groups) {
      return color;
    }
    color = refined;
    groups = refinedGroups;
  }
}

/**
 * Map each node the graph under `roots` holds to the one node of its
 * structural class ({@link nodeNaming}): itself where it is the first of its
 * class reached from the roots, in root order, and that first one otherwise.
 * Two nodes mapping to one are the same package wired the same way, which
 * one installation holds once.
 */
export function equalNodes(roots: ReadonlyArray<Package>): Map<Package, Package> {
  const packages = reachableNodes(roots);
  const color = structuralClasses(packages);
  const first = new Map<string, Package>();
  const canonical = new Map<Package, Package>();
  for (const pkg of packages) {
    const group = color.get(pkg)!;
    const held = first.get(group);
    if (held === undefined) {
      first.set(group, pkg);
    }
    canonical.set(pkg, held ?? pkg);
  }
  return canonical;
}

/**
 * Render a package's id-level line: its id, its content key, and the ids its
 * dependencies are bound to. It names a node exactly where no id in its
 * installation is wired two ways, and is what {@link nodeNaming} answers with
 * there.
 */
export function packageNodeSignature(pkg: Package): string {
  const edges = pkg.packages.map(dep => dep.packageId).sort();
  return `${pkg.packageId} ${contentOf(pkg).key} [${edges.join(",")}]`;
}

/**
 * Make a naming of the nodes of one installation, the graph `sets` reach: two
 * instances get one name exactly where they are the same package, wired the
 * same way all the way down (cycles included). An installation may hold one
 * `packageId` wired several ways, each wiring a node of its own, as npm nests
 * and Yarn virtualizes. Where an id's instances are all of one class
 * ({@link structuralClasses}) the name is its {@link packageNodeSignature};
 * otherwise a suffix tells its wirings apart. A name means something only
 * within the installation it was made for.
 */
export function nodeNaming(sets: ReadonlyArray<FileSet | ResolvedNode>): (pkg: Package) => string {
  const packages = reachableNodes(sets.filter(isPackage));
  const color = structuralClasses(packages);
  /* An id is split when its instances ended in more than one group. */
  const groupsById = new Map<string, Set<string>>();
  for (const pkg of packages) {
    const held = groupsById.get(pkg.packageId) ?? new Set<string>();
    held.add(color.get(pkg)!);
    groupsById.set(pkg.packageId, held);
  }
  const names = new Map<Package, string>();
  return pkg => {
    let name = names.get(pkg);
    if (name === undefined) {
      const line = packageNodeSignature(pkg);
      const group = color.get(pkg);
      name = group !== undefined && groupsById.get(pkg.packageId)!.size > 1 ? `${line} ~${hashString(group).slice(0, 16)}` : line;
      names.set(pkg, name);
    }
    return name;
  };
}

/**
 * Assert that two instances under one {@link PackageFileSet.packageId} are the
 * same node: the same bytes, their dependencies bound to the same packages.
 * An assembler that gives a package id one directory checks this, since a
 * resolution may hold two nodes of one id.
 * @throws the {@link packageConflict} error where they are not.
 */
export function assertSamePackageNode(held: PackageFileSet, arrived: PackageFileSet): void {
  if (packageNodeSignature(held) !== packageNodeSignature(arrived)) {
    throw packageConflict(held, arrived);
  }
}

/**
 * Make the error for two instances under one {@link PackageFileSet.packageId}
 * that are not one node. Different content is two packages claiming one
 * identity. The same content bound to different dependencies is one package
 * installed twice, and the error names the dependencies that differ.
 */
export function packageConflict(held: PackageFileSet, arrived: PackageFileSet): Error {
  const side = (pkg: PackageFileSet, detail: string): { provenance?: IProvenanceStep; detail: string } => ({
    provenance: pkg.origin,
    detail,
  });
  if (held.toManifestHash() !== arrived.toManifestHash()) {
    return new ConflictError(
      "packages",
      held.packageName,
      side(held, held.packageId),
      side(arrived, `${arrived.packageId}, different content`)
    ).withHelp(
      `two different packages both claim to be '${held.packageId}' — one installation holds one package per ` +
        "name and version; give them distinct versions, or align the two sources on one package"
    );
  }
  const differing = dependencyDifference(held, arrived);
  return new ConflictError(
    "packages",
    held.packageName,
    side(held, dependencyText(held)),
    side(arrived, dependencyText(arrived))
  ).withHelp(
    `'${held.packageId}' is delivered twice with different dependencies (${differing}), and this installation ` +
      "holds one copy of it — align the dependency that differs"
  );
}

/** Describe `name@version`, and what it depends on, for a conflict's side. */
function dependencyText(pkg: PackageFileSet): string {
  const deps = packageDependencyIds(pkg);
  return `${pkg.packageId} depending on ${deps.length === 0 ? "nothing" : deps.join(", ")}`;
}

/** Describe what differs between two instances' dependencies, by package
 * name. */
function dependencyDifference(a: PackageFileSet, b: PackageFileSet): string {
  const byName = (pkg: PackageFileSet): Map<string, string> => new Map(pkg.packages.map(dep => [dep.packageName, dep.packageId]));
  const left = byName(a);
  const right = byName(b);
  const names = [...new Set([...left.keys(), ...right.keys()])].sort();
  const differences = names.flatMap(name => {
    const [x, y] = [left.get(name), right.get(name)];
    if (x === y) {
      return [];
    }
    return [x === undefined ? `${y} on one side only` : y === undefined ? `${x} on one side only` : `${x} against ${y}`];
  });
  return differences.join("; ") || "the same dependencies, bound to different copies of them";
}

function packageDependencyIds(pkg: PackageFileSet): string[] {
  return pkg.packages.map(dep => dep.packageId).sort();
}

/**
 * Make the error for two instances claiming one name where a consumer
 * addresses its direct dependencies by name (a `node_modules` entry, a module
 * table's top level): two versions of it, or, where the version is the same,
 * the {@link packageConflict} error.
 */
export function packageNameConflict(held: PackageFileSet, arrived: PackageFileSet): Error {
  if (held.packageId === arrived.packageId) {
    return packageConflict(held, arrived);
  }
  return new ConflictError(
    "packages",
    held.packageName,
    { provenance: held.origin, detail: held.packageId },
    { provenance: arrived.origin, detail: arrived.packageId }
  );
}

/**
 * A builder of a graph of immutable packages that may be cyclic (two packages
 * depending on each other at one version is common in npm). Make every node
 * first ({@link node}, {@link resolved}, {@link copy}), with no dependencies
 * yet; {@link wire} each once the packages it depends on exist; then
 * {@link seal}, which freezes every node's list. Do not let a node leave the
 * building code before the graph is sealed.
 *
 * Each node is wired at most once, and one never wired has no dependencies.
 * The builder is single-use.
 */
export class PackageGraphBuilder {
  private readonly pending = new Map<Package, Array<Dependency>>();
  private readonly wired = new Set<Package>();
  private sealed = false;

  /** Make a node with no dependencies yet: of the class of `files` where it is
   * a package, or a {@link DescribedPackage} where `described`. */
  public node(
    files: Iterable<[string, IFile]>,
    packageName: string,
    version?: string,
    origin?: IProvenanceStep,
    described = false
  ): PackageFileSet {
    if (this.sealed) {
      throw new FabrError("PackageGraphBuilder is sealed");
    }
    /* The constructor keeps these lists by reference, so the builder fills
     * them in later. */
    const dependencies: Array<Dependency<PackageFileSet>> = [];
    /* A package is rebuilt as its own class, as {@link PackageFileSet.withOrigin} remakes it. */
    const made = files instanceof PackageFileSet ? (files.constructor as PackageClass) : PackageFileSet;
    const pkg = described
      ? new DescribedPackage(files, packageName, version, dependencies, origin)
      : new made(files, packageName, version, dependencies, origin);
    this.pending.set(pkg, dependencies);
    return pkg;
  }

  /** Make a node, as {@link node} does, for a package that does not hold its files. */
  public resolved(content: PackageContent, packageName: string, version?: string, origin?: IProvenanceStep): ResolvedNode {
    if (this.sealed) {
      throw new FabrError("PackageGraphBuilder is sealed");
    }
    const dependencies: Array<Dependency> = [];
    const pkg = new ResolvedNode(content, packageName, version, dependencies, origin);
    this.pending.set(pkg, dependencies);
    return pkg;
  }

  /** Copy `pkg` as an unwired resolved node, keeping its name, version, origin
   *  and content, and its class where it is a node (a target's stays a
   *  target's). A pass that rewires a graph copies each package with this. */
  public copy(pkg: Package, origin: IProvenanceStep | undefined = pkg.origin): ResolvedNode {
    if (!(pkg instanceof ResolvedNode)) {
      return this.resolved(contentOf(pkg), pkg.packageName, pkg.version, origin);
    }
    if (this.sealed) {
      throw new FabrError("PackageGraphBuilder is sealed");
    }
    const dependencies: Array<Dependency> = [];
    const node = pkg.copy({ dependencies, origin });
    this.pending.set(node, dependencies);
    return node;
  }

  /** Wire a node's dependencies. They may be bound to nodes of any graph.
   * @throws where `pkg` is no unwired node of this builder, or is already
   * wired (an empty wiring counts). */
  public wire(pkg: Package, dependencies: ReadonlyArray<Dependency>): void {
    const list = this.pending.get(pkg);
    if (list === undefined) {
      throw new FabrError(this.sealed ? "PackageGraphBuilder is sealed" : "not an unwired node of this builder");
    }
    if (this.wired.has(pkg)) {
      throw new FabrError(`${pkg.packageId} is already wired`);
    }
    this.wired.add(pkg);
    list.push(...dependencies);
  }

  /** Freeze every node's lists; the graph is now immutable. */
  public seal(): void {
    for (const dependencies of this.pending.values()) {
      Object.freeze(dependencies);
    }
    this.pending.clear();
    this.wired.clear();
    this.sealed = true;
  }
}

/**
 * Materialize the packages `roots` are and reach: each resolved node among
 * them is given its content, fetched or built here, and the graph is made
 * again with files, bound as before. This is the one step that turns a
 * resolution into content.
 *
 * - A package already holding its files that reaches no node without them
 *   comes back as itself.
 * - A root whose content is no package (a target that builds files, a
 *   program) comes back as that content, its sources as they stand.
 * - A package built in the project takes the version its build gave it.
 * - A target's dependency on a target that builds files is left out.
 *
 * Rejects with {@link TargetNotPackageError} where a dependency that must be
 * a package is bound to a target that builds none: any dependency of a
 * package that is no target's node, and a target's dependency on a
 * reader's reference.
 */
export function materializePackages(
  roots: ReadonlyArray<Package>
): Computable<Array<PackageFileSet | ReadonlyArray<SourceRef | FileSetRef>>>;
/** As above, for roots known to be packages: a reader's. */
export function materializePackages(roots: ReadonlyArray<Package>, packages: true): Computable<PackageFileSet[]>;
export function materializePackages(
  roots: ReadonlyArray<Package>
): Computable<Array<PackageFileSet | ReadonlyArray<SourceRef | FileSetRef>>> {
  return materializeGraph(roots, false);
}

/**
 * Give each of `roots`, and each package it reaches, what a description needs
 * of it (see context/Description): as {@link materializePackages} does, except
 * that a target whose rule describes it is its description, a
 * {@link DescribedPackage}, in place of its build. A target whose description
 * fails is left out — a root as no sources, an edge to it unbound — so a
 * description shows all it can; the failure is the target's own to report.
 */
export function describePackages(
  roots: ReadonlyArray<Package>
): Computable<Array<PackageFileSet | ReadonlyArray<SourceRef | FileSetRef>>> {
  return materializeGraph(roots, true);
}

/** Materialize `roots` and what they reach, describing a target that describes itself where `describe` is set. */
function materializeGraph(
  roots: ReadonlyArray<Package>,
  describe: boolean
): Computable<Array<PackageFileSet | ReadonlyArray<SourceRef | FileSetRef>>> {
  const all = reachableNodes(roots);
  const nodes = all.filter((pkg): pkg is ResolvedNode => pkg instanceof ResolvedNode);
  if (nodes.length === 0) {
    return Computable.resolve(roots as PackageFileSet[]);
  }
  /* A package holding its files is rebuilt only where it reaches one that
   * does not; found by walking back from the nodes. */
  const dependents = new Map<Package, Package[]>();
  for (const pkg of all) {
    for (const dep of pkg.packages) {
      dependents.set(dep, [...(dependents.get(dep) ?? []), pkg]);
    }
  }
  const rebuilt = new Set<Package>(nodes);
  const queue: Package[] = [...nodes];
  for (let i = 0; i < queue.length; i++) {
    for (const dependent of dependents.get(queue[i]) ?? []) {
      if (!rebuilt.has(dependent)) {
        rebuilt.add(dependent);
        queue.push(dependent);
      }
    }
  }
  const describing = (node: ResolvedNode): boolean => describe && node.content.describe !== undefined;
  return Computable.forAll(
    nodes.map(node =>
      describing(node) ? node.content.describe!().then(description => description, toleratingFailure(undefined)) : node.content.files()
    ),
    (...files: Array<FileSet | ReadonlyArray<SourceRef | FileSetRef> | undefined>) => {
      const content = new Map<Package, FileSet | ReadonlyArray<SourceRef | FileSetRef>>();
      const descriptions = new Map<Package, FileSet>();
      /* The targets whose description failed. */
      const failed = new Set<Package>();
      nodes.forEach((node, i) => {
        const found = files[i];
        if (!describing(node)) {
          content.set(node, found!);
        } else if (found === undefined) {
          failed.add(node);
        } else {
          descriptions.set(node, found as FileSet);
        }
      });
      const builder = new PackageGraphBuilder();
      const made = new Map<Package, PackageFileSet>();
      /* A node's content where that is no package (what a target built as
       * files, or a program): its sources, as they stand. */
      const plain = (pkg: Package): ReadonlyArray<SourceRef | FileSetRef> | undefined => {
        const files = content.get(pkg);
        if (!(pkg instanceof ResolvedNode) || files === undefined || files instanceof PackageFileSet) {
          return undefined;
        }
        /* The node's origin stood in for the build: the built files' own
         * origin replaces its last step, under the steps added since. */
        return (files instanceof FileSet ? [files] : files).map(source => {
          const origin = source instanceof FileSet ? rootedAt(pkg.origin, source.origin) : undefined;
          return origin === undefined ? source : (source as FileSet).withOrigin(origin);
        });
      };
      const withFiles = (pkg: Package): PackageFileSet => {
        if (!rebuilt.has(pkg)) {
          return pkg as PackageFileSet;
        }
        let held = made.get(pkg);
        const description = descriptions.get(pkg);
        if (held === undefined && description !== undefined) {
          held = builder.node(description, pkg.packageName, pkg.version, pkg.origin, true);
          made.set(pkg, held);
          builder.wire(held, wiredDependencies(pkg));
        }
        if (held === undefined) {
          const files = (content.get(pkg) ?? pkg) as FileSet;
          /* A package built in the project states no version before it is
           * built: it has the one its build gave it. */
          const version = pkg.version ?? (files instanceof PackageFileSet ? files.version : undefined);
          const builds = pkg instanceof ResolvedNode ? pkg.content.builds : undefined;
          /* Named as its content names it: whatever renamed the node renamed
           * its content too. */
          const name = files instanceof PackageFileSet ? files.packageName : pkg.packageName;
          held = builder.node(files, name, version, builds === undefined ? pkg.origin : rootedAt(pkg.origin, files.origin));
          made.set(pkg, held);
          builder.wire(held, wiredDependencies(pkg));
        }
        return held;
      };
      /* A package's dependencies, each bound to its package with files. */
      function wiredDependencies(pkg: Package): Array<Dependency<PackageFileSet>> {
        const builds = pkg instanceof ResolvedNode ? pkg.content.builds : undefined;
        return pkg.dependencies.flatMap((dep): Array<Dependency<PackageFileSet>> => {
          const bound = dep.package;
          if (bound === undefined || failed.has(bound)) {
            return [unbound(dep)];
          }
          if (plain(bound) === undefined) {
            return [boundTo(dep, withFiles(bound))];
          }
          /* What a package that is no target's node requires must be a
           * package, as must what a target requires by a reference to a
           * repository's package; a target's dependency on a target that
           * builds files is left out. */
          if (builds === undefined) {
            throw new TargetNotPackageError(pkg, bound);
          }
          if (dep.reference instanceof ResolvableRef) {
            throw new TargetNotPackageError(dep.reference, bound);
          }
          return [];
        });
      }
      const result = roots.map(root => (failed.has(root) ? [] : (plain(root) ?? withFiles(root))));
      builder.seal();
      return result;
    }
  );
}

/**
 * A package built in the project, as a description refers to it
 * (context/Description): its identity and its dependencies, with its own
 * description in place of its files — so that describing a target describes,
 * and does not build, the packages it requires. Its description is a target's
 * as the Build Server Protocol shapes one
 * (https://build-server-protocol.github.io/docs/specification#buildtarget).
 */
export class DescribedPackage extends PackageFileSet {}

/**
 * A projection pending over a package of a collection, while the collection is
 * resolved: what a {@link FileSetRef} over a package is until the package has
 * its files.
 */
export class ProjectedPackage {
  constructor(
    public readonly base: Package,
    public readonly projections: ReadonlyArray<IProjection>,
    public readonly miss?: Miss
  ) {}
}

/**
 * A collection's source, resolved. It is as {@link Materialized}, except that
 * a package may be a {@link ResolvedNode} (resolved and wired, its files not
 * yet had) or a {@link ProjectedPackage}; and a target whose files alone a
 * list extracts is still its {@link TargetRef}, not built.
 */
export type Resolved = Materialized | ResolvedNode | ProjectedPackage | TargetRef;
