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

import { expect } from "chai";
import * as crypto from "node:crypto";
import * as http from "node:http";
import { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import {
  Computable,
  FabrError,
  FileSet,
  hostTriple,
  IntegrityError,
  MemoryFile,
  PublishStatus,
  SecureString,
  SILENT_REPORT,
  verifiedStream,
  versionToString,
} from "@fabr-build/core";
import {
  expectedTarballDigest,
  NPM_FORMAT,
  guardGatesOf,
  parseMetadataResponse,
  platformGatesOf,
  publishToRegistry,
  toPackumentVersions,
  toPublishAccess,
  tripleToNpm,
  versionMetadataOf,
} from "./NPMProtocol";
import { OtpChallenge } from "./NPMAuth";
import { NO_PACKAGE_EXTENSIONS, useInstalledPackageExtensions } from "./PackageExtensions";

describe("toPackumentVersions", () => {
  it("keeps each usable version's metadata, only the fields fabr reads, and leaves out an unusable entry", () => {
    const versions = toPackumentVersions({
      name: "pkg",
      versions: {
        "1.0.0": { name: "pkg", version: "1.0.0", dist: { tarball: "t" }, dependencies: { a: "^1" }, readme: "long", engines: {} },
        "0.9.0": { name: "pkg", version: "0.9.0" },
      },
    });
    expect([...versions.keys()]).to.deep.equal(["1.0.0"]);
    expect(versions.get("1.0.0")).to.deep.equal({ name: "pkg", version: "1.0.0", dist: { tarball: "t" }, dependencies: { a: "^1" } });
  });

  it("refuses a document that is no packument", () => {
    expect(() => toPackumentVersions({ name: "pkg" })).to.throw("no versions");
  });
});

describe("parseMetadataResponse", () => {
  function doc(overrides: Record<string, unknown>): Buffer {
    return Buffer.from(
      JSON.stringify({ name: "pkg", version: "1.0.0", dist: { tarball: "https://example.com/pkg-1.0.0.tgz" }, ...overrides })
    );
  }

  it("accepts a well-formed version document", () => {
    const meta = parseMetadataResponse(doc({ dependencies: { lodash: "^4.0.0" } }), "pkg/1.0.0");
    expect(meta.name).to.equal("pkg");
  });

  it("rejects a document whose own name is invalid", () => {
    /* The document's name becomes the delivered identity (and mount path).
     * Thrown from the fetch's process callback, so the document never enters
     * the cache — the validate-before-cache invariant. Dependency names are
     * deliberately NOT checked: a dep key either fails to resolve (ordinary
     * error) or resolves to a document validated by this same check. */
    expect(() => parseMetadataResponse(doc({ name: "../evil" }), "pkg/1.0.0")).to.throw(/package name .* is not usable/);
    expect(() => parseMetadataResponse(doc({ dependencies: { "../evil": "^1.0.0" } }), "pkg/1.0.0")).to.not.throw();
  });

  it("rejects a document whose promised digest is not a string", () => {
    /* The digest fields are read as strings when a tarball is verified, so a
     * present-but-unusable one is rejected here rather than crashing there. */
    expect(() =>
      parseMetadataResponse(doc({ dist: { tarball: "https://example.com/pkg-1.0.0.tgz", integrity: 12345 } }), "pkg/1.0.0")
    ).to.throw(/Invalid response/);
  });

  it("accepts the legal-but-odd shapes npm itself normalizes away", () => {
    /* A published manifest need only satisfy the registry: string-form gates
     * and an empty-array dependency block are both real. */
    const meta = parseMetadataResponse(doc({ os: "darwin", dependencies: [] }), "pkg/1.0.0");
    expect(meta.os).to.equal("darwin");
  });
});

describe("expectedTarballDigest", () => {
  it("prefers the strongest SRI algorithm over a weaker one and the legacy shasum", () => {
    expect(expectedTarballDigest({ integrity: "sha256-aaa sha512-bbb", shasum: "ccc" })).to.deep.equal({
      algorithm: "sha512",
      encoding: "base64",
      value: "bbb",
    });
  });

  it("falls back to the legacy sha1 shasum (lowercased) when no SRI is present", () => {
    expect(expectedTarballDigest({ shasum: "ABCDEF01" })).to.deep.equal({
      algorithm: "sha1",
      encoding: "hex",
      value: "abcdef01",
    });
  });

  it("ignores a sha1 SRI entry — sha1 is honored only via shasum", () => {
    expect(expectedTarballDigest({ integrity: "sha1-aaa" })).to.equal(undefined);
  });

  it("is undefined when neither integrity nor shasum is promised", () => {
    expect(expectedTarballDigest({})).to.equal(undefined);
  });
});

describe("verifying a tarball against its dist digest", () => {
  const bytes = Buffer.from("a plausible tarball payload");
  const sha512 = crypto.createHash("sha512").update(bytes).digest("base64");
  const sha1 = crypto.createHash("sha1").update(bytes).digest("hex");

  /** Feed `bytes` through the hashing pass-through to completion, then verify. */
  async function check(dist: { integrity?: string; shasum?: string }): Promise<void> {
    const { stream, verify } = verifiedStream(
      Readable.from([bytes]),
      expectedTarballDigest(dist),
      "https://example.com/pkg-1.0.0.tgz"
    );
    await new Promise<void>((resolve, reject) => {
      stream.on("data", () => undefined);
      stream.on("end", resolve);
      stream.on("error", reject);
    });
    verify();
  }

  it("passes a tarball matching its sha512 SRI", async () => {
    await check({ integrity: `sha512-${sha512}` });
  });

  it("passes a tarball matching its legacy sha1 shasum", async () => {
    await check({ shasum: sha1 });
  });

  it("passes when the metadata promises no digest", async () => {
    await check({});
  });

  it("throws IntegrityError on a digest mismatch", async () => {
    const wrong = crypto.createHash("sha512").update("something else").digest("base64");
    let thrown: unknown;
    await check({ integrity: `sha512-${wrong}` }).catch(err => (thrown = err));
    expect(thrown).to.be.instanceOf(IntegrityError);
    expect((thrown as IntegrityError).algorithm).to.equal("sha512");
  });
});

/** What one scripted-server request looked like, as the handler saw it. */
interface SeenRequest {
  method?: string;
  url?: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/**
 * A local server whose `script` maps (request, index-so-far) to the reply —
 * lets a test express "401-challenge first, 201 once the otp arrives".
 * (NPMAuth.test.ts keeps its own copy for the doneUrl poll tests.)
 */
function scriptedServer(
  script: (request: SeenRequest, index: number) => { status: number; headers?: Record<string, string>; body: string }
): Promise<{ url: string; seen: SeenRequest[]; close(): void }> {
  return new Promise(resolve => {
    const seen: SeenRequest[] = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", chunk => chunks.push(chunk));
      req.on("end", () => {
        const request = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() };
        const reply = script(request, seen.length);
        seen.push(request);
        res.writeHead(reply.status, { "content-type": "application/json", ...reply.headers });
        res.end(reply.body);
      });
    });
    server.listen(0, "127.0.0.1", () =>
      resolve({
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        seen,
        close: () => server.close(),
      })
    );
  });
}

const EOTP_BODY = `{"error":"You must provide a one-time pass."}`;
const EOTP_REPLY = { status: 401, headers: { "www-authenticate": "OTP" }, body: EOTP_BODY };

describe("publishToRegistry access", () => {
  const IDENTITY = { name: "@scope/demo", version: "1.0.0" };
  const TARBALL = Buffer.from("tgz-bytes");

  it("defaults the envelope's access to null (the registry decides)", async () => {
    const server = await scriptedServer(() => ({ status: 201, body: "{}" }));
    try {
      await publishToRegistry(SecureString.of(server.url), IDENTITY, TARBALL, {});
      expect(JSON.parse(server.seen[0].body).access).to.equal(null);
    } finally {
      server.close();
    }
  });

  it("requests the repository's declared access level", async () => {
    const server = await scriptedServer(() => ({ status: 201, body: "{}" }));
    try {
      await publishToRegistry(SecureString.of(server.url), IDENTITY, TARBALL, {}, { access: "public" });
      expect(JSON.parse(server.seen[0].body).access).to.equal("public");
    } finally {
      server.close();
    }
  });

  it("attaches the public-repository remedy to npmjs's private-packages refusal", async () => {
    const server = await scriptedServer(() => ({ status: 402, body: `{"error":"You must sign up for private packages"}` }));
    try {
      let thrown: unknown;
      await publishToRegistry(SecureString.of(server.url), IDENTITY, TARBALL, {}).catch(err => (thrown = err));
      expect((thrown as Error).message).to.match(/failed \(402\)/);
      expect((thrown as FabrError).help.join("\n")).to.match(/access = public/);
    } finally {
      server.close();
    }
  });
});

describe("publishToRegistry staging", () => {
  const IDENTITY = { name: "@scope/demo", version: "1.0.0" };
  const TARBALL = Buffer.from("tgz-bytes");
  const stage = (url: string, annotate: (text: string) => void = () => undefined): Computable<PublishStatus> =>
    publishToRegistry(
      SecureString.of(url),
      IDENTITY,
      TARBALL,
      { name: "@scope/demo" },
      {
        access: "public",
        staging: true,
        report: { ...SILENT_REPORT, annotate },
      }
    );
  /** Make a registry that serves the version where `published`, and answers a stage with `staged`. */
  const registry = (published: boolean, staged: { status: number; body: string }): ReturnType<typeof scriptedServer> =>
    scriptedServer(request =>
      request.method === "GET" ? { status: published ? 200 : 404, body: published ? `{"version":"1.0.0"}` : "{}" } : staged
    );

  it("checks the version is not published, POSTs the publish envelope to the stage route, and annotates the stage id", async () => {
    const server = await registry(false, { status: 201, body: `{"stageId":"5f2c9a0e-1111-4222-8333-944444444444"}` });
    try {
      const annotations: string[] = [];
      expect(await stage(server.url, text => annotations.push(text))).to.equal("staged");
      expect(annotations).to.deep.equal(["stage 5f2c9a0e-1111-4222-8333-944444444444"]);
      expect(server.seen.map(seen => [seen.method, seen.url])).to.deep.equal([
        ["GET", "/@scope%2fdemo/1.0.0"],
        ["POST", "/-/stage/package/@scope%2fdemo"],
      ]);
      const envelope = JSON.parse(server.seen[1].body);
      expect(envelope["dist-tags"]).to.deep.equal({ latest: "1.0.0" });
      expect(envelope.access).to.equal("public");
      expect(Object.keys(envelope._attachments)).to.deep.equal(["@scope/demo-1.0.0.tgz"]);
    } finally {
      server.close();
    }
  });

  it("answers already-synced, staging nothing, where the registry serves the version", async () => {
    const server = await registry(true, { status: 201, body: `{"stageId":"x"}` });
    try {
      expect(await stage(server.url)).to.equal("already-synced");
      expect(server.seen.map(seen => seen.method)).to.deep.equal(["GET"]);
    } finally {
      server.close();
    }
  });

  it("refuses a stage the registry refuses, with help to stop staging only where it serves no stage route", async () => {
    const conflict = await registry(false, { status: 409, body: `{"error":"already staged"}` });
    const unsupported = await registry(false, { status: 404, body: `{"error":"Not found"}` });
    const empty = await registry(false, { status: 201, body: "{}" });
    try {
      let thrown: unknown;
      await stage(conflict.url).catch(err => (thrown = err));
      expect((thrown as Error).message).to.match(/^staging @scope\/demo@1\.0\.0 to .* failed \(409\): \{"error":"already staged"\}$/);
      expect((thrown as FabrError).help).to.deep.equal([]);
      await stage(unsupported.url).catch(err => (thrown = err));
      expect((thrown as Error).message).to.match(/failed \(404\)/);
      expect((thrown as FabrError).help.join("\n")).to.match(/staging = off/);
      await stage(empty.url).catch(err => (thrown = err));
      expect((thrown as Error).message).to.match(/gave no stage id/);
    } finally {
      conflict.close();
      unsupported.close();
      empty.close();
    }
  });
});

describe("toPublishAccess", () => {
  it("accepts the two access levels and treats absence as the registry default", () => {
    expect(toPublishAccess(SecureString.of("public"))).to.equal("public");
    expect(toPublishAccess(SecureString.of("private"))).to.equal("restricted");
    expect(toPublishAccess(SecureString.of("restricted"))).to.equal("restricted"); /* npm's wire synonym */
    expect(toPublishAccess(undefined)).to.equal(null);
  });

  it("rejects anything else", () => {
    expect(() => toPublishAccess(SecureString.of("sekrit"))).to.throw(/invalid access value/);
  });
});

describe("publishToRegistry second factor", () => {
  const IDENTITY = { name: "demo", version: "1.0.0" };
  const TARBALL = Buffer.from("tgz-bytes");
  const AUTH = { authorization: "Bearer tok" };

  it("advertises web-auth capability on the publish request", async () => {
    const server = await scriptedServer(() => ({ status: 201, body: "{}" }));
    try {
      expect(await publishToRegistry(SecureString.of(server.url), IDENTITY, TARBALL, {}, { authHeaders: AUTH })).to.equal("published");
      /* The registry only offers the passkey ceremony to a client sending both. */
      expect(server.seen[0].headers["npm-auth-type"]).to.equal("web");
      expect(server.seen[0].headers["npm-command"]).to.equal("publish");
    } finally {
      server.close();
    }
  });

  it("answers a challenge with the provided otp and retries", async () => {
    const server = await scriptedServer(request =>
      request.headers["npm-otp"] === "123456" ? { status: 201, body: "{}" } : EOTP_REPLY
    );
    const asked: Array<{ challenge: OtpChallenge; rejected?: string }> = [];
    try {
      const status = await publishToRegistry(
        SecureString.of(server.url),
        IDENTITY,
        TARBALL,
        {},
        {
          authHeaders: AUTH,
          otp: (challenge, rejected) => {
            asked.push({ challenge, rejected });
            return Computable.resolve("123456");
          },
        }
      );
      expect(status).to.equal("published");
      expect(asked).to.deep.equal([{ challenge: {}, rejected: undefined }]);
      expect(server.seen.length).to.equal(2);
      expect(server.seen[1].headers["npm-otp"]).to.equal("123456");
      expect(server.seen[1].headers.authorization).to.equal("Bearer tok");
    } finally {
      server.close();
    }
  });

  it("hands the provider the web-auth ceremony URLs when the registry offers them", async () => {
    const webChallenge = {
      status: 401,
      headers: { "www-authenticate": "OTP" },
      body: `{"authUrl":"https://www.npmjs.com/auth/cli/x","doneUrl":"https://registry.npmjs.org/-/v1/done?authId=x"}`,
    };
    const server = await scriptedServer(request =>
      request.headers["npm-otp"] === "ceremony-tok" ? { status: 201, body: "{}" } : webChallenge
    );
    try {
      const status = await publishToRegistry(
        SecureString.of(server.url),
        IDENTITY,
        TARBALL,
        {},
        {
          authHeaders: AUTH,
          otp: challenge => {
            expect(challenge.authUrl).to.equal("https://www.npmjs.com/auth/cli/x");
            expect(challenge.doneUrl).to.equal("https://registry.npmjs.org/-/v1/done?authId=x");
            return Computable.resolve("ceremony-tok");
          },
        }
      );
      expect(status).to.equal("published");
    } finally {
      server.close();
    }
  });

  it("re-acquires once when the first otp is refused (a stale cached token)", async () => {
    const server = await scriptedServer(request =>
      request.headers["npm-otp"] === "fresh" ? { status: 201, body: "{}" } : EOTP_REPLY
    );
    const asked: Array<string | undefined> = [];
    try {
      const status = await publishToRegistry(
        SecureString.of(server.url),
        IDENTITY,
        TARBALL,
        {},
        {
          authHeaders: AUTH,
          otp: (challenge, rejected) => {
            asked.push(rejected);
            return Computable.resolve(rejected === undefined ? "stale" : "fresh");
          },
        }
      );
      expect(status).to.equal("published");
      expect(asked).to.deep.equal([undefined, "stale"]);
      expect(server.seen.length).to.equal(3);
    } finally {
      server.close();
    }
  });

  it("fails rather than looping when the registry refuses every otp", async () => {
    const server = await scriptedServer(() => EOTP_REPLY);
    const asked: Array<string | undefined> = [];
    try {
      let thrown: unknown;
      await publishToRegistry(
        SecureString.of(server.url),
        IDENTITY,
        TARBALL,
        {},
        {
          authHeaders: AUTH,
          otp: (challenge, rejected) => {
            asked.push(rejected);
            return Computable.resolve("refused");
          },
        }
      ).catch(err => (thrown = err));
      expect((thrown as Error).message).to.match(/failed \(401\)/);
      expect(asked.length).to.equal(2);
    } finally {
      server.close();
    }
  });

  it("surfaces the raw challenge without a provider (non-2FA-capable caller)", async () => {
    const server = await scriptedServer(() => EOTP_REPLY);
    try {
      let thrown: unknown;
      await publishToRegistry(SecureString.of(server.url), IDENTITY, TARBALL, {}, { authHeaders: AUTH }).catch(err => (thrown = err));
      expect((thrown as Error).message).to.match(/one-time pass/);
      expect(server.seen.length).to.equal(1);
    } finally {
      server.close();
    }
  });
});

describe("versionMetadataOf", () => {
  const dist = { tarball: "https://registry.npmjs.org/x/-/x-1.0.0.tgz", integrity: "sha512-AAAA", shasum: "abc" };
  it("reads the licence as a string, as an object, or as the legacy list, and the strongest digest", () => {
    expect(versionMetadataOf({ name: "x", version: "1.0.0", dist, license: "MIT OR Apache-2.0" })).to.deep.equal({
      licenses: [{ text: "MIT OR Apache-2.0" }],
      hashes: [{ algorithm: "sha512", encoding: "base64", value: "AAAA" }],
    });
    expect(
      versionMetadataOf({
        name: "x",
        version: "1.0.0",
        dist: { tarball: dist.tarball, shasum: "ABC" },
        license: { type: "BSD-3-Clause", url: "https://x/LICENSE" },
      }).licenses
    ).to.deep.equal([{ text: "BSD-3-Clause", url: "https://x/LICENSE" }]);
    expect(
      versionMetadataOf({ name: "x", version: "1.0.0", dist, licenses: [{ type: "MIT" }, { type: "GPL-2.0", url: "https://x/GPL" }] })
        .licenses
    ).to.deep.equal([{ text: "MIT" }, { text: "GPL-2.0", url: "https://x/GPL" }]);
  });

  it("states nothing where the manifest declares no licence and the registry no digest", () => {
    expect(versionMetadataOf({ name: "x", version: "1.0.0", dist: { tarball: dist.tarball } })).to.deep.equal({
      licenses: [],
      hashes: [],
    });
  });
});

describe("NPM_FORMAT.purl", () => {
  it("names a package as the purl spec spells npm's, the scope's @ encoded", () => {
    expect(NPM_FORMAT.purl!("lodash", "4.17.21")).to.equal("pkg:npm/lodash@4.17.21");
    expect(NPM_FORMAT.purl!("@babel/core", "7.24.0")).to.equal("pkg:npm/%40babel/core@7.24.0");
    expect(NPM_FORMAT.purl!("pkg", "1.0.0+build.5")).to.equal("pkg:npm/pkg@1.0.0%2Bbuild.5");
  });
});

describe("NPM_FORMAT.readContentPackage", () => {
  /* The format reads with the installation's list, which a source tree lacks. */
  beforeEach(() => useInstalledPackageExtensions(NO_PACKAGE_EXTENSIONS));

  function packageFiles(manifest: Record<string, unknown>): FileSet {
    return new FileSet(new Map([["package.json", MemoryFile.from(JSON.stringify(manifest))]]));
  }

  async function failure(computable: Computable<unknown>): Promise<Error> {
    try {
      await computable;
    } catch (err) {
      return err as Error;
    }
    throw new Error("expected rejection, but it resolved");
  }

  const MANIFEST = {
    name: "amperize",
    version: "1.2.3",
    dependencies: { xmldom: "^0.6.0", fsevents: "^2.0.0" },
    optionalDependencies: { fsevents: "^2.0.0" },
    peerDependencies: { react: ">=16", ganache: "^7.0.0" },
    peerDependenciesMeta: { ganache: { optional: true } },
  };

  it("reads identity + requirements from the package.json, npm's reading", async () => {
    const content = await NPM_FORMAT.readContentPackage(packageFiles(MANIFEST));
    expect(content.name).to.equal("amperize");
    expect(versionToString(content.version)).to.equal("1.2.3");
    /* Regular dep kept; optionalDependencies dropped (their platform gates are
     * unprobeable in a manifest read, and optional means absence is tolerated)
     * including the fsevents dependencies-entry it overrides; non-optional peer
     * kept as expected-provided; an `optional: true` peer kept too, as
     * optional-provided — never installed, but a requirement all the same, so
     * the requirer can reach the package when a consumer does provide it. */
    expect(content.requirements).to.deep.equal([
      { name: "xmldom", versionConstraint: "^0.6.0" },
      { name: "react", versionConstraint: ">=16", provided: "expected" },
      { name: "ganache", versionConstraint: "^7.0.0", provided: "optional" },
    ]);
  });

  it("requires a package.json at the content root, and says how to project to it", async () => {
    /* The git-tarball shape: manifest one level down, the root not stripped. */
    const files = new FileSet(new Map([["amperize-main/package.json", MemoryFile.from(JSON.stringify(MANIFEST))]]));
    const err = await failure(NPM_FORMAT.readContentPackage(files));
    expect(err.message).to.contain("no package.json at the content root");
    expect((err as FabrError).help.join("\n")).to.contain(":*:**");
  });

  it("rejects a manifest with no version", async () => {
    const unversioned: Record<string, unknown> = { ...MANIFEST };
    delete unversioned.version;
    const err = await failure(NPM_FORMAT.readContentPackage(packageFiles(unversioned)));
    expect(err.message).to.contain("package.json declares no version");
  });
});

describe("tripleToNpm", () => {
  it("projects a macOS triple (deployment-version form) to darwin/arm64", () => {
    expect(tripleToNpm("arm64-apple-macosx15.0")).to.deep.equal({ os: "darwin", cpu: "arm64", libc: undefined });
  });

  it("projects an intel macOS triple", () => {
    expect(tripleToNpm("x86_64-apple-darwin")).to.deep.equal({ os: "darwin", cpu: "x64", libc: undefined });
  });

  it("reads libc off a linux triple's abi field", () => {
    expect(tripleToNpm("x86_64-linux-gnu")).to.deep.equal({ os: "linux", cpu: "x64", libc: "glibc" });
    expect(tripleToNpm("x86_64-linux-musl")).to.deep.equal({ os: "linux", cpu: "x64", libc: "musl" });
    expect(tripleToNpm("aarch64-unknown-linux-musl")).to.deep.equal({ os: "linux", cpu: "arm64", libc: "musl" });
  });

  it("defaults an unmarked linux abi to glibc", () => {
    expect(tripleToNpm("aarch64-linux")).to.deep.equal({ os: "linux", cpu: "arm64", libc: "glibc" });
  });

  it("projects a windows triple (no libc)", () => {
    expect(tripleToNpm("x86_64-pc-windows-msvc")).to.deep.equal({ os: "win32", cpu: "x64", libc: undefined });
  });

  it("projects an AIX triple, and node's own `<arch>-aix` form", () => {
    expect(tripleToNpm("powerpc64-ibm-aix7.2")).to.deep.equal({ os: "aix", cpu: "ppc64", libc: undefined });
    expect(tripleToNpm("ppc64-aix")).to.deep.equal({ os: "aix", cpu: "ppc64", libc: undefined });
  });

  it("is lenient about vendor presence (3- vs 4-part)", () => {
    expect(tripleToNpm("x86_64-linux-gnu")).to.deep.equal(tripleToNpm("x86_64-unknown-linux-gnu"));
  });

  it("projects the BSDs", () => {
    expect(tripleToNpm("x86_64-unknown-freebsd").os).to.equal("freebsd");
    expect(tripleToNpm("x86_64-unknown-openbsd").os).to.equal("openbsd");
    expect(tripleToNpm("x86_64-unknown-netbsd").os).to.equal("netbsd");
  });

  it("leaves an unrecognized arch/os undefined rather than guessing", () => {
    expect(tripleToNpm("sparc-sun-solaris")).to.deep.equal({ os: undefined, cpu: undefined, libc: undefined });
  });

  it("gates android on os:android, not the linux the triple also names", () => {
    /* npm's `os` vocabulary has android as its own value; bionic isn't glibc/musl. */
    expect(tripleToNpm("aarch64-linux-android")).to.deep.equal({ os: "android", cpu: "arm64", libc: undefined });
    expect(tripleToNpm("armv7a-unknown-linux-androideabi")).to.deep.equal({
      os: "android",
      cpu: "arm",
      libc: undefined,
    });
  });

  it("maps the less-common arch fields to node's cpu vocabulary", () => {
    expect(tripleToNpm("powerpc64le-unknown-linux-gnu").cpu).to.equal("ppc64");
    expect(tripleToNpm("s390x-ibm-linux-gnu").cpu).to.equal("s390x");
    expect(tripleToNpm("riscv64-unknown-linux-gnu").cpu).to.equal("riscv64");
    expect(tripleToNpm("loongarch64-unknown-linux-gnu").cpu).to.equal("loong64");
  });

  it("reads node's own arch spelling, as the fallback triple emits it", () => {
    /* hostTriple falls back to `<process.arch>-<process.platform>` on a platform
     * it has no triple for, so those spellings must map or the cpu gate is lost. */
    expect(tripleToNpm("x64-freebsd").cpu).to.equal("x64");
    expect(tripleToNpm("ia32-openbsd").cpu).to.equal("ia32");
    expect(tripleToNpm("s390-zos").cpu).to.equal("s390");
  });
});

describe("platformGatesOf", () => {
  it("gates a package on the one platform its native code is built for", () => {
    expect(platformGatesOf(["aarch64-apple-macosx"])).to.deep.equal({ os: ["darwin"], cpu: ["arm64"] });
    expect(platformGatesOf(["x86_64-unknown-linux-musl"])).to.deep.equal({ os: ["linux"], cpu: ["x64"], libc: ["musl"] });
  });

  it("states no libc for a static Linux program, which runs on either", () => {
    expect(platformGatesOf(["x86_64-unknown-linux"])).to.deep.equal({ os: ["linux"], cpu: ["x64"] });
    expect(platformGatesOf(["x86_64-unknown-linux-gnu", "x86_64-unknown-linux"])).to.deep.equal({ os: ["linux"], cpu: ["x64"] });
  });

  it("lists several platforms only where every pairing of their os and cpu is built", () => {
    expect(
      platformGatesOf(["x86_64-unknown-linux", "aarch64-unknown-linux", "x86_64-apple-macosx", "aarch64-apple-macosx"])
    ).to.deep.equal({ os: ["darwin", "linux"], cpu: ["arm64", "x64"] });
    expect(platformGatesOf(["x86_64-unknown-linux", "aarch64-apple-macosx"])).to.equal(undefined);
  });

  it("gates nothing where there is no native code, or a platform npm has no name for", () => {
    expect(platformGatesOf([])).to.equal(undefined);
    expect(platformGatesOf(["sparc-sun-solaris"])).to.equal(undefined);
  });
});

describe("guardGatesOf", () => {
  it("states what a TARGET guard admits as npm's gates, libc only where every Linux platform it admits names one", () => {
    /* A guard matches how a triple is spelled: `x86_64-*-linux*` matches Android's, `x86_64-unknown-linux-android`, too. */
    expect(guardGatesOf({ guard: [["TARGET", "x86_64-*-linux*"]], configuration: [] })).to.deep.equal({
      os: ["android", "linux"],
      cpu: ["x64"],
    });
    expect(guardGatesOf({ guard: [["TARGET", "x86_64-*-linux-[gm]*"]], configuration: [] })).to.deep.equal({
      os: ["linux"],
      cpu: ["x64"],
    });
    expect(guardGatesOf({ guard: [["TARGET", "x86_64-*-linux-musl"]], configuration: [] })).to.deep.equal({
      os: ["linux"],
      cpu: ["x64"],
      libc: ["musl"],
    });
    expect(guardGatesOf({ guard: [["TARGET", "aarch64-apple-*"]], configuration: [] })).to.deep.equal({
      os: ["darwin"],
      cpu: ["arm64"],
    });
    /* npm refuses a libc gate anywhere but Linux: none where a guard admits another OS. */
    expect(guardGatesOf({ guard: [["TARGET", "x86_64-*-*-gnu"]], configuration: [] })).to.deep.equal({
      os: ["linux", "win32"],
      cpu: ["x64"],
    });
  });

  it("refuses a guard admitting platforms npm cannot state, or none, or on another property", () => {
    /* Windows has no riscv64 build of the platforms fabr knows: npm cannot state the rest. */
    expect(() => guardGatesOf({ guard: [["TARGET", "*-*-*-gnu"]], configuration: [] })).to.throw(
      /npm cannot publish the guard <TARGET=\*-\*-\*-gnu>: it admits .* but not .*win32 riscv64/
    );
    expect(() => guardGatesOf({ guard: [["TARGET", "x86_64-*-darwin*"]], configuration: [] })).to.throw(
      "admits no platform npm can name"
    );
    expect(() =>
      guardGatesOf({
        guard: [
          ["TARGET", "*"],
          ["STAGE", "1"],
        ],
        configuration: [],
      })
    ).to.throw("npm cannot publish a variant selected by STAGE");
  });
});

describe("tripleToNpm of hostTriple", () => {
  it("produces a triple that projects back to the running platform", () => {
    const triple = hostTriple();
    const npm = tripleToNpm(triple);
    expect(npm.os).to.equal(process.platform);
    expect(npm.cpu).to.equal(process.arch);
    /* libc is meaningful only on linux; elsewhere the abi carries no libc. */
    if (process.platform === "linux") {
      expect(npm.libc).to.be.oneOf(["glibc", "musl"]);
    } else {
      expect(npm.libc).to.equal(undefined);
    }
  });
});
