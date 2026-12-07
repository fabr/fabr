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
import { FileSet, MemoryFile, parseName } from "@fabr-build/core";
import { remapCopyTargetName } from "./Driver";

/** Make a set of empty files named `names`. */
function filesNamed(...names: string[]): FileSet {
  return new FileSet(new Map(names.map(name => [name, MemoryFile.from("")])));
}

describe("remapCopyTargetName", () => {
  /* Each row is one element as `cp` is handed it: the name it was written as
   * (a whole reference's own name, a global's value, otherwise the name on the
   * command line) and its sets' file names. */
  const rows: Array<{ what: string; written: string; sets: string[][]; copied: string[] }> = [
    { what: "a single named file, flat", written: "files:a.txt", sets: [["a.txt"]], copied: ["a.txt"] },
    {
      what: "a quoted metacharacter file name, as itself",
      written: "files:'lit[1].txt'",
      sets: [["lit[1].txt"]],
      copied: ["lit[1].txt"],
    },
    { what: "a container, under its name", written: "box", sets: [["a.txt", "b.txt"]], copied: ["box/a.txt", "box/b.txt"] },
    {
      what: "a target's package, under the reference's last level",
      written: "deploy/app",
      sets: [["app.zip"]],
      copied: ["app/app.zip"],
    },
    {
      what: "a namespace's sets, each under its name",
      written: "tools",
      sets: [["a/a.zip"], ["b/b.zip"], ["sub/c/c.zip"]],
      copied: ["tools/a/a.zip", "tools/b/b.zip", "tools/sub/c/c.zip"],
    },
    { what: "a global's pattern value, flat", written: "src:**/*", sets: [["a.txt", "b.txt"]], copied: ["a.txt", "b.txt"] },
    { what: "a glob projection, flat", written: "files:*.txt", sets: [["a.txt", "b.txt"]], copied: ["a.txt", "b.txt"] },
    { what: "a glob under a directory, without it", written: "files:nested/*.txt", sets: [["nested/a.txt"]], copied: ["a.txt"] },
    {
      what: "a `**` under a directory, keeping the structure below it",
      written: "files:nested/**",
      sets: [["nested/a.txt", "nested/deep/c.txt"]],
      copied: ["a.txt", "deep/c.txt"],
    },
    {
      what: "an explicit rename, as renamed",
      written: "files:core/**/*.ts -> core/**/*.js",
      sets: [["core/a.js", "core/sub/b.js"]],
      copied: ["core/a.js", "core/sub/b.js"],
    },
    {
      what: "a glob before the last level, keeping what it matched",
      written: "files:*/t.ts",
      sets: [["x1/t.ts", "x2/t.ts"]],
      copied: ["x1/t.ts", "x2/t.ts"],
    },
    {
      what: "a leading `**`, keeping the whole structure",
      written: "files:**/*.txt",
      sets: [["nested/a.txt"]],
      copied: ["nested/a.txt"],
    },
    /* `:` strips the projection's prefix from the names, `/` keeps it; both land alike. */
    { what: "a file under a directory written with ':'", written: "files:nested/a.txt", sets: [["nested/a.txt"]], copied: ["a.txt"] },
    {
      what: "a file under a directory written with '/'",
      written: "files/nested/a.txt",
      sets: [["files/nested/a.txt"]],
      copied: ["a.txt"],
    },
    {
      what: "a glob under a directory written with '/'",
      written: "files/nested/*.txt",
      sets: [["files/nested/a.txt"]],
      copied: ["a.txt"],
    },
    {
      what: "a constrained container, under the name without its constraints",
      written: "one<BUILD_TYPE=release>",
      sets: [["x.txt"]],
      copied: ["one/x.txt"],
    },
    { what: "a constrained glob projection, flat", written: "one<BUILD_TYPE=release>:*.txt", sets: [["x.txt"]], copied: ["x.txt"] },
  ];
  for (const { what, written, sets, copied } of rows) {
    it(`copies ${what}`, () => {
      const files = sets.map(names => filesNamed(...names));
      const rename = remapCopyTargetName(parseName(written), files);
      expect(files.flatMap(set => [...set.rename(rename)].map(([name]) => name))).to.deep.equal(copied);
    });
  }
});
