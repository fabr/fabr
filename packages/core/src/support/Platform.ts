/*
 * Copyright (c) 2022 Nathan Keynes <nkeynes@deadcoderemoval.net>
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

import * as os from "node:os";
import { FabrError } from "../core/Errors";
import type { VariantSelection } from "../core/RepositoryWriter";
import { globMatcher } from "./Glob";

/**
 * A platform triple's fields, named as LLVM names them:
 * `<arch>-<vendor>-<os>[-<environment>]` (`x86_64-pc-windows-msvc`,
 * `aarch64-apple-macosx15.0`, `x86_64-unknown-linux-gnu`,
 * `armv7-unknown-linux-gnueabihf`), each in the one spelling
 * {@link canonicalizeTargetTriple} gives it. What each means to an
 * ecosystem is the ecosystem's to say.
 */
export interface ITargetTriple {
  readonly arch: string;
  /** The vendor, `unknown` where the triple names none. */
  readonly vendor: string;
  /** The operating system, version and all (`macosx15.0`, `linux`, `windows`, `wasip1`), where the triple names one. */
  readonly os?: string;
  /** What follows the OS: the ABI or libc (`gnu`, `musl`, `gnueabihf`, `msvc`, `android`). */
  readonly environment?: string;
}

/** The environments a triple's last field may name, as each such field begins (`gnueabihf`, `musl`, `androideabi`). */
const ENVIRONMENT_FIELDS = ["android", "eabi", "elf", "gnu", "macabi", "msvc", "musl", "simulator", "uclibc"];

/** The canonical spelling of each alternate spelling of an arch field: GNU's, LLVM's and node's (`process.arch`) alike. */
const ARCH_SPELLINGS = new Map([
  ["amd64", "x86_64"],
  ["x64", "x86_64"],
  ["arm64", "aarch64"],
  ["ia32", "i686"],
  ["x86", "i686"],
  ["armv7l", "armv7"],
  ["ppc", "powerpc"],
  ["ppc64", "powerpc64"],
  ["ppc64le", "powerpc64le"],
  ["mipsle", "mipsel"],
  ["loong64", "loongarch64"],
]);

/**
 * Split a triple's fields as written, in their conventional order: two are
 * `<arch>-<os>`; three are `<arch>-<os>-<environment>` where the last names an
 * environment, else `<arch>-<vendor>-<os>`; four or more are
 * `<arch>-<vendor>-<os>-<environment>`.
 */
function fieldsOf(triple: string): { arch: string; vendor?: string; os?: string; environment?: string } {
  const [arch, ...rest] = triple.split("-");
  if (rest.length <= 1) {
    return { arch, os: rest[0] };
  }
  if (rest.length === 2) {
    const [second, third] = rest;
    return ENVIRONMENT_FIELDS.some(environment => third.startsWith(environment))
      ? { arch, os: second, environment: third }
      : { arch, vendor: second, os: third };
  }
  const [vendor, os, ...environment] = rest;
  return { arch, vendor, os, environment: environment.join("-") };
}

/**
 * Split a platform triple into its fields, each in its canonical spelling
 * (see {@link canonicalizeTargetTriple}), read in their conventional order
 * (see {@link fieldsOf}), so a triple with or without a vendor splits alike
 * (`x86_64-linux-gnu`, `x86_64-unknown-linux-gnu`). An OS field keeps its
 * version (`macosx15.0`).
 */
export function splitTargetTriple(triple: string): ITargetTriple {
  const written = fieldsOf(triple);
  const arch = ARCH_SPELLINGS.get(written.arch) ?? written.arch;
  const vendor = written.vendor ?? "unknown";
  const { os, environment } = written;
  if (os === "win32") {
    return { arch, vendor, os: "windows", ...(environment === undefined ? {} : { environment }) };
  }
  if (os === "mingw32") {
    return { arch, vendor, os: "windows", environment: environment ?? "gnu" };
  }
  return {
    arch,
    vendor,
    ...(os === undefined ? {} : { os: canonicalOsOf(os) }),
    ...(environment === undefined ? {} : { environment }),
  };
}

/**
 * @return the canonical spelling of an OS field: a macOS one is `macosx` with
 * the macOS version, where `darwin` states the kernel's (`darwin24.6.0` is
 * `macosx15.0`) and `macos` the same as `macosx`; any other is as written.
 */
function canonicalOsOf(os: string): string {
  if (os.startsWith("darwin")) {
    const kernel = os.substring("darwin".length);
    return kernel === "" ? "macosx" : `macosx${darwinToMacOS(kernel)}`;
  }
  return os.startsWith("macos") && !os.startsWith("macosx") ? `macosx${os.substring("macos".length)}` : os;
}

/**
 * Write a platform triple in its canonical form, LLVM's normal form: every
 * field present (a vendor of `unknown` where none is written), the arch and
 * OS each in one spelling (`x64` and `amd64` as `x86_64`, `arm64` as
 * `aarch64`, `win32` as `windows`, `mingw32` as `windows-gnu`, `darwin` and
 * `macos` as `macosx`, with the macOS version where `darwin` states the
 * kernel's): `arm64-apple-macosx15.0` is `aarch64-apple-macosx15.0`,
 * `x86_64-apple-darwin24.6.0` is `x86_64-apple-macosx15.0`,
 * `x86_64-linux-gnu` is `x86_64-unknown-linux-gnu`.
 */
export function canonicalizeTargetTriple(triple: string): string {
  const { arch, vendor, os, environment } = splitTargetTriple(triple);
  return [arch, vendor, ...(os === undefined ? [] : [os]), ...(environment === undefined ? [] : [environment])].join("-");
}

/**
 * @return true if a build for the platform `built` runs on the platform
 * `target` names, otherwise false: their arches and OSes are the same, the
 * OS version `built` names (`macosx13.0`) is no later than the one `target`
 * names, where both name one, and `built` names no environment or the one
 * `target` does, its version (Android's API level, `android21`) no later.
 * Vendors are not compared.
 */
export function tripleAdmits(built: string, target: string): boolean {
  const b = splitTargetTriple(built);
  const t = splitTargetTriple(target);
  const runsOn = (mine: Versioned, theirs: Versioned): boolean =>
    mine.name === theirs.name &&
    (mine.version === undefined || theirs.version === undefined || compareVersions(mine.version, theirs.version) <= 0);
  return (
    b.arch === t.arch &&
    runsOn(versionedOf(b.os, DOTTED_VERSION), versionedOf(t.os, DOTTED_VERSION)) &&
    (b.environment === undefined || runsOn(versionedOf(b.environment, ANDROID_LEVEL), versionedOf(t.environment, ANDROID_LEVEL)))
  );
}

/** A triple field's name, and the version written after it where it has one. */
interface Versioned {
  readonly name: string | undefined;
  readonly version?: number[];
}

/** An OS field's version: a dotted one after its name (`macosx15.0`, `freebsd14.1`); a name ending in a digit alone (`wasip1`) is a name. */
const DOTTED_VERSION = /^(.*?)(\d+(?:\.\d+)+)$/;
/** An Android environment's API level (`android21`, `androideabi24`). */
const ANDROID_LEVEL = /^(androideabi|android)(\d+)$/;

/** Split a triple field into its name and the version `pattern` finds after it. */
function versionedOf(field: string | undefined, pattern: RegExp): Versioned {
  const match = field === undefined ? null : pattern.exec(field);
  return match === null ? { name: field } : { name: match[1], version: match[2].split(".").map(part => parseInt(part, 10)) };
}

/** Compare two dotted versions component by component, a missing component as 0. */
function compareVersions(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const difference = (a[i] ?? 0) - (b[i] ?? 0);
    if (difference !== 0) {
      return difference;
    }
  }
  return 0;
}

/** The canonical triples of the Linux arches fabr knows, by the environments each is built with. */
const LINUX_ARCHES: ReadonlyArray<readonly [arch: string, environments: readonly string[]]> = [
  ...["x86_64", "i686", "aarch64", "aarch64_be", "powerpc", "powerpc64", "powerpc64le", "riscv32", "riscv64", "s390x"].map(
    arch => [arch, ["gnu", "musl"]] as const
  ),
  ...["mips", "mipsel", "mips64", "mips64el", "loongarch64", "sparc", "sparcv9", "m68k"].map(arch => [arch, ["gnu"]] as const),
  ...["arm", "armeb", "armv7"].map(arch => [arch, ["gnueabi", "gnueabihf", "musleabi", "musleabihf"]] as const),
];

/**
 * Get every platform triple fabr knows, each in its canonical spelling
 * ({@link canonicalizeTargetTriple}): the platforms a guard on `TARGET` is
 * published for by matching it against each. A Linux arch is listed with its
 * environments and with none (a static build), an Apple one with no OS
 * version.
 */
export function knownTargetTriples(): string[] {
  return [
    ...LINUX_ARCHES.flatMap(([arch, environments]) => [
      `${arch}-unknown-linux`,
      ...environments.map(environment => `${arch}-unknown-linux-${environment}`),
    ]),
    ...["aarch64", "armv7", "x86_64", "i686"].map(arch => `${arch}-unknown-linux-android`),
    ...["x86_64", "aarch64", "arm64e"].map(arch => `${arch}-apple-macosx`),
    ...["x86_64", "i686", "aarch64"].flatMap(arch => [`${arch}-pc-windows-msvc`, `${arch}-pc-windows-gnu`]),
    ...["freebsd", "openbsd", "netbsd"].flatMap(os => ["x86_64", "aarch64", "i686"].map(arch => `${arch}-unknown-${os}`)),
  ];
}

/** @return `pairs`, a guard's patterns or a configuration's values, as written in a reference's `<…>`: `TARGET=x86_64-*-linux-*`. */
export function shownSelection(pairs: ReadonlyArray<readonly [key: string, value: string]>): string {
  return pairs.map(([key, value]) => `${key}=${value}`).join(", ");
}

/**
 * Check that a variant is selected by `TARGET` alone, as `destination` can
 * publish it: its guard, or where it has none its configuration, constrains
 * no other property. Throws where it does.
 */
export function checkSelectedByTarget(selection: VariantSelection, destination: string): void {
  const { guard, configuration } = selection;
  const other = (guard ?? configuration).find(([key]) => key !== "TARGET");
  if (other !== undefined) {
    throw new FabrError(`${destination} cannot publish a variant selected by ${other[0]}`).withHelp(
      guard === undefined
        ? "guard the variant on TARGET (`name<TARGET=…> = …`), which then selects it alone"
        : `${destination} selects a variant by its platform alone: guard it on TARGET only`
    );
  }
}

/**
 * Get the platforms a variant of a set is published for, each in a
 * destination's own vocabulary (`platformOf`, undefined for a triple it names
 * no platform for): those its guard admits, among {@link knownTargetTriples};
 * else the one its configuration's `TARGET` names, where it sets one. `built`
 * is the triple its configuration builds it for, where it sets one. Throws
 * where it is selected by a property other than `TARGET`
 * ({@link checkSelectedByTarget}), or its guard admits no platform
 * `destination` names.
 */
export function variantPlatformsOf<P>(
  selection: VariantSelection,
  destination: string,
  platformOf: (triple: string) => P | undefined
): { admitted: P[]; built?: string } {
  checkSelectedByTarget(selection, destination);
  const { guard, configuration } = selection;
  const built = configuration.find(([key]) => key === "TARGET")?.[1];
  const mapped = (triples: readonly string[]): P[] =>
    triples.flatMap(triple => {
      const platform = platformOf(triple);
      return platform === undefined ? [] : [platform];
    });
  if (guard === undefined) {
    return { admitted: mapped(built === undefined ? [] : [built]), ...(built === undefined ? {} : { built }) };
  }
  const admitted = mapped(knownTargetTriples().filter(triple => guard.every(([, pattern]) => globMatcher(pattern)(triple))));
  if (admitted.length === 0) {
    throw new FabrError(`the guard <${shownSelection(guard)}> admits no platform ${destination} can name`).withHelp(
      "write it against canonical triples, as fabr prints them (x86_64-unknown-linux-gnu, aarch64-apple-macosx)"
    );
  }
  return { admitted, ...(built === undefined ? {} : { built }) };
}

/**
 * Get the platform triple of the machine fabr is running on (the value of
 * `HOST`), from `process.arch` and `process.platform`, the Darwin kernel
 * version and the linux libc, without starting a process: such as
 * `aarch64-apple-macosx15.0`, `x86_64-linux-gnu` or `x86_64-pc-windows-msvc`.
 * Any other platform is `<process.arch>-<process.platform>`. It is worked out
 * once per process.
 */
export function hostTriple(): string {
  return (theHostTriple ??= findHostTriple());
}

/** The triple {@link hostTriple} worked out, once it has. */
let theHostTriple: string | undefined;

/** Work out {@link hostTriple}'s triple. */
function findHostTriple(): string {
  const arch = process.arch;
  switch (process.platform) {
    case "darwin":
      return `${nodeArchToTriple(arch)}-apple-macosx${darwinToMacOS(os.release())}`;
    case "linux":
      return `${nodeArchToTriple(arch)}-linux-${detectLinuxLibc()}`;
    case "win32":
      return `${nodeArchToTriple(arch)}-pc-windows-msvc`;
    default:
      return `${arch}-${process.platform}`;
  }
}

/** Map a node arch to a triple's arch field, spelled alike on every platform: arm64 is `aarch64`. */
function nodeArchToTriple(arch: string): string {
  switch (arch) {
    case "x64":
      return "x86_64";
    case "ia32":
      return "i686";
    case "arm64":
      return "aarch64";
    case "arm":
      return "armv7";
    default:
      return arch;
  }
}

/**
 * Map a Darwin kernel version (`os.release()`, such as `24.6.0`) to the macOS
 * version a `macosx…` triple field names: kernel 20 and later is macOS
 * `<kernel − 9>.0` (the minor always 0), kernel 5 to 19 is `10.<kernel − 4>`,
 * and anything else `10.0`.
 */
function darwinToMacOS(release: string): string {
  const kernelMajor = parseInt(release.split(".")[0], 10);
  if (Number.isNaN(kernelMajor)) {
    return "10.0";
  } else if (kernelMajor >= 20) {
    return `${kernelMajor - 9}.0`;
  } else if (kernelMajor >= 5) {
    return `10.${kernelMajor - 4}`;
  } else {
    return "10.0";
  }
}

/**
 * Detect the linux host's libc as a triple field: `gnu` where node's diagnostic
 * report header states `glibcVersionRuntime`, else `musl`, so also `musl`
 * where `process.report` is absent. `gnu` where making the report throws.
 */
function detectLinuxLibc(): string {
  try {
    const header = (process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined)?.header;
    return header && header.glibcVersionRuntime ? "gnu" : "musl";
  } catch {
    return "gnu";
  }
}
