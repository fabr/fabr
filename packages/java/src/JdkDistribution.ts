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
 * The `jdk_distribution` repository: Eclipse Temurin JDKs, as the Adoptium
 * API publishes them. A reference names a release by the API's own name for
 * it, less its `jdk-` (or, for Java 8, `jdk`) prefix: `@jdk:17.0.12+7` is
 * `jdk-17.0.12+7`, `@jdk:8u302-b08` is `jdk8u302-b08`. A prefix of version
 * numbers names the lowest release starting with them (`@jdk:21`,
 * `@jdk:17.0.12`, `@jdk:8u302`). The release is the one for the target
 * platform, checked against the digest the API states.
 *
 * Under `run`, a release offers each command in its home's `bin/` by name
 * (`@jdk:17.0.12+7:javac`), wherever the home is (`Contents/Home/` on macOS),
 * and on Windows without its `.exe`.
 */

import {
  Computable,
  Distribution,
  FabrError,
  fetchDocument,
  IDownloadSource,
  parseJson,
  Namespace,
  RepositoryImplementation,
  SecureString,
  shownUrl,
  splitTargetTriple,
  TargetContext,
  toJsonObject,
  urlJoin,
  urlRoot,
} from "@fabr-build/core";
import { JDK_VERSIONS, JdkConstraint, JdkVersion } from "./JdkVersion";

/** How many releases are asked for per page (the API may list fewer). */
const PAGE_SIZE = 50;
/** How many pages of releases are read before the listing is refused as too long. */
const MAX_PAGES = 100;

/** The query naming the JDK builds this repository serves, beside the platform. */
const BUILD_QUERY = "image_type=jdk&jvm_impl=hotspot&heap_size=normal&vendor=eclipse&project=jdk&release_type=ga";

/** Where a release keeps its commands, in the order looked for, within its archive's top directory. */
export const JDK_BIN_DIRECTORIES = ["Contents/Home/bin/", "bin/"];

/** A platform as the Adoptium API names it. */
export interface IJdkPlatform {
  /** `mac`, `linux`, `alpine-linux`, `windows`, `aix` or `solaris`. */
  readonly os: string;
  /** `x64`, `x86`, `aarch64`, `arm`, `ppc64`, `ppc64le`, `s390x`, `riscv64` or `sparcv9`. */
  readonly architecture: string;
}

/** The Adoptium API's architecture of each canonical triple arch (see core's `canonicalizeTargetTriple`), but 32-bit ARM's. */
const ADOPTIUM_ARCHITECTURES = new Map([
  ["x86_64", "x64"],
  ["i386", "x86"],
  ["i486", "x86"],
  ["i586", "x86"],
  ["i686", "x86"],
  ["aarch64", "aarch64"],
  ["powerpc64", "ppc64"],
  ["powerpc64le", "ppc64le"],
  ["s390x", "s390x"],
  ["riscv64", "riscv64"],
  ["sparcv9", "sparcv9"],
]);

/** The Adoptium API's operating system of each canonical triple OS, as each such OS field begins, but linux's. */
const ADOPTIUM_SYSTEMS: ReadonlyArray<readonly [string, string]> = [
  ["macosx", "mac"],
  ["windows", "windows"],
  ["aix", "aix"],
  ["solaris", "solaris"],
];

/**
 * @return the target platform `triple` as the Adoptium API names it, or
 * undefined where it has no name for it: linux with musl is `alpine-linux`,
 * android is no linux, and 32-bit ARM is `arm`.
 */
export function adoptiumPlatformOf(triple: string): IJdkPlatform | undefined {
  const { arch, os = "", environment } = splitTargetTriple(triple);
  const architecture = /^arm(v\d+)?/.test(arch) ? "arm" : ADOPTIUM_ARCHITECTURES.get(arch);
  const adoptiumOs =
    os === "linux"
      ? environment?.startsWith("android")
        ? undefined
        : environment?.includes("musl")
          ? "alpine-linux"
          : "linux"
      : ADOPTIUM_SYSTEMS.find(([prefix]) => os.startsWith(prefix))?.[1];
  return architecture === undefined || adoptiumOs === undefined ? undefined : { os: adoptiumOs, architecture };
}

/** @return the API's name for the release a reference names (`17.0.12+7` → `jdk-17.0.12+7`, `8u302-b08` → `jdk8u302-b08`). */
function releaseNameOf(release: string): string {
  return /^\d+u/.test(release) ? `jdk${release}` : `jdk-${release}`;
}

/** @return how a reference names the release the API calls `name`; the inverse of {@link releaseNameOf}. */
function releaseOf(name: string): string {
  return name.replace(/^jdk-?/, "");
}

/** Convert a page of the API's release names to the releases it lists. */
function toReleases(json: unknown): string[] {
  const releases = toJsonObject(json).releases;
  if (!Array.isArray(releases) || !releases.every((name): name is string => typeof name === "string" && name.startsWith("jdk"))) {
    throw new FabrError("expected a 'releases' array of names");
  }
  return releases.map(releaseOf);
}

/** Convert the API's assets for one release to the archive it offers: its url and sha256. */
function toArchive(json: unknown): { url: string; sha256: string } {
  const binaries = toJsonObject(json).binaries;
  if (!Array.isArray(binaries) || binaries.length === 0) {
    throw new FabrError("expected a release with a binary");
  }
  const pkg = toJsonObject(toJsonObject(binaries[0]).package);
  const { link, checksum } = pkg;
  if (typeof link !== "string" || typeof checksum !== "string" || !/^[0-9a-f]{64}$/.test(checksum)) {
    throw new FabrError("expected a package with a 'link' and a sha256 'checksum'");
  }
  if (!link.endsWith(".tar.gz") && !link.endsWith(".zip")) {
    throw new FabrError(`the release is published as ${link.substring(link.lastIndexOf("/") + 1)}, which fabr cannot unpack`);
  }
  return { url: link, sha256: checksum };
}

/** A `jdk_distribution` repository: the Temurin releases the Adoptium API at `url` publishes. */
export class JdkDistribution extends Distribution<JdkVersion, JdkConstraint> {
  protected readonly packageName = "jdk";
  protected readonly title = "JDK";
  protected readonly domain = JDK_VERSIONS;
  protected readonly archiveTag = "jdk:release:1";
  protected readonly unavailableHelp = "set JAVA and JAVAC to a JDK for this platform";
  protected readonly binDirectories = JDK_BIN_DIRECTORIES;

  constructor(context: TargetContext, url: SecureString) {
    super(context, url);
  }

  /** List the releases published for `target`, page by page. */
  protected listVersions(target: string, revalidate: boolean): Computable<string[]> {
    return Computable.resolve(undefined).then(() => this.releasePages(this.platformQuery(target), revalidate, 0, []));
  }

  /** Find a release's archive for `target`, by the API's name for it. */
  protected findArchive(release: string, target: string): Computable<IDownloadSource> {
    return Computable.resolve(undefined).then(() => this.assets(release, target));
  }

  /** Find a release's archive for `target` in the API's assets document for it. */
  private assets(release: string, target: string): Computable<IDownloadSource> {
    const url = urlJoin(
      this.url,
      `v3/assets/release_name/eclipse/${encodeURIComponent(releaseNameOf(release))}?${this.platformQuery(target)}`
    );
    return fetchDocument(this.context, {
      url,
      file: "assets.json",
      tag: "jdk:assets:2",
      report: { resource: "release", role: "index" },
      convert: text => parseJson(text, `JDK ${release} release from ${shownUrl(this.url)}`, toArchive),
    }).then(archive => {
      if (archive === undefined) {
        throw new FabrError(`JDK ${release} is not published for ${target}`).withHelp(
          "`fabr ls @jdk` lists the releases published for the target platform"
        );
      }
      return { url: SecureString.of(archive.url), expected: { algorithm: "sha256", encoding: "hex", value: archive.sha256 } };
    });
  }

  /** Get the query naming `target` as the API does; throws {@link unavailable} where it publishes nothing for it. */
  private platformQuery(target: string): string {
    const platform = adoptiumPlatformOf(target);
    if (platform === undefined) {
      throw this.unavailable(target);
    }
    return `os=${platform.os}&architecture=${platform.architecture}&${BUILD_QUERY}`;
  }

  /** List the releases from page `page` on, after `listed`; throws past {@link MAX_PAGES}. */
  private releasePages(query: string, revalidate: boolean, page: number, listed: string[]): Computable<string[]> {
    if (page >= MAX_PAGES) {
      throw new FabrError(`${shownUrl(this.url)} lists more than ${MAX_PAGES * PAGE_SIZE} JDK releases`);
    }
    const url = urlJoin(this.url, `v3/info/release_names?${query}&sort_order=DESC&page_size=${PAGE_SIZE}&page=${page}`);
    return fetchDocument(this.context, {
      url,
      file: "versions.json",
      tag: "jdk:releases:1",
      report: { resource: "version list", role: "index" },
      convert: text => parseJson(text, `JDK release list from ${shownUrl(this.url)}`, toReleases),
      options: { immutable: false, forceRevalidate: revalidate },
    }).then(releases => {
      /* End at a missing or empty page, not a short one: the API may list fewer than PAGE_SIZE on a page. */
      return releases === undefined || releases.length === 0
        ? listed
        : this.releasePages(query, revalidate, page + 1, [...listed, ...releases]);
    });
  }
}

function createRepository(context: TargetContext): Computable<Namespace> {
  return context.getRequiredString("url").then(url => new JdkDistribution(context, urlRoot(url)));
}

/** The implementation JAVA.fabr's `repository` declaration names. */
export default { provider: createRepository } satisfies RepositoryImplementation;
