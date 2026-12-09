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
import { platformOf } from "./DugiteDistribution";

describe("DugiteDistribution", () => {
  describe("platformOf", () => {
    it("names each platform dugite-native builds for as its archives do", () => {
      expect(platformOf("aarch64-apple-macosx15.0")).to.equal("macOS-arm64");
      expect(platformOf("x86_64-apple-darwin24.6.0")).to.equal("macOS-x64");
      expect(platformOf("x86_64-unknown-linux-gnu")).to.equal("ubuntu-x64");
      expect(platformOf("aarch64-unknown-linux-gnu")).to.equal("ubuntu-arm64");
      expect(platformOf("armv7-unknown-linux-gnueabihf")).to.equal("ubuntu-arm");
      expect(platformOf("i686-unknown-linux-gnu")).to.equal("ubuntu-x86");
      expect(platformOf("x86_64-pc-windows-msvc")).to.equal("windows-x64");
      expect(platformOf("aarch64-pc-windows-msvc")).to.equal("windows-arm64");
    });

    it("names no platform it does not build for", () => {
      expect(platformOf("x86_64-unknown-linux-musl")).to.equal(undefined);
      expect(platformOf("aarch64-unknown-linux-android")).to.equal(undefined);
      expect(platformOf("riscv64-unknown-linux-gnu")).to.equal(undefined);
      expect(platformOf("x86_64-unknown-freebsd")).to.equal(undefined);
    });
  });
});
