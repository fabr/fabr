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
import { Computable } from "../core/Computable";
import { IncompleteRef } from "../core/IncompleteRef";
import { TargetRef, holdsNodes } from "../core/TargetRef";
import { SecureString } from "../core/SecureString";
import { parseName } from "../model/Parser";
import { TargetContext } from "../context/index";
import { GitRepository, remoteOf, tagNameError } from "./GitRepository";

const COMMIT = "0123456789abcdef0123456789abcdef01234567";

/** A repository's context with only what naming and making a node read. */
function fakeContext(operation = "build"): TargetContext {
  return {
    ...holdsNodes(),
    name: "@gh",
    operation,
    execution: { getOrCreatePluginContext: <T>(_key: unknown, create: () => T): T => create(), buildCache: {} },
  } as unknown as TargetContext;
}

const repository = (operation?: string): GitRepository =>
  new GitRepository(fakeContext(operation), SecureString.of("https://github.com/"));

describe("GitRepository", () => {
  describe("getPrefixMatches", () => {
    it("answers a repository path and commit with the commit's target, the rest projecting into it", () => {
      const [match] = repository().getPrefixMatches(parseName(`owner/repo:${COMMIT}:docs/**`));
      expect(match.ref).to.be.instanceOf(TargetRef);
      expect((match.ref as TargetRef).name).to.equal(`owner/repo:${COMMIT}`);
      expect(match.rest.toBaseString()).to.equal("docs/**");
      expect(match.retainedPrefix).to.equal("");
    });

    it("answers a repository path in subgroups, its '/'s part of the path", () => {
      const [match] = repository().getPrefixMatches(parseName(`group/sub/repo:${COMMIT}`));
      expect((match.ref as TargetRef).name).to.equal(`group/sub/repo:${COMMIT}`);
      expect(match.rest.toBaseString()).to.equal("");
    });

    it("answers a repository path alone with a reference that needs a revision", () => {
      const [match] = repository().getPrefixMatches(parseName("owner/repo"));
      expect(match.ref).to.be.instanceOf(IncompleteRef);
      expect((match.ref as IncompleteRef).name).to.equal("owner/repo");
    });

    it("ends a revision only at ':', so a '/' after it is part of the revision", () => {
      const [match] = repository().getPrefixMatches(parseName(`owner/repo:${COMMIT}/docs`));
      expect((match.ref as TargetRef).name).to.equal(`owner/repo:${COMMIT}/docs`);
    });

    it("refuses a pattern in the repository path or revision", () => {
      expect(() => repository().getPrefixMatches(parseName("owner/*:abc"))).to.throw(/literally/);
    });
  });

  describe("resolvedTarget", () => {
    it("makes a plain node keyed by the commit alone", async () => {
      const node = await repository().resolvedTarget(`owner/repo:${COMMIT}`);
      expect(node.content.key).to.equal(`git ${COMMIT}`);
      expect(node.content.plain).to.equal(true);
    });

    it("refuses a revision that can be no tag's name", () =>
      expectRejection(repository().resolvedTarget("owner/repo:v1..0"), /'v1..0' in '@gh:owner\/repo:v1..0' is not a revision/));

    it("refuses an operation other than build and files", () =>
      expectRejection(repository("run").resolvedTarget(`owner/repo:${COMMIT}`), /publishes nothing for 'run'/));
  });

  describe("list", () => {
    it("refuses to list the repositories under the URL", () => expectRejection(repository().list(""), /cannot list the repositories/));
  });

  describe("tagNameError", () => {
    it("accepts what git accepts as a tag's name", () => {
      for (const tag of ["v1.0", "rel/1.0", "1.0-rc.1", "abc1234", "@x"]) {
        expect(tagNameError(tag), tag).to.equal(undefined);
      }
    });

    it("refuses what git refuses as a ref name", () => {
      for (const tag of ["v1..0", "a b", "a~1", "a^", "x.lock", ".hidden", "a//b", "a/", "end.", "a@{1}", "@", "a\\b"]) {
        expect(tagNameError(tag), tag).to.not.equal(undefined);
      }
    });

    it("refuses what fabr reads as syntax in a name", () => {
      for (const tag of ["a$b", "a<b", "a,b", "a;b"]) {
        expect(tagNameError(tag), tag).to.match(/cannot hold/);
      }
    });
  });

  describe("remoteOf", () => {
    it("appends a repository path with a '/' between, unless the URL ends in '/' or ':'", () => {
      expect(remoteOf(SecureString.of("https://example.com/git"), "a/b").toUnmaskedString()).to.equal("https://example.com/git/a/b");
      expect(remoteOf(SecureString.of("https://github.com/"), "a/b").toUnmaskedString()).to.equal("https://github.com/a/b");
      expect(remoteOf(SecureString.of("git@github.com:"), "a/b").toUnmaskedString()).to.equal("git@github.com:a/b");
    });
  });
});

/** Expect `work` to reject with an error whose message matches `pattern`. */
function expectRejection(work: Computable<unknown>, pattern: RegExp): Promise<void> {
  return new Promise((resolve, reject) =>
    work.then(
      () => reject(new Error("expected a rejection")),
      (err: Error) => {
        try {
          expect(err.message).to.match(pattern);
          resolve();
        } catch (failure) {
          reject(failure);
        }
      }
    )
  );
}
