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

import { spawnSync } from "child_process";
import { createHash } from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as http from "node:http";
import { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import {
  ActionContext,
  BuildCache,
  IBuildState,
  IFetchRequest,
  ISecretRecord,
  isReapable,
  MINIMUM_FRESHNESS_MS,
  ownerName,
} from "./BuildCache";
import {
  cacheDamageIn,
  CacheDamagedError,
  FabrError,
  HttpStatusError,
  MultiError,
  NoCredentialError,
  toleratingFailure,
} from "./Errors";
import { PackageFileSet, PackageGraphBuilder } from "./PackageFileSet";
import { ActionFileInputs, BuildAction, BuildResult, IBuildActionDefinition, preciseActionKey } from "./BuildAction";
import { narrowDeps, purgeCache } from "./BuildCache";
import { DiscoveredDeps, ISourceIndexRow, parseRecordedBase } from "./Manifest";
import { Computable } from "./Computable";
import { readStream } from "./Fetch";
import { SILENT_REPORT, TaskTracker } from "../support/Execute";
import { DEFAULT_FILE_MODE, FileSet, IFile } from "./FileSet";
import { hashString } from "./FSWrapper";
import { FSFile } from "./FSFileSource";
import { MemoryFile } from "./MemoryFS";
import { SecretFile } from "./SecretFile";
import { SymlinkFile } from "./SymlinkFile";
import { Log } from "../support/Log";
import { expect } from "chai";
import { SecureString } from "./SecureString";
import { dependenciesOn } from "./ResolvableRef";
import { ISourcePathStep, SOURCE_PATH_PROVENANCE } from "./Provenance";
import { deleteTree, deleteTreeSync } from "./FSWrapper";
import { writeFileSet } from "./Staging";

const NULL_LOG: Log = { log: () => undefined };
/** A unit test is its own observer: track transfers with the silent report. */
const UNTRACKED: TaskTracker<FileSet> = run => run(SILENT_REPORT);

/** A request for `url`, processed by `process`, as {@link BuildCache.getOrFetch} takes one. */
function requestOf(url: string, process: IFetchRequest["process"]): () => Computable<IFetchRequest> {
  return () => Computable.resolve({ url: SecureString.of(url), process });
}

function toPromise<T>(computable: Computable<T>): Promise<T> {
  return new Promise((resolve, reject) => computable.then(resolve, reject));
}

/** This host's owner prefix, read back from a cache rather than recomputed —
 * the naming stays the implementation's business. Probed on a throwaway root:
 * taking ownership of a tree happens once per process, so doing it on a root
 * under test would consume the very reclaim some tests are watching for. */
function hostPrefix(): string {
  const probe = fs.mkdtempSync(path.join(os.tmpdir(), "fabr-host-probe-"));
  try {
    new BuildCache(probe, NULL_LOG);
    const owner = fs.readdirSync(path.join(probe, "work"))[0];
    return owner.slice(0, owner.lastIndexOf("-"));
  } finally {
    deleteTreeSync(probe);
  }
}

/** A plain step's answer: the files it produced and nothing discovered. */
function produced(files: FileSet): Computable<BuildResult> {
  return Computable.resolve({ result: files });
}

describe("BuildCache", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "fabr-buildcache-test-"));
  });

  afterEach(() => {
    deleteTreeSync(root);
  });

  it("persists in-memory files into the cache directory", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    const files = await toPromise(
      cache.getOrCreate("test manifest", () => produced(new FileSet(new Map([["meta.json", MemoryFile.from('{"name":"test"}')]]))))
    );
    const file = await toPromise(files.get("meta.json"));
    expect(file).to.not.equal(undefined);
    const abspath = file!.getAbsPath();
    expect(abspath).to.not.equal(undefined);
    expect(abspath!.startsWith(root)).to.equal(true);
    expect(fs.readFileSync(abspath!, "utf8")).to.equal('{"name":"test"}');
  });

  it("preserves file mode through the manifest and stores blobs read-only", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    const store = (): Computable<FileSet> =>
      cache.getOrCreate("with modes", () =>
        produced(
          new FileSet(
            new Map<string, import("./FileSet").IFile>([
              ["bin/tool", new MemoryFile(Buffer.from("#!/bin/sh\n"), 0o755)],
              ["lib/plain.js", new MemoryFile(Buffer.from("x"), 0o644)],
            ])
          )
        )
      );
    const fresh = await toPromise(store());

    /* Blobs are read-only; the executable's blob keeps an exec bit, the plain
     * one does not — so a launched tool can't write through a staged hardlink. */
    const execBlob = (await toPromise(fresh.get("bin/tool")))!.getAbsPath()!;
    const plainBlob = (await toPromise(fresh.get("lib/plain.js")))!.getAbsPath()!;
    /* NTFS has no exec bit: Windows reports a read-only file as 0o444 whatever its mode. */
    if (process.platform !== "win32") {
      expect(fs.statSync(execBlob).mode & 0o777).to.equal(0o555);
      expect(fs.statSync(plainBlob).mode & 0o777).to.equal(0o444);
    }

    /* A fresh cache reads the original modes back from the manifest — not the
     * read-only blob's permission bits. */
    const reopened = new BuildCache(root, NULL_LOG);
    const files = await toPromise(
      reopened.getOrCreate("with modes", () => {
        throw new Error("cache entry should not be rebuilt");
      })
    );
    expect((await toPromise(files.get("bin/tool")))!.mode).to.equal(0o755);
    expect((await toPromise(files.get("lib/plain.js")))!.mode).to.equal(0o644);
  });

  it("persists the sniffed mime through the manifest", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    const gzip = new MemoryFile(Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00]));
    const store = (create: () => Computable<BuildResult>): Computable<FileSet> => cache.getOrCreate("with mime", create);
    await toPromise(
      store(() =>
        produced(
          new FileSet(
            new Map([
              ["a.tgz", gzip],
              ["notes.txt", MemoryFile.from("text")],
            ])
          )
        )
      )
    );

    /* A fresh cache serves the classification straight from the manifest —
     * no content read, and no rebuild. */
    const reopened = new BuildCache(root, NULL_LOG);
    const files = await toPromise(
      reopened.getOrCreate("with mime", () => {
        throw new Error("cache entry should not be rebuilt");
      })
    );
    expect((await toPromise(files.get("a.tgz")))!.mime).to.equal("application/gzip");
    expect((await toPromise(files.get("notes.txt")))!.mime).to.equal("application/octet-stream");
  });

  it("round-trips names needing URI encoding (a space, a literal %)", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    /* The name field is encodeURI'd so the field separator stays unambiguous;
     * a name carrying its own '%' must come back as written, not re-decoded. */
    const names = ["dir/a b.txt", "100%25.txt", "plain.txt"];
    const content = new Map(names.map(name => [name, MemoryFile.from(name)]));
    await toPromise(cache.getOrCreate("encoded names", () => produced(new FileSet(content))));

    const reopened = new BuildCache(root, NULL_LOG);
    const files = await toPromise(
      reopened.getOrCreate("encoded names", () => {
        throw new Error("cache entry should not be rebuilt");
      })
    );
    expect([...files].map(([name]) => name).sort()).to.deep.equal([...names].sort());
  });

  it("treats a mime-less (pre-mime) manifest line as a miss", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    const build = (): Computable<FileSet> =>
      cache.getOrCreate("legacy line", () => produced(new FileSet(new Map([["x.txt", MemoryFile.from("x")]]))));
    await toPromise(build());

    /* Strip the trailing mime field, leaving the old three-field form. The
     * entry must rebuild — the format-change equivalent of a tag bump. */
    const manifest = fs.readdirSync(path.join(root, "entries")).find(name => name.endsWith(".manifest"))!;
    const manifestPath = path.join(root, "entries", manifest);
    fs.writeFileSync(manifestPath, fs.readFileSync(manifestPath, "utf8").replace(/^(\S+ \S+ \S+) \S+$/m, "$1"));

    const reopened = new BuildCache(root, NULL_LOG);
    let rebuilt = false;
    await toPromise(
      reopened.getOrCreate("legacy line", () => {
        rebuilt = true;
        return produced(new FileSet(new Map([["x.txt", MemoryFile.from("x")]])));
      })
    );
    expect(rebuilt).to.equal(true);
  });

  it("reads a range of a stored file, fewer bytes where it ends first", async () => {
    const stored = await toPromise(
      new BuildCache(root, NULL_LOG).getOrCreate("range", () =>
        produced(new FileSet(new Map([["x.txt", MemoryFile.from("0123456789")]])))
      )
    );
    const file = stored.getFile("x.txt")!;
    expect((await toPromise(file.getBuffer(2, 3))).toString()).to.equal("234");
    expect((await toPromise(file.getBuffer(8))).toString()).to.equal("89");
    expect((await toPromise(file.getBuffer(8, 10))).toString()).to.equal("89");
    expect((await toPromise(file.getBuffer(20, 4))).toString()).to.equal("");
    /* A range far past the file allocates nothing for it, and a position no file reaches fails no read. */
    expect((await toPromise(file.getBuffer(2, 2 ** 32))).toString()).to.equal("23456789");
    expect((await toPromise(file.getBuffer(2 ** 64, 4))).toString()).to.equal("");
  });

  it("treats an entry manifest torn at a line boundary as a miss, not a shorter entry", async () => {
    /* The case the count exists for, and the one no other field catches: the
     * manifest is written temp-then-rename with no fsync, so a power loss can
     * leave it whole lines short. Every line it kept parses, every blob it
     * names exists — so without the count the cache would serve an INCOMPLETE
     * build output as a hit. */
    const cache = new BuildCache(root, NULL_LOG);
    const files = new FileSet(
      new Map([
        ["a.txt", MemoryFile.from("a")],
        ["b.txt", MemoryFile.from("b")],
      ])
    );
    await toPromise(cache.getOrCreate("torn entry", () => produced(files)));

    const manifestPath = path.join(root, "entries", hashString("torn entry") + ".manifest");
    const lines = fs.readFileSync(manifestPath, "utf8").split("\n");
    fs.writeFileSync(manifestPath, [...lines.slice(0, lines.length - 2), ""].join("\n"));

    let rebuilt = false;
    const served = await toPromise(
      new BuildCache(root, NULL_LOG).getOrCreate("torn entry", () => {
        rebuilt = true;
        return produced(files);
      })
    );
    expect(rebuilt, "a lost line is a miss").to.equal(true);
    expect([...served].map(([name]) => name).sort()).to.deep.equal(["a.txt", "b.txt"]);
  });

  it("treats a countless (pre-count) manifest as a miss", async () => {
    /* Requiring the field IS the format bump: every manifest written before the
     * count reads as malformed and rebuilds, exactly as the mime-less ones did.
     * No version constant, and nothing grandfathered. */
    const cache = new BuildCache(root, NULL_LOG);
    const build = (): Computable<FileSet> =>
      cache.getOrCreate("countless", () => produced(new FileSet(new Map([["x.txt", MemoryFile.from("x")]]))));
    await toPromise(build());

    const manifestPath = path.join(root, "entries", hashString("countless") + ".manifest");
    fs.writeFileSync(manifestPath, fs.readFileSync(manifestPath, "utf8").split("\n").slice(1).join("\n"));

    let rebuilt = false;
    await toPromise(
      new BuildCache(root, NULL_LOG).getOrCreate("countless", () => {
        rebuilt = true;
        return produced(new FileSet(new Map([["x.txt", MemoryFile.from("x")]])));
      })
    );
    expect(rebuilt).to.equal(true);
  });

  it("treats a manifest of an earlier version as a miss", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    await toPromise(cache.getOrCreate("earlier version", () => produced(new FileSet(new Map([["x.txt", MemoryFile.from("x")]])))));

    const manifestPath = path.join(root, "entries", hashString("earlier version") + ".manifest");
    fs.writeFileSync(manifestPath, fs.readFileSync(manifestPath, "utf8").replace('{"manifest":2,', "{"));

    let rebuilt = false;
    await toPromise(
      new BuildCache(root, NULL_LOG).getOrCreate("earlier version", () => {
        rebuilt = true;
        return produced(new FileSet(new Map([["x.txt", MemoryFile.from("x")]])));
      })
    );
    expect(rebuilt).to.equal(true);
  });

  it("treats a manifest with a corrupt mode field as a miss, not a NaN mode", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    const build = (): Computable<FileSet> =>
      cache.getOrCreate("bad mode", () => produced(new FileSet(new Map([["x.txt", MemoryFile.from("x")]]))));
    await toPromise(build());

    /* Corrupt the stored mode. A bogus field must fail the parse (so the entry
     * rebuilds), never parse to NaN and ride on the IFile as its permissions. */
    const manifest = fs.readdirSync(path.join(root, "entries")).find(name => name.endsWith(".manifest"))!;
    const manifestPath = path.join(root, "entries", manifest);
    fs.writeFileSync(manifestPath, fs.readFileSync(manifestPath, "utf8").replace(/^(\S+) \S+ /m, "$1 nonsense "));

    const reopened = new BuildCache(root, NULL_LOG);
    let rebuilt = false;
    const files = await toPromise(
      reopened.getOrCreate("bad mode", () => {
        rebuilt = true;
        return produced(new FileSet(new Map([["x.txt", MemoryFile.from("x")]])));
      })
    );
    expect(rebuilt).to.equal(true);
    expect((await toPromise(files.get("x.txt")))!.mode).to.equal(DEFAULT_FILE_MODE);
  });

  it("round-trips a symlink through the manifest without materialising a blob", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    await toPromise(
      cache.getOrCreate("with symlink", () =>
        produced(
          new FileSet(
            new Map<string, import("./FileSet").IFile>([
              ["real.txt", MemoryFile.from("hi")],
              ["link.txt", new SymlinkFile("real.txt")],
            ])
          )
        )
      )
    );
    /* The link's target rides in the manifest, so no blob is created for its
     * "content" — only the one real file's blob exists in the pool. */
    const blobDir = path.join(root, "blob");
    expect(fs.readdirSync(blobDir).length).to.equal(1);

    /* A fresh cache deserialises the link back as a SymlinkFile (not a regular
     * file containing the target text), with its target intact. */
    const reopened = new BuildCache(root, NULL_LOG);
    const files = await toPromise(
      reopened.getOrCreate("with symlink", () => {
        throw new Error("cache entry should not be rebuilt");
      })
    );
    const link = await toPromise(files.get("link.txt"));
    expect(link).to.be.instanceOf(SymlinkFile);
    expect((link as SymlinkFile).target).to.equal("real.txt");
    expect(await toPromise(files.readFile("real.txt"))).to.equal("hi");
  });

  it("never reconstructs a cache link from a manifest, whatever the target text spells", async () => {
    /* The laundering regression: a delivered tarball can contain a symlink whose
     * literal target reads `fabr-cache:…`. Nothing may promote that text back
     * into the class staging exempts from containment — so it round-trips as the
     * ordinary symlink it always was, and the guard disposes of it as usual. */
    const cache = new BuildCache(root, NULL_LOG);
    await toPromise(
      cache.getOrCreate("with a suspicious link", () =>
        produced(new FileSet(new Map<string, import("./FileSet").IFile>([["evil", new SymlinkFile("fabr-cache:tree/../../../etc")]])))
      )
    );
    const reopened = new BuildCache(root, NULL_LOG);
    const files = await toPromise(
      reopened.getOrCreate("with a suspicious link", () => {
        throw new Error("cache entry should not be rebuilt");
      })
    );
    const link = (await toPromise(files.get("evil")))!;
    expect(link).to.be.instanceOf(SymlinkFile);
    expect((link as SymlinkFile).target).to.equal("fabr-cache:tree/../../../etc");
  });

  it("writes the manifest atomically, leaving no temp debris", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    await toPromise(cache.getOrCreate("atomic", () => produced(new FileSet(new Map([["a.txt", MemoryFile.from("hi")]])))));
    /* The manifest is present and the temp file was renamed into place, not left
     * behind (an atomic write, so no truncated manifest can ever be trusted). */
    expect(fs.existsSync(path.join(root, "entries", hashString("atomic") + ".manifest"))).to.equal(true);
    /* Nothing transient is left in the store: the temp behind that atomic write
     * lives in the work tree, and only the stores belong up here. */
    expect(fs.readdirSync(root).filter(name => !["blob", "entries", "tree", "work"].includes(name))).to.deep.equal([]);
    /* A fresh cache reads the complete manifest back rather than rebuilding. */
    const files = await toPromise(
      cache.getOrCreate("atomic", () => {
        throw new Error("cache entry should not be rebuilt");
      })
    );
    expect(await toPromise(files.readFile("a.txt"))).to.equal("hi");
  });

  it("gives each attempt a fresh work dir and leaves nothing of a failed one", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    const dirs: string[] = [];
    /* A failing attempt that gets as far as writing into its work dir — the
     * crashed-mid-build shape, which a retry must not inherit. */
    const failing = (ctx: ActionContext): Computable<BuildResult> => {
      dirs.push(ctx.workDir);
      fs.writeFileSync(path.join(ctx.workDir, "partial.txt"), "half a build");
      return Computable.reject(new Error("boom"));
    };

    let failure: Error | undefined;
    try {
      await toPromise(cache.getOrCreate("failing manifest", failing));
    } catch (err) {
      failure = err as Error;
    }
    expect(failure?.message).to.equal("boom");
    expect(fs.existsSync(dirs[0]), "the failed attempt's work dir is gone").to.equal(false);
    expect(
      fs.existsSync(path.join(root, "entries", hashString("failing manifest") + ".manifest")),
      "and it committed nothing"
    ).to.equal(false);

    /* The retry gets its own dir rather than whatever the last attempt left —
     * work dirs are named by owner, so there is no shared per-key dir to
     * inherit debris through. */
    const files = await toPromise(
      cache.getOrCreate("failing manifest", ctx => {
        dirs.push(ctx.workDir);
        expect(fs.readdirSync(ctx.workDir), "a fresh work dir").to.deep.equal([]);
        return produced(new FileSet(new Map([["meta.json", MemoryFile.from('{"ok":true}')]])));
      })
    );
    expect(dirs[1]).to.not.equal(dirs[0]);
    expect(await toPromise(files.readFile("meta.json"))).to.equal('{"ok":true}');
    expect(fs.existsSync(dirs[1]), "and the successful attempt's dir is discarded too").to.equal(false);
  });

  it("joins concurrent demands for one key to a single creation", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    let release!: () => void;
    const gate = Computable.from<undefined>(resolve => {
      release = () => resolve(undefined);
    });
    let creates = 0;
    const create = (): Computable<BuildResult> =>
      gate.then(() => {
        creates++;
        return { result: new FileSet(new Map([["out.txt", MemoryFile.from("content")]])) };
      });

    const first = cache.getOrCreate("shared key", create);
    const second = cache.getOrCreate("shared key", create);
    release();
    const [a, b] = await Promise.all([toPromise(first), toPromise(second)]);
    expect(creates).to.equal(1);
    expect(await toPromise(a.readFile("out.txt"))).to.equal("content");
    expect(await toPromise(b.readFile("out.txt"))).to.equal("content");
  });

  it("shares one reshaped value among the readers of one content under one tag", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    let converts = 0;
    const convert = (text: string): { text: string } => {
      converts++;
      return { text };
    };
    const first = cache.reshape("doc:1", MemoryFile.from("same"), convert);
    const joined = cache.reshape("doc:1", MemoryFile.from("same"), convert);
    const [a, b] = await Promise.all([toPromise(first), toPromise(joined)]);
    const later = await toPromise(cache.reshape("doc:1", MemoryFile.from("same"), convert));
    expect(a).to.equal(b);
    expect(later).to.equal(a);
    expect(converts).to.equal(1);

    const otherTag = await toPromise(cache.reshape("doc:2", MemoryFile.from("same"), convert));
    const otherContent = await toPromise(cache.reshape("doc:1", MemoryFile.from("different"), convert));
    expect(otherTag).to.not.equal(a);
    expect(otherContent.text).to.equal("different");
    expect(converts).to.equal(3);
  });

  it("reshapes a fetched file again after a reshape failed", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    let converts = 0;
    const convert = (text: string): { text: string } => {
      if (converts++ === 0) {
        throw new Error("unusable");
      }
      return { text };
    };
    let failure: unknown;
    await toPromise(cache.reshape("doc:1", MemoryFile.from("text"), convert)).catch(err => (failure = err));
    expect((failure as Error).message).to.equal("unusable");
    expect((await toPromise(cache.reshape("doc:1", MemoryFile.from("text"), convert))).text).to.equal("text");
  });

  it("rebuilds a stored entry when the demand forces it, and re-stores the result", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    let creates = 0;
    const create = (): Computable<BuildResult> => {
      creates++;
      return produced(new FileSet(new Map([["out.txt", MemoryFile.from(`build ${creates}`)]])));
    };
    await toPromise(cache.getOrCreate("forced key", create));
    /* Force defeats the lookup only: the rebuilt result commits as an ordinary
     * entry, so the next unforced demand is a hit again — on the newer content. */
    const forced = await toPromise(cache.getOrCreate("forced key", create, { force: true }));
    expect(creates).to.equal(2);
    expect(await toPromise(forced.readFile("out.txt"))).to.equal("build 2");
    const served = await toPromise(cache.getOrCreate("forced key", create));
    expect(creates).to.equal(2);
    expect(await toPromise(served.readFile("out.txt"))).to.equal("build 2");
  });

  it("joins a forced demand to an attempt already in flight for the key", async () => {
    /* The work is being redone by this run either way, so the second demand has
     * nothing to force — joining is what "one attempt per key" means. */
    const cache = new BuildCache(root, NULL_LOG);
    let release!: () => void;
    const gate = Computable.from<undefined>(resolve => {
      release = () => resolve(undefined);
    });
    let creates = 0;
    const create = (): Computable<BuildResult> =>
      gate.then(() => {
        creates++;
        return { result: new FileSet(new Map([["out.txt", MemoryFile.from("content")]])) };
      });

    const first = cache.getOrCreate("in-flight key", create);
    const second = cache.getOrCreate("in-flight key", create, { force: true });
    release();
    await Promise.all([toPromise(first), toPromise(second)]);
    expect(creates).to.equal(1);
  });

  it("retries after a failed creation instead of joining it", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    let failure: Error | undefined;
    try {
      await toPromise(cache.getOrCreate("retry key", () => Computable.reject(new Error("boom"))));
    } catch (err) {
      failure = err as Error;
    }
    expect(failure?.message).to.equal("boom");
    const recovered = await toPromise(
      cache.getOrCreate("retry key", () => produced(new FileSet(new Map([["out.txt", MemoryFile.from("ok")]]))))
    );
    expect(await toPromise(recovered.readFile("out.txt"))).to.equal("ok");
  });

  it("stores a blob addressed by its content hash", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    const bytes = Buffer.from("hello blob");
    const hash = hashString(bytes);
    const blobPath = await toPromise(cache.ensureBlob(hash, bytes));
    expect(blobPath).to.equal(path.join(root, "blob", hash));
    expect(fs.readFileSync(blobPath, "utf8")).to.equal("hello blob");
    /* Atomic write leaves no temp debris behind */
    expect(fs.readdirSync(path.join(root, "blob")).some(name => name.includes(".tmp-"))).to.equal(false);
  });

  it("reuses an existing blob without rewriting it", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    const bytes = Buffer.from("content");
    const hash = hashString(bytes);
    const first = await toPromise(cache.ensureBlob(hash, bytes));
    /* A second demand under the same (immutable) hash returns the same path and
     * the original content stands — the store trusts the hash, not the bytes. */
    const second = await toPromise(cache.ensureBlob(hash, Buffer.from("would-be-ignored")));
    expect(second).to.equal(first);
    expect(fs.readFileSync(second, "utf8")).to.equal("content");
  });

  it("converges concurrent ingests of the same blob to one atomic result", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    const bytes = Buffer.from("shared blob");
    const hash = hashString(bytes);
    /* No in-flight lock: both writers run, but the content-addressed path and the
     * atomic rename mean they converge on one blob with the right content. */
    const [a, b] = await Promise.all([toPromise(cache.ensureBlob(hash, bytes)), toPromise(cache.ensureBlob(hash, bytes))]);
    expect(a).to.equal(b);
    expect(fs.readFileSync(a, "utf8")).to.equal("shared blob");
    expect(fs.readdirSync(path.join(root, "blob")).some(name => name.includes(".tmp-"))).to.equal(false);
  });

  it("returns the cached result without re-running the build", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    await toPromise(
      cache.getOrCreate("test manifest", () => produced(new FileSet(new Map([["meta.json", MemoryFile.from('{"name":"test"}')]]))))
    );

    /* A separate BuildCache instance sees the persisted entry and never calls
     * create (a rebuild would throw), so a fully-cached run does no work. */
    const reopened = new BuildCache(root, NULL_LOG);
    const files = await toPromise(
      reopened.getOrCreate("test manifest", () => {
        throw new Error("cache entry should not be rebuilt");
      })
    );
    const content = await toPromise(files.readFile("meta.json"));
    expect(content).to.equal('{"name":"test"}');
  });

  it("reports an entry's missing blob as damage, whose repair makes the entry a miss", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    const make = (): Computable<BuildResult> => produced(new FileSet(new Map([["meta.json", MemoryFile.from("{}")]])));
    const stored = await toPromise(cache.getOrCreate("damaged entry", make));
    const blob = stored.getFile("meta.json")!.getAbsPath()!;
    fs.rmSync(blob, { force: true });

    /* Served as held, unchecked; the read finds the blob gone. */
    const served = await toPromise(cache.getOrCreate("damaged entry", () => Computable.reject(new Error("must not rebuild"))));
    const failure = await toPromise(served.readFile("meta.json")).then(
      () => undefined,
      (err: unknown) => err
    );
    expect(failure).to.be.instanceOf(CacheDamagedError);
    expect((failure as CacheDamagedError).blob).to.equal(blob);

    (failure as CacheDamagedError).repair();
    let rebuilt = 0;
    const again = await toPromise(
      cache.getOrCreate("damaged entry", () => {
        rebuilt++;
        return make();
      })
    );
    expect(rebuilt).to.equal(1);
    expect(await toPromise(again.readFile("meta.json"))).to.equal("{}");
  });

  it("keeps a file put in its socket cache, taking the file, and answers a get with it", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
    const written = path.join(root, "out.bin");
    fs.writeFileSync(written, "kept");
    const missing = await toPromise(cache.socketCache.get("tool", "k"));
    const put = await toPromise(cache.socketCache.put("tool", "k", written, sha256("kept")));
    const got = await toPromise(cache.socketCache.get("tool", "k"));
    expect(missing).to.equal(undefined);
    expect([put.hash, put.size, fs.readFileSync(put.path, "utf8")]).to.deep.equal([sha256("kept"), 4, "kept"]);
    expect(got).to.deep.equal(put);
    expect(fs.existsSync(written)).to.equal(false);
    /* A put of different content replaces the entry. */
    fs.writeFileSync(written, "changed");
    const replaced = await toPromise(cache.socketCache.put("tool", "k", written, sha256("changed")));
    expect(fs.readFileSync(replaced.path, "utf8")).to.equal("changed");
    expect(await toPromise(cache.socketCache.get("tool", "k"))).to.deep.equal(replaced);
    /* A put whose content is not the hash it states stores nothing. */
    fs.writeFileSync(written, "mislabelled");
    const refused = await toPromise(cache.socketCache.put("tool", "k", written, sha256("other"))).then(
      () => undefined,
      (err: Error) => err.message
    );
    expect(refused).to.contain("content is not");
    expect(await toPromise(cache.socketCache.get("tool", "k"))).to.deep.equal(replaced);
  });

  it("looks a stored entry up without making one, and reads one whose blob is gone as absent, so it is made again", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    expect(await toPromise(cache.getStored("looked up"))).to.equal(undefined);
    const make = (): Computable<BuildResult> => produced(new FileSet(new Map([["output", MemoryFile.from("compiled")]])));
    const stored = await toPromise(cache.getOrCreate("looked up", make));
    const found = await toPromise(cache.getStored("looked up"));
    expect(found?.getFile("output")?.getAbsPath()).to.equal(stored.getFile("output")!.getAbsPath());

    fs.rmSync(stored.getFile("output")!.getAbsPath()!, { force: true });
    expect(await toPromise(cache.getStored("looked up"))).to.equal(undefined);
    let rebuilt = 0;
    const again = await toPromise(
      cache.getOrCreate("looked up", () => {
        rebuilt++;
        return make();
      })
    );
    expect(rebuilt).to.equal(1);
    expect(await toPromise(again.readFile("output"))).to.equal("compiled");
  });

  it("removes, with a damaged entry, every entry it has served whose blob is gone", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    const make = (text: string) => (): Computable<BuildResult> => produced(new FileSet(new Map([["a.txt", MemoryFile.from(text)]])));
    const stored = await Promise.all(["one", "two", "three"].map(text => toPromise(cache.getOrCreate(text, make(text)))));
    /* "one" and "two" are damaged; "three" is not. */
    for (const files of stored.slice(0, 2)) {
      fs.rmSync(files.getFile("a.txt")!.getAbsPath()!, { force: true });
    }
    const failure = await toPromise(stored[0].readFile("a.txt")).then(
      () => undefined,
      (err: unknown) => err as CacheDamagedError
    );
    failure!.repair();

    const rebuilt: string[] = [];
    for (const text of ["one", "two", "three"]) {
      await toPromise(
        cache.getOrCreate(text, () => {
          rebuilt.push(text);
          return make(text)();
        })
      );
    }
    expect(rebuilt).to.deep.equal(["one", "two"]);
  });

  it("refuses to store a manifest naming another entry's blob that is gone, as that entry's damage", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    const upstream = await toPromise(
      cache.getOrCreate("upstream", () => produced(new FileSet(new Map([["a.txt", MemoryFile.from("a")]]))))
    );
    fs.rmSync(upstream.getFile("a.txt")!.getAbsPath()!, { force: true });
    const failure = await toPromise(cache.getOrCreate("downstream", () => produced(upstream))).then(
      () => undefined,
      (err: unknown) => err
    );
    expect(failure).to.be.instanceOf(CacheDamagedError);
    (failure as CacheDamagedError).repair();
    let rebuilt = 0;
    await toPromise(
      cache.getOrCreate("upstream", () => {
        rebuilt++;
        return produced(new FileSet(new Map([["a.txt", MemoryFile.from("a")]])));
      })
    );
    expect(rebuilt).to.equal(1);
  });

  it("stages a missing blob as damage, not an execution error", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    const stored = await toPromise(
      cache.getOrCreate("staged", () => produced(new FileSet(new Map([["a.txt", MemoryFile.from("a")]]))))
    );
    fs.rmSync(stored.getFile("a.txt")!.getAbsPath()!, { force: true });
    const target = fs.mkdtempSync(path.join(root, "stage-"));
    const failure = await toPromise(writeFileSet(target, stored)).then(
      () => undefined,
      (err: unknown) => err
    );
    expect(failure).to.be.instanceOf(CacheDamagedError);
  });

  it("names the entry a tree's renamed file came from, so the damage it finds is repaired", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    const make = (): Computable<BuildResult> => produced(new FileSet(new Map([["a.txt", MemoryFile.from("a")]])));
    const stored = await toPromise(cache.getOrCreate("mounted", make));
    fs.rmSync(stored.getFile("a.txt")!.getAbsPath()!, { force: true });
    const failure = await toPromise(cache.ensureTree(stored.mountedAt("node_modules/x"))).then(
      () => undefined,
      (err: unknown) => err as CacheDamagedError
    );
    expect(failure).to.be.instanceOf(CacheDamagedError);
    failure!.repair();
    let rebuilt = 0;
    await toPromise(
      cache.getOrCreate("mounted", () => {
        rebuilt++;
        return make();
      })
    );
    expect(rebuilt).to.equal(1);
  });

  it("finds damage among a failure's causes, and a tolerant reader passes it on", () => {
    const damage = new CacheDamagedError("/pool/abc", "named by 'm'", () => undefined);
    const nested = MultiError.of([new FabrError("other"), new FabrError("wrapped", damage)]);
    expect(cacheDamageIn(nested)).to.deep.equal([damage]);
    expect(cacheDamageIn(new FabrError("plain"))).to.deep.equal([]);
    expect(toleratingFailure(false)(new FabrError("plain"))).to.equal(false);
    expect(() => toleratingFailure(false)(nested)).to.throw(MultiError);
  });

  it("classifies streamed content whose magic spans chunk boundaries", async () => {
    /* The head capture accumulates across writes, so a magic split over many
     * small chunks still classifies (gzip's is 3 bytes; write 1 at a time). */
    const cache = new BuildCache(root, NULL_LOG);
    const handle = cache.getTemporaryWriteStream();
    const content = Buffer.concat([Buffer.from([0x1f, 0x8b, 0x08]), Buffer.alloc(400)]);
    for (const byte of content) {
      handle.stream.write(Buffer.from([byte]));
    }
    const file = await toPromise(handle.finalize("spanned.gz"));
    expect(file.mime).to.equal("application/gzip");
  });

  it("streams a write into a content-addressed blob via getTemporaryWriteStream", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    const handle = cache.getTemporaryWriteStream();
    handle.stream.write("hello ");
    handle.stream.write("stream");
    const file = await toPromise(handle.finalize("out.txt"));
    expect(file.hash).to.equal(hashString(Buffer.from("hello stream")));
    expect(await toPromise(file.readString())).to.equal("hello stream");
    /* The temp spool file was renamed into the pool, not left behind */
    expect(fs.readdirSync(path.join(root, "blob")).some(name => name.includes(".tmp-"))).to.equal(false);
  });

  it("rejects finalize (rather than hanging) when the stream errored first", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    const handle = cache.getTemporaryWriteStream();
    handle.stream.write("partial");
    /* A pre-finalize stream failure (e.g. ENOSPC): the destination unpipes and no
     * `finish` will ever fire, so finalize must reject on the recorded error
     * instead of waiting forever. */
    handle.stream.destroy(new Error("disk full"));
    let failure: Error | undefined;
    try {
      await toPromise(handle.finalize("out.txt"));
    } catch (err) {
      failure = err as Error;
    }
    expect(failure?.message).to.equal("disk full");
  });

  /* Both failure routes into finalize must clear the spool. A `pipe` source error does
   * not destroy the destination, so the stream keeps its fd — and its file — unless
   * something tears it down, and finalize's failure path is the only place that can. The
   * store's work tree is reclaimed on the assumption that a settled action is finished
   * with it, so debris left here outlives the build. */
  it("leaves no spool behind when the error is recorded before finalize", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    const handle = cache.getTemporaryWriteStream();
    handle.stream.write(SPOOLED);
    handle.stream.destroy(new Error("disk full"));
    /* `destroy(err)` emits 'error' on a *later* tick, so wait for it: only then is the
     * failure recorded, and only then does finalize take its already-failed path. */
    await new Promise(resolve => setImmediate(resolve));

    let failure: Error | undefined;
    await toPromise(handle.finalize("out.txt")).then(
      () => expect.fail("finalize should have rejected"),
      err => {
        failure = err as Error;
      }
    );
    expect(failure?.message).to.equal("disk full");
    expect(spoolFiles(root)).to.deep.equal([]);

    /* And it must not come *back*: createWriteStream opens asynchronously, so an unlink
     * issued before that open lands is undone by the open itself. */
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(spoolFiles(root)).to.deep.equal([]);
  });

  it("leaves no spool behind when the error arrives after finalize", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    const handle = cache.getTemporaryWriteStream();
    handle.stream.write(SPOOLED);
    handle.stream.destroy(new Error("disk full")); /* 'error' lands after finalize starts */
    await toPromise(handle.finalize("out.txt")).then(
      () => expect.fail("finalize should have rejected"),
      () => undefined
    );
    expect(spoolFiles(root)).to.deep.equal([]);
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(spoolFiles(root)).to.deep.equal([]);
  });

  it("fails the handed-out stream when its spool fails", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    /* A directory where the spool is about to be opened makes the open fail, on every platform. */
    fs.mkdirSync(path.join(cache["ownWorkRoot"], `stream-${cache["tempCounter"]}`));
    const handle = cache.getTemporaryWriteStream();
    handle.stream.write(SPOOLED);
    const failure = await new Promise<NodeJS.ErrnoException>(resolve => handle.stream.on("error", resolve));
    expect(failure.code).to.match(/^E[A-Z]+$/);
    await toPromise(handle.finalize("out.txt")).then(
      () => expect.fail("finalize should have rejected"),
      (err: NodeJS.ErrnoException) => expect(err.code).to.equal(failure.code)
    );
  });

  it("leaves no spool behind when the output is discarded", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    const handle = cache.getTemporaryWriteStream();
    handle.stream.write(SPOOLED);
    /* Settled once the fd is closed and the spool removed. */
    await new Promise(resolve => handle.discard().then(resolve));
    expect(spoolFiles(root)).to.deep.equal([]);
  });

  it("places a write past the in-memory limit through its spool", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    const handle = cache.getTemporaryWriteStream();
    handle.stream.write(SPOOLED);
    handle.stream.write("tail");
    const file = await toPromise(handle.finalize("big.bin", 0o755));
    const content = Buffer.concat([SPOOLED, Buffer.from("tail")]);
    expect(file.hash).to.equal(hashString(content));
    expect(fs.readFileSync(path.join(root, "blob", file.hash)).equals(content)).to.equal(true);
    /* NTFS has no exec bit: Windows reports a read-only file as 0o444 whatever its mode. */
    if (process.platform !== "win32") {
      expect(fs.statSync(path.join(root, "blob", file.hash)).mode & 0o777).to.equal(0o555);
    }
    expect(spoolFiles(root)).to.deep.equal([]);
  });

  it("keeps the exec bit where one content is placed twice at once with different modes", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    const write = (mode: number): Promise<IFile> => {
      const handle = cache.getTemporaryWriteStream();
      handle.stream.write("#!/bin/sh\n");
      return toPromise(handle.finalize("script", mode));
    };
    const [plain, exec] = await Promise.all([write(0o644), write(0o755)]);
    expect(plain.hash).to.equal(exec.hash);
    /* NTFS has no exec bit: Windows reports a read-only file as 0o444 whatever its mode. */
    if (process.platform !== "win32") {
      expect(fs.statSync(path.join(root, "blob", exec.hash)).mode & 0o777).to.equal(0o555);
    }
    expect(spoolFiles(root)).to.deep.equal([]);
  });

  it("removes a spool whose content the pool holds already", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    const write = (): Promise<IFile> => {
      const handle = cache.getTemporaryWriteStream();
      handle.stream.write(SPOOLED);
      return toPromise(handle.finalize("big.bin"));
    };
    await write();
    const again = await write();
    expect(fs.readFileSync(path.join(root, "blob", again.hash)).equals(SPOOLED)).to.equal(true);
    expect(spoolFiles(root)).to.deep.equal([]);
  });
});

/**
 * Discovered dependencies: a step that may read any of its discoverable inputs
 * but reports which of them it actually read — as a selection in the inputs'
 * own vocabulary (package instances + package-root-relative files) — so the
 * entry is keyed on that selection's content and a change to an unread
 * discoverable dep invalidates nothing.
 *
 * The synthetic step is a miniature compiler over a delivered package of
 * "headers": it always reads `a.h`, plus whatever `a.h`'s own content names (a
 * comma-separated include list) — so a *content* change to a used header can
 * change the read set, which is the only thing that makes a second record
 * appear. Its output is what it read, so any stale reuse would show up as
 * wrong content rather than merely as a wrong run count.
 */
describe("BuildCache discovered dependencies", () => {
  let root: string;
  let cache: BuildCache;
  let runs: number;

  /* The anchor: the always-real inputs (a source, an argv, a tool identity),
   * with the discoverable inputs omitted entirely. */
  const ANCHOR = 'rule:test:cc:1\nargv=["cc","-c","foo.c"]\nsrc={hash-of-foo.c 644 foo.c}';

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "fabr-discovered-deps-test-"));
    cache = new BuildCache(root, NULL_LOG);
    runs = 0;
  });

  afterEach(() => {
    deleteTreeSync(root);
  });

  /** The discoverable inputs as they currently stand: one delivered package of
   * headers, name -> content. */
  function discoverableDeps(headers: Record<string, string>, version = "1.0.0"): ActionFileInputs {
    return { deps: [headerPackage(headers, version)] };
  }

  function headerPackage(
    headers: Record<string, string>,
    version = "1.0.0",
    deps: PackageFileSet[] = [],
    name = "hdrs"
  ): PackageFileSet {
    return new PackageFileSet(
      new Map(Object.entries(headers).map(([file, content]) => [file, MemoryFile.from(content)])),
      name,
      version,
      dependenciesOn(...deps)
    );
  }

  function depsOf(discoverable: ActionFileInputs): PackageFileSet[] {
    return discoverable.deps as PackageFileSet[];
  }

  /** What the step reports having read: files of the one header package,
   * each stated as the path that found it — the package's own edge from the
   * input's members, then the file. */
  function selectionOf(discoverable: ActionFileInputs, names: string[]): DiscoveredDeps {
    const held = depsOf(discoverable)[0].packageName;
    return new Map([["deps", [...names].sort().map(file => [held, file])]]);
  }

  /** What the step reads: `a.h`, plus the headers `a.h` itself includes (of
   * those that exist — an unresolvable include is simply not a read). */
  async function readSet(discoverable: ActionFileInputs): Promise<string[]> {
    const pkg = depsOf(discoverable)[0];
    const includes = (await toPromise(pkg.readFile("a.h"))).split(",").filter(name => pkg.getFile(name) !== undefined);
    return ["a.h", ...includes];
  }

  /** One demand of the compile against the inputs as they currently stand. */
  function build(discoverable: ActionFileInputs, options?: { force?: boolean }): Promise<FileSet> {
    return toPromise(
      cache.getOrCreate(
        ANCHOR,
        () => {
          runs++;
          return Computable.from<BuildResult>(resolve => {
            void readSet(discoverable).then(names =>
              resolve({
                result: new FileSet(new Map([["foo.o", MemoryFile.from(objectFor(names))]])),
                discoveredDeps: selectionOf(discoverable, names),
              })
            );
          });
        },
        { ...options, discoverable }
      )
    );
  }

  /** The "object file": exactly what the compile read, so reuse of the wrong
   * entry is visible as content, not just as a missing run. */
  function objectFor(names: string[]): string {
    return [...names].sort().join("+");
  }

  /** The discovered-deps records under the anchor. */
  function records(): string[] {
    const dir = path.join(root, "deps", hashString(ANCHOR));
    return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  }

  it("stores the result under the precise key, never under the anchor", async () => {
    const discoverable = discoverableDeps({ "a.h": "", "b.h": "unused" });
    await build(discoverable);
    expect(runs).to.equal(1);
    /* The anchor omits the discoverable, so a result there would not be a
     * function of its key — the entry lives under the precise key its reads
     * make: the anchor, the content manifest of what the paths found, and the
     * names they did not. */
    expect(fs.existsSync(path.join(root, "entries", hashString(ANCHOR) + ".manifest"))).to.equal(false);
    const used = narrowDeps(discoverable, selectionOf(discoverable, ["a.h"]));
    expect(fs.existsSync(path.join(root, "entries", hashString(preciseActionKey(hashString(ANCHOR), used)) + ".manifest"))).to.equal(
      true
    );
  });

  it("keys a read of each loose member on that member's source paths", () => {
    /* Two loose members, each read: the precise key carries both digests, so
     * moving either one's source (its content unchanged) changes the key. */
    const loose = (file: string, sourcePath: string): FileSet => {
      const step: ISourcePathStep = { kind: SOURCE_PATH_PROVENANCE, sourcePath };
      return new FileSet(new Map([[file, MemoryFile.from(file)]]), step);
    };
    const keyWith = (secondSourcePath: string): string => {
      const discoverable: ActionFileInputs = { deps: [loose("x.scss", "./shared"), loose("y.scss", secondSourcePath)] };
      const selection: DiscoveredDeps = new Map([["deps", [["x.scss"], ["y.scss"]]]]);
      const used = narrowDeps(discoverable, selection, ["deps"]);
      expect([...used.deps.sourcePathsDigests.keys()].sort()).to.deep.equal(["x.scss", "y.scss"]);
      return preciseActionKey(hashString(ANCHOR), used);
    };
    expect(keyWith("./lib")).to.equal(keyWith("./lib"));
    expect(keyWith("./lib")).to.not.equal(keyWith("./moved"));
  });

  it("does not join an in-flight attempt that was given different discoverable", async () => {
    /**
     * The in-flight dedup is a lock on the entry AND a join, and the key it
     * used was the anchor alone. Two demands can share an anchor and differ in
     * their discoverable inputs — under watch, a superseded cycle still running
     * while the next one starts after a dependency's content changed — and
     * joining those hands the second demand a result built from the FIRST's
     * inputs, keyed on contents the second never saw.
     *
     * Held open here rather than raced, so the second demand provably arrives
     * while the first is still running.
     */
    let release: (() => void) | undefined;
    const held = new Promise<void>(resolve => {
      release = resolve;
    });
    const slow = (discoverable: ActionFileInputs): Promise<FileSet> =>
      toPromise(
        cache.getOrCreate(
          ANCHOR,
          () => {
            runs++;
            return Computable.from<BuildResult>(resolve => {
              void held
                .then(() => readSet(discoverable))
                .then(names =>
                  resolve({
                    result: new FileSet(new Map([["foo.o", MemoryFile.from(objectFor(names))]])),
                    discoveredDeps: selectionOf(discoverable, names),
                  })
                );
            });
          },
          { discoverable }
        )
      );
    /* Two deliveries whose READ subsets differ: `a.h` names `b.h` in the
     * second, so a result built from the first is the wrong answer for it. */
    const first = slow(discoverableDeps({ "a.h": "", "b.h": "shared" }));
    const second = slow(discoverableDeps({ "a.h": "b.h", "b.h": "shared" }));
    release!();
    const [one, two] = await Promise.all([first, second]);

    expect(runs, "the second demand ran rather than joining").to.equal(2);
    expect(await toPromise(one.readFile("foo.o"))).to.equal("a.h");
    expect(await toPromise(two.readFile("foo.o")), "and got its own delivery's answer").to.equal("a.h+b.h");
  });

  it("still joins an in-flight attempt given the same discoverable", async () => {
    /* The dedup that must survive: one anchor, one delivery, one run. */
    let release: (() => void) | undefined;
    const held = new Promise<void>(resolve => {
      release = resolve;
    });
    const discoverable = discoverableDeps({ "a.h": "", "b.h": "shared" });
    const slow = (): Promise<FileSet> =>
      toPromise(
        cache.getOrCreate(
          ANCHOR,
          () => {
            runs++;
            return Computable.from<BuildResult>(resolve => {
              void held
                .then(() => readSet(discoverable))
                .then(names =>
                  resolve({
                    result: new FileSet(new Map([["foo.o", MemoryFile.from(objectFor(names))]])),
                    discoveredDeps: selectionOf(discoverable, names),
                  })
                );
            });
          },
          { discoverable }
        )
      );
    const first = slow();
    const second = slow();
    release!();
    await Promise.all([first, second]);
    expect(runs, "one delivery, one run").to.equal(1);
  });

  it("serves a hit when an unread discoverable dep changes", async () => {
    const first = await build(discoverableDeps({ "a.h": "", "b.h": "one" }));
    expect(runs).to.equal(1);
    /* b.h is delivered but not in the record, so its new bytes enter no key:
     * the reconstructed precise key is the one already stored. This is the
     * whole point of the mechanism. */
    const second = await build(discoverableDeps({ "a.h": "", "b.h": "two" }));
    expect(runs).to.equal(1);
    expect(await toPromise(second.readFile("foo.o"))).to.equal(await toPromise(first.readFile("foo.o")));
  });

  it("serves a hit when an unrelated discoverable dep is added or removed", async () => {
    await build(discoverableDeps({ "a.h": "", "b.h": "one" }));
    expect(runs).to.equal(1);
    /* Discoverable NAMES are out of the anchor too (staging guarantees one root
     * per name, so nothing new can shadow what a name resolved to), which is
     * what makes an added header a no-op. */
    await build(discoverableDeps({ "a.h": "", "b.h": "one", "new.h": "arrived" }));
    await build(discoverableDeps({ "a.h": "" }));
    expect(runs).to.equal(1);
  });

  it("serves a hit when a read package's version bumps with identical bytes", async () => {
    /* A walk step is the edge's DELIVERED name, which a republish does not
     * move, and the key is the content found there — so a bump that moves no
     * byte the compile read still replays, and hits. Versions are what the
     * walk deliberately does not say. */
    const first = await build(discoverableDeps({ "a.h": "", "b.h": "one" }, "1.0.0"));
    expect(runs).to.equal(1);
    const second = await build(discoverableDeps({ "a.h": "", "b.h": "one" }, "2.0.0"));
    expect(runs).to.equal(1);
    expect(await toPromise(second.readFile("foo.o"))).to.equal(await toPromise(first.readFile("foo.o")));
  });

  it("tells a forked name's two instances apart by the path that found each", async () => {
    /* Two versions of one package name in one delivery — a direct root and a
     * nested override under a requirer. Nothing has to guess which is which:
     * `forked` and `requirer forked` are different paths, so the record states
     * both reads exactly and each replays to its own instance. */
    const fork = (oldBytes: string, newBytes: string): ActionFileInputs => {
      const nested = headerPackage({ "f.h": oldBytes }, "1.0.0", [], "forked");
      const requirer = headerPackage({ "r.h": "" }, "1.0.0", [nested], "requirer");
      return { deps: [headerPackage({ "f.h": newBytes }, "2.0.0", [], "forked"), requirer] };
    };
    const discoverable = fork("old", "new");
    const forked = (): DiscoveredDeps =>
      new Map([
        [
          "deps",
          [
            ["forked", "f.h"],
            ["requirer", "forked", "f.h"],
          ],
        ],
      ]);
    const demand = (discoverable: ActionFileInputs): Promise<FileSet> =>
      toPromise(
        cache.getOrCreate(
          ANCHOR,
          () => {
            runs++;
            return Computable.resolve({
              result: new FileSet(new Map([["foo.o", MemoryFile.from("both")]])),
              discoveredDeps: forked(),
            });
          },
          { discoverable }
        )
      );
    await demand(discoverable);
    expect(runs).to.equal(1);
    await demand(fork("old", "new"));
    expect(runs, "both instances reconstructed, the entry hits").to.equal(1);
    await demand(fork("edited", "new"));
    expect(runs, "either instance's bytes moving is a miss").to.equal(2);
  });

  it("does not serve a stale entry when a direct binding is re-bound over a surviving instance", async () => {
    /**
     * The re-bind hazard.
     *
     * The direct binding for the name `lodash` moves from 4.0.0 to 5.0.0, while
     * 4.0.0 survives in the closure — byte-identical — as a transitive of
     * `express`. The compile resolves the bare name and reads whatever it binds
     * to, so build 2 must produce v5's bytes; serving build 1's entry is a
     * WRONG ANSWER, not merely a coarse one.
     *
     * The path is what states it: build 1 records `lodash index.d.ts`, and in
     * build 2 that same path lands on v5, so the key moves with the binding.
     * Naming what was read (an instance, a version) instead of WHERE it was
     * found cannot express this — the surviving v4 answers such a record with
     * every byte unchanged.
     */
    const lodash = (version: string, body: string): PackageFileSet =>
      new PackageFileSet(new Map([["index.d.ts", MemoryFile.from(body)]]), "lodash", version, []);
    const express = (deps: PackageFileSet[]): PackageFileSet =>
      new PackageFileSet(new Map([["index.d.ts", MemoryFile.from("express")]]), "express", "1.0.0", dependenciesOn(...deps));
    /* Build 1: lodash@4 bound directly, express carrying nothing. Build 2: the
     * direct binding is lodash@5, and the very same lodash@4 is still reachable
     * under express. */
    const before: ActionFileInputs = { deps: [lodash("4.0.0", "lodash v4"), express([])] };
    const after: ActionFileInputs = { deps: [lodash("5.0.0", "lodash v5"), express([lodash("4.0.0", "lodash v4")])] };
    /* What a compile does: resolve the bare name against its DIRECT deps, read
     * that instance's declarations, and report the read as the path it took —
     * the `lodash` edge of its own members, then the file. */
    const compile = (discoverable: ActionFileInputs): Promise<FileSet> =>
      toPromise(
        cache.getOrCreate(
          ANCHOR,
          () => {
            runs++;
            const bound = depsOf(discoverable).find(pkg => pkg.packageName === "lodash")!;
            return Computable.from<BuildResult>(resolve => {
              void toPromise(bound.readFile("index.d.ts")).then(body =>
                resolve({
                  result: new FileSet(new Map([["foo.o", MemoryFile.from(body)]])),
                  discoveredDeps: new Map([["deps", [["lodash", "index.d.ts"]]]]) as DiscoveredDeps,
                })
              );
            });
          },
          { discoverable }
        )
      );
    const first = await compile(before);
    expect(runs).to.equal(1);
    expect(await toPromise(first.readFile("foo.o"))).to.equal("lodash v4");
    const second = await compile(after);
    expect(await toPromise(second.readFile("foo.o")), "build 2 compiles against lodash@5").to.equal("lodash v5");
    expect(runs, "the re-bind must not be answered from the old entry").to.equal(2);
  });

  it("rebuilds when a discoverable dep it read changes", async () => {
    await build(discoverableDeps({ "a.h": "", "b.h": "unused" }));
    const rebuilt = await build(discoverableDeps({ "a.h": "/* edited */", "b.h": "unused" }));
    expect(runs).to.equal(2);
    expect(await toPromise(rebuilt.readFile("foo.o"))).to.equal("a.h");
    /* Same record, so nothing new to remember — the content discrimination all
     * lives in the store's keys. */
    expect(records()).to.have.lengthOf(1);
  });

  it("hits an older entry again when a used discoverable dep is reverted", async () => {
    const original = await build(discoverableDeps({ "a.h": "", "b.h": "unused" }));
    await build(discoverableDeps({ "a.h": "/* edited */", "b.h": "unused" }));
    expect(runs).to.equal(2);
    /* Both builds are still in the store, so reverting reconstructs the first
     * one's key and hits it — free, and with no change to the memo, because the
     * memo holds names and the store does the hashing. */
    const reverted = await build(discoverableDeps({ "a.h": "", "b.h": "unused" }));
    expect(runs).to.equal(2);
    expect(await toPromise(reverted.readFile("foo.o"))).to.equal(await toPromise(original.readFile("foo.o")));
    expect(records()).to.have.lengthOf(1);
  });

  it("rediscovers a deleted dependency rather than serving a stale entry", async () => {
    await build(discoverableDeps({ "a.h": "c.h", "c.h": "included" }));
    expect(runs).to.equal(1);
    /* The record names c.h, which is gone: that record can say nothing
     * about the delivery as it now stands, so it is dropped and the step
     * re-runs. */
    const rebuilt = await build(discoverableDeps({ "a.h": "" }));
    expect(runs).to.equal(2);
    expect(await toPromise(rebuilt.readFile("foo.o"))).to.equal("a.h");
  });

  it("re-derives an identical result with the cache deleted", async () => {
    const before = await build(discoverableDeps({ "a.h": "c.h", "b.h": "unused", "c.h": "included" }));
    deleteTreeSync(root);
    cache = new BuildCache(root, NULL_LOG);
    const after = await build(discoverableDeps({ "a.h": "c.h", "b.h": "unused", "c.h": "included" }));
    expect(runs).to.equal(2);
    expect(await toPromise(after.readFile("foo.o"))).to.equal(await toPromise(before.readFile("foo.o")));
    /* And the memo re-derives with it: nothing about the result depended on it. */
    expect(records()).to.have.lengthOf(1);
  });

  it("remembers both read sets when they alternate, and hits either", async () => {
    const flat = discoverableDeps({ "a.h": "", "b.h": "unused", "c.h": "included" });
    const wide = discoverableDeps({ "a.h": "c.h", "b.h": "unused", "c.h": "included" });
    await build(flat);
    await build(wide);
    expect(runs).to.equal(2);
    expect(records()).to.have.lengthOf(2);

    /* A record set, not a union: a union is a superset, so its key would match
     * only when the current read set happens to equal the whole of it. Both
     * records are kept, and each alternation hits the entry it produced. */
    expect(await toPromise((await build(flat)).readFile("foo.o"))).to.equal("a.h");
    expect(await toPromise((await build(wide)).readFile("foo.o"))).to.equal("a.h+c.h");
    expect(runs).to.equal(2);
  });

  it("keeps every distinct read set, and still finds the matching one", async () => {
    /* Ten distinct read sets under one anchor. Records accumulate until the
     * GC ages them out, and the lookup walks them in whatever order they are
     * read, so a long list costs probes and never a wrong answer. */
    const headers = (count: number): Record<string, string> => {
      const names = Array.from({ length: 10 }, (_unused, index) => `h${index}.h`);
      return Object.fromEntries([["a.h", names.slice(0, count).join(",")], ...names.map(name => [name, "x"])]);
    };
    for (let count = 1; count <= 10; count++) {
      await build(discoverableDeps(headers(count)));
    }
    expect(runs).to.equal(10);
    expect(records()).to.have.lengthOf(10);
    /* Every one of them still hits, including the oldest. */
    await build(discoverableDeps(headers(10)));
    await build(discoverableDeps(headers(1)));
    expect(runs).to.equal(10);
  });

  it("joins concurrent demands for one anchor to a single run", async () => {
    let release!: () => void;
    const gate = Computable.from<undefined>(resolve => {
      release = () => resolve(undefined);
    });
    const discoverable = discoverableDeps({ "a.h": "", "b.h": "unused" });
    /* Dedup is on the ANCHOR + discoverable — the precise key isn't known until
     * the step has run, so they are the only thing two demands for one compile
     * share. */
    const create = (): Computable<BuildResult> =>
      gate.then(() => {
        runs++;
        return {
          result: new FileSet(new Map([["foo.o", MemoryFile.from(objectFor(["a.h"]))]])),
          discoveredDeps: selectionOf(discoverable, ["a.h"]),
        };
      });
    const first = cache.getOrCreate(ANCHOR, create, { discoverable });
    const second = cache.getOrCreate(ANCHOR, create, { discoverable });
    release();
    const [a, b] = await Promise.all([toPromise(first), toPromise(second)]);
    expect(runs).to.equal(1);
    expect(await toPromise(a.readFile("foo.o"))).to.equal("a.h");
    expect(await toPromise(b.readFile("foo.o"))).to.equal("a.h");
  });

  it("records no discovered deps for a failed run", async () => {
    await toPromise(
      cache.getOrCreate(ANCHOR, () => Computable.reject<BuildResult>(new Error("boom")), {
        discoverable: discoverableDeps({ "a.h": "" }),
      })
    ).then(
      () => expect.fail("the failed run should have propagated"),
      () => undefined
    );
    /* Only successful runs record: a phantom record would mask a later build
     * that now succeeds (an unresolvable include finally present). */
    expect(records()).to.deep.equal([]);
  });

  it("writes each record as a complete, content-named file", async () => {
    await build(discoverableDeps({ "a.h": "c.h", "b.h": "unused", "c.h": "included" }));
    const dir = path.join(root, "deps", hashString(ANCHOR));
    /* Written temp-then-rename, so a name in the directory is always a whole
     * file — and the name IS its content's hash, so an identical record is
     * idempotent and a torn write could never masquerade as one. The body is
     * the path document: a section per discoverable input, an indented line per
     * path the run took, unmarked — no versions, no hashes, and nothing saying
     * what any path was expected to find. */
    for (const name of records()) {
      const body = fs.readFileSync(path.join(dir, name), "utf8");
      expect(hashString(body)).to.equal(name);
      expect(body).to.equal("!discovered-deps 4\ndeps\n hdrs a.h\n hdrs c.h\n");
    }
    /* Nothing transient in the memo directory: the temp behind that rename
     * lives in the work tree, like every other one. */
    expect(records()).to.have.lengthOf(1);
  });

  it("treats a garbage record file as a miss, never an error", async () => {
    const discoverable = discoverableDeps({ "a.h": "", "b.h": "unused" });
    await build(discoverable);
    expect(runs).to.equal(1);
    const dir = path.join(root, "deps", hashString(ANCHOR));
    /* A half-written or otherwise unusable record costs a probe: it either
     * fails the format check, or reconstructs a key no run ever recorded. */
    fs.writeFileSync(path.join(dir, "torn"), "!discovered-deps 4\ndeps\n hdrs b.");
    fs.writeFileSync(path.join(dir, "empty"), "");
    fs.writeFileSync(path.join(dir, "older"), "a.h\nb.h\n");
    expect(await toPromise((await build(discoverable)).readFile("foo.o"))).to.equal("a.h");
    expect(runs, "the good record still answers alongside the garbage").to.equal(1);

    /* With nothing usable left, the demand simply misses and the step runs. */
    for (const name of records().filter(entry => !["torn", "empty", "older"].includes(entry))) {
      fs.rmSync(path.join(dir, name));
    }
    expect(await toPromise((await build(discoverable)).readFile("foo.o"))).to.equal("a.h");
    expect(runs).to.equal(2);
  });

  it("keys a forced rebuild on the precise key too", async () => {
    await build(discoverableDeps({ "a.h": "", "b.h": "unused" }));
    await build(discoverableDeps({ "a.h": "", "b.h": "unused" }), { force: true });
    expect(runs, "force defeats the lookup, not the discovery").to.equal(2);
    expect(fs.existsSync(path.join(root, "entries", hashString(ANCHOR) + ".manifest"))).to.equal(false);
    /* And it commits as an ordinary entry, so the next demand is a hit again. */
    await build(discoverableDeps({ "a.h": "", "b.h": "unused" }));
    expect(runs).to.equal(2);
  });

  it("keys on the whole deps manifest when a step reports no reads at all", async () => {
    /* A step that declares discoverable inputs and discovers nothing is taken
     * the only safe way — as having read all of them — so the entry lives
     * under the anchor plus the whole discoverable manifest: literally what the
     * complete key would have said. The lookup reconstructs that key with no
     * record, so none is written either. */
    const discoverable = discoverableDeps({ "a.h": "", "b.h": "one" });
    const demand = (files: ActionFileInputs): Promise<FileSet> =>
      toPromise(
        cache.getOrCreate(
          ANCHOR,
          () => {
            runs++;
            return produced(new FileSet(new Map([["foo.o", MemoryFile.from("opaque")]])));
          },
          { discoverable: files }
        )
      );
    await demand(discoverable);
    await demand(discoverable);
    expect(runs, "an unchanged delivery still hits").to.equal(1);
    expect(records(), "and no record was needed to find it").to.deep.equal([]);
    await demand(discoverableDeps({ "a.h": "", "b.h": "two" }));
    expect(runs, "and any change to it rebuilds").to.equal(2);
  });

  it("narrows a discoverable input of PLAIN filesets, which have no edges at all", async () => {
    /**
     * The C shape: `headers = src/include/*.h` is an ordinary FileSet, not a
     * package, so the path to one of its files is one name long — the file's
     * own. That is the general case and packages are the special one (they
     * nest, so reaching their files takes edges first); nothing here is a
     * package path with the packages taken out.
     */
    const headers = (contents: Record<string, string>): ActionFileInputs => ({
      headers: [new FileSet(new Map(Object.entries(contents).map(([name, text]) => [name, MemoryFile.from(text)])))],
    });
    const compile = (discoverable: ActionFileInputs, read: string[]): Promise<FileSet> =>
      toPromise(
        cache.getOrCreate(
          ANCHOR,
          () => {
            runs++;
            return Computable.resolve({
              result: new FileSet(new Map([["foo.o", MemoryFile.from(read.join("+"))]])),
              discoveredDeps: new Map([["headers", read.map(file => [file])]]) as DiscoveredDeps,
            });
          },
          { discoverable }
        )
      );
    const five = (b: string): ActionFileInputs => headers({ "a.h": "a", "b.h": b, "c.h": "c", "d.h": "d", "e.h": "e" });
    const read = ["a.h", "c.h"];
    await compile(five("one"), read);
    expect(runs).to.equal(1);
    await compile(five("two"), read);
    expect(runs, "editing a header it never opened is free").to.equal(1);
    const edited = headers({ "a.h": "a edited", "b.h": "one", "c.h": "c", "d.h": "d", "e.h": "e" });
    expect(await toPromise((await compile(edited, read)).readFile("foo.o"))).to.equal("a.h+c.h");
    expect(runs, "editing one it did open rebuilds").to.equal(2);
  });

  it("keys an input the selection never mentioned WHOLE, and one it did by its paths", async () => {
    /**
     * An unmentioned input is not "the run read nothing of it" — a claim only a
     * recorder can make — so a discoverable input its recorder was never taught
     * about keys whole, and editing anything in it moves the key.
     *
     * The two halves are asserted against each other in one run, because it is
     * the *difference* that is the contract (see the three states of DiscoveredDeps):
     * `spoken` is mentioned, so an unread file of it is free; `unspoken` is
     * omitted, so every byte of it is key material — no claim, no narrowing.
     */
    const input = (contents: Record<string, string>): FileSet[] => [
      new FileSet(new Map(Object.entries(contents).map(([name, text]) => [name, MemoryFile.from(text)]))),
    ];
    const both = (readBytes: string, unreadBytes: string, otherBytes: string): ActionFileInputs => ({
      spoken: input({ "read.h": readBytes, "unread.h": unreadBytes }),
      unspoken: input({ "other.h": otherBytes }),
    });
    const compile = (discoverable: ActionFileInputs): Promise<FileSet> =>
      toPromise(
        cache.getOrCreate(
          ANCHOR,
          () => {
            runs++;
            /* `unspoken` is deliberately absent from the selection — this step
             * knows nothing about it, exactly as a recorder taught only about
             * one input would not. */
            return Computable.resolve({
              result: new FileSet(new Map([["foo.o", MemoryFile.from("built")]])),
              discoveredDeps: new Map([["spoken", [["read.h"]]]]) as DiscoveredDeps,
            });
          },
          { discoverable }
        )
      );
    await compile(both("r", "u", "o"));
    expect(runs).to.equal(1);
    await compile(both("r", "u EDITED", "o"));
    expect(runs, "the mentioned input still narrows: its unread file is not in the key").to.equal(1);
    await compile(both("r", "u EDITED", "o EDITED"));
    expect(runs, "the unmentioned input keys whole: editing it must rebuild").to.equal(2);
    await compile(both("r EDITED", "u EDITED", "o EDITED"));
    expect(runs, "and the mentioned input's READ file still keys as it always did").to.equal(3);
  });

  it("remembers a name that resolved to NOTHING, and rebuilds when it does", async () => {
    /**
     * A path that finds nothing: the step asked for the package `extra`, there
     * was no such member, and its output depends on that (it fell back to
     * `hdrs`). The path is written exactly like any other — nothing marks it as
     * an expected absence — and replay classifies it: it contributes no bytes,
     * only its own name in the key's absent section, which it leaves the moment
     * a member of that name arrives, with every byte the step read unchanged.
     *
     * It ends at a FILE of the package it was looking for, per the contract
     * (see DepsPath): that is what lets the arrival *say* something. A path
     * ending at the package name would land on something holding no file, which
     * would read exactly like the package still being missing — so the key
     * would not move and this test's last line would fail.
     */
    const step = (discoverable: ActionFileInputs): Promise<FileSet> =>
      toPromise(
        cache.getOrCreate(
          ANCHOR,
          () => {
            runs++;
            return Computable.resolve({
              result: new FileSet(new Map([["foo.o", MemoryFile.from("fell back")]])),
              discoveredDeps: new Map([
                [
                  "deps",
                  [
                    ["hdrs", "a.h"],
                    ["extra", "package.json"],
                  ],
                ],
              ]) as DiscoveredDeps,
            });
          },
          { discoverable }
        )
      );
    await step(discoverableDeps({ "a.h": "" }));
    await step(discoverableDeps({ "a.h": "" }));
    expect(runs, "still absent, so the record still holds").to.equal(1);
    /* And the record says so in as many words. */
    const dir = path.join(root, "deps", hashString(ANCHOR));
    expect(fs.readFileSync(path.join(dir, records()[0]), "utf8")).to.equal(
      "!discovered-deps 4\ndeps\n extra package.json\n hdrs a.h\n"
    );
    /* The package arrives, carrying the manifest the path names — which is the
     * guarantee the js recorder leans on when it appends one. */
    await step({ deps: [headerPackage({ "a.h": "" }), headerPackage({ "x.h": "", "package.json": "{}" }, "1.0.0", [], "extra")] });
    expect(runs, "the name resolves now, so it leaves the absent section and the key moves").to.equal(2);
  });

  it("keys a closure with no finite tree encoding like any other", async () => {
    /* A cross-generation version cycle has no classic-tree layout, but keying
     * needs no tree: a path is edges and a file name, and the fallback is
     * the whole discoverable manifest, which a cyclic graph manifests fine. Two
     * different closures key differently; the same closure hits. */
    const cyclic = (bytes: string): ActionFileInputs => {
      const builder = new PackageGraphBuilder();
      const one = builder.node(new Map([["a.h", MemoryFile.from(bytes)]]), "ouro", "1.0.0");
      const two = builder.node(new Map([["a.h", MemoryFile.from(`${bytes}-2`)]]), "ouro", "2.0.0");
      builder.wire(one, dependenciesOn(two));
      builder.wire(two, dependenciesOn(one));
      builder.seal();
      return { deps: [one] };
    };
    const demand = (discoverable: ActionFileInputs): Promise<FileSet> =>
      toPromise(
        cache.getOrCreate(
          ANCHOR,
          () => {
            runs++;
            return Computable.resolve({
              result: new FileSet(new Map([["foo.o", MemoryFile.from("cyclic")]])),
              discoveredDeps: new Map([["deps", [["ouro", "a.h"]]]]) as DiscoveredDeps,
            });
          },
          { discoverable }
        )
      );
    await demand(cyclic("one"));
    await demand(cyclic("one"));
    expect(runs, "the same closure hits").to.equal(1);
    await demand(cyclic("two"));
    expect(runs, "a different closure is a different key").to.equal(2);
  });
});

/**
 * The build-state record: one directory per target key whose `current` link
 * names a generation directory holding one build's parts — `inputs` and
 * `discovered` (fabr's own rows of what that build was given and what it
 * accessed, written together and NOT pool claims), `outputs` (a symlink to
 * the entry it produced) and `state` (the tool's kept files, blob-backed).
 * The base and `state` are each optional and every combination is legal; the pairing is what the
 * directory exists for. The cache owns where it lives, its integrity, and when
 * a stale attempt may write one; what the tool's bytes mean is the tool's
 * business alone.
 */
describe("BuildCache build state", () => {
  let root: string;
  let cache: BuildCache;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "fabr-state-test-"));
    cache = new BuildCache(root, NULL_LOG);
  });

  afterEach(() => {
    deleteTreeSync(root);
  });

  const DRIVER_BYTES = "!step 1\nwhatever the driver wrote\n";

  /** The inputs a build was made from, and the action key that names them —
   * which is what the record keeps, verbatim, rather than a manifest built for
   * the purpose. The awkward name is the point: rows are read back, so a space
   * in a name has to survive the round trip. */
  const INPUT_FILES = new FileSet(
    new Map([
      ["src/a file & 100%.ts", MemoryFile.from("alpha")],
      ["tsconfig.json", MemoryFile.from("beta")],
    ])
  );

  /** A build state as the cache records one: the action's own key material, and
   * the tool's kept files. */
  const STEP: IBuildActionDefinition = {
    id: "test:step",
    version: 1,
    run: () => Computable.resolve({ result: new FileSet(new Map()) }),
  };
  const STATE = {
    inputs: new BuildAction(STEP, { srcs: INPUT_FILES }, {}).actionKey(),
    incrementalState: new FileSet(new Map([["graph", MemoryFile.from(DRIVER_BYTES)]])),
  };

  const recordDir = (targetKey: string): string => path.join(root, "incremental", targetKey);
  /** The record's LIVE generation directory, resolved as a reader does. */
  const genDir = (targetKey: string): string =>
    path.join(recordDir(targetKey), fs.readFileSync(path.join(recordDir(targetKey), "current"), "utf8"));
  const part = (targetKey: string, name: string): string => path.join(genDir(targetKey), name);

  /** An entry in the store as the cache's own machinery makes one, answering
   * the hashed key it lives under — what a record's `outputs` link must
   * name. */
  const entry = async (name: string, files: Record<string, string>): Promise<string> => {
    await toPromise(
      cache.getOrCreate(name, () =>
        produced(new FileSet(new Map(Object.entries(files).map(([n, text]) => [n, MemoryFile.from(text)]))))
      )
    );
    return hashString(name);
  };

  /* Read back through a separate instance over the same store: the record is on
   * disk, not in this process's head. */
  const readState = (targetKey: string): Promise<IBuildState | undefined> =>
    toPromise(new BuildCache(root, NULL_LOG).readBuildState(targetKey));

  /** Record `STATE` against a fresh entry, answering that entry's key. */
  const record = async (targetKey: string, entryName = `entry-for-${targetKey}`): Promise<string> => {
    const key = await entry(entryName, { "out.js": entryName });
    await toPromise(cache.writeBuildState(targetKey, cache.beginBuildStateAttempt(targetKey), key, STATE));
    return key;
  };

  it("remembers a target key's build state and reads it back", async () => {
    const targetKey = "target-key-one";
    await record(targetKey);
    const read = await readState(targetKey);
    expect(
      await toPromise(read!.incrementalState!.getFile("graph")!.readString()),
      "the tool's file comes back byte-for-byte"
    ).to.equal(DRIVER_BYTES);
    /* The inputs manifest round-trips — name (escaping and all), hash and mode,
     * which are the whole of what a record keeps of an input. */
    const awkward = read!.inputs!.getFile("src/a file & 100%.ts");
    expect(awkward?.hash).to.equal(INPUT_FILES.getFile("src/a file & 100%.ts")!.hash);
    expect(awkward?.mode).to.equal(INPUT_FILES.getFile("src/a file & 100%.ts")!.mode);
    expect(read!.inputs!.size).to.equal(2);
    /* And the third fact, read THROUGH the link: the entry that build made. */
    expect(await toPromise(read!.outputs.getFile("out.js")!.readString())).to.equal("entry-for-target-key-one");
  });

  it("is ordinary files, the tool's state ordinary blob content", async () => {
    /* `inputs` (what was given) and `discovered` (what was accessed) are the
     * action's own key material verbatim, each sealed with the trailing count
     * that refuses a torn copy; `state` is an ordinary entry manifest whose
     * bytes live in the blob pool under the hash its line references;
     * `outputs` is a relative link to the entry itself. The four live in a
     * generation directory addressed by the record's `current` symlink. */
    const targetKey = "target-key-format";
    const key = await record(targetKey);
    expect(fs.readdirSync(genDir(targetKey)).sort()).to.deep.equal(["discovered", "inputs", "outputs", "state"]);
    const inputs = fs.readFileSync(part(targetKey, "inputs"), "utf8");
    expect(parseRecordedBase(inputs)?.rows.length, "the key material reads back, sealed").to.equal(2);
    expect(fs.readFileSync(part(targetKey, "state"), "utf8").startsWith("!meta "), "the state is an entry manifest").to.equal(true);
    expect(fs.readlinkSync(part(targetKey, "outputs"))).to.equal(path.join("..", "..", "..", "entries", `${key}.manifest`));
    expect(fs.existsSync(path.join(root, "blob", hashString(Buffer.from(DRIVER_BYTES)))), "the tool's blob is in the pool").to.equal(
      true
    );
  });

  it("answers nothing for a target key it has never seen", async () => {
    expect(await readState("never-built")).to.equal(undefined);
  });

  it("refuses inputs truncated at a line boundary, keeping the rest of the record", async () => {
    /* The load-bearing integrity case, and the one the manifest dialect alone
     * cannot catch: a record cut at a line boundary parses clean, and a
     * silently lost input line can lose a DELETION — a deleted source whose
     * outputs are never subtracted, breaking byte-identity with a cold build.
     * The meta's entry count is what refuses it, and what it must never do is
     * hand back the short set. */
    const targetKey = "target-key-truncated";
    await record(targetKey);
    const lines = fs.readFileSync(part(targetKey, "inputs"), "utf8").split("\n");
    fs.writeFileSync(part(targetKey, "inputs"), [...lines.slice(0, lines.length - 2), ""].join("\n"));
    const read = await readState(targetKey);
    expect(read?.inputs, "a lost line is no inputs, never a shorter set").to.equal(undefined);
    /* A different file tore; the tool's state still describes the entry the
     * link names, which is a legal record — state without inputs. */
    expect(read?.incrementalState?.size, "the good state file survives it").to.equal(1);
    expect(read?.outputs.size).to.equal(1);
  });

  it("refuses inputs torn mid-line, rather than failing the build", async () => {
    const targetKey = "target-key-torn";
    await record(targetKey);
    const text = fs.readFileSync(part(targetKey, "inputs"), "utf8");
    fs.writeFileSync(part(targetKey, "inputs"), text.substring(0, Math.floor(text.length / 2)));
    const read = await readState(targetKey);
    expect(read?.inputs).to.equal(undefined);
    expect(read?.incrementalState?.size).to.equal(1);
  });

  it("answers nothing for a dangling outputs link", async () => {
    /* The evicted entry: the state names what that build emitted, so pairing it
     * with an entry that is gone would have the tool skip emitting files that
     * no longer exist — a wrong output, not a slow build. The link's own ENOENT
     * is the whole invalidation. */
    const targetKey = "target-key-evicted";
    const key = await record(targetKey);
    fs.rmSync(path.join(root, "entries", `${key}.manifest`), { force: true });
    expect(await readState(targetKey)).to.equal(undefined);
  });

  it("reads the retired single-file record as no record", async () => {
    /* The migration: an older cache's record is a FILE where a directory now
     * belongs, so reading through it fails and the target key builds cold once.
     * The layout change is its own discriminator — there is no format version. */
    const targetKey = "target-key-old";
    fs.mkdirSync(path.join(root, "incremental"), { recursive: true });
    fs.writeFileSync(recordDir(targetKey), "!meta {}\nffff 644 src/a.ts text/plain\n");
    expect(await readState(targetKey)).to.equal(undefined);
  });

  it("surfaces a real IO failure rather than reading it as an absent part", async () => {
    /* A missing part and a damaged one both read as absent; this is the only
     * thing keeping an UNREADABLE one out of that bucket too:
     * swallowing it would take the target key cold on every build, forever,
     * with nothing said. */
    const targetKey = "target-key-unreadable";
    await record(targetKey);
    fs.rmSync(part(targetKey, "inputs"));
    fs.mkdirSync(part(targetKey, "inputs"));
    expect(
      await readState(targetKey).then(
        () => "read",
        () => "failed"
      )
    ).to.equal("failed");
  });

  it("records inputs with no state, and state with no inputs", async () => {
    /* Both halves are optional and independent: a tool deriving its changes
     * from its own state records no inputs, one keeping nothing records none. */
    const inputsOnly = await entry("inputs-only", { "out.js": "x" });
    await toPromise(
      cache.writeBuildState("key-inputs-only", cache.beginBuildStateAttempt("key-inputs-only"), inputsOnly, {
        inputs: STATE.inputs,
      })
    );
    expect(fs.readdirSync(genDir("key-inputs-only")).sort()).to.deep.equal(["discovered", "inputs", "outputs"]);
    const inputsRead = await readState("key-inputs-only");
    expect(inputsRead?.inputs?.size).to.equal(2);
    expect(inputsRead?.incrementalState, "a part never written reads as absent").to.equal(undefined);

    const stateOnly = await entry("state-only", { "out.js": "y" });
    await toPromise(
      cache.writeBuildState("key-state-only", cache.beginBuildStateAttempt("key-state-only"), stateOnly, {
        incrementalState: STATE.incrementalState,
      })
    );
    expect(fs.readdirSync(genDir("key-state-only")).sort()).to.deep.equal(["outputs", "state"]);
    const stateRead = await readState("key-state-only");
    expect(stateRead?.inputs).to.equal(undefined);
    expect(stateRead?.incrementalState?.size).to.equal(1);
  });

  it("writes no record where there is nothing to record", async () => {
    /* A lone `outputs` link would say only "this target key last produced entry
     * X", which the action already knows from its own key — so `incremental/`
     * holds exactly the target keys that have incremental data. */
    const targetKey = "key-nothing";
    const key = await entry("nothing-entry", { "out.js": "z" });
    await toPromise(cache.writeBuildState(targetKey, cache.beginBuildStateAttempt(targetKey), key, {}));
    expect(fs.existsSync(recordDir(targetKey))).to.equal(false);
    expect(await readState(targetKey)).to.equal(undefined);
  });

  it("leaves an existing record alone when a later build records nothing", async () => {
    /* The same rule a red run needs: the three parts still describe one real
     * earlier build, so a later incremental run may still work from it —
     * conservatively, never wrongly. */
    const targetKey = "key-keeps";
    const first = await record(targetKey);
    const later = await entry("later-entry", { "out.js": "later" });
    await toPromise(cache.writeBuildState(targetKey, cache.beginBuildStateAttempt(targetKey), later, {}));
    expect(fs.readlinkSync(part(targetKey, "outputs")), "still the earlier build's entry").to.equal(
      path.join("..", "..", "..", "entries", `${first}.manifest`)
    );
    expect((await readState(targetKey))?.inputs?.size).to.equal(2);
  });

  it("lets the record only advance: a superseded attempt records nothing", async () => {
    /* Two attempts at one target key overlap normally — a watch rebuild has
     * a different anchor, so nothing joins them — and the older one finishing
     * last must not move the record backwards. */
    const targetKey = "target-key-raced";
    const newerEntry = await entry("newer", { "out.js": "newer" });
    const olderEntry = await entry("older", { "out.js": "older" });
    const first = cache.beginBuildStateAttempt(targetKey);
    const second = cache.beginBuildStateAttempt(targetKey);
    expect(second).to.be.greaterThan(first);

    await toPromise(cache.writeBuildState(targetKey, second, newerEntry, STATE));
    await toPromise(cache.writeBuildState(targetKey, first, olderEntry, STATE));
    const outputs = async (): Promise<string> => toPromise((await readState(targetKey))!.outputs.getFile("out.js")!.readString());
    expect(await outputs(), "the newer attempt's record stands").to.equal("newer");

    /* And a later attempt still writes: the guard refuses the stale, not the
     * target key. */
    const newestEntry = await entry("newest", { "out.js": "newest" });
    await toPromise(cache.writeBuildState(targetKey, cache.beginBuildStateAttempt(targetKey), newestEntry, STATE));
    expect(await outputs()).to.equal("newest");
  });

  it("keeps each target key's generations apart", async () => {
    const key = await entry("a-entry", { "out.js": "a" });
    const one = cache.beginBuildStateAttempt("target-key-a");
    cache.beginBuildStateAttempt("target-key-b");
    cache.beginBuildStateAttempt("target-key-b");
    /* b's second attempt must not make a's first look superseded. */
    await toPromise(cache.writeBuildState("target-key-a", one, key, STATE));
    expect(await toPromise((await readState("target-key-a"))!.outputs.getFile("out.js")!.readString())).to.equal("a");
  });

  it("commits by rename, leaving no debris in the incremental directory", async () => {
    const targetKey = "target-key-atomic";
    await record(targetKey);
    expect(fs.readdirSync(path.join(root, "incremental"))).to.deep.equal([targetKey]);
  });

  it("a resolved generation stays whole across a concurrent swap (no torn pairing)", async () => {
    /* The reader's contract: read `current` once, and every part read from
     * the resolved directory belongs to ONE build — a swap publishes a new
     * generation, it never mutates the old one. */
    const targetKey = "target-key-swap";
    await record(targetKey, "swap-first");
    const resolved = genDir(targetKey);
    const before = fs.readdirSync(resolved).sort();
    await toPromise(
      cache.writeBuildState(targetKey, cache.beginBuildStateAttempt(targetKey), await entry("swap-second", { "out.js": "2" }), STATE)
    );
    expect(genDir(targetKey), "current moved to the new generation").to.not.equal(resolved);
    expect(fs.readdirSync(resolved).sort(), "the superseded generation is untouched (young, so unswept)").to.deep.equal(before);
    expect(await toPromise((await readState(targetKey))!.outputs.getFile("out.js")!.readString())).to.equal("2");
  });

  it("sweeps a superseded generation once past grace, sparing young ones", async () => {
    /* The age guard is the concurrent-writer courtesy: cross-process writes
     * are unlocked, and reaping an in-assembly generation would cost that
     * process a cold build where sparing it costs a day of debris. */
    const targetKey = "target-key-gens";
    await record(targetKey, "gens-first");
    const first = genDir(targetKey);
    const when = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    fs.utimesSync(first, when, when);
    await toPromise(
      cache.writeBuildState(targetKey, cache.beginBuildStateAttempt(targetKey), await entry("gens-second", { "out.js": "2" }), STATE)
    );
    expect(fs.existsSync(first), "the aged superseded generation is gone").to.equal(false);
    const second = genDir(targetKey);
    await toPromise(
      cache.writeBuildState(targetKey, cache.beginBuildStateAttempt(targetKey), await entry("gens-third", { "out.js": "3" }), STATE)
    );
    expect(fs.existsSync(second), "a young superseded generation is spared").to.equal(true);
  });

  it("reads the retired flat-directory record as no record, and swaps past it", async () => {
    /* The migration: an older cache's parts sit directly in the record
     * directory with no `current` to resolve — no record, one cold build. The
     * next write publishes beside them; the flat `outputs` symlink is swept
     * at once, the rest once aged. */
    const targetKey = "target-key-flat";
    fs.mkdirSync(recordDir(targetKey), { recursive: true });
    fs.writeFileSync(path.join(recordDir(targetKey), "inputs"), "src/a.ts ffff 644\n# end 1\n");
    fs.symlinkSync(path.join("..", "..", "gone.manifest"), path.join(recordDir(targetKey), "outputs"));
    expect(await readState(targetKey)).to.equal(undefined);

    await record(targetKey, "flat-replacement");
    expect((await readState(targetKey))?.outputs.size).to.equal(1);
    expect(fs.existsSync(path.join(recordDir(targetKey), "outputs")), "the flat symlink is swept unconditionally").to.equal(false);
    expect(fs.existsSync(path.join(recordDir(targetKey), "inputs")), "a young flat file waits for the age window").to.equal(true);
  });

  it("runs an uncached action's step on every demand, giving it no base and storing no entry or record", async () => {
    const targetKey = "target-key-uncached";
    const action = new BuildAction(STEP, { srcs: INPUT_FILES }, {}, { trackChangedFiles: true, uncached: true });
    const seen: Array<{ changes: unknown; state: unknown }> = [];
    const create = (ctx: ActionContext): Computable<BuildResult> =>
      Computable.forAll([ctx.changedFiles(), ctx.incrementalState()], (changes, state) => {
        seen.push({ changes, state });
        return {
          result: new FileSet(new Map([["out.txt", MemoryFile.from(`run ${seen.length}`)]])),
          incrementalState: STATE.incrementalState,
        };
      });
    const first = await toPromise(cache.getOrCreateAction(action, create, { targetKey }));
    const second = await toPromise(cache.getOrCreateAction(action, create, { targetKey }));
    expect([first.created, second.created]).to.deep.equal([true, true]);
    expect(await toPromise(second.files.getFile("out.txt")!.readString()), "the result's bytes are in the pool").to.equal("run 2");
    expect(seen).to.deep.equal([
      { changes: undefined, state: undefined },
      { changes: undefined, state: undefined },
    ]);
    expect(fs.existsSync(path.join(root, "entries", `${hashString(action.actionKey())}.manifest`))).to.equal(false);
    expect(fs.existsSync(recordDir(targetKey))).to.equal(false);
  });
});

/** Every spool temp still present under the store root, at any depth (they live in the
 * per-process work tree, whose name a test has no business knowing). */
function spoolFiles(root: string): string[] {
  const walk = (dir: string): string[] =>
    fs
      .readdirSync(dir, { withFileTypes: true })
      .flatMap(entry => (entry.isDirectory() ? walk(path.join(dir, entry.name)) : [entry.name]));
  return walk(root).filter(name => name.startsWith("stream-"));
}

/** More bytes than a write into the pool holds in memory, so they are spooled. */
const SPOOLED = Buffer.alloc(2 * 1024 * 1024, 1);

type Responder = (req: http.IncomingMessage, res: http.ServerResponse) => void;

/** A controllable local origin: records each request's headers and answers with
 * whatever responder the test has currently installed. */
function startOrigin(): Promise<{
  url: string;
  requests: http.IncomingHttpHeaders[];
  methods: string[];
  respond: (responder: Responder) => void;
  close: () => void;
}> {
  return new Promise(resolve => {
    let responder: Responder = (_req, res) => {
      res.writeHead(500);
      res.end();
    };
    const requests: http.IncomingHttpHeaders[] = [];
    const methods: string[] = [];
    const server = http.createServer((req, res) => {
      requests.push(req.headers);
      methods.push(req.method ?? "");
      responder(req, res);
    });
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port;
      resolve({
        url: `http://127.0.0.1:${port}/doc`,
        requests,
        methods,
        respond: r => (responder = r),
        close: () => server.close(),
      });
    });
  });
}

const serve = (status: number, headers: http.OutgoingHttpHeaders, body?: string): Responder => {
  return (_req, res) => {
    res.writeHead(status, headers);
    res.end(body);
  };
};

describe("BuildCache non-immutable fetches", () => {
  /** A clock step past the freshness of an entry no origin declared longer than a day. */
  const STALE = MINIMUM_FRESHNESS_MS + 1_000;
  let root: string;
  let clock: number;
  let cache: BuildCache;
  let origin: Awaited<ReturnType<typeof startOrigin>>;
  let processed: string[];

  /** The process callback: records each invocation's body and stores it. */
  const store = (content: Readable): Computable<FileSet> =>
    readStream(content).then(data => {
      processed.push(data.toString());
      return new FileSet(new Map([["doc.txt", MemoryFile.from(data.toString())]]));
    });

  const fetchDoc = (options?: Parameters<BuildCache["getOrFetch"]>[4]): Promise<string> =>
    toPromise(
      cache
        .getOrFetch(origin.url, "test:1", requestOf(origin.url, store), () => UNTRACKED, options)
        .then(files => files.readFile("doc.txt"))
    );

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "fabr-mutfetch-test-"));
    clock = 1_000_000;
    cache = new BuildCache(root, NULL_LOG, () => clock);
    origin = await startOrigin();
    processed = [];
  });

  afterEach(() => {
    origin.close();
    deleteTreeSync(root);
  });

  it("caches with origin-derived freshness and serves without refetching until stale", async () => {
    origin.respond(serve(200, { "cache-control": "max-age=300", etag: '"v1"' }, "one"));
    expect(await fetchDoc({ immutable: false })).to.equal("one");
    clock += 299_000; /* within max-age */
    expect(await fetchDoc({ immutable: false })).to.equal("one");
    expect(origin.requests).to.have.lengthOf(1);
    expect(processed).to.deep.equal(["one"]);
  });

  it("revalidates a stale entry conditionally and refreshes it in place on 304", async () => {
    origin.respond(serve(200, { "cache-control": "max-age=300", etag: '"v1"' }, "one"));
    await fetchDoc({ immutable: false });
    clock += STALE;
    origin.respond(serve(304, { "cache-control": "max-age=300", etag: '"v1"' }));
    expect(await fetchDoc({ immutable: false })).to.equal("one");
    expect(origin.requests).to.have.lengthOf(2);
    expect(origin.requests[1]["if-none-match"]).to.equal('"v1"');
    /* The 304 did not re-run process, and it restarted the freshness lifetime */
    expect(processed).to.deep.equal(["one"]);
    clock += 299_000;
    await fetchDoc({ immutable: false });
    expect(origin.requests).to.have.lengthOf(2);
  });

  it("replaces a stale entry when the origin serves new content", async () => {
    origin.respond(serve(200, { "cache-control": "max-age=300", etag: '"v1"' }, "one"));
    await fetchDoc({ immutable: false });
    clock += STALE;
    origin.respond(serve(200, { "cache-control": "max-age=300", etag: '"v2"' }, "two"));
    expect(await fetchDoc({ immutable: false })).to.equal("two");
    expect(processed).to.deep.equal(["one", "two"]);
    /* Next revalidation presents the new validator */
    clock += STALE;
    origin.respond(serve(304, {}));
    await fetchDoc({ immutable: false });
    expect(origin.requests[2]["if-none-match"]).to.equal('"v2"');
  });

  it("serves the stale copy, warning, when revalidation cannot reach the origin", async () => {
    const warnings: Record<string, unknown>[] = [];
    const logging = new BuildCache(root, { log: (_diagnostic, params) => warnings.push(params) }, () => clock);
    const fetchLogged = (): Promise<string> =>
      toPromise(
        logging
          .getOrFetch(origin.url, "test:1", requestOf(origin.url, store), () => UNTRACKED, { immutable: false })
          .then(files => files.readFile("doc.txt"))
      );
    origin.respond(serve(200, { "cache-control": "max-age=300" }, "one"));
    await fetchLogged();
    expect(warnings).to.have.lengthOf(0);
    origin.close();
    clock += STALE;
    expect(await fetchLogged()).to.equal("one");
    expect(warnings).to.have.lengthOf(1);
    expect(warnings[0].resource).to.equal(origin.url);
  });

  it("counts a stale-if-error serve as served, for the trim's recency", async () => {
    origin.respond(serve(200, { "cache-control": "max-age=300" }, "one"));
    await fetchDoc({ immutable: false });
    /* A fresh instance, so the session-served set holds only what THIS serve
     * notes (the committing instance's set already holds the key from the
     * commit itself). */
    const second = new BuildCache(root, NULL_LOG, () => clock);
    origin.close();
    clock += STALE;
    expect(
      await toPromise(
        second
          .getOrFetch(origin.url, "test:1", requestOf(origin.url, store), () => UNTRACKED, { immutable: false })
          .then(f => f.readFile("doc.txt"))
      )
    ).to.equal("one");
    /* Served is served: the recency touch keeps a copy the origin cannot
     * currently replace from ageing into the trim that would delete it. */
    expect(second["servedManifests"].has(hashString(`fetch:test:1 ${origin.url}`))).to.equal(true);
  });

  it("propagates a definite 4xx on revalidation rather than serving stale (forbidden/not-found)", async () => {
    const warnings: Record<string, unknown>[] = [];
    const logging = new BuildCache(root, { log: (_diagnostic, params) => warnings.push(params) }, () => clock);
    const fetchLogged = (): Promise<string> =>
      toPromise(
        logging
          .getOrFetch(origin.url, "test:1", requestOf(origin.url, store), () => UNTRACKED, { immutable: false })
          .then(files => files.readFile("doc.txt"))
      );
    origin.respond(serve(200, { "cache-control": "max-age=300" }, "one"));
    await fetchLogged();
    clock += STALE;
    origin.respond(serve(403, {})); /* forbidden: a definite answer, not a blip */
    let failure: Error | undefined;
    try {
      await fetchLogged();
    } catch (err) {
      failure = err as Error;
    }
    expect(failure).to.be.an("error");
    expect(warnings).to.have.lengthOf(0); /* not degraded to a stale-serve warning */
  });

  it("serves the stale copy where the request cannot be signed in (401)", async () => {
    const warnings: Record<string, unknown>[] = [];
    const logging = new BuildCache(root, { log: (_diagnostic, params) => warnings.push(params) }, () => clock);
    const fetchLogged = (): Promise<string> =>
      toPromise(
        logging
          .getOrFetch(origin.url, "test:1", requestOf(origin.url, store), () => UNTRACKED, { immutable: false })
          .then(files => files.readFile("doc.txt"))
      );
    origin.respond(serve(200, { "cache-control": "max-age=300" }, "one"));
    await fetchLogged();
    clock += STALE;
    origin.respond(serve(401, {}));
    expect(await fetchLogged()).to.equal("one");
    expect(warnings).to.have.lengthOf(1);
  });

  it("serves the stale copy on a retry-later 4xx (429 rate-limited)", async () => {
    const warnings: Record<string, unknown>[] = [];
    const logging = new BuildCache(root, { log: (_diagnostic, params) => warnings.push(params) }, () => clock);
    const fetchLogged = (): Promise<string> =>
      toPromise(
        logging
          .getOrFetch(origin.url, "test:1", requestOf(origin.url, store), () => UNTRACKED, { immutable: false })
          .then(files => files.readFile("doc.txt"))
      );
    origin.respond(serve(200, { "cache-control": "max-age=300" }, "one"));
    await fetchLogged();
    clock += STALE;
    origin.respond(serve(429, {})); /* rate-limited: a transient try-later signal */
    expect(await fetchLogged()).to.equal("one");
    expect(warnings).to.have.lengthOf(1);
  });

  it("retries a fetch the origin answers as temporarily unavailable", async () => {
    let calls = 0;
    origin.respond((req, res) => serve(calls++ === 0 ? 503 : 200, {}, "one")(req, res));
    expect(await fetchDoc()).to.equal("one");
    expect(origin.requests).to.have.lengthOf(2);
  });

  it("retries a fetch whose body ended short of its content-length", async () => {
    origin.respond(serve(200, {}, "one"));
    let calls = 0;
    const truncatedOnce = (content: Readable): Computable<FileSet> =>
      readStream(content).then(body => {
        if (calls++ === 0) {
          throw Object.assign(new Error("Response body length does not match content-length header"), {
            code: "UND_ERR_RES_CONTENT_LENGTH_MISMATCH",
          });
        }
        return new FileSet(new Map([["doc.txt", MemoryFile.from(body.toString())]]));
      });
    const files = await toPromise(cache.getOrFetch(origin.url, "test:1", requestOf(origin.url, truncatedOnce), () => UNTRACKED));
    expect(await toPromise(files.readFile("doc.txt"))).to.equal("one");
    expect(origin.requests).to.have.lengthOf(2);
  });

  it("does not retry a fetch whose content failed", async () => {
    origin.respond(serve(200, {}, "one"));
    const reject = (content: Readable): Computable<FileSet> =>
      readStream(content).then(() => {
        throw new Error("invalid content");
      });
    let failure: Error | undefined;
    try {
      await toPromise(cache.getOrFetch(origin.url, "test:1", requestOf(origin.url, reject), () => UNTRACKED));
    } catch (err) {
      failure = err as Error;
    }
    expect(failure?.message).to.equal("invalid content");
    expect(origin.requests).to.have.lengthOf(1);
  });

  it("closes a response its content's processing failed without reading through", async () => {
    /* A body left open holds its request's slot and connection. */
    origin.respond((_req, res) => {
      res.writeHead(200);
      res.write(Buffer.alloc(4 * 1024 * 1024));
    });
    let body: Readable | undefined;
    const refuse = (content: Readable): Computable<FileSet> => {
      body = content;
      return Computable.reject(new Error("invalid content"));
    };
    let failure: Error | undefined;
    try {
      await toPromise(cache.getOrFetch(origin.url, "test:1", requestOf(origin.url, refuse), () => UNTRACKED));
    } catch (err) {
      failure = err as Error;
    }
    expect(failure?.message).to.equal("invalid content");
    await new Promise(resolve => setImmediate(resolve));
    expect(body?.destroyed).to.equal(true);
  });

  it("propagates a validation failure and keeps the previous entry standing", async () => {
    origin.respond(serve(200, { "cache-control": "max-age=300", etag: '"v1"' }, "one"));
    await fetchDoc({ immutable: false });
    clock += STALE;
    origin.respond(serve(200, { "cache-control": "max-age=300", etag: '"v2"' }, "two"));
    const reject = (content: Readable): Computable<FileSet> =>
      readStream(content).then(() => {
        throw new Error("invalid content");
      });
    let failure: Error | undefined;
    try {
      await toPromise(cache.getOrFetch(origin.url, "test:1", requestOf(origin.url, reject), () => UNTRACKED, { immutable: false }));
    } catch (err) {
      failure = err as Error;
    }
    expect(failure?.message).to.equal("invalid content");
    /* The previous entry survives: a later revalidation can still 304 onto it */
    origin.respond(serve(304, { "cache-control": "max-age=300" }));
    expect(await fetchDoc({ immutable: false })).to.equal("one");
  });

  it("forceRevalidate revalidates a still-fresh entry", async () => {
    origin.respond(serve(200, { "cache-control": "max-age=300", etag: '"v1"' }, "one"));
    await fetchDoc({ immutable: false });
    origin.respond(serve(304, { "cache-control": "max-age=300" }));
    expect(await fetchDoc({ immutable: false, forceRevalidate: true })).to.equal("one");
    expect(origin.requests).to.have.lengthOf(2);
    expect(origin.requests[1]["if-none-match"]).to.equal('"v1"');
  });

  it("keeps an entry whose origin declares no freshness fresh for the minimum, then revalidates it", async () => {
    origin.respond(serve(200, { etag: '"v1"' }, "one"));
    await fetchDoc({ immutable: false });
    clock += MINIMUM_FRESHNESS_MS - 1_000;
    expect(await fetchDoc({ immutable: false })).to.equal("one");
    expect(origin.requests).to.have.lengthOf(1);
    clock += 2_000;
    origin.respond(serve(304, { etag: '"v1"' }));
    expect(await fetchDoc({ immutable: false })).to.equal("one");
    expect(origin.requests).to.have.lengthOf(2);
    expect(origin.requests[1]["if-none-match"]).to.equal('"v1"');
  });

  it("keeps an entry for the minimum where its origin declares less", async () => {
    origin.respond(serve(200, { "cache-control": "no-cache", etag: '"v1"' }, "one"));
    await fetchDoc({ immutable: false });
    clock += MINIMUM_FRESHNESS_MS - 1_000;
    expect(await fetchDoc({ immutable: false })).to.equal("one");
    expect(origin.requests).to.have.lengthOf(1);
  });

  it("subtracts the response's Age from the declared lifetime (CDN edge-served copies)", async () => {
    /* Remaining freshness is max-age − Age, not a fresh max-age: 3 days less 1 day. */
    origin.respond(serve(200, { "cache-control": "max-age=259200", age: "86400", etag: '"v1"' }, "one"));
    await fetchDoc({ immutable: false });
    clock += 2 * MINIMUM_FRESHNESS_MS + 1_000; /* past the remaining 2 days, within a naive 3 */
    origin.respond(serve(304, { "cache-control": "max-age=259200" }));
    await fetchDoc({ immutable: false });
    expect(origin.requests).to.have.lengthOf(2);
  });

  it("honors an origin-declared lifetime longer than the minimum as given", async () => {
    origin.respond(serve(200, { "cache-control": "max-age=259200" }, "one"));
    await fetchDoc({ immutable: false });
    clock += 2.5 * MINIMUM_FRESHNESS_MS; /* deep into the declared 3 days */
    expect(await fetchDoc({ immutable: false })).to.equal("one");
    expect(origin.requests).to.have.lengthOf(1);
  });

  it("revalidates a fresh mutable entry once per run under refresh", async () => {
    origin.respond(serve(200, { "cache-control": "max-age=300", etag: '"v1"' }, "one"));
    await fetchDoc({ immutable: false });
    const refreshing = new BuildCache(root, NULL_LOG, () => clock, true);
    const fetchRefreshing = (): Promise<string> =>
      toPromise(
        refreshing
          .getOrFetch(origin.url, "test:1", requestOf(origin.url, store), () => UNTRACKED, { immutable: false })
          .then(files => files.readFile("doc.txt"))
      );
    origin.respond(serve(200, { "cache-control": "max-age=300", etag: '"v2"' }, "two"));
    expect(await fetchRefreshing()).to.equal("two");
    expect(origin.requests).to.have.lengthOf(2);
    expect(origin.requests[1]["if-none-match"]).to.equal('"v1"');
    /* Revalidated once: the next demand this run is served as it stands. */
    expect(await fetchRefreshing()).to.equal("two");
    expect(origin.requests).to.have.lengthOf(2);
  });

  it("revalidates a copy held with its digest by a HEAD, refreshing it where the digest is unchanged", async () => {
    const byDigest = { immutable: false, digestHeader: "Docker-Content-Digest" };
    origin.respond(serve(200, { "docker-content-digest": "sha256:aaa", etag: '"v1"' }, "one"));
    await fetchDoc(byDigest);
    clock += STALE;
    origin.respond(serve(200, { "docker-content-digest": "sha256:aaa" }));
    /* Read back from its manifest, so the digest is what was recorded. */
    cache = new BuildCache(root, NULL_LOG, () => clock);
    expect(await fetchDoc(byDigest)).to.equal("one");
    expect(origin.methods).to.deep.equal(["GET", "HEAD"]);
    expect(processed).to.deep.equal(["one"]);
    /* The HEAD restarted the copy's lifetime. */
    clock += MINIMUM_FRESHNESS_MS - 1_000;
    await fetchDoc(byDigest);
    expect(origin.methods).to.have.lengthOf(2);
  });

  it("fetches a copy held with its digest again where a HEAD states another", async () => {
    const byDigest = { immutable: false, digestHeader: "Docker-Content-Digest" };
    origin.respond(serve(200, { "docker-content-digest": "sha256:aaa" }, "one"));
    await fetchDoc(byDigest);
    clock += STALE;
    origin.respond(serve(200, { "docker-content-digest": "sha256:bbb" }, "two"));
    expect(await fetchDoc(byDigest)).to.equal("two");
    expect(origin.methods).to.deep.equal(["GET", "HEAD", "GET"]);
    /* The new copy carries the new digest. */
    clock += STALE;
    origin.respond(serve(200, { "docker-content-digest": "sha256:bbb" }));
    expect(await fetchDoc(byDigest)).to.equal("two");
    expect(origin.methods).to.deep.equal(["GET", "HEAD", "GET", "HEAD"]);
  });

  it("revalidates a copy whose response stated no digest with a conditional GET", async () => {
    const byDigest = { immutable: false, digestHeader: "Docker-Content-Digest" };
    origin.respond(serve(200, { etag: '"v1"' }, "one"));
    await fetchDoc(byDigest);
    clock += STALE;
    origin.respond(serve(304, { etag: '"v1"' }));
    expect(await fetchDoc(byDigest)).to.equal("one");
    expect(origin.methods).to.deep.equal(["GET", "GET"]);
    expect(origin.requests[1]["if-none-match"]).to.equal('"v1"');
  });

  it("leaves an immutable entry alone under refresh", async () => {
    origin.respond(serve(200, {}, "one"));
    await fetchDoc();
    const refreshing = new BuildCache(root, NULL_LOG, () => clock, true);
    const files = await toPromise(refreshing.getOrFetch(origin.url, "test:1", requestOf(origin.url, store), () => UNTRACKED));
    expect(await toPromise(files.readFile("doc.txt"))).to.equal("one");
    expect(origin.requests).to.have.lengthOf(1);
  });

  it("keys an entry by its cache key, making no request on a hit", async () => {
    origin.respond(serve(200, {}, "one"));
    const named = (request: () => Computable<IFetchRequest>): Promise<string> =>
      toPromise(cache.getOrFetch("pkg@1.0.0", "test:1", request, () => UNTRACKED).then(files => files.readFile("doc.txt")));
    expect(await named(requestOf(origin.url, store))).to.equal("one");
    expect(
      await named(() => {
        throw new Error("a hit makes no request");
      })
    ).to.equal("one");
    expect(origin.requests).to.have.lengthOf(1);
  });

  it("never mistakes a file named like the meta header for the header", async () => {
    /* A hostile/unlucky file name that textually mimics the `!meta` line must
     * round-trip as an ordinary file: file lines start with the content hash
     * (hex — no `!`), and only the first line is parsed as the header. */
    const trap = '!meta {"expires":0}';
    origin.respond(serve(200, { "cache-control": "max-age=300" }, "irrelevant"));
    const files = await toPromise(
      cache.getOrFetch(
        origin.url,
        "test:1",
        requestOf(origin.url, content =>
          readStream(content).then(
            () =>
              new FileSet(
                new Map([
                  [trap, MemoryFile.from("gotcha")],
                  ["doc.txt", MemoryFile.from("one")],
                ])
              )
          )
        ),
        () => UNTRACKED,
        { immutable: false }
      )
    );
    expect(await toPromise(files.readFile(trap))).to.equal("gotcha");
    /* Reopened (fresh parse from disk): the trap file survives as a file and
     * the entry still has its real freshness header (no refetch while fresh). */
    const reopened = new BuildCache(root, NULL_LOG, () => clock);
    const again = await toPromise(
      reopened.getOrFetch(
        origin.url,
        "test:1",
        () => {
          throw new Error("should not refetch");
        },
        () => UNTRACKED,
        { immutable: false }
      )
    );
    expect(await toPromise(again.readFile(trap))).to.equal("gotcha");
    expect(await toPromise(again.readFile("doc.txt"))).to.equal("one");
    expect(origin.requests).to.have.lengthOf(1);
  });

  it("records no freshness for an immutable fetch, and never refetches", async () => {
    /* Every manifest carries the header, because the file count is a property
     * of the document; what an immutable entry records there is no `expires`,
     * so the origin's declared lifetime cannot expire it. (The class stamp
     * rides every entry's header regardless — it is no freshness fact.) */
    origin.respond(serve(200, { "cache-control": "max-age=1" }, "one"));
    expect(await fetchDoc()).to.equal("one");
    const manifest = fs.readFileSync(path.join(root, "entries", hashString(`fetch:test:1 ${origin.url}`) + ".manifest"), "utf8");
    expect(manifest.split("\n")[0]).to.equal('!meta {"manifest":2,"entries":1,"class":"fetch"}');
    clock += 1_000_000_000; /* far past any origin-declared lifetime */
    expect(await fetchDoc()).to.equal("one");
    expect(origin.requests).to.have.lengthOf(1);
  });
});

describe("BuildCache secrets store", () => {
  let root: string;
  let clock: number;
  let fetched: number;

  /** A fetch answering `value` as version `version` of a secret, counting each time it is made. */
  const answer =
    (value: string, version = 1) =>
    (): Computable<ISecretRecord> => {
      fetched++;
      return Computable.resolve({ identity: `param:${version}`, secret: true, value: Buffer.from(value) });
    };
  const get = (cache: BuildCache, fetch: () => Computable<ISecretRecord>): Promise<string> =>
    toPromise(
      cache.getOrFetchSecret("param", "test:1", "ssm:param", fetch).then(record => `${record.identity}=${record.value.toString()}`)
    );

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "fabr-secrets-test-"));
    clock = 1_000_000;
    fetched = 0;
  });

  afterEach(() => {
    deleteTreeSync(root);
  });

  it("keeps a record for a day, readable by this user alone, then fetches it again", async () => {
    const cache = new BuildCache(root, NULL_LOG, () => clock);
    expect(await get(cache, answer("one"))).to.equal("param:1=one");
    /* Windows has no owner-only permission bits to read back. */
    if (process.platform !== "win32") {
      expect(fs.statSync(path.join(root, "secrets")).mode & 0o777).to.equal(0o700);
      const [record] = fs.readdirSync(path.join(root, "secrets"));
      expect(fs.statSync(path.join(root, "secrets", record)).mode & 0o777).to.equal(0o600);
    }
    /* Nothing of it is in the shared pools. */
    expect(fs.existsSync(path.join(root, "blob"))).to.equal(false);
    const later = new BuildCache(root, NULL_LOG, () => clock + MINIMUM_FRESHNESS_MS - 1_000);
    expect(await get(later, answer("two", 2))).to.equal("param:1=one");
    expect(fetched).to.equal(1);
    const stale = new BuildCache(root, NULL_LOG, () => clock + MINIMUM_FRESHNESS_MS + 1_000);
    expect(await get(stale, answer("two", 2))).to.equal("param:2=two");
    expect(fetched).to.equal(2);
  });

  it("never fetches an immutable record again once held, past its day or under refresh", async () => {
    const getImmutable = (cache: BuildCache, fetch: () => Computable<ISecretRecord>): Promise<string> =>
      toPromise(
        cache
          .getOrFetchSecret("param:1", "test:1", "ssm:param:1", fetch, true)
          .then(record => `${record.identity}=${record.value.toString()}`)
      );
    expect(await getImmutable(new BuildCache(root, NULL_LOG, () => clock), answer("one"))).to.equal("param:1=one");
    const later = new BuildCache(root, NULL_LOG, () => clock + 20 * MINIMUM_FRESHNESS_MS, true);
    expect(await getImmutable(later, answer("two", 2))).to.equal("param:1=one");
    expect(fetched).to.equal(1);
  });

  it("fetches a fresh record again once per run under refresh", async () => {
    await get(new BuildCache(root, NULL_LOG, () => clock), answer("one"));
    const refreshing = new BuildCache(root, NULL_LOG, () => clock, true);
    expect(await get(refreshing, answer("two", 2))).to.equal("param:2=two");
    expect(await get(refreshing, answer("three", 3))).to.equal("param:2=two");
    expect(fetched).to.equal(2);
  });

  it("serves the held record where fetching it fails transiently or cannot sign in, and not where it is refused", async () => {
    await get(new BuildCache(root, NULL_LOG, () => clock), answer("one"));
    const warnings: unknown[] = [];
    const stale = new BuildCache(root, { log: (_diag, data) => warnings.push(data) } as Log, () => clock + 2 * MINIMUM_FRESHNESS_MS);
    expect(await get(stale, () => Computable.reject(new HttpStatusError(503, "http://ssm")))).to.equal("param:1=one");
    expect(warnings).to.deep.equal([{ resource: "ssm:param", reason: "503 Service Unavailable: http://ssm" }]);
    const signedOut = new BuildCache(root, NULL_LOG, () => clock + 20 * MINIMUM_FRESHNESS_MS);
    const noCredential = new FabrError("cannot sign", new NoCredentialError("the SSO session has expired"));
    expect(await get(signedOut, () => Computable.reject(noCredential))).to.equal("param:1=one");
    const unauthorized = new BuildCache(root, NULL_LOG, () => clock + 20 * MINIMUM_FRESHNESS_MS);
    expect(await get(unauthorized, () => Computable.reject(new HttpStatusError(401, "http://ssm")))).to.equal("param:1=one");
    const refused = await toPromise(
      stale.getOrFetchSecret("param", "test:1", "ssm:param", () => Computable.reject(new Error("no such parameter")))
    ).catch((err: Error) => err.message);
    expect(refused).to.equal("no such parameter");
  });

  it("retries a fetch that fails transiently where no record is held, and not one that is refused", async () => {
    const cache = new BuildCache(root, NULL_LOG, () => clock);
    let calls = 0;
    const throttledOnce = (): Computable<ISecretRecord> =>
      calls++ === 0 ? Computable.reject(new HttpStatusError(429, "http://ssm")) : answer("one")();
    expect(await get(cache, throttledOnce)).to.equal("param:1=one");
    expect(calls).to.equal(2);
    let refusals = 0;
    const refused = await toPromise(
      cache.getOrFetchSecret("other", "test:1", "ssm:other", () => {
        refusals++;
        return Computable.reject(new Error("no such parameter"));
      })
    ).catch((err: Error) => err.message);
    expect(refused).to.equal("no such parameter");
    expect(refusals).to.equal(1);
  });

  it("keeps a record past its freshness", async () => {
    await get(new BuildCache(root, NULL_LOG, () => clock), answer("one"));
    const later = new BuildCache(root, NULL_LOG, () => clock + 2 * MINIMUM_FRESHNESS_MS + 1_000);
    await toPromise(later.maybeCollectGarbage());
    expect(fs.readdirSync(path.join(root, "secrets"))).to.have.length(1);
  });

  it("trims a record unused for 30 days", async () => {
    await get(new BuildCache(root, NULL_LOG, () => clock), answer("one"));
    const unused = new BuildCache(root, NULL_LOG, () => clock + 31 * MINIMUM_FRESHNESS_MS);
    await toPromise(unused.maybeCollectGarbage());
    expect(fs.readdirSync(path.join(root, "secrets"))).to.deep.equal([]);
  });

  it("refuses to store a secret in an entry or a tree", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    const secret = new FileSet(new Map([["ca.key", new SecretFile("@aws:ssm:/ca.key", "param:1", Buffer.from("key"))]]));
    const message = "'ca.key' is a secret (@aws:ssm:/ca.key), so it cannot be stored in the build cache";
    expect(await toPromise(cache.getOrCreate("secret entry", () => produced(secret))).catch((err: Error) => err.message)).to.equal(
      message
    );
    expect(await toPromise(cache.ensureTree(secret)).catch((err: Error) => err.message)).to.equal(message);
  });
});

/**
 * The work tree: every transient the cache writes (build-step work dirs, the
 * temps behind atomic writes, an interactive verb's staged install) lives under
 * `work/<host>-<pid>/`, owned by the process that made it. Naming them by owner
 * rather than by cache key is what makes them reclaimable — debris under a key
 * nothing rebuilds is never cleaned — and what keeps two fabr processes sharing
 * a cache out of each other's way.
 */
describe("BuildCache entries made with immutable: false", () => {
  let root: string;
  let clock: number;
  let made: number;

  /** Make the entry holding `value`, counting each time it is made. */
  const making = (value: string) => (): Computable<BuildResult> => {
    made++;
    return produced(new FileSet(new Map([["commit", MemoryFile.from(value)]])));
  };
  const get = (cache: BuildCache, create: () => Computable<BuildResult>, immutable = false): Promise<string> =>
    toPromise(
      cache
        .getOrCreate("memo:test:1 pointer", create, { immutable, resource: "tag v1" })
        .then(files => files.getFile("commit")!.readString())
    );

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "fabr-expiring-test-"));
    clock = 1_000_000;
    made = 0;
  });

  afterEach(() => {
    deleteTreeSync(root);
  });

  it("keeps an entry for a day, then makes it again", async () => {
    expect(await get(new BuildCache(root, NULL_LOG, () => clock), making("one"))).to.equal("one");
    const later = new BuildCache(root, NULL_LOG, () => clock + MINIMUM_FRESHNESS_MS - 1_000);
    expect(await get(later, making("two"))).to.equal("one");
    const stale = new BuildCache(root, NULL_LOG, () => clock + MINIMUM_FRESHNESS_MS + 1_000);
    expect(await get(stale, making("two"))).to.equal("two");
    expect(made).to.equal(2);
  });

  it("makes a fresh entry again once per run under refresh", async () => {
    await get(new BuildCache(root, NULL_LOG, () => clock), making("one"));
    const refreshing = new BuildCache(root, NULL_LOG, () => clock, true);
    expect(await get(refreshing, making("two"))).to.equal("two");
    expect(await get(refreshing, making("three"))).to.equal("two");
    expect(made).to.equal(2);
  });

  it("never makes an immutable entry again, past its day or under refresh", async () => {
    await get(new BuildCache(root, NULL_LOG, () => clock), making("one"), true);
    const later = new BuildCache(root, NULL_LOG, () => clock + 20 * MINIMUM_FRESHNESS_MS, true);
    expect(await get(later, making("two"), true)).to.equal("one");
    expect(made).to.equal(1);
  });

  it("serves the held entry where making it again fails transiently, and not where it is refused", async () => {
    await get(new BuildCache(root, NULL_LOG, () => clock), making("one"));
    const warnings: unknown[] = [];
    const stale = new BuildCache(root, { log: (_diag, data) => warnings.push(data) } as Log, () => clock + 2 * MINIMUM_FRESHNESS_MS);
    const unreachable = new FabrError("git ls-remote failed", Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" }));
    expect(await get(stale, () => Computable.reject(unreachable))).to.equal("one");
    expect(warnings).to.deep.equal([{ resource: "tag v1", reason: "git ls-remote failed" }]);
    const unavailable = new FabrError("git ls-remote failed", new HttpStatusError(503, "the remote"));
    expect(await get(stale, () => Computable.reject(unavailable)), "a status wrapped as a cause").to.equal("one");
    const refused = await get(stale, () => Computable.reject(new FabrError("no tag 'v1'"))).catch((err: Error) => err.message);
    expect(refused).to.equal("no tag 'v1'");
  });
});

describe("owner names", () => {
  it("names this process by host and pid, which is not reapable while it lives", () => {
    const owner = ownerName();
    expect(owner).to.match(new RegExp(`-${process.pid}$`));
    expect(isReapable(owner)).to.equal(false);
  });

  it("reaps a gone process of this host, never another host's", () => {
    const host = ownerName().replace(/-\d+$/, "");
    /* Pids are far below this on every platform fabr runs on. */
    expect(isReapable(`${host}-999999999`)).to.equal(true);
    expect(isReapable(`another_host-999999999`)).to.equal(false);
    expect(isReapable("not-an-owner")).to.equal(false);
  });
});

describe("BuildCache work tree", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "fabr-worktree-test-"));
  });

  afterEach(() => {
    deleteTreeSync(root);
  });

  /** A pid that certainly no longer exists: a process run to completion. */
  function deadPid(): number {
    const { pid } = spawnSync(process.execPath, ["-e", ""]);
    expect(pid).to.be.a("number");
    return pid!;
  }

  function seedOwner(owner: string): string {
    const dir = path.join(root, "work", owner);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "debris"), "x");
    return dir;
  }

  it("holds a kept work dir by slot, frees it on release, and leaves it to the next run", () => {
    const cache = new BuildCache(root, NULL_LOG);
    const first = cache.holdKeptWorkDir("k1");
    const second = cache.holdKeptWorkDir("k1");
    /* What is handed back is the slot's working directory, the tree pool's link
     * beside it and not in it. */
    expect(path.basename(first)).to.equal("work");
    expect(path.basename(path.dirname(first))).to.equal(`${hostPrefix()}@k1.0`);
    expect(path.basename(path.dirname(second))).to.equal(`${hostPrefix()}@k1.1`);
    expect(fs.readlinkSync(path.join(path.dirname(first), ".fabr-tree"))).to.equal(cache.treePath);
    expect(fs.readdirSync(first)).to.deep.equal([]);
    fs.writeFileSync(path.join(first, "kept.txt"), "x");
    cache.releaseKeptWorkDir(first);
    expect(fs.existsSync(`${path.dirname(first)}.hold`), "the hold is dropped").to.equal(false);
    /* A later process reclaims its work tree and takes the free slot, contents and all. */
    const later = new BuildCache(root, NULL_LOG);
    expect(later.holdKeptWorkDir("k1")).to.equal(first);
    expect(fs.readFileSync(path.join(first, "kept.txt"), "utf8")).to.equal("x");
    later.releaseKeptWorkDir(first);
    cache.releaseKeptWorkDir(second);
  });

  it("takes a kept work dir whose holder has died, and passes one a live process holds", () => {
    const cache = new BuildCache(root, NULL_LOG);
    const work = path.join(root, "work");
    fs.mkdirSync(work, { recursive: true });
    fs.writeFileSync(path.join(work, `${hostPrefix()}@k2.0.hold`), String(process.ppid));
    fs.writeFileSync(path.join(work, `${hostPrefix()}@k2.1.hold`), String(deadPid()));
    const dir = cache.holdKeptWorkDir("k2");
    expect(path.basename(path.dirname(dir))).to.equal(`${hostPrefix()}@k2.1`);
    expect(fs.readFileSync(`${path.dirname(dir)}.hold`, "utf8")).to.equal(String(process.pid));
    /* The dead holder's hold went into this process's own work tree, not beside the slot. */
    expect(
      fs
        .readdirSync(work)
        .filter(name => name.includes(".hold"))
        .sort()
    ).to.deep.equal([`${hostPrefix()}@k2.0.hold`, `${hostPrefix()}@k2.1.hold`]);
    expect(fs.readdirSync(path.join(work, `${hostPrefix()}-${process.pid}`)).some(name => name.startsWith("hold-"))).to.equal(true);
    cache.releaseKeptWorkDir(dir);
  });

  it("clears a kept slot laid out with no working directory, and its record", () => {
    const cache = new BuildCache(root, NULL_LOG);
    const slot = path.join(root, "work", `${hostPrefix()}@k4.0`);
    fs.mkdirSync(slot, { recursive: true });
    fs.writeFileSync(path.join(slot, "index.js"), "x");
    fs.writeFileSync(`${slot}.record`, "x");
    const dir = cache.holdKeptWorkDir("k4");
    expect(dir).to.equal(path.join(slot, "work"));
    expect(fs.readdirSync(slot).sort()).to.deep.equal([".fabr-tree", "work"]);
    expect(fs.existsSync(`${slot}.record`)).to.equal(false);
    cache.releaseKeptWorkDir(dir);
  });

  it("relinks a kept slot's tree pool link that names another pool", () => {
    const cache = new BuildCache(root, NULL_LOG);
    const slot = path.join(root, "work", `${hostPrefix()}@k5.0`);
    fs.mkdirSync(path.join(slot, "work"), { recursive: true });
    fs.symlinkSync(path.join(root, "elsewhere", "trees"), path.join(slot, ".fabr-tree"));
    const dir = cache.holdKeptWorkDir("k5");
    expect(dir).to.equal(path.join(slot, "work"));
    expect(fs.readlinkSync(path.join(slot, ".fabr-tree"))).to.equal(cache.treePath);
    cache.releaseKeptWorkDir(dir);
  });

  it("records what a kept work dir holds, and reads an unrecorded one as unknown", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    const dir = cache.holdKeptWorkDir("k3");
    expect(await toPromise(cache.keptWorkDirRecord(dir))).to.equal(undefined);
    const files = new FileSet(new Map([["a.txt", MemoryFile.from("a")]]));
    await toPromise(cache.recordKeptWorkDir(dir, files));
    expect((await toPromise(cache.keptWorkDirRecord(dir)))?.toManifest()).to.equal(files.toManifest());
    await toPromise(cache.recordKeptWorkDir(dir, undefined));
    expect(await toPromise(cache.keptWorkDirRecord(dir))).to.equal(undefined);
    cache.releaseKeptWorkDir(dir);
  });

  it("hands out work dirs inside this process's own tree", () => {
    const cache = new BuildCache(root, NULL_LOG);
    const dir = cache.createWorkDir("run-");
    expect(path.dirname(dir)).to.equal(path.join(root, "work", `${hostPrefix()}-${process.pid}`));
    expect(path.basename(dir).startsWith("run-")).to.equal(true);
    expect(fs.existsSync(dir)).to.equal(true);
    cache.releaseWorkDir(dir);
    expect(fs.existsSync(dir)).to.equal(false);
  });

  it("reclaims a dead process's tree but leaves a live one alone", () => {
    const host = hostPrefix();
    const dead = seedOwner(`${host}-${deadPid()}`);
    /* Our own parent: alive, and not us — so it must survive untouched. */
    const live = seedOwner(`${host}-${process.ppid}`);
    new BuildCache(root, NULL_LOG);
    expect(fs.existsSync(dead), "a dead owner's tree is reaped").to.equal(false);
    expect(fs.existsSync(live), "a live owner's tree is untouched").to.equal(true);
  });

  it("leaves another host's tree alone, whatever its pid says", () => {
    /* Pids from elsewhere mean nothing here — that tree is its own owner's to
     * reap (a cache on shared storage). */
    const foreign = seedOwner(`otherhost-${deadPid()}`);
    new BuildCache(root, NULL_LOG);
    expect(fs.existsSync(foreign)).to.equal(true);
  });

  it("reclaims its own tree on startup, debris and all", () => {
    /* The pid-reuse case: inheriting a dead fabr's pid means inheriting its
     * debris, which is ours to clean. */
    const own = seedOwner(`${hostPrefix()}-${process.pid}`);
    new BuildCache(root, NULL_LOG);
    expect(fs.existsSync(path.join(own, "debris"))).to.equal(false);
    expect(fs.existsSync(own), "and the tree itself is ready to use").to.equal(true);
  });
});

describe("BuildCache.ensureTree (the tree pool)", () => {
  let root: string;

  beforeEach(() => {
    /* A real temp dir of its own, like every other cache test: a tree's files
     * are hardlinks out of the blob pool, so both must sit on one filesystem
     * (and a cache pointed at the repo would leak blobs into it). */
    root = fs.mkdtempSync(path.join(os.tmpdir(), "fabr-treepool-test-"));
  });

  afterEach(() => {
    deleteTreeSync(root);
  });

  /**
   * What the tree pool holds, absent counting as empty.
   *
   * The pool directory is created by the first publish, and `fs.mkdir` runs
   * its syscall on the thread pool — so whether it exists yet when a
   * synchronous read runs is not determined by anything the caller can
   * observe. Both answers mean the same thing here: nothing published.
   */
  function poolEntries(): string[] {
    try {
      return fs.readdirSync(path.join(root, "tree"));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
      return [];
    }
  }

  /** A FileSet of in-memory files, `name -> content`. */
  function fileset(files: Record<string, string>): FileSet {
    return new FileSet(new Map(Object.entries(files).map(([name, content]) => [name, MemoryFile.from(content)])));
  }

  it("names an entry by the manifest hash of what it holds", async () => {
    /* The invariant the signature enforces: `tree/<H>` IS the materialization
     * of the FileSet whose manifest hashes to H, so a tree is verifiable by
     * re-manifesting it and no caller can name one wrongly. */
    const cache = new BuildCache(root, NULL_LOG);
    const files = fileset({ "node_modules/a/index.js": "a" });
    const entry = await toPromise(cache.ensureTree(files));
    expect(entry).to.equal(path.join(root, "tree", files.toManifestHash()));
    expect(fs.readFileSync(path.join(entry, "node_modules/a/index.js"), "utf8")).to.equal("a");

    /* An equal FileSet is the same entry, served without rebuilding. */
    expect(await toPromise(cache.ensureTree(fileset({ "node_modules/a/index.js": "a" })))).to.equal(entry);
    expect(poolEntries()).to.deep.equal([files.toManifestHash()]);
  });

  it("makes a placed tree's directories read-only, so nothing can add to it, and removes it all the same", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    const entry = await toPromise(cache.ensureTree(new FileSet(new Map<string, IFile>([["lib/a.js", MemoryFile.from("x")]]))));
    /* Windows has no read-only directories: a directory's mode bits restrict nothing there. */
    if (process.platform !== "win32") {
      for (const dir of [entry, path.join(entry, "lib")]) {
        expect(fs.statSync(dir).mode & 0o222, dir).to.equal(0);
      }
      expect(() => fs.writeFileSync(path.join(entry, "lib", "cache.json"), "{}")).to.throw();
    }
    deleteTreeSync(entry);
    expect(fs.existsSync(entry)).to.equal(false);
    /* The asynchronous removal the trim makes, likewise. */
    const again = await toPromise(cache.ensureTree(new FileSet(new Map<string, IFile>([["lib/b.js", MemoryFile.from("y")]]))));
    await toPromise(deleteTree(again));
    expect(fs.existsSync(again)).to.equal(false);
  });

  it("purges the whole cache, and refuses while another live fabr process uses it", () => {
    new BuildCache(root, NULL_LOG);
    /* This process's own work tree counts: purging is for when no fabr runs. */
    expect(purgeCache(root)).to.have.length(1);
    expect(fs.existsSync(root)).to.equal(true);
    const work = path.join(root, "work");
    for (const owner of fs.readdirSync(work)) {
      deleteTreeSync(path.join(work, owner));
    }
    expect(purgeCache(root)).to.deep.equal([]);
    expect(fs.existsSync(root)).to.equal(false);
  });

  it("refuses to purge while another live process holds a work tree", () => {
    new BuildCache(root, NULL_LOG);
    const work = path.join(root, "work");
    const own = fs.readdirSync(work);
    /* This test's parent is alive, as another fabr on this host would be. */
    const other = own[0].replace(/-\d+$/, `-${process.ppid}`);
    for (const owner of own) {
      deleteTreeSync(path.join(work, owner));
    }
    fs.mkdirSync(path.join(work, other));
    expect(purgeCache(root)).to.deep.equal([other]);
    expect(fs.existsSync(root)).to.equal(true);
    /* Forced, it removes the cache anyway, naming the process using it. */
    expect(purgeCache(root, true)).to.deep.equal([other]);
    expect(fs.existsSync(root)).to.equal(false);
  });

  it("holds a tree's files as read-only hardlinks into the blob pool", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    const stored = await toPromise(
      cache.getOrCreate("a tool", () =>
        produced(new FileSet(new Map([["bin/tool", new MemoryFile(Buffer.from("#!/bin/sh\n"), 0o755)]])))
      )
    );
    const pooled = (await toPromise(stored.get("bin/tool")))!;
    const entry = await toPromise(
      cache.ensureTree(
        new FileSet(
          new Map<string, IFile>([
            ["bin/tool", pooled],
            ["lib/generated.js", MemoryFile.from("x")],
          ])
        )
      )
    );

    /* One inode, shared with the blob pool — so a tree costs links, never bytes —
     * and read-only, so nothing staged from it can write through. */
    const file = path.join(entry, "bin/tool");
    expect(fs.statSync(file).ino).to.equal(fs.statSync(path.join(root, "blob", hashString("#!/bin/sh\n"))).ino);
    expect(fs.statSync(file).mode & 0o222).to.equal(0);
    /* NTFS has no exec bit to read back. */
    if (process.platform !== "win32") {
      expect(fs.statSync(file).mode & 0o777).to.equal(0o555);
    }

    /* Generated content interns on its way through, so the tree is a hardlink
     * farm all the way down: an in-memory file gains its blob here, and the
     * staged file is a link to it (two names, one inode) rather than a copy. */
    const generated = fs.statSync(path.join(entry, "lib/generated.js"));
    expect(generated.ino).to.equal(fs.statSync(path.join(root, "blob", hashString("x"))).ino);
    expect(generated.nlink).to.equal(2);
    expect(generated.mode & 0o777).to.equal(0o444);
  });

  it("is an accelerator only: deleting a tree rematerializes it identically", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    const files = fileset({ "node_modules/a/index.js": "a" });
    const entry = await toPromise(cache.ensureTree(files));
    deleteTreeSync(entry);
    /* Same files, same name — the identity is derived, not remembered. */
    expect(await toPromise(cache.ensureTree(files))).to.equal(entry);
    expect(fs.readFileSync(path.join(entry, "node_modules/a/index.js"), "utf8")).to.equal("a");
  });

  it("holds a delivered package's own symlinks, and drops one that escapes it", async () => {
    /* What a tarball can carry, and the only link kind a tree holds now: an
     * in-package relative symlink. It is staged like any other file, under the
     * same containment rule the rest of staging applies. */
    const cache = new BuildCache(root, NULL_LOG);
    const entry = await toPromise(
      cache.ensureTree(
        new FileSet(
          new Map<string, import("./FileSet").IFile>([
            ["lib/real.js", MemoryFile.from("x")],
            ["lib/alias.js", new SymlinkFile("real.js")],
            ["escape.js", new SymlinkFile("../../../etc/passwd")],
          ])
        )
      )
    );
    expect(fs.readlinkSync(path.join(entry, "lib/alias.js"))).to.equal("real.js");
    expect(fs.readFileSync(path.join(entry, "lib/alias.js"), "utf8")).to.equal("x");
    expect(fs.existsSync(path.join(entry, "escape.js"))).to.equal(false);
  });

  it("builds in the work tree, so the pool only ever holds complete trees", async () => {
    /* Nothing partial is ever visible under `tree/` — which is what lets a
     * scan of it (the GC, an fsck) trust every directory it sees, with no
     * skip-the-temps convention to know about. The temp is a work dir like any
     * other, so its cleanup rides the work tree's exit hook and startup sweep. */
    const cache = new BuildCache(root, NULL_LOG);
    const files = fileset({ "index.js": "x" });
    const materializing = cache.ensureTree(files);
    /* Synchronously after the call: the temp exists (createWorkDir is sync)
     * while the writes are still in flight. */
    const workDirs = fs.readdirSync(path.join(root, "work")).flatMap(owner => fs.readdirSync(path.join(root, "work", owner)));
    expect(workDirs.filter(name => name.startsWith("tree-"))).to.have.lengthOf(1);
    expect(poolEntries()).to.deep.equal([]);

    const entry = await toPromise(materializing);
    /* And afterwards the pool holds exactly the finished tree, the work dir
     * having been consumed by the publish. */
    expect(poolEntries()).to.deep.equal([files.toManifestHash()]);
    expect(fs.readFileSync(path.join(entry, "index.js"), "utf8")).to.equal("x");
  });

  it("yields to the winner of a concurrent race for the same tree", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    /* Another process publishes the entry while this one is still writing its
     * temp: the rename then fails, the temp is discarded, and the winner's
     * directory — the same content by name — is what everyone uses. The
     * injection lands after the call because the writes are async; whichever
     * branch it reaches (rename-loses, or the fast path if it beat the temp),
     * what is asserted is the same guarantee — a published entry is never
     * replaced and nothing is left behind. */
    const files = fileset({ "loser.txt": "ours" });
    const published = path.join(root, "tree", files.toManifestHash());
    const materializing = cache.ensureTree(files);
    fs.mkdirSync(published, { recursive: true });
    fs.writeFileSync(path.join(published, "winner.txt"), "theirs");

    const entry = await toPromise(materializing);
    expect(entry).to.equal(published);
    expect(fs.readFileSync(path.join(entry, "winner.txt"), "utf8")).to.equal("theirs");
    expect(fs.existsSync(path.join(entry, "loser.txt"))).to.equal(false);
    /* Nothing left behind: the discarded temp is gone. */
    expect(poolEntries()).to.deep.equal([files.toManifestHash()]);
  });

  it("refuses a file that lives outside the cache, rather than taking it either way", () => {
    /* The only two ways to take one are both wrong: a rename evicts a file its
     * owner still expects, and re-reading its bytes stores them under the hash
     * recorded earlier — poisoning a blob if the path has drifted. */
    const cache = new BuildCache(root, NULL_LOG);
    const elsewhere = path.join(root, "mine.txt");
    fs.writeFileSync(elsewhere, "held by someone else");
    const held = new FSFile(
      path.join(root, "mine.txt"),
      "mine.txt",
      fs.statSync(elsewhere),
      hashString("held by someone else"),
      "text/plain"
    );
    /* Synchronously, at the call: this is a broken delivery contract rather
     * than a build failure, so it fails where the mistake is instead of riding
     * a chain. */
    expect(() => cache.ensureTree(new FileSet(new Map([["lib/held.txt", held]])))).to.throw(
      /cannot materialize the tree .* from 'lib\/held\.txt', which lives outside the cache/
    );
    /* And it is refused BEFORE anything exists to clean up. */
    expect(fs.existsSync(elsewhere), "the file is left where its owner put it").to.equal(true);
    expect(poolEntries()).to.deep.equal([]);
  });

  it("leaves no entry (and no debris) when the files fail to materialize", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    const broken = new FileSet(
      new Map([
        ["a.txt", MemoryFile.from("x")],
        ["a.txt/b.txt", MemoryFile.from("y")],
      ])
    );
    let error: Error | undefined;
    await toPromise(cache.ensureTree(broken)).catch((err: Error) => (error = err));
    expect(error).to.not.equal(undefined);
    expect(fs.existsSync(path.join(root, "tree", broken.toManifestHash()))).to.equal(false);
    expect(poolEntries()).to.deep.equal([]);
  });

  it("joins an in-flight materialization rather than racing itself", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    /* The second demand gets the FIRST one's attempt — the same node, not an
     * equal answer — which is what keeps two concurrent consumers of one
     * package from both writing it. */
    const first = cache.ensureTree(fileset({ "index.js": "x" }));
    const second = cache.ensureTree(fileset({ "index.js": "x" }));
    expect(second).to.equal(first);
    expect(await toPromise(second)).to.equal(await toPromise(first));
    expect(poolEntries()).to.have.lengthOf(1);
  });
});

/**
 * The garbage collector: expire → mark → sweep over every store, gated by the
 * daily stamp and the sole-live-fabr rule. Every test
 * builds with one instance, ages files with utimes, and collects with a FRESH
 * instance — mirroring the real shape, where the entries a pass reclaims were
 * written by earlier sessions (a session's own entries ride its served set and
 * are always young or freshly touched).
 */
describe("BuildCache garbage collection", () => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "fabr-gc-test-"));
  });

  afterEach(() => {
    deleteTreeSync(root);
  });

  /** Backdate a path's mtime, making it eligible for the age windows. */
  function age(target: string, days: number): void {
    const when = new Date(Date.now() - days * DAY_MS);
    fs.utimesSync(target, when, when);
  }

  function manifestOf(key: string): string {
    return path.join(root, "entries", hashString(key) + ".manifest");
  }

  function blobOf(hash: string): string {
    return path.join(root, "blob", hash);
  }

  /** Build one entry and return the blob path behind its single file. */
  async function makeEntry(cache: BuildCache, key: string, content: string): Promise<string> {
    const files = await toPromise(
      cache.getOrCreate(key, () => produced(new FileSet(new Map([["out.txt", MemoryFile.from(content)]]))))
    );
    const file = await toPromise(files.get("out.txt"));
    return file!.getAbsPath()!;
  }

  /** Collect on a fresh instance, clearing the daily stamp first so each call
   * genuinely runs (the stamp's own behavior has its own test). */
  async function runGC(options?: import("./BuildCache").ICollectOptions): Promise<void> {
    fs.rmSync(path.join(root, "gc", "last"), { force: true });
    await toPromise(new BuildCache(root, NULL_LOG).maybeCollectGarbage(options));
  }

  async function eventually(check: () => boolean, what: string): Promise<void> {
    const deadline = Date.now() + 2000;
    while (!check()) {
      if (Date.now() > deadline) {
        throw new Error(`timed out waiting for ${what}`);
      }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }

  it("expires a kept work dir nobody holds once unused, keeping a held one", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    const idle = cache.holdKeptWorkDir("gc");
    const held = cache.holdKeptWorkDir("gc");
    await toPromise(cache.recordKeptWorkDir(idle, new FileSet(new Map([["a.txt", MemoryFile.from("a")]]))));
    cache.releaseKeptWorkDir(idle);
    const [idleSlot, heldSlot] = [path.dirname(idle), path.dirname(held)];
    age(idleSlot, 40);
    age(heldSlot, 40);
    await runGC();
    expect(fs.existsSync(idleSlot), "the idle slot").to.equal(false);
    expect(fs.existsSync(`${idleSlot}.record`), "its record").to.equal(false);
    expect(fs.existsSync(held), "the held slot").to.equal(true);
    cache.releaseKeptWorkDir(held);
  });

  it("expires an unused entry and sweeps its blobs, keeping recent ones", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    const oldBlob = await makeEntry(cache, "rule:old:1", "old content");
    const newBlob = await makeEntry(cache, "rule:new:1", "new content");
    age(manifestOf("rule:old:1"), 40);
    age(oldBlob, 40);
    await runGC();
    expect(fs.existsSync(manifestOf("rule:old:1")), "expired manifest").to.equal(false);
    expect(fs.existsSync(oldBlob), "its orphaned blob").to.equal(false);
    expect(fs.existsSync(manifestOf("rule:new:1")), "recent manifest").to.equal(true);
    expect(fs.existsSync(newBlob), "recent blob").to.equal(true);
  });

  it("never sweeps a blob a surviving manifest still references", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    /* Same content, two entries: one shared blob. */
    const blob = await makeEntry(cache, "rule:one:1", "shared");
    await makeEntry(cache, "rule:two:1", "shared");
    age(manifestOf("rule:one:1"), 40);
    age(blob, 40);
    await runGC();
    expect(fs.existsSync(manifestOf("rule:one:1"))).to.equal(false);
    expect(fs.existsSync(manifestOf("rule:two:1"))).to.equal(true);
    expect(fs.existsSync(blob), "the survivor's blob, however old").to.equal(true);
  });

  it("roots source-snapshot blobs through the sources index", async () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "fabr-gc-proj-"));
    try {
      fs.writeFileSync(path.join(project, "PROJECT.fabr"), "");
      const cache = new BuildCache(root, NULL_LOG);
      const hash = hashString("const x = 1;\n");
      await toPromise(cache.ensureBlob(hash, Buffer.from("const x = 1;\n")));
      const row: ISourceIndexRow = { name: "x.ts", hash, size: 13, mtimeMs: 0, mime: "text/plain", verified: true };
      expect(await toPromise(cache.writeSourceIndex(project, new Map([["x.ts", row]])))).to.equal(true);
      age(blobOf(hash), 40);
      await runGC();
      expect(fs.existsSync(blobOf(hash)), "an index-rooted source blob").to.equal(true);
      /* Without the record (the degradation tier) the same blob rides the age
       * threshold alone. */
      deleteTreeSync(path.join(root, "projects"));
      await runGC();
      expect(fs.existsSync(blobOf(hash))).to.equal(false);
    } finally {
      deleteTreeSync(project);
    }
  });

  it("spares young unmarked blobs — the grace window's amnesty", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    const hash = hashString("crash debris");
    await toPromise(cache.ensureBlob(hash, Buffer.from("crash debris")));
    await runGC();
    expect(fs.existsSync(blobOf(hash))).to.equal(true);
  });

  it("deletes a manifest referencing a missing blob at mark (self-heal)", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    const blob = await makeEntry(cache, "rule:torn:1", "torn entry");
    fs.rmSync(blob, { force: true });
    await runGC();
    expect(fs.existsSync(manifestOf("rule:torn:1"))).to.equal(false);
  });

  it("deletes an unparseable manifest at mark", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    await makeEntry(cache, "rule:broken:1", "broken entry");
    fs.chmodSync(manifestOf("rule:broken:1"), 0o644);
    fs.writeFileSync(manifestOf("rule:broken:1"), "not a manifest at all\n");
    await runGC();
    expect(fs.existsSync(manifestOf("rule:broken:1"))).to.equal(false);
  });

  it("leaves unknown root-level names alone, however old", async () => {
    /* Another fabr version's store, or — under a misconfigured/shared
     * FABR_CACHE_DIR — data that isn't fabr's at all. Never this layout's to
     * delete. */
    fs.mkdirSync(path.join(root, "otherstore"));
    fs.writeFileSync(path.join(root, "otherstore", "data"), "x");
    fs.writeFileSync(path.join(root, "loosefile"), "x");
    age(path.join(root, "otherstore"), 60);
    age(path.join(root, "otherstore", "data"), 60);
    age(path.join(root, "loosefile"), 60);
    await runGC();
    expect(fs.existsSync(path.join(root, "otherstore", "data")), "an aged unrecognized store survives").to.equal(true);
    expect(fs.existsSync(path.join(root, "loosefile")), "an aged unrecognized file survives").to.equal(true);
  });

  it("expires stale incremental records, deps records and trees", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    const tree = await toPromise(cache.ensureTree(new FileSet(new Map([["a.js", MemoryFile.from("x")]]))));
    fs.mkdirSync(path.join(root, "incremental", "tk"), { recursive: true });
    fs.writeFileSync(path.join(root, "incremental", "tk", "inputs"), "rows");
    fs.mkdirSync(path.join(root, "deps", "anchor"), { recursive: true });
    fs.writeFileSync(path.join(root, "deps", "anchor", "record"), "rows");
    age(tree, 40);
    age(path.join(root, "incremental", "tk"), 40);
    age(path.join(root, "deps", "anchor", "record"), 40);
    await runGC();
    expect(fs.existsSync(tree)).to.equal(false);
    expect(fs.existsSync(path.join(root, "incremental", "tk"))).to.equal(false);
    expect(fs.existsSync(path.join(root, "deps", "anchor")), "a then-empty anchor dir goes too").to.equal(false);
  });

  it("defers while another live fabr holds the store, without stamping", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    const blob = await makeEntry(cache, "rule:held:1", "held");
    age(manifestOf("rule:held:1"), 40);
    age(blob, 40);
    /* Our own parent: alive, and not us. */
    fs.mkdirSync(path.join(root, "work", `${hostPrefix()}-${process.ppid}`), { recursive: true });
    await runGC();
    expect(fs.existsSync(manifestOf("rule:held:1")), "nothing deleted under a live sibling").to.equal(true);
    expect(fs.existsSync(path.join(root, "gc", "last")), "a deferral must not silence the retry").to.equal(false);
  });

  it("defers to in-flight store work, without stamping", async () => {
    /* The quiescence rule: a pass never runs beside a store writer — here an
     * entry attempt held open, the shape a superseded straggler has (it stays
     * inflight until it commits). Work never waits on housekeeping; the pass
     * yields and, unstamped, retries at the next trigger. */
    const cache = new BuildCache(root, NULL_LOG);
    const blob = await makeEntry(cache, "rule:quiet:1", "quiet");
    age(manifestOf("rule:quiet:1"), 40);
    age(blob, 40);
    let release: (() => void) | undefined;
    const attempt = cache.getOrCreate("rule:open:1", () =>
      Computable.from<BuildResult>(resolve => {
        release = () => resolve({ result: new FileSet(new Map([["out.txt", MemoryFile.from("open")]])) });
      })
    );
    fs.rmSync(path.join(root, "gc", "last"), { force: true });
    await toPromise(cache.maybeCollectGarbage());
    expect(fs.existsSync(manifestOf("rule:quiet:1")), "nothing deleted beside in-flight work").to.equal(true);
    expect(fs.existsSync(blob)).to.equal(true);
    expect(fs.existsSync(path.join(root, "gc", "last")), "a deferral must not silence the retry").to.equal(false);

    /* The attempt's create runs behind the miss probe; wait for it before
     * settling the attempt. */
    await eventually(() => release !== undefined, "the attempt's create to run");
    release!();
    await toPromise(attempt);
    /* Quiescent again, the pass runs — on a fresh instance, as every collect
     * test: this session's own commits ride the served set, whose replay
     * would freshen the artificially aged manifest right back. */
    await runGC();
    expect(fs.existsSync(manifestOf("rule:quiet:1")), "quiescent again, the pass runs").to.equal(false);
    expect(fs.existsSync(blob)).to.equal(false);
  });

  it("collects at most once per interval — the gc/last stamp", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    const blob = await makeEntry(cache, "rule:stamped:1", "stamped");
    await runGC();
    expect(fs.existsSync(path.join(root, "gc", "last"))).to.equal(true);
    age(manifestOf("rule:stamped:1"), 40);
    age(blob, 40);
    /* Stamp in place: a second pass is not due, so nothing happens. */
    await toPromise(new BuildCache(root, NULL_LOG).maybeCollectGarbage());
    expect(fs.existsSync(manifestOf("rule:stamped:1"))).to.equal(true);
    /* Stamp cleared ("run it now" is deleting gc/last): the pass runs. */
    await runGC();
    expect(fs.existsSync(manifestOf("rule:stamped:1"))).to.equal(false);
  });

  it("is preempted outright by shouldAbort", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    const blob = await makeEntry(cache, "rule:racing:1", "racing");
    age(manifestOf("rule:racing:1"), 40);
    age(blob, 40);
    await runGC({ shouldAbort: () => true });
    expect(fs.existsSync(manifestOf("rule:racing:1"))).to.equal(true);
    expect(fs.existsSync(blob)).to.equal(true);
  });

  it("clears a dead collector's marker at construction", () => {
    const dead = spawnSync(process.execPath, ["-e", ""]).pid!;
    const marker = path.join(root, "gc", `running-${hostPrefix()}-${dead}`);
    fs.mkdirSync(path.join(root, "gc"), { recursive: true });
    fs.writeFileSync(marker, "");
    new BuildCache(root, NULL_LOG);
    expect(fs.existsSync(marker)).to.equal(false);
  });

  it("stamps the entry's class into the manifest header", async () => {
    const cache = new BuildCache(root, NULL_LOG);
    await makeEntry(cache, "rule:classy:1", "classy");
    const header = fs.readFileSync(manifestOf("rule:classy:1"), "utf8").split("\n")[0];
    expect(header).to.contain('"class":"rule"');
  });

  it("refreshes a hit entry's manifest mtime — the throttled touch", async () => {
    await makeEntry(new BuildCache(root, NULL_LOG), "rule:touched:1", "touched");
    const manifest = manifestOf("rule:touched:1");
    const stale = new Date(Date.now() - 2 * 60 * 60 * 1000);
    fs.utimesSync(manifest, stale, stale);
    const reopened = new BuildCache(root, NULL_LOG);
    await toPromise(
      reopened.getOrCreate("rule:touched:1", () => {
        throw new Error("must hit");
      })
    );
    /* The touch is fire-and-forget, so give it a beat. */
    await eventually(() => Date.now() - fs.statSync(manifest).mtimeMs < 60 * 1000, "the manifest touch");
  });
});
