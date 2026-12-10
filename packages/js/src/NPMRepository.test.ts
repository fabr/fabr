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

import * as crypto from "node:crypto";
import * as http from "node:http";
import * as zlib from "node:zlib";
import { Readable } from "node:stream";
import { AddressInfo } from "node:net";
import { expect } from "chai";
import {
  BUILD_OPERATION,
  BuildCache,
  collectLists,
  Computable,
  conflictError,
  dependenciesOn,
  ExecutionContext,
  explainResolutionPath,
  FILES_OPERATION,
  FileSet,
  PublishMember,
  FileSetRef,
  helpOf,
  HttpStatusError,
  IFetchRequest,
  IFile,
  INamespaceMatch,
  IncompleteRef,
  IRequirementEdge,
  IResolutionOrigin,
  LogFormatter,
  LogLevel,
  MemoryFile,
  MVSResolution,
  Name,
  Namespace,
  PackageFileSet,
  PackageIdentity,
  parseName,
  parseRouteKey,
  parseVersion,
  Reference,
  RefSource,
  RepositoryGroup,
  RepositoryPublishRef,
  Requirement,
  RequirementResolutionError,
  ResolutionContext,
  ResolutionOptions,
  ResolutionWalkError,
  ResolvableRef,
  ROOT_REQUIRER,
  SecureString,
  Selected,
  SemverConstraint,
  SemverVersion,
  SILENT_REPORT,
  SymlinkFile,
  TarExtract,
  TARGET,
  TargetContext,
  vendPackageRef,
  versionToString,
} from "@fabr-build/core";
import { NPMRepository } from "./NPMRepository";
import { NO_PACKAGE_EXTENSIONS, PackageExtensions, toPackageExtensions } from "./PackageExtensions";
import { assembleNodeModules } from "./NodeModules";
import {
  matchesTargetPlatform,
  NPM_FORMAT,
  parseMetadataResponse,
  platformGateAdmits,
  splitNpmReference,
  unsupportedPlatformReason,
} from "./NPMProtocol";

/** Look `name` up in `repo` as a reference written after the repository's name is: its entry, the rest of the name projected over it. */
function lookUp(repo: Namespace, name: Name): Reference {
  const [{ ref, rest, retainedPrefix }] = repo.getPrefixMatches(name) as INamespaceMatch[];
  return rest.isEmpty() ? ref : ref.find(rest, retainedPrefix);
}

/** `ref` as the package reference a test vends it as. */
function refOf(ref: Reference): ResolvableRef {
  if (!(ref instanceof ResolvableRef)) {
    throw new Error(`'${ref.toString()}' names no requirement`);
  }
  return ref;
}

function selection(
  pkg: string,
  version: string,
  reachedVia?: IRequirementEdge,
  selectedBy?: IRequirementEdge
): Selected<SemverVersion> {
  return { name: pkg, version: parseVersion(version), reachedVia, selectedBy: selectedBy ?? reachedVia };
}

function origin(root: Requirement, selections: Selected<SemverVersion>[]): IResolutionOrigin<SemverVersion> {
  return {
    kind: "package-resolution",
    root,
    selections,
    versionToString,
    format: NPM_FORMAT,
  };
}

const ROOT_EDGE = (constraint: string): IRequirementEdge => ({ requiredBy: ROOT_REQUIRER, versionConstraint: constraint });

describe("explainResolutionPath", () => {
  const chokidarClosure = origin({ name: "chokidar", versionConstraint: "3.5.3" }, [
    selection("chokidar", "3.5.3", ROOT_EDGE("3.5.3")),
    selection("anymatch", "3.1.2", { requiredBy: "chokidar@3.5.3", versionConstraint: "~3.1.2" }),
    selection("readdirp", "3.6.0", { requiredBy: "chokidar@3.5.3", versionConstraint: "~3.6.0" }),
    selection(
      "picomatch",
      "2.2.1",
      { requiredBy: "anymatch@3.1.2", versionConstraint: "^2.0.4" },
      { requiredBy: "readdirp@3.6.0", versionConstraint: "^2.2.1" }
    ),
  ]);

  it("renders the chain through the requirement that picked the version", () => {
    expect(explainResolutionPath(chokidarClosure, "picomatch/LICENSE")).to.deep.equal([
      "chokidar@3.5.3 -> readdirp@3.6.0 (~3.6.0) -> picomatch@2.2.1 (^2.2.1)",
    ]);
  });

  it("renders a plain transitive chain", () => {
    expect(explainResolutionPath(chokidarClosure, "anymatch/index.js")).to.deep.equal(["chokidar@3.5.3 -> anymatch@3.1.2 (~3.1.2)"]);
  });

  it("renders a root package tersely", () => {
    expect(explainResolutionPath(chokidarClosure, "chokidar/lib/index.js")).to.deep.equal(["chokidar@3.5.3 (3.5.3)"]);
  });

  it("handles scoped package paths", () => {
    const scoped = origin({ name: "@types/picomatch", versionConstraint: "2.3.0" }, [
      selection("@types/picomatch", "2.3.0", ROOT_EDGE("2.3.0")),
    ]);
    expect(explainResolutionPath(scoped, "@types/picomatch/index.d.ts")).to.deep.equal(["@types/picomatch@2.3.0 (2.3.0)"]);
  });

  it("marks a winning requirement from a superseded version", () => {
    const withSuperseded = origin({ name: "A", versionConstraint: "^1.0.0" }, [
      selection("A", "1.2.0", ROOT_EDGE("^1.0.0")),
      selection(
        "D",
        "1.5.0",
        { requiredBy: "A@1.2.0", versionConstraint: "^1.1.0" },
        { requiredBy: "A@1.0.0", versionConstraint: "^1.5.0" }
      ),
    ]);
    expect(explainResolutionPath(withSuperseded, "D/index.js")).to.deep.equal([
      "A@1.2.0 -> D@1.5.0 (^1.1.0)",
      "version 1.5.0 raised by A@1.0.0 requiring ^1.5.0 (since superseded)",
    ]);
  });

  it("degrades gracefully for a package not in the resolution", () => {
    expect(explainResolutionPath(chokidarClosure, "mystery/index.js")).to.deep.equal([
      "'mystery/index.js' is not owned by a package in the resolution of chokidar:3.5.3",
    ]);
  });
});

describe("splitNpmReference", () => {
  function split(ref: string): { requirement: string; projection?: { pattern: string; prefix: string } } {
    const { projection, ...identity } = splitNpmReference(Name.fromLiteral(ref));
    return {
      /* The identity as it is written, to read beside the reference it came from. */
      requirement: new ResolvableRef({} as RefSource, identity).toString(),
      ...(projection ? { projection: { pattern: projection.pattern.getSimpleName() as string, prefix: projection.prefix } } : {}),
    };
  }

  it("leaves a requirement-only reference whole", () => {
    expect(split("esbuild:0.28.1")).to.deep.equal({ requirement: "esbuild:0.28.1" });
  });

  it("splits a colon projection (strips the requirement prefix)", () => {
    expect(split("esbuild:0.28.1:package.json")).to.deep.equal({
      requirement: "esbuild:0.28.1",
      projection: { pattern: "package.json", prefix: "" },
    });
  });

  it("splits a slash projection (retains the written prefix)", () => {
    expect(split("esbuild:0.28.1/lib/main.js")).to.deep.equal({
      requirement: "esbuild:0.28.1",
      projection: { pattern: "lib/main.js", prefix: "esbuild:0.28.1/" },
    });
  });

  it("does not treat a scoped name's slash as a projection boundary", () => {
    expect(split("@types/node:20.12.7")).to.deep.equal({ requirement: "@types/node:20.12.7" });
    expect(split("@types/node:20.12.7:index.d.ts")).to.deep.equal({
      requirement: "@types/node:20.12.7",
      projection: { pattern: "index.d.ts", prefix: "" },
    });
  });

  it("reads a version the lexer saw as a glob, whatever projection follows it", () => {
    /* `*` (an x-range) is a glob character, so the name's literal prefix ends
     * inside the version; the boundary is found over the written text. */
    const vend = (written: string): ResolvableRef =>
      refOf(vendPackageRef({} as RefSource & Namespace, NPM_FORMAT, parseName(written)));
    const projectionsOf = (ref: ResolvableRef): string[][] => ref.projections.map(p => [p.pattern.toBaseString(), p.prefix]);
    expect(vend("tslib:1.14.1?").toString()).to.equal("tslib:1.14.1?");
    expect(vend("tslib:1.14.1?").override).to.equal("alternate");
    /* A marker ends a reference to a package: on one that selects its files,
     * it means nothing. */
    expect(() => vend("tslib:1.14.1?:package.json")).to.throw("selects files, so an override marker means nothing on it");
    expect(() => vend("tslib:1.14.1!:package.json")).to.throw("selects files, so an override marker means nothing on it");
    /* Quoted, the character is part of the version, which is no version. */
    expect(vend('"tslib:1.14.1!"').override).to.equal(undefined);
    /* Ending a projection, the character is the pattern's: `?` a wildcard. */
    const globbed = vend("tslib:1.14.1:lib/a?");
    expect(globbed.override).to.equal(undefined);
    expect(globbed.toString()).to.equal("tslib:1.14.1");
    expect(projectionsOf(globbed)).to.deep.equal([["lib/a?", ""]]);
    expect(projectionsOf(vend("tslib:1.14.1:README!"))).to.deep.equal([["README!", ""]]);
    const ranged = vend("esbuild:1.14.*/lib/*.js");
    expect(ranged.toString()).to.equal("esbuild:1.14.*");
    expect(projectionsOf(ranged)).to.deep.equal([["lib/*.js", "esbuild:1.14.*/"]]);
  });

  it("gives a rename facet to exactly one half — the projection when there is one", () => {
    /* Which half holds the facet is what decides whether `-> ` means a package
     * rename or a file rename, so the split must never hand it to both. */
    const vend = (written: string): ResolvableRef =>
      refOf(vendPackageRef({} as RefSource & Namespace, NPM_FORMAT, parseName(written)));
    const projected = vend("stream-browserify:3.0.0:lib/*.js -> *.mjs");
    expect(projected.renameTo).to.equal(undefined);
    expect(projected.projections[0].pattern.getRenameTo()?.toUnmaskedString()).to.equal("*.mjs");

    const identity = vend("stream-browserify:3.0.0 -> stream");
    expect(identity.projections).to.deep.equal([]);
    expect(identity.renameTo).to.equal("stream");
  });
});

describe("platformGateAdmits", () => {
  it("admits any value when the gate is absent or empty", () => {
    expect(platformGateAdmits(undefined, "linux")).to.equal(true);
    expect(platformGateAdmits([], "linux")).to.equal(true);
  });

  it("treats a gate as an allow-list", () => {
    expect(platformGateAdmits(["darwin", "linux"], "linux")).to.equal(true);
    expect(platformGateAdmits(["darwin", "linux"], "win32")).to.equal(false);
  });

  it("honours negated entries as a block-list", () => {
    expect(platformGateAdmits(["!win32"], "linux")).to.equal(true);
    expect(platformGateAdmits(["!win32"], "win32")).to.equal(false);
  });

  it("a block wins even against an allow of the same value", () => {
    expect(platformGateAdmits(["linux", "!linux"], "linux")).to.equal(false);
  });

  it("cannot confirm a gated package when the host fact is unknown", () => {
    expect(platformGateAdmits(["linux"], undefined)).to.equal(false);
    expect(platformGateAdmits(undefined, undefined)).to.equal(true);
  });

  it("reads a bare string as a one-entry gate", () => {
    expect(platformGateAdmits("darwin", "darwin")).to.equal(true);
    expect(platformGateAdmits("darwin", "linux")).to.equal(false);
    expect(platformGateAdmits("!win32", "linux")).to.equal(true);
    expect(platformGateAdmits("!win32", "win32")).to.equal(false);
  });

  it('treats a sole "any" as no constraint', () => {
    expect(platformGateAdmits(["any"], "win32")).to.equal(true);
    expect(platformGateAdmits("any", "win32")).to.equal(true);
    expect(platformGateAdmits(["any"], undefined)).to.equal(true);
    /* Only as a whole gate: alongside others it is just a platform name. */
    expect(platformGateAdmits(["any", "darwin"], "linux")).to.equal(false);
  });
});

describe("matchesTargetPlatform", () => {
  const target = { os: "darwin", cpu: "arm64" };

  it("keeps the target-matching native variant", () => {
    expect(matchesTargetPlatform({ os: ["darwin"], cpu: ["arm64"] }, target)).to.equal(true);
  });

  it("rejects a variant for another os or cpu", () => {
    expect(matchesTargetPlatform({ os: ["linux"], cpu: ["arm64"] }, target)).to.equal(false);
    expect(matchesTargetPlatform({ os: ["darwin"], cpu: ["x64"] }, target)).to.equal(false);
  });

  it("keeps a platform-agnostic package (no gates)", () => {
    expect(matchesTargetPlatform({}, target)).to.equal(true);
  });

  it("requires both os and cpu to admit the target", () => {
    expect(matchesTargetPlatform({ os: ["darwin", "linux"], cpu: ["x64"] }, target)).to.equal(false);
    expect(matchesTargetPlatform({ os: ["darwin", "linux"], cpu: ["arm64", "x64"] }, target)).to.equal(true);
  });

  it("reads string-form gates", () => {
    expect(matchesTargetPlatform({ os: "darwin", cpu: "arm64" }, target)).to.equal(true);
    expect(matchesTargetPlatform({ os: "linux", cpu: "arm64" }, target)).to.equal(false);
    expect(matchesTargetPlatform({ os: "any", cpu: "any" }, target)).to.equal(true);
  });

  it("gates on libc when the target declares one", () => {
    const linuxGnu = { os: "linux", cpu: "x64", libc: "glibc" };
    expect(matchesTargetPlatform({ os: ["linux"], cpu: ["x64"], libc: ["glibc"] }, linuxGnu)).to.equal(true);
    expect(matchesTargetPlatform({ os: ["linux"], cpu: ["x64"], libc: ["musl"] }, linuxGnu)).to.equal(false);
    /* A package with no libc gate admits any libc. */
    expect(matchesTargetPlatform({ os: ["linux"], cpu: ["x64"] }, linuxGnu)).to.equal(true);
  });
});

describe("unsupportedPlatformReason", () => {
  const target = { os: "linux", cpu: "x64", libc: "glibc" };

  it("returns undefined for a supported package", () => {
    expect(unsupportedPlatformReason({ os: ["linux"], cpu: ["x64"] }, target)).to.equal(undefined);
    expect(unsupportedPlatformReason({}, target)).to.equal(undefined);
  });

  it("explains an os mismatch", () => {
    expect(unsupportedPlatformReason({ os: ["darwin"] }, target)).to.equal("os 'linux' is not in [darwin]");
    expect(unsupportedPlatformReason({ os: "darwin" }, target)).to.equal("os 'linux' is not in [darwin]");
  });

  it("explains a cpu mismatch", () => {
    expect(unsupportedPlatformReason({ cpu: ["arm64"] }, target)).to.equal("cpu 'x64' is not in [arm64]");
  });

  it("explains a libc mismatch", () => {
    expect(unsupportedPlatformReason({ libc: ["musl"] }, target)).to.equal("libc 'glibc' is not in [musl]");
  });

  it("reports both when both mismatch", () => {
    expect(unsupportedPlatformReason({ os: ["darwin"], cpu: ["arm64"] }, target)).to.equal(
      "os 'linux' is not in [darwin]; cpu 'x64' is not in [arm64]"
    );
  });
});

/** The internal name of the metadata file NPMRepository fetches (kept in step
 * with NPMRepository.METADATA_FILE, which is module-private). */
const METADATA_FILE = "metadata.json";
const REG = "https://registry.example.org";

function versionMeta(
  pkg: string,
  version: string,
  deps: Record<string, string> = {},
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    name: pkg,
    version,
    dependencies: deps,
    dist: { tarball: `${REG}/tarball/${version}.tgz`, integrity: "", shasum: "", signatures: [] },
    ...extra,
  };
}

function metadataFor(pkg: string, version: string, deps: Record<string, string>, extra: Record<string, unknown> = {}): FileSet {
  return new FileSet(new Map([[METADATA_FILE, MemoryFile.from(JSON.stringify(versionMeta(pkg, version, deps, extra)))]]));
}

/** A packument as the repository caches it: an entry for each of `versions`,
 *  the metadata `docs` gives for it as `[deps, extra]` (as {@link metadataFor}
 *  takes them), or none. */
function packumentOf(
  pkg: string,
  versions: string[],
  docs: Record<string, [Record<string, string>, Record<string, unknown>?]> = {}
): FileSet {
  const entries = Object.fromEntries(versions.map(version => [version, versionMeta(pkg, version, ...(docs[version] ?? []))]));
  return new FileSet(new Map([["packument.json", MemoryFile.from(JSON.stringify({ versions: entries }))]]));
}

/** `marker`, when given, names an extra empty file — a way for a test to tell
 * two otherwise identical tarballs apart by path alone. */
function packageTarball(marker?: string): FileSet {
  const files = new Map<string, IFile>([
    ["package.json", MemoryFile.from("{}")],
    ["index.js", MemoryFile.from("module.exports = {};")],
  ]);
  if (marker !== undefined) {
    files.set(marker, MemoryFile.from(""));
  }
  return new FileSet(files);
}

/** A real ExecutionContext backing the fake contexts: `getOrCreatePluginContext`
 *  (the js plugin's shared-config machinery) is genuine in-memory logic, and a
 *  `.npmrc` — when a test supplies one — is served through the source FileSource,
 *  exactly as at runtime. The user `~/.npmrc` (absolute source) is always empty. */
function fakeExecution(npmrc?: string): ExecutionContext {
  const source = new FileSet(new Map(npmrc !== undefined ? [[".npmrc", MemoryFile.from(npmrc)]] : []));
  const log = new LogFormatter(LogLevel.Info, () => undefined);
  return new ExecutionContext(new BuildCache(".", log), log, source, new FileSet(new Map()));
}

/**
 * A minimal TargetContext that serves a fixed set of URLs and records every
 * fetch, so a test can assert which documents were (and were not) requested.
 * A served Error is delivered as that URL's failure (a registry status), and
 * any unexpected fetch rejects — so a test that expected the dependency closure
 * to be skipped fails loudly if it isn't.
 */
function fakeContext(
  operation: string,
  served: Record<string, FileSet | Error>,
  fetched: string[],
  target = "arm64-apple-macosx15.0",
  shown: string[] = []
): TargetContext {
  /* Properties the repository reads: the operation, and a TARGET triple — most
   * test packages carry no os/cpu/libc gates, so it filters nothing; it has to
   * resolve (getJointResolution reads it for the memo key). */
  const globals: Record<string, string> = { [BUILD_OPERATION]: operation, [TARGET]: target };
  return {
    /* The declared name of the repository, as the domain renders references
     * (suggestions read `@npm:pkg:ver`, matching what a user would write). */
    name: "@npm",
    operation,
    getDeclaredContext: () => ({ target: { name: "@npm" } }),
    getGlobalString: (name: string) =>
      name in globals
        ? Computable.resolve(SecureString.of(globals[name]))
        : Computable.reject(new Error(`unexpected property: ${name}`)),
    reshape: <T>(_tag: string, file: { readString(): Computable<string> }, convert: (text: string) => T) =>
      file.readString().then(convert),
    fetch: (_cacheKey: string, _tag: string, request: () => Computable<IFetchRequest>) =>
      request().then(({ url: requested }): Computable<FileSet> => {
        const url = requested.toUnmaskedString();
        fetched.push(url);
        shown.push(requested.toDisplayString());
        if (!(url in served)) {
          return Computable.reject(new Error(`unexpected fetch: ${url}`));
        }
        const response = served[url];
        return response instanceof Error ? Computable.reject(response) : Computable.resolve(response);
      }),
    /* In-memory passthrough: the full resolve+materialize path exercises the
     * real resolution against the served metadata, uncached. */
    memoize: (_tag: string, _key: string, fn: () => Computable<FileSet>) => fn(),
    runTask: (_work: unknown, run: () => unknown) => run(),
    /* No version is a target here: these tests read none under `run`. */
    resolveVersionTarget: (_reader: unknown, selection: unknown) => Computable.resolve(selection),
    execution: fakeExecution(),
  } as unknown as TargetContext;
}

/** The machinery context each repository's references are driven with — the
 * consuming side and the repository share one fake context in these tests. */
const machineryContexts = new WeakMap<object, TargetContext>();
function npmRepository(url: string, context: TargetContext, extensions = NO_PACKAGE_EXTENSIONS): NPMRepository {
  const repo = new NPMRepository(SecureString.of(url), context, null, extensions);
  machineryContexts.set(repo, context);
  return repo;
}
/** Deliver `refs` through a collection point, which judges them, in the
 * context the repository was built with. */
function drive(repo: object, refs: ResolvableRef[], options?: ResolutionOptions): Computable<FileSet[]> {
  return collectLists(machineryContexts.get(repo)! as unknown as ResolutionContext, [refs], options).then(
    ([delivered]) => delivered
  ) as Computable<FileSet[]>;
}

function toPromise<T>(computable: Computable<T>): Promise<T> {
  return new Promise((resolve, reject) => computable.then(resolve, reject));
}

/** The error's help lines joined, where the remedies are. */
function helpText(err: Error): string {
  return helpOf(err).join("\n");
}

async function rejection(fn: () => unknown): Promise<Error> {
  try {
    await fn();
  } catch (err) {
    return err as Error;
  }
  throw new Error("expected a rejection, but none occurred");
}

describe("cyclic dependency closures through resolve + materialize", () => {
  it("delivers a mutual-dependency pair as one shared cyclic graph, and it lays out", async () => {
    /* Ordinary npm: two packages requiring each other at one version. The
     * delivered graph carries the cycle explicitly (complete edge bindings),
     * closed over the SAME instances — the production path of everything the
     * assembler suites drive via hand-built graphs. */
    const served = {
      [`${REG}/ping/1.0.0`]: metadataFor(
        "ping",
        "1.0.0",
        { pong: "^1.0.0" },
        {
          dist: { tarball: `${REG}/tarball/ping.tgz`, integrity: "", shasum: "", signatures: [] },
        }
      ),
      [`${REG}/pong/1.0.0`]: metadataFor(
        "pong",
        "1.0.0",
        { ping: "^1.0.0" },
        {
          dist: { tarball: `${REG}/tarball/pong.tgz`, integrity: "", shasum: "", signatures: [] },
        }
      ),
      [`${REG}/tarball/ping.tgz`]: packageTarball("ping.marker"),
      [`${REG}/tarball/pong.tgz`]: packageTarball("pong.marker"),
    };
    const repo = npmRepository(REG, fakeContext("build", served, []));
    const ref = refOf(lookUp(repo, Name.fromLiteral("ping:1.0.0")));

    const [delivered] = await toPromise(drive(repo, [ref]));
    const ping = delivered as PackageFileSet;
    expect(ping.packageName).to.equal("ping");
    const pong = ping.packages[0];
    expect(pong.packageName).to.equal("pong");
    /* The edge back closes on the same instance — a real cycle, not a copy. */
    expect(pong.packages[0]).to.equal(ping);

    /* Exactly the reachable members and nothing else: a directory each, a
     * link per edge, the given package at the top and the other findable
     * undeclared. */
    const files = new Map(assembleNodeModules([ping]));
    expect([...files.keys()].sort()).to.deep.equal([
      ".fabr/node_modules/pong",
      ".fabr/ping@1.0.0/node_modules/ping/index.js",
      ".fabr/ping@1.0.0/node_modules/ping/package.json",
      ".fabr/ping@1.0.0/node_modules/ping/ping.marker",
      ".fabr/ping@1.0.0/node_modules/pong",
      ".fabr/pong@1.0.0/node_modules/ping",
      ".fabr/pong@1.0.0/node_modules/pong/index.js",
      ".fabr/pong@1.0.0/node_modules/pong/package.json",
      ".fabr/pong@1.0.0/node_modules/pong/pong.marker",
      "ping",
    ]);
  });
});

describe("NPMRepository package extensions", () => {
  const tarball = (pkg: string): Record<string, unknown> => ({
    dist: { tarball: `${REG}/tarball/${pkg}.tgz`, integrity: "", shasum: "", signatures: [] },
  });
  /* `css` requires `react` without declaring it — the `reactcss` shape. */
  const served = {
    [`${REG}/widget/1.0.0`]: metadataFor("widget", "1.0.0", { css: "^1.0.0" }, tarball("widget")),
    [`${REG}/css/1.0.0`]: metadataFor("css", "1.0.0", {}, tarball("css")),
    [`${REG}/react/18.0.0`]: metadataFor("react", "18.0.0", {}, tarball("react")),
    [`${REG}/tarball/widget.tgz`]: packageTarball("widget.marker"),
    [`${REG}/tarball/css.tgz`]: packageTarball("css.marker"),
    [`${REG}/tarball/react.tgz`]: packageTarball("react.marker"),
  };
  const repair = new PackageExtensions(toPackageExtensions([["css@*", { peerDependencies: { react: "*" } }]]), "repair");

  async function cssOf(extensions: PackageExtensions): Promise<PackageFileSet> {
    const repo = npmRepository(REG, fakeContext("build", served, []), extensions);
    const refs = [refOf(lookUp(repo, Name.fromLiteral("widget:1.0.0"))), refOf(lookUp(repo, Name.fromLiteral("react:18.0.0")))];
    const [widget] = await toPromise(drive(repo, refs));
    return (widget as PackageFileSet).packages[0];
  }

  it("gives a package the peer an extension declares, bound to the consumer's selection", async () => {
    const css = await cssOf(repair);
    expect(css.packageName).to.equal("css");
    expect(css.packages.map(dep => dep.packageName)).to.deep.equal(["react"]);
  });

  it("leaves the package as published without one", async () => {
    expect((await cssOf(NO_PACKAGE_EXTENSIONS)).dependencies).to.deep.equal([]);
  });

  it("folds the list into the resolution memo key", async () => {
    const key = (extensions: PackageExtensions): Promise<string> =>
      toPromise(npmRepository(REG, fakeContext("build", served, []), extensions).environmentKey());
    expect(await key(repair)).to.not.equal(await key(NO_PACKAGE_EXTENSIONS));
  });
});

describe("NPMRepository resolveAll under files", () => {
  it("reads a package's own files, its closure resolved and none of it fetched", async () => {
    const fetched: string[] = [];
    /* The dependency's metadata is served and its tarball is not: the closure
     * is resolved, and reading the dependency's content would reject with
     * 'unexpected fetch'. */
    const served = {
      [`${REG}/@parcel%2fwatcher/2.4.1`]: metadataFor("@parcel/watcher", "2.4.1", { "node-addon-api": "^7.0.0" }),
      [`${REG}/node-addon-api/7.0.0`]: metadataFor("node-addon-api", "7.0.0", {}),
      [`${REG}/tarball/2.4.1.tgz`]: packageTarball(),
    };
    const repo = npmRepository(REG, fakeContext(FILES_OPERATION, served, fetched));
    const ref = refOf(lookUp(repo, Name.fromLiteral("@parcel/watcher:2.4.1")));

    const [delivered] = await toPromise(drive(repo, [ref]));

    /* Read for its files: plain files, no package. */
    expect(delivered).to.be.instanceOf(FileSet);
    expect(delivered).to.not.be.instanceOf(PackageFileSet);
    expect([...(delivered as FileSet)].map(([name]) => name).sort()).to.deep.equal(["index.js", "package.json"]);
    /* Its provenance: one source-path step over the package's resolution. */
    const origin = (delivered as FileSet).origin;
    expect([origin?.kind, origin?.parent?.kind]).to.deep.equal(["source-path", "package-resolution"]);
    /* The root's content was fetched, and of the dependency its metadata alone. */
    expect(fetched).to.include(`${REG}/tarball/2.4.1.tgz`);
    expect(fetched.filter(url => url.includes("node-addon-api"))).to.not.be.empty;
    expect(fetched.filter(url => url.endsWith(".tgz"))).to.deep.equal([`${REG}/tarball/2.4.1.tgz`]);
  });

  it("fetches a tarball as the registry names it, under a masked registry URL shown masked", async () => {
    const fetched: string[] = [];
    const shown: string[] = [];
    const served = {
      [`${REG}/near/1.0.0`]: metadataFor(
        "near",
        "1.0.0",
        {},
        { dist: { tarball: `${REG}/tarball/near.tgz`, integrity: "", shasum: "", signatures: [] } }
      ),
      [`${REG}/far/1.0.0`]: metadataFor(
        "far",
        "1.0.0",
        {},
        { dist: { tarball: "https://cdn.example.net/far.tgz", integrity: "", shasum: "", signatures: [] } }
      ),
      [`${REG}/tarball/near.tgz`]: packageTarball(),
      ["https://cdn.example.net/far.tgz"]: packageTarball(),
    };
    const context = fakeContext(FILES_OPERATION, served, fetched, undefined, shown);
    const repo = new NPMRepository(SecureString.masked(REG, "${ENV.REGISTRY}"), context, null, NO_PACKAGE_EXTENSIONS);
    machineryContexts.set(repo, context);
    for (const name of ["near:1.0.0", "far:1.0.0"]) {
      await toPromise(drive(repo, [refOf(lookUp(repo, Name.fromLiteral(name)))]));
    }
    expect(fetched).to.include.members([`${REG}/tarball/near.tgz`, "https://cdn.example.net/far.tgz"]);
    expect(shown).to.include.members(["${ENV.REGISTRY}/tarball/near.tgz", "https://cdn.example.net/far.tgz"]);
    expect(shown.filter(url => url.includes(REG))).to.deep.equal([]);
  });

  it("materializes a version fetched before without reading its metadata", async () => {
    const fetched: string[] = [];
    const served = {
      [`${REG}/@parcel%2fwatcher/2.4.1`]: metadataFor("@parcel/watcher", "2.4.1", {}),
      [`${REG}/tarball/2.4.1.tgz`]: packageTarball(),
    };
    /* A fetch that keeps what it got by its cache key, as the build cache
     * does across runs. */
    const held = new Map<string, Computable<FileSet>>();
    const context = fakeContext("build", served, fetched);
    const fetch = context.fetch.bind(context);
    context.fetch = (cacheKey, tag, request, report, options) => {
      const files = held.get(`${tag} ${cacheKey}`) ?? fetch(cacheKey, tag, request, report, options);
      held.set(`${tag} ${cacheKey}`, files);
      return files;
    };
    const version = parseVersion("2.4.1") as SemverVersion;
    await toPromise(npmRepository(REG, context).fetch("@parcel/watcher", version));
    expect(fetched).to.include(`${REG}/@parcel%2fwatcher/2.4.1`);

    /* A fresh repository, as a later run has: nothing held in memory. */
    fetched.length = 0;
    const pkg = await toPromise(npmRepository(REG, context).fetch("@parcel/watcher", version));
    /* The package is held by its registry and version: no request at all. */
    expect(fetched).to.deep.equal([]);
    expect(pkg.packageName).to.equal("@parcel/watcher");
    expect(pkg.version).to.equal("2.4.1");
  });

  it("resolves a range standalone at its constraint minimum", async () => {
    const fetched: string[] = [];
    const served = {
      [`${REG}/left-pad/1.2.0`]: metadataFor("left-pad", "1.2.0", {}),
      [`${REG}/tarball/1.2.0.tgz`]: packageTarball(),
    };
    const repo = npmRepository(REG, fakeContext(FILES_OPERATION, served, fetched));
    const ref = refOf(lookUp(repo, Name.fromLiteral("left-pad:^1.2.0")));

    await toPromise(drive(repo, [ref]));

    expect(fetched).to.include(`${REG}/tarball/1.2.0.tgz`);
  });

  it("rejects projecting into a floorless version", async () => {
    const repo = npmRepository(REG, fakeContext(FILES_OPERATION, {}, []));
    const ref = refOf(lookUp(repo, Name.fromLiteral("left-pad:*")));

    const err = await rejection(() => drive(repo, [ref]));
    expect(err.message).to.match(/without a version lower bound/);
  });
});

describe("NPMRepository file requests", () => {
  const served = {
    [`${REG}/left-pad/1.2.0`]: metadataFor("left-pad", "1.2.0", { "node-addon-api": "^7.0.0" }),
    [`${REG}/left-pad/1.3.0`]: metadataFor("left-pad", "1.3.0", {}),
    [`${REG}/app/1.0.0`]: metadataFor("app", "1.0.0", { "left-pad": "^1.3.0" }),
    [`${REG}/tarball/1.2.0.tgz`]: packageTarball(),
    [`${REG}/tarball/1.3.0.tgz`]: packageTarball(),
    [`${REG}/tarball/1.0.0.tgz`]: packageTarball(),
  };
  /* `extracted` says whether the references' projections are extracted as
   * files or stay pending over the package behind them. */
  const collect = (repo: NPMRepository, refs: ResolvableRef[], extracted = true): Promise<unknown[]> =>
    toPromise(
      collectLists(machineryContexts.get(repo)! as unknown as ResolutionContext, [refs], undefined, [extracted]).then(
        ([delivered]) => delivered
      )
    );

  it("delivers plain files with no resolution, under an ordinary build", async () => {
    const fetched: string[] = [];
    /* left-pad@1.2.0's dependency is not served: walking its closure would
     * reject with 'unexpected fetch'. */
    const repo = npmRepository(REG, fakeContext("build", served, fetched));
    const [delivered] = await collect(repo, [refOf(lookUp(repo, parseName("left-pad:1.2.0:index.js")))]);

    expect(delivered).to.be.instanceOf(FileSetRef);
    const base = (delivered as FileSetRef).source;
    expect(base).to.not.be.instanceOf(PackageFileSet);
    expect([...base].map(([name]) => name).sort()).to.deep.equal(["index.js", "package.json"]);
    expect(fetched).to.deep.equal([`${REG}/left-pad`, `${REG}/left-pad/1.2.0`, `${REG}/tarball/1.2.0.tgz`]);
  });

  it("pins nothing: it reads its own version beside a package that selects another", async () => {
    const fetched: string[] = [];
    const repo = npmRepository(REG, fakeContext("build", served, fetched));
    const [files, app] = await collect(repo, [
      refOf(lookUp(repo, parseName("left-pad:1.2.0:index.js"))),
      refOf(lookUp(repo, parseName("app:1.0.0"))),
    ]);

    expect((files as FileSetRef).source).to.not.be.instanceOf(PackageFileSet);
    expect(fetched).to.include(`${REG}/tarball/1.2.0.tgz`);
    expect((app as PackageFileSet).packages.map(dep => dep.version)).to.deep.equal(["1.3.0"]);
  });

  it("stays a package request where its consumer keeps the package", async () => {
    const repo = npmRepository(REG, fakeContext("build", served, []));
    const ref = refOf(lookUp(repo, parseName("left-pad:1.3.0:index.js")));
    const [delivered] = await collect(repo, [ref], false);

    expect((delivered as FileSetRef).source).to.be.instanceOf(PackageFileSet);
  });
});

describe("parseMetadataResponse", () => {
  const metaBuf = (extra: object = {}): Buffer =>
    Buffer.from(
      JSON.stringify({
        name: "pkg",
        version: "1.2.3",
        dist: { tarball: `${REG}/pkg/-/pkg-1.2.3.tgz`, shasum: "s", integrity: "i", signatures: [] },
        ...extra,
      })
    );

  it("accepts a valid single-version metadata document", () => {
    expect(parseMetadataResponse(metaBuf(), "pkg/1.2.3").version).to.equal("1.2.3");
  });

  it("accepts metadata even when it carries a spurious error/code field (its package.json echoed)", () => {
    expect(parseMetadataResponse(metaBuf({ error: "oops", code: "E" }), "pkg/1.2.3").name).to.equal("pkg");
  });

  it("rejects a full packument as the wrong URL, not a single version", () => {
    const doc = Buffer.from(JSON.stringify({ name: "pkg", "dist-tags": {}, versions: {} }));
    expect(() => parseMetadataResponse(doc, "pkg")).to.throw(/wrong URL/i);
  });

  it("treats every non-version, non-packument body as an unusable response", () => {
    /* HTTP-level failures are handled upstream; a body reaching here that isn't a
     * version or packument — an error body, non-JSON, empty, or a non-object — is
     * simply not installable. All unusable, each attributed to the document it
     * came from; the standard JSON reader additionally names the parse problem
     * for a body that isn't JSON at all (a truncated or HTML page). */
    const unusable = [
      Buffer.from(JSON.stringify({ error: "Not Found" })), // error body
      Buffer.from(JSON.stringify({ code: "E500", message: "boom" })), // error body
      Buffer.from("<html><body>502 Bad Gateway</body></html>"), // non-JSON (HTML)
      Buffer.from(""), // empty
      Buffer.from('"just a string"'), // valid JSON, not an object
      Buffer.from("null"), // valid JSON, not an object
    ];
    for (const body of unusable) {
      expect(() => parseMetadataResponse(body, "pkg/1")).to.throw(/Invalid (JSON in )?response from NPM repository/i);
    }
  });
});

describe("NPMRepository packuments", () => {
  it("answers a version's requirements from the package's packument alone", async () => {
    const fetched: string[] = [];
    const served = { [`${REG}/pkg`]: packumentOf("pkg", ["1.0.0"], { "1.0.0": [{ dep: "^2.0.0" }] }) };
    const repo = npmRepository(REG, fakeContext("build", served, fetched));
    const requirements = await toPromise(repo.getRequirements("pkg", parseVersion("1.0.0")));
    expect(requirements.map(req => `${req.name}@${req.versionConstraint}`)).to.deep.equal(["dep@^2.0.0"]);
    expect(fetched).to.deep.equal([`${REG}/pkg`]);
  });

  it("reads a platform-gated version whole only where libc could still exclude it", async () => {
    /* `app` has two optional native builds. An abbreviated packument leaves out
     * `libc`, so a build whose os and cpu admit a target with a libc is read from
     * its own document; one already excluded, or any on a target without a
     * libc, is judged from its packument entry. */
    const served = {
      [`${REG}/app`]: packumentOf("app", ["1.0.0"], {
        "1.0.0": [{}, { optionalDependencies: { "native-linux": "1.0.0", "native-darwin": "1.0.0" } }],
      }),
      [`${REG}/native-linux`]: packumentOf("native-linux", ["1.0.0"], { "1.0.0": [{}, { os: ["linux"], cpu: ["x64"] }] }),
      [`${REG}/native-linux/1.0.0`]: metadataFor("native-linux", "1.0.0", {}, { os: ["linux"], cpu: ["x64"], libc: ["glibc"] }),
      [`${REG}/native-darwin`]: packumentOf("native-darwin", ["1.0.0"], { "1.0.0": [{}, { os: ["darwin"], cpu: ["arm64"] }] }),
    };
    const requiredOn = async (target: string): Promise<{ names: string[]; fetched: string[] }> => {
      const fetched: string[] = [];
      const repo = npmRepository(REG, fakeContext("build", served, fetched, target));
      const requirements = await toPromise(repo.getRequirements("app", parseVersion("1.0.0")));
      return { names: requirements.map(req => req.name), fetched: fetched.filter(url => /\/\d+\.\d+\.\d+$/.test(url)) };
    };
    expect(await requiredOn("x86_64-unknown-linux-gnu")).to.deep.equal({
      names: ["native-linux"],
      fetched: [`${REG}/native-linux/1.0.0`],
    });
    expect(await requiredOn("arm64-apple-macosx15.0")).to.deep.equal({ names: ["native-darwin"], fetched: [] });
  });

  it("re-reads a packument that lacks the version asked for, then asks the version itself", async () => {
    const fetched: string[] = [];
    const served = {
      [`${REG}/pkg`]: packumentOf("pkg", ["1.0.0"]),
      [`${REG}/pkg/2.0.0`]: metadataFor("pkg", "2.0.0", { dep: "^3.0.0" }),
    };
    const repo = npmRepository(REG, fakeContext("build", served, fetched));
    const requirements = await toPromise(repo.getRequirements("pkg", parseVersion("2.0.0")));
    expect(requirements.map(req => req.name)).to.deep.equal(["dep"]);
    expect(fetched).to.deep.equal([`${REG}/pkg`, `${REG}/pkg`, `${REG}/pkg/2.0.0`]);
  });
});

describe("NPMRepository lowestAvailable", () => {
  /** The packument as the repository caches it: each version's metadata. */
  function packument(versions: string[]): FileSet {
    const entries = Object.fromEntries(
      versions.map(version => [version, { name: "left-pad", version, dist: { tarball: `${REG}/tarball/${version}.tgz` } }])
    );
    return new FileSet(new Map([["packument.json", MemoryFile.from(JSON.stringify({ versions: entries }))]]));
  }

  it("raises to the lowest published version satisfying the constraint", async () => {
    const fetched: string[] = [];
    const served = { [`${REG}/left-pad`]: packument(["1.0.0", "1.6.0", "2.0.0"]) };
    const repo = npmRepository(REG, fakeContext("build", served, fetched));

    const raised = await toPromise(repo.lowestAvailable("left-pad", "^1.2.0"));

    expect(raised && versionToString(raised)).to.equal("1.6.0");
  });

  it("reports no raise for a package the registry has never heard of", async () => {
    /* A typo'd name: the packument 404s. That is the package-level counterpart
     * of an unpublished version — no raise exists — and must not escape as a
     * raw transport error (which would report unattributed, against whatever
     * target was being built, instead of the written requirement). */
    const fetched: string[] = [];
    const url = `${REG}/no-such-package-xyzzy`;
    const repo = npmRepository(REG, fakeContext("build", { [url]: new HttpStatusError(404, url) }, fetched));

    const raised = await toPromise(repo.lowestAvailable("no-such-package-xyzzy", "^1.0.0"));

    expect(raised).to.equal(undefined);
    /* A definite answer, so the stale-list revalidation doesn't re-ask. */
    expect(fetched).to.deep.equal([url]);
  });

  it("revalidates once when a published list satisfies nothing", async () => {
    /* Distinct from the 404: the package exists, so the list may merely be a
     * stale copy of a registry that has since appended the version. */
    const fetched: string[] = [];
    const served = { [`${REG}/left-pad`]: packument(["1.0.0"]) };
    const repo = npmRepository(REG, fakeContext("build", served, fetched));

    expect(await toPromise(repo.lowestAvailable("left-pad", "^2.0.0"))).to.equal(undefined);
    expect(fetched).to.deep.equal([`${REG}/left-pad`, `${REG}/left-pad`]);
  });

  it("propagates a transport failure of the packument", async () => {
    /* "I could not find out" is not "there is nothing" — a 5xx must fail the
     * repair rather than silently report no raise. */
    const fetched: string[] = [];
    const url = `${REG}/left-pad`;
    const repo = npmRepository(REG, fakeContext("build", { [url]: new HttpStatusError(503, url) }, fetched));

    const err = await rejection(() => toPromise(repo.lowestAvailable("left-pad", "^1.0.0")));
    expect(err.message).to.equal(`503 Service Unavailable: ${url}`);
  });
});

describe("NPMRepository children", () => {
  it("vends a name stating no version as an incomplete reference, for the rest of the name to complete", async () => {
    const repo = npmRepository(REG, fakeContext("build", {}, []));
    const namespace = lookUp(repo, parseName("left-pad"));
    expect(namespace).to.be.instanceOf(IncompleteRef);
    expect((namespace as IncompleteRef).name).to.equal("left-pad");
    /* The rest of the name completes it. */
    const completed = lookUp(repo, (namespace as IncompleteRef).complete(parseName("1.6.0"), ":"));
    expect(refOf(completed).toString()).to.equal("left-pad:1.6.0");
    /* A marker or a rename still asks for a package, which needs a version. */
    expect(lookUp(repo, parseName("left-pad!"))).to.be.instanceOf(ResolvableRef);
    expect(lookUp(repo, parseName("left-pad -> pad"))).to.be.instanceOf(ResolvableRef);
  });

  it("lists a package's published versions newest first, from a fresh packument, and takes none as children", async () => {
    const fetched: string[] = [];
    const served = { [`${REG}/left-pad`]: packumentOf("left-pad", ["1.0.0", "2.0.0", "1.6.0"]) };
    const repo = npmRepository(REG, fakeContext("build", served, fetched));
    const pkg = new IncompleteRef(repo, "left-pad", undefined, "@npm");

    expect(await toPromise(pkg.list())).to.deep.equal(["2.0.0", "1.6.0", "1.0.0"]);
    expect(fetched).to.deep.equal([`${REG}/left-pad`]);
    const refused = await rejection(() => toPromise(pkg.children()));
    expect(refused.message).to.equal("'left-pad' names no version");
  });

  it("refuses to list a package the registry does not have, a scope, or the whole registry", async () => {
    const url = `${REG}/no-such-package-xyzzy`;
    const repo = npmRepository(REG, fakeContext("build", { [url]: new HttpStatusError(404, url) }, []));

    const missing = await rejection(() => toPromise(new IncompleteRef(repo, "no-such-package-xyzzy").list()));
    expect(missing).to.be.instanceOf(RequirementResolutionError);
    expect(missing.message).to.equal("no package 'no-such-package-xyzzy' is published");
    const whole = await rejection(() => toPromise(new IncompleteRef(repo).list()));
    expect(whole.message).to.equal(`the registry at ${REG} cannot list every package it holds`);
    const scope = await rejection(() => toPromise(new IncompleteRef(repo, "@types").list()));
    expect(scope.message).to.equal(`the registry at ${REG} cannot list every package in @types`);
  });
});

describe("NPMRepository metadata memo", () => {
  it("does not poison the in-process memo with a transient fetch failure", async () => {
    const url = `${REG}/pkg/1.0.0`;
    const good = metadataFor("pkg", "1.0.0", {});
    let failNext = true;
    const globals: Record<string, string> = { [BUILD_OPERATION]: "build", [TARGET]: "arm64-apple-macosx15.0" };
    const context = {
      getGlobalString: (name: string) =>
        name in globals
          ? Computable.resolve(SecureString.of(globals[name]))
          : Computable.reject(new Error(`unexpected property: ${name}`)),
      reshape: <T>(_tag: string, file: { readString(): Computable<string> }, convert: (text: string) => T) =>
        file.readString().then(convert),
      fetch: (u: string) => {
        if (u === url && failNext) {
          failNext = false;
          return Computable.reject(new Error("network blip"));
        }
        return u === url ? Computable.resolve(good) : Computable.reject(new Error(`unexpected fetch: ${u}`));
      },
      execution: fakeExecution(),
    } as unknown as TargetContext;
    const repo = npmRepository(REG, context);

    /* The first resolve hits the transient failure. */
    await rejection(() => toPromise(repo.getRequirements("pkg", parseVersion("1.0.0"))));
    /* A retry must re-fetch and succeed — the rejection was not cached. */
    const requirements = await toPromise(repo.getRequirements("pkg", parseVersion("1.0.0")));
    expect(requirements).to.be.an("array");
  });

  it("treats peerDependencies as provided requirements, an optional one binding-only", async () => {
    /* The plugin pattern: the peer joins the joint pin like any requirement
       ("present at a compatible version"); sharing holds by construction in a
       strict closure. An optional-flagged peer ("if present, must match") is
       never auto-installed — npm parity — but is still carried, because the
       requirer has to be able to REACH it when a consumer does provide it. */
    const url = `${REG}/plugin/1.0.0`;
    const meta = metadataFor(
      "plugin",
      "1.0.0",
      { lodash: "^4.0.0" },
      {
        peerDependencies: { eslint: "^9.0.0", typescript: ">=5" },
        peerDependenciesMeta: { typescript: { optional: true } },
      }
    );
    const globals: Record<string, string> = { [BUILD_OPERATION]: "build", [TARGET]: "arm64-apple-macosx15.0" };
    const context = {
      getGlobalString: (name: string) =>
        name in globals
          ? Computable.resolve(SecureString.of(globals[name]))
          : Computable.reject(new Error(`unexpected property: ${name}`)),
      reshape: <T>(_tag: string, file: { readString(): Computable<string> }, convert: (text: string) => T) =>
        file.readString().then(convert),
      fetch: (u: string) => (u === url ? Computable.resolve(meta) : Computable.reject(new Error(`unexpected fetch: ${u}`))),
      execution: fakeExecution(),
    } as unknown as TargetContext;
    const repo = npmRepository(REG, context);

    const requirements = await toPromise(repo.getRequirements("plugin", parseVersion("1.0.0")));
    expect(requirements).to.deep.equal([
      { name: "lodash", versionConstraint: "^4.0.0" },
      { name: "eslint", versionConstraint: "^9.0.0", provided: "expected" },
      { name: "typescript", versionConstraint: ">=5", provided: "optional" },
    ]);
  });

  it("reads legal-but-odd dependency blocks the way npm does", async () => {
    /* A published manifest satisfies the registry, not us: `"dependencies": []`
       means none (reading it positionally would demand a package named `0`),
       and a malformed peer-meta block flags nothing optional. */
    const url = `${REG}/odd/1.0.0`;
    const meta = new FileSet(
      new Map([
        [
          METADATA_FILE,
          MemoryFile.from(
            JSON.stringify({
              name: "odd",
              version: "1.0.0",
              dependencies: [],
              peerDependencies: { eslint: "^9.0.0" },
              peerDependenciesMeta: "nonsense",
              dist: { tarball: `${REG}/tarball/1.0.0.tgz` },
            })
          ),
        ],
      ])
    );
    const globals: Record<string, string> = { [BUILD_OPERATION]: "build", [TARGET]: "arm64-apple-macosx15.0" };
    const context = {
      getGlobalString: (name: string) =>
        name in globals
          ? Computable.resolve(SecureString.of(globals[name]))
          : Computable.reject(new Error(`unexpected property: ${name}`)),
      reshape: <T>(_tag: string, file: { readString(): Computable<string> }, convert: (text: string) => T) =>
        file.readString().then(convert),
      fetch: (u: string) => (u === url ? Computable.resolve(meta) : Computable.reject(new Error(`unexpected fetch: ${u}`))),
      execution: fakeExecution(),
    } as unknown as TargetContext;
    const repo = npmRepository(REG, context);

    const requirements = await toPromise(repo.getRequirements("odd", parseVersion("1.0.0")));
    expect(requirements).to.deep.equal([{ name: "eslint", versionConstraint: "^9.0.0", provided: "expected" }]);
  });

  it("reads an npm: alias dependency as a requirement on the aliased package", async () => {
    /* @isaacs/cliui's shape, reached from anything modern via glob@10: the
       constraint is wrap-ansi's, so it joins the joint pin as an ordinary
       requirement on wrap-ansi — the entry name survives as the alias, being
       the name cliui's own code requires. */
    const url = `${REG}/@isaacs%2fcliui/8.0.2`;
    const meta = metadataFor("@isaacs/cliui", "8.0.2", {
      "string-width": "^5.1.2",
      "wrap-ansi-cjs": "npm:wrap-ansi@^7.0.0",
    });
    const repo = npmRepository(REG, fakeContext("build", { [url]: meta }, []));

    const requirements = await toPromise(repo.getRequirements("@isaacs/cliui", parseVersion("8.0.2")));

    expect(requirements).to.deep.equal([
      { name: "string-width", versionConstraint: "^5.1.2" },
      { name: "wrap-ansi", versionConstraint: "^7.0.0", renameTo: "wrap-ansi-cjs" },
    ]);
  });
});

/** A stub TargetContext serving a project `.npmrc` (the credential source)
 *  through the execution's source FileSource; package()/publish() otherwise don't touch it. */
function npmrcContext(npmrc?: string): TargetContext {
  return {
    target: { name: "@npm" },
    execution: fakeExecution(npmrc),
  } as unknown as TargetContext;
}

/** A publish coordinate: an address (`name:version`) vended by its npm destination. */
function coord(destination: NPMRepository, literal: string): RepositoryPublishRef {
  return destination.getPublishRef(Name.fromLiteral(literal));
}

function publishFileSet(entries: Record<string, string>): FileSet {
  const map = new Map<string, IFile>();
  for (const [name, content] of Object.entries(entries)) {
    map.set(name, MemoryFile.from(content));
  }
  return new FileSet(map);
}

interface CapturedPut {
  method?: string;
  url?: string;
  auth?: string | string[];
  body: string;
}

function captureServer(
  status: number,
  response: string,
  /** The status a GET is answered with, uncaptured; absent, a GET is answered and captured as any request. */
  readStatus?: number
): Promise<{ port: number; captured: () => CapturedPut | undefined; close: () => void }> {
  return new Promise(resolve => {
    let captured: CapturedPut | undefined;
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", c => chunks.push(c));
      req.on("end", () => {
        if (readStatus !== undefined && req.method === "GET") {
          res.writeHead(readStatus, { "content-type": "application/json" });
          return res.end("{}");
        }
        captured = { method: req.method, url: req.url, auth: req.headers.authorization, body: Buffer.concat(chunks).toString() };
        res.writeHead(status, { "content-type": "application/json" });
        res.end(response);
      });
    });
    server.listen(0, "127.0.0.1", () =>
      resolve({ port: (server.address() as AddressInfo).port, captured: () => captured, close: () => server.close() })
    );
  });
}

describe("NPMRepository getPublishRef", () => {
  const repo = new NPMRepository(SecureString.of(REG), npmrcContext());

  it("vends a publish ref for a scoped name:version with an exact version", () => {
    const ref = repo.getPublishRef(Name.fromLiteral("@fabr/core:1.2.3"));
    expect(ref.source).to.equal(repo);
    expect(ref.toString()).to.equal("@fabr/core:1.2.3");
  });

  it("rejects a coordinate that names no version", () => {
    expect(() => repo.getPublishRef(Name.fromLiteral("@fabr/core"))).to.throw(/must name a version/);
  });

  it("rejects a range where a coordinate must pin an exact version", () => {
    expect(() => repo.getPublishRef(Name.fromLiteral("@fabr/core:^1.0.0"))).to.throw(/'\^1.0.0' is not an exact package version/);
  });

  it("names a truncated version as not a version, not as a range", () => {
    /* `0.3` is a valid range (0.3.x) to semver, but the writer meant a version;
     * the message must say what to write, not that a range was found. */
    expect(() => repo.getPublishRef(Name.fromLiteral("@fabr/core:0.3"))).to.throw(/'0.3' is not an exact package version/);
  });
});

describe("NPMRepository publish", () => {
  it("packs a member's tarball without hard links — the registry refuses them", async () => {
    /* fabr dedups identical content as a tar hardlink by default, and npm's
     * registry rejects an upload containing one outright (415, "Hard link is not
     * allowed"). Two identical files in a package are enough to trip it — a pair
     * of generated `.d.ts` stubs did. */
    const repo = new NPMRepository(SecureString.of(REG), npmrcContext());
    const demo = coord(repo, "demo:1.2.3");
    const carrier = await repo.package(
      {
        destination: demo,
        content: publishFileSet({
          "package.json": JSON.stringify({ name: "demo", version: "0.0.0-dev" }),
          "a/runner.d.ts": "export {};\n",
          "b/runner.d.ts": "export {};\n",
        }),
      },
      [demo]
    );

    const tgz = await (await carrier.get("demo-1.2.3.tgz"))!.getBuffer();
    const types: string[] = [];
    const extract = new TarExtract();
    await new Promise<void>((resolve, reject) => {
      extract.on("entry", (header, stream, next) => {
        types.push(header.type ?? "unknown");
        stream.on("end", next);
        stream.resume();
      });
      extract.on("finish", () => resolve());
      extract.on("error", reject);
      Readable.from(zlib.gunzipSync(tgz)).pipe(extract);
    });
    /* The manifest and both identical stubs, each as its own regular entry. */
    expect(types).to.deep.equal(["file", "file", "file"]);
  });

  it("writes a dependency on a variant set as an optional dependency on each of its variants' packages", async () => {
    const repo = new NPMRepository(SecureString.of(REG), npmrcContext());
    const cli = coord(repo, "@acme/tool:1.0.0");
    const linux = repo.variantRef(coord(repo, "@acme/tool-native:1.0.0"), "@acme/tool-native", "@acme/tool-linux-x64");
    const mac = repo.variantRef(coord(repo, "@acme/tool-native:1.0.0"), "@acme/tool-native", "@acme/tool-darwin-arm64");
    expect(linux.toString()).to.equal("@acme/tool-linux-x64:1.0.0");
    expect(() => repo.variantRef(cli, "@acme/tool-native", "@acme/tool-linux-x64")).to.throw(
      /'@acme\/tool:1.0.0' publishes the variant set @acme\/tool-native, so must name it/
    );
    /* Built in the project, the dependency is an optional one on each variant, at no version. */
    const src = publishFileSet({
      "package.json": JSON.stringify({
        name: "@acme/tool",
        dependencies: { left: "^1" },
        optionalDependencies: { "@acme/tool-darwin-arm64": "*", "@acme/tool-linux-x64": "*" },
      }),
    });
    const variantSets = [
      {
        name: "@acme/tool-native",
        dependency: { reference: new ResolvableRef(repo, { name: "@acme/tool-native", versionConstraint: "*" }) },
        variants: [
          { name: "@acme/tool-darwin-arm64", configuration: [] },
          { name: "@acme/tool-linux-x64", configuration: [] },
        ],
      },
    ];
    const carrier = await repo.package({ destination: cli, content: src, variantSets }, [cli, linux, mac]);
    const manifest = JSON.parse(await (await carrier.get("package.json"))!.readString());
    expect(manifest.dependencies).to.deep.equal({ left: "^1" });
    expect(manifest.optionalDependencies).to.deep.equal({ "@acme/tool-darwin-arm64": "1.0.0", "@acme/tool-linux-x64": "1.0.0" });
    /* Published after the variants' packages. */
    expect([...carrier.dependsOn].sort()).to.deep.equal(["@acme/tool-darwin-arm64", "@acme/tool-linux-x64"]);
  });

  it("pins a variant at the version another npm registry publishes it at", async () => {
    const repo = new NPMRepository(SecureString.of(REG), npmrcContext());
    const other = new NPMRepository(SecureString.of("https://other.example.com"), npmrcContext());
    const cli = coord(repo, "tool:1.0.0");
    const linux = other.variantRef(coord(other, "tool-native:2.0.0"), "tool-native", "tool-linux-x64");
    const src = publishFileSet({ "package.json": JSON.stringify({ name: "tool", optionalDependencies: { "tool-linux-x64": "*" } }) });
    const variantSets = [
      {
        name: "tool-native",
        dependency: { reference: new ResolvableRef(repo, { name: "tool-native", versionConstraint: "*" }) },
        variants: [{ name: "tool-linux-x64", configuration: [] }],
      },
    ];
    const carrier = await repo.package({ destination: cli, content: src, variantSets }, [cli, linux]);
    const manifest = JSON.parse(await (await carrier.get("package.json"))!.readString());
    expect(manifest.optionalDependencies).to.deep.equal({ "tool-linux-x64": "2.0.0" });
  });

  it("publishes a guarded variant with its guard's gates, which must admit what was built", async () => {
    const repo = new NPMRepository(SecureString.of(REG), npmrcContext());
    const linux = repo.variantRef(coord(repo, "tool-native:1.0.0"), "tool-native", "tool-linux-x64");
    const built = (gates: Record<string, string[]>): FileSet =>
      publishFileSet({ "package.json": JSON.stringify({ name: "tool-bin", ...gates }), "bin/tool": "x" });
    const published = async (content: FileSet, variant: PublishMember["variant"]): Promise<Record<string, unknown>> => {
      const carrier = await repo.package({ destination: linux, content, variant }, [linux]);
      return JSON.parse(await (await carrier.get("package.json"))!.readString()) as Record<string, unknown>;
    };
    const guard = {
      guard: [["TARGET", "x86_64-*-linux*"]] as const,
      configuration: [["TARGET", "x86_64-unknown-linux-gnu"]] as const,
    };
    /* The guard admits Android too (`x86_64-unknown-linux-android`); the build runs on Linux alone. */
    const statically = await published(built({ os: ["linux"], cpu: ["x64"] }), guard);
    expect(statically).to.deep.include({ os: ["linux"], cpu: ["x64"] });
    expect(statically).to.not.have.property("libc");
    /* Built against glibc, it is published for glibc, which the guard admits. */
    expect(await published(built({ os: ["linux"], cpu: ["x64"], libc: ["glibc"] }), guard)).to.deep.include({ libc: ["glibc"] });
    /* A gate the content states by exclusion narrows by it. */
    expect(await published(built({ os: ["!win32"], cpu: ["x64"] }), guard)).to.deep.include({ os: ["android", "linux"] });
    /* With no native code to read, the guard alone. */
    expect(await published(built({}), guard)).to.deep.include({ os: ["android", "linux"], cpu: ["x64"] });
    const wrong = await rejection(() => published(built({ os: ["linux"], cpu: ["arm64"] }), guard));
    expect(String(wrong)).to.include("its guard admits no cpu it was built for (arm64)");
    /* Unguarded, it is selected by its configuration, which may set nothing npm cannot express. */
    const staged = await rejection(() =>
      published(built({ os: ["linux"], cpu: ["x64"] }), {
        configuration: [
          ["TARGET", "x86_64-unknown-linux-gnu"],
          ["STAGE", "1"],
        ],
      })
    );
    expect(String(staged)).to.include("npm cannot publish a variant selected by STAGE");
  });

  it("packages with version+dep rewrite and PUTs the libnpmpublish envelope", async () => {
    const server = await captureServer(201, "{}");
    try {
      /* The credential comes from a project `.npmrc` keyed by the registry
       * (env substitution + per-registry keys are covered in NPMAuth.test). */
      const repo = new NPMRepository(
        SecureString.of(`http://127.0.0.1:${server.port}`),
        npmrcContext(`//127.0.0.1:${server.port}/:_authToken=tok123`)
      );
      const src = publishFileSet({
        "package.json": JSON.stringify({ name: "demo", version: "0.0.0-dev", dependencies: { "@scope/dep": "*", left: "^1" } }),
        "index.js": "module.exports = 1;\n",
      });

      /* The release spans destinations: `@scope/dep` is a member of the sync but
       * not of this batch (published to another npm registry) — its dep is still
       * rewritten. */
      const other = new NPMRepository(SecureString.of(REG), npmrcContext());
      const demo = coord(repo, "demo:1.2.3");
      const release = [demo, coord(other, "@scope/dep:2.0.0")];
      const carrier = await repo.package({ destination: demo, content: src }, release);

      /* The carrier IS the wire artifact, with the manifest rewritten (versionless
       * content → coordinate version; a release member dep → its assigned version;
       * a non-member dep left alone), providing its name and recording the member
       * dep for upload ordering. */
      expect(await carrier.get("demo-1.2.3.tgz")).to.not.equal(undefined);
      const manifest = JSON.parse(await (await carrier.get("package.json"))!.readString());
      expect(manifest.version).to.equal("1.2.3");
      expect(manifest.dependencies["@scope/dep"]).to.equal("^2.0.0");
      expect(manifest.dependencies.left).to.equal("^1");
      expect(carrier.destination).to.equal(demo);
      expect(carrier.provides).to.equal("demo");
      expect([...carrier.dependsOn]).to.deep.equal(["@scope/dep"]);

      expect(await repo.publish(carrier, SILENT_REPORT)).to.equal("published");

      const put = server.captured()!;
      expect(put.method).to.equal("PUT");
      expect(put.url).to.equal("/demo");
      expect(put.auth).to.equal("Bearer tok123");
      const envelope = JSON.parse(put.body);
      expect(envelope._id).to.equal("demo");
      expect(envelope["dist-tags"]).to.deep.equal({ latest: "1.2.3" });
      const version = envelope.versions["1.2.3"];
      expect(version.dist.integrity).to.match(/^sha512-/);
      expect(version.dist.shasum).to.match(/^[0-9a-f]{40}$/);
      expect(version.dist.tarball).to.equal(`http://127.0.0.1:${server.port}/demo/-/demo-1.2.3.tgz`);
      expect(envelope._attachments["demo-1.2.3.tgz"].content_type).to.equal("application/octet-stream");
    } finally {
      server.close();
    }
  });

  it("PUTs a scoped name percent-encoded, attachment keyed by the scoped basename", async () => {
    const server = await captureServer(201, "{}");
    try {
      const repo = new NPMRepository(SecureString.of(`http://127.0.0.1:${server.port}`), npmrcContext());
      const src = publishFileSet({ "package.json": JSON.stringify({ name: "@fabr/core", version: "0" }) });
      const destination = coord(repo, "@fabr/core:0.1.0");
      const carrier = await repo.package({ destination, content: src }, [destination]);
      await repo.publish(carrier, SILENT_REPORT);
      const put = server.captured()!;
      expect(put.url).to.equal("/@fabr%2fcore");
      expect(JSON.parse(put.body)._attachments["@fabr/core-0.1.0.tgz"]).to.not.equal(undefined);
    } finally {
      server.close();
    }
  });

  it("requests the repository's declared access level in the envelope", async () => {
    const server = await captureServer(201, "{}");
    try {
      /* Access is a property of the publish destination (the repository decl),
       * never of the package — the default (no access) leaves it to the registry. */
      const repo = new NPMRepository(SecureString.of(`http://127.0.0.1:${server.port}`), npmrcContext(), "public");
      const src = publishFileSet({ "package.json": JSON.stringify({ name: "@fabr/core", version: "0" }) });
      const destination = coord(repo, "@fabr/core:0.1.0");
      const carrier = await repo.package({ destination, content: src }, [destination]);
      await repo.publish(carrier, SILENT_REPORT);
      expect(JSON.parse(server.captured()!.body).access).to.equal("public");
    } finally {
      server.close();
    }
  });

  it("stages a publish where the repository stages, and annotates the task with the stage id", async () => {
    const server = await captureServer(201, '{"stageId":"5f2c9a0e-1111-4222-8333-944444444444"}', 404);
    try {
      const repo = new NPMRepository(
        SecureString.of(`http://127.0.0.1:${server.port}`),
        npmrcContext(`//127.0.0.1:${server.port}/:_authToken=tok123`),
        null,
        undefined,
        undefined,
        true,
        undefined,
        true
      );
      const src = publishFileSet({ "package.json": JSON.stringify({ name: "demo", version: "0" }) });
      const destination = coord(repo, "demo:1.0.0");
      const carrier = await repo.package({ destination, content: src }, [destination]);
      const annotations: string[] = [];
      expect(await repo.publish(carrier, { ...SILENT_REPORT, annotate: text => annotations.push(text) })).to.equal("staged");
      const post = server.captured()!;
      expect([post.method, post.url, post.auth]).to.deep.equal(["POST", "/-/stage/package/demo", "Bearer tok123"]);
      expect(annotations).to.deep.equal(["stage 5f2c9a0e-1111-4222-8333-944444444444"]);
    } finally {
      server.close();
    }
  });

  it("treats a 409 (version already present) as the already-synced outcome, not an error", async () => {
    const server = await captureServer(409, '{"error":"cannot modify pre-existing version"}');
    try {
      const repo = new NPMRepository(SecureString.of(`http://127.0.0.1:${server.port}`), npmrcContext());
      const src = publishFileSet({ "package.json": JSON.stringify({ name: "demo", version: "0" }) });
      const destination = coord(repo, "demo:1.0.0");
      const carrier = await repo.package({ destination, content: src }, [destination]);
      expect(await repo.publish(carrier, SILENT_REPORT)).to.equal("already-synced");
    } finally {
      server.close();
    }
  });

  it("treats npmjs's 403 over-publish refusal as already-synced too", async () => {
    /* The real npmjs shape for an existing version — a 403, not a 409. Other
     * 403s (permissions, restricted access) stay errors. */
    const server = await captureServer(
      403,
      '{"success":false,"error":"You cannot publish over the previously published versions: 1.0.0."}'
    );
    try {
      const repo = new NPMRepository(SecureString.of(`http://127.0.0.1:${server.port}`), npmrcContext());
      const src = publishFileSet({ "package.json": JSON.stringify({ name: "demo", version: "0" }) });
      const destination = coord(repo, "demo:1.0.0");
      const carrier = await repo.package({ destination, content: src }, [destination]);
      expect(await repo.publish(carrier, SILENT_REPORT)).to.equal("already-synced");
    } finally {
      server.close();
    }
  });

  it("rejects a member whose dependency has no version — built here but not in the sync", async () => {
    const repo = new NPMRepository(SecureString.of(REG), npmrcContext());
    const src = publishFileSet({
      "package.json": JSON.stringify({ name: "demo", version: "0", dependencies: { orphan: "*" } }),
    });
    const destination = coord(repo, "demo:1.0.0");
    /* `orphan` is a versionless built dep and the release doesn't publish it:
     * the published manifest would carry an unconstrained requirement. */
    const err = await rejection(() => toPromise(repo.package({ destination, content: src }, [destination])));
    expect(err.message).to.match(/no version to record for 'orphan'/);
  });

  it("prefers this destination's own assignment when the release assigns a dep two versions", async () => {
    const repo = new NPMRepository(SecureString.of(REG), npmrcContext());
    const other = new NPMRepository(SecureString.of(REG), npmrcContext());
    const app = coord(repo, "app:1.0.0");
    const base1 = coord(repo, "base:1.0.0");
    const base2 = coord(other, "base:2.0.0"); /* the other registry's line */
    const carrier = await repo.package(
      {
        destination: app,
        content: publishFileSet({ "package.json": JSON.stringify({ name: "app", dependencies: { base: "*" } }) }),
      },
      [app, base1, base2]
    );
    /* app publishes alongside base@1.0.0 here — its consumers resolve THIS
     * registry's line, so that is the version its manifest declares. */
    const manifest = JSON.parse(await (await carrier.get("package.json"))!.readString());
    expect(manifest.dependencies.base).to.equal("^1.0.0");
  });

  it("rejects a dep the release assigns two versions when neither is at this destination", async () => {
    const repo = new NPMRepository(SecureString.of(REG), npmrcContext());
    const other = new NPMRepository(SecureString.of(REG), npmrcContext());
    const app = coord(repo, "app:1.0.0");
    const content = publishFileSet({ "package.json": JSON.stringify({ name: "app", dependencies: { base: "*" } }) });
    /* base goes to two OTHER registries at different versions: this destination
     * has no line of its own to prefer, and there is no single release-wide
     * version — which one app's consumers would resolve is unknowable. */
    const err = await rejection(() =>
      toPromise(repo.package({ destination: app, content }, [app, coord(other, "base:1.0.0"), coord(other, "base:2.0.0")]))
    );
    expect(err.message).to.match(/no version to record for 'base'/);
  });

  it("rewrites a dependency on a target published under another name to npm's alias form", async () => {
    const repo = new NPMRepository(SecureString.of(REG), npmrcContext());
    const app = coord(repo, "app:1.0.0");
    const widgets = coord(repo, "@acme/widgets:1.2.0");
    const content = publishFileSet({
      "package.json": JSON.stringify({ name: "app", dependencies: { widgets: "*" }, peerDependencies: { widgets: "*" } }),
    });
    /* The release publishes target `widgets` as @acme/widgets: app's code
     * imports `widgets`, so the dependency keeps that name and aliases it. */
    const carrier = await repo.package({ destination: app, content }, [app, widgets], new Map([["widgets", [widgets]]]));
    const manifest = JSON.parse(await (await carrier.get("package.json"))!.readString());
    expect(manifest.dependencies.widgets).to.equal("npm:@acme/widgets@^1.2.0");
    expect(manifest.peerDependencies.widgets).to.equal("npm:@acme/widgets@1.2.0");
    expect(carrier.dependsOn).to.deep.equal(["@acme/widgets"]);
  });

  it("rewrites a dependency on a sibling under another name to the version the release publishes it at", async () => {
    const repo = new NPMRepository(SecureString.of(REG), npmrcContext());
    const widgets = coord(repo, "@acme/widgets:1.0.0");
    const core = coord(repo, "@acme/core:1.4.0");
    /* `deps = @acme/core -> core;` builds the alias form, with no version of its own. */
    const content = publishFileSet({
      "package.json": JSON.stringify({ name: "@acme/widgets", dependencies: { core: "npm:@acme/core@*" } }),
    });
    const carrier = await repo.package({ destination: widgets, content }, [widgets, core], new Map([["@acme/core", [core]]]));
    const manifest = JSON.parse(await (await carrier.get("package.json"))!.readString());
    expect(manifest.dependencies.core).to.equal("npm:@acme/core@^1.4.0");
    expect(carrier.dependsOn).to.deep.equal(["@acme/core"]);
  });

  it("refuses a dependency on a sibling under another name that the release doesn't publish", async () => {
    const repo = new NPMRepository(SecureString.of(REG), npmrcContext());
    const widgets = coord(repo, "@acme/widgets:1.0.0");
    const content = publishFileSet({
      "package.json": JSON.stringify({ name: "@acme/widgets", dependencies: { core: "npm:@acme/core@*" } }),
    });
    const err = await rejection(() => toPromise(repo.package({ destination: widgets, content }, [widgets], new Map())));
    expect(err.message).to.match(/no version to record for 'core'/);
  });

  it("rewrites by the release-wide assignment when twins share one version", async () => {
    const repo = new NPMRepository(SecureString.of(REG), npmrcContext());
    const other = new NPMRepository(SecureString.of(REG), npmrcContext());
    const app = coord(repo, "app:1.0.0");
    const content = publishFileSet({ "package.json": JSON.stringify({ name: "app", dependencies: { base: "*" } }) });
    /* base is published to two registries at the SAME version (maintained in
     * sync): one distinct version, so the rewrite is well-defined. */
    const carrier = await repo.package({ destination: app, content }, [app, coord(other, "base:1.5.0"), coord(other, "base:1.5.0")]);
    const manifest = JSON.parse(await (await carrier.get("package.json"))!.readString());
    expect(manifest.dependencies.base).to.equal("^1.5.0");
  });

  it("pins a peerDependency to a co-member's exact version, not a caret", async () => {
    const repo = new NPMRepository(SecureString.of(REG), npmrcContext());
    const app = coord(repo, "app:1.0.0");
    const base = coord(repo, "base:1.5.0");
    const carrier = await repo.package(
      {
        destination: app,
        content: publishFileSet({ "package.json": JSON.stringify({ name: "app", peerDependencies: { base: "*" } }) }),
      },
      [app, base]
    );
    /* A peer is singleton-by-identity: the consumer must supply THIS exact
     * instance, so it pins exact where a plain dependency takes a caret. */
    const manifest = JSON.parse(await (await carrier.get("package.json"))!.readString());
    expect(manifest.peerDependencies.base).to.equal("1.5.0");
  });
});

/** A registry answering each `METHOD path` from `routes` with its status and
 *  body (404 otherwise), recording every request it receives. */
function routedServer(
  routes: Record<string, readonly [number, string]>
): Promise<{ port: number; requests: CapturedPut[]; close: () => void }> {
  return new Promise(resolve => {
    const requests: CapturedPut[] = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", c => chunks.push(c));
      req.on("end", () => {
        requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: Buffer.concat(chunks).toString() });
        const [status, body] = routes[`${req.method} ${req.url}`] ?? [404, '{"error":"not found"}'];
        res.writeHead(status, { "content-type": "application/json" });
        res.end(body);
      });
    });
    server.listen(0, "127.0.0.1", () =>
      resolve({ port: (server.address() as AddressInfo).port, requests, close: () => server.close() })
    );
  });
}

describe("NPMRepository trusted publishing", () => {
  const EXCHANGE = "POST /-/npm/v1/oidc/token/exchange/package/@fabr%2fcore";
  const PUT = "PUT /@fabr%2fcore";

  /** Publish @fabr/core@0.1.0 to the registry on `port`, the run's identity
   *  issuing `id-token` and recording each audience asked for. */
  async function publishWithIdentity(port: number, audiences: string[], npmrc?: string): Promise<string> {
    const context = npmrcContext(npmrc);
    context.execution.identityProvider = {
      token: (audience: string) => {
        audiences.push(audience);
        return Computable.resolve("id-token");
      },
    };
    const repo = new NPMRepository(SecureString.of(`http://127.0.0.1:${port}`), context);
    const destination = coord(repo, "@fabr/core:0.1.0");
    const src = publishFileSet({ "package.json": JSON.stringify({ name: "@fabr/core", version: "0" }) });
    const carrier = await repo.package({ destination, content: src }, [destination]);
    return toPromise(repo.publish(carrier, SILENT_REPORT));
  }

  it("publishes with the token the registry exchanges the identity for", async () => {
    const server = await routedServer({ [EXCHANGE]: [201, '{"token":"exchanged"}'], [PUT]: [201, "{}"] });
    try {
      const audiences: string[] = [];
      const status = await publishWithIdentity(server.port, audiences, `//127.0.0.1:${server.port}/:_authToken=stored`);
      expect(status).to.equal("published");
      expect(audiences).to.deep.equal(["npm:127.0.0.1"]);
      const [exchange, put] = server.requests;
      expect(exchange.auth).to.equal("Bearer id-token");
      expect(`${put.method} ${put.url}`).to.equal(PUT);
      expect(put.auth).to.equal("Bearer exchanged");
    } finally {
      server.close();
    }
  });

  it("publishes with the .npmrc credential where the registry refuses the exchange", async () => {
    const server = await routedServer({
      [EXCHANGE]: [404, '{"message":"no trusted publisher is configured"}'],
      [PUT]: [201, "{}"],
    });
    try {
      const status = await publishWithIdentity(server.port, [], `//127.0.0.1:${server.port}/:_authToken=stored`);
      expect(status).to.equal("published");
      expect(server.requests[1].auth).to.equal("Bearer stored");
    } finally {
      server.close();
    }
  });

  it("says why trusted publishing was refused when the publish then fails", async () => {
    const server = await routedServer({
      [EXCHANGE]: [404, '{"message":"no trusted publisher is configured"}'],
      [PUT]: [401, '{"error":"unauthorized"}'],
    });
    try {
      const err = await rejection(() => publishWithIdentity(server.port, []));
      expect(err.message).to.contain("failed (401)");
      expect(helpText(err)).to.contain("trusted publishing was refused for @fabr/core: no trusted publisher is configured (404)");
    } finally {
      server.close();
    }
  });

  it("fails without publishing where the exchange fails at the registry", async () => {
    const server = await routedServer({ [EXCHANGE]: [503, "unavailable"], [PUT]: [201, "{}"] });
    try {
      const err = await rejection(() => publishWithIdentity(server.port, [], `//127.0.0.1:${server.port}/:_authToken=stored`));
      expect(err.message).to.contain("trusted publishing for @fabr/core");
      expect(err.message).to.contain("(503)");
      expect(server.requests.map(r => r.method)).to.deep.equal(["POST"]);
    } finally {
      server.close();
    }
  });

  it("never sends either token in what a failure reports", async () => {
    const server = await routedServer({ [EXCHANGE]: [201, '{"token":"exchanged"}'], [PUT]: [500, "registry down"] });
    try {
      const err = await rejection(() => publishWithIdentity(server.port, []));
      const reported = `${err.message}\n${helpText(err)}`;
      expect(reported).to.not.contain("exchanged");
      expect(reported).to.not.contain("id-token");
    } finally {
      server.close();
    }
  });
});

describe("NPMRepository provenance", () => {
  const EXCHANGE = "POST /-/npm/v1/oidc/token/exchange/package/@fabr%2fcore";
  const VISIBILITY = "GET /-/package/@fabr%2fcore/visibility";
  const FULCIO = "POST /api/v2/signingCert";
  const REKOR = "POST /api/v1/log/entries";
  const PUT = "PUT /@fabr%2fcore";
  /** A certificate for the fake Fulcio to issue. */
  const CERTIFICATE = `-----BEGIN CERTIFICATE-----
MIIBJzCBzgIJAJfJvFEElpo7MAoGCCqGSM49BAMCMBsxGTAXBgNVBAMMEGZhYnIt
dGVzdC1mdWxjaW8wIBcNMjYxMTExMDI0MzAxWhgPMjEyNjEwMTgwMjQzMDFaMBsx
GTAXBgNVBAMMEGZhYnItdGVzdC1mdWxjaW8wWTATBgcqhkjOPQIBBggqhkjOPQMB
BwNCAASixLPyPpMtg39bfwejfBKj1fZfJH4IYZh8DuVlD4eeBDQ/QjcYynjEQnvu
i5oBWk0tSGCd0oy2JZXic3fOO7uuMAoGCCqGSM49BAMCA0gAMEUCIQD8lycWVf8S
07g74WFv3ck8l+7FcyjjHWIjU6S31EwhtAIgZPDNsOQR9elPe7TNMzUFq6SzylrL
SZmsJo0cKcK3owM=
-----END CERTIFICATE-----
`;
  const SIGNING_ROUTES: Record<string, readonly [number, string]> = {
    [EXCHANGE]: [201, '{"token":"exchanged"}'],
    [FULCIO]: [201, JSON.stringify({ signedCertificateEmbeddedSct: { chain: { certificates: [CERTIFICATE] } } })],
    [REKOR]: [
      201,
      JSON.stringify({
        uuid: {
          body: Buffer.from('{"kind":"dsse","apiVersion":"0.0.1"}').toString("base64"),
          integratedTime: 1,
          logID: "00",
          logIndex: 7,
        },
      }),
    ],
    [PUT]: [201, "{}"],
  };

  /** Make an unsigned JWT whose payload is `claims`. */
  function jwt(claims: Record<string, unknown>): string {
    const part = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");
    return `${part({ alg: "RS256" })}.${part(claims)}.signature`;
  }

  /** Publish @fabr/core@0.1.0 from a CI job building a repository of
   *  `visibility`, to the registry on `port`, which serves Sigstore too. */
  async function publishFromRun(
    port: number,
    options: { visibility?: string; access?: "public" | "restricted" | null; provenance?: boolean; repository?: string } = {}
  ): Promise<string[]> {
    const context = npmrcContext();
    const sigstoreToken = jwt({ sub: "repo:fabr/fabr:ref:refs/tags/v0.1.0" });
    context.execution.identityProvider = {
      token: (audience: string) => Computable.resolve(audience === "sigstore" ? sigstoreToken : "id-token"),
      build: {
        statementType: "https://in-toto.io/Statement/v1",
        predicateType: "https://slsa.dev/provenance/v1",
        predicate: { runDetails: { metadata: { invocationId: "https://github.com/fabr/fabr/actions/runs/303/attempts/1" } } },
        sourceRepository: "https://github.com/fabr/fabr",
        isPublicSource: () => Computable.resolve((options.visibility ?? "public") === "public"),
      },
    };
    const url = `http://127.0.0.1:${port}`;
    const repo = new NPMRepository(
      SecureString.of(url),
      context,
      options.access === undefined ? "public" : options.access,
      undefined,
      undefined,
      options.provenance ?? true,
      {
        fulcioUrl: url,
        rekorUrl: url,
      }
    );
    const destination = coord(repo, "@fabr/core:0.1.0");
    const manifest = { name: "@fabr/core", version: "0", repository: options.repository ?? "https://github.com/fabr/fabr" };
    if (options.repository === "") {
      delete (manifest as { repository?: string }).repository;
    }
    const carrier = await repo.package({ destination, content: publishFileSet({ "package.json": JSON.stringify(manifest) }) }, [
      destination,
    ]);
    const annotations: string[] = [];
    await toPromise(repo.publish(carrier, { ...SILENT_REPORT, annotate: text => annotations.push(text) }));
    return annotations;
  }

  function envelopeOf(server: { requests: CapturedPut[] }): { _attachments: Record<string, { content_type: string; data: string }> } {
    return JSON.parse(server.requests.find(r => r.method === "PUT")!.body);
  }

  it("attaches a signed statement of the run to a public package", async () => {
    const server = await routedServer({ ...SIGNING_ROUTES, [VISIBILITY]: [200, '{"public":true}'] });
    try {
      expect(await publishFromRun(server.port)).to.deep.equal(["provenance"]);
      const attachment = envelopeOf(server)._attachments["@fabr/core-0.1.0.sigstore"];
      expect(attachment.content_type).to.equal("application/vnd.dev.sigstore.bundle.v0.3+json");
      const bundle = JSON.parse(attachment.data);
      const statement = JSON.parse(Buffer.from(bundle.dsseEnvelope.payload, "base64").toString());
      const tarball = Buffer.from(envelopeOf(server)._attachments["@fabr/core-0.1.0.tgz"].data, "base64");
      expect(statement.subject).to.deep.equal([
        { name: "pkg:npm/%40fabr/core@0.1.0", digest: { sha512: crypto.createHash("sha512").update(tarball).digest("hex") } },
      ]);
      expect(statement.predicate.runDetails.metadata.invocationId).to.equal(
        "https://github.com/fabr/fabr/actions/runs/303/attempts/1"
      );
      expect(bundle.verificationMaterial.tlogEntries[0].logIndex).to.equal("7");
    } finally {
      server.close();
    }
  });

  it("attaches one to a new package published public", async () => {
    const server = await routedServer(SIGNING_ROUTES);
    try {
      await publishFromRun(server.port);
      expect(envelopeOf(server)._attachments["@fabr/core-0.1.0.sigstore"]).to.not.equal(undefined);
    } finally {
      server.close();
    }
  });

  for (const [what, options, routes] of [
    ["from a private repository", { visibility: "private" }, {}],
    ["for a package that is not public", {}, { [VISIBILITY]: [200, '{"public":false}'] }],
    ["for a new package not published public", { access: null }, {}],
    ["where the repository turns it off", { provenance: false }, { [VISIBILITY]: [200, '{"public":true}'] }],
  ] as const) {
    it(`publishes without a statement ${what}`, async () => {
      const server = await routedServer({ ...SIGNING_ROUTES, ...routes });
      try {
        expect(await publishFromRun(server.port, options)).to.deep.equal([]);
        expect(Object.keys(envelopeOf(server)._attachments)).to.deep.equal(["@fabr/core-0.1.0.tgz"]);
        expect(server.requests.map(r => r.url)).to.not.include("/api/v2/signingCert");
      } finally {
        server.close();
      }
    });
  }

  it("fails without publishing where signing fails", async () => {
    const server = await routedServer({ ...SIGNING_ROUTES, [VISIBILITY]: [200, '{"public":true}'], [REKOR]: [503, "unavailable"] });
    try {
      const err = await rejection(() => publishFromRun(server.port));
      expect(err.message).to.match(/^Rekor at .* failed \(503\)/);
      expect(server.requests.map(r => r.method)).to.not.include("PUT");
    } finally {
      server.close();
    }
  });

  it("fails without publishing where the package names no repository", async () => {
    const server = await routedServer({ ...SIGNING_ROUTES, [VISIBILITY]: [200, '{"public":true}'] });
    try {
      const err = await rejection(() => publishFromRun(server.port, { repository: "" }));
      expect(err.message).to.equal("cannot publish @fabr/core@0.1.0 with provenance: its package.json names no repository");
      expect(helpText(err)).to.contain("metadata = { repository = https://github.com/fabr/fabr; }");
      expect(server.requests.map(r => r.method)).to.not.include("PUT");
    } finally {
      server.close();
    }
  });
});

/** Like fakeContext, but records the auth headers passed with each fetch and
 *  serves a project `.npmrc` (the credential source), so a test can assert which
 *  requests carried the registry credential. */
function authCapturingContext(
  operation: string,
  served: Record<string, FileSet>,
  captured: Record<string, Record<string, string> | undefined>,
  npmrc?: string
): TargetContext {
  const globals: Record<string, string> = { [BUILD_OPERATION]: operation, [TARGET]: "arm64-apple-macosx15.0" };
  return {
    operation,
    getGlobalString: (name: string) =>
      name in globals
        ? Computable.resolve(SecureString.of(globals[name]))
        : Computable.reject(new Error(`unexpected property: ${name}`)),
    memoize: (_tag: string, _key: string, fn: () => Computable<FileSet>) => fn(),
    runTask: <T>(_task: unknown, run: () => Computable<T>) => run(),
    reshape: <T>(_tag: string, file: { readString(): Computable<string> }, convert: (text: string) => T) =>
      file.readString().then(convert),
    fetch: (_cacheKey: string, _tag: string, request: () => Computable<IFetchRequest>) =>
      request().then(({ url: requested, headers, credential }): Computable<FileSet> => {
        const url = requested.toUnmaskedString();
        const head = { method: "GET", url, headers: new Map(Object.entries(headers ?? {})) };
        return (credential === undefined ? Computable.resolve(undefined) : credential.authorize(head)).then(added => {
          const sent = { ...headers, ...Object.fromEntries(added ?? []) };
          delete sent.accept;
          captured[url] = sent;
          return url in served ? Computable.resolve(served[url]) : Computable.reject(new Error(`unexpected fetch: ${url}`));
        });
      }),
    resolveVersionTarget: (_reader: unknown, selection: unknown) => Computable.resolve(selection),
    execution: fakeExecution(npmrc),
  } as unknown as TargetContext;
}

describe("NPMRepository read authentication", () => {
  it("sends the registry credential on same-host reads, but never to an off-host tarball", async () => {
    const captured: Record<string, Record<string, string> | undefined> = {};
    const metadataUrl = `${REG}/left-pad/1.2.0`;
    const cdnTarball = "https://cdn.example.net/left-pad-1.2.0.tgz";
    const meta = {
      name: "left-pad",
      version: "1.2.0",
      dependencies: {},
      dist: { tarball: cdnTarball, integrity: "", shasum: "", signatures: [] },
    };
    const served = {
      [metadataUrl]: new FileSet(new Map([[METADATA_FILE, MemoryFile.from(JSON.stringify(meta))]])),
      [cdnTarball]: packageTarball(),
    };
    const repo = npmRepository(
      REG,
      authCapturingContext(FILES_OPERATION, served, captured, "//registry.example.org/:_authToken=secret-token")
    );
    const ref = refOf(lookUp(repo, Name.fromLiteral("left-pad:1.2.0")));

    await toPromise(drive(repo, [ref]));

    /* Metadata is on the registry host → authenticated; the tarball is on a
     * different host (a CDN whose url came from the metadata) → no credential
     * (empty header set, never the registry token). */
    expect(captured[metadataUrl]).to.deep.equal({ Authorization: "Bearer secret-token" });
    expect(captured[cdnTarball]).to.deep.equal({});
  });

  it("sends no auth header when no credential is configured (public access)", async () => {
    const captured: Record<string, Record<string, string> | undefined> = {};
    const metadataUrl = `${REG}/left-pad/1.2.0`;
    const served = {
      [metadataUrl]: metadataFor("left-pad", "1.2.0", {}),
      [`${REG}/tarball/1.2.0.tgz`]: packageTarball(),
    };
    const repo = npmRepository(REG, authCapturingContext(FILES_OPERATION, served, captured));
    const ref = refOf(lookUp(repo, Name.fromLiteral("left-pad:1.2.0")));

    await toPromise(drive(repo, [ref]));

    expect(captured[metadataUrl]).to.deep.equal({});
  });
});

describe("override markers", () => {
  /* A conflict fixture: A wants C ~1.5.0 (capped below 2), B wants C ^2.5.0 —
   * jointly unsatisfiable, principal C@2.5.0, repairing fork C@1.5.0. */
  const served: Record<string, FileSet | Error> = {
    [`${REG}/A/1.1.0`]: metadataFor("A", "1.1.0", { C: "~1.5.0" }, { dist: tarballDist("a") }),
    [`${REG}/B/1.2.0`]: metadataFor("B", "1.2.0", { C: "^2.5.0" }, { dist: tarballDist("b") }),
    [`${REG}/C/1.5.0`]: metadataFor("C", "1.5.0", {}, { dist: tarballDist("c1") }),
    [`${REG}/C/2.5.0`]: metadataFor("C", "2.5.0", {}, { dist: tarballDist("c2") }),
    [`${REG}/D/1.0.0`]: metadataFor("D", "1.0.0", {}, { dist: tarballDist("d") }),
    [`${REG}/tarball/a.tgz`]: packageTarball(),
    [`${REG}/tarball/b.tgz`]: packageTarball(),
    [`${REG}/tarball/c1.tgz`]: packageTarball("v1.5.0.marker"),
    [`${REG}/tarball/c2.tgz`]: packageTarball("v2.5.0.marker"),
    [`${REG}/tarball/d.tgz`]: packageTarball(),
  };
  function tarballDist(stem: string): Record<string, unknown> {
    return { tarball: `${REG}/tarball/${stem}.tgz`, integrity: "", shasum: "", signatures: [] };
  }
  /* Parsed, not fromLiteral: a written `?` marker arrives as a trailing GLOB
   * part (the lexer's reading), which the version split folds back — the
   * fidelity this harness must exercise. */
  /* Refs stamped with the alias a build file would have written them under,
   * so suggestions render pasteably. */
  const refsFor = (repo: NPMRepository, names: string[]): ResolvableRef[] =>
    names.map(name => refOf(lookUp(repo, parseName(name))).withRepositoryName("@npm"));

  it("judges a collection whose every reference is a projection kept in its package", async () => {
    /* A needs C ~1.5 and B needs C ^2.5, so two versions of C ship. Each
     * reference selects a file and is kept in its package, not extracted. */
    const repo = npmRepository(REG, fakeContext("build", served, []));
    const context = machineryContexts.get(repo)! as unknown as ResolutionContext;
    const whole = await toPromise(collectLists(context, [refsFor(repo, ["A:1.1.0", "B:1.2.0"])])).then(
      () => "accepted",
      (err: Error) => err.message
    );
    const projected = await toPromise(
      collectLists(context, [refsFor(repo, ["A:1.1.0:index.js", "B:1.2.0:index.js"])], undefined, [false])
    ).then(
      () => "accepted",
      (err: Error) => err.message
    );
    expect(whole).to.contain("Resolution requires multiple versions of the same package:");
    expect(projected).to.contain("Resolution requires multiple versions of the same package:");
  });

  it("a '?' pair — principal and fork — sanctions the coexistence in a strict delivery", async () => {
    const repo = npmRepository(REG, fakeContext("build", served, []));
    const delivered = await toPromise(drive(repo, refsFor(repo, ["A:1.1.0", "B:1.2.0", "C:2.5.0?", "C:1.5.0?"])));
    /* The alternates are requirements of the resolution and resolve to nothing
     * themselves — the fork arrives nested inside the canonical closure (under
     * A, whose edge needs it). */
    expect(delivered).to.have.lengthOf(2);
    const a = delivered[0] as PackageFileSet;
    const nested = a.packages;
    expect(nested.map(dep => `${dep.packageName}@${dep.version}`)).to.contain("C@1.5.0");
    /* And a layout holds both, each linked beside the requirer whose edge
     * binds it. */
    const assembled = new Map(assembleNodeModules(delivered.filter(set => set instanceof FileSet)));
    expect((assembled.get(".fabr/B@1.2.0/node_modules/C") as SymlinkFile).target).to.equal("../../C@2.5.0/node_modules/C");
    expect((assembled.get(".fabr/A@1.1.0/node_modules/C") as SymlinkFile).target).to.equal("../../C@1.5.0/node_modules/C");
  });

  it("an exact unmarked pin of the principal completes the sanction too (the catalog form)", async () => {
    const repo = npmRepository(REG, fakeContext("build", served, []));
    const delivered = await toPromise(drive(repo, refsFor(repo, ["A:1.1.0", "B:1.2.0", "C:2.5.0", "C:1.5.0?"])));
    expect(delivered).to.have.lengthOf(3);
  });

  it("a '?' stating no version sanctions every version of the package", async () => {
    const repo = npmRepository(REG, fakeContext("build", served, []));
    const delivered = await toPromise(drive(repo, refsFor(repo, ["A:1.1.0", "B:1.2.0", "C?"])));
    expect(delivered).to.have.lengthOf(2);
    expect((delivered[0] as PackageFileSet).packages.map(dep => `${dep.packageName}@${dep.version}`)).to.contain("C@1.5.0");
  });

  it("a '?' stating no version contradicts a '!' on the package", async () => {
    const repo = npmRepository(REG, fakeContext("build", served, []));
    const err = await rejection(() =>
      toPromise(
        collectLists(machineryContexts.get(repo)! as unknown as ResolutionContext, [
          refsFor(repo, ["A:1.1.0", "C?"]),
          refsFor(repo, ["C:2.5.0!"]),
        ])
      )
    );
    expect(err.message).to.contain("is both forced ('!') and permitted as an alternate ('?')");
  });

  it("a '!' must state a version", async () => {
    const repo = npmRepository(REG, fakeContext("build", served, []));
    const err = await rejection(() => toPromise(drive(repo, refsFor(repo, ["A:1.1.0", "C!"]))));
    expect(err.message).to.contain("Missing version in package reference 'C'");
  });

  it("a non-canonically written sanction ('v'-prefix) still matches the versions it names", async () => {
    /* Sanction sets store canonical versionToString forms — a written pin or
     * '?' recorded verbatim as 'v2.5.0' could never match the selection the
     * judgment renders as '2.5.0'. Covers both written forms: the unmarked
     * pin and the alternate. */
    const repo = npmRepository(REG, fakeContext("build", served, []));
    const delivered = await toPromise(drive(repo, refsFor(repo, ["A:1.1.0", "B:1.2.0", "C:v2.5.0", "C:v1.5.0?"])));
    expect(delivered).to.have.lengthOf(3);
  });

  it("an exact pin OF THE FORK delivers a nested override, so a carried closure still lays out", async () => {
    const repo = npmRepository(REG, fakeContext("build", served, []));
    /* The catalog form again, but the unmarked pin names the *fork*: the
     * requirement is answered by C@1.5.0 while the principal stays 2.5.0. */
    const delivered = await toPromise(drive(repo, refsFor(repo, ["A:1.1.0", "B:1.2.0", "C:1.5.0", "C:2.5.0?"])));
    const packages = delivered.filter((set): set is PackageFileSet => set instanceof PackageFileSet && [...set].length > 0);
    /* Reached only through a built package's carried deps: the carrier's own
     * edge binds the fork, and the principal sits in the closure beside it. */
    const carrier = new PackageFileSet(
      new FileSet(new Map([["package.json", MemoryFile.from("{}")]])),
      "P",
      "1.0.0",
      dependenciesOn(...packages)
    );
    const assembled = new Map(assembleNodeModules([carrier]));
    expect(assembled.has(".fabr/C@2.5.0/node_modules/C/v2.5.0.marker")).to.equal(true);
    expect(assembled.has(".fabr/C@1.5.0/node_modules/C/v1.5.0.marker")).to.equal(true);
    expect((assembled.get(".fabr/P@1.0.0/node_modules/C") as SymlinkFile).target).to.equal("../../C@1.5.0/node_modules/C");
  });

  it("attributes a conflict to the references whose closures hold it", async () => {
    /* D is resolved in the same batch as A and B but reaches no C. */
    const repo = npmRepository(REG, fakeContext("build", served, []));
    const err = await rejection(() => toPromise(drive(repo, refsFor(repo, ["A:1.1.0", "B:1.2.0", "D:1.0.0"]))));
    expect(err).to.be.instanceOf(RequirementResolutionError);
    expect((err as RequirementResolutionError).refs.map(ref => ref.toString()).sort()).to.deep.equal(["A:1.1.0", "B:1.2.0"]);
  });

  it("a lone '?' is an incomplete sanction — every shipping version must be written", async () => {
    /* One '?' alone would implicitly bless coexistence with whatever the rest
     * of the tree resolves to; the whole coexisting set must be named, so
     * drift on any side re-errors, phrased as the set mismatch it is. */
    const repo = npmRepository(REG, fakeContext("build", served, []));
    const err = await rejection(() => toPromise(drive(repo, refsFor(repo, ["A:1.1.0", "B:1.2.0", "C:1.5.0?"]))));
    expect(err.message).to.contain("required C versions: 1.5.0, 2.5.0 — allowed: 1.5.0");
    expect(err.message).to.contain("add @npm:C:2.5.0?");
    /* The suggestion completes the written set — it does not re-suggest the
     * '?' that is already there. */
    expect(helpText(err)).to.contain("@npm:C:2.5.0?");
    expect(helpText(err)).to.not.contain("@npm:C:1.5.0?");
  });

  it("an unsanctioned conflict fails strict with pasteable suggestions", async () => {
    const repo = npmRepository(REG, fakeContext("build", served, []));
    const err = await rejection(() => toPromise(drive(repo, refsFor(repo, ["A:1.1.0", "B:1.2.0"]))));
    expect(err.message).to.contain("C is required as '~1.5.0' and as '^2.5.0', and no one version is both");
    /* Resolution-pure, and rendered as the help (the remedy line): the whole
     * coexisting set as '?' sanctions — no unmarked pin, which would be a
     * real direct dependency in a js_package's deps. */
    expect(helpText(err)).to.contain("@npm:C:2.5.0? @npm:C:1.5.0?");
  });

  it("a stale alternate reports the version now required instead", async () => {
    const repo = npmRepository(REG, fakeContext("build", served, []));
    const err = await rejection(() => toPromise(drive(repo, refsFor(repo, ["A:1.1.0", "B:1.2.0", "C:2.5.0?", "C:1.4.0?"]))));
    expect(err.message).to.contain("required C versions: 1.5.0, 2.5.0 — allowed: 2.5.0, 1.4.0");
    expect(err.message).to.contain("add @npm:C:1.5.0?");
  });

  it("a '!' force substitutes every requirement and coerces the rest", async () => {
    const fetched: string[] = [];
    const repo = npmRepository(REG, fakeContext("build", served, fetched));
    const delivered = await toPromise(drive(repo, refsFor(repo, ["A:1.1.0", "B:1.2.0", "C:2.5.0!"])));
    expect(delivered).to.have.lengthOf(3);
    /* A's ~1.5.0 was coerced onto 2.5.0: the losing version is neither
     * resolved nor fetched. */
    expect(fetched.some(url => url.includes("/C/1.5.0"))).to.equal(false);
    const a = delivered[0] as PackageFileSet;
    const nested = a.packages;
    expect(nested.map(dep => `${dep.packageName}@${dep.version}`)).to.deep.equal(["C@2.5.0"]);
  });

  it("forcing and permitting the same package is contradictory", async () => {
    const repo = npmRepository(REG, fakeContext("build", served, []));
    const err = await rejection(() => toPromise(drive(repo, refsFor(repo, ["A:1.1.0", "C:2.5.0!", "C:1.5.0?"]))));
    expect(err.message).to.contain("both forced ('!') and permitted as an alternate ('?')");
  });

  it("two forces at different versions, in separate lists, are contradictory too", async () => {
    const repo = npmRepository(REG, fakeContext("build", served, []));
    const lists = [refsFor(repo, ["A:1.1.0", "C:2.5.0!"]), refsFor(repo, ["C:1.5.0!"])];
    const err = await rejection(() => toPromise(collectLists(machineryContexts.get(repo)! as unknown as ResolutionContext, lists)));
    expect(err.message).to.contain("forced ('!') at two different versions");
  });

  it("two forces in one list name the package twice", async () => {
    const repo = npmRepository(REG, fakeContext("build", served, []));
    const err = await rejection(() => toPromise(drive(repo, refsFor(repo, ["A:1.1.0", "C:2.5.0!", "C:1.5.0!"]))));
    expect(err.message).to.equal("'C' is required here as two different packages (from 'C:2.5.0!' and 'C:1.5.0!')");
  });

  it("a marker demands an exact version, not a range", async () => {
    const repo = npmRepository(REG, fakeContext("build", served, []));
    const err = await rejection(() => toPromise(drive(repo, refsFor(repo, ["C:^1.0.0?"]))));
    expect(err.message).to.contain("needs an exact version");
  });

  const floorlessServed: Record<string, FileSet | Error> = {
    [`${REG}/P/1.0.0`]: metadataFor("P", "1.0.0", { Q: "1.2.0", R: "1.3.0" }, { dist: tarballDist("p") }),
    [`${REG}/Q/1.2.0`]: metadataFor("Q", "1.2.0", { T: "*" }, { dist: tarballDist("q") }),
    [`${REG}/R/1.3.0`]: metadataFor("R", "1.3.0", { T: "*", U: "*" }, { dist: tarballDist("r") }),
    [`${REG}/T`]: packumentOf("T", ["20.0.0", "24.2.0", "25.0.0-rc.1"], { "24.2.0": [{}, { dist: tarballDist("t") }] }),
    [`${REG}/U`]: packumentOf("U", ["3.1.0"], { "3.1.0": [{}, { dist: tarballDist("u") }] }),
    [`${REG}/T/24.2.0`]: metadataFor("T", "24.2.0", {}, { dist: tarballDist("t") }),
    [`${REG}/U/3.1.0`]: metadataFor("U", "3.1.0", {}, { dist: tarballDist("u") }),
    [`${REG}/tarball/p.tgz`]: packageTarball(),
    [`${REG}/tarball/q.tgz`]: packageTarball(),
    [`${REG}/tarball/r.tgz`]: packageTarball(),
    [`${REG}/tarball/t.tgz`]: packageTarball(),
    [`${REG}/tarball/u.tgz`]: packageTarball(),
  };

  it("a repairable resolution failure is ONE error: floorless packages combined, one '?' fix list", async () => {
    /* The jest-30 shape: members require `T: '*'` / `U: '*'`. The whole
     * repairable failure is one fact with one pasteable fix — per-package
     * detail lines inside it, latest-stable `?` suggestions as the help. */
    const repo = npmRepository(REG, fakeContext("build", floorlessServed, []));
    const err = await rejection(() => toPromise(drive(repo, refsFor(repo, ["P:1.0.0"]))));
    expect(err.message.match(/required only without a version lower bound/g)).to.have.lengthOf(1);
    expect(err.message).to.contain("'T' — required by Q@1.2.0, R@1.3.0");
    expect(err.message).to.contain("'U' — required by R@1.3.0");
    /* The '?' suggestions: latest STABLE (T's rc is skipped), resolution-pure */
    expect(helpText(err)).to.contain("@npm:T:24.2.0?");
    expect(helpText(err)).to.contain("@npm:U:3.1.0?");
    expect(helpText(err)).to.contain("none is a direct dependency");
    /* The packages it names are data on the failure, not only text. */
    const cause = err instanceof RequirementResolutionError ? err.cause : err;
    expect(cause).to.be.instanceOf(ResolutionWalkError);
    expect((cause as ResolutionWalkError).failures.flatMap(failure => failure.floorless ?? []).map(pkg => pkg.name)).to.deep.equal([
      "T",
      "U",
    ]);
  });

  it("a '?' stating no version supplies no version to a package required only without a lower bound", async () => {
    const repo = npmRepository(REG, fakeContext("build", floorlessServed, []));
    const err = await rejection(() => toPromise(drive(repo, refsFor(repo, ["P:1.0.0", "T?", "U:3.1.0?"]))));
    expect(err.message).to.contain("'T' — required by Q@1.2.0, R@1.3.0");
    expect(err.message).to.not.contain("'U' —");
  });

  it("the one-pass repair set folds in the divergences the completed resolution hits", async () => {
    /* Supplying W's floorless version transitively conflicts on V (P wants
     * ^2, W wants ~1.5): the FIRST error's list must already sanction it —
     * no second round of errors after pasting. */
    const cascade: Record<string, FileSet | Error> = {
      [`${REG}/P/1.0.0`]: metadataFor("P", "1.0.0", { W: "*", V: "^2.5.0" }, { dist: tarballDist("p") }),
      [`${REG}/W`]: packumentOf("W", ["2.0.0"], { "2.0.0": [{ V: "~1.5.0" }, { dist: tarballDist("w") }] }),
      [`${REG}/W/2.0.0`]: metadataFor("W", "2.0.0", { V: "~1.5.0" }, { dist: tarballDist("w") }),
      [`${REG}/V/1.5.0`]: metadataFor("V", "1.5.0", {}, { dist: tarballDist("v1") }),
      [`${REG}/V/2.5.0`]: metadataFor("V", "2.5.0", {}, { dist: tarballDist("v2") }),
    };
    const repo = npmRepository(REG, fakeContext("build", cascade, []));
    const err = await rejection(() => toPromise(drive(repo, refsFor(repo, ["P:1.0.0"]))));
    expect(err.message).to.contain("'W' — required by P@1.0.0");
    expect(err.message).to.contain("1 version conflict(s)");
    expect(helpText(err)).to.contain("@npm:W:2.0.0?");
    expect(helpText(err)).to.contain("@npm:V:1.5.0? @npm:V:2.5.0?");
  });

  it("the suggested '?' alternates supply the floorless-only versions (attach-last)", async () => {
    const repo = npmRepository(REG, fakeContext("build", floorlessServed, []));
    const delivered = await toPromise(drive(repo, refsFor(repo, ["P:1.0.0", "T:24.2.0?", "U:3.1.0?"])));
    /* The alternates resolve to nothing of their own; T and U ride inside P's
     * closure as ordinary members — transitive, not direct deps. */
    expect(delivered).to.have.lengthOf(1);
    const assembled = assembleNodeModules(delivered.filter(set => set instanceof FileSet));
    const names = [...assembled].map(([name]) => name);
    /* Installed as an ordinary member of P's closure — nothing of its own was
     * delivered for it to be installed FROM. */
    expect(names.some(name => /^\.fabr\/T@[^/]+\/node_modules\/T\/package\.json$/.test(name))).to.equal(true);
  });

  it("suggests a verified single-version pin where a disjunctive range admits one", async () => {
    /* D requires C '1.x || 3.x'; the root floor >=2.0.0 selects C@2.0.0, which
     * sits in the union's gap — but C@3.0.0 satisfies every requirement, so the
     * suggester verifies and offers the pin rather than a divergence sanction. */
    const disjoint: Record<string, FileSet | Error> = {
      [`${REG}/D/1.0.0`]: metadataFor("D", "1.0.0", { C: "1.x || 3.x" }, { dist: tarballDist("d") }),
      /* The union's literal floor 1.0.0 was never published (whole-closure
       * expansion demands it) — the fork raises to 1.5.0 */
      [`${REG}/C/1.0.0`]: new HttpStatusError(404, `${REG}/C/1.0.0`),
      [`${REG}/C/1.5.0`]: metadataFor("C", "1.5.0", {}, { dist: tarballDist("c1") }),
      [`${REG}/C/2.0.0`]: metadataFor("C", "2.0.0", {}, { dist: tarballDist("c2") }),
      [`${REG}/C/3.0.0`]: metadataFor("C", "3.0.0", {}, { dist: tarballDist("c3") }),
      [`${REG}/C`]: packumentOf("C", ["1.5.0", "2.0.0", "3.0.0"], {
        "1.5.0": [{}, { dist: tarballDist("c1") }],
        "2.0.0": [{}, { dist: tarballDist("c2") }],
        "3.0.0": [{}, { dist: tarballDist("c3") }],
      }),
      /* Each delivery fetches what it ships; the collection point judges after. */
      [`${REG}/tarball/d.tgz`]: packageTarball(),
      [`${REG}/tarball/c1.tgz`]: packageTarball(),
      [`${REG}/tarball/c2.tgz`]: packageTarball(),
    };
    const repo = npmRepository(REG, fakeContext("build", disjoint, []));
    const err = await rejection(() => toPromise(drive(repo, refsFor(repo, ["D:1.0.0", 'C:">=2.0.0"']))));
    expect(helpText(err)).to.contain("@npm:C:3.0.0 (satisfies every requirement on C)");
  });
});

describe("merged layout across a batch", () => {
  /* Two roots resolved and delivered together. Only `md` reaches entities@6.0.0,
   * so inside jsdom's delivery entities@4.0.0 is unopposed. */
  const dist = (stem: string): Record<string, unknown> => ({
    dist: { tarball: `${REG}/tarball/${stem}.tgz`, integrity: "", shasum: "", signatures: [] },
  });
  const served: Record<string, FileSet | Error> = {
    [`${REG}/jsdom/1.0.0`]: metadataFor("jsdom", "1.0.0", { parse5: "^1.0.0" }, dist("jsdom")),
    [`${REG}/parse5/1.0.0`]: metadataFor("parse5", "1.0.0", { entities: "^4.0.0" }, dist("parse5")),
    [`${REG}/md/1.0.0`]: metadataFor("md", "1.0.0", { entities: "^6.0.0" }, dist("md")),
    [`${REG}/entities/4.0.0`]: metadataFor("entities", "4.0.0", {}, dist("entities4")),
    [`${REG}/entities/6.0.0`]: metadataFor("entities", "6.0.0", {}, dist("entities6")),
    [`${REG}/tarball/jsdom.tgz`]: packageTarball(),
    [`${REG}/tarball/parse5.tgz`]: packageTarball(),
    [`${REG}/tarball/md.tgz`]: packageTarball(),
    [`${REG}/tarball/entities4.tgz`]: packageTarball("v4.marker"),
    [`${REG}/tarball/entities6.tgz`]: packageTarball("v6.marker"),
  };
  /* Refs stamped with the alias a build file would have written them under,
   * so suggestions render pasteably. */
  const refsFor = (repo: NPMRepository, names: string[]): ResolvableRef[] =>
    names.map(name => refOf(lookUp(repo, parseName(name))).withRepositoryName("@npm"));

  it("keeps a member on the version its edge binds across a merge with a sibling delivery", async () => {
    const repo = npmRepository(REG, fakeContext("build", served, []));
    const delivered = await toPromise(drive(repo, refsFor(repo, ["jsdom:1.0.0", "md:1.0.0", "entities:4.0.0?", "entities:6.0.0?"])));
    const packages = delivered.filter(set => set instanceof FileSet);
    /* parse5 carries the copy its edge binds, even though its own delivery
     * hoisted that very version — the batch is what it must survive. */
    const jsdom = packages[0] as PackageFileSet;
    const parse5 = jsdom.getDependency("parse5")?.package;
    expect(parse5?.packages.map(dep => dep.packageId)).to.deep.equal(["entities@4.0.0"]);
    /* And the consumer's one node_modules puts each requirer on the version it
     * asked for. */
    const assembled = new Map(assembleNodeModules(packages));
    expect((assembled.get(".fabr/md@1.0.0/node_modules/entities") as SymlinkFile).target).to.equal(
      "../../entities@6.0.0/node_modules/entities"
    );
    expect((assembled.get(".fabr/parse5@1.0.0/node_modules/entities") as SymlinkFile).target).to.equal(
      "../../entities@4.0.0/node_modules/entities"
    );
    expect(assembled.has(".fabr/entities@4.0.0/node_modules/entities/v4.marker")).to.equal(true);
  });
});

describe("package rename", () => {
  /* A polyfill shim mounted under the node builtin name it stands in for —
   * the case the rename exists for. */
  const served: Record<string, FileSet | Error> = {
    [`${REG}/stream-browserify/3.0.0`]: metadataFor("stream-browserify", "3.0.0", { "readable-stream": "^2.0.0" }),
    [`${REG}/readable-stream/2.0.0`]: metadataFor("readable-stream", "2.0.0", {}),
    [`${REG}/tarball/3.0.0.tgz`]: packageTarball(),
    [`${REG}/tarball/2.0.0.tgz`]: packageTarball(),
  };
  /* Refs stamped with the alias a build file would have written them under,
   * so suggestions render pasteably. */
  const refsFor = (repo: NPMRepository, names: string[]): ResolvableRef[] => names.map(name => refOf(lookUp(repo, parseName(name))));

  it("delivers the package under the written name, and mounts it there", async () => {
    const repo = npmRepository(REG, fakeContext("build", served, []));
    /* collectLists, not resolveBatch: the collection point applies the
     * rename as it finishes each entry (ResolvableRef.applyTo); the
     * repository does not. */
    const [delivered] = await toPromise(
      collectLists(machineryContexts.get(repo)! as unknown as ResolutionContext, [
        refsFor(repo, ["stream-browserify:3.0.0 -> stream"]),
      ]).then(([delivered]) => delivered)
    );
    expect((delivered as PackageFileSet).packageName).to.equal("stream");
    /* The mount follows the delivered identity, so a source importing 'stream'
     * resolves the shim — while its own closure keeps its real names. */
    const names = [...assembleNodeModules([delivered as FileSet])].map(([name]) => name);
    expect(names).to.include("stream");
    expect(names.some(name => /\/node_modules\/stream\/package\.json$/.test(name))).to.equal(true);
    expect(names.some(name => /\/node_modules\/readable-stream\/package\.json$/.test(name))).to.equal(true);
    expect(names.some(name => name.includes("stream-browserify"))).to.equal(false);
  });

  it("is a package of its own, with the content of the one it renames", async () => {
    /* One version per name, and the name is the one after renaming: naming a
     * package twice — once renamed — is two packages, each selected on its own
     * requirements, which here happen to be the same version. */
    const repo = npmRepository(REG, fakeContext("build", served, []));
    const delivered = (await toPromise(
      collectLists(machineryContexts.get(repo)! as unknown as ResolutionContext, [
        refsFor(repo, ["stream-browserify:3.0.0", "stream-browserify:3.0.0 -> stream"]),
      ]).then(([materialized]) => materialized)
    )) as PackageFileSet[];
    expect(delivered.map(set => set.packageName)).to.deep.equal(["stream-browserify", "stream"]);
    expect(delivered[1].version).to.equal(delivered[0].version);
    expect(delivered[1].toManifestHash()).to.equal(delivered[0].toManifestHash());
  });
});

const npmRefText = (pkg: PackageIdentity, version: string, marker?: "?" | "!"): string =>
  `@npm:${pkg.publishedName ?? pkg.name}:${version}${marker ?? ""}`;

describe("conflictError (the strict repair report)", () => {
  /* Floor raises are deliberately absent here: a raised floor is the
   * constraint's plain meaning when its literal minimum was never published,
   * accepted in every delivery mode rather than judged by the strict gate. */
  const violation = { name: "C", versionConstraint: "^2.0.0", requiredBy: "A@1.0.0", selected: parseVersion("3.0.0") };
  const duplicates: Array<[string, SemverVersion[]]> = [["D", [parseVersion("1.0.0"), parseVersion("2.0.0")]]];
  const rootEdge = (constraint: string): IRequirementEdge => ({ requiredBy: ROOT_REQUIRER, versionConstraint: constraint });
  const selection = (
    pkg: string,
    version: string,
    reachedVia: IRequirementEdge,
    selectedBy?: IRequirementEdge
  ): Selected<SemverVersion> => ({ name: pkg, version: parseVersion(version), reachedVia, selectedBy: selectedBy ?? reachedVia });
  /* A@1.0.0 and B@1.0.0 both require C; B's floor won, so A's upper bound is
   * the one violated. D coexists: required by A at 1.0.0 and directly at 2. */
  const selections = [
    selection("A", "1.0.0", rootEdge("^1.0.0")),
    selection("B", "1.0.0", rootEdge("^1.0.0")),
    selection(
      "C",
      "3.0.0",
      { requiredBy: "A@1.0.0", versionConstraint: "^2.0.0" },
      { requiredBy: "B@1.0.0", versionConstraint: "^3.0.0" }
    ),
    selection("D", "1.0.0", { requiredBy: "A@1.0.0", versionConstraint: "^1.0.0" }),
    selection("D", "2.0.0", rootEdge("^2.0.0")),
  ];
  /** The delivery's graph: the same selections the slice ships, explained. */
  const graphFor = (list: Selected<SemverVersion>[]): MVSResolution<SemverVersion> =>
    new MVSResolution(versionToString, {
      selections: list,
      errors: [],
      violations: [],
      coerced: [],
      shared: [],
      raises: [],
      requirements: new Map(),
      edges: new Map(),
      rootBindings: [],
    });
  const graph = graphFor(selections);

  it("reports violations and coexisting versions as structural facts", () => {
    const err = conflictError([violation], duplicates, selections, graph, npmRefText) as Error & {
      help?: string;
    };
    expect(err.message).to.contain("C is required as '^2.0.0' and as '^3.0.0', and no one version is both");
    expect(err.message).to.contain("Resolution requires multiple versions of the same package:");
    expect(err.message).to.contain("D is required at 1.0.0 and 2.0.0");
    expect(helpText(err)).to.contain("pin a single version satisfying every requirement");
  });

  it("collapses same-conflict violations to one entry naming the other requirers", () => {
    /* The aws-sdk shape: one widely-declared requirement ('^2.0.0' on C from
     * many siblings) violates once per requirer, but the conflict and its
     * remedy are the same — one full stanza, the rest summarised by name. */
    const requirers = ["A@1.0.0", "B@1.0.0", "E@1.0.0", "F@1.0.0", "G@1.0.0", "H@1.0.0", "I@1.0.0"];
    const violationsFrom = requirers.map(requiredBy => ({ ...violation, requiredBy }));
    const err = conflictError(violationsFrom, [], selections, graph, npmRefText);
    expect(err.message).to.contain("'^2.0.0' required via: A@1.0.0 (and 6 more)");
    expect(err.message).to.contain("'^2.0.0' also required by: B@1.0.0, E@1.0.0, F@1.0.0, G@1.0.0 (+2 more)");
    /* One stanza, not seven: the violation line appears exactly once */
    expect(err.message.match(/C is required as/g)).to.have.lengthOf(1);
    /* A distinct conflict (different selected version) keeps its own entry */
    const other = { name: "C", versionConstraint: "^2.0.0", requiredBy: "B@1.0.0", selected: parseVersion("3.5.0") };
    const two = conflictError([violation, other], [], selections, graph, npmRefText);
    /* (Its selected version is none the resolution holds, so it is stated
     * the plain way: nothing records what selected it.) */
    expect(two.message.match(/C is required as|does not satisfy/g)).to.have.lengthOf(2);
  });

  it("attributes both sides of a violation to their requirement paths", () => {
    const err = conflictError([violation], [], selections, graph, npmRefText);
    expect(err.message).to.contain("'^3.0.0' required via: B@1.0.0");
    expect(err.message).to.contain("'^2.0.0' required via: A@1.0.0");
  });

  it("attributes each coexisting version to its requirement path", () => {
    const err = conflictError([], duplicates, selections, graph, npmRefText);
    expect(err.message).to.contain("1.0.0 required via: A@1.0.0 -> D@1.0.0 (^1.0.0)");
    expect(err.message).to.contain("2.0.0 required directly ('^2.0.0')");
  });

  it("suppresses a coexisting-versions entry already explained by a violation", () => {
    /* A fork exists exactly because an edge violated, so the multiplicity is
     * the violation restated — one stanza, not two. */
    const cDuplicates: Array<[string, SemverVersion[]]> = [["C", [parseVersion("2.5.0"), parseVersion("3.0.0")]]];
    const err = conflictError([violation], cDuplicates, selections, graph, npmRefText);
    expect(err.message).to.contain("C is required as '^2.0.0' and as '^3.0.0'");
    expect(err.message).to.not.contain("C is required at");
  });

  /* Provenance edges are optional (resolutions persisted before they existed),
   * so the bare statement of each repair has to stand on its own. */
  it("states the repairs alone when the resolution carries no provenance", () => {
    const bare = [{ name: "C", version: parseVersion("3.0.0") }];
    const err = conflictError([violation], duplicates, bare, graphFor(bare), npmRefText);
    expect(err.message).to.contain("C@3.0.0 does not satisfy '^2.0.0' required by A@1.0.0");
    expect(err.message).to.not.contain("selected by:");
    expect(err.message).to.not.contain("required via:");
  });
});

describe("multi-route domains (repository groups)", () => {
  const PRIV = "https://private.example.org";
  const dist = (host: string, stem: string): Record<string, unknown> => ({
    dist: { tarball: `${host}/tarball/${stem}.tgz`, integrity: "", shasum: "", signatures: [] },
  });

  /** The repository a `repository_group` declares — a registry of registries,
   *  each route key parsed exactly as the rule parses a declared route. */
  function groupDomain(context: TargetContext, routes: Array<[string, string]>): RepositoryGroup<SemverVersion, SemverConstraint> {
    const table = routes.map(([text, url]) => {
      const parsed = parseRouteKey(text);
      if ("error" in parsed) {
        throw new Error(parsed.error);
      }
      return { key: parsed, member: new NPMRepository(SecureString.of(url), context, null, NO_PACKAGE_EXTENSIONS) };
    });
    const group = new RepositoryGroup(context, NPM_FORMAT, table);
    machineryContexts.set(group, context);
    return group;
  }

  const served: Record<string, FileSet | Error> = {
    /* app lives on the public registry and requires a scoped package that only
     * the private registry serves: a transitive requirement discovered inside
     * public metadata must still route to the private member — any misrouted
     * fetch hits an unserved URL and fails loudly. */
    [`${REG}/app/1.0.0`]: metadataFor("app", "1.0.0", { "@scope/icons": "^1.2.0" }, dist(REG, "app")),
    [`${PRIV}/@scope%2ficons/1.2.0`]: metadataFor("@scope/icons", "1.2.0", {}, dist(PRIV, "icons")),
    [`${REG}/tarball/app.tgz`]: packageTarball(),
    [`${PRIV}/tarball/icons.tgz`]: packageTarball(),
  };

  it("dispatches transitive metadata and fetches to the routed member", async () => {
    const fetched: string[] = [];
    const repo = groupDomain(fakeContext("build", served, fetched), [
      ["@scope/*", PRIV],
      ["*", REG],
    ]);
    const ref = refOf(lookUp(repo, Name.fromLiteral("app:1.0.0")));

    const [delivered] = await toPromise(drive(repo, [ref]));
    const app = delivered as PackageFileSet;
    expect(app.packageName).to.equal("app");
    expect(app.packages[0].packageName).to.equal("@scope/icons");
    /* The scoped package's documents came from the private registry. */
    expect(fetched).to.contain(`${PRIV}/@scope%2ficons/1.2.0`);
    expect(fetched).to.contain(`${PRIV}/tarball/icons.tgz`);
  });

  it("keys the resolution memo by the whole route table", async () => {
    const context = fakeContext("build", served, []);
    const memoKeys: string[] = [];
    const memoize = context.memoize.bind(context);
    context.memoize = (tag, key, fn) => {
      memoKeys.push(`${tag} ${key}`);
      return memoize(tag, key, fn);
    };
    const repo = groupDomain(context, [
      ["@scope/*", PRIV],
      ["*", REG],
    ]);
    await toPromise(drive(repo, [refOf(lookUp(repo, Name.fromLiteral("app:1.0.0")))]));
    expect(memoKeys).to.have.lengthOf(1);
    expect(memoKeys[0]).to.contain(NPM_FORMAT.resolutionTag);
    expect(memoKeys[0]).to.contain(`@scope/*=${PRIV}`);
    expect(memoKeys[0]).to.contain(`*=${REG}`);
  });

  it("a name no route serves fails through the ordinary path, attributed to the reference", async () => {
    /* A closed domain (no catch-all): not an error class of its own — the
     * domain simply does not serve the package. */
    const repo = groupDomain(fakeContext("build", served, []), [["@scope/*", PRIV]]);
    const err = await rejection(() => toPromise(drive(repo, [refOf(lookUp(repo, Name.fromLiteral("left-pad:1.0.0")))])));
    expect(err.message).to.contain("has no route serving 'left-pad'");
    expect(err.message).to.contain("@scope/*");
  });

  it("runs each registry's platform policy over its routed slice of the resolution", async () => {
    /* app (public) hard-depends on a private-scope package gated to another
     * os: the EBADPLATFORM judgment must reach the private registry's slice
     * through the group — a mis-partitioned validate would miss it. */
    const gated: Record<string, FileSet | Error> = {
      [`${REG}/app/1.0.0`]: metadataFor("app", "1.0.0", { "@scope/native": "^1.0.0" }, dist(REG, "app")),
      [`${PRIV}/@scope%2fnative/1.0.0`]: metadataFor(
        "@scope/native",
        "1.0.0",
        {},
        {
          ...dist(PRIV, "native"),
          os: ["linux"],
        }
      ),
    };
    const repo = groupDomain(fakeContext("build", gated, []), [
      ["@scope/*", PRIV],
      ["*", REG],
    ]);
    const err = await rejection(() => toPromise(drive(repo, [refOf(lookUp(repo, Name.fromLiteral("app:1.0.0")))])));
    expect(err.message).to.contain("@scope/native@1.0.0 is not supported for the target platform");
  });

  it("vends publish refs bound directly to the routed member registry", async () => {
    /* Publishing through a group is pure pass-through: the ref's source IS the
     * destination registry the coordinate routes to, so the sync's ordinary
     * partition-by-destination handles a multi-registry release with no group
     * publish machinery at all. */
    const context = npmrcContext();
    const repo = groupDomain(context, [
      ["@scope/*", PRIV],
      ["*", REG],
    ]);
    const scoped = repo.getPublishRef(Name.fromLiteral("@scope/x:1.0.0")) as RepositoryPublishRef;
    const pub = repo.getPublishRef(Name.fromLiteral("demo:1.2.3")) as RepositoryPublishRef;
    expect(scoped.source).to.be.instanceOf(NPMRepository);
    expect(pub.source).to.be.instanceOf(NPMRepository);
    expect(scoped.source).to.not.equal(pub.source);
    /* And the bound member packages its own batch end to end. */
    const content = publishFileSet({ "package.json": JSON.stringify({ name: "@scope/x", version: "0.0.0-dev" }) });
    const carrier = await toPromise(scoped.source.package({ destination: scoped, content }, [scoped, pub], new Map()));
    expect(carrier.provides).to.equal("@scope/x");
  });

  it("routes publish coordinates, refusing one no route serves", () => {
    const context = npmrcContext();
    const repo = groupDomain(context, [
      ["@scope/*", PRIV],
      ["*", REG],
    ]);
    expect(repo.getPublishRef(Name.fromLiteral("@scope/x:1.0.0")).toString()).to.equal("@scope/x:1.0.0");

    const closed = groupDomain(context, [["@scope/*", PRIV]]);
    expect(() => closed.getPublishRef(Name.fromLiteral("left-pad:1.0.0"))).to.throw(/no route serving publish coordinate/);
  });
});
