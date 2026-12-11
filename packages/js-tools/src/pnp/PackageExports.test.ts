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
import * as path from "path";
import {
  encodeTargetPath,
  exportedSubpath,
  type ExportsValue,
  resolveExports,
  resolveExportsAll,
  resolveImports,
  resolveImportsAll,
  toExportsValue,
} from "./PackageExports";

/* The cases live in the repository's test/pnp/package-exports.json, which the
 * Go port in packages/pnp-go runs too; its `about` describes the format. */

/** One check: a call and what it must answer. */
interface ICheck {
  call: "exports" | "exportsAll" | "imports" | "importsAll" | "exportedSubpath" | "encode" | "encodeRoundTrip" | "value";
  map?: unknown;
  subpath?: string;
  file?: string;
  files?: string[];
  name?: string;
  json?: unknown;
  conditions?: string | string[];
  validate?: boolean;
  expect?: unknown;
  throws?: string;
}

/** The case file: named condition sets, and the checks grouped as tests. */
interface ICases {
  conditionSets: Record<string, string[]>;
  groups: Array<{ describe: string; it: string; checks: ICheck[] }>;
}

/** The case file: the nearest test/pnp/package-exports.json above this test,
 * the repository's own or the copy staged with the tests. */
const CASES_FILE = "test/pnp/package-exports.json";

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

/** @return the condition set a check names, by set name or as a list. */
function conditionsOf(check: ICheck): Set<string> {
  const { conditions = [] } = check;
  return new Set(typeof conditions === "string" ? cases.conditionSets[conditions] : conditions);
}

/** @return what `check`'s call answers, `null` for none. */
function answer(check: ICheck): unknown {
  const map = toExportsValue(check.map) as ExportsValue;
  const conditions = conditionsOf(check);
  const validate = check.validate ?? true;
  switch (check.call) {
    case "exports":
      return resolveExports(map, check.subpath!, conditions, validate) ?? null;
    case "exportsAll":
      return resolveExportsAll(map, check.subpath!, conditions, validate);
    case "imports":
      return resolveImports(map, check.subpath!, conditions, validate) ?? null;
    case "importsAll":
      return resolveImportsAll(map, check.subpath!, conditions, validate);
    case "exportedSubpath":
      return exportedSubpath(map, check.files ?? [check.file!], conditions, validate) ?? null;
    case "encode":
      return encodeTargetPath(check.name!);
    case "encodeRoundTrip":
      return resolveExports({ "./x": `./${encodeTargetPath(check.name!)}` }, "./x", conditions) ?? null;
    case "value":
      return toExportsValue(check.json);
  }
}

/** @return what `check` must answer: its `expect`, or for a round trip the file it names. */
function expected(check: ICheck): unknown {
  return check.call === "encodeRoundTrip" ? `./${check.name!}` : check.expect;
}

const described = new Map<string, Array<{ it: string; checks: ICheck[] }>>();
for (const group of cases.groups) {
  described.set(group.describe, [...(described.get(group.describe) ?? []), group]);
}
for (const [name, groups] of described) {
  describe(name, () => {
    for (const group of groups) {
      it(group.it, () => {
        for (const check of group.checks) {
          const label = JSON.stringify(check);
          if (check.throws !== undefined) {
            expect(() => answer(check), label).to.throw(new RegExp(check.throws));
          } else {
            expect(answer(check), label).to.deep.equal(expected(check));
          }
        }
      });
    }
  });
}
