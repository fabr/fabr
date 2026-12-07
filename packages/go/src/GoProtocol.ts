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
 * The Go module format: how a reference to a module is written and read.
 *
 * A package's name is its module path (`golang.org/x/sync`), which is also
 * how a `go_module` building one is named. A reference is
 * `<module path>:<version>`, the version as Go writes it (`v0.21.0`, a
 * pseudo-version, `v2.0.0+incompatible`), and anything after the version is a
 * projection into the module's files.
 */

import * as path from "path";
import { Computable, FabrError, IProjection, markerOnProjection, Name, PackageFormat, Requirement } from "@fabr-build/core";
import { checkPathMajor, GO_MODULE_VERSIONS, GoModuleConstraint, GoModuleVersion } from "./GoModuleVersion";

/**
 * Check a module path as Go does for a module it fetches: `/`-separated
 * elements of letters, digits and `-._~`, none empty, `.` or `..`, none
 * starting or ending with `.`, the first holding a dot and no capital.
 * Throws otherwise.
 */
export function checkModulePath(path: string): void {
  const elements = path.split("/");
  const bad = (why: string): FabrError =>
    new FabrError(`'${path}' is not a Go module path: ${why}`).withHelp(
      "a module path is a domain then a path, as in golang.org/x/sync"
    );
  if (elements.some(element => element === "" || element === "." || element === "..")) {
    throw bad("an element is empty, '.' or '..'");
  }
  if (!elements.every(element => /^[A-Za-z0-9._~-]+$/.test(element))) {
    throw bad("it holds a character other than letters, digits, '/' and '-._~'");
  }
  if (elements.some(element => element.startsWith(".") || element.endsWith("."))) {
    throw bad("an element starts or ends with '.'");
  }
  if (!elements[0].includes(".") || elements[0] !== elements[0].toLowerCase()) {
    throw bad("its first element is not a domain name");
  }
}

/** Escape a module path or version as the module proxy protocol does: each capital `X` written `!x`. */
export function escapeModulePath(text: string): string {
  return text.replace(/[A-Z]/g, c => `!${c.toLowerCase()}`);
}

/**
 * Split a written reference (after `@go:`) into the module and its version,
 * and any projection after the version, which runs to the next `:` or `/`. A
 * reference with no `:` states no version. Throws where a marker (`?`, `!`)
 * ends a version that a projection follows.
 */
function splitGoReference(name: Name): Requirement & { projection?: IProjection } {
  const written = name.toBaseString();
  const colon = written.indexOf(":");
  if (colon === -1) {
    return { name: written, versionConstraint: undefined };
  }
  const path = written.substring(0, colon);
  const versionStart = colon + 1;
  const nextColon = written.indexOf(":", versionStart);
  const nextSlash = written.indexOf("/", versionStart);
  const boundary = nextColon === -1 ? nextSlash : nextSlash === -1 ? nextColon : Math.min(nextColon, nextSlash);
  if (boundary === -1) {
    return { name: path, versionConstraint: written.substring(versionStart) };
  }
  const version = written.substring(versionStart, boundary);
  if (version.endsWith("?") || version.endsWith("!")) {
    throw markerOnProjection(name);
  }
  const prefix = written[boundary] === "/" ? written.substring(0, boundary) + "/" : "";
  return { name: path, versionConstraint: version, projection: { pattern: name.substring(boundary + 1), prefix } };
}

/**
 * Check a reference to a module: a valid module path, and a version Go
 * writes, which the path's major version admits. A reference stating no
 * version names the namespace of the module's versions. Throws on the first
 * problem.
 */
function validateGoRequirement({ name, versionConstraint }: Requirement): void {
  checkModulePath(name);
  if (versionConstraint === undefined) {
    throw new FabrError(`${name} states no version`).withHelp(`write the version required, as in ${name}:v1.2.3`);
  }
  let constraint: GoModuleConstraint;
  try {
    constraint = GO_MODULE_VERSIONS.parseConstraint(versionConstraint);
  } catch {
    throw new FabrError(`'${versionConstraint}' is not a Go module version, which ${name} must be required at`).withHelp(
      "write the version as Go does (v1.2.3, or a pseudo-version); Go requires a version or later, and has no ranges"
    );
  }
  checkPathMajor(name, GO_MODULE_VERSIONS.minimumOf(constraint));
}

/** The Go module format. */
export const GO_FORMAT: PackageFormat<GoModuleVersion, GoModuleConstraint> = {
  ...GO_MODULE_VERSIONS,
  name: "Go",
  resolutionTag: "go:resolve:3",
  splitReference: splitGoReference,
  validateRequirement: validateGoRequirement,
  parsePublishCoordinate: () => {
    throw new FabrError("Go modules cannot be published yet");
  },
  purl: (name, version) => `pkg:golang/${name.split("/").map(encodeURIComponent).join("/")}@${encodeURIComponent(version)}`,
  readContentPackage: () => Computable.reject(new FabrError("content cannot be read as a Go module yet")),
};

/**
 * @return the name `go install` gives the program of the main package `main`
 * of the module `module`: the package path's last element, or the one before
 * it where that is a major version suffix (`v2`, `v10`; not `v0`, `v1` or
 * `v01`).
 */
export function programName(module: string, main: string): string {
  const elements = path.posix.join(module, main).split("/");
  const last = elements[elements.length - 1];
  return /^v([2-9]|1\d)\d*$/.test(last) && elements.length > 1 ? elements[elements.length - 2] : last;
}
