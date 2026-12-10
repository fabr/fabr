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
 * The object store of one git remote: a bare repository held as a kept work
 * dir of the build cache, used only as a database of the remote's objects.
 * A commit is fetched into it with its trees and no file content, as a
 * shallow blob-less clone fetches it; the content of the files a read
 * selects is fetched by object id, in one request per read. A remote's
 * history store holds every commit of its branches and tags, with no trees
 * or files, to find the commit an abbreviated hash names. The remote's tags
 * are read with no store at all ({@link readTag}).
 */

import fs from "fs";
import path from "path";
import { Readable } from "stream";
import { createHash } from "crypto";
import { BuildCache } from "../core/BuildCache";
import { Computable } from "../core/Computable";
import { FabrError, HttpStatusError, NoCredentialError } from "../core/Errors";
import { rename, writeFile } from "../core/FSWrapper";
import { FileSet, IFile } from "../core/FileSet";
import { SymlinkFile } from "../core/SymlinkFile";
import { secure, SecureString } from "../core/SecureString";
import { FetchRole } from "../core/Fetch";
import { executeInternalStream, IOutputHandle, ITaskReport } from "./Execute";
import { Semaphore } from "./Semaphore";

/** How fabr runs git: its command line up to the subcommand, and the variables it is started with. */
export interface IGitProgram {
  readonly argv: readonly SecureString[];
  readonly env: ReadonlyMap<string, SecureString>;
}

/** What an object store reports its network work through: runs `work` as a fetch task of `resource`, a read of `role`. */
export type FetchTaskRunner = <T>(resource: string, role: FetchRole, work: (report: ITaskReport) => Computable<T>) => Computable<T>;

/** What a store's caller supplies for each request: how git is run in its configuration, and how fetches are reported. */
export interface IGitHost {
  program(): Computable<IGitProgram>;
  readonly fetching: FetchTaskRunner;
}

/** One entry of a tree as `git ls-tree -r` lists it. */
export interface ITreeEntry {
  /** Its git mode: `100644`, `100755`, `120000` (a symlink) or `160000` (a submodule). */
  readonly mode: string;
  /** Its object id: a blob's, or a submodule's commit. */
  readonly id: string;
  /** Its path within the tree. */
  readonly path: string;
}

/** The object formats a repository may use, by the length of an object id. */
export type ObjectFormat = "sha1" | "sha256";

/** @return the object format whose ids are `id`'s length, or undefined where neither's are. */
export function objectFormatOf(id: string): ObjectFormat | undefined {
  return id.length === 40 ? "sha1" : id.length === 64 ? "sha256" : undefined;
}

/**
 * What a store holds: `objects`, the commits read and their trees and the
 * files selected from them, shallow; `history`, every commit of the remote's
 * branches and tags, without trees or files.
 */
export type StoreKind = "objects" | "history";

/** The partial-clone filter of each kind of store: what its fetches leave out. */
const FILTERS: Readonly<Record<StoreKind, string>> = { objects: "blob:none", history: "tree:0" };

/** The shortest abbreviated hash git reads: 4 hex digits. */
export const MINIMUM_ABBREVIATION = 4;

/** The repository's directory within the kept work dir. */
const REPOSITORY_DIR = "repository.git";
/** The git modes of an executable file, a symlink (whose blob is its target) and a submodule (whose id is a commit of another repository). */
const EXECUTABLE_MODE = "100755";
const SYMLINK_MODE = "120000";
const SUBMODULE_MODE = "160000";
/** The most files of a tree placed in the pool at once, each holding an open file while placed. */
const PLACING_AT_ONCE = 64;
/** The empty file git reads as the user's global configuration. */
const EMPTY_CONFIG = "empty.gitconfig";

/** The funnel a store's commands run under, which bounds nothing: the store's lock does. */
const UNLIMITED = new Semaphore(Number.MAX_SAFE_INTEGER);

/** The configuration every command runs with, over the store's own: no credential helper, protocol v2, no background maintenance. */
const COMMAND_CONFIG = ["-c", "credential.helper=", "-c", "protocol.version=2", "-c", "maintenance.auto=false", "-c", "gc.auto=0"];

/**
 * The object store of one remote in one object format. Its commands run one at
 * a time, and outside the run's process limit: a file's content is read from
 * the store while a step staging it holds a slot.
 */
export class GitStore {
  /** Held while a command runs, so commands on the repository run one at a time. */
  private readonly lock = new Semaphore(1);
  /** The kept work dir, once taken. */
  private slot?: string;
  /** True once the repository in {@link slot} is known to be whole. */
  private ready = false;
  /** The commits known to be held. */
  private readonly fetched = new Set<string>();
  /** Each commit's tree, as listed this run. */
  private readonly trees = new Map<string, Computable<ITreeEntry[]>>();

  constructor(
    private readonly cache: BuildCache,
    /** The remote's URL. */
    private readonly remote: SecureString,
    private readonly format: ObjectFormat,
    private readonly kind: StoreKind = "objects"
  ) {}

  /** @return the key of the kept work dir holding the `kind` store of `remote` in `format`. */
  public static keyOf(remote: SecureString, format: ObjectFormat, kind: StoreKind = "objects"): string {
    const digest = createHash("sha256").update(remote.toUnmaskedString()).digest("hex");
    return `git-${kind === "objects" ? "" : `${kind}-`}${format}-${digest.substring(0, 32)}`;
  }

  /**
   * Find the commit `prefix`, an abbreviated hash, names among the commits the
   * remote's branches and tags reach now, fetching them, without their trees,
   * first (refs the remote no longer has are pruned, and a commit no ref
   * reaches is not found). Rejects where it names none, or several. For a
   * `history` store.
   */
  public findAbbreviated(prefix: string, host: IGitHost): Computable<string> {
    return this.locked(host, git =>
      this.fetching(host, "branches and tags", "index", () =>
        this.run(
          git,
          [
            "fetch",
            "--quiet",
            "--prune",
            `--filter=${FILTERS.history}`,
            "--no-write-fetch-head",
            "--recurse-submodules=no",
            "origin",
            "+refs/heads/*:refs/remotes/origin/*",
            "+refs/tags/*:refs/tags/*",
          ],
          {}
        )
      )
        .then(() => this.run<Buffer>(git, ["rev-list", "--all"], {}))
        .then(out =>
          out
            .toString("utf8")
            .split("\n")
            .filter(id => id.startsWith(prefix))
            .sort()
        )
    ).then(commits => {
      if (commits.length === 1) {
        return commits[0];
      }
      if (commits.length === 0) {
        throw new FabrError(`'${prefix}' names no commit of a branch or tag of ${this.remote.toDisplayString()}`).withHelp(
          "name a revision by its full commit hash, or by a tag"
        );
      }
      throw new FabrError(
        `'${prefix}' is ambiguous in ${this.remote.toDisplayString()}: it begins ${commits.length} commits`
      ).withHelp(`name the revision by its full commit hash: ${commits.join(", ")}`);
    });
  }

  /**
   * List the tree of `commit`, fetching the commit and its trees first where
   * the store lacks them. Submodule entries are listed; the caller decides
   * what to do with them. Rejects where the remote has no such commit.
   */
  public listTree(commit: string, host: IGitHost): Computable<ITreeEntry[]> {
    let listed = this.trees.get(commit);
    if (listed === undefined) {
      listed = this.locked(host, git =>
        this.fetchCommit(git, host, commit).then(() =>
          this.run(git, ["ls-tree", "-r", "-z", "--full-name", commit], {}).then(parseTree)
        )
      );
      this.trees.set(commit, listed);
      listed.catch(() => {
        if (this.trees.get(commit) === listed) {
          this.trees.delete(commit);
        }
      });
    }
    return listed;
  }

  /**
   * Get the files of `entries`, entries of `commit`'s tree, by their paths:
   * each blob streamed into the cache's pool through a handle `open` makes,
   * with its mode, and each symlink as a link; submodules are left out. The
   * content the store lacks is fetched first, in one request.
   */
  public extractFiles(commit: string, entries: readonly ITreeEntry[], host: IGitHost, open: () => IOutputHandle): Computable<FileSet> {
    const byId = new Map<string, ITreeEntry[]>();
    for (const entry of entries.filter(entry => entry.mode !== SUBMODULE_MODE)) {
      byId.set(entry.id, [...(byId.get(entry.id) ?? []), entry]);
    }
    const ids = [...byId.keys()];
    if (ids.length === 0) {
      return Computable.resolve(new FileSet(new Map()));
    }
    return this.locked(host, git =>
      this.streamObjects(git, ids, byId, open).then(first =>
        first.missing.length === 0
          ? first.files
          : this.fetchObjects(git, host, first.missing)
              .then(() => this.streamObjects(git, first.missing, byId, open))
              .then(second => {
                if (second.missing.length > 0) {
                  throw new FabrError(`${this.remote.toDisplayString()} did not send ${second.missing.length} of '${commit}'s files`);
                }
                return [...first.files, ...second.files];
              })
      )
    ).then(files => new FileSet(new Map(files)));
  }

  /**
   * Read the objects `ids` with one `cat-file --batch`, each placed into the
   * pool once per tree entry naming it (`byId`), or read as a link's target.
   * @return the files placed, by path, and the ids the store lacks.
   */
  private streamObjects(
    git: IGitProgram,
    ids: readonly string[],
    byId: ReadonlyMap<string, ITreeEntry[]>,
    open: () => IOutputHandle
  ): Computable<{ files: Array<[string, IFile]>; missing: string[] }> {
    return this.run(git, ["cat-file", "--batch"], {
      stdin: Buffer.from(ids.map(id => `${id}\n`).join("")),
      consume: input =>
        Computable.from<{ files: Array<[string, IFile]>; missing: string[] }>((resolve, reject) => {
          const placed: Array<Computable<Array<[string, IFile]>>> = [];
          const missing: string[] = [];
          /* The handles made and not yet finalized, discarded where the batch fails. */
          const unfinished = new Set<IOutputHandle>();
          /* The reasons to pause reading: too many files being placed, or a handle that cannot take more yet. */
          let holds = 0;
          const hold = (): void => {
            if (holds++ === 0) {
              input.pause();
            }
          };
          const release = (): void => {
            if (--holds === 0) {
              input.resume();
            }
          };
          let placing = 0;
          const settled = (): void => {
            if (placing-- === PLACING_AT_ONCE) {
              release();
            }
          };
          splitBatch(input, {
            missing: id => missing.push(id),
            object: id => {
              const entries = byId.get(id) ?? [];
              const links = entries.filter(entry => entry.mode === SYMLINK_MODE);
              const blobs = entries.filter(entry => entry.mode !== SYMLINK_MODE);
              const handles = blobs.map(() => open());
              handles.forEach(handle => unfinished.add(handle));
              const target: Buffer[] = [];
              return {
                write: chunk => {
                  for (const handle of handles) {
                    if (!handle.stream.write(chunk)) {
                      /* Released once it drains, or closes having failed. */
                      hold();
                      let released = false;
                      const once = (): void => {
                        if (!released) {
                          released = true;
                          handle.stream.off("drain", once);
                          handle.stream.off("close", once);
                          release();
                        }
                      };
                      handle.stream.once("drain", once);
                      handle.stream.once("close", once);
                    }
                  }
                  if (links.length > 0) {
                    target.push(chunk);
                  }
                },
                end: () => {
                  const text = Buffer.concat(target).toString("utf8");
                  const files: Array<[string, IFile]> = links.map(entry => [entry.path, new SymlinkFile(text)]);
                  if (handles.length === 0) {
                    placed.push(Computable.resolve(files));
                    return;
                  }
                  handles.forEach(handle => unfinished.delete(handle));
                  if (++placing === PLACING_AT_ONCE) {
                    hold();
                  }
                  const finalized = Computable.forAll(
                    blobs.map((entry, at) =>
                      handles[at]
                        .finalize(entry.path, entry.mode === EXECUTABLE_MODE ? 0o755 : 0o644)
                        .then((file): [string, IFile] => [entry.path, file])
                    ),
                    (...done: Array<[string, IFile]>) => [...files, ...done]
                  );
                  finalized.then(settled, settled);
                  placed.push(finalized);
                },
              };
            },
          }).then(
            () =>
              Computable.forAll(placed, (...lists: Array<Array<[string, IFile]>>) => lists.flat()).then(
                files => resolve({ files, missing }),
                reject
              ),
            err => {
              unfinished.forEach(handle => handle.discard());
              reject(err);
            }
          );
        }),
    });
  }

  /** Run `work` with git as `host` runs it, holding the store's lock, the store opened first. */
  private locked<T>(host: IGitHost, work: (git: IGitProgram) => Computable<T>): Computable<T> {
    return host.program().then(git => this.lock.run(() => this.open(git).then(() => work(git))));
  }

  /**
   * Take the store's kept work dir and make the repository in it where it has
   * none, or clear the lock files a process killed while holding the slot
   * left in it. A failed attempt leaves the slot to be made again.
   */
  private open(git: IGitProgram): Computable<void> {
    if (this.ready) {
      return Computable.resolve(undefined);
    }
    const dir = (this.slot ??= this.cache.holdKeptWorkDir(GitStore.keyOf(this.remote, this.format, this.kind)));
    const repository = path.join(dir, REPOSITORY_DIR);
    if (fs.existsSync(path.join(repository, "HEAD"))) {
      removeLockFiles(repository);
      this.ready = true;
      return Computable.resolve(undefined);
    }
    const made = path.join(dir, `${REPOSITORY_DIR}.new`);
    fs.rmSync(made, { recursive: true, force: true });
    const settings = [
      ["remote.origin.promisor", "true"],
      ["remote.origin.partialclonefilter", FILTERS[this.kind]],
      ["extensions.partialClone", "origin"],
      ["core.repositoryformatversion", "1"],
      ["gc.auto", "0"],
      ["maintenance.auto", "false"],
      ["fetch.writeCommitGraph", "false"],
    ];
    return writeFile(path.join(dir, EMPTY_CONFIG), "")
      .then(() =>
        this.run(git, ["init", "--bare", "--quiet", `--object-format=${this.format}`, "--template=", made], { cwd: dir, bare: false })
      )
      .then(() =>
        settings.reduce<Computable<unknown>>(
          (done, [name, value]) => done.then(() => this.run(git, ["config", name, value], { cwd: made, bare: false })),
          Computable.resolve(undefined)
        )
      )
      .then(() => rename(made, repository))
      .then(() => {
        this.ready = true;
      });
  }

  /**
   * Fetch `commit` with its trees, and none of its files, where the store lacks it, kept as
   * `refs/fabr/<commit>`. Rejects where the object is no commit, or the remote
   * does not send it.
   */
  private fetchCommit(git: IGitProgram, host: IGitHost, commit: string): Computable<void> {
    if (this.fetched.has(commit)) {
      return Computable.resolve(undefined);
    }
    const held = (): Computable<string | undefined> =>
      this.run(git, ["cat-file", "-t", commit], {}).then(
        out => out.toString("utf8").trim(),
        () => undefined
      );
    const check = (type: string | undefined): void => {
      if (type !== undefined && type !== "commit") {
        throw new FabrError(`'${commit}' in ${this.remote.toDisplayString()} is a ${type}, not a commit`).withHelp(
          "name a revision by a commit's hash"
        );
      }
    };
    return held()
      .then(type => {
        check(type);
        if (type !== undefined) {
          return Computable.resolve(undefined);
        }
        return this.fetching(host, `commit ${commit.substring(0, 12)}`, "content", () =>
          this.run(
            git,
            [
              "fetch",
              "--quiet",
              "--depth=1",
              "--filter=blob:none",
              "--no-tags",
              "--no-write-fetch-head",
              "--recurse-submodules=no",
              "origin",
              `${commit}:refs/fabr/${commit}`,
            ],
            {}
          )
        )
          .catch(err => {
            throw new FabrError(
              `could not fetch '${commit}' from ${this.remote.toDisplayString()}: ${(err as Error).message}`
            ).withHelp(
              "check that the repository has this commit, and that its server lets a commit be fetched by its hash (git's protocol v2 does)"
            );
          })
          .then(held)
          .then(check);
      })
      .then(() => {
        this.fetched.add(commit);
      });
  }

  /** Run `work` as a fetch task of `resource`, a read of `role`, as `host` reports one. */
  private fetching<T>(host: IGitHost, resource: string, role: FetchRole, work: (report: ITaskReport) => Computable<T>): Computable<T> {
    return host.fetching(resource, role, work);
  }

  /** Fetch the objects `ids` from the remote in one request. */
  private fetchObjects(git: IGitProgram, host: IGitHost, ids: readonly string[]): Computable<void> {
    return this.fetching(host, ids.length === 1 ? "file" : `${ids.length} files`, "content", () =>
      this.run(
        git,
        [
          "-c",
          "fetch.negotiationAlgorithm=noop",
          "fetch",
          "--quiet",
          "--no-tags",
          "--no-write-fetch-head",
          "--recurse-submodules=no",
          "--filter=blob:none",
          "--stdin",
          "origin",
        ],
        { stdin: Buffer.from(ids.map(id => `${id}\n`).join("")) }
      )
    ).then(() => undefined);
  }

  /**
   * Run `git` with `args` in the repository (or `cwd`, for a command that
   * makes one), as {@link runGit} runs it, with the remote's URL given on the
   * command line and never stored.
   */
  private run<T = Buffer>(
    git: IGitProgram,
    args: readonly (string | SecureString)[],
    opts: { cwd?: string; bare?: boolean; stdin?: Buffer; consume?: (stdout: Readable) => Computable<T> }
  ): Computable<T> {
    const dir = this.slot!;
    const cwd = opts.cwd ?? path.join(dir, REPOSITORY_DIR);
    return runGit(git, args, {
      settings: ["-c", secure`remote.origin.url=${this.remote}`],
      cwd,
      gitDir: opts.bare === false ? undefined : cwd,
      config: path.join(dir, EMPTY_CONFIG),
      stdin: opts.stdin,
      consume: opts.consume,
    });
  }
}

/**
 * Read the commit the tag `tag` names in `remote` (an annotated tag's peeled
 * commit), with no store, or undefined where the remote has no such tag.
 * `dir` is a directory the command may write its configuration into.
 */
export function readTag(
  git: IGitProgram,
  remote: SecureString,
  tag: string,
  dir: string,
  host: IGitHost
): Computable<string | undefined> {
  const ref = `refs/tags/${tag}`;
  const config = path.join(dir, EMPTY_CONFIG);
  return writeFile(config, "")
    .then(() =>
      host.fetching(`tag ${tag}`, "index", () =>
        runGit<Buffer>(git, ["ls-remote", "--tags", remote, ref, `${ref}^{}`], { cwd: dir, config })
      )
    )
    .then(out => {
      const refs = new Map(
        out
          .toString("utf8")
          .split("\n")
          .filter(line => line !== "")
          .map(line => {
            const tab = line.indexOf("\t");
            return [line.substring(tab + 1), line.substring(0, tab)] as const;
          })
      );
      return refs.get(`${ref}^{}`) ?? refs.get(ref);
    });
}

/**
 * List the names of `remote`'s tags, with no store, sorted. `dir` is as
 * {@link readTag}'s.
 */
export function listTags(git: IGitProgram, remote: SecureString, dir: string, host: IGitHost): Computable<string[]> {
  const config = path.join(dir, EMPTY_CONFIG);
  return writeFile(config, "")
    .then(() =>
      host.fetching("tags", "index", () => runGit<Buffer>(git, ["ls-remote", "--tags", "--refs", remote], { cwd: dir, config }))
    )
    .then(out =>
      out
        .toString("utf8")
        .split("\n")
        .filter(line => line !== "")
        .map(line => line.substring(line.indexOf("\t") + 1).replace(/^refs\/tags\//, ""))
        .sort()
    );
}

/**
 * Read the object format of `remote` from the ids its branches and tags are
 * listed with, or undefined where it has none. `dir` is as {@link readTag}'s.
 */
export function readObjectFormat(
  git: IGitProgram,
  remote: SecureString,
  dir: string,
  host: IGitHost
): Computable<ObjectFormat | undefined> {
  const config = path.join(dir, EMPTY_CONFIG);
  return writeFile(config, "")
    .then(() =>
      host.fetching("branches and tags", "index", () =>
        runGit<Buffer>(git, ["ls-remote", "--heads", "--tags", remote], { cwd: dir, config })
      )
    )
    .then(out => {
      const first = out.toString("utf8").split("\n")[0];
      return first === "" ? undefined : objectFormatOf(first.substring(0, first.indexOf("\t")));
    });
}

/**
 * Run `git` with `args` in `cwd` (the repository `gitDir`, where given), with
 * `config` as the user's configuration and none of the system's, `stdin` on
 * its stdin. Its stdout is handed to `consume` as it is written, and the
 * result is what `consume` resolves with; without `consume`, its stdout read
 * whole. Rejects where it exits with a failure status, naming the command and
 * what it wrote to stderr; where that says the remote could not be reached,
 * the error is transient ({@link unreachable}).
 */
function runGit<T = Buffer>(
  git: IGitProgram,
  args: readonly (string | SecureString)[],
  opts: {
    cwd: string;
    gitDir?: string;
    config: string;
    /** Configuration given before `args`, left out where the command is shown. */
    settings?: readonly (string | SecureString)[];
    stdin?: Buffer;
    consume?: (stdout: Readable) => Computable<T>;
  }
): Computable<T> {
  const env = new Map<string, string | SecureString>([
    ...git.env,
    ["GIT_CONFIG_NOSYSTEM", "1"],
    ["GIT_CONFIG_GLOBAL", opts.config],
    ["GIT_TERMINAL_PROMPT", "0"],
    ["GIT_NO_LAZY_FETCH", "1"],
    ["GIT_SSH_COMMAND", "ssh -o BatchMode=yes"],
    ...passedThrough(),
  ]);
  if (opts.gitDir !== undefined) {
    env.set("GIT_DIR", opts.gitDir);
  }
  const argv = [...git.argv, ...COMMAND_CONFIG, ...(opts.settings ?? []), ...args];
  const consume = opts.consume ?? ((stdout: Readable) => readAll(stdout) as Computable<T>);
  return executeInternalStream(UNLIMITED, argv[0], argv.slice(1), opts.stdin, Object.fromEntries(env), opts.cwd, consume).then(
    ({ status, stderr, result }) => {
      if (status !== 0) {
        const shown = args.map(arg => (typeof arg === "string" ? arg : arg.toDisplayString())).join(" ");
        throw new FabrError(
          `git ${shown} failed (${status === null ? "killed" : `exit status ${status}`})${stderr.trim() === "" ? "" : `: ${stderr.trim()}`}`,
          unreachable(stderr)
        );
      }
      return result;
    }
  );
}

/** What git, curl and ssh write where a remote could not be reached, and the system error each is. */
const UNREACHABLE: ReadonlyArray<readonly [RegExp, string]> = [
  [/Could not resolve host|Temporary failure in name resolution|nodename nor servname provided/i, "ENOTFOUND"],
  [/Connection refused/i, "ECONNREFUSED"],
  [/timed out/i, "ETIMEDOUT"],
  [/Connection reset|Connection closed by remote host|early EOF|RPC failed|unexpected disconnect/i, "ECONNRESET"],
  [/Network is unreachable/i, "ENETUNREACH"],
  [/No route to host/i, "EHOSTUNREACH"],
];

/**
 * @return the error a failed command's `stderr` says reached no remote, or
 * could not sign in to it: a system error with the `code` it is
 * ({@link UNREACHABLE}), an {@link HttpStatusError} for an HTTP status git
 * reports, or a {@link NoCredentialError} where git wanted a credential and
 * had none; otherwise undefined.
 */
export function unreachable(stderr: string): Error | undefined {
  if (/could not read (?:Username|Password)|terminal prompts disabled/i.test(stderr)) {
    return new NoCredentialError("the remote asked for a credential, and none is given");
  }
  const status = /The requested URL returned error: (\d{3})/.exec(stderr);
  if (status !== null) {
    return new HttpStatusError(Number(status[1]), "the remote");
  }
  const found = UNREACHABLE.find(([pattern]) => pattern.test(stderr));
  return found === undefined ? undefined : Object.assign(new Error(found[1]), { code: found[1] });
}

/** Read `stream` to its end. */
function readAll(stream: Readable): Computable<Buffer> {
  return Computable.from<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on("data", (chunk: Buffer) => chunks.push(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(Buffer.concat(chunks)));
  });
}

/** Remove the lock files under `dir`: git's, left by a process killed holding them. */
function removeLockFiles(dir: string): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (entry.isFile() && entry.name.endsWith(".lock")) {
      fs.rmSync(path.join(entry.parentPath, entry.name), { force: true });
    }
  }
}

/** The variables of fabr's own environment git is given: where ssh finds the user's keys,
 *  configuration and agent, and the proxies and certificates of the network. */
const PASSED_THROUGH = [
  "HOME",
  "SSH_AUTH_SOCK",
  "HTTPS_PROXY",
  "https_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "NO_PROXY",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
];

/** @return the variables of fabr's own environment in {@link PASSED_THROUGH}, those set. */
function passedThrough(): Array<[string, string]> {
  return PASSED_THROUGH.flatMap(name => {
    const value = process.env[name];
    return value === undefined ? [] : [[name, value] as [string, string]];
  });
}

/** Write `entries` as `git ls-tree -r -z` writes them, for {@link parseTree} to read back. */
export function serializeTree(entries: readonly ITreeEntry[]): Buffer {
  return Buffer.concat(
    entries.map(entry =>
      Buffer.from(`${entry.mode} ${entry.mode === SUBMODULE_MODE ? "commit" : "blob"} ${entry.id}\t${entry.path}\0`, "utf8")
    )
  );
}

/** Parse `git ls-tree -r -z` output: `<mode> <type> <id>\t<path>`, each ended by a NUL. Throws on a path that is not UTF-8. */
export function parseTree(out: Buffer): ITreeEntry[] {
  const entries: ITreeEntry[] = [];
  let at = 0;
  while (at < out.length) {
    const end = out.indexOf(0, at);
    const record = out.subarray(at, end === -1 ? out.length : end);
    at = end === -1 ? out.length : end + 1;
    const tab = record.indexOf(9);
    const [mode, , id] = record.subarray(0, tab).toString("latin1").split(" ");
    const name = record.subarray(tab + 1);
    const text = name.toString("utf8");
    if (!Buffer.from(text, "utf8").equals(name)) {
      throw new FabrError(`a path in the tree is not UTF-8: ${JSON.stringify(name.toString("latin1"))}`);
    }
    entries.push({ mode, id, path: text });
  }
  return entries;
}

/** What {@link splitBatch} hands each object's content to, as it arrives. */
export interface IObjectSink {
  write(chunk: Buffer): void;
  end(): void;
}

/**
 * Split `git cat-file --batch` output read from `input` into its objects as
 * they stream: each object's content goes to the sink `handlers.object` makes
 * for it, and each id reported missing to `handlers.missing`. Resolves once
 * the input ends; rejects where it ends within an object.
 */
export function splitBatch(
  input: Readable,
  handlers: { object(id: string, size: number): IObjectSink; missing(id: string): void }
): Computable<void> {
  return Computable.from<void>((resolve, reject) => {
    let header = Buffer.alloc(0);
    let sink: IObjectSink | undefined;
    /* Bytes of the current object still to come, then its ending newline. */
    let remaining = 0;
    let newline = false;
    input.on("data", (data: Buffer) => {
      let at = 0;
      while (at < data.length) {
        if (sink !== undefined) {
          const take = Math.min(remaining, data.length - at);
          if (take > 0) {
            sink.write(data.subarray(at, at + take));
          }
          at += take;
          remaining -= take;
          if (remaining === 0) {
            sink.end();
            sink = undefined;
            newline = true;
          }
        } else if (newline) {
          at++;
          newline = false;
        } else {
          const eol = data.indexOf(10, at);
          header = Buffer.concat([header, data.subarray(at, eol === -1 ? data.length : eol)]);
          if (eol === -1) {
            break;
          }
          at = eol + 1;
          const [id, type, size] = header.toString("latin1").split(" ");
          header = Buffer.alloc(0);
          if (type === "missing" || size === undefined) {
            handlers.missing(id);
          } else {
            remaining = Number(size);
            sink = handlers.object(id, remaining);
            if (remaining === 0) {
              sink.end();
              sink = undefined;
              newline = true;
            }
          }
        }
      }
    });
    input.on("error", reject);
    input.on("end", () =>
      sink === undefined && header.length === 0
        ? resolve(undefined)
        : reject(new FabrError("internal: git cat-file ended within an object"))
    );
  });
}
