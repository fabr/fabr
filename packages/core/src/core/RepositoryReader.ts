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
import type { ExpectedDigest } from "../support/Integrity";
import type { FileSet } from "./FileSet";
import type { PackageFileSet, ResolvedNode, UsedFor } from "./PackageFileSet";
import type { RequirementSource, Selected } from "../resolver/Types";
import type { PackageFormat } from "../resolver/PackageFormat";
import type { SyntheticTarget } from "../context/TargetContext";

/** What a repository publishes about one exact package version besides its
 * files: the licence it declares, as the repository states it (an SPDX
 * expression, a licence's name), and the digests of its content. Read for a
 * bill of materials, never for a build. */
export interface IVersionMetadata {
  readonly licenses: ReadonlyArray<ILicense>;
  readonly hashes: ReadonlyArray<ExpectedDigest>;
}

/** A licence as a package declares it: its text (an SPDX id or expression, or a
 * name) and where it is published, where the package says. */
export interface ILicense {
  readonly text: string;
  readonly url?: string;
}

/**
 * The resolving read face of a package repository (npm's registry, a Maven
 * repository), as the resolution layer (PackageResolver) uses one. It is one
 * ecosystem's transport: everything that needs the url, the credentials or
 * the wire formats, and nothing that orchestrates. References to it are resolved
 * together (see resolvePackages). `npm_repository` implements it directly, a
 * `repository_group` by routing each call to the member the package's name
 * routes to, and a content route's member answers from its manifest. The
 * resolution layer asks a reader questions about one package at a time, so
 * every requirement a group's packages reach, transitive ones included, is
 * routed through the group.
 *
 * A reader that is also a publish destination carries the write face
 * ({@link RepositoryWriter}) too, and a coordinate can be published to where
 * the repository it routes to has that face. A coordinate's shape is read by
 * {@link PackageFormat.parsePublishCoordinate}.
 */
export interface RepositoryReader<V, C> extends RequirementSource<V> {
  /** The ecosystem's format (see {@link PackageFormat}), one object shared by
   * its readers: readers with the same format object resolve in one
   * version domain. */
  readonly format: PackageFormat<V, C>;
  /** Stable identity of the reader (npm: the registry url; a group: its
   * serialized route table): keys its resolution memos and package fetches,
   * and makes instances of one reader resolve together. */
  readonly identity: string;
  /** The name the repository is declared as (`@npm`), by which each file of a
   * package it delivers has its source path: `@npm:react:18.2.0:<file>`.
   * Absent where it has none, and its files then have none. */
  readonly name?: string;
  /**
   * Get an opaque key for what, beside its roots, shapes a resolution for
   * `usage`, the side of a collection it is for (see
   * {@link RequirementSource.getRequirements}): npm, the target platform,
   * which gates optional dependencies; a content route's member, its
   * manifest's claims; Maven, the JVM release and the usage. Part of the
   * resolution memo key: instances of one reader resolve together only
   * where their keys agree.
   */
  environmentKey(usage: UsedFor): Computable<string>;
  /** The operation of the configuration this instance was made in
   * (`BUILD_OPERATION`): a version it chose is answered with the package,
   * with its files alone under `files`, or the target {@link getTarget}
   * states ({@link resolve}). */
  readonly operation: string;
  /** Fetch one exact package version's content. */
  fetch(name: string, version: V): Computable<PackageFileSet>;
  /**
   * Resolve what `selection`, a version this reader chose, is under this
   * instance's {@link operation}: the node itself, what the version publishes
   * for it (Maven's classified jar under `doc`), or the target {@link getTarget}
   * states. Optional: absent, the version is the node itself, and is refused
   * under `doc` and `sources`.
   */
  resolve?(selection: ResolvedNode): Computable<ResolvedNode>;
  /**
   * Get the target the version `name` (written within this repository, as
   * `foo:1.0`) is under this instance's {@link operation}, where it is one
   * rather than the version itself: under `run`, the package target a rule
   * makes a program of. Optional: absent, or undefined, it is no target.
   */
  getTarget?(name: string): SyntheticTarget | undefined;
  /**
   * Fetch the content of the variant `variant` of one exact package version
   * (see {@link Requirement.variant}): a Maven classifier's jar. Optional: a
   * reader without it publishes no variants.
   */
  fetchVariant?(name: string, version: V, variant: string): Computable<FileSet>;
  /** Get the published versions of `name`, for suggesting a remedy;
   * undefined where the repository has no such package. Reads a document that
   * changes over time, so call it only on a failure. Optional: absent, no
   * remedy is suggested. */
  availableVersions?(name: string): Computable<V[] | undefined>;
  /**
   * Check a resolution's selections against the reader's policy (npm:
   * EBADPLATFORM, a non-optional dependency on a package for another
   * platform), rejecting to fail the whole resolution. Called once per
   * resolution, once its selections are settled and before it is persisted.
   * Optional: absent, there is no policy.
   */
  validateSelections?(selections: Selected<V>[]): Computable<void>;
  /**
   * Get what the reader publishes about one exact package version besides
   * its files (see {@link IVersionMetadata}), from its metadata alone: nothing
   * of the package is fetched. Optional: a reader without it states no
   * licences or digests.
   */
  getVersionMetadata?(name: string, version: V): Computable<IVersionMetadata>;
}

/**
 * @return true if `source` is a {@link RepositoryReader} (it has its
 * members), otherwise false. A `repository_group` requires it of a route's
 * target; an ecosystem's publish packaging uses it, then compares `format`,
 * to find its own ecosystem's coordinates in a release.
 */
export function isRepositoryReader(source: unknown): source is RepositoryReader<unknown, unknown> {
  const reader = source as Partial<RepositoryReader<unknown, unknown>>;
  return (
    typeof reader === "object" &&
    reader !== null &&
    typeof reader.format === "object" &&
    typeof reader.getRequirements === "function" &&
    typeof reader.fetch === "function"
  );
}

/** What a {@link ResolvableRef} resolves against: a repository's read face,
 * whose references are resolved together by the resolution layer. */
export type RefSource = RepositoryReader<unknown, unknown>;
