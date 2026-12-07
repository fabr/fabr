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
import { runFabr } from "./harness";

/* A constrained reference (`target<KEY=VALUE>`) applies a build-config delta to
 * just that reference's build; on the command line a target-taking verb takes
 * one as ls/cat do, the reference parsed identically everywhere. */
const project = {
  "PROJECT.fabr":
    "plugin @fabr-build/js;\n" +
    "default MSG = hello;\n" +
    "js_script greet { entry = ./greet.js; }\n" +
    "generate out {\n  run = greet ${MSG} > result.txt;\n}\n",
  "greet.js": 'console.log("got:" + process.argv[2]);\n',
};

describe("e2e: constrained references on the command line", () => {
  it("accepts a constrained reference on the bare `build` verb, applying its constraint", () => {
    const result = runFabr(project, ["build", "out<MSG=world>"]);
    expect(result.status).to.equal(0);
    const cat = runFabr(project, ["cat", "out<MSG=world>:result.txt"]);
    expect(cat.stdout).to.equal("got:world\n");
  });
});
