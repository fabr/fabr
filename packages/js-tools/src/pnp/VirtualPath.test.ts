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
 */

import { expect } from "chai";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { isVirtual, realpathKeepingVirtual, resolveVirtual, virtualLocation } from "./VirtualPath";

/* The cases live in the repository's test/pnp/virtual-paths.json, which the
 * Go port in packages/pnp-go runs too; its `about` describes the format. */

/** The case file: the checks grouped as tests. */
interface ICases {
  groups: Array<{ it: string; cases: Array<{ host: "posix" | "win32"; path: string; expect: string }> }>;
}

/** The case file: the nearest test/pnp/virtual-paths.json above this test,
 * the repository's own or the copy staged with the tests. */
const CASES_FILE = "test/pnp/virtual-paths.json";

/** @return the path of the case file, searching up from `dir`. */
function findCases(dir: string): string {
  const candidate = path.join(dir, CASES_FILE);
  if (fs.existsSync(candidate)) {
    return candidate;
  }
  const parent = path.dirname(dir);
  if (parent === dir) {
    throw new Error(`${CASES_FILE} is not above ${__dirname}`);
  }
  return findCases(parent);
}

const cases = JSON.parse(fs.readFileSync(findCases(__dirname), "utf8")) as ICases;

describe("resolveVirtual", () => {
  for (const group of cases.groups) {
    it(group.it, () => {
      for (const each of group.cases) {
        expect(resolveVirtual(each.path, path[each.host]), each.path).to.equal(each.expect);
      }
    });
  }

  it("tells a virtual path from a plain one, and makes one, on Windows", () => {
    const win = path.win32;
    expect(isVirtual("c:/w/lib/x.js", win)).to.equal(false);
    expect(virtualLocation("C:\\w\\.fabr-tree\\abc", "ff", win)).to.equal("C:\\w\\.fabr-tree\\__virtual__\\ff\\0\\abc");
    expect(realpathKeepingVirtual("C:\\w\\link\\__virtual__\\ff\\0\\abc", base => `${base}-real`, win)).to.equal(
      "C:\\w\\link-real\\__virtual__\\ff\\0\\abc"
    );
  });

  it("resolves a drive's root, not its current directory, where the virtual segment follows it", () => {
    const asked: string[] = [];
    realpathKeepingVirtual("C:\\__virtual__\\ff\\0\\abc", base => (asked.push(base), base), path.win32);
    expect(asked).to.deep.equal(["C:\\"]);
  });

  it("inverts virtualLocation", () => {
    const at = virtualLocation("/w/.fabr-tree/abc123", "0123456789abcdef");
    expect(at).to.equal("/w/.fabr-tree/__virtual__/0123456789abcdef/0/abc123");
    expect(resolveVirtual(`${at}/lib/x.js`)).to.equal("/w/.fabr-tree/abc123/lib/x.js");
  });
});

describe("realpathKeepingVirtual", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "fabr-virtual-"));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("resolves the part before the virtual segment and keeps the rest", () => {
    fs.mkdirSync(path.join(root, "pool", "tree"), { recursive: true });
    fs.symlinkSync(path.join(root, "pool"), path.join(root, "link"));
    const real = fs.realpathSync(path.join(root, "pool"));
    expect(realpathKeepingVirtual(path.join(root, "link", "__virtual__", "ff", "0", "tree", "x.js"))).to.equal(
      path.join(real, "__virtual__", "ff", "0", "tree", "x.js")
    );
  });

  it("is an ordinary realpath for a plain path", () => {
    fs.mkdirSync(path.join(root, "pool"));
    fs.symlinkSync(path.join(root, "pool"), path.join(root, "link"));
    expect(realpathKeepingVirtual(path.join(root, "link"))).to.equal(fs.realpathSync(path.join(root, "pool")));
  });
});
