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
 * the declaration's `url` to make the remote. A revision is a full commit hash,
 * whose files are written into the cache, all of them, when it is first read.
 */

import { Computable } from "../core/Computable";
import { FabrError } from "../core/Errors";
import { FileSet } from "../core/FileSet";
import { Name } from "../core/Name";
import { ResolvedNode } from "../core/PackageFileSet";
import { IncompleteRef } from "../core/IncompleteRef";
import { Reference } from "../core/Reference";
import { INamespaceMatch, matchAt, Namespace } from "../core/Namespace";
import { TargetRef, TargetSource } from "../core/TargetRef";
import { SecureString } from "../core/SecureString";
import { shownUrl } from "../core/Fetch";
import { ISourcePathStep, SOURCE_PATH_PROVENANCE } from "../core/Provenance";
import { toArgv } from "../core/RunnableFileSet";
import { FILES_OPERATION } from "../model/Constraints";
import { PluginKey } from "../model/ExecutionContext";
import { publishesNothingFor } from "../resolver/PackageResolver";
import { TargetContext } from "../context/index";
import { GitStore, IGitHost, IGitProgram, objectFormatOf } from "../support/GitStore";
import { RepositoryImplementation } from "./Types";

/** The operations a revision's files are answered under: built with, and read for their files. */
const GIT_OPERATIONS = new Set(["build", FILES_OPERATION]);

/** The cache tag a revision's files are kept under, by its commit: bump it when what is kept changes. */
const REVISION_TAG = "git:revision:1";

/** The run's object stores, one per remote and object format. */
const GIT_STORES = new PluginKey<Map<string, GitStore>>("git-stores");

/** A commit hash: a SHA-1 or SHA-256 object id, in lowercase hex. */
const COMMIT_HASH = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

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
        `a repository is named as '${this.context.name}:<repository path>:<commit hash>', without a pattern; a pattern may follow, as in ':<commit hash>:src/**'`
      );
    }
    if (repository === "") {
      throw new FabrError(`'${name.toDisplayString()}' names no repository`).withHelp(
        `name a repository by its path under ${shownUrl(this.url)}, as in '${this.context.name}:<owner>/<repository>:<commit hash>'`
      );
    }
    if (pathEnd === -1) {
      return [matchAt(name, end, new IncompleteRef(this, repository), "a git repository")];
    }
    const revision = written.substring(pathEnd + 1, end);
    return [matchAt(name, end, new TargetRef(this, `${repository}:${revision}`), "a git revision")];
  }

  /** Refuse to take children: a repository's revisions are named one at a time, and the repositories under `url` cannot be listed. */
  public children(within: string): Computable<Map<string, Reference>> {
    return Computable.reject(this.unlisted(within));
  }

  /** Refuse to list: neither the repositories under `url` nor a repository's revisions are listed. */
  public list(within: string): Computable<string[]> {
    return Computable.reject(this.unlisted(within));
  }

  /** Make the error refusing to list `within`. */
  private unlisted(within: string): FabrError {
    return within === ""
      ? new FabrError(`${this.context.name} cannot list the repositories it holds`).withHelp(
          `name a repository and a revision, as in '${this.context.name}:<repository path>:<commit hash>'`
        )
      : new FabrError(`'${this.context.name}:${within}' names no revision, and its revisions cannot be listed`).withHelp(
          `name one revision by its commit hash, as in '${this.context.name}:${within}:<commit hash>'`
        );
  }

  /**
   * Get the node of the revision `name` names (`<repository path>:<revision>`):
   * plain files, the revision's tree, every file of it fetched and kept in the
   * cache, by its commit, when they are first wanted.
   * Rejects where the revision is not a full commit hash, and under an
   * operation other than `build` and `files`.
   */
  public resolvedTarget(name: string): Computable<ResolvedNode> {
    const at = name.indexOf(":");
    const repository = name.substring(0, at);
    const revision = name.substring(at + 1);
    const { operation } = this.context;
    if (!GIT_OPERATIONS.has(operation)) {
      return Computable.reject(publishesNothingFor({ name: this.context.name }, "its revisions' files", operation));
    }
    if (!COMMIT_HASH.test(revision)) {
      return Computable.reject(
        new FabrError(`'${revision}' in '${this.context.name}:${name}' is not a commit hash`).withHelp(
          revision.includes("/")
            ? "write ':' after the commit hash to name a path in it, as in ':<commit hash>:docs/**'"
            : "name a revision by its full commit hash, 40 lowercase hex digits (64 in a SHA-256 repository)"
        )
      );
    }
    return this.context.resolvedTarget(`${this.context.name}:${name}`, () => {
      const store = this.storeOf(repository, revision);
      const host = this.hostOf(remoteOf(this.url, repository));
      const origin: ISourcePathStep = { kind: SOURCE_PATH_PROVENANCE, sourcePath: `${this.context.name}:${name}` };
      /* Named by the commit alone: it names the content, whichever remote it is read from. */
      const files = (): Computable<FileSet[]> =>
        this.context
          .memoize(REVISION_TAG, revision, () =>
            store.extractTree(revision, host, () => this.context.execution.buildCache.getTemporaryWriteStream())
          )
          .then(tree => [new FileSet(tree, origin)]);
      return Computable.resolve(new ResolvedNode({ key: `git ${revision}`, plain: true, files }, this.context.name));
    });
  }

  /** Get the run's object store of the remote `repository` names, in the object format of `commit`. */
  private storeOf(repository: string, commit: string): GitStore {
    const remote = remoteOf(this.url, repository);
    const format = objectFormatOf(commit)!;
    const stores = this.context.execution.getOrCreatePluginContext(GIT_STORES, () => new Map<string, GitStore>());
    const key = GitStore.keyOf(remote, format);
    let store = stores.get(key);
    if (store === undefined) {
      store = new GitStore(this.context.execution.buildCache, remote, format);
      stores.set(key, store);
    }
    return store;
  }

  /** Make what a store is given to run git as this configuration runs it, and to report its fetches from `remote`. */
  private hostOf(remote: SecureString): IGitHost {
    return {
      program: () => this.program(),
      fetching: (resource, work) => this.context.runTask({ kind: "fetch", url: shownUrl(remote), resource, role: "content" }, work),
    };
  }

  /** Get how git is run: the program `GIT` names, written to the tree pool where it is not the host's. */
  private program(): Computable<IGitProgram> {
    return this.context
      .getGlobalRunnable("GIT")
      .then(git => this.context.ensureTree(git).then(tree => ({ argv: toArgv(git.toCommandLine([], { base: tree })), env: git.env })));
  }
}

/** @return the remote of the repository at `repository` under `url`: appended, with a `/` between unless `url` ends in `/` or `:`. */
export function remoteOf(url: SecureString, repository: string): SecureString {
  const text = url.toUnmaskedString();
  return url.concat(text.endsWith("/") || text.endsWith(":") ? repository : `/${repository}`);
}

/** Make the namespace of the `git_repository` declaration `context` reads. */
function createGitRepository(context: TargetContext): Computable<Namespace> {
  return context.getRequiredString("url").then(url => new GitRepository(context, url));
}

/** The implementation GIT.fabr's `repository` declaration names. */
export default { provider: createGitRepository } satisfies RepositoryImplementation;
