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
import { jvmPlatformOf, variantPlatforms } from "./MavenPlatform";

describe("JVM platforms", () => {
  it("name a triple's platform in Gradle's values, and match it by the JVM's os.name and os.arch", () => {
    expect(jvmPlatformOf("x86_64-unknown-linux-gnu")).to.deep.equal({
      os: "linux",
      arch: "x86-64",
      activation: { name: "linux", arch: "amd64" },
    });
    expect(jvmPlatformOf("x86_64-apple-macosx")).to.deep.equal({
      os: "macos",
      arch: "x86-64",
      activation: { name: "mac os x", arch: "x86_64" },
    });
    expect(jvmPlatformOf("i686-pc-windows-msvc")).to.deep.equal({
      os: "windows",
      arch: "x86",
      activation: { family: "windows", arch: "x86" },
    });
    expect(jvmPlatformOf("aarch64-unknown-linux-android")).to.equal(undefined);
    expect(jvmPlatformOf("arm64e-apple-macosx")).to.equal(undefined);
  });

  it("select a variant on the platforms its guard admits, or its configuration's TARGET", () => {
    expect(variantPlatforms({ guard: [["TARGET", "x86_64-*-linux-[gm]*"]], configuration: [] })).to.deep.equal([
      { os: "linux", arch: "x86-64", activation: { name: "linux", arch: "amd64" } },
    ]);
    expect(
      variantPlatforms({ guard: [["TARGET", "*-apple-*"]], configuration: [] }).map(({ os, arch }) => `${os} ${arch}`)
    ).to.deep.equal(["macos x86-64", "macos aarch64"]);
    expect(
      variantPlatforms({ configuration: [["TARGET", "aarch64-pc-windows-msvc"]] }).map(({ os, arch }) => `${os} ${arch}`)
    ).to.deep.equal(["windows aarch64"]);
  });

  it("select a guarded variant only on the platform its configuration builds it for", () => {
    expect(
      variantPlatforms({ guard: [["TARGET", "*-apple-*"]], configuration: [["TARGET", "aarch64-apple-macosx"]] }).map(
        ({ os, arch }) => `${os} ${arch}`
      )
    ).to.deep.equal(["macos aarch64"]);
    expect(() =>
      variantPlatforms({ guard: [["TARGET", "*-apple-*"]], configuration: [["TARGET", "x86_64-unknown-linux-gnu"]] })
    ).to.throw(/admits no platform it is built for \(x86_64-unknown-linux-gnu\)/);
  });

  it("refuse a variant selected by anything but TARGET, by nothing, or on no platform a JVM runs on", () => {
    expect(() => variantPlatforms({ guard: [["JVM_TARGET", "17"]], configuration: [] })).to.throw(/selected by JVM_TARGET/);
    expect(() => variantPlatforms({ configuration: [] })).to.throw(/does not set TARGET/);
    expect(() => variantPlatforms({ guard: [["TARGET", "*-linux-android"]], configuration: [] })).to.throw(
      /admits no platform Maven can name/
    );
  });
});
