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
import { FileSetRef } from "./FileSetRef";
import { FileSet, type FileSource } from "./FileSet";
import { isTargetSource } from "./TargetRef";
import type { TargetRef } from "./TargetRef";
import type { IncompleteRef } from "./IncompleteRef";
import type { NamespaceRef } from "./NamespaceRef";
import { Name, NamePartKind } from "./Name";
import { Reference } from "./Reference";
import { isRepositoryReader } from "./RepositoryReader";
import type { RepositoryPublishRef } from "./RepositoryWriter";
import type { ResolvableRef } from "./ResolvableRef";

/**
 * A prefix of a name that something names, and what is left of the name: what
 * a namespace answers a name with ({@link INamespaceMatch}), and what the
 * model's declarations answer one with.
 */
export interface IPrefixMatch {
  /** The prefix matched, as it is named where it was matched; empty where the
   *  answer consumed none of the name and `rest` is the whole of it. */
  name: string;
  /** The matched prefix after its last ':', through the separator after it,
   *  if any: matching `a/b:c/d` at `c` retains `c/`, and a match followed by
   *  `:` retains nothing. */
  retainedPrefix: string;
  /** The rest of the name after the matched prefix and its separator, with
   *  the rename and marker written on the name; empty where the prefix is the
   *  whole name. */
  rest: Name;
}

/** A namespace's answer to a name: an entry of the namespace whose name is a
 *  prefix of it, and the reference the entry is. */
export interface INamespaceMatch extends IPrefixMatch {
  ref: Reference;
}

/** @return the separator the rest of a name was written after, given the
 *  {@link IPrefixMatch.retainedPrefix} of its match: `:`, which retains
 *  nothing, or `/`, which retains the prefix through it. */
export function writtenSeparator(retainedPrefix: string): ":" | "/" {
  return retainedPrefix === "" ? ":" : "/";
}

/**
 * A namespace a provider makes, answering a name with its entries: a
 * repository, whose names are outside the project, or a namespace of members
 * (the AWS account). An entry is a reference that carries what answers it:
 * the {@link RepositoryReader} of a {@link ResolvableRef}, the
 * {@link TargetSource} of a {@link TargetRef} (the repository, a catalog
 * among them, or the configuration for a target a repository states), or the
 * namespace of an {@link IncompleteRef} or {@link NamespaceRef}. How a name
 * parses is the namespace's own syntax; a namespace that holds a set of names
 * answers by {@link DefaultNamespace}'s rule.
 */
export interface Namespace {
  /**
   * Get the entries whose names are prefixes of `name`, each with the rest of
   * the name after it. `name` is the whole name in this namespace, completed
   * from any partial name an {@link IncompleteRef} held. An entry
   * may consume the whole name, the rest empty (a repository's reference,
   * holding what follows the requirement as its projections). A pattern may
   * answer with several entries, or none. Throws or rejects where the name is
   * no valid identity here, or a literal name names nothing here.
   */
  getPrefixMatches(name: Name): INamespaceMatch[] | Computable<INamespaceMatch[]>;

  /**
   * Get the children under `within` (empty for the whole namespace), what a
   * name naming it is built, copied or matched across as: each name, as it
   * lies under `within`, mapped to the reference that names it, in code-unit
   * order unless the namespace declares its own. Nothing is fetched or
   * resolved to make them. Rejects where `within` has no children here, with
   * why: it cannot be listed (a package repository publishes no list of every
   * package it holds), or its names are to be named one at a time (a
   * package's versions). Absent, no name here has children.
   */
  children?(within: string): Computable<Map<string, Reference>>;

  /**
   * List the names under `within` as `fabr ls` shows them, a namespace's
   * ending in `/`, in the namespace's order (a package's versions newest
   * first). Nothing is fetched or resolved to list them. Rejects where
   * `within` cannot be listed. Absent, the names of its {@link children}.
   */
  list?(within: string): Computable<string[]>;

  /**
   * Vend a publish ref for `name`, an address in this namespace to write (npm:
   * `name:version` with an exact version; a file destination: a relative path
   * within it). Throws where the address is malformed. Reads no content:
   * `sync` vends every member's ref before anything is built. A publish ref
   * takes no projection. Absent, the namespace is no publish destination.
   */
  getPublishRef?(name: Name): RepositoryPublishRef | Computable<RepositoryPublishRef>;

  /**
   * The target that is this namespace whole in the configuration it was made
   * in, where it has one (a catalog's or a release's declaration, which builds
   * what it holds): what a name naming the namespace whole is built as, and
   * read for its requirements as. Absent, a name naming it whole names a
   * namespace only.
   */
  readonly rootTarget?: TargetRef;
}

/**
 * Make the match of `ref`, the entry named by `name`'s first `end`
 * characters: the rest of the name after the `:` or `/` at `end`, retaining
 * the matched text after its last `:` through a `/`; or, where nothing
 * follows, the whole name, its `-> x` renaming `ref` and its `?` or `!`
 * marking it. Where `unmarked` is given, what `ref` names (`an S3 bucket`) is
 * not resolved, and a marker on the whole name is refused. Throws on that.
 */
export function matchAt(name: Name, end: number, ref: Reference, unmarked?: string): INamespaceMatch {
  const rest = name.substring(end + 1);
  if (rest.toBaseString() === "") {
    const marker = name.getMarker();
    if (marker !== undefined && unmarked !== undefined) {
      throw new FabrError(
        `'${name.toDisplayString()}' is ${unmarked}, not resolved, so an override marker means nothing on it`
      ).withHelp("write the reference without the marker");
    }
    const renameTo = name.getRenameTo()?.toUnmaskedString();
    const renamed = renameTo === undefined ? ref : ref.withRenameTo(renameTo);
    return {
      name: name.withoutMarker().toBaseString(),
      retainedPrefix: "",
      rest: Name.fromLiteral(""),
      ref: marker === undefined ? renamed : renamed.marked(marker),
    };
  }
  const matched = name.getLiteralPrefix().substring(0, end + 1);
  const colon = matched.lastIndexOf(":");
  return { name: matched.substring(0, end), retainedPrefix: colon === -1 ? matched : matched.substring(colon + 1), rest, ref };
}

/** @return true if `source` is a {@link Namespace}, otherwise false. */
export function isNamespace(source: unknown): source is Namespace {
  return typeof (source as Partial<Namespace>).getPrefixMatches === "function";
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

/** A name every file matches. */
const ALL_FILES = new Name([{ kind: NamePartKind.Glob, value: "**" }]);

/**
 * Get what `source` is read as where it is read whole: all the files of a
 * source that holds files without being a set of them (a `fetch` table, a git
 * revision), and any other source as it is.
 */
export function readWhole<T extends SourceRef | FileSetRef>(source: T): Computable<T | FileSet> {
  return isFileSource(source) && !(source instanceof FileSet) && !isNamespace(source)
    ? source.find(ALL_FILES).then(files => files)
    : Computable.resolve(source);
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
