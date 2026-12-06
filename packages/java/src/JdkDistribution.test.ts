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
import { FileSet, IFile, MemoryFile, parseName, releaseRunnable, RunnableArgument, toArgv } from "@fabr-build/core";
import { adoptiumPlatformOf, JDK_BIN_DIRECTORIES } from "./JdkDistribution";

/** @return the command line `args` are run as ({@link toArgv}), as text. */
function argvText(args: readonly RunnableArgument[], anchor?: string): string[] {
  return toArgv(args, anchor).map(arg => arg.toUnmaskedString());
}

/** A release laid out as `names`, each executable where it is marked `*`. */
function release(...names: string[]): FileSet {
  return new FileSet(
    new Map(
      names.map((name): [string, IFile] =>
        name.endsWith("*") ? [name.slice(0, -1), new MemoryFile(Buffer.from(name), 0o755)] : [name, MemoryFile.from(name)]
      )
    )
  );
}

/** @return the install path `fabr run`'s `@jdk:<v>:<command>` would launch. */
function entryOf(files: FileSet, command: string): string {
  const selected = releaseRunnable(files, JDK_BIN_DIRECTORIES).selectEntry([{ pattern: parseName(command), prefix: "" }]);
  return argvText(selected!.toCommandLine())[0];
}

describe("a JDK release run", () => {
  it("offers each command in the home's bin by name, wherever the home is", () => {
    const mac = release("Contents/Home/bin/javac*", "Contents/Home/bin/java*", "Contents/Home/lib/modules", "Contents/Info.plist");
    expect(entryOf(mac, "javac")).to.equal("Contents/Home/bin/javac");
    const linux = release("bin/javac*", "bin/java*", "lib/modules");
    expect(entryOf(linux, "java")).to.equal("bin/java");
  });

  it("offers a Windows command without its .exe, and no DLL beside it", () => {
    const windows = release("bin/javac.exe", "bin/java.exe", "bin/jli.dll", "lib/modules");
    expect(entryOf(windows, "javac")).to.equal("bin/javac.exe");
    expect(releaseRunnable(windows, JDK_BIN_DIRECTORIES).selectEntry([{ pattern: parseName("jli"), prefix: "" }])).to.equal(undefined);
  });
});

describe("a target platform", () => {
  it("is named as the Adoptium API names it", () => {
    expect(adoptiumPlatformOf("aarch64-apple-macosx15.0")).to.deep.equal({ os: "mac", architecture: "aarch64" });
    expect(adoptiumPlatformOf("x86_64-apple-darwin")).to.deep.equal({ os: "mac", architecture: "x64" });
    expect(adoptiumPlatformOf("x86_64-linux-gnu")).to.deep.equal({ os: "linux", architecture: "x64" });
    expect(adoptiumPlatformOf("aarch64-unknown-linux-musl")).to.deep.equal({ os: "alpine-linux", architecture: "aarch64" });
    expect(adoptiumPlatformOf("x86_64-pc-windows-msvc")).to.deep.equal({ os: "windows", architecture: "x64" });
    expect(adoptiumPlatformOf("i686-pc-windows-msvc")).to.deep.equal({ os: "windows", architecture: "x86" });
  });

  it("names the platforms Adoptium publishes beyond x64 and aarch64", () => {
    expect(adoptiumPlatformOf("powerpc64le-unknown-linux-gnu")).to.deep.equal({ os: "linux", architecture: "ppc64le" });
    expect(adoptiumPlatformOf("s390x-ibm-linux-gnu")).to.deep.equal({ os: "linux", architecture: "s390x" });
    expect(adoptiumPlatformOf("riscv64-unknown-linux-gnu")).to.deep.equal({ os: "linux", architecture: "riscv64" });
    expect(adoptiumPlatformOf("armv7-unknown-linux-gnueabihf")).to.deep.equal({ os: "linux", architecture: "arm" });
    expect(adoptiumPlatformOf("powerpc64-ibm-aix7.2")).to.deep.equal({ os: "aix", architecture: "ppc64" });
    expect(adoptiumPlatformOf("sparcv9-sun-solaris2.11")).to.deep.equal({ os: "solaris", architecture: "sparcv9" });
  });

  it("is undefined where Adoptium has no name for it", () => {
    expect(adoptiumPlatformOf("aarch64-linux-android")).to.equal(undefined);
    expect(adoptiumPlatformOf("x86_64-unknown-freebsd")).to.equal(undefined);
    expect(adoptiumPlatformOf("wasm32-wasip1")).to.equal(undefined);
  });
});
