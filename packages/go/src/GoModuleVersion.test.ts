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
import { checkPathMajor, compareGoModuleVersions, GO_MODULE_VERSIONS, parseGoModuleVersion } from "./GoModuleVersion";

const v = parseGoModuleVersion;

describe("Go module versions", () => {
  it("are ordered by semantic version precedence, a pseudo-version as the prerelease it is", () => {
    const ordered = [
      "v0.0.0-20260708042240-2bd066d87f5b",
      "v0.1.0-alpha",
      "v0.1.0-alpha.2",
      "v0.1.0-alpha.10",
      "v0.1.0-beta",
      "v0.1.0",
      "v0.21.1-0.20240508182429-e35e4ccd0d2d",
      "v0.21.1",
      "v2.0.0+incompatible",
    ];
    const shuffled = [...ordered].reverse().map(v);
    expect(shuffled.sort(compareGoModuleVersions).map(version => version.text)).to.deep.equal(ordered);
  });

  it("are refused where Go would not write them", () => {
    for (const text of ["1.2.3", "v1.2", "v01.2.3", "latest", "v1.2.3-"]) {
      expect(() => v(text), text).to.throw("not a Go module version");
    }
  });

  it("are required as a floor, or exactly with `=`", () => {
    const floor = GO_MODULE_VERSIONS.parseConstraint("v1.2.0");
    expect(GO_MODULE_VERSIONS.satisfies(v("v1.2.0"), floor)).to.equal(true);
    expect(GO_MODULE_VERSIONS.satisfies(v("v1.9.0"), floor)).to.equal(true);
    expect(GO_MODULE_VERSIONS.satisfies(v("v1.1.9"), floor)).to.equal(false);
    const exact = GO_MODULE_VERSIONS.parseConstraint(GO_MODULE_VERSIONS.exactConstraint!(v("v1.2.0")));
    expect(GO_MODULE_VERSIONS.satisfies(v("v1.2.0"), exact)).to.equal(true);
    expect(GO_MODULE_VERSIONS.satisfies(v("v1.3.0"), exact)).to.equal(false);
    expect(GO_MODULE_VERSIONS.isStable!(v("v0.0.0-20260708042240-2bd066d87f5b"))).to.equal(false);
  });

  it("must agree with the major version their module's path states", () => {
    expect(() => checkPathMajor("example.com/a", v("v1.4.0"))).not.to.throw();
    expect(() => checkPathMajor("example.com/a/v2", v("v2.1.0"))).not.to.throw();
    expect(() => checkPathMajor("example.com/a", v("v2.0.0+incompatible"))).not.to.throw();
    expect(() => checkPathMajor("gopkg.in/yaml.v3", v("v3.0.1"))).not.to.throw();
    expect(() => checkPathMajor("example.com/a", v("v2.1.0"))).to.throw("not a version of example.com/a");
    expect(() => checkPathMajor("example.com/a/v2", v("v3.0.0"))).to.throw("v3.0.0 is not a version of example.com/a/v2");
    expect(() => checkPathMajor("example.com/a/v2", v("v2.0.0+incompatible"))).to.throw("+incompatible");
  });
});
