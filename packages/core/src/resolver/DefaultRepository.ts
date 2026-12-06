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

import { Computable } from "../core/Computable";
import { FabrError } from "../core/Errors";
import { Name } from "../core/Name";
import type { INamespaceMatch, Namespace } from "../core/Namespace";
import type { Reference } from "../core/Reference";
import type { RepositoryReader } from "../core/RepositoryReader";
import { ResolvableRef } from "../core/ResolvableRef";
import type { TargetRef } from "../core/TargetRef";
import type { PackageFileSet, UsedFor } from "../core/PackageFileSet";
import type { PackageFormat } from "./PackageFormat";
import type { Requirement } from "./Types";
import { getTargetRef, vendPackageRef } from "./PackageResolver";

/**
 * A repository whose names are its {@link RepositoryReader.format}'s
 * references (npm's `lodash:^4`, Maven's `g:a:1.0`): a name is answered with
 * the requirement it states, or the namespace of a package's versions where it
 * states none that the format refuses as a requirement, and what follows the
 * requirement is the rest of the name. Under `run`, where the repository
 * answers a version with its target ({@link versionTarget}), it answers with
 * that target.
 */
export abstract class DefaultRepository<V, C> implements Namespace, RepositoryReader<V, C> {
  public abstract readonly format: PackageFormat<V, C>;
  public abstract readonly identity: string;
  public abstract readonly operation: string;
  public abstract environmentKey(usage: UsedFor): Computable<string>;
  public abstract fetch(name: string, version: V): Computable<PackageFileSet>;
  public abstract getRequirements(name: string, version: V, usage?: UsedFor): Computable<Requirement[]>;

  /**
   * Get the target the version `identity` is under `run`
   * ({@link RepositoryReader.getTarget}), named under this repository.
   * Absent, a version is answered with its requirement under every operation.
   */
  protected versionTarget?(identity: string): TargetRef;

  /**
   * Refuse to take children: a package's versions are named one at a time,
   * and the repository as a whole lists nothing. Where it lists `within`
   * ({@link Namespace.list}), the listing is checked first, so a package
   * nothing publishes is refused as such.
   */
  public children(within: string): Computable<Map<string, Reference>> {
    const self = this as Partial<Namespace>;
    return Computable.resolve(undefined)
      .then(() => self.list?.(within))
      .then(() => {
        throw new FabrError(`'${within}' names no version`).withHelp("name one version of it; 'fabr ls' lists them");
      });
  }

  public getPrefixMatches(name: Name): INamespaceMatch[] {
    const split = this.format.splitReference(name);
    const { projection, ...written } = split;
    if (projection === undefined) {
      return [
        {
          name: name.toDisplayString(),
          retainedPrefix: "",
          rest: Name.fromLiteral(""),
          ref: this.answer(vendPackageRef(this, this.format, name, split)),
        },
      ];
    }
    const ref = this.answer(new ResolvableRef(this, written));
    return [{ name: ref.toString(), retainedPrefix: projection.prefix, rest: projection.pattern, ref }];
  }

  /** Get what this repository answers `vended`, the reference a name states, with. */
  private answer(vended: Reference): Reference {
    return vended instanceof ResolvableRef && this.operation === "run" && this.versionTarget !== undefined
      ? getTargetRef(vended, identity => this.versionTarget!(identity))
      : vended;
  }
}
