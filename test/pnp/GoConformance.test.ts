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

/*
 * The Go resolver (package pnp, through its pnpquery command) against fabr's
 * TypeScript PnpResolver, as the TypeScript one is checked against Yarn's
 * runtime: each scenario of PnPScenarios.ts staged once, every
 * query of Yarn's API and of fabr's own asked of both in one order, and every
 * answer required to be identical.
 */

import { expect } from "chai";
import { spawnSync } from "child_process";
import * as fs from "fs";
import { builtinModules } from "module";
import * as path from "path";
import { PnpResolver } from "@fabr-build/js-tools";
import { ask, fabrQueriesFor, type IQuery, makeWorkspace, normalize, queriesFor, SCENARIOS } from "./PnPScenarios";

/** The Go command, staged as a resource of this test. */
const PNPQUERY = path.resolve(process.platform === "win32" ? "bin/pnpquery.exe" : "bin/pnpquery");

/** @return `value` as the command reads it: a Set as an array. */
function wire(value: unknown): unknown {
  if (value instanceof Set) {
    return [...value];
  }
  if (Array.isArray(value)) {
    return value.map(wire);
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, wire(entry)]));
  }
  return value;
}

/** @return the Go resolver's outcome for each of `queries` over the table
 * `state` staged at `root`. */
function askGo(root: string, state: unknown, queries: IQuery[]): unknown[] {
  const input = {
    root,
    state,
    options: { conditions: [], builtins: builtinModules },
    queries: queries.map(query => ({ api: query.api, args: query.args.map(wire) })),
  };
  const run = spawnSync(PNPQUERY, { input: JSON.stringify(input), maxBuffer: 1 << 30, encoding: "utf8" });
  if (run.status !== 0) {
    throw new Error(`pnpquery failed (${run.status}): ${run.stderr}`);
  }
  return JSON.parse(run.stdout) as unknown[];
}

describe("the Go PnP resolver answers as the TypeScript one", () => {
  for (const scenario of SCENARIOS) {
    it(`over ${scenario.name}`, () => {
      const root = makeWorkspace();
      try {
        const state = scenario.stage(root);
        const queries = [...queriesFor(root, state), ...fabrQueriesFor(root, state)];
        const resolver = new PnpResolver(JSON.parse(JSON.stringify(state)), root, []);
        const expected = queries.map(query => ask(resolver, query));
        const actual = askGo(root, state, queries);
        const shown = (value: unknown): string => JSON.stringify(value)?.split(root).join("<root>") ?? "undefined";
        const mismatches = queries.flatMap((query, index) => {
          const want = JSON.stringify(expected[index]);
          const got = JSON.stringify(normalize(actual[index]));
          return want === got
            ? []
            : [`${query.api}(${query.args.map(shown).join(", ")}): ts ${shown(expected[index])}, go ${shown(actual[index])}`];
        });
        expect(mismatches.slice(0, 40), `${mismatches.length} of ${queries.length} queries differ`).to.deep.equal([]);
      } finally {
        fs.rmSync(path.dirname(root), { recursive: true, force: true });
      }
    });
  }
});
