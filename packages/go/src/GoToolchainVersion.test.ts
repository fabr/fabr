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
import { compareGoToolchainVersions, GO_TOOLCHAIN_VERSIONS, parseGoToolchainVersion } from "./GoToolchainVersion";

const v = parseGoToolchainVersion;

describe("Go toolchain versions", () => {
  it("are ordered as Go orders them: betas, release candidates, then releases", () => {
    const ordered = ["1.20", "1.20.1", "1.21rc2", "1.21.0", "1.28beta1", "1.28beta2", "1.28rc1", "1.28.0", "1.28.3"];
    const sorted = [...ordered].reverse().map(v).sort(compareGoToolchainVersions);
    expect(sorted.map(version => version.text)).to.deep.equal(ordered);
  });

  it("name a release exactly, or every release of a minor version", () => {
    expect(GO_TOOLCHAIN_VERSIONS.exactVersion!("1.27.4")?.text).to.equal("1.27.4");
    expect(GO_TOOLCHAIN_VERSIONS.exactVersion!("1.28rc1")?.text).to.equal("1.28rc1");
    expect(GO_TOOLCHAIN_VERSIONS.exactVersion!("1.26")).to.equal(undefined);
    const minor = GO_TOOLCHAIN_VERSIONS.parseConstraint("1.26");
    expect(GO_TOOLCHAIN_VERSIONS.satisfies(v("1.26.3"), minor)).to.equal(true);
    expect(GO_TOOLCHAIN_VERSIONS.satisfies(v("1.27.0"), minor)).to.equal(false);
    expect(GO_TOOLCHAIN_VERSIONS.isStable!(v("1.26rc1"))).to.equal(false);
  });

  it("are refused where go.dev would not name them", () => {
    for (const text of ["go1.27.4", "1", "1.27.4.1", "1.28alpha1"]) {
      expect(() => v(text), text).to.throw("not a Go release version");
    }
  });
});
