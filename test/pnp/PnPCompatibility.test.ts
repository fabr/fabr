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

/* The resolver is @fabr-build/js-tools'; the manifest it is compared over is
 * built by @fabr-build/js's `pnpManifestOf`, as a real build writes it. */

/*
 * PnpResolver against Yarn's own PnP runtime, as a conformance oracle: one
 * manifest, staged once, loaded into both, and every query enumerated from the
 * manifest asked of both. Results must be identical — values exactly, failures
 * by `pnpCode` (or node's `code` where node's algorithm failed). A deliberate
 * difference is listed in KNOWN_DIVERGENCES with its reason; anything else
 * fails. The scenarios and queries are PnPScenarios.ts', which the Go port's
 * conformance test runs too.
 */

import { expect } from "chai";
import * as fs from "fs";
import * as path from "path";
import { type IPnpApi, type IPnpSerializedState, PnpResolver, resolveVirtual, VIRTUAL_SEGMENT } from "@fabr-build/js-tools";
import { pnpManifestOf, treeMountOf } from "@fabr-build/js";
import {
  generated,
  type IQuery,
  makeWorkspace,
  type Outcome,
  outcome,
  poolRealpath,
  queriesFor,
  SCENARIOS,
  twoWirings,
} from "./PnPScenarios";

/** As much of `@yarnpkg/pnp` and `@yarnpkg/fslib` as the oracle uses, typed
 * here: their own declarations need a newer `@types/node` than this repo
 * pins. */
interface IYarnPnp {
  hydratePnpSource(source: string, options: { basePath: string; fakeFs: unknown; pnpapiResolution: string }): IPnpApi;
}
interface IYarnFslib {
  NodeFS: new () => unknown;
  VirtualFS: new (options: { baseFs: unknown }) => unknown;
}
/* eslint-disable-next-line @typescript-eslint/no-var-requires */
const { hydratePnpSource } = require("@yarnpkg/pnp") as IYarnPnp;
/* eslint-disable-next-line @typescript-eslint/no-var-requires */
const { NodeFS, VirtualFS } = require("@yarnpkg/fslib") as IYarnFslib;

/** `ask` with process warnings dropped: Yarn's runtime warns on a fallback
 * resolution, and the test environment's `emitWarning` rejects the error
 * object it is handed. */
function silenced<T>(ask: () => T): T {
  const emitWarning = process.emitWarning;
  process.emitWarning = () => undefined;
  try {
    return ask();
  } finally {
    process.emitWarning = emitWarning;
  }
}

/**
 * A difference fabr keeps on purpose: `applies` recognizes the query (and the
 * two outcomes), `reason` says why. Adding one is a design decision.
 */
interface IKnownDivergence {
  readonly reason: string;
  applies(query: IQuery, yarn: Outcome, fabr: Outcome, both: IPair): boolean;
}

const KNOWN_DIVERGENCES: IKnownDivergence[] = [
  {
    reason:
      "an issuer outside the manifest's tree is refused, where Yarn hands it to node's own node_modules search: " +
      "fabr's table is the whole world a build resolves in, and node's walk would find whatever is lying around",
    applies: (query, _yarn, fabr) =>
      (query.api === "resolveToUnqualified" || query.api === "resolveRequest") &&
      "error" in fabr &&
      fabr.error === "BUILTIN_NODE_RESOLUTION_FAILED",
  },
  {
    reason:
      "a symlinked tree pool's realpath is attributed to the row located through the link: fabr stages the pool " +
      "as one link, and a compiler that does not preserve symlinks names files by their real path",
    applies: (query, _yarn, _fabr, both) =>
      query.args.some(
        arg => typeof arg === "string" && poolRealpath(both.root) !== undefined && arg.startsWith(poolRealpath(both.root)!)
      ),
  },
  {
    reason:
      "realpath keeps a virtual location virtual by resolving the part before the virtual segment " +
      "(`<real pool>/__virtual__/<hash>/0/<tree>`) where Yarn re-derives the depth from the pool link " +
      "(`<pool>/__virtual__/<hash>/1/<real pool>/<tree>`) — the same file, and only fabr's spelling still names its row",
    applies: (query, yarn, fabr) =>
      (query.api === "resolveUnqualified" || query.api === "resolveRequest") &&
      "value" in yarn &&
      "value" in fabr &&
      typeof yarn.value === "string" &&
      typeof fabr.value === "string" &&
      fabr.value.split(path.sep).includes(VIRTUAL_SEGMENT) &&
      fs.realpathSync(resolveVirtual(yarn.value)) === fs.realpathSync(resolveVirtual(fabr.value)),
  },
];

/** Both runtimes over one staged manifest. */
interface IPair {
  readonly root: string;
  readonly yarn: IPnpApi;
  readonly fabr: IPnpApi;
}

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    fs.rmSync(path.dirname(root), { recursive: true, force: true });
  }
});

/** A fresh workspace, removed after the test. */
function workspace(): string {
  const root = makeWorkspace();
  roots.push(root);
  return root;
}

/** Load `state` into both runtimes, its files already staged under `root`. */
function pair(root: string, state: IPnpSerializedState): IPair {
  const text = JSON.stringify(state);
  const yarn = hydratePnpSource(text, {
    basePath: root,
    fakeFs: new VirtualFS({ baseFs: new NodeFS() }),
    pnpapiResolution: path.join(root, ".pnp.cjs"),
  });
  const fabr = new PnpResolver(JSON.parse(text) as IPnpSerializedState, root, []);
  return { root, yarn, fabr };
}

/** Ask both, and compare. Returns the mismatches rather than asserting one at
 * a time, so a run reports every divergence at once. */
function compare(both: IPair, queries: IQuery[]): string[] {
  const mismatches: string[] = [];
  for (const query of queries) {
    const call = (api: IPnpApi): unknown =>
      (api as unknown as Record<string, (...args: unknown[]) => unknown>)[query.api](...query.args);
    const yarn = outcome(() => silenced(() => call(both.yarn)));
    const fabr = outcome(() => call(both.fabr));
    if (JSON.stringify(yarn) === JSON.stringify(fabr)) {
      continue;
    }
    if (KNOWN_DIVERGENCES.some(known => known.applies(query, yarn, fabr, both))) {
      continue;
    }
    const shown = (value: unknown): string => JSON.stringify(value)?.split(both.root).join("<root>") ?? "undefined";
    mismatches.push(`${query.api}(${query.args.map(shown).join(", ")}): yarn ${shown(yarn)}, fabr ${shown(fabr)}`);
  }
  return mismatches;
}

describe("PnpResolver conforms to Yarn's PnP runtime", () => {
  for (const scenario of SCENARIOS) {
    it(`answers over ${scenario.name}`, () => {
      const root = workspace();
      const state = scenario.stage(root);
      expect(compare(pair(root, state), queriesFor(root, state))).to.deep.equal([]);
    });
  }

  it("names a virtual file's row by fabr's realpath spelling through a linked tree pool", () => {
    const root = workspace();
    const { left, right } = twoWirings();
    const state = generated(root, [left, right], undefined, true);
    const resolver = new PnpResolver(state, root, []);
    const wiring = left.packages[0];
    const file = resolver.resolveRequest("shared/index.js", path.join(root, treeMountOf(left), "index.js"));
    expect(file).to.equal(path.join(root, "store", "__virtual__", file!.split(`${path.sep}${VIRTUAL_SEGMENT}${path.sep}`)[1]));
    expect(resolver.findPackageLocator(file!)).to.deep.equal({
      name: "shared",
      reference: resolver.findPackageLocator(path.join(root, pnpManifestOf([left, right]).mountOf(wiring)))!.reference,
    });
  });
});
