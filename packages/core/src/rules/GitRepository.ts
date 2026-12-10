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
 * The `git_repository` repository: the files of git repositories at a
 * revision, read from their remotes with no checkout. A name is
 * `<repository path>:<revision>[:<path>]`; the repository path is appended to
 * the declaration's `url` to make the remote. A revision is a full commit
 * hash, a tag, or an abbreviated hash; a tag or abbreviated hash is read as
 * the commit it names, held for a day. A read of a revision fetches and writes
 * into the cache only the files it selects.
 */

import { Computable } from "../core/Computable";
import { FabrError } from "../core/Errors";
import { FileSet, FileSource, IFile } from "../core/FileSet";
import { hashString } from "../core/FSWrapper";
import { MemoryFile } from "../core/MemoryFS";
import { Name } from "../core/Name";
import { ResolvedNode } from "../core/PackageFileSet";
import { IncompleteRef } from "../core/IncompleteRef";
import { Reference } from "../core/Reference";
import { INamespaceMatch, matchAt, Namespace } from "../core/Namespace";
import { TargetRef, TargetSource } from "../core/TargetRef";
import { secure, SecureString } from "../core/SecureString";
import { shownUrl } from "../core/Fetch";
import { ISourcePathStep, SOURCE_PATH_PROVENANCE } from "../core/Provenance";
import { toArgv } from "../core/RunnableFileSet";
import { FILES_OPERATION } from "../model/Constraints";
import { PluginKey } from "../model/ExecutionContext";
import { publishesNothingFor } from "../resolver/PackageResolver";
import { TargetContext } from "../context/index";
import {
  GitStore,
  IGitHost,
  IGitProgram,
  ITreeEntry,
  listTags,
  MINIMUM_ABBREVIATION,
  ObjectFormat,
  objectFormatOf,
  parseTree,
  readObjectFormat,
  readTag,
  serializeTree,
  StoreKind,
} from "../support/GitStore";
import { RepositoryImplementation } from "./Types";

/** The operations a revision's files are answered under: built with, and read for their files. */
const GIT_OPERATIONS = new Set(["build", FILES_OPERATION]);

/** The cache tag a revision's tree listing is kept under, by its commit: bump it when what is kept changes. */
const TREE_TAG = "git:tree:1";

/** The name of the listing in its entry. */
const LISTING = "tree";

/** The cache tag the files a read selects from a revision are kept under, by its commit and the paths selected. */
const FILES_TAG = "git:files:1";

/** The cache tag the commit a tag or abbreviated hash names is kept under, by its remote and the revision. */
const REVISION_TAG = "git:revision:1";

/** The name of that commit's file in its entry. */
const COMMIT = "commit";

/** The run's object stores, one per remote, object format and kind. */
const GIT_STORES = new PluginKey<Map<string, GitStore>>("git-stores");

/** A commit hash: a SHA-1 or SHA-256 object id, in lowercase hex. */
const COMMIT_HASH = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** An abbreviated hash: a shorter run of lowercase hex digits, at least {@link MINIMUM_ABBREVIATION}. */
const ABBREVIATION = new RegExp(`^[0-9a-f]{${MINIMUM_ABBREVIATION},63}$`);

/**
 * The namespace a `git_repository` declaration is: every repository under its
 * `url`, each named by its path there, and each revision of one a target
 * whose files are the revision's tree.
 */
export class GitRepository implements Namespace, TargetSource {
  constructor(
    private readonly context: TargetContext,
    /** The declaration's `url`, which a repository path is appended to. */
    private readonly url: SecureString
  ) {}

  /**
   * Answer `name`: a repository path alone with an {@link IncompleteRef}, which
   * needs a revision; a repository path and a revision with the revision's
   * target, the rest of the name projecting into its files. Only `:` ends a
   * part. Throws where the repository path or revision is not written
   * literally, or a marker is written on either.
   */
  public getPrefixMatches(name: Name): INamespaceMatch[] {
    const written = name.withoutMarker().toBaseString();
    const literal = name.withoutMarker().getLiteralPrefix();
    if (written === "") {
      return [matchAt(name, 0, new IncompleteRef(this, ""), "a git repository")];
    }
    const pathEnd = written.indexOf(":");
    const repository = pathEnd === -1 ? written : written.substring(0, pathEnd);
    const revisionEnd = pathEnd === -1 ? -1 : written.indexOf(":", pathEnd + 1);
    const end = pathEnd === -1 ? written.length : revisionEnd === -1 ? written.length : revisionEnd;
    if (literal.length < end) {
      throw new FabrError(`'${name.toDisplayString()}' does not name its repository and revision literally`).withHelp(
        `a repository is named as '${this.context.name}:<repository path>:<revision>', without a pattern; a pattern may follow, as in ':<revision>:src/**'`
      );
    }
    if (repository === "") {
      throw new FabrError(`'${name.toDisplayString()}' names no repository`).withHelp(
        `name a repository by its path under ${shownUrl(this.url)}, as in '${this.context.name}:<owner>/<repository>:<revision>'`
      );
    }
    if (pathEnd === -1) {
      return [matchAt(name, end, new IncompleteRef(this, repository), "a git repository")];
    }
    const revision = written.substring(pathEnd + 1, end);
    return [matchAt(name, end, new TargetRef(this, `${repository}:${revision}`), "a git revision")];
  }

  /** Refuse to take children: a repository's revisions are named one at a time ({@link list} lists its tags), and the repositories under `url` cannot be listed. */
  public children(within: string): Computable<Map<string, Reference>> {
    return within === ""
      ? Computable.reject(this.unlisted())
      : this.list(within).then(() => {
          throw new FabrError(`'${this.context.name}:${within}' names no revision`).withHelp(
            `name one revision, as in '${this.context.name}:${within}:<tag or commit hash>'; 'fabr ls ${this.context.name}:${within}' lists its tags`
          );
        });
  }

  /** List the tags of the repository `within` names, as the remote has them now; the repositories under `url` cannot be listed. */
  public list(within: string): Computable<string[]> {
    if (within === "") {
      return Computable.reject(this.unlisted());
    }
    const remote = remoteOf(this.url, within);
    const cache = this.context.execution.buildCache;
    return this.program().then(git => {
      const dir = cache.createWorkDir();
      return listTags(git, remote, dir, this.hostOf(remote)).finally(() => cache.releaseWorkDir(dir));
    });
  }

  /** Make the error refusing to list the repositories under `url`. */
  private unlisted(): FabrError {
    return new FabrError(`${this.context.name} cannot list the repositories it holds`).withHelp(
      `name a repository and a revision, as in '${this.context.name}:<repository path>:<tag or commit hash>'`
    );
  }

  /**
   * Get the node of the revision `name` names (`<repository path>:<revision>`):
   * plain files, a source over the revision's tree ({@link RevisionSource}). A
   * tag or abbreviated hash is read as the commit it names ({@link commitOf}).
   * Rejects where the revision is none of a commit hash, a tag name or an
   * abbreviated hash, and under an operation other than `build` and `files`.
   */
  public resolvedTarget(name: string): Computable<ResolvedNode> {
    const at = name.indexOf(":");
    const repository = name.substring(0, at);
    const revision = name.substring(at + 1);
    const { operation } = this.context;
    if (!GIT_OPERATIONS.has(operation)) {
      return Computable.reject(publishesNothingFor({ name: this.context.name }, "its revisions' files", operation));
    }
    if (revision.includes("/") && COMMIT_HASH.test(revision.substring(0, revision.indexOf("/")))) {
      return Computable.reject(
        new FabrError(`'${revision}' in '${this.context.name}:${name}' is not a revision`).withHelp(
          "write ':' after the commit hash to name a path in it, as in ':<commit hash>:docs/**'"
        )
      );
    }
    const refused = COMMIT_HASH.test(revision) ? undefined : tagNameError(revision);
    if (refused !== undefined) {
      return Computable.reject(
        new FabrError(`'${revision}' in '${this.context.name}:${name}' is not a revision: ${refused}`).withHelp(
          "name a revision by its commit hash, a tag, or an abbreviated hash"
        )
      );
    }
    return this.context.resolvedTarget(`${this.context.name}:${name}`, () =>
      (COMMIT_HASH.test(revision) ? Computable.resolve(revision) : this.commitOf(repository, revision)).then(commit => {
        const store = this.storeOf(repository, objectFormatOf(commit)!, "objects");
        const host = this.hostOf(remoteOf(this.url, repository));
        const origin: ISourcePathStep = { kind: SOURCE_PATH_PROVENANCE, sourcePath: `${this.context.name}:${name}` };
        const source = new RevisionSource(this.context, store, host, commit, origin);
        return new ResolvedNode({ key: `git ${commit}`, plain: true, files: () => Computable.resolve([source]) }, this.context.name);
      })
    );
  }

  /**
   * Get the commit `revision`, a tag or abbreviated hash, names in the
   * repository at `repository`: the tag of that name where the remote has one,
   * as git reads a name, otherwise the one commit of its branches and tags an
   * abbreviated hash begins. Kept in the cache as a pointer, read again once a
   * day and under `--refresh`.
   */
  private commitOf(repository: string, revision: string): Computable<string> {
    const remote = remoteOf(this.url, repository);
    const host = this.hostOf(remote);
    return this.context
      .memoize(
        REVISION_TAG,
        secure`${remote} ${revision}`.toUnmaskedString(),
        dir =>
          this.program()
            .then(git =>
              readTag(git, remote, revision, dir, host).then(tagged => {
                if (tagged !== undefined) {
                  return tagged;
                }
                if (!ABBREVIATION.test(revision)) {
                  throw new FabrError(`${shownUrl(remote)} has no tag '${revision}'`).withHelp(
                    "name a revision by a tag the repository has, or by its commit hash"
                  );
                }
                return readObjectFormat(git, remote, dir, host).then(format => {
                  if (format === undefined) {
                    throw new FabrError(`${shownUrl(remote)} has no branches or tags for '${revision}' to name a commit of`);
                  }
                  return this.storeOf(repository, format, "history").findAbbreviated(revision, host);
                });
              })
            )
            .then(commit => {
              if (objectFormatOf(commit) === undefined) {
                throw new FabrError(`${shownUrl(remote)} named '${commit}' for '${revision}', which is not a commit hash`);
              }
              return new FileSet(new Map([[COMMIT, MemoryFile.from(commit)]]));
            }),
        { immutable: false, resource: `revision '${revision}' of ${shownUrl(remote)}` }
      )
      .then(kept => kept.getFile(COMMIT)!.readString());
  }

  /** Get the run's `kind` store of the remote `repository` names, in `format`. */
  private storeOf(repository: string, format: ObjectFormat, kind: StoreKind): GitStore {
    const remote = remoteOf(this.url, repository);
    const stores = this.context.execution.getOrCreatePluginContext(GIT_STORES, () => new Map<string, GitStore>());
    const key = GitStore.keyOf(remote, format, kind);
    let store = stores.get(key);
    if (store === undefined) {
      store = new GitStore(this.context.execution.buildCache, remote, format, kind);
      stores.set(key, store);
    }
    return store;
  }

  /** Make what a store is given to run git as this configuration runs it, and to report its fetches from `remote`. */
  private hostOf(remote: SecureString): IGitHost {
    return {
      program: () => this.program(),
      fetching: (resource, role, work) => this.context.runTask({ kind: "fetch", url: shownUrl(remote), resource, role }, work),
    };
  }

  /** Get how git is run: the program `GIT` names, written to the tree pool where it is not the host's. */
  private program(): Computable<IGitProgram> {
    return this.context
      .getGlobalRunnable("GIT")
      .then(git => this.context.ensureTree(git).then(tree => ({ argv: toArgv(git.toCommandLine([], { base: tree })), env: git.env })));
  }
}

/**
 * The files of one revision: its tree listed once, and only the files a name
 * selects fetched and written into the cache. The listing and each selection's
 * files are kept in the cache by the commit alone, which names the content
 * whichever remote it is read from, so a later run reads them without git.
 */
class RevisionSource implements FileSource {
  /** The revision's tree, once asked for. */
  private listing?: Computable<ITreeEntry[]>;

  constructor(
    private readonly context: TargetContext,
    private readonly store: GitStore,
    private readonly host: IGitHost,
    private readonly commit: string,
    /** The `source-path` step every file of the revision carries. */
    private readonly origin: ISourcePathStep
  ) {}

  /** Get the files `name` selects, extracting only those, each named as `name` names it under `prefix`. */
  public find(name: Name, prefix?: string): Computable<FileSet> {
    const selects = name.makeProjector();
    return this.entries()
      .then(entries => this.extract(entries.filter(entry => selects(entry.path) !== undefined)))
      .then(files => files.find(name, prefix));
  }

  /** Get the file at `path` exactly, extracting it alone, or undefined where the tree has none. */
  public get(path: string): Computable<IFile | undefined> {
    return this.entries().then(entries => {
      const entry = entries.find(each => each.path === path);
      return entry === undefined ? Computable.resolve(undefined) : this.extract([entry]).then(files => files.getFile(path));
    });
  }

  /** Get the revision's tree, listed by the store where the cache does not hold it. */
  private entries(): Computable<ITreeEntry[]> {
    let listing = this.listing;
    if (listing === undefined) {
      listing = this.context
        .memoize(TREE_TAG, this.commit, () =>
          this.store
            .listTree(this.commit, this.host)
            .then(entries => new FileSet(new Map([[LISTING, new MemoryFile(serializeTree(entries))]])))
        )
        .then(kept => kept.getFile(LISTING)!.getBuffer())
        .then(parseTree);
      this.listing = listing;
      const made = listing;
      made.catch(() => {
        if (this.listing === made) {
          this.listing = undefined;
        }
      });
    }
    return listing;
  }

  /** Get the files of `entries`, by their paths, extracted where the cache does not hold them. */
  private extract(entries: readonly ITreeEntry[]): Computable<FileSet> {
    if (entries.length === 0) {
      return Computable.resolve(new FileSet(new Map(), this.origin));
    }
    const selected = hashString(
      entries
        .map(entry => entry.path)
        .sort()
        .join("\0")
    );
    return this.context
      .memoize(FILES_TAG, `${this.commit} ${selected}`, () =>
        this.store.extractFiles(this.commit, entries, this.host, () => this.context.execution.buildCache.getTemporaryWriteStream())
      )
      .then(files => new FileSet(files, this.origin));
  }
}

/** @return the remote of the repository at `repository` under `url`: appended, with a `/` between unless `url` ends in `/` or `:`. */
export function remoteOf(url: SecureString, repository: string): SecureString {
  const text = url.toUnmaskedString();
  return url.concat(text.endsWith("/") || text.endsWith(":") ? repository : `/${repository}`);
}

/** The characters git refuses in a ref name, and those fabr reads as syntax in a name. */
// eslint-disable-next-line no-control-regex -- git refuses control characters in a ref name
const REFUSED_IN_TAG = /[\x00-\x20\x7f~^:?*[\\$<,;]/;

/**
 * @return why `tag` cannot be a tag's name, by git's rules for a ref name
 * (`git check-ref-format`) and fabr's for a name, or undefined where it can.
 */
export function tagNameError(tag: string): string | undefined {
  const refused = REFUSED_IN_TAG.exec(tag);
  if (refused !== null) {
    return `a tag name cannot hold ${refused[0] <= " " || refused[0] === "\x7f" ? "a space or control character" : `'${refused[0]}'`}`;
  }
  if (tag === "" || tag === "@" || tag.includes("..") || tag.includes("@{") || tag.endsWith(".")) {
    return "git refuses it as a ref name";
  }
  if (tag.split("/").some(part => part === "" || part.startsWith(".") || part.endsWith(".lock"))) {
    return "git refuses it as a ref name";
  }
  return undefined;
}

/** Make the namespace of the `git_repository` declaration `context` reads. */
function createGitRepository(context: TargetContext): Computable<Namespace> {
  return context.getRequiredString("url").then(url => new GitRepository(context, url));
}

/** The implementation GIT.fabr's `repository` declaration names. */
export default { provider: createGitRepository } satisfies RepositoryImplementation;
