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
 * The `go_repository` repository: Go modules, as a module proxy serves them
 * (`GOPROXY`'s protocol: `<path>/@v/list`, `@v/<version>.mod`,
 * `@v/<version>.zip`), each checked against the `h1:` hashes the checksum
 * database at `checksum_url` records for it, where one is set. Its requests
 * are signed with the credential it is made with, else with the user's
 * `.netrc` (see GoAuth.ts). A module's requirements are its
 * go.mod's `require` lines; its files are its zip's, with its go.mod as the
 * proxy serves it where the zip holds none.
 */

import { createHash } from "crypto";
import {
  DefaultRepository,
  Computable,
  Credential,
  DOC_OPERATION,
  FabrError,
  fetchArchive,
  fetchDocument,
  FileSet,
  HttpStatusError,
  MemoryCache,
  MemoryFile,
  Namespace,
  onlyTo,
  PackageFileSet,
  RepositoryImplementation,
  ResolvedNode,
  publishesNothingFor,
  Requirement,
  SecureString,
  shownUrl,
  SOURCES_OPERATION,
  SyntheticTarget,
  TargetContext,
  urlJoin,
  urlRoot,
  VersionNotFoundError,
  versionNames,
} from "@fabr-build/core";
import { parseGoMod, prunesModuleGraph } from "./GoMod";
import { GoModuleConstraint, GoModuleVersion, parseGoModuleVersion } from "./GoModuleVersion";
import { goAuth, GoAuth } from "./GoAuth";
import { escapeModulePath, GO_FORMAT } from "./GoProtocol";
import { hash1, IModuleSums, toModuleSums } from "./ModuleHash";

/** @return `computed`, or undefined where it rejects as the server answering 410 (Gone), which a module proxy answers for what it does not hold, as for 404. */
function absentOnGone<T>(computed: Computable<T | undefined>): Computable<T | undefined> {
  return computed.catch(err => {
    if (err instanceof HttpStatusError && err.statusCode === 410) {
      return undefined;
    }
    throw err;
  });
}

/** Convert a proxy's `@v/list` to the versions it lists, one per line. */
function toVersionList(text: string): string[] {
  return text
    .split("\n")
    .map(line => line.trim())
    .filter(line => line !== "");
}

/** A `go_repository` repository: the module proxy at `url`, checked against the checksum database at `checksumUrl`, or unchecked where it is undefined; its proxy requests signed with `credential`, its checksum requests with the user's `.netrc`. */
export class GoRepository extends DefaultRepository<GoModuleVersion, GoModuleConstraint> {
  public readonly format = GO_FORMAT;
  private readonly versions = new MemoryCache<string, GoModuleVersion[] | undefined>();
  private readonly revalidatedVersions = new MemoryCache<string, GoModuleVersion[] | undefined>();
  private readonly sums = new MemoryCache<string, IModuleSums | undefined>();
  private readonly mods = new MemoryCache<string, string>();

  constructor(
    private readonly context: TargetContext,
    private readonly url: SecureString,
    private readonly checksumUrl: SecureString | undefined,
    private readonly credential: Credential,
    private readonly checksumCredential: Credential
  ) {
    super();
  }

  public get identity(): string {
    return this.url.toUnmaskedString();
  }

  public get name(): string {
    return this.context.name;
  }

  public get operation(): string {
    return this.context.operation;
  }

  /** Get the target the version `name` is under this instance's operation: a `go_module`
   * of the type's defaults, built, run and tested from its sources as a
   * project's module is; under `sources` it is none, the version being its
   * sources, and under `doc` none. */
  public getTarget(name: string): SyntheticTarget | undefined {
    return this.operation === SOURCES_OPERATION || this.operation === DOC_OPERATION
      ? undefined
      : { type: "go_module", name: `${this.context.name}:${name}`, properties: {} };
  }

  /** Resolve what `selection` is under this instance's operation: the
   * module's sources, itself, under `sources`; the `go_module` it is under
   * any other ({@link getTarget}). Rejects under `doc`, for which a module
   * publishes nothing. */
  public resolve(selection: ResolvedNode): Computable<ResolvedNode> {
    return this.operation === DOC_OPERATION
      ? Computable.reject(publishesNothingFor(this, selection.packageName, this.operation))
      : this.context.resolveVersionTarget(this, selection);
  }

  /** List a module's published versions, newest first. The whole proxy cannot be listed. */
  public list(name: string): Computable<string[]> {
    if (name === "") {
      return Computable.reject(
        new FabrError(`the module proxy at ${shownUrl(this.url)} cannot list every module it holds`).withHelp(
          `name a module to list its versions, as in '${this.name}:golang.org/x/sync'`
        )
      );
    }
    return versionNames(this.format, name, this.publishedVersions(name, true));
  }

  /** Get the environment a resolution depends on: none, as a module's requirements are the same everywhere. */
  public environmentKey(): Computable<string> {
    return Computable.resolve("");
  }

  /** Get the requirements the go.mod of `name` at `version` states. */
  public getRequirements(name: string, version: GoModuleVersion): Computable<Requirement[]> {
    return this.goMod(name, version.text).then(text =>
      parseGoMod(text, `${name}@${version.text}/go.mod`).require.map(({ path, version: required }) => ({
        name: path,
        versionConstraint: required,
      }))
    );
  }

  /** @return true if the go.mod of `name` at `version` lists every module its
   * packages need ({@link prunesModuleGraph}), otherwise false. */
  public listsEveryRequirement(name: string, version: GoModuleVersion): Computable<boolean> {
    return this.goMod(name, version.text).then(text => prunesModuleGraph(parseGoMod(text, `${name}@${version.text}/go.mod`).go));
  }

  /** Get the lowest listed version at or above `constraint`'s floor, reading the list again where the one held has none. */
  public lowestAvailable(name: string, constraint: string): Computable<GoModuleVersion | undefined> {
    let parsed: GoModuleConstraint;
    try {
      parsed = GO_FORMAT.parseConstraint(constraint);
    } catch {
      return Computable.resolve(undefined);
    }
    const pick = (versions: GoModuleVersion[] | undefined): GoModuleVersion | undefined =>
      versions?.filter(version => GO_FORMAT.satisfies(version, parsed)).sort(GO_FORMAT.compare)[0];
    return this.publishedVersions(name, false).then(versions => {
      const found = pick(versions);
      return found || versions === undefined
        ? Computable.resolve<GoModuleVersion | undefined>(found)
        : this.publishedVersions(name, true).then(pick);
    });
  }

  public availableVersions(name: string): Computable<GoModuleVersion[] | undefined> {
    return this.publishedVersions(name, false);
  }

  /** Fetch a module's files, checked against the checksum database where there is one, with its go.mod where its zip holds none. */
  public fetch(name: string, version: GoModuleVersion): Computable<PackageFileSet> {
    const module = `${name}@${version.text}`;
    const prefix = `${module}/`;
    /* The hash is checked as the zip is kept, so a zip that does not match is never kept. */
    const verified =
      (sums: IModuleSums | undefined) =>
      (unpacked: FileSet): FileSet => {
        const outside = [...unpacked].map(([file]) => file).find(file => !file.startsWith(prefix));
        if (outside !== undefined) {
          throw new FabrError(`${module}'s zip holds '${outside}', outside ${prefix}`);
        }
        const computed = hash1([...unpacked].map(([file, content]): [string, string] => [file, content.hash]));
        if (sums !== undefined && computed !== sums.zip) {
          throw new FabrError(
            `${module} from ${shownUrl(this.url)} does not match the checksum database: its files hash to ${computed}, not ${sums.zip}`
          );
        }
        return unpacked.remap(file => file.substring(prefix.length));
      };
    return this.moduleSums(name, version.text)
      .then(sums =>
        fetchArchive(this.context, {
          /* Kept apart where unchecked, so a zip no database checked is never served as checked. */
          key: sums === undefined ? `${this.identity} ${module} unchecked` : `${this.identity} ${module}`,
          tag: "go:module:1",
          report: { resource: module, role: "content" },
          source: () =>
            Computable.resolve({ url: this.versionUrl(name, version.text, "zip"), expected: undefined, credential: this.credential }),
          keep: verified(sums),
        })
      )
      .then(own =>
        own.getFile("go.mod") !== undefined
          ? new PackageFileSet(own, name, version.text)
          : this.goMod(name, version.text).then(
              text =>
                new PackageFileSet(
                  FileSet.unionAll(own, new FileSet(new Map([["go.mod", MemoryFile.from(text)]]))),
                  name,
                  version.text
                )
            )
      );
  }

  /** @return the url of `name`'s `@v/<version>.<kind>` document. */
  private versionUrl(name: string, version: string, kind: "mod" | "zip" | "info"): SecureString {
    return urlJoin(this.url, `${escapeModulePath(name)}/@v/${escapeModulePath(version)}.${kind}`);
  }

  /**
   * Read the go.mod of `name` at `version`, checked against the checksum
   * database, where there is one, before it is kept and as it is read back.
   * Rejects with a VersionNotFoundError where the proxy or the database has
   * no such version.
   */
  private goMod(name: string, version: string): Computable<string> {
    return this.mods.getOrCreate(`${name}@${version}`, () => {
      const url = this.versionUrl(name, version, "mod");
      const unpublished = (): never => {
        throw new VersionNotFoundError(name, version, `${name}@${version} is not published at ${shownUrl(this.url)}`);
      };
      const checked =
        this.checksumUrl === undefined
          ? Computable.resolve<IModuleSums | undefined>(undefined)
          : this.recordedSums(this.checksumUrl, name, version).then(sums => sums ?? unpublished());
      return checked
        .then(sums =>
          absentOnGone(
            fetchDocument(this.context, {
              url,
              credential: this.credential,
              file: "go.mod",
              tag: "go:mod:2",
              report: { resource: "go.mod", role: "index" },
              convert: text => {
                parseGoMod(text, shownUrl(url));
                const computed = hash1([["go.mod", createHash("sha256").update(text).digest("hex")]]);
                if (sums !== undefined && computed !== sums.mod) {
                  throw new FabrError(
                    `${name}@${version}'s go.mod from ${shownUrl(this.url)} does not match the checksum database: it hashes to ${computed}, not ${sums.mod}`
                  );
                }
                return text;
              },
            })
          )
        )
        .then(text => (text === undefined ? unpublished() : text));
    });
  }

  /** Read the `h1:` hashes the checksum database records for `name` at `version`, or undefined where there is no checksum database. Rejects where it records none. */
  private moduleSums(name: string, version: string): Computable<IModuleSums | undefined> {
    const { checksumUrl } = this;
    if (checksumUrl === undefined) {
      return Computable.resolve(undefined);
    }
    return this.recordedSums(checksumUrl, name, version).then(sums => {
      if (sums === undefined) {
        throw new FabrError(`the checksum database at ${shownUrl(checksumUrl)} has no record of ${name}@${version}`);
      }
      return sums;
    });
  }

  /** Read the `h1:` hashes the checksum database at `checksumUrl` records for `name` at `version`, or undefined where it records none. */
  private recordedSums(checksumUrl: SecureString, name: string, version: string): Computable<IModuleSums | undefined> {
    return this.sums.getOrCreate(`${name}@${version}`, () => {
      const url = urlJoin(checksumUrl, `lookup/${escapeModulePath(name)}@${escapeModulePath(version)}`);
      return absentOnGone(
        fetchDocument(this.context, {
          url,
          credential: this.checksumCredential,
          file: "lookup",
          tag: "go:sums:1",
          report: { resource: "checksums", role: "index" },
          convert: text => toModuleSums(text, name, version),
        })
      );
    });
  }

  /** List a module's versions from its `@v/list`, or undefined where the proxy has no such module. Read once a run each way. */
  private publishedVersions(name: string, forceRevalidate: boolean): Computable<GoModuleVersion[] | undefined> {
    const url = urlJoin(this.url, `${escapeModulePath(name)}/@v/list`);
    return (forceRevalidate ? this.revalidatedVersions : this.versions).getOrCreate(name, () =>
      absentOnGone(
        fetchDocument(this.context, {
          url,
          credential: this.credential,
          file: "list",
          tag: "go:list:1",
          report: { resource: "version list", role: "index" },
          convert: toVersionList,
          options: { immutable: false, forceRevalidate },
        })
      ).then(listed =>
        listed?.flatMap(text => {
          try {
            return [parseGoModuleVersion(text)];
          } catch {
            return [];
          }
        })
      )
    );
  }
}

/**
 * Make the repository a `go_repository` declaration declares, or a namespace
 * makes with `url` and `credential`: its own `url` first, and its proxy
 * requests signed with `credential` in place of the user's `.netrc`.
 */
function createRepository(context: TargetContext, url?: SecureString, credential?: Credential): Computable<Namespace> {
  return Computable.forAll([context.getString("url"), context.getString("checksum_url")], (declared, checksumUrl) => {
    const at = declared ?? url;
    if (at === undefined) {
      throw new FabrError(`${context.name} states no url`).withHelp("write the module proxy's URL as its `url`");
    }
    const root = urlRoot(at);
    const netrc = GoAuth.credential(() => goAuth(context.execution));
    return new GoRepository(
      context,
      root,
      checksumUrl === undefined ? undefined : urlRoot(checksumUrl),
      credential === undefined ? netrc : onlyTo(new URL(root.toUnmaskedString()).origin, credential),
      netrc
    );
  });
}

/** The implementation GO.fabr's `repository` declaration names. */
export default { provider: createRepository } satisfies RepositoryImplementation;
