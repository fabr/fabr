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
import { NO_REFERENCE_FIELDS, Reference, ReferenceFields } from "./Reference";
import { Name, NAME_LEVEL_SEPARATOR } from "./Name";
import type { Namespace } from "./Namespace";
import type { RepositoryPublishRef } from "./RepositoryWriter";
import type { NamespaceRef } from "./NamespaceRef";

/**
 * A reference to a name in a repository that is not yet a complete reference
 * (`@fabr-home:@fabr-build`, a scope; `@npm:glob`, a package with no
 * version): what a repository answers such a name with. It names no package
 * and no files, so a collection point refuses it, and resolves nothing itself:
 * a name written after it is completed ({@link complete}) and the repository
 * asked for the whole name, as if it had been written there
 * (`A:4.17.21` with `A = @npm:lodash;` is `@npm:lodash:4.17.21`). Where the
 * repository can list it, its {@link children} are what `fabr ls` shows.
 */
export class IncompleteRef extends Reference {
  public override namesNamespace(): this is IncompleteRef | NamespaceRef {
    return true;
  }

  constructor(
    /** The repository named. */
    public readonly repository: Namespace,
    /** The name in the repository this reference names, which a name written
     * after it is completed from; empty for the whole repository. */
    public readonly name: string = "",
    fields: ReferenceFields = NO_REFERENCE_FIELDS,
    /** The repository's name as written, as on a {@link ResolvableRef}:
     *  display only. */
    public readonly repositoryName?: string
  ) {
    super(fields);
  }

  /** @return this name completed by `name`, written after `separator` (`:`
   *  or `/`): the whole name, as written after the repository's own, which the
   *  repository is asked for in this reference's place. */
  public complete(name: Name, separator: string): Name {
    return this.name === "" ? name : name.withPrefix(`${this.name}${separator}`);
  }

  /** Vend the publish ref for this name completed by `name`, written after
   *  `separator` (see {@link Namespace.getPublishRef}). Throws where the
   *  repository is not a publish destination. */
  public getPublishRef(name: Name, separator: string): RepositoryPublishRef | Computable<RepositoryPublishRef> {
    const written = this.toString();
    if (this.repository.getPublishRef === undefined) {
      throw new FabrError(
        `'${written}' is not a publish destination (cannot sync to '${written}${separator}${name.toDisplayString()}')`
      );
    }
    const ref = this.repository.getPublishRef(this.complete(name, separator));
    const { repositoryName } = this;
    if (repositoryName === undefined) {
      return ref;
    }
    return ref instanceof Computable
      ? ref.then(made => made.withRepositoryName(repositoryName))
      : ref.withRepositoryName(repositoryName);
  }

  /** @return a copy carrying the written repository name (see
   *  repositoryName); with `replacing` false, this reference itself where it
   *  already carries one. */
  public override withRepositoryName(repositoryName: string, replacing = true): this {
    return !replacing && this.repositoryName !== undefined
      ? this
      : (new IncompleteRef(this.repository, this.name, this.fields, repositoryName) as this);
  }

  /**
   * Get this name's children, as the repository has them (see
   * {@link Namespace.children}). Rejects, attributed to this reference, where the
   * repository cannot list it.
   */
  public children(): Computable<Map<string, Reference>> {
    return this.listedChildren(this.repository.children?.(this.name));
  }

  /** List the names under this name as `fabr ls` shows them (see {@link Namespace.list}). Rejects, attributed to this reference, where they cannot be listed. */
  public list(): Computable<string[]> {
    return this.listedNames(this.repository.list?.(this.name), () => this.children());
  }

  public toString(): string {
    return [this.repositoryName, this.name].filter(part => part !== undefined && part !== "").join(NAME_LEVEL_SEPARATOR);
  }

  /** Refuse a rename: neither a repository nor an incomplete reference into
   * one names a package to rename. Throws, attributed to this reference. */
  public override withRenameTo(renameTo: string): this {
    const written = this.toString();
    throw this.attributed(
      this.name === ""
        ? new FabrError(`'${written}' names a repository, which cannot be renamed`).withHelp(
            `rename a package of it instead, as in '${written}:<name> -> ${renameTo}'`
          )
        : new FabrError(`'${written}' is not a complete reference, so it names no package to rename`).withHelp(
            `write the rest of the name before the rename, as in '${written}:<rest> -> ${renameTo}'`
          )
    );
  }

  /** Make the error for asking this reference for a package or files,
   * attributed to where it was written. */
  public refused(): Error {
    const written = this.toString();
    return this.attributed(
      this.name === ""
        ? new FabrError(`'${written}' names a repository, not a package or files`).withHelp(
            `name what you want from it, as in '${written}:<name>'`
          )
        : new FabrError(`'${written}' is not a complete reference, so it names no package or files`).withHelp(
            "write the rest of the name after it"
          )
    );
  }

  protected withFields(fields: ReferenceFields): this {
    return new IncompleteRef(this.repository, this.name, fields, this.repositoryName) as this;
  }
}
