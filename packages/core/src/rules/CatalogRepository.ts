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

import type { SecureString } from "../core/SecureString";
import { Computable } from "../core/Computable";
import { FileSet, FileSource } from "../core/FileSet";
import {
  Dependency,
  dependencyName,
  isPackage,
  Package,
  PackageFileSet,
  ResolvedNode,
  UsedFor,
  isBuild,
} from "../core/PackageFileSet";
import { TargetRef, TargetSource, Unbuilt } from "../core/TargetRef";
import { Namespace, SourceRef } from "../core/Namespace";
import { DefaultNamespace } from "../core/DefaultNamespace";
import { ResolvableRef } from "../core/ResolvableRef";
import { ResolvedCollection } from "../resolver/Types";
import { describeProvenance } from "../core/Provenance";
import { FabrError, RequirementResolutionError } from "../core/Errors";
import type { Credential } from "../core/Credential";
import { Name } from "../core/Name";
import { compareText } from "../support/Functional";
import { Reference } from "../core/Reference";
import { RequiredSources, ResolutionSpec, ResolvedRequirements, TargetContext, Unmaterialized } from "../context/index";
import { BUILD_OVERRIDE, isFilesOperation, isContentOperation } from "../model/Constraints";
import { pinnedAlone, readForFiles } from "../context/CollectionPoint";
import { resolveSelection } from "../resolver/PackageResolver";
import { RepositoryImplementation, RepositoryRegistration } from "./Types";

/**
 * A catalog entry: the reference written in `deps`, and the package it
 * resolved to in the catalog's collection, its requirements bound as that
 * collection bound them (a build unbuilt).
 */
interface CatalogEntry {
  readonly reference: Reference;
  readonly source: Package;
}

/** The catalog's entries, by the name each is addressed as, and the collection
 * they were resolved in. */
interface ResolvedCatalog {
  readonly entries: ReadonlyMap<string, CatalogEntry>;
  readonly collection: ResolvedCollection;
}

/**
 * The repository a `catalog` declaration is: a named set of requirements (its
 * `deps`) resolved together, which every consumer takes its versions from.
 * `deps` are the catalog's requirements, read under `build` and resolved as a
 * target's are, once for each of a consumer's two collections (`build` and
 * `run`; once for both where they resolve alike).
 *
 * Each entry is addressed by its package name, or the name a written rename
 * gives it (`@npm:typescript:6.0.0-beta -> typescript-6`), so two versions of
 * one package may be entries under two names. A reference `@cat:pkg` is a
 * target of the catalog: the entry as the catalog resolved it, one node for
 * both of a consumer's collections, its requirements bound as the catalog
 * bound them (under `files`, the entry read alone at the catalog's version;
 * under `run`, the target the entry names, see {@link memberTarget}). The
 * catalog fetches and builds nothing of its own.
 */
export class CatalogRepository extends DefaultNamespace implements TargetSource {
  constructor(
    /** The catalog declaration's context, in the configuration this instance was made in. */
    private readonly context: TargetContext,
    /* The entries as each of a consumer's collections resolved them. */
    private readonly sides: ReadonlyMap<UsedFor, ResolvedCatalog>
  ) {
    super();
  }

  private get catalogName(): string {
    return this.context.name;
  }

  /** Make the reference to the member `address`: under `run`, to the
   * target the member is, named `<catalog>:<address>` in this configuration
   * (see {@link memberTarget}); else to the member, a target of the catalog. */
  private memberRef(address: string): TargetRef {
    return this.context.operation === "run"
      ? this.context.getTargetRef(`${this.catalogName}:${address}`, () => this.memberTarget(address))
      : new TargetRef(this, address);
  }

  /**
   * Get the target the member `address` is under `run`: its entry looked up
   * in this configuration (a version's target, a target of the project, a
   * repository's own target), which the configuration resolves under the
   * member's name, so its requirement on itself under `build` is the member
   * as the catalog bound it. Rejects where the entry names no one target
   * here.
   */
  private memberTarget(address: string): Computable<TargetRef> {
    return Computable.resolve(address)
      .then(name => this.context.lookupReference(this.entryFor(name, this.sides.get("build")!).reference))
      .then(sources => {
        const [target] = sources;
        if (sources.length !== 1 || !(target instanceof TargetRef)) {
          throw new FabrError(`'${this.catalogName}:${address}' is no program`);
        }
        return target;
      });
  }

  /** Look up the entry the target `name` names. Throws a
   *  RequirementResolutionError, naming the reference and listing the
   *  entries, where there is none. */
  private entryFor(name: string, { entries }: ResolvedCatalog): CatalogEntry {
    const entry = entries.get(name);
    if (!entry) {
      throw new RequirementResolutionError(
        [new TargetRef(this, name)],
        new FabrError(`Catalog ${this.catalogName} has no member '${name}'`).withHelp(
          entries.size > 0 ? `it pins: ${[...entries.keys()].sort().join(", ")}` : "the catalog pins nothing"
        )
      );
    }
    return entry;
  }

  /** Look up the member `address` ({@link memberRef}), or undefined where the catalog has none. */
  protected lookup(address: string): TargetRef | undefined {
    return this.sides.get("build")!.entries.has(address) ? this.memberRef(address) : undefined;
  }

  /** Get the catalog's members' addresses, in code-unit order; none under an
   *  operation whose children are not content. */
  protected override getNames(): string[] {
    if (!isContentOperation(this.context.operation)) {
      return [];
    }
    return [...this.sides.get("build")!.entries.keys()].sort(compareText);
  }

  /** Make the error for a name that is no member, listing the members. */
  protected override unknownName(name: Name): Error {
    const address = name.withoutMarker().getLiteralPrefix().split(":")[0];
    const { entries } = this.sides.get("build")!;
    return new RequirementResolutionError(
      [new TargetRef(this, address)],
      new FabrError(`Catalog ${this.catalogName} has no member '${address}'`).withHelp(
        entries.size > 0 ? `it pins: ${[...entries.keys()].sort().join(", ")}` : "the catalog pins nothing"
      )
    );
  }

  /**
   * Get the node of the member the target `name` names, under this
   * instance's operation: under `files` (and `doc`, `sources`), the member
   * read alone at the catalog's version; under any other, the member as the
   * catalog bound it, for both of a consumer's collections. Made once per
   * name. Rejects where it names no member.
   */
  public resolvedTarget(name: string): Computable<ResolvedNode> {
    return this.context.resolvedTarget(`${this.catalogName}:${name}`, () => this.memberNode(name));
  }

  /** Make the node of the member the target `name` names (see {@link resolvedTarget}). */
  private memberNode(name: string): Computable<ResolvedNode> {
    const build = this.sides.get("build")!;
    const entry = this.entryFor(name, build);
    const operation = this.context.operation;
    if (isFilesOperation(operation)) {
      const { reference } = entry;
      /* Read alone at the catalog's version, as the reader that chose it
       * resolves it in this configuration (what it publishes for `doc` or
       * `sources`). */
      return reference instanceof ResolvableRef
        ? pinnedAlone(build.collection, reference).then(alone => this.resolvedHere(reference, alone))
        : Computable.resolve(asNode(readForFiles(entry.source)));
    }
    const run = this.entryFor(name, this.sides.get("run")!);
    return Computable.resolve(bothUsages(asNode(entry.source), asNode(run.source)));
  }

  /** Resolve `alone`, the version chosen for `reference`, as `reference`'s
   * repository, looked up again in this configuration, resolves it. Throws
   * where the reference names no one reader here. */
  private resolvedHere(reference: ResolvableRef, alone: ResolvedNode): Computable<ResolvedNode> {
    return this.context.lookupReference(reference).then(sources => {
      const [here, ...rest] = sources;
      if (!(here instanceof ResolvableRef) || rest.length > 0) {
        throw new FabrError(`internal: ${this.catalogName}'s entry '${reference.toString()}' names no one reader here`);
      }
      return resolveSelection(here.source, alone);
    });
  }
}

/** @return `pkg` as a node: itself, or a package in hand as a node holding it. */
function asNode(pkg: Package | FileSet): ResolvedNode {
  if (pkg instanceof ResolvedNode) {
    return pkg;
  }
  const content = {
    key: pkg instanceof PackageFileSet ? pkg.toManifestHash() : `files ${pkg.toManifestHash()}`,
    files: () => Computable.resolve(pkg),
  };
  return pkg instanceof PackageFileSet
    ? new ResolvedNode(content, pkg.packageName, pkg.version, pkg.dependencies, pkg.origin)
    : new ResolvedNode({ ...content, plain: true }, "", undefined, [], pkg.origin);
}

/**
 * @return one node for the member `build` and `run` are as a consumer's two
 * collections resolved it: `build` itself where they bind every requirement
 * alike, else `build` with each requirement the two bind differently marked
 * for its own collection alone.
 */
function bothUsages(build: ResolvedNode, run: ResolvedNode): ResolvedNode {
  if (build === run) {
    return build;
  }
  /* An edge both sides bind alike is shared; any other is marked for its own side. */
  const alike = (dep: Dependency, other: ReadonlyArray<Dependency>): boolean =>
    dep.usage === undefined &&
    other.some(them => them.usage === undefined && dependencyName(them) === dependencyName(dep) && them.package === dep.package);
  const dependencies = [
    ...build.dependencies.map((dep): Dependency => (alike(dep, run.dependencies) ? dep : { ...dep, usage: dep.usage ?? "build" })),
    ...run.dependencies
      .filter(dep => dep.usage !== "build" && !alike(dep, build.dependencies))
      .map((dep): Dependency => ({ ...dep, usage: "run" })),
  ];
  return dependencies.every((dep, index) => dep === build.dependencies[index]) && dependencies.length === build.dependencies.length
    ? build
    : build.copy({ dependencies });
}

/** The catalog's requirement each of a consumer's collections is answered from, by collection. */
const SIDE_REQUIREMENTS = new Map<UsedFor, string>([
  ["build", "deps"],
  ["run", "run_deps"],
]);

/**
 * State the catalog's requirements: its `deps`, read under `build` whatever
 * the catalog is consumed under, for each of a consumer's collections, each
 * entry checked as written first.
 */
function catalogRequirements(context: TargetContext): ResolutionSpec {
  const deps = context.getPackageProperty("deps", BUILD_OVERRIDE).then(read => {
    checkEntries(context, read.sources);
    return read;
  });
  return { build: { [SIDE_REQUIREMENTS.get("build")!]: deps }, run: { [SIDE_REQUIREMENTS.get("run")!]: deps } };
}

/**
 * Throw for an entry the catalog cannot hold, as written: one projecting into a
 * package, a reference to another catalog's member, and one naming no package
 * (a fetch table).
 */
function checkEntries(context: TargetContext, sources: ReadonlyArray<SourceRef | Unbuilt>): void {
  /* An entry projecting into a package (`@npm:pkg:1.0.0:lib/*`,
   * `mylib:build/*`) would be plain files, not a package. */
  const projected = sources.find(
    (source): source is ResolvableRef | TargetRef =>
      (source instanceof ResolvableRef || source instanceof TargetRef) && source.projections.length > 0
  );
  if (projected) {
    throw new FabrError(`Catalog entry '${projected.toString()}' projects into a package`).withHelp(
      "a catalog pins whole packages — project at the point of use instead (`@catalog:pkg:path`)"
    );
  }
  const member = sources.find(
    (source): source is TargetRef => source instanceof TargetRef && source.source instanceof CatalogRepository
  );
  if (member) {
    throw new RequirementResolutionError(
      [member],
      new FabrError(`Catalog entry '${member.toString()}' is a member of another catalog`).withHelp(
        "a catalog cannot pin another catalog's members — pin the package directly here, or reference the other catalog's member at the point of use"
      )
    );
  }
  /* Anything neither a reference nor a package (a fetch table) names no
   * package. */
  const inert = sources.find(source => !(source instanceof Reference) && !isPackage(source));
  if (inert) {
    throw new FabrError(`Catalog ${context.name} has an entry that names no packages`).withHelp(
      "each entry must name specific packages — an external requirement (`@npm:pkg:1.2.3`) or a built package target; a bare repository reference pins nothing"
    );
  }
}

/**
 * Key the entries of the catalog's requirement `requirement`, resolved, by the
 * name each is addressed as: its package name, or the alias a written rename
 * gives it. Each entry is the reference written and the package the
 * collection resolved it to, a build unbuilt. An alternate (`?`) is no entry,
 * and one build written twice is one entry. Throws for an entry that resolved
 * to something other than a package or for no reference, and for a package
 * not built in the project that has no version.
 */
function catalogOf(catalogName: string, requirements: ResolvedRequirements, requirement: string): ResolvedCatalog {
  const collection = requirements.collectionOf(requirement);
  const entries = new Map<string, CatalogEntry>();
  (requirements.entries.get(requirement) ?? []).forEach(({ source, reference }) => {
    if (!isPackage(source) || reference === undefined) {
      const from = source instanceof FileSet ? describeProvenance(source.origin) : undefined;
      throw new FabrError(`Catalog ${catalogName} has an entry with no name to address it by${from ? ` (${from})` : ""}`).withHelp(
        "a catalog entry is a package requirement (`@npm:pkg:1.2.3`) or a target, addressed by its name"
      );
    }
    const built = isBuild(source);
    if (!built && source.version === undefined) {
      throw new RequirementResolutionError(
        [reference],
        new FabrError(`Catalog entry '${reference.toString()}' is a package with no version`).withHelp(
          "a catalog holds versions of packages; reference this one directly at the point of use"
        )
      );
    }
    entries.set(source.packageName, { reference, source });
  });
  return { entries, collection };
}

/** Make the catalog a `catalog` declaration is, from its resolved requirements. */
function createCatalog(
  context: TargetContext,
  _url: SecureString | undefined,
  _credential: Credential | undefined,
  requirements: Unmaterialized<Record<string, RequiredSources>>
): Computable<Namespace> {
  return Computable.resolve(undefined).then(
    () =>
      new CatalogRepository(
        context,
        new Map(
          [...SIDE_REQUIREMENTS].map(([side, requirement]) => [side, catalogOf(context.name, requirements.resolved, requirement)])
        )
      )
  );
}

/** The implementation STD.fabr's `repository` declaration names. */
const catalogImplementation = {
  requirements: catalogRequirements,
  provider: createCatalog,
  /* Every package the catalog pins, with what each requires, fetched as its `deps` are collected. */
  build(_repository: Namespace, requirements: Unmaterialized<Record<string, RequiredSources>>): Computable<FileSource[]> {
    return requirements.materialize(SIDE_REQUIREMENTS.get("build")!) as Computable<FileSource[]>;
  },
} satisfies RepositoryImplementation;

export const catalogRepositoryRegistration: RepositoryRegistration = { type: "catalog", ...catalogImplementation };

export default catalogImplementation;
