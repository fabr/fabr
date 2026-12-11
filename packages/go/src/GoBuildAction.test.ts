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
import { buildFlags, buildTypeFlags, goQuoted, tagFlags } from "./GoBuildAction";

describe("a word of a command line Go splits", () => {
  it("is quoted only where it holds a space or a quote, with no escapes", () => {
    expect(goQuoted("/usr/local/bin/node")).to.equal("/usr/local/bin/node");
    expect(goQuoted("C:\\Program Files\\nodejs\\node.exe")).to.equal("'C:\\Program Files\\nodejs\\node.exe'");
    expect(goQuoted("/opt/it's here/node")).to.equal(`"/opt/it's here/node"`);
  });

  it("cannot hold both kinds of quote", () => {
    expect(() => goQuoted(`a'b"c`)).to.throw("holds both kinds of quote");
  });
});

describe("the go build flags of a configuration", () => {
  it("asks for no optimization under debug, no symbols under release, and nothing otherwise", () => {
    expect(buildTypeFlags("debug")).to.deep.equal(["-gcflags=all=-N -l"]);
    expect(buildTypeFlags("release")).to.deep.equal(["-ldflags=-s -w"]);
    expect(buildTypeFlags("fastbuild")).to.deep.equal([]);
  });

  it("gives no -tags flag for no tags", () => {
    expect(tagFlags("")).to.deep.equal([]);
    expect(tagFlags(" , ")).to.deep.equal([]);
  });

  it("gives the tags separated by spaces or commas as one sorted -tags flag, each once", () => {
    expect(tagFlags("netgo")).to.deep.equal(["-tags=netgo"]);
    expect(tagFlags("osusergo netgo")).to.deep.equal(["-tags=netgo,osusergo"]);
    expect(tagFlags("netgo,osusergo")).to.deep.equal(["-tags=netgo,osusergo"]);
    expect(tagFlags(" osusergo,  netgo ,netgo ")).to.deep.equal(["-tags=netgo,osusergo"]);
  });

  it("puts the build type's flags before the tags", () => {
    expect(buildFlags("release", "netgo")).to.deep.equal(["-ldflags=-s -w", "-tags=netgo"]);
    expect(buildFlags("debug", "")).to.deep.equal(["-gcflags=all=-N -l"]);
    expect(buildFlags("fastbuild", "")).to.deep.equal([]);
  });
});
