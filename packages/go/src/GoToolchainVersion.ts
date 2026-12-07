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
 * A Go toolchain release's version, as go.dev names it less its `go` prefix:
 * `1.27.4`, a first release before Go 1.21 with no patch number (`1.20`), or a
 * prerelease (`1.28rc1`, `1.28beta2`). Go orders a minor version's betas
 * before its release candidates before its releases.
 */
export interface GoToolchainVersion {
  readonly major: number;
  readonly minor: number;
  /** The patch number, 0 for a prerelease and for a release written without one. */
  readonly patch: number;
  /** The prerelease it is, if any. */
  readonly pre?: { readonly kind: "beta" | "rc"; readonly number: number };
  /** The version as a reference writes it. */
  readonly text: string;
}

/**
 * What a reference to a release asks for: one release, or every release of
 * the minor version `major.minor` (`1.26`).
 */
export type GoToolchainConstraint = { readonly exact: GoToolchainVersion } | { readonly major?: number; readonly minor?: number };

const VERSION = /^(\d+)\.(\d+)(?:\.(\d+)|(beta|rc)(\d+))?$/;
const MINOR = /^(\d+)\.(\d+)$/;

/** Parse a release's version (`1.27.4`, `1.20`, `1.28rc1`). Throws on anything else. */
export function parseGoToolchainVersion(text: string): GoToolchainVersion {
  const match = VERSION.exec(text);
  if (!match) {
    throw new FabrError(`'${text}' is not a Go release version`);
  }
  const [, major, minor, patch, kind, number] = match;
  return {
    major: Number(major),
    minor: Number(minor),
    patch: Number(patch ?? 0),
    ...(kind === undefined ? {} : { pre: { kind: kind as "beta" | "rc", number: Number(number) } }),
    text,
  };
}

/** The rank of a version among those of its minor version: betas, then release candidates, then releases. */
function stageOf(version: GoToolchainVersion): number {
  return version.pre === undefined ? 2 : version.pre.kind === "rc" ? 1 : 0;
}

/** Compare two releases as Go orders them. */
export function compareGoToolchainVersions(a: GoToolchainVersion, b: GoToolchainVersion): number {
  return (
    a.major - b.major ||
    a.minor - b.minor ||
    stageOf(a) - stageOf(b) ||
    (a.pre?.number ?? 0) - (b.pre?.number ?? 0) ||
    a.patch - b.patch
  );
}

/** Parse a reference's version: a minor version (`1.26`), else one release. Throws on anything else. */
function parseGoToolchainConstraint(text: string): GoToolchainConstraint {
  const minor = MINOR.exec(text);
  if (minor) {
    return { major: Number(minor[1]), minor: Number(minor[2]) };
  }
  return { exact: parseGoToolchainVersion(text) };
}

/** How Go toolchain releases are spelled, ordered and named by a reference. */
export const GO_TOOLCHAIN_VERSIONS: VersionDomain<GoToolchainVersion, GoToolchainConstraint> = {
  parseConstraint: parseGoToolchainConstraint,
  unconstrained: {},
  compare: compareGoToolchainVersions,

  minimumOf(constraint: GoToolchainConstraint): GoToolchainVersion {
    if ("exact" in constraint) {
      return constraint.exact;
    }
    const major = constraint.major ?? 0;
    const minor = constraint.minor ?? 0;
    return { major, minor, patch: 0, text: `${major}.${minor}` };
  },

  isFloorless(constraint: GoToolchainConstraint): boolean {
    return !("exact" in constraint) && constraint.major === undefined;
  },

  satisfies(version: GoToolchainVersion, constraint: GoToolchainConstraint): boolean {
    if ("exact" in constraint) {
      return compareGoToolchainVersions(version, constraint.exact) === 0;
    }
    return (
      (constraint.major === undefined || version.major === constraint.major) &&
      (constraint.minor === undefined || version.minor === constraint.minor)
    );
  },

  versionToString: version => version.text,
  parseVersion: parseGoToolchainVersion,

  exactVersion(text: string): GoToolchainVersion | undefined {
    if (MINOR.test(text)) {
      return undefined;
    }
    try {
      return parseGoToolchainVersion(text);
    } catch {
      return undefined;
    }
  },

  isStable: version => version.pre === undefined,
};
