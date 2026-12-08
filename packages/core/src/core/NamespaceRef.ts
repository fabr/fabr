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
import { FabrError, NoEntryError, toError } from "./Errors";
import { IncompleteRef } from "./IncompleteRef";
import { NO_REFERENCE_FIELDS, Reference, ReferenceFields } from "./Reference";
import { isRepository } from "./Namespace";
import { isRepositoryReader } from "./RepositoryReader";
import type { Namespace, SourceRef } from "./Namespace";
import type { RepositoryPublishRef } from "./RepositoryWriter";
import type { TargetRef } from "./TargetRef";
import { Name, NAME_COMPONENT_SEPARATOR, NAME_LEVEL_SEPARATOR } from "./Name";

/**
 * A reference to a {@link Namespace}: what a name declared as one finds, or a
 * namespace's member that is one. It names no package and no files, so a
 * collection point refuses it. A name written after it is looked up in the
 * namespace ({@link Namespace.getPrefixMatches}).
 */
export class NamespaceRef extends Reference {
  public override namesNamespace(): this is IncompleteRef | NamespaceRef {
    return true;
  }

  constructor(
    public readonly namespace: Namespace,
    /** The namespace's name as written (`@aws`, `@aws:111122223333`). */
    public readonly name: string,
    fields: ReferenceFields = NO_REFERENCE_FIELDS
  ) {
    super(fields);
  }

  /** The target a name naming this namespace whole stands for, where the
   *  namespace says it has one ({@link Namespace.rootTarget}): building it
   *  builds that; resolving it reads what the declaration requires. */
  public get rootTarget(): TargetRef | undefined {
    return this.namespace.rootTarget;
  }

  /**
   * Vend the publish ref `name`, written after `separator`, names: the
   * namespace's own where it has {@link Namespace.getPublishRef},
   * otherwise the one the member its first part names makes. Throws or
   * rejects, attributed to this reference, where that first part names no
   * member that is a namespace.
   */
  public getPublishRef(name: Name, separator: string): RepositoryPublishRef | Computable<RepositoryPublishRef> {
    const { namespace } = this;
    if (namespace.getPublishRef !== undefined) {
      /* A ref a deeper namespace already named keeps that name. */
      const named = (ref: RepositoryPublishRef): RepositoryPublishRef =>
        ref.repositoryName === undefined ? ref.withRepositoryName(this.name) : ref;
      const ref = namespace.getPublishRef(name);
      return ref instanceof Computable ? ref.then(named) : named(ref);
    }
    const refused = (): Error =>
      this.attributed(
        new FabrError(
          `'${this.name}' is not a publish destination (cannot sync to '${this.name}${separator}${name.toDisplayString()}')`
        )
      );
    const literal = name.getLiteralPrefix();
    const end = literal.search(/[:/]/);
    if (end <= 0) {
      throw refused();
    }
    return Computable.resolve(undefined)
      .then(() => this.namespace.getPrefixMatches(name.substring(0, end)))
      .then(
        matches => {
          const [match] = matches;
          if (matches.length !== 1 || !match.rest.isEmpty() || !(match.ref instanceof NamespaceRef)) {
            throw refused();
          }
          return match.ref.withName(`${this.name}${separator}${match.name}`).getPublishRef(name.substring(end + 1), literal[end]);
        },
        err => {
          throw this.attributed(err instanceof NoEntryError ? err.reason : toError(err));
        }
      );
  }

  /** Get the children of the namespace (see {@link Namespace.children}), a
   * namespace among them named under this one. Rejects, attributed to this
   * reference, where it has none to take. */
  public children(): Computable<Map<string, Reference>> {
    return this.listedChildren(this.namespace.children?.("")).then(
      children =>
        new Map(
          [...children].map(([key, child]) => [
            key,
            child instanceof NamespaceRef ? child.withName(`${this.name}${NAME_LEVEL_SEPARATOR}${key}`) : child,
          ])
        )
    );
  }

  /** List the names in the namespace as `fabr ls` shows them (see {@link Namespace.list}). Rejects, attributed to this reference, where they cannot be listed. */
  public list(): Computable<string[]> {
    return this.listedNames(this.namespace.list?.(""), () => this.children());
  }

  /** Get this reference named `name`. */
  public withName(name: string): NamespaceRef {
    return new NamespaceRef(this.namespace, name, this.fields);
  }

  public toString(): string {
    return this.name;
  }

  /** Refuse a rename: a namespace has no name to rename. Throws, attributed
   * to this reference. */
  public override withRenameTo(renameTo: string): this {
    const written = this.toString();
    throw this.attributed(
      new FabrError(`'${written}' names a ${this.kind}, which cannot be renamed`).withHelp(
        `rename something in it instead, as in '${written}:<name> -> ${renameTo}'`
      )
    );
  }

  /**
   * Make the error for asking this reference for a package or files,
   * attributed to where it was written: its help suggests `fabr ls` where the
   * namespace can have children, unless it is a package repository.
   */
  public refused(): Error {
    const written = this.toString();
    /* A package repository has no list of every package it holds. */
    const listed =
      this.namespace.children === undefined || isRepositoryReader(this.namespace) ? "" : `; 'fabr ls ${written}' lists what it holds`;
    return this.attributed(
      new FabrError(`'${written}' names a ${this.kind}, not a package or files`).withHelp(
        `name what you want in it, as in '${written}:<name>'${listed}`
      )
    );
  }

  /** What a message calls the namespace: a repository where it is one, else a namespace. */
  private get kind(): string {
    return isRepository(this.namespace) ? "repository" : "namespace";
  }

  protected withFields(fields: ReferenceFields): this {
    return new NamespaceRef(this.namespace, this.name, fields) as this;
  }
}

/** Get `sources` as content. Throws the refusal of the first among them that
 * {@link Reference.namesNamespace names a namespace}. */
export function refuseNamespaces<T>(sources: ReadonlyArray<T | IncompleteRef | NamespaceRef>): T[] {
  const refused = sources.find(
    (source): source is IncompleteRef | NamespaceRef => source instanceof Reference && source.namesNamespace()
  );
  if (refused !== undefined) {
    throw refused.refused();
  }
  return sources as T[];
}

/** @return the path a namespace's child `name` is laid out at: each level of the name a directory (`pub:alpha:1.0.0` at `pub/alpha/1.0.0`), a trailing separator dropped. */
export function childPath(name: string): string {
  return name.replaceAll(NAME_LEVEL_SEPARATOR, NAME_COMPONENT_SEPARATOR).replace(/\/+$/, "");
}

/** Get `source`, something a name names whole, as the name takes it: a namespace with a root target ({@link NamespaceRef.rootTarget}) as that target, carrying what was written on the namespace's reference (its provenance, projections, rename and marker); anything else as it is. */
export function builtWhole(source: SourceRef): SourceRef {
  if (!(source instanceof NamespaceRef) || source.rootTarget === undefined) {
    return source;
  }
  const stepped = source.steps.reduce<TargetRef>((target, step) => target.withStep(step), source.rootTarget);
  const projected = source.projections.reduce<TargetRef>(
    (target, { pattern, prefix, miss }) => target.find(pattern, prefix, miss),
    stepped
  );
  const renamed = source.renameTo === undefined ? projected : projected.withRenameTo(source.renameTo);
  return source.override === undefined ? renamed : renamed.marked(source.override);
}
