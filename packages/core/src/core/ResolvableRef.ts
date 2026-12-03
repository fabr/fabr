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

import { FabrError } from "./Errors";
import { FileSetRef } from "./FileSetRef";
import type { FileSet } from "./FileSet";
import { Dependency, isBuild, isPackage, Package, PackageFileSet, ProjectedPackage, ResolvedNode } from "./PackageFileSet";
import { chainSteps } from "./Provenance";
import type { Name } from "./Name";
import type { Requirement } from "../resolver/Types";
import { markerOf, variantName } from "../resolver/Requirement";
import { IProjection, Miss, NO_REFERENCE_FIELDS, Reference, ReferenceFields } from "./Reference";
import type { RefSource } from "./RepositoryReader";
import type { SourceRef } from "./Namespace";

/**
 * A reference into a repository: a requirement addressed to its `source`,
 * possibly narrowed by projections, and not yet resolved. References are
 * carried unchanged through property and target lookup to the consuming
 * target's collection point, which resolves them together.
 */
export class ResolvableRef extends Reference implements Requirement {
  /** The package named, within {@link source}. */
  public readonly name: string;
  /** The version or range of it wanted, as written; absent where the
   *  repository's references state none (a catalog member). */
  public readonly versionConstraint: string | undefined;
  /** The variant of the selected version it names, where it names one (see {@link Requirement.variant}). */
  public readonly variant?: string;

  /**
   * Make the reference `identity` writes, addressed to `source`, made of
   * `fields` beside it; by default the override marker and rename `identity`
   * carries.
   */
  constructor(
    public readonly source: RefSource,
    identity: Requirement,
    fields: ReferenceFields = { ...NO_REFERENCE_FIELDS, override: identity.override, renameTo: identity.renameTo },
    /** The name the repository was reached by, as written (`@deps`), stamped
     *  where the reference is looked up. Display only: the resolution layer
     *  names the repository by it in suggestions and progress. */
    public readonly repositoryName?: string
  ) {
    super(fields);
    this.name = identity.name;
    this.versionConstraint = identity.versionConstraint;
    if (identity.variant !== undefined) {
      this.variant = identity.variant;
    }
  }

  /** The name what this reference names is required as: the rename written
   * on it, or its own, and for a variant, the variant's name under it. */
  public override get localName(): string {
    return this.variant === undefined ? super.localName : variantName(super.localName, this.variant);
  }

  /**
   * Make the reference a whole written name makes, in a repository whose
   * references state no version and project nowhere: the name's text, and the
   * rename written on it.
   */
  public static written(source: RefSource, name: Name): ResolvableRef {
    return new ResolvableRef(source, {
      name: name.toBaseString(),
      versionConstraint: undefined,
      renameTo: name.getRenameTo()?.toUnmaskedString(),
    });
  }

  /** The reference as written — the display form for messages. */
  public toString(): string {
    const name = this.variant === undefined ? this.name : variantName(this.name, this.variant);
    const identity = this.versionConstraint === undefined ? name : `${name}:${this.versionConstraint}${markerOf(this.override)}`;
    return this.renameTo === undefined ? identity : `${identity} -> ${this.renameTo}`;
  }

  /** @return a copy carrying the written repository name `repositoryName`, or
   * this reference itself where it has one already and `replacing` is false. */
  public override withRepositoryName(repositoryName: string, replacing = true): this {
    return !replacing && this.repositoryName !== undefined
      ? this
      : (new ResolvableRef(this.source, this, this.fields, repositoryName) as this);
  }

  protected withFields(fields: ReferenceFields): this {
    return new ResolvableRef(this.source, this, fields, this.repositoryName) as this;
  }

  /**
   * Chain this reference's provenance steps onto `base`, what it resolved to,
   * where that is plain content. A package is returned as it is: its
   * provenance is its resolution's, which carries the reference's steps.
   */
  public stampProvenance<T extends FileSet | ResolvedNode>(base: T): T {
    if (this.steps.length === 0 || isPackage(base)) {
      return base;
    }
    const origin = chainSteps(this.steps, base.origin);
    return origin ? (base.withOrigin(origin) as T) : base;
  }

  /**
   * Make `base`, what this reference resolved to, its result: provenance
   * stamped on plain content, a package rename written on the reference
   * applied, and any projections left pending over it, as a
   * {@link ProjectedPackage} over a resolved node or a {@link FileSetRef} over
   * files. No projection is applied here.
   */
  public applyTo(base: FileSet | ResolvedNode): FileSet | ResolvedNode | FileSetRef | ProjectedPackage {
    const renameTo = this.renameTo;
    const stamped = this.stampProvenance(base);
    /* A rename written before any projection renames the package, here; one
     * written after a projection rides that projection (see find) and renames
     * the files it selects. The repository splits its reference before the
     * first projection, so a rename reaches only one of the two. */
    return renamedAndProjected(stamped, { renameTo, projections: this.projections }, this.toString());
  }
}

/**
 * Apply the rename and projections written on a reference to `base`, what it
 * resolved to, its provenance already stamped: the package renamed, then the
 * projections left pending over it, as a {@link ProjectedPackage} over a node
 * and a {@link FileSetRef} over files. `shown` names the reference in a
 * message, and `miss` is the error where the projections select nothing.
 */
export function renamedAndProjected(
  base: FileSet | ResolvedNode,
  fields: { renameTo?: string; projections: ReadonlyArray<IProjection>; miss?: Miss },
  shown: string
): FileSet | ResolvedNode | FileSetRef | ProjectedPackage {
  const named = fields.renameTo === undefined ? base : renamedAs(base, fields.renameTo, shown);
  if (fields.projections.length === 0) {
    return named;
  }
  return named instanceof ResolvedNode
    ? new ProjectedPackage(named, fields.projections, fields.miss)
    : new FileSetRef(named, fields.projections, fields.miss);
}

/** A source for a reference no repository vends: one made for a test, with no read face. */
const NO_SOURCE = {} as RefSource;

/**
 * TEST SUPPORT. Make a {@link Dependency} on each of `deps`, asked for by the
 * package's own name through a reference no repository vends, where a
 * collection point would have bound it.
 */
export function dependenciesOn<P extends Package>(...deps: P[]): Array<Dependency<P>> {
  return deps.map(dep => ({
    reference: new ResolvableRef(NO_SOURCE, { name: dep.packageName, versionConstraint: undefined }),
    package: dep,
  }));
}

/**
 * Rename `source` to `renameTo`, as a `-> name` written on a reference renames
 * what it resolves to:
 * - a package is renamed;
 * - a target's node takes the name, and its build must be a package: its
 *   files reject where it is not;
 * - a reference with no projection carries the rename, and what it resolves
 *   to is renamed when it is resolved ({@link ResolvableRef.applyTo},
 *   {@link TargetRef}).
 *
 * Throws for anything else (a runnable, plain files or a node read for them,
 * a reference with a projection), which has no name to rename. `written`
 * names the reference the rename was written on, for the error.
 */
export function renamedAs(source: FileSet, renameTo: string, written: string): FileSet;
export function renamedAs<T extends FileSet | ResolvedNode>(source: T, renameTo: string, written: string): T;
export function renamedAs(source: SourceRef, renameTo: string, written: string): SourceRef;
export function renamedAs(source: SourceRef | ResolvedNode, renameTo: string, written: string): SourceRef | ResolvedNode;
export function renamedAs(source: SourceRef | FileSetRef, renameTo: string, written: string): SourceRef | FileSetRef;
export function renamedAs(
  source: SourceRef | FileSetRef | ResolvedNode,
  renameTo: string,
  written: string
): SourceRef | FileSetRef | ResolvedNode {
  const noPackage = (): Error =>
    new FabrError(`'${written}' does not deliver a package, so there is no name for '-> ' to rename`).withHelp(
      "a rename on a reference that delivers files must name what it selects ('ref:pattern -> template')"
    );
  if (isBuild(source)) {
    /* Under another name the node is a package of that name, a build apart
     * from the target's own (its key says so), with the target's files. Whether
     * the build is a package is known only once it is built. */
    const renamed = source.withPackageName(renameTo);
    const { content } = renamed;
    return renamed.withContent({
      ...content,
      files: () =>
        content.files().then(files => {
          if (!(files instanceof PackageFileSet)) {
            throw noPackage();
          }
          return files;
        }),
    });
  }
  if (source instanceof ResolvedNode && source.content.plain === true) {
    throw noPackage();
  }
  if (isPackage(source)) {
    return source.withPackageName(renameTo);
  }
  if (source instanceof Reference && source.projections.length === 0) {
    return source.withRenameTo(renameTo);
  }
  throw noPackage();
}
