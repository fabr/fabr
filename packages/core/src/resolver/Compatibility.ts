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

/**
 * The `compatibility` reading of a reader: each reference names a runtime
 * the output must be compatible with, from the lower bound it states up
 * (`@browser:chrome:120`, Chrome 120 and newer). Of each package the lowest
 * version any requirement states is selected, and nothing is fetched.
 */

import { Computable } from "../core/Computable";
import { FabrError } from "../core/Errors";
import { Name } from "../core/Name";
import { PackageFileSet, UsedFor } from "../core/PackageFileSet";
import { IncompleteRef } from "../core/IncompleteRef";
import { Namespace } from "../core/Namespace";
import { RepositoryReader } from "../core/RepositoryReader";
import { ResolvableRef } from "../core/ResolvableRef";
import { PackageFormat } from "./PackageFormat";
import { vendPackageRef } from "./PackageResolver";
import { Requirement } from "./Types";

/** A constraint read for compatibility: the lower bound it states (`floor`), absent where it states none. */
export interface CompatibilityConstraint<V> {
  readonly floor?: V;
}

/**
 * Make the compatibility reading of `format`: a constraint is its lower bound
 * in `format` (`minimumOf`), satisfied by that version and every older one,
 * and versions are ordered newest first, so the version a resolution selects,
 * the highest in that order, is the lowest version any requirement states. A
 * constraint with no lower bound (`*`) requires nothing, and an upper bound is
 * ignored.
 */
export function compatibilityFormat<V, C>(format: PackageFormat<V, C>): PackageFormat<V, CompatibilityConstraint<V>> {
  const read = (constraint: C): CompatibilityConstraint<V> =>
    format.isFloorless(constraint) ? {} : { floor: format.minimumOf(constraint) };
  return {
    name: format.name,
    resolutionTag: `${format.resolutionTag}:compatibility`,
    parseConstraint: text => read(format.parseConstraint(text)),
    unconstrained: {},
    compare: (a, b) => format.compare(b, a),
    /* A floorless constraint's minimum is never read: isFloorless says it has none. */
    minimumOf: constraint => constraint.floor as V,
    isFloorless: constraint => constraint.floor === undefined,
    satisfies: (version, constraint) => constraint.floor === undefined || format.compare(version, constraint.floor) <= 0,
    versionToString: version => format.versionToString(version),
    parseVersion: text => format.parseVersion(text),
    exactVersion: format.exactVersion === undefined ? undefined : text => format.exactVersion!(text),
    exactConstraint: format.exactConstraint === undefined ? undefined : version => format.exactConstraint!(version),
    isStable: format.isStable === undefined ? undefined : version => format.isStable!(version),
    splitReference: name => format.splitReference(name),
    validateRequirement: reference => format.validateRequirement(reference),
    parsePublishCoordinate: () => {
      throw new FabrError("a compatibility reading cannot be published to");
    },
    readContentPackage: () => Computable.reject(new FabrError("content cannot be read for compatibility")),
    purl: format.purl === undefined ? undefined : (name, version) => format.purl!(name, version),
  };
}

/**
 * Make the compatibility reading of `reader`, the reader a repository
 * provides under the `compatibility` operation: its packages and their
 * requirements as `reader` publishes them, resolved over
 * {@link compatibilityFormat}, apart from the reader's other readings (its
 * own identity), and fetched as packages with no files.
 */
export function compatibilityReader<V, C>(
  reader: RepositoryReader<V, C>
): RepositoryReader<V, CompatibilityConstraint<V>> & Namespace {
  return new CompatibilityReader(reader);
}

class CompatibilityReader<V, C> implements RepositoryReader<V, CompatibilityConstraint<V>>, Namespace {
  public readonly format: PackageFormat<V, CompatibilityConstraint<V>>;

  constructor(private readonly reader: RepositoryReader<V, C>) {
    this.format = compatibilityFormat(reader.format);
  }

  public get identity(): string {
    return `${this.reader.identity} compatibility`;
  }

  public get name(): string | undefined {
    return this.reader.name;
  }

  public get operation(): string {
    return this.reader.operation;
  }

  /** Vend the reference to the package `name` names; a reference selecting files is refused, as a package read for compatibility has none. */
  public lookup(name: Name): ResolvableRef | IncompleteRef {
    const ref = vendPackageRef(this, this.format, name);
    if (ref instanceof ResolvableRef && ref.projections.length > 0) {
      throw new FabrError(`'${name.toDisplayString()}' selects files, and a package read for compatibility has none`);
    }
    return ref;
  }

  public environmentKey(usage: UsedFor): Computable<string> {
    return this.reader.environmentKey(usage);
  }

  public getRequirements(name: string, version: V, usage?: UsedFor): Computable<Requirement[]> {
    return this.reader.getRequirements(name, version, usage);
  }

  public availableVersions(name: string): Computable<V[] | undefined> {
    return this.reader.availableVersions?.(name) ?? Computable.resolve(undefined);
  }

  /** Find the lowest version, in this reading's order, satisfying `versionConstraint`: the newest published at or below its lower bound, or the newest of all where it states none. */
  public lowestAvailable(name: string, versionConstraint: string): Computable<V | undefined> {
    let constraint: CompatibilityConstraint<V>;
    try {
      constraint = this.format.parseConstraint(versionConstraint);
    } catch {
      return Computable.resolve(undefined);
    }
    return this.availableVersions(name).then(
      versions => versions?.filter(version => this.format.satisfies(version, constraint)).sort(this.format.compare)[0]
    );
  }

  /** Fetch a version: a package with no files. */
  public fetch(name: string, version: V): Computable<PackageFileSet> {
    return Computable.resolve(new PackageFileSet(new Map(), name, this.format.versionToString(version)));
  }
}
