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
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { TscDriver } from "@fabr-build/js-tools";

describe("the tsc driver installed with @fabr-build/tsfabr as typescript", () => {
  let root: string;
  let cwd: string;

  beforeEach(() => {
    cwd = process.cwd();
    root = fs.mkdtempSync(path.join(os.tmpdir(), "tsfabr-dispatch-"));
  });

  afterEach(() => {
    process.chdir(cwd);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("compiles with this platform's tsfabr", () => {
    fs.mkdirSync(path.join(root, "src"));
    fs.writeFileSync(path.join(root, "src/a.ts"), "export const answer: number = 42;\n");
    fs.writeFileSync(
      path.join(root, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { rootDir: "src", outDir: "out", declaration: true }, include: ["src"] })
    );
    process.chdir(root);
    /* A TypeScript 7 compiler the driver could not dispatch to would be
     * refused, naming @fabr-build/tsfabr. */
    expect(TscDriver.main(["-p", "tsconfig.json"])).to.equal(0);
    /* TypeScript 7's default emit is an ES module. */
    expect(fs.readFileSync(path.join(root, "out/a.js"), "utf8")).to.equal("export const answer = 42;\n");
    expect(fs.readFileSync(path.join(root, "out/a.d.ts"), "utf8")).to.contain("export declare const answer: number;");
  });
});
