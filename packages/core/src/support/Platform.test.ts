/*
 * Copyright (c) 2022 Nathan Keynes <nkeynes@deadcoderemoval.net>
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
import { canonicalizeTargetTriple, hostTriple, splitTargetTriple, tripleAdmits, variantPlatformsOf } from "./Platform";

describe("splitTargetTriple", () => {
  it("reads an arch, a vendor, an OS with its version, and an environment", () => {
    expect(splitTargetTriple("x86_64-pc-windows-msvc")).to.deep.equal({
      arch: "x86_64",
      vendor: "pc",
      os: "windows",
      environment: "msvc",
    });
    expect(splitTargetTriple("aarch64-apple-macosx15.0")).to.deep.equal({ arch: "aarch64", vendor: "apple", os: "macosx15.0" });
    expect(splitTargetTriple("armv7-unknown-linux-gnueabihf")).to.deep.equal({
      arch: "armv7",
      vendor: "unknown",
      os: "linux",
      environment: "gnueabihf",
    });
    expect(splitTargetTriple("wasm32-wasip1")).to.deep.equal({ arch: "wasm32", vendor: "unknown", os: "wasip1" });
  });

  it("splits a triple with or without a vendor alike", () => {
    expect(splitTargetTriple("x86_64-linux-gnu")).to.deep.equal(splitTargetTriple("x86_64-unknown-linux-gnu"));
    expect(splitTargetTriple("aarch64-linux-android")).to.deep.equal({
      arch: "aarch64",
      vendor: "unknown",
      os: "linux",
      environment: "android",
    });
  });

  it("reads three fields as a vendor and an OS, unless the last names an environment", () => {
    expect(splitTargetTriple("x86_64-apple-darwin")).to.deep.equal({ arch: "x86_64", vendor: "apple", os: "macosx" });
    expect(splitTargetTriple("x86_64-w64-mingw32")).to.deep.equal({
      arch: "x86_64",
      vendor: "w64",
      os: "windows",
      environment: "gnu",
    });
    expect(splitTargetTriple("arm-none-eabi")).to.deep.equal({ arch: "arm", vendor: "unknown", os: "none", environment: "eabi" });
    expect(splitTargetTriple("powerpc64-ibm-aix7.2")).to.deep.equal({ arch: "powerpc64", vendor: "ibm", os: "aix7.2" });
  });

  it("reads four fields positionally, whatever they name", () => {
    expect(splitTargetTriple("sparc-sun-plan10-abi")).to.deep.equal({
      arch: "sparc",
      vendor: "sun",
      os: "plan10",
      environment: "abi",
    });
  });
});

describe("canonicalizeTargetTriple", () => {
  it("writes every field, in one spelling for each arch and OS", () => {
    expect(canonicalizeTargetTriple("arm64-apple-macosx15.0")).to.equal("aarch64-apple-macosx15.0");
    expect(canonicalizeTargetTriple("amd64-linux-gnu")).to.equal("x86_64-unknown-linux-gnu");
    expect(canonicalizeTargetTriple("x86_64-w64-mingw32")).to.equal("x86_64-w64-windows-gnu");
    expect(canonicalizeTargetTriple("x86_64-apple-macos14")).to.equal("x86_64-apple-macosx14");
    expect(canonicalizeTargetTriple("x86_64-apple-darwin24.6.0")).to.equal("x86_64-apple-macosx15.0");
    expect(canonicalizeTargetTriple("x86_64-apple-darwin19.6.0")).to.equal("x86_64-apple-macosx10.15");
    expect(canonicalizeTargetTriple("aarch64-apple-darwin")).to.equal("aarch64-apple-macosx");
    expect(canonicalizeTargetTriple("ppc64le-linux")).to.equal("powerpc64le-unknown-linux");
  });

  it("reads node's own arch and platform spellings, as hostTriple's fallback writes them", () => {
    expect(canonicalizeTargetTriple("x64-freebsd")).to.equal("x86_64-unknown-freebsd");
    expect(canonicalizeTargetTriple("ia32-openbsd")).to.equal("i686-unknown-openbsd");
    expect(canonicalizeTargetTriple("x64-win32")).to.equal("x86_64-unknown-windows");
  });

  it("leaves a canonical triple as it is", () => {
    for (const triple of ["x86_64-pc-windows-msvc", "aarch64-unknown-linux-musl", hostTriple()]) {
      expect(canonicalizeTargetTriple(triple)).to.equal(canonicalizeTargetTriple(canonicalizeTargetTriple(triple)));
    }
    expect(canonicalizeTargetTriple("x86_64-pc-windows-msvc")).to.equal("x86_64-pc-windows-msvc");
  });
});

describe("tripleAdmits", () => {
  it("admits a build for the same arch and OS, whatever the vendor", () => {
    expect(tripleAdmits("x86_64-unknown-linux-gnu", "x86_64-pc-linux-gnu")).to.equal(true);
    expect(tripleAdmits("x86_64-unknown-linux-gnu", "aarch64-unknown-linux-gnu")).to.equal(false);
    expect(tripleAdmits("x86_64-unknown-linux-gnu", "x86_64-unknown-freebsd")).to.equal(false);
  });

  it("admits a build naming no OS version, or one no later than the target's", () => {
    expect(tripleAdmits("aarch64-apple-macosx", "aarch64-apple-macosx15.0")).to.equal(true);
    expect(tripleAdmits("aarch64-apple-macosx13.0", "aarch64-apple-macosx15.0")).to.equal(true);
    expect(tripleAdmits("aarch64-apple-macosx15.1", "aarch64-apple-macosx15.0")).to.equal(false);
  });

  it("admits a build for an Android API level no later than the target's, and keeps OSes ending in a digit apart", () => {
    expect(tripleAdmits("aarch64-linux-android21", "aarch64-linux-android24")).to.equal(true);
    expect(tripleAdmits("aarch64-linux-android24", "aarch64-linux-android21")).to.equal(false);
    expect(tripleAdmits("wasm32-wasip1", "wasm32-wasip2")).to.equal(false);
  });

  it("admits a build naming no environment, or the target's", () => {
    expect(tripleAdmits("x86_64-unknown-linux", "x86_64-unknown-linux-musl")).to.equal(true);
    expect(tripleAdmits("x86_64-unknown-linux-musl", "x86_64-unknown-linux-musl")).to.equal(true);
    expect(tripleAdmits("x86_64-unknown-linux-musl", "x86_64-unknown-linux-gnu")).to.equal(false);
  });
});

describe("variantPlatformsOf", () => {
  const os = (triple: string): string | undefined => (triple.includes("android") ? undefined : splitTargetTriple(triple).os);

  it("admits the platforms a guard matches among those fabr knows, each in the destination's terms, and reports what is built", () => {
    const { admitted, built } = variantPlatformsOf(
      { guard: [["TARGET", "x86_64-*-linux-[gm]*"]], configuration: [["TARGET", "x86_64-unknown-linux-musl"]] },
      "X",
      os
    );
    expect([...new Set(admitted)]).to.deep.equal(["linux"]);
    expect(built).to.equal("x86_64-unknown-linux-musl");
  });

  it("admits an unguarded variant's TARGET, or nothing where it sets none", () => {
    expect(variantPlatformsOf({ configuration: [["TARGET", "aarch64-apple-macosx"]] }, "X", os).admitted).to.deep.equal(["macosx"]);
    expect(variantPlatformsOf({ configuration: [] }, "X", os)).to.deep.equal({ admitted: [] });
  });

  it("refuses a variant selected by anything but TARGET, and a guard admitting nothing the destination names", () => {
    expect(() => variantPlatformsOf({ configuration: [["MODE", "fast"]] }, "X", os)).to.throw(
      /X cannot publish a variant selected by MODE/
    );
    expect(() => variantPlatformsOf({ guard: [["TARGET", "*-linux-android"]], configuration: [] }, "X", os)).to.throw(
      /the guard <TARGET=\*-linux-android> admits no platform X can name/
    );
  });
});

describe("hostTriple", () => {
  it("spells the CPU alike on every platform, an arm64 machine as aarch64", () => {
    const cpu = new Map([
      ["x64", "x86_64"],
      ["arm64", "aarch64"],
    ]).get(process.arch);
    if (cpu !== undefined) {
      expect(hostTriple().split("-")[0]).to.equal(cpu);
    }
  });
});
