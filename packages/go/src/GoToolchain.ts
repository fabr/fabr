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
 * The `go_toolchain` repository: Go toolchain releases, as go.dev lists
 * them. A reference names a release by its version less go.dev's `go` prefix
 * (`@gotoolchain:1.27.4` is `go1.27.4`); a minor version alone names its
 * lowest stable release (`@gotoolchain:1.26`). The release is the one for the
 * target platform, checked against the digest go.dev states. Under `run`, a
 * release offers each command in its `bin/` by name
 * (`@gotoolchain:1.27.4:go`).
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
  secure,
  shownUrl,
  TargetContext,
  toJsonObject,
  splitTargetTriple,
  urlJoin,
  urlRoot,
} from "@fabr-build/core";
import { GO_TOOLCHAIN_VERSIONS, GoToolchainConstraint, GoToolchainVersion } from "./GoToolchainVersion";

/** Where a release keeps its commands, within its archive's top directory. */
const GO_BIN_DIRECTORIES = ["bin/"];

/** One archive go.dev lists for a release. */
export interface IGoArchive {
  readonly filename: string;
  /** The platform as Go names it (`darwin`, `amd64`). */
  readonly os: string;
  readonly arch: string;
  readonly sha256: string;
}

/** A release as go.dev lists it: its version less the `go` prefix, and its archives. */
export interface IGoRelease {
  readonly version: string;
  readonly archives: readonly IGoArchive[];
}

/** Convert go.dev's release list (`?mode=json&include=all`) to the releases it lists, each with its installable archives: a `.tar.gz` or `.zip` with a SHA-256 digest. */
export function toGoReleases(json: unknown): IGoRelease[] {
  if (!Array.isArray(json)) {
    throw new FabrError("expected an array of releases");
  }
  return json.map(entry => {
    const { version, files } = toJsonObject(entry);
    if (typeof version !== "string" || !version.startsWith("go") || !Array.isArray(files)) {
      throw new FabrError("expected each release to have a 'version' starting 'go' and a 'files' array");
    }
    const archives = files.flatMap((file): IGoArchive[] => {
      const { filename, os, arch, sha256, kind } = toJsonObject(file);
      if (kind !== "archive") {
        return [];
      }
      if (typeof filename !== "string" || typeof os !== "string" || typeof arch !== "string" || typeof sha256 !== "string") {
        throw new FabrError(`expected ${version}'s archives to have a 'filename', 'os', 'arch' and 'sha256'`);
      }
      /* The oldest releases state a SHA-1 digest instead, which fabr cannot check them against. */
      const installable = /^[0-9a-f]{64}$/.test(sha256) && (filename.endsWith(".tar.gz") || filename.endsWith(".zip"));
      return installable ? [{ filename, os, arch, sha256 }] : [];
    });
    return { version: version.substring(2), archives };
  });
}

/** A target platform as Go names it: `GOOS`, `GOARCH`, and for 32-bit ARM the `GOARM` version where the triple states one. */
export interface IGoPlatform {
  readonly goos: string;
  readonly goarch: string;
  readonly goarm?: string;
}

/** Go's `GOARCH` of each canonical triple arch (see core's `canonicalizeTargetTriple`), but 32-bit ARM's. */
const GOARCH = new Map([
  ["x86_64", "amd64"],
  ["i386", "386"],
  ["i486", "386"],
  ["i586", "386"],
  ["i686", "386"],
  ["aarch64", "arm64"],
  ["powerpc64", "ppc64"],
  ["powerpc64le", "ppc64le"],
  ["mips", "mips"],
  ["mipsel", "mipsle"],
  ["mips64", "mips64"],
  ["mips64el", "mips64le"],
  ["riscv64", "riscv64"],
  ["s390x", "s390x"],
  ["loongarch64", "loong64"],
  ["wasm32", "wasm"],
]);

/** Go's `GOOS` of each canonical triple OS, as each such OS field begins. */
const GOOS: ReadonlyArray<readonly [string, string]> = [
  ["linux", "linux"],
  ["macosx", "darwin"],
  ["ios", "ios"],
  ["windows", "windows"],
  ["freebsd", "freebsd"],
  ["netbsd", "netbsd"],
  ["openbsd", "openbsd"],
  ["dragonfly", "dragonfly"],
  ["solaris", "solaris"],
  ["illumos", "illumos"],
  ["aix", "aix"],
  ["wasi", "wasip1"],
];

/**
 * @return the target platform `triple` as Go names it (`linux`/`darwin`/
 * `windows`…, `amd64`/`arm64`/`arm`…, `GOARM` from `armv6`/`armv7`), or
 * undefined where Go has no name for it. An android environment on linux is
 * `android`.
 */
export function goPlatformOf(triple: string): IGoPlatform | undefined {
  const { arch, os, environment } = splitTargetTriple(triple);
  const named = GOOS.find(([prefix]) => os?.startsWith(prefix))?.[1];
  const goos = named === "linux" && environment?.startsWith("android") ? "android" : named;
  const arm = /^(?:arm|thumb)(?:v(\d+)[a-z]*)?(?:eb)?$/.exec(arch);
  const goarch = arm ? "arm" : GOARCH.get(arch);
  if (goos === undefined || goarch === undefined) {
    return undefined;
  }
  const goarm = arm?.[1] === undefined ? undefined : String(Math.min(Math.max(Number(arm[1]), 5), 7));
  return { goos, goarch, ...(goarm === undefined ? {} : { goarm }) };
}

/**
 * @return the variables a `go` command builds for the target platform
 * `triple` with (`GOOS`, `GOARCH`, and `GOARM` where it states one); throws
 * where Go has no name for it.
 */
export function goTargetEnvironment(triple: SecureString): Array<[string, string]> {
  const platform = goPlatformOf(triple.toUnmaskedString());
  if (platform === undefined) {
    throw new FabrError(secure`Go cannot build for '${triple}'`);
  }
  return [
    ["GOOS", platform.goos],
    ["GOARCH", platform.goarch],
    ...(platform.goarm === undefined ? [] : [["GOARM", platform.goarm] as [string, string]]),
  ];
}

/** @return the archive of `release` for `goos`/`goarch`, or undefined where go.dev lists none. An `arm` target takes go.dev's `armv6l` build. */
function archiveFor(release: IGoRelease, { goos, goarch }: IGoPlatform): IGoArchive | undefined {
  const arch = goarch === "arm" ? "armv6l" : goarch;
  return release.archives.find(archive => archive.os === goos && archive.arch === arch);
}

/** A `go_toolchain` repository: the Go releases go.dev at `url` lists. */
export class GoToolchain extends Distribution<GoToolchainVersion, GoToolchainConstraint> {
  protected readonly packageName = "go";
  protected readonly title = "Go";
  protected readonly domain = GO_TOOLCHAIN_VERSIONS;
  protected readonly archiveTag = "go:release:1";
  protected readonly unavailableHelp = "set GO to a `go` command for this platform";
  protected readonly binDirectories = GO_BIN_DIRECTORIES;

  /** List the releases published for `target`. */
  protected listVersions(target: string, revalidate: boolean): Computable<string[]> {
    return Computable.resolve(undefined).then(() => {
      const platform = this.platformOf(target);
      return this.releases(revalidate).then(releases =>
        releases.filter(release => archiveFor(release, platform) !== undefined).map(release => release.version)
      );
    });
  }

  /** Find a release's archive for `target`, in the release list as held, else as read again. */
  protected findArchive(version: string, target: string): Computable<IDownloadSource> {
    return Computable.resolve(undefined).then(() => {
      const platform = this.platformOf(target);
      const find = (releases: IGoRelease[]): IGoArchive | undefined => {
        const release = releases.find(listed => listed.version === version);
        return release && archiveFor(release, platform);
      };
      return this.releases(false)
        .then(held => find(held) ?? this.releases(true).then(find))
        .then(archive => {
          if (archive === undefined) {
            throw new FabrError(`Go ${version} is not published for ${target}`).withHelp(
              `\`fabr ls ${this.name}\` lists the releases published for the target platform`
            );
          }
          return {
            url: urlJoin(this.url, archive.filename),
            expected: { algorithm: "sha256", encoding: "hex", value: archive.sha256 },
          };
        });
    });
  }

  /** Get the target platform as Go names it; throws {@link unavailable} where Go has no name for it. */
  private platformOf(target: string): IGoPlatform {
    const platform = goPlatformOf(target);
    if (platform === undefined) {
      throw this.unavailable(target);
    }
    return platform;
  }

  /** Read go.dev's list of every release; `revalidate` re-reads a held one. */
  private releases(revalidate: boolean): Computable<IGoRelease[]> {
    const url = urlJoin(this.url, "?mode=json&include=all");
    return fetchDocument(this.context, {
      url,
      file: "releases.json",
      tag: "go:releases:1",
      report: { resource: "release list", role: "index" },
      convert: text => parseJson(text, `Go release list from ${shownUrl(this.url)}`, toGoReleases),
      options: { immutable: false, forceRevalidate: revalidate },
    }).then(releases => {
      if (releases === undefined) {
        throw new FabrError(`${shownUrl(url)} lists no Go releases`);
      }
      return releases;
    });
  }
}

/** Make the repository a `go_toolchain` declaration declares: the releases go.dev at its `url` lists. */
function createRepository(context: TargetContext): Computable<Namespace> {
  return context.getRequiredString("url").then(url => new GoToolchain(context, urlRoot(url)));
}

/** The implementation GO.fabr's `repository` declaration names. */
export default { provider: createRepository } satisfies RepositoryImplementation;
