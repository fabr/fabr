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

import fs from "fs";
import os from "os";
import path from "path";
import { spawnSync } from "child_process";
import { expect } from "chai";
import { removeTree, runFabr, runFabrSequence, withShell } from "./harness";

/* The git that makes the fixture repository and that the fixtures name as
 * `GIT = @host:git;`, found where the harness's PATH finds it. */
const GIT = ["/usr/bin/git", "/usr/local/bin/git", "/opt/homebrew/bin/git", "/bin/git"].find(candidate => fs.existsSync(candidate));
const withGit = GIT !== undefined && spawnSync(GIT, ["--version"]).status === 0 ? describe : describe.skip;

/** Run the fixture git with `args` in `cwd`, with no user or system configuration. Throws where it fails. */
function git(cwd: string, ...args: string[]): string {
  const result = spawnSync(GIT!, ["-c", "user.name=fabr", "-c", "user.email=fabr@example.com", ...args], {
    cwd,
    encoding: "utf8",
    env: { PATH: path.dirname(GIT!), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull },
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
  return result.stdout.trim();
}

withGit("e2e: git_repository", () => {
  let root: string;
  let commit: string;
  /** A second commit, adding \`docs/c.md\`, whose content no other test reads, and a script \`tool.js\`. */
  let second: string;
  let project: Record<string, string>;

  beforeAll(() => {
    /* A bare repository served over file://, as a remote is: a README, two docs, an executable script and a symlink. */
    root = fs.mkdtempSync(path.join(os.tmpdir(), "fabr-e2e-git-"));
    const work = path.join(root, "work");
    fs.mkdirSync(path.join(work, "docs"), { recursive: true });
    fs.mkdirSync(path.join(work, "bin"));
    fs.writeFileSync(path.join(work, "README.md"), "hello\n");
    fs.writeFileSync(path.join(work, "docs", "a.md"), "doc a\n");
    fs.writeFileSync(path.join(work, "docs", "b.md"), "doc b\n");
    fs.writeFileSync(path.join(work, "bin", "run.sh"), "#!/bin/sh\necho ran\n", { mode: 0o755 });
    fs.symlinkSync("README.md", path.join(work, "link"));
    git(work, "init", "-q");
    git(work, "add", "-A");
    git(work, "commit", "-qm", "init");
    commit = git(work, "rev-parse", "HEAD");
    fs.writeFileSync(path.join(work, "docs", "c.md"), "doc c\n");
    fs.writeFileSync(path.join(work, "tool.js"), "process.stdout.write('tool ran\\n');\n");
    git(work, "add", "-A");
    git(work, "commit", "-qm", "second");
    second = git(work, "rev-parse", "HEAD");
    git(work, "tag", "v1", commit);
    git(work, "tag", "-a", "-m", "release 2", "v2", second);
    git(work, "tag", "moving", commit);
    git(root, "clone", "-q", "--bare", work, "repo.git");
    git(path.join(root, "repo.git"), "config", "uploadpack.allowFilter", "true");
    git(path.join(root, "repo.git"), "config", "uploadpack.allowAnySHA1InWant", "true");
    const url = `file://${root.split(path.sep).join("/")}/`;
    project = { "PROJECT.fabr": `GIT = @host:git;\ngit_repository @local { url = "${url}"; }\n` };
  });

  afterAll(() => removeTree(root));

  it("lists a commit's files", () => {
    const result = runFabr(project, ["ls", `@local:repo.git:${commit}`]);
    expect(result.status, result.stderr).to.equal(0);
    expect(result.stdout.split("\n").filter(line => line !== "")).to.deep.equal([
      "bin/run.sh",
      "docs/a.md",
      "docs/b.md",
      "link",
      "README.md",
    ]);
  });

  it("reads a file of a commit, fetching the commit's trees and then that file's content alone", () => {
    const result = runFabr(project, ["cat", `@local:repo.git:${second}:docs/c.md`]);
    expect(result.status, result.stderr).to.equal(0);
    expect(result.stdout).to.equal("doc c\n");
    expect(result.stderr).to.match(/Fetching commit /);
    expect(result.stderr).to.match(/Fetching file /);
    expect(result.stderr).to.not.match(/Fetching \d+ files /);
  });

  it("fetches nothing again in a later run", () => {
    const [first, second] = runFabrSequence(project, [
      ["cat", `@local:repo.git:${commit}:README.md`],
      ["cat", `@local:repo.git:${commit}:README.md`],
    ]);
    expect(first.status, first.stderr).to.equal(0);
    expect(second.status, second.stderr).to.equal(0);
    expect(second.stdout).to.equal("hello\n");
    expect(second.stderr).to.not.match(/Fetching/);
  });

  withShell("stages a commit's files for a build step, an executable kept executable", () => {
    const files = {
      "PROJECT.fabr":
        project["PROJECT.fabr"] +
        `generate run { srcs = @local:repo.git:${commit}:bin/run.sh @local:repo.git:${commit}:docs/**; run = @host:/bin/sh -c "./bin/run.sh; cat docs/b.md" > out.txt; }\n`,
    };
    const result = runFabr(files, ["cat", "run:out.txt"]);
    expect(result.status, result.stderr).to.equal(0);
    expect(result.stdout).to.equal("ran\ndoc b\n");
  });

  withShell("stages every file of a whole commit for a build step", () => {
    const files = {
      "PROJECT.fabr":
        project["PROJECT.fabr"] +
        `generate run { srcs = @local:repo.git:${commit}; run = @host:/bin/sh -c "ls -R | sort" > out.txt; }\n`,
    };
    const result = runFabr(files, ["cat", "run:out.txt"]);
    expect(result.status, result.stderr).to.equal(0);
    for (const name of ["README.md", "a.md", "b.md", "run.sh", "link"]) {
      expect(result.stdout.split("\n"), result.stdout).to.include(name);
    }
  });

  it("runs a script whose entry is a file of a commit", () => {
    const files = {
      "PROJECT.fabr":
        "plugin @fabr-build/js;\n" +
        project["PROJECT.fabr"] +
        `js_script tool { entry = @local:repo.git:${second}:tool.js; }\ngenerate run { run = tool > out.txt; }\n`,
    };
    const result = runFabr(files, ["cat", "run:out.txt"]);
    expect(result.status, result.stderr).to.equal(0);
    expect(result.stdout).to.equal("tool ran\n");
  });

  it("copies a commit's files, its symlink reading through to its target", () => {
    const result = runFabr(project, ["cp", `@local:repo.git:${commit}`, "out"], [`out/${commit}/docs/a.md`, `out/${commit}/link`]);
    expect(result.status, result.stderr).to.equal(0);
    expect(result.files?.[`out/${commit}/docs/a.md`]).to.equal("doc a\n");
    expect(result.files?.[`out/${commit}/link`]).to.equal("hello\n");
  });

  withShell("merges a file from git with the same file in the project, and refuses a different one", () => {
    const build = (local: string): Record<string, string> => ({
      "PROJECT.fabr":
        project["PROJECT.fabr"] +
        `generate run { srcs = @local:repo.git:${commit}:docs/** ./docs/a.md; run = @host:/bin/sh -c "cat docs/a.md" > out.txt; }\n`,
      "docs/a.md": local,
    });
    const same = runFabr(build("doc a\n"), ["cat", "run:out.txt"]);
    expect(same.status, same.stderr).to.equal(0);
    expect(same.stdout).to.equal("doc a\n");
    const different = runFabr(build("not a\n"), ["cat", "run:out.txt"]);
    expect(different.status).to.not.equal(0);
    expect(different.stderr).to.match(/docs\/a\.md/);
  });

  it("refuses an object that is not a commit, naming it", () => {
    const tree = git(path.join(root, "work"), "rev-parse", `${commit}^{tree}`);
    const result = runFabr(project, ["ls", `@local:repo.git:${tree}`]);
    expect(result.status).to.not.equal(0);
    expect(result.stderr).to.match(/is a tree, not a commit/);
  });

  it("reads a tag's files, and an annotated tag's commit", () => {
    const lightweight = runFabr(project, ["cat", "@local:repo.git:v1:README.md"]);
    expect(lightweight.status, lightweight.stderr).to.equal(0);
    expect(lightweight.stdout).to.equal("hello\n");
    const annotated = runFabr(project, ["cat", "@local:repo.git:v2:docs/c.md"]);
    expect(annotated.status, annotated.stderr).to.equal(0);
    expect(annotated.stdout).to.equal("doc c\n");
  });

  it("lists a repository's tags", () => {
    const result = runFabr(project, ["ls", "@local:repo.git"]);
    expect(result.status, result.stderr).to.equal(0);
    expect(result.stdout.split("\n").filter(line => line !== "")).to.deep.equal(["moving", "v1", "v2"]);
  });

  it("holds the commit a tag names until --refresh reads it again", () => {
    const bare = path.join(root, "repo.git");
    const [before, held, refreshed] = runFabrSequence(project, [
      ["ls", "@local:repo.git:moving"],
      () => git(bare, "tag", "-f", "moving", second),
      ["ls", "@local:repo.git:moving"],
      ["ls", "--refresh", "@local:repo.git:moving"],
    ]);
    expect(before.status, before.stderr).to.equal(0);
    expect(before.stdout).to.not.match(/docs\/c\.md/);
    expect(held.status, held.stderr).to.equal(0);
    expect(held.stdout).to.not.match(/docs\/c\.md/);
    expect(held.stderr).to.not.match(/Fetching/);
    expect(refreshed.status, refreshed.stderr).to.equal(0);
    expect(refreshed.stdout).to.match(/docs\/c\.md/);
  });

  it("reads an abbreviated hash as the commit it begins", () => {
    const result = runFabr(project, ["cat", `@local:repo.git:${second.substring(0, 8)}:docs/c.md`]);
    expect(result.status, result.stderr).to.equal(0);
    expect(result.stdout).to.equal("doc c\n");
  });

  it("refuses an abbreviated hash that begins no commit", () => {
    const unknown = ["0000", "1111", "2222", "3333"].find(prefix => !commit.startsWith(prefix) && !second.startsWith(prefix))!;
    const result = runFabr(project, ["ls", `@local:repo.git:${unknown}`]);
    expect(result.status).to.not.equal(0);
    expect(result.stderr).to.match(/names no commit of a branch or tag/);
  });

  it("refuses a name the repository has no tag of", () => {
    const result = runFabr(project, ["ls", "@local:repo.git:main"]);
    expect(result.status).to.not.equal(0);
    expect(result.stderr).to.match(/has no tag 'main'/);
  });
});
