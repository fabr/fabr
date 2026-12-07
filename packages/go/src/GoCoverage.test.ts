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
import { toLcov } from "./GoCoverage";

const SOURCES = new Map([
  ["example.com/hello/greeting.go", "./src/greeting.go"],
  ["example.com/hello/main.go", "./src/main.go"],
]);

describe("a Go coverage profile", () => {
  it("is each source's lines, a line's count the greatest of the blocks spanning it", () => {
    const profile = [
      "mode: count",
      "example.com/hello/main.go:12.13,13.2 1 0",
      "example.com/hello/greeting.go:9.31,11.3 2 3",
      "example.com/hello/greeting.go:11.3,12.2 1 1",
      "example.com/other/vendored.go:1.1,2.2 1 5",
    ].join("\n");
    expect(toLcov(profile, SOURCES)).to.equal(
      [
        "TN:",
        "SF:./src/greeting.go",
        "DA:9,3",
        "DA:10,3",
        "DA:11,3",
        "DA:12,1",
        "LF:4",
        "LH:4",
        "end_of_record",
        "TN:",
        "SF:./src/main.go",
        "DA:12,0",
        "DA:13,0",
        "LF:2",
        "LH:0",
        "end_of_record",
        "",
      ].join("\n")
    );
  });

  it("is refused where a line is not a block", () => {
    expect(() => toLcov("mode: set\nnot a block\n", SOURCES)).to.throw("line 2");
  });
});
