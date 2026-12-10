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
import { FabrError } from "./Errors";
import type { FileSet } from "./FileSet";
import type { Dependency } from "./PackageFileSet";
import type { PublishableFileSet } from "./PublishableFileSet";
import type { ITaskReport } from "../support/Execute";

/**
 * The write face of a repository, carried by every {@link RepositoryPublishRef}
 * it vends. Each member of a `sync` is packaged by its destination
 * ({@link package}), given every coordinate of the release, so the ecosystem's
 * packaging policy (rewriting a dependency on another member, refusing one
 * that cannot be resolved) is the destination's. The order of uploads
 * (dependencies first, skipping what depends on a failed upload) is not: the
 * sync orders them and the driver uploads them, by what each carrier
 * says it provides and depends on (`provides`/`dependsOn`). `package` is pure
 * and cached, so building or `cat`-ing its result is a dry run; `publish` is
 * the one upload, to this repository's `url`, and is never cached.
 */
export interface RepositoryWriter {
  /**
   * Package `member` into this destination's wire form (npm: a
   * `package/`-rooted `.tgz` and the final manifest); the carrier's files are
   * the artifact uploaded.
   * `release` is every coordinate the whole sync assigns, across all
   * destinations: npm rewrites a member's manifest dependency on a release
   * member to its assigned version, reading the coordinates addressed to npm
   * destinations (its own destination's taking precedence over another's)
   * and ignoring addresses it does not understand. How to rewrite, and whether
   * a dependency on a built but unpublished package is an error, is the
   * ecosystem's. Pure and cached.
   */
  package(
    member: PublishMember,
    release: readonly RepositoryPublishRef[],
    /** The coordinates the whole release publishes each target of the project
     *  at, by the target's name (a variant of a set by the variant's), for a
     *  member whose dependency on a target is recorded as that target's
     *  coordinate. */
    targets: ReadonlyMap<string, readonly RepositoryPublishRef[]>
  ): Computable<PublishableFileSet>;

  /**
   * Get the coordinate the variant `variant` of the variant set `set`, which a
   * sync publishes at `destination`, is published at: `destination` with the
   * set's name, where the coordinate names it, replaced by the variant's (npm:
   * the package `@npm:<variant>:<version>`; Maven: the artifact, or a
   * classifier, `<group>:<artifact>/<variant>:<version>`). Throws where
   * `destination` does not name the set, or the variant's name is no valid
   * address there. Absent, this repository publishes no variant set.
   */
  variantRef?(destination: RepositoryPublishRef, set: string, variant: string): RepositoryPublishRef;

  /**
   * @return the members this repository publishes beside one published at
   * `destination` where the sync declares none at their coordinates: each its
   * coordinate and the operation its content is built under, from the declared
   * member's content (a Maven repository's `-sources.jar`, built under
   * `sources`). A member whose content is no target of a type with a rule for
   * that operation has none of it. Omitted, none.
   */
  attachments?(destination: RepositoryPublishRef): readonly PublishAttachment[];

  /**
   * Upload one {@link package} result to this repository's `url`: the
   * envelope, the credential, and what counts as already published, nothing
   * about the rest of the release. The repository finds its own credential; no
   * token is passed in. `report` is the upload's task, which may report its
   * progress.
   */
  publish(artifact: PublishableFileSet, report: ITaskReport): Computable<PublishStatus>;

  /**
   * Upload every {@link package} result of a release addressed to this
   * repository at once, in place of {@link publish} for each, returning each
   * one's status, parallel to `artifacts`: for a destination that takes a
   * release as one upload. Rejects where the upload fails, which fails every
   * artifact. Omitted, each artifact is uploaded on its own.
   */
  publishBatch?(artifacts: readonly PublishableFileSet[], report: ITaskReport): Computable<PublishStatus[]>;
}

/** A member a repository publishes beside one a sync declares ({@link RepositoryWriter.attachments}). */
export interface PublishAttachment {
  /** Its coordinate. */
  destination: RepositoryPublishRef;
  /** The operation its content is built under, from the declared member's content. */
  operation: string;
}

/** One member of a destination's publish batch: where the content goes (the
 *  vended publish ref) and the built content to publish there. */
export interface PublishMember {
  readonly destination: RepositoryPublishRef;
  /** The member's content: where it is one package, that package as its build
   *  made it, with the dependencies that build bound (a
   *  {@link PackageFileSet}); otherwise its files. */
  readonly content: FileSet;
  /** Where the member is a variant of a variant set, what selects it
   *  ({@link VariantSelection}); a destination that cannot express it refuses it. */
  readonly variant?: VariantSelection;
  /** Where the destination publishes variant sets ({@link
   *  RepositoryWriter.variantRef}), each dependency of the member's package on
   *  one ({@link PublishedVariantSet}). */
  readonly variantSets?: readonly PublishedVariantSet[];
}

/** What selects a variant of a set: the guard on its name, each property's
 *  pattern, where one is written; else the configuration it is built in, each
 *  property's value. */
export interface VariantSelection {
  readonly guard?: ReadonlyArray<readonly [key: string, pattern: string]>;
  readonly configuration: ReadonlyArray<readonly [key: string, value: string]>;
}

/** A variant set a member's package requires ({@link PublishMember.variantSets}). */
export interface PublishedVariantSet {
  /** The set's name, as its declaration names it. */
  readonly name: string;
  /** The package's dependency on it: how it requires the set. */
  readonly dependency: Dependency;
  /** Each variant, in code-unit order of name. */
  readonly variants: ReadonlyArray<PublishedVariant>;
}

/** One variant of a {@link PublishedVariantSet}: its name, which takes the set's name's place in its coordinate, and what selects it. */
export interface PublishedVariant extends VariantSelection {
  readonly name: string;
}

/** The outcome of a successful {@link RepositoryWriter.publish}: uploaded;
 *  uploaded and held by the repository until someone approves it there; or
 *  the coordinate already held the content, which is also a success. A
 *  failure rejects. */
export type PublishStatus = "published" | "staged" | "already-synced";

/**
 * A publish address: where a `sync` member's content goes, vended and so
 * validated by the destination ({@link Namespace.getPublishRef}).
 * The write counterpart of {@link ResolvableRef}, without projections or
 * provenance steps, and never resolved. A destination's address is its `name`
 * (a file destination's path); a package destination's coordinate adds the
 * version it assigns ({@link PackagePublishRef}).
 */
export class RepositoryPublishRef {
  /** The address, within {@link source}. */
  public readonly name: string;

  constructor(
    public readonly source: RepositoryWriter,
    coordinate: { readonly name: string },
    /** The name the destination repository is declared as (`@npm`), attached
     *  where the coordinate is looked up. Display only: it completes the
     *  written coordinate (`@npm:name:version`). */
    public readonly repositoryName?: string
  ) {
    this.name = coordinate.name;
  }

  /** @return a copy carrying `repositoryName`. */
  public withRepositoryName(repositoryName: string): RepositoryPublishRef {
    return new RepositoryPublishRef(this.source, this, repositoryName);
  }

  /** @return the coordinate as written, for a message, with the repository's
   *  name where it is known. */
  public toString(): string {
    return this.repositoryName === undefined ? this.coordinate() : `${this.repositoryName}:${this.coordinate()}`;
  }

  /** Render the coordinate as written within the repository. */
  protected coordinate(): string {
    return this.name;
  }
}

/** A package destination's publish coordinate: a package and the exact version it assigns. */
export class PackagePublishRef extends RepositoryPublishRef {
  /** The exact version it assigns. */
  public readonly version: string;

  constructor(source: RepositoryWriter, coordinate: { readonly name: string; readonly version: string }, repositoryName?: string) {
    super(source, coordinate, repositoryName);
    this.version = coordinate.version;
  }

  public override withRepositoryName(repositoryName: string): PackagePublishRef {
    return new PackagePublishRef(this.source, this, repositoryName);
  }

  protected override coordinate(): string {
    return `${this.name}:${this.version}`;
  }
}

/** @return the package coordinates among `refs`: those a package destination assigns. */
export function packageCoordinates(refs: ReadonlyArray<RepositoryPublishRef>): PackagePublishRef[] {
  return refs.filter((ref): ref is PackagePublishRef => ref instanceof PackagePublishRef);
}

/** Get `ref` as the package coordinate a package destination vended it as. Throws where it is no package coordinate. */
export function packageCoordinateOf(ref: RepositoryPublishRef): PackagePublishRef {
  if (!(ref instanceof PackagePublishRef)) {
    throw new FabrError(`internal: '${ref.toString()}' is not a package coordinate`);
  }
  return ref;
}
