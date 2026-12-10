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
import { SecureString } from "../core/SecureString";
import { Readable } from "stream";
import { HttpStatusError, NoCredentialError } from "../core/Errors";
import { GitStore, objectFormatOf, parseTree, splitBatch, unreachable } from "./GitStore";

const BLOB = "0123456789abcdef0123456789abcdef01234567";
const OTHER = "89abcdef0123456789abcdef0123456789abcdef";
const SHA256 = "a".repeat(64);

describe("GitStore", () => {
  describe("unreachable", () => {
    it("reads a failure to reach the remote as the system error it is", () => {
      const cases: Array<[string, string]> = [
        ["fatal: unable to access 'https://x/': Could not resolve host: x", "ENOTFOUND"],
        ["ssh: Could not resolve hostname x: nodename nor servname provided, or not known", "ENOTFOUND"],
        ["fatal: unable to access 'https://x/': Failed to connect to x port 443: Connection refused", "ECONNREFUSED"],
        ["ssh: connect to host x port 22: Operation timed out", "ETIMEDOUT"],
        ["fatal: unable to access 'https://x/': Recv failure: Connection reset by peer", "ECONNRESET"],
        ["ssh: connect to host x port 22: Network is unreachable", "ENETUNREACH"],
        ["ssh: connect to host x port 22: No route to host", "EHOSTUNREACH"],
        ["error: RPC failed; curl 56 Recv failure\nfatal: early EOF", "ECONNRESET"],
      ];
      for (const [stderr, code] of cases) {
        expect((unreachable(stderr) as { code?: string } | undefined)?.code, stderr).to.equal(code);
      }
    });

    it("reads an HTTP status git reports as that status", () => {
      const error = unreachable("fatal: unable to access 'https://x/': The requested URL returned error: 503");
      expect(error).to.be.instanceOf(HttpStatusError);
      expect((error as HttpStatusError).statusCode).to.equal(503);
    });

    it("reads a remote asking for a credential git was not given as no credential", () => {
      const error = unreachable("fatal: could not read Username for 'https://x': terminal prompts disabled");
      expect(error).to.be.instanceOf(NoCredentialError);
    });

    it("reads any other failure as no failure to reach the remote", () => {
      expect(unreachable("fatal: 'x' does not appear to be a git repository")).to.equal(undefined);
    });
  });

  describe("parseTree", () => {
    it("reads each entry's mode, id and path, NUL-separated", () => {
      const out = Buffer.from(
        `100644 blob ${BLOB}\tdocs/a b.md\x00100755 blob ${OTHER}\tbin/run\x00160000 commit ${BLOB}\tvendor/sub\x00`
      );
      expect(parseTree(out)).to.deep.equal([
        { mode: "100644", id: BLOB, path: "docs/a b.md" },
        { mode: "100755", id: OTHER, path: "bin/run" },
        { mode: "160000", id: BLOB, path: "vendor/sub" },
      ]);
    });

    it("keeps a path with a tab or newline in it whole", () => {
      const out = Buffer.from(`100644 blob ${BLOB}\ta\tb\nc\x00`);
      expect(parseTree(out)).to.deep.equal([{ mode: "100644", id: BLOB, path: "a\tb\nc" }]);
    });

    it("refuses a path that is not UTF-8", () => {
      const out = Buffer.concat([Buffer.from(`100644 blob ${BLOB}\t`), Buffer.from([0xff, 0xfe]), Buffer.from([0])]);
      expect(() => parseTree(out)).to.throw(/not UTF-8/);
    });

    it("reads an empty tree as no entries", () => {
      expect(parseTree(Buffer.alloc(0))).to.deep.equal([]);
    });
  });

  describe("splitBatch", () => {
    /** Split `out`, read in chunks of `size` bytes, into each object's content by id and the ids reported missing. */
    async function split(out: Buffer, size: number): Promise<{ objects: Map<string, Buffer>; missing: string[] }> {
      const chunks: Buffer[] = [];
      for (let at = 0; at < out.length; at += size) {
        chunks.push(out.subarray(at, at + size));
      }
      const objects = new Map<string, Buffer>();
      const missing: string[] = [];
      await splitBatch(Readable.from(chunks), {
        missing: id => missing.push(id),
        object: id => {
          const parts: Buffer[] = [];
          return { write: chunk => parts.push(Buffer.from(chunk)), end: () => objects.set(id, Buffer.concat(parts)) };
        },
      });
      return { objects, missing };
    }

    const binary = Buffer.from([0, 10, 255, 10]);
    const out = Buffer.concat([
      Buffer.from(`${BLOB} blob 4\n`),
      binary,
      Buffer.from(`\n${OTHER} missing\n${SHA256} blob 0\n\n${BLOB.replace("0", "f")} blob 2\nhi\n`),
    ]);

    it("hands each object its content by its size, binary and empty content included, and reports one missing", async () => {
      for (const size of [1, 3, 7, out.length]) {
        const { objects, missing } = await split(out, size);
        expect(objects.get(BLOB)!.equals(binary), `chunks of ${size}`).to.equal(true);
        expect(objects.get(SHA256)!.length).to.equal(0);
        expect(objects.get(BLOB.replace("0", "f"))!.toString()).to.equal("hi");
        expect(missing).to.deep.equal([OTHER]);
      }
    });

    it("rejects output that ends within an object", async () => {
      const truncated = Buffer.from(`${BLOB} blob 10\nabc`);
      let failure: unknown;
      await split(truncated, 4).catch(err => (failure = err));
      expect(String(failure)).to.match(/ended within an object/);
    });
  });

  describe("objectFormatOf", () => {
    it("reads 40 hex digits as SHA-1 and 64 as SHA-256", () => {
      expect(objectFormatOf(BLOB)).to.equal("sha1");
      expect(objectFormatOf(SHA256)).to.equal("sha256");
      expect(objectFormatOf("abc")).to.equal(undefined);
    });
  });

  describe("keyOf", () => {
    it("keys a store by its remote and object format, naming no part of the remote", () => {
      const remote = SecureString.of("https://user:secret@example.com/repo");
      const key = GitStore.keyOf(remote, "sha1");
      expect(key).to.match(/^git-sha1-[0-9a-f]{32}$/);
      expect(GitStore.keyOf(remote, "sha256")).to.not.equal(key);
      expect(GitStore.keyOf(SecureString.of("https://example.com/other"), "sha1")).to.not.equal(key);
      expect(GitStore.keyOf(remote, "sha1", "history")).to.not.equal(key);
    });
  });
});
