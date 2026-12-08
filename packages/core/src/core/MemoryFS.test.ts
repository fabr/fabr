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
import { ConflictError } from "./Errors";
import { FileSet } from "./FileSet";
import { MemoryFile } from "./MemoryFS";

describe("MemoryFile", () => {
  it("reads a range of its content, fewer bytes where it ends first", async () => {
    const file = MemoryFile.from("0123456789");
    expect((await file.getBuffer(2, 3)).toString()).to.equal("234");
    expect((await file.getBuffer(8)).toString()).to.equal("89");
    expect((await file.getBuffer(8, 10)).toString()).to.equal("89");
    expect((await file.getBuffer()).toString()).to.equal("0123456789");
  });

  it("getDisplayName returns a generic label rather than throwing", () => {
    expect(MemoryFile.from("x").getDisplayName()).to.equal("<generated file>");
  });

  it("a conflict between generated files reports rather than crashing", () => {
    /* Two different generated package.json at one path, with no provenance:
     * the ConflictError message falls back to getDisplayName, which must not
     * throw and mask the real conflict diagnostic. */
    const a = new FileSet(new Map([["pkg/package.json", MemoryFile.from('{"a":1}')]]));
    const b = new FileSet(new Map([["pkg/package.json", MemoryFile.from('{"b":2}')]]));
    let err: unknown;
    try {
      FileSet.unionAll(a, b);
    } catch (e) {
      err = e;
    }
    expect(err).to.be.instanceOf(ConflictError);
    expect((err as Error).message).to.include("Conflicting files for pkg/package.json");
    expect((err as Error).message).to.include("<generated file>");
  });
});
