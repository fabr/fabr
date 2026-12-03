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
import { FileSetRef } from "./FileSetRef";
import type { FileSource } from "./FileSet";
import { isTargetSource } from "./TargetRef";
import type { TargetRef } from "./TargetRef";
import type { IncompleteRef } from "./IncompleteRef";
import type { NamespaceRef } from "./NamespaceRef";
import type { Name } from "./Name";
import { Reference } from "./Reference";
import { isRepositoryReader } from "./RepositoryReader";
import type { RepositoryPublishRef } from "./RepositoryWriter";
import type { ResolvableRef } from "./ResolvableRef";

/**
 * A namespace a provider makes, answering a name with a reference: a
 * repository, whose names are outside the project, or a namespace of members
 * (the AWS account). The reference a repository answers with carries what
 * answers it: the
 * {@link RepositoryReader} of a {@link ResolvableRef}, or the
 * {@link TargetSource} of a {@link TargetRef} (the repository, a catalog
 * among them, or the configuration for a target a repository states). How a
 * name parses is the namespace's own syntax.
 */
export interface Namespace {
  /**
   * Look up `name`, the rest of a name after this namespace's own: consume
   * what this namespace can of it and answer with the reference it names (a
   * {@link ResolvableRef} for its consumer to resolve to a version, or a
   * {@link TargetRef} to a target of a namespace that is its
   * {@link TargetSource}),
   * keeping what follows as projections into what that resolves to; with an
   * {@link IncompleteRef} where the name is not yet complete here (a
   * scope, `@fabr-build`), for a name written after it to complete; or with
   * a {@link NamespaceRef} to the child namespace the rest goes on in.
   * `written` is how this namespace was written, with the separator after it
   * (`@aws:`), naming a child. Throws or rejects where the name is no valid
   * identity here, or names nothing.
   */
  lookup(
    name: Name,
    written: string
  ): ResolvableRef | TargetRef | IncompleteRef | NamespaceRef | Computable<ResolvableRef | TargetRef | IncompleteRef | NamespaceRef>;

  /**
   * Vend a publish ref for `name`, an address in this namespace to write (npm:
   * `name:version` with an exact version; a file destination: a relative path
   * within it). Throws where the address is malformed. Reads no content:
   * `sync` vends every member's ref before anything is built. A publish ref
   * takes no projection. Absent, the namespace is no publish destination.
   */
  getRepositoryPublishRef?(name: Name): RepositoryPublishRef;

  /**
   * List the children of `name` here (empty for the whole namespace),
   * `written` being how that name is written: each child's name within
   * it, in the order the namespace lists them, mapped to the reference that
   * names the child. Names only: nothing is fetched or resolved to list them.
   * Rejects where it cannot be listed (a package repository cannot list
   * every package it holds). Absent, nothing here can be listed.
   */
  children?(name: string, written: string): Computable<Map<string, Reference>>;
}

/** @return true if `source` is a {@link Namespace}, otherwise false. */
export function isNamespace(source: unknown): source is Namespace {
  return typeof (source as Partial<Namespace>).lookup === "function";
}

/**
 * @return true if `source` has its content now — a FileSet, or any other
 * FileSource that answers `find`/`get` itself (a `fetch` table, a release
 * namespace) — otherwise false: a {@link Reference} of any kind, or a
 * {@link FileSetRef} with projections pending.
 */
export function isFileSource(source: SourceRef | FileSetRef): source is FileSource {
  return !(source instanceof Reference) && !(source instanceof FileSetRef);
}

/** @return true if `source` is a repository (it has a read face, a
 * {@link RepositoryReader}, or is the {@link TargetSource} of the targets it
 * answers with), otherwise false. */
export function isRepository(source: unknown): boolean {
  return isRepositoryReader(source) || isTargetSource(source);
}

/**
 * A source as looking up a property or a target finds it: files, or a
 * reference (a TargetRef, not built; a ResolvableRef; an IncompleteRef or
 * NamespaceRef).
 */
export type SourceRef = FileSource | IncompleteRef | NamespaceRef | ResolvableRef | TargetRef;

/** A collection's source, materialized: content, or, where its reference
 * carries projections, a {@link FileSetRef} with them still pending, which the
 * caller applies (`applyProjections`) or hands to a consumer that reads them
 * itself (see TargetContext.getContainedFileProperty). */
export type Materialized = FileSource | FileSetRef;
