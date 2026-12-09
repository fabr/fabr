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

import type { SecureString } from "../core/SecureString";
import { Computable } from "../core/Computable";
import { FabrError } from "../core/Errors";
import { CANONICAL, FileSet, IFile } from "../core/FileSet";
import { Name } from "../core/Name";
import { PackageFileSet, ResolvedNode } from "../core/PackageFileSet";
import { IncompleteRef } from "../core/IncompleteRef";
import { Reference } from "../core/Reference";
import { INamespaceMatch, matchAt, Namespace } from "../core/Namespace";
import { TargetRef, TargetSource } from "../core/TargetRef";
import { RunnableFileSet } from "../core/RunnableFileSet";
import { SymlinkFile } from "../core/SymlinkFile";
import { TargetContext } from "../context/index";
import { TARGET } from "../model/Constraints";
import { markerOnProjection } from "../resolver/PackageResolver";
import { VersionDomain } from "../resolver/Types";
import { fetchArchive, IDownloadSource, stripArchiveRoot } from "../support/FetchDocument";
import { isCanonicalFileName } from "../support/Paths";
import { MemoryCache } from "../support/MemoryCache";

/** The suffix a Windows command carries, which a release's surface leaves off its name. */
const EXE = ".exe";

/**
 * A repository over a distribution: the releases of one program, each built
 * for several platforms (Node.js, a JDK). Every release is a package of one
 * name requiring nothing, so a reference is looked up rather than resolved
 * jointly: an exact version names its release outright, and a range
 * (`@node:22`) the lowest published version satisfying it, read from the
 * distribution's version list. The release for the target platform is found
 * as the reference is resolved, and fetched, its top directory stripped and
 * checked against the digest the distribution states, only when its files
 * are wanted. Under `run` the release is a program (see
 * {@link releaseRunnable}). `@<name>` on its own lists the releases.
 *
 * A subclass states the distribution: its versions, its version list and
 * where each release's archive is, each for the target platform as a triple
 * (`TARGET`), which it names in its own vocabulary as it needs to.
 */
export abstract class Distribution<V, C> implements Namespace, TargetSource {
  /** The package every release is (`node`). */
  protected abstract readonly packageName: string;
  /** What a release is called in messages (`Node.js`). */
  protected abstract readonly title: string;
  /** How the distribution's versions are spelled, ordered and constrained. */
  protected abstract readonly domain: VersionDomain<V, C>;
  /** The cache tag a release's archive is kept under. */
  protected abstract readonly archiveTag: string;
  /** What to do where the target platform has no release, as a `help:` line. */
  protected abstract readonly unavailableHelp: string;
  /** Where a release keeps its commands, in the order looked for (`Contents/Home/bin/`, `bin/`). */
  protected abstract readonly binDirectories: readonly string[];

  /** The published versions, by target and whether the list was re-read, as read this run. */
  private readonly versionLists = new MemoryCache<string, V[]>();
  /** Each release's archive for each target, as found this run. */
  private readonly archives = new MemoryCache<string, IDownloadSource>();

  constructor(
    protected readonly context: TargetContext,
    /** The URL the distribution is published under. */
    protected readonly url: SecureString
  ) {}

  protected get name(): string {
    return this.context.name;
  }

  /**
   * List the versions published for the target platform `target`, as the
   * distribution spells them; one that does not parse is left out.
   * `revalidate` re-reads a held list, for a range the held one has no
   * version for, or a listing. Rejects with {@link unavailable} where the
   * distribution publishes nothing for `target`.
   */
  protected abstract listVersions(target: string, revalidate: boolean): Computable<string[]>;

  /**
   * Find the archive of the release `version` (in its canonical spelling) for
   * the target platform `target`, rejecting where it is not published for it
   * ({@link unavailable} where the distribution publishes nothing for
   * `target`). The archive's url is its cache key.
   */
  protected abstract findArchive(version: string, target: string): Computable<IDownloadSource>;

  /** Make the error refusing `target`, a platform the distribution publishes no release for. */
  protected unavailable(target: string): FabrError {
    return new FabrError(`${this.title} releases are not available for '${target}'`).withHelp(this.unavailableHelp);
  }

  /** Get the entry `name` names: a release (`24.22.1`, `22`) as a target of
   *  this repository, the rest of the name projecting into it, or, for an
   *  empty name, an {@link IncompleteRef} naming every release. Throws on an
   *  override marker. */
  public getPrefixMatches(name: Name): INamespaceMatch[] {
    if (name.getMarker() !== undefined) {
      throw new FabrError(
        `'${name.toDisplayString()}' names a ${this.title} release, which is looked up, not resolved, so an override marker means nothing on it`
      ).withHelp("write the reference without the marker");
    }
    const written = name.toBaseString();
    if (written === "") {
      return [matchAt(name, 0, new IncompleteRef(this, ""))];
    }
    const colon = written.indexOf(":");
    const slash = written.indexOf("/");
    const boundary = colon === -1 ? slash : slash === -1 ? colon : Math.min(colon, slash);
    if (boundary === -1) {
      return [matchAt(name, written.length, this.releaseRef(written))];
    }
    const version = written.substring(0, boundary);
    if (version.endsWith("?") || version.endsWith("!")) {
      throw markerOnProjection(name);
    }
    return [matchAt(name, boundary, this.releaseRef(version))];
  }

  /** @return the reference to the release `version` names, an exact version or a range. */
  private releaseRef(version: string): TargetRef {
    return new TargetRef(this, version);
  }

  /** Refuse to take children: its releases are named one at a time ({@link list} lists them). */
  public children(): Computable<Map<string, Reference>> {
    return Computable.reject(
      new FabrError(`'${this.context.name}' names no release`).withHelp(
        `name one release, as in '${this.context.name}:<version>'; 'fabr ls ${this.context.name}' lists them`
      )
    );
  }

  /** List the releases published for the target platform, newest first. */
  public list(): Computable<string[]> {
    return this.context
      .getGlobalString(TARGET)
      .then(target => this.publishedVersions(target.toUnmaskedString(), true))
      .then(versions => [...versions].sort((a, b) => this.domain.compare(b, a)).map(version => this.domain.versionToString(version)));
  }

  /**
   * Get the node of the release the target `name` names for the target
   * platform, selected the first time it is asked for: a package named
   * {@link packageName} at the version selected, fetched only when its files
   * are wanted. Under `run` its files are the release as a program
   * ({@link underOperation}).
   */
  public resolvedTarget(name: string): Computable<ResolvedNode> {
    return this.context.resolvedTarget(`${this.context.name}:${name}`, () => this.release(name));
  }

  /** Make the node of the release `written` names (see {@link resolvedTarget}). */
  private release(written: string): Computable<ResolvedNode> {
    return this.context.getGlobalString(TARGET).then(target => {
      const platform = target.toUnmaskedString();
      return this.select(written, platform).then(selected => {
        const version = this.domain.versionToString(selected);
        return this.archive(version, platform).then(source => {
          const key = source.url.toUnmaskedString();
          const release = (): Computable<FileSet> =>
            fetchArchive(this.context, {
              key,
              tag: this.archiveTag,
              report: { resource: this.title, role: "content" },
              source: () => Computable.resolve(source),
              keep: files => this.keepArchive(files),
            });
          const pkg = (): Computable<PackageFileSet> => release().then(files => new PackageFileSet(files, this.packageName, version));
          return this.underOperation(new ResolvedNode({ key, files: pkg }, this.packageName, version));
        });
      });
    });
  }

  /** Resolve what the release `node` is under this instance's operation: under `run`, the
   *  release as a program; under any other, itself. */
  private underOperation(node: ResolvedNode): Computable<ResolvedNode> {
    if (this.context.operation !== "run") {
      return Computable.resolve(node);
    }
    const files = (): Computable<RunnableFileSet> => node.content.files().then(held => this.makeRunnable(held as PackageFileSet));
    return Computable.resolve(
      new ResolvedNode({ key: `runnable ${node.content.key}`, plain: true, files }, node.packageName, node.version)
    );
  }

  /** @return the files of a release's archive as the release holds them: by default, its one top directory stripped. */
  protected keepArchive(files: FileSet): FileSet {
    return stripArchiveRoot(files);
  }

  /** Make a release runnable (see {@link releaseRunnable}). */
  protected makeRunnable(pkg: PackageFileSet): Computable<RunnableFileSet> {
    return Computable.resolve(releaseRunnable(pkg, this.binDirectories));
  }

  /** Select the version `written` names: itself where it is exact, else the
   *  one {@link selectFrom} selects, re-reading a held list that has none. */
  private select(written: string, target: string): Computable<V> {
    let constraint: C;
    try {
      constraint = this.domain.parseConstraint(written);
    } catch {
      return Computable.reject(
        new FabrError(`'${written}' is not a ${this.title} version or range`).withHelp(
          `\`fabr ls ${this.name}\` lists the releases published for the target platform`
        )
      );
    }
    const exact = this.domain.exactVersion?.(written);
    if (exact !== undefined) {
      return Computable.resolve(exact);
    }
    if (this.domain.isFloorless(constraint)) {
      return Computable.reject(
        new FabrError(`'${written}' has no version lower bound, so it selects no ${this.title} release`).withHelp(
          `name a version, or a range with a lower bound, as in '${this.name}:<version>'; \`fabr ls ${this.name}\` lists the releases published for the target platform`
        )
      );
    }
    const lowest = (versions: V[]): V | undefined => this.selectFrom(versions, constraint);
    return this.publishedVersions(target, false).then(held => {
      const found = lowest(held);
      return found !== undefined
        ? Computable.resolve(found)
        : this.publishedVersions(target, true).then(listed => {
            const relisted = lowest(listed);
            if (relisted === undefined) {
              throw new FabrError(`No ${this.title} release for ${target} satisfies '${written}'`).withHelp(
                `\`fabr ls ${this.name}\` lists the releases published for the target platform`
              );
            }
            return relisted;
          });
    });
  }

  /**
   * Select from `versions`, the published versions, the one a constraint that
   * is no exact version names. By default, the lowest satisfying `constraint`,
   * and a stable one unless the constraint's own minimum is a prerelease.
   * Undefined where none satisfies it.
   */
  protected selectFrom(versions: V[], constraint: C): V | undefined {
    return lowestSatisfying(this.domain, versions, constraint);
  }

  /** List the versions published for `target`, as {@link listVersions} reads them, once a run each way. */
  private publishedVersions(target: string, revalidate: boolean): Computable<V[]> {
    return this.versionLists.getOrCreate(`${revalidate} ${target}`, () =>
      this.listVersions(target, revalidate).then(texts =>
        texts.flatMap(text => {
          try {
            return [this.domain.parseVersion(text)];
          } catch {
            return [];
          }
        })
      )
    );
  }

  /** Find a release's archive for `target`, once a run. */
  private archive(version: string, target: string): Computable<IDownloadSource> {
    return this.archives.getOrCreate(`${version} ${target}`, () => this.findArchive(version, target));
  }
}

/**
 * Find the lowest of `versions` satisfying `constraint`: a stable version
 * only, unless the constraint's own minimum is a prerelease.
 */
function lowestSatisfying<V, C>(domain: VersionDomain<V, C>, versions: V[], constraint: C): V | undefined {
  const stable = (version: V): boolean => domain.isStable?.(version) ?? true;
  const stableOnly = stable(domain.minimumOf(constraint));
  return versions.filter(version => domain.satisfies(version, constraint) && (!stableOnly || stable(version))).sort(domain.compare)[0];
}

/**
 * Make a release runnable: the release is the install, launched directly,
 * and its surface offers every file by path and each command in the first of
 * `binDirectories` holding one by name (`javac`, for `javac.exe` too). A
 * command is an executable file there, or, as Windows archives record no
 * modes, an `.exe`. The release's symlinks (`bin/npm`) stay in the install
 * but are left off the surface: a symlink there is read as a command
 * targeting an install path, and these target paths relative to the link.
 */
export function releaseRunnable(release: FileSet, binDirectories: readonly string[]): RunnableFileSet {
  const files = [...release].filter(([, file]) => !(file instanceof SymlinkFile));
  const inBin = (bin: string, name: string): boolean => name.startsWith(bin) && !name.substring(bin.length).includes("/");
  const bin = binDirectories.find(dir => files.some(([name]) => inBin(dir, name)));
  const commands =
    bin === undefined
      ? []
      : files
          .filter(([name, file]) => inBin(bin, name) && (name.endsWith(EXE) || (file.mode & 0o111) !== 0))
          .map(([name]): [string, IFile] => {
            const command = name.substring(bin.length);
            return [command.endsWith(EXE) ? command.slice(0, -EXE.length) : command, new SymlinkFile(name)];
          });
  /* The release's names are canonical already; only the commands' need checking. */
  const canonical = commands.every(([command]) => isCanonicalFileName(command));
  return new RunnableFileSet(
    release,
    [],
    undefined,
    "",
    new FileSet(new Map([...files, ...commands]), undefined, canonical ? CANONICAL : undefined)
  );
}
