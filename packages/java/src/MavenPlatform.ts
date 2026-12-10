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
 * The platforms a JVM runs on, in the two vocabularies a published variant is
 * selected by: Gradle's native attributes (`org.gradle.native.operatingSystem`,
 * `org.gradle.native.architecture`), and the `<activation><os>` a POM profile
 * matches against the JVM's own `os.name` and `os.arch`.
 */

import { FabrError, shownSelection, splitTargetTriple, VariantSelection, variantPlatformsOf } from "@fabr-build/core";

/** The `<activation><os>` of a POM profile: the JVM's `os.name` or OS family, and its `os.arch`. */
export interface OsActivation {
  readonly name?: string;
  readonly family?: string;
  readonly arch: string;
}

/** A platform a JVM runs on. */
export interface JvmPlatform {
  /** Its `org.gradle.native.operatingSystem` value. */
  readonly os: string;
  /** Its `org.gradle.native.architecture` value. */
  readonly arch: string;
  /** The `<activation><os>` that matches it. */
  readonly activation: OsActivation;
}

/** Each triple OS fabr maps, with its Gradle value and how a POM activation names it. */
const OPERATING_SYSTEMS: ReadonlyArray<readonly [prefix: string, gradle: string, activation: { name?: string; family?: string }]> = [
  ["linux", "linux", { name: "linux" }],
  ["macosx", "macos", { name: "mac os x" }],
  ["windows", "windows", { family: "windows" }],
  ["freebsd", "freebsd", { name: "freebsd" }],
  ["openbsd", "openbsd", { name: "openbsd" }],
  ["netbsd", "netbsd", { name: "netbsd" }],
];

/**
 * Each triple arch a JVM runs on, with its Gradle value and the `os.arch` a
 * JVM reports for it, by Gradle OS where that differs from the default.
 */
const ARCHITECTURES: ReadonlyMap<string, { gradle: string; jvm: string; jvmOn?: ReadonlyMap<string, string> }> = new Map([
  ["x86_64", { gradle: "x86-64", jvm: "amd64", jvmOn: new Map([["macos", "x86_64"]]) }],
  ["i686", { gradle: "x86", jvm: "i386", jvmOn: new Map([["windows", "x86"]]) }],
  ["aarch64", { gradle: "aarch64", jvm: "aarch64" }],
  ["arm", { gradle: "arm", jvm: "arm" }],
  ["armv7", { gradle: "arm", jvm: "arm" }],
  ["powerpc", { gradle: "ppc", jvm: "ppc" }],
  ["powerpc64", { gradle: "ppc64", jvm: "ppc64" }],
  ["powerpc64le", { gradle: "ppc64le", jvm: "ppc64le" }],
  ["s390x", { gradle: "s390x", jvm: "s390x" }],
  ["riscv64", { gradle: "riscv64", jvm: "riscv64" }],
  ["loongarch64", { gradle: "loongarch64", jvm: "loongarch64" }],
  ["mipsel", { gradle: "mipsel", jvm: "mipsel" }],
  ["mips64el", { gradle: "mips64el", jvm: "mips64el" }],
  ["sparcv9", { gradle: "sparcv9", jvm: "sparcv9" }],
]);

/** @return the platform a JVM for `triple` runs on, or undefined where no JVM runs there (Android, an arch no JVM is built for). */
export function jvmPlatformOf(triple: string): JvmPlatform | undefined {
  const { arch, os, environment } = splitTargetTriple(triple);
  const system = OPERATING_SYSTEMS.find(([prefix]) => os?.startsWith(prefix));
  const machine = ARCHITECTURES.get(arch);
  if (system === undefined || machine === undefined || environment?.startsWith("android")) {
    return undefined;
  }
  const [, gradle, activation] = system;
  return {
    os: gradle,
    arch: machine.gradle,
    activation: { ...activation, arch: machine.jvmOn?.get(gradle) ?? machine.jvm },
  };
}

/**
 * Get the platforms a variant is selected on ({@link variantPlatformsOf}),
 * those its guard admits narrowed to the one its configuration's `TARGET`
 * builds it for, where it sets one. Throws where it is selected by any
 * property but `TARGET`, by none, or on no platform a JVM runs on, or none it
 * is built for.
 */
export function variantPlatforms(selection: VariantSelection): JvmPlatform[] {
  const { admitted, built } = variantPlatformsOf(selection, "Maven", jvmPlatformOf);
  /* Triples that differ in what a JVM cannot tell apart (libc, OS version) are one platform. */
  const platforms = new Map(admitted.map(platform => [platformKey(platform), platform]));
  if (platforms.size === 0) {
    throw built === undefined
      ? new FabrError("Maven cannot publish a variant its configuration does not set TARGET for").withHelp(
          "build the variant for a TARGET, or guard it on one"
        )
      : new FabrError(`${built} is no platform a JVM runs on`);
  }
  if (selection.guard === undefined || built === undefined) {
    return [...platforms.values()];
  }
  /* A guarded variant is built for one platform, whatever else its guard admits. */
  const runs = jvmPlatformOf(built);
  const admittedBuilt = runs === undefined ? undefined : platforms.get(platformKey(runs));
  if (admittedBuilt === undefined) {
    throw new FabrError(`its guard <${shownSelection(selection.guard)}> admits no platform it is built for (${built})`).withHelp(
      "guard the variant on the platform its reference builds it for"
    );
  }
  return [admittedBuilt];
}

/** @return the key a platform is told apart by: its Gradle OS and architecture. */
export function platformKey(platform: JvmPlatform): string {
  return `${platform.os} ${platform.arch}`;
}
