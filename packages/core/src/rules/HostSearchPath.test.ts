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

import { holdsNodes } from "../core/TargetRef";
import { expect } from "chai";
import { SecureString } from "../core/SecureString";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { BuildCache } from "../core/BuildCache";
import { ComputableSource } from "../core/Computable";
import { EMPTY_FILESET, FileSet } from "../core/FileSet";
import { BuildAction } from "../core/BuildAction";
import { createPipelineAction, stagePipeline } from "../core/PipelineAction";
import { hashString } from "../core/FSWrapper";
import { hostFiles } from "../model/ExecutionContext";
import { TargetRef } from "../core/TargetRef";
import type { TargetContext } from "../context/index";
import { manifestArguments, RunnableArgument, RunnableFileSet, toArgv } from "../core/RunnableFileSet";
import { HostLink } from "../core/SymlinkFile";
import { parseName } from "../model/Parser";
import { toPosix } from "../support/Paths";
import { HostSearchPathRepository } from "./HostSearchPath";

/** @return the command line `args` are run as ({@link toArgv}), as text. */
function argvText(args: readonly RunnableArgument[], anchor?: string): string[] {
  return toArgv(args, anchor).map(arg => arg.toUnmaskedString());
}

function toPromise<T>(computable: ComputableSource<T>): Promise<T> {
  return new Promise((resolve, reject) => computable.then(resolve, reject));
}

describe("HostSearchPathRepository", () => {
  let dir: string;
  let cacheRoot: string;
  let repository: HostSearchPathRepository;
  let savedPath: string | undefined;

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fabr-host-repo-")));
    cacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), "fabr-host-repo-cache-"));
    fs.writeFileSync(path.join(dir, "tool"), "#!/bin/sh\necho tool\n", { mode: 0o755 });
    savedPath = process.env.PATH;
    process.env.PATH = dir;
    repository = repositoryFor("run");
  });

  afterEach(() => {
    process.env.PATH = savedPath;
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(cacheRoot, { recursive: true, force: true });
  });

  /** Make the repository a `@host` declaration makes in a configuration under `operation`. */
  const repositoryFor = (operation: string): HostSearchPathRepository =>
    new HostSearchPathRepository(
      { ...holdsNodes(), name: "@host", operation } as unknown as TargetContext,
      hostFiles(new BuildCache(cacheRoot, { log: () => undefined }))
    );
  /** Resolve the program `name` in `repo`, and @return its node's files. */
  const resolvedAs = (name: string, repo = repository): ComputableSource<FileSet> =>
    repo
      .resolvedTarget((repo.getPrefixMatches(parseName(name))[0].ref as TargetRef).name)
      .then(node => node.content.files() as ComputableSource<FileSet>);

  it("resolves a program found on PATH to a runnable run where it lies", async () => {
    const resolved = await toPromise(resolvedAs("tool"));
    expect(resolved).to.be.instanceOf(RunnableFileSet);
    const runnable = resolved as RunnableFileSet;
    /* Nothing is installed: the program is the entry, at its own location. */
    expect(runnable.size).to.equal(0);
    const link = runnable.surface.getFile("tool");
    expect(link).to.be.instanceOf(HostLink);
    expect((link as HostLink).location).to.equal(path.join(dir, "tool"));
    expect((link as HostLink).contentHash).to.equal(hashString("#!/bin/sh\necho tool\n"));
    expect(runnable.toCommandLine(["x"], { base: "tools" })).to.deep.equal([link, "x"]);
    expect(argvText(runnable.toCommandLine(["x"]))).to.deep.equal([path.join(dir, "tool"), "x"]);
  });

  it("resolves a program by its absolute path, named as its last part", async () => {
    const resolved = (await toPromise(resolvedAs(toPosix(path.join(dir, "tool"))))) as RunnableFileSet;
    expect((resolved.surface.getFile("tool") as HostLink).location).to.equal(path.join(dir, "tool"));
    expect(argvText(resolved.toCommandLine([]))).to.deep.equal([path.join(dir, "tool")]);
  });

  it("keys a program by its content and command, not where it was found", async () => {
    const other = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fabr-host-repo-other-")));
    try {
      fs.symlinkSync(dir, path.join(other, "linked"));
      const here = (await toPromise(resolvedAs("tool"))) as RunnableFileSet;
      const there = (await toPromise(resolvedAs(toPosix(path.join(other, "linked", "tool"))))) as RunnableFileSet;
      expect(argvText(there.toCommandLine())).to.deep.equal([path.join(other, "linked", "tool")]);
      expect(manifestArguments(there.toCommandLine(["-x"]))).to.equal(manifestArguments(here.toCommandLine(["-x"])));
      /* Run as a command, the program keys one action wherever it was found. */
      const actionOf = (runnable: RunnableFileSet): BuildAction => {
        const { files, specs } = stagePipeline(
          [[{ runnable, args: [SecureString.of("-x")], stdout: SecureString.of("out") }]],
          EMPTY_FILESET
        );
        return createPipelineAction(files, specs, [], undefined);
      };
      expect(actionOf(there).actionKey()).to.equal(actionOf(here).actionKey());
      expect(actionOf(here).actionKey()).not.to.include(dir);
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });

  it("resolves under any operation but `run` to the one link, named as the command", async () => {
    for (const operation of ["files", "build"]) {
      const files: FileSet = await toPromise(resolvedAs("tool", repositoryFor(operation)));
      expect(files).not.to.be.instanceOf(RunnableFileSet);
      expect([...files].map(([name]) => name)).to.deep.equal(["tool"]);
    }
  });

  it("refuses what is not a program's name", () => {
    expect(() => repository.getPrefixMatches(parseName("bin/tool"))).to.throw(/not the name of a program/);
    expect(() => repository.getPrefixMatches(parseName("./tool"))).to.throw(/not the name of a program/);
    expect(() => repository.getPrefixMatches(parseName("*"))).to.throw(/not the name of a program/);
    expect(() => repository.getPrefixMatches(parseName("tool!"))).to.throw(/override marker/);
  });

  it("fails for a program not on PATH", async () => {
    const failure = await toPromise(resolvedAs("missing")).then(
      () => undefined,
      (err: Error) => err
    );
    expect(failure?.message).to.match(/Unable to find 'missing' in PATH/);
  });
});
