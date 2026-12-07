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

import { FabrError, VersionDomain } from "@fabr-build/core";

/**
 * A Go module version: canonical semantic version with Go's `v` prefix
 * (`v1.2.3`, `v1.2.3-pre.1`), a pseudo-version naming a commit
 * (`v0.0.0-20260708042240-2bd066d87f5b`, a prerelease of the version after
 * the latest tag it follows), or a major version a module published before it
 * had a go.mod (`v2.0.0+incompatible`). Versions are ordered by semantic
 * version precedence; `+incompatible` takes no part in it.
 */
export interface GoModuleVersion {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  /** The prerelease's dot-separated identifiers, empty for a release. */
  readonly prerelease: readonly string[];
  /** The build metadata after `+`, `incompatible` alone in practice. */
  readonly build?: string;
  /** The version as Go writes it. */
  readonly text: string;
}

/**
 * What a requirement on a module asks for: a version or later (`v1.2.3`, a
 * go.mod's `require`), exactly one version (`=v1.2.3`), or any version.
 */
export type GoModuleConstraint =
  | { readonly kind: "floor"; readonly floor: GoModuleVersion }
  | { readonly kind: "exact"; readonly version: GoModuleVersion }
  | { readonly kind: "any" };

const SEMVER =
  /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

/** Parse a canonical Go module version. Throws on anything else (`v1.2`, `1.2.3`, `latest`). */
export function parseGoModuleVersion(text: string): GoModuleVersion {
  const match = SEMVER.exec(text);
  if (!match) {
    throw new FabrError(`'${text}' is not a Go module version`).withHelp("write a version as Go does, with its patch number: v1.2.3");
  }
  const [, major, minor, patch, prerelease, build] = match;
  return {
    major: Number(major),
    minor: Number(minor),
    patch: Number(patch),
    prerelease: prerelease === undefined ? [] : prerelease.split("."),
    ...(build === undefined ? {} : { build }),
    text,
  };
}

/** Compare two prerelease identifiers by semantic version precedence. */
function compareIdentifiers(a: string, b: string): number {
  const numeric = /^\d+$/;
  if (numeric.test(a) && numeric.test(b)) {
    return a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
  }
  if (numeric.test(a) !== numeric.test(b)) {
    return numeric.test(a) ? -1 : 1;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Compare two versions by semantic version precedence, then by their text, so that the order is total. */
export function compareGoModuleVersions(a: GoModuleVersion, b: GoModuleVersion): number {
  const numbers = a.major - b.major || a.minor - b.minor || a.patch - b.patch;
  if (numbers !== 0) {
    return numbers;
  }
  if (a.prerelease.length === 0 || b.prerelease.length === 0) {
    const pre = (a.prerelease.length === 0 ? 1 : 0) - (b.prerelease.length === 0 ? 1 : 0);
    if (pre !== 0) {
      return pre;
    }
  } else {
    for (let i = 0; i < Math.min(a.prerelease.length, b.prerelease.length); i++) {
      const order = compareIdentifiers(a.prerelease[i], b.prerelease[i]);
      if (order !== 0) {
        return order;
      }
    }
    if (a.prerelease.length !== b.prerelease.length) {
      return a.prerelease.length - b.prerelease.length;
    }
  }
  return a.text < b.text ? -1 : a.text > b.text ? 1 : 0;
}

/** Parse a requirement's constraint: `=v1.2.3` exactly, else `v1.2.3` or later. Throws where the version is not Go's. */
function parseGoModuleConstraint(text: string): GoModuleConstraint {
  return text.startsWith("=")
    ? { kind: "exact", version: parseGoModuleVersion(text.substring(1)) }
    : { kind: "floor", floor: parseGoModuleVersion(text) };
}

/** The zero version, below every other. */
const ZERO = parseGoModuleVersion("v0.0.0");

/** How Go module versions are spelled, ordered and required. */
export const GO_MODULE_VERSIONS: VersionDomain<GoModuleVersion, GoModuleConstraint> = {
  parseConstraint: parseGoModuleConstraint,
  unconstrained: { kind: "any" },
  compare: compareGoModuleVersions,
  minimumOf: constraint => (constraint.kind === "floor" ? constraint.floor : constraint.kind === "exact" ? constraint.version : ZERO),
  isFloorless: constraint => constraint.kind === "any",
  /* A build holds one version of each module path; a major version is a path of its own. */
  flat: true,
  satisfies: (version, constraint) =>
    constraint.kind === "any" ||
    (constraint.kind === "floor"
      ? compareGoModuleVersions(version, constraint.floor) >= 0
      : compareGoModuleVersions(version, constraint.version) === 0),
  versionToString: version => version.text,
  parseVersion: parseGoModuleVersion,
  exactVersion: text => {
    try {
      const constraint = parseGoModuleConstraint(text);
      return constraint.kind === "floor" ? constraint.floor : constraint.kind === "exact" ? constraint.version : undefined;
    } catch {
      return undefined;
    }
  },
  exactConstraint: version => `=${version.text}`,
  isStable: version => version.prerelease.length === 0,
};

/**
 * @return the major version a module path's suffix states (`/v2` → 2, and
 * `gopkg.in/yaml.v3`'s `.v3` → 3), or undefined where it states none (v0 or v1).
 */
function pathMajorOf(modulePath: string): number | undefined {
  const gopkg = /^gopkg\.in\/.*\.v(\d+)(?:-unstable)?$/.exec(modulePath);
  if (gopkg) {
    return Number(gopkg[1]);
  }
  const suffix = /\/v([2-9]|[1-9]\d+)$/.exec(modulePath);
  return suffix ? Number(suffix[1]) : undefined;
}

/**
 * Check that `version` may be a version of `modulePath`: a v2 or later
 * version only of a path whose suffix states that major version, or marked
 * `+incompatible`; a v0 or v1 version only of a path stating none (bar
 * `gopkg.in`'s, whose `.v0` and `.v1` paths hold their own). Throws otherwise.
 */
export function checkPathMajor(modulePath: string, version: GoModuleVersion): void {
  const stated = pathMajorOf(modulePath);
  if (version.build === "incompatible") {
    if (stated !== undefined || version.major < 2) {
      throw new FabrError(
        `${modulePath}@${version.text}: +incompatible marks a v2 or later version of a path stating no major version`
      );
    }
    return;
  }
  if (stated === undefined ? version.major >= 2 : version.major !== stated) {
    const remedy =
      stated === undefined
        ? `a v${version.major} module's path ends /v${version.major}: write '${modulePath}/v${version.major}'`
        : `the path ${modulePath} holds v${stated} versions only`;
    throw new FabrError(`${version.text} is not a version of ${modulePath}`).withHelp(remedy);
  }
}
