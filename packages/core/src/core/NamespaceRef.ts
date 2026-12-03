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
import { FabrError, toError } from "./Errors";
import { IncompleteRef } from "./IncompleteRef";
import { NO_REFERENCE_FIELDS, Reference, ReferenceFields } from "./Reference";
import { isRepository } from "./Namespace";
import type { Namespace } from "./Namespace";
import type { RepositoryPublishRef } from "./RepositoryWriter";
import type { ResolvableRef } from "./ResolvableRef";
import { Name } from "./Name";
import type { TargetRef } from "./TargetRef";

/**
 * Look `name` up in a namespace of members (an AWS account's services): its
 * first part, up to its first `:` or `/`, names the member, which `member`
 * gets, and the rest is looked up in the member, after the separator it was
 * written with. A name of the member alone resolves to a {@link NamespaceRef}
 * to the member. `written` is how the namespace was written, with its
 * separator. Rejects, saying the name names the namespace, where the first
 * part is empty, or where the name has no separator and is not all literal.
 */
export function lookupMember(
  name: Name,
  written: string,
  member: (first: string) => Computable<Namespace>
): Computable<ResolvableRef | TargetRef | IncompleteRef | NamespaceRef> {
  const literal = name.getLiteralPrefix();
  const end = literal.search(/[:/]/);
  const first = end === -1 ? literal : literal.substring(0, end);
  if (first === "" || (end === -1 && literal !== name.toUnmaskedString())) {
    const named = written.slice(0, -1);
    return Computable.reject(
      new FabrError(`'${named}' names a namespace, not a package or files`).withHelp(
        `name what you want in it, as in '${named}:<name>:…'`
      )
    );
  }
  return member(first).then(made => {
    const ref = new NamespaceRef(made, `${written}${first}`);
    return end === -1 ? ref : ref.lookup(name.substring(end + 1), literal[end]);
  });
}

/**
 * A reference to a {@link Namespace}: what a name declared as one finds, or a
 * namespace's member that is one. It names no package and no files, so a
 * collection point refuses it. A name written after it is looked up in the
 * namespace ({@link lookup}).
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

  /**
   * Look `name`, written after `separator`, up in the namespace (see
   * {@link Namespace.lookup}). A reference the namespace answers with carries
   * this name as its repository's, where nothing nearer named it. Rejects,
   * attributed to this reference, where the namespace refuses the name.
   */
  public lookup(name: Name, separator: string): Computable<ResolvableRef | TargetRef | IncompleteRef | NamespaceRef> {
    return Computable.resolve(undefined)
      .then(() => this.namespace.lookup(name, `${this.name}${separator}`))
      .then(
        ref => ref.withRepositoryName(this.name, false),
        err => {
          throw this.attributed(toError(err));
        }
      );
  }

  /**
   * Vend the publish ref `name`, written after `separator`, names: the
   * namespace's own where it has {@link Namespace.getRepositoryPublishRef},
   * otherwise the one the member its first part names makes. Throws or
   * rejects, attributed to this reference, where that first part names no
   * member that is a namespace.
   */
  public getRepositoryPublishRef(name: Name, separator: string): RepositoryPublishRef | Computable<RepositoryPublishRef> {
    const { namespace } = this;
    if (namespace.getRepositoryPublishRef !== undefined) {
      const ref = namespace.getRepositoryPublishRef(name);
      return ref.withRepositoryName(this.name);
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
    return this.lookup(Name.fromLiteral(literal.substring(0, end)), separator).then(member => {
      if (!(member instanceof NamespaceRef)) {
        throw refused();
      }
      return member.getRepositoryPublishRef(name.substring(end + 1), literal[end]);
    });
  }

  /** List the names in the namespace. Rejects, attributed to this reference, where it cannot be listed. */
  public children(): Computable<Map<string, Reference>> {
    return this.listedChildren(this.namespace.children?.("", this.name));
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

  /** Make the error for asking this reference for a package or files, attributed to where it was written. */
  public refused(): Error {
    const written = this.toString();
    return this.attributed(
      new FabrError(`'${written}' names a ${this.kind}, not a package or files`).withHelp(
        `name what you want in it, as in '${written}:<name>:…'`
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
