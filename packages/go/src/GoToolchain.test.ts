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
import { goPlatformOf, toGoReleases } from "./GoToolchain";

describe("go.dev's release list", () => {
  it("is read as each release's installable archives", () => {
    const sha = "a".repeat(64);
    const releases = toGoReleases([
      {
        version: "go1.27.4",
        files: [
          { filename: "go1.27.4.src.tar.gz", os: "", arch: "", sha256: sha, kind: "source" },
          { filename: "go1.27.4.darwin-arm64.tar.gz", os: "darwin", arch: "arm64", sha256: sha, kind: "archive" },
          { filename: "go1.27.4.darwin-arm64.pkg", os: "darwin", arch: "arm64", sha256: sha, kind: "installer" },
          { filename: "go1.27.4.windows-amd64.zip", os: "windows", arch: "amd64", sha256: sha, kind: "archive" },
        ],
      },
      {
        version: "go1.6beta1",
        files: [{ filename: "go1.6beta1.darwin-amd64.tar.gz", os: "darwin", arch: "amd64", sha256: "b".repeat(40), kind: "archive" }],
      },
    ]);
    expect(releases).to.deep.equal([
      {
        version: "1.27.4",
        archives: [
          { filename: "go1.27.4.darwin-arm64.tar.gz", os: "darwin", arch: "arm64", sha256: sha },
          { filename: "go1.27.4.windows-amd64.zip", os: "windows", arch: "amd64", sha256: sha },
        ],
      },
      { version: "1.6beta1", archives: [] },
    ]);
  });

  it("is refused where it is not a list of releases", () => {
    expect(() => toGoReleases({})).to.throw("expected an array");
    expect(() => toGoReleases([{ version: "1.27.4", files: [] }])).to.throw("starting 'go'");
  });
});

describe("a target platform", () => {
  it("is named as Go names it", () => {
    expect(goPlatformOf("aarch64-apple-darwin")).to.deep.equal({ goos: "darwin", goarch: "arm64" });
    expect(goPlatformOf("x86_64-unknown-linux-gnu")).to.deep.equal({ goos: "linux", goarch: "amd64" });
    expect(goPlatformOf("x86_64-pc-windows-msvc")).to.deep.equal({ goos: "windows", goarch: "amd64" });
    expect(goPlatformOf("x86_64-w64-mingw32")).to.deep.equal({ goos: "windows", goarch: "amd64" });
    expect(goPlatformOf("riscv64-unknown-linux-gnu")).to.deep.equal({ goos: "linux", goarch: "riscv64" });
    expect(goPlatformOf("powerpc64le-unknown-linux-gnu")).to.deep.equal({ goos: "linux", goarch: "ppc64le" });
    expect(goPlatformOf("aarch64-linux-android")).to.deep.equal({ goos: "android", goarch: "arm64" });
    expect(goPlatformOf("wasm32-wasip1")).to.deep.equal({ goos: "wasip1", goarch: "wasm" });
  });

  it("states the ARM version where the triple does", () => {
    expect(goPlatformOf("armv7-unknown-linux-gnueabihf")).to.deep.equal({ goos: "linux", goarch: "arm", goarm: "7" });
    expect(goPlatformOf("armv6-unknown-linux-gnueabihf")).to.deep.equal({ goos: "linux", goarch: "arm", goarm: "6" });
    expect(goPlatformOf("arm-unknown-linux-gnueabi")).to.deep.equal({ goos: "linux", goarch: "arm" });
  });

  it("is undefined where Go has no name for the platform", () => {
    expect(goPlatformOf("sparc-sun-plan10")).to.equal(undefined);
    expect(goPlatformOf("x86_64-unknown-haiku")).to.equal(undefined);
    /* Apple's pointer-authenticating arm64 ABI, which Go has no target for: not 32-bit ARM. */
    expect(goPlatformOf("arm64e-apple-macosx")).to.equal(undefined);
  });
});
