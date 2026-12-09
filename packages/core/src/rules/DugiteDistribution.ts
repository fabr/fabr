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
 * The `dugite_distribution` repository: git, as GitHub Desktop's
 * `dugite-native` project builds it from upstream git's release tags
 * (`@dugite-dist:2.56.1`), read through the GitHub releases API. Each release
 * is a package named `git` whose files are the build for the target platform;
 * on macOS and Linux its runnable is given the locations of its own helper
 * programs and certificates, which the build does not find by itself.
 */

import { Computable } from "../core/Computable";
import { FabrError } from "../core/Errors";
import { FileSet } from "../core/FileSet";
import { PackageFileSet } from "../core/PackageFileSet";
import { RunnableArgument, RunnableFileSet } from "../core/RunnableFileSet";
import { SecureString } from "../core/SecureString";
import { shownUrl, urlJoin, urlRoot } from "../core/Fetch";
import { Namespace } from "../core/Namespace";
import { TargetContext } from "../context/index";
import { VersionNotFoundError } from "../core/Errors";
import { SEMVER, SemverConstraint, SemverVersion } from "../resolver/Semver";
import { splitTargetTriple } from "../support/Platform";
import { fetchDocument, IDownloadSource } from "../support/FetchDocument";
import { parseJson, toJsonObject } from "../support/Json";
import { MemoryCache } from "../support/MemoryCache";
import { Distribution, releaseRunnable } from "./Distribution";
import { RepositoryImplementation } from "./Types";

/** The one package a dugite distribution holds. */
const GIT_PACKAGE = "git";

/** dugite-native's name for each canonical architecture it builds for, by operating system. */
const PLATFORM_ARCHES = new Map([
  [
    "macOS",
    new Map([
      ["x86_64", "x64"],
      ["aarch64", "arm64"],
    ]),
  ],
  [
    "ubuntu",
    new Map([
      ["x86_64", "x64"],
      ["i686", "x86"],
      ["aarch64", "arm64"],
      ["armv7", "arm"],
    ]),
  ],
  [
    "windows",
    new Map([
      ["x86_64", "x64"],
      ["i686", "x86"],
      ["aarch64", "arm64"],
    ]),
  ],
]);

/** One file a release publishes, as the releases API lists it. */
interface IReleaseAsset {
  readonly name: string;
  readonly url: string;
  /** Its `sha256:<hex>` digest, where the API states one. */
  readonly digest?: string;
}

/** Convert the releases API's list of releases to their versions: each published release's tag less its `v`, drafts and prereleases left out. */
function toReleaseVersions(json: unknown): string[] {
  if (!Array.isArray(json)) {
    throw new FabrError("expected an array of releases");
  }
  return json.flatMap(entry => {
    const release = toJsonObject(entry);
    const tag = release.tag_name;
    if (typeof tag !== "string") {
      throw new FabrError(`expected a release with a tag_name, got ${JSON.stringify(tag)}`);
    }
    return release.draft === true || release.prerelease === true || !tag.startsWith("v") ? [] : [tag.substring(1)];
  });
}

/** Convert the releases API's document of one release to the files it publishes. */
function toReleaseAssets(json: unknown): IReleaseAsset[] {
  const assets = toJsonObject(json).assets;
  if (!Array.isArray(assets)) {
    throw new FabrError("expected a release with an assets array");
  }
  return assets.map(entry => {
    const asset = toJsonObject(entry);
    const { name, browser_download_url: url, digest } = asset;
    if (typeof name !== "string" || typeof url !== "string") {
      throw new FabrError(`expected an asset with a name and browser_download_url, got ${JSON.stringify(asset)}`);
    }
    return typeof digest === "string" ? { name, url, digest } : { name, url };
  });
}

/**
 * The repository a `dugite_distribution` declaration builds: dugite-native's
 * releases at `url`, a GitHub repository's API root
 * (`https://api.github.com/repos/desktop/dugite-native`) or a mirror laid out
 * as one.
 */
export class DugiteDistribution extends Distribution<SemverVersion, SemverConstraint> {
  protected readonly packageName = GIT_PACKAGE;
  protected readonly title = "git";
  protected readonly domain = SEMVER;
  protected readonly archiveTag = "dugite:release:1";
  protected readonly unavailableHelp = "set GIT to a git for this platform, as in 'GIT = @host:git;'";
  /** MinGit, dugite's Windows build, keeps its command in `cmd/`. */
  protected readonly binDirectories = ["bin/", "cmd/"];
  /** Each release's assets, as read this run. */
  private readonly releases = new MemoryCache<string, IReleaseAsset[] | undefined>();

  /** List the published releases' versions, from the releases API's first page (the newest hundred). */
  protected listVersions(_target: string, revalidate: boolean): Computable<string[]> {
    const url = urlJoin(this.url, "releases?per_page=100");
    return fetchDocument(this.context, {
      url,
      file: "releases.json",
      tag: "dugite:versions:1",
      headers: () => Computable.resolve(API_HEADERS),
      report: { resource: "version list", role: "index" },
      convert: text => parseJson(text, `release list from ${shownUrl(this.url)}`, toReleaseVersions),
      options: { immutable: false, forceRevalidate: revalidate },
    }).then(listed => listed ?? []);
  }

  /** Find a release's archive for `target`: the `.tar.gz` asset named for its platform, checked against the digest the API states. */
  protected findArchive(version: string, target: string): Computable<IDownloadSource> {
    const platform = platformOf(target);
    if (platform === undefined) {
      return Computable.reject(this.unavailable(target));
    }
    return this.releaseAssets(version).then(assets => {
      if (assets === undefined) {
        throw new VersionNotFoundError(GIT_PACKAGE, version, `git ${version} is not published at ${shownUrl(this.url)}`);
      }
      const suffix = `-${platform}.tar.gz`;
      const asset = assets.find(
        candidate => candidate.name.startsWith(`dugite-native-v${version}-`) && candidate.name.endsWith(suffix)
      );
      if (asset === undefined) {
        throw new FabrError(`git ${version} is not published for ${target}`).withHelp(
          "choose another version, or set GIT to a git for this platform, as in 'GIT = @host:git;'"
        );
      }
      const digest = /^sha256:([0-9a-f]{64})$/.exec(asset.digest ?? "");
      if (digest === null) {
        throw new FabrError(`${asset.name} in git ${version} states no sha256 digest`).withHelp(
          "an archive is checked against the digest its release states; this release states none"
        );
      }
      return { url: SecureString.of(asset.url), expected: { algorithm: "sha256", encoding: "hex", value: digest[1] } };
    });
  }

  /** @return a release's files as its archive holds them: the archive has no top directory. */
  protected override keepArchive(files: FileSet): FileSet {
    return files;
  }

  /**
   * Make a release runnable: its `git` command, given, outside Windows, the
   * directory of its helper programs (`--exec-path`) and, on Linux, the
   * certificates it bundles (`http.sslCAInfo`), each as a file of its install.
   */
  protected override makeRunnable(pkg: PackageFileSet): Computable<RunnableFileSet> {
    const release = releaseRunnable(pkg, this.binDirectories);
    const args: RunnableArgument[] = [];
    if (pkg.getFile("libexec/git-core/git") !== undefined) {
      args.push({ join: "", parts: ["--exec-path=", { installFile: "libexec/git-core" }] });
    }
    if (pkg.getFile("ssl/cacert.pem") !== undefined) {
      args.push("-c", { join: "", parts: ["http.sslCAInfo=", { installFile: "ssl/cacert.pem" }] });
    }
    return Computable.resolve(
      new RunnableFileSet(
        release,
        args,
        release.interpreter,
        release.root,
        release.surface,
        release.served,
        release.launchCwd,
        release.env,
        release.origin
      )
    );
  }

  /** Read the assets of the release `version` (tagged `v<version>`), or undefined where there is no such release (a 404). */
  private releaseAssets(version: string): Computable<IReleaseAsset[] | undefined> {
    const url = urlJoin(this.url, `releases/tags/v${version}`);
    return this.releases.getOrCreate(url.toUnmaskedString(), () =>
      fetchDocument(this.context, {
        url,
        file: "release.json",
        tag: "dugite:release-assets:1",
        headers: () => Computable.resolve(API_HEADERS),
        report: { resource: "release", role: "index" },
        convert: text => parseJson(text, `release ${version} from ${shownUrl(this.url)}`, toReleaseAssets),
      })
    );
  }
}

/** The headers every releases API request is made with. */
const API_HEADERS = { accept: "application/vnd.github+json" };

/**
 * @return the target platform as dugite-native's archives name it
 * (`macOS-arm64`, `ubuntu-x64`, `windows-x64`), or undefined where it builds
 * for no such platform (musl Linux and Android among them).
 */
export function platformOf(target: string): string | undefined {
  const { arch, os, environment } = splitTargetTriple(target);
  const family = os?.startsWith("macosx")
    ? "macOS"
    : os === "linux" && !/^(musl|android)/.test(environment ?? "")
      ? "ubuntu"
      : os === "windows"
        ? "windows"
        : undefined;
  const name = family === undefined ? undefined : PLATFORM_ARCHES.get(family)?.get(arch);
  return name === undefined ? undefined : `${family}-${name}`;
}

function createRepository(context: TargetContext): Computable<Namespace> {
  return context.getRequiredString("url").then(url => new DugiteDistribution(context, urlRoot(url)));
}

/** The implementation GIT.fabr's `repository` declaration names. */
export default { provider: createRepository } satisfies RepositoryImplementation;
