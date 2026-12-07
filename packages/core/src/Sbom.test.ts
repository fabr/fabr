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
import { Computable } from "./core/Computable";
import { EMPTY_FILESET } from "./core/FileSet";
import { Dependency, ResolvedNode } from "./core/PackageFileSet";
import { IVersionMetadata, RefSource, RepositoryReader } from "./core/RepositoryReader";
import { ResolvableRef } from "./core/ResolvableRef";
import { TargetRef, TargetSource } from "./core/TargetRef";
import { ResolvedRequirements } from "./context/index";
import { PackageFormat } from "./resolver/PackageFormat";
import { IResolutionOrigin, PACKAGE_RESOLUTION_PROVENANCE } from "./resolver/ResolutionProvenance";
import { NO_CONFLICTS } from "./resolver/StrictCollection";
import { ResolvedCollection } from "./resolver/Types";
import { ResolvedName } from "./Fabr";
import { cycloneDxHash, cycloneDxLicense, cycloneDxNaming, sbom } from "./Sbom";

/** A collection for requirements made by hand, which nothing here asks of. */
const NO_COLLECTION = {} as ResolvedCollection;

/** A format whose purls are `pkg:test/<name>@<version>`; nothing here resolves with it. */
const TEST_FORMAT = {
  purl: (name: string, version: string) => `pkg:test/${name}@${version}`,
  parseVersion: (version: string) => version,
} as unknown as PackageFormat<unknown, unknown>;

function resolvedFrom(name: string, version: string): IResolutionOrigin<string> {
  return {
    kind: PACKAGE_RESOLUTION_PROVENANCE,
    root: { name, versionConstraint: undefined },
    selections: [{ name, version }],
    versionToString: version => version,
    format: TEST_FORMAT,
  };
}

/** A package a reader chose at `version`, resolved and unfetched, its reader publishing `metadata` where given. */
function reader(name: string, version: string, dependencies: Dependency[] = [], metadata?: IVersionMetadata): Dependency {
  const reader = {
    identity: "test",
    format: TEST_FORMAT,
    ...(metadata === undefined ? {} : { getVersionMetadata: () => Computable.resolve(metadata) }),
  } as unknown as RepositoryReader<unknown, unknown>;
  const content = {
    key: `fetch ${name}@${version}`,
    files: () => Computable.resolve(EMPTY_FILESET),
    selection: new ResolvableRef(reader, { name, versionConstraint: version }),
  };
  return {
    reference: new ResolvableRef({} as RefSource, { name, versionConstraint: `^${version}` }),
    package: new ResolvedNode(content, name, version, dependencies, resolvedFrom(name, version)),
  };
}

/** A target's node, resolved and unbuilt, in `configuration`. */
function built(name: string, configuration = "", dependencies: Dependency[] = []): Dependency {
  return {
    reference: new TargetRef({} as TargetSource, name),
    package: new ResolvedNode(
      { key: `built ${name} ${configuration}`, files: () => Computable.resolve(EMPTY_FILESET), builds: name, configuration },
      name,
      undefined,
      dependencies,
      { kind: "target" }
    ),
  };
}

/** A target made from the package `from` is the edge to, as `patched` makes one, its build declared to fix `fixes`. */
function patchedTarget(name: string, from: Dependency, fixes: string[]): ResolvedNode {
  const pkg = from.package!;
  const resolved = new ResolvedRequirements(
    new Map([["extends", { entries: [{ source: pkg, reference: from.reference }], reading: "packages", part: 0 }]]) as never,
    [{ conflicts: NO_CONFLICTS, conflictsAmong: () => Computable.resolve(NO_CONFLICTS), collection: NO_COLLECTION, missing: [] }],
    false,
    undefined,
    fixes
  );
  return new ResolvedNode(
    {
      key: `built ${name}`,
      files: () => Computable.resolve(EMPTY_FILESET),
      builds: name,
      requirements: resolved,
      build: () => Computable.resolve([]),
      /* Carries the selection of the package it is made from. */
      ...(pkg instanceof ResolvedNode && pkg.content.selection !== undefined ? { selection: pkg.content.selection } : {}),
    },
    name,
    pkg.version,
    pkg.dependencies,
    {
      kind: "target",
    }
  );
}

/** A target `name` building `builds` whose rule requires the one requirement
 * `requirement`, holding `deps`: the package each edge binds, or its reference
 * where it binds none (a target read for its files). */
function requiringTarget(name: string, builds: string, requirement: string, deps: Dependency[]): ResolvedNode {
  const resolved = new ResolvedRequirements(
    new Map([
      [
        requirement,
        {
          entries: deps.map(dep => ({ source: dep.package ?? dep.reference, reference: dep.reference })),
          reading: "packages",
          part: 0,
        },
      ],
    ]) as never,
    [{ conflicts: NO_CONFLICTS, conflictsAmong: () => Computable.resolve(NO_CONFLICTS), collection: NO_COLLECTION, missing: [] }],
    false
  );
  return new ResolvedNode(
    {
      key: `built ${name} ${requirement}`,
      files: () => Computable.resolve(EMPTY_FILESET),
      builds,
      requirements: resolved,
      build: () => Computable.resolve([]),
    },
    name,
    undefined,
    [],
    {
      kind: "target",
    }
  );
}

/** What `title` resolved to: the one package `dep` is the edge to. */
function named(title: string, dep: Dependency): ResolvedName {
  return {
    title,
    resolved: ResolvedRequirements.of([{ source: dep.package!, reference: dep.reference }], NO_CONFLICTS, NO_COLLECTION),
  };
}

describe("sbom", () => {
  it("describes a package by its closure: each package a component by purl, with its licences, digests and edges", async () => {
    const semver = reader("semver", "7.6.3", [], {
      licenses: [{ text: "ISC" }],
      hashes: [{ algorithm: "sha512", encoding: "base64", value: Buffer.from("0123456789abcdef", "hex").toString("base64") }],
    });
    const lib = built("lib", "BUILD_TYPE=release", [semver]);
    const lodash = reader("lodash", "4.17.21", [], {
      licenses: [{ text: "MIT OR Apache-2.0" }],
      hashes: [{ algorithm: "sha1", encoding: "hex", value: "ABCDEF" }],
    });
    const express = reader("express", "4.19.2", [lodash, semver, lib], {
      licenses: [{ text: "Some Custom License", url: "https://example.com/LICENSE" }],
      hashes: [{ algorithm: "md5", encoding: "hex", value: "00" }],
    });
    const bom = await sbom([named("@npm:express:4.19.2", express)], { version: "1.2.3" });
    expect(bom.bomFormat).to.equal("CycloneDX");
    expect(bom.specVersion).to.equal("1.6");
    expect(bom.metadata.tools.components).to.deep.equal([{ type: "application", "bom-ref": "fabr", name: "fabr", version: "1.2.3" }]);
    expect(bom.metadata.component).to.deep.equal({
      type: "library",
      "bom-ref": "pkg:test/express@4.19.2",
      name: "express",
      version: "4.19.2",
      purl: "pkg:test/express@4.19.2",
      licenses: [{ license: { name: "Some Custom License", url: "https://example.com/LICENSE" } }],
    });
    expect(bom.components).to.deep.equal([
      { type: "library", "bom-ref": "lib<BUILD_TYPE=release>", name: "lib" },
      {
        type: "library",
        "bom-ref": "pkg:test/lodash@4.17.21",
        name: "lodash",
        version: "4.17.21",
        purl: "pkg:test/lodash@4.17.21",
        licenses: [{ expression: "MIT OR Apache-2.0" }],
        hashes: [{ alg: "SHA-1", content: "abcdef" }],
      },
      {
        type: "library",
        "bom-ref": "pkg:test/semver@7.6.3",
        name: "semver",
        version: "7.6.3",
        purl: "pkg:test/semver@7.6.3",
        licenses: [{ license: { id: "ISC" } }],
        hashes: [{ alg: "SHA-512", content: "0123456789abcdef" }],
      },
    ]);
    expect(bom.dependencies).to.deep.equal([
      { ref: "pkg:test/express@4.19.2", dependsOn: ["lib<BUILD_TYPE=release>", "pkg:test/lodash@4.17.21", "pkg:test/semver@7.6.3"] },
      { ref: "lib<BUILD_TYPE=release>", dependsOn: ["pkg:test/semver@7.6.3"] },
      { ref: "pkg:test/lodash@4.17.21", dependsOn: [] },
      { ref: "pkg:test/semver@7.6.3", dependsOn: [] },
    ]);
  });

  it("makes a target read for its files a component of its reader, with everything it requires, however deep the reader", async () => {
    const lodash = reader("lodash", "4.17.21");
    const app = requiringTarget("app", "app", "deps", [lodash]);
    const read: Dependency = {
      reference: new TargetRef({ resolvedTarget: () => Computable.resolve(app) } as unknown as TargetSource, "app"),
    };
    const image = requiringTarget("image", "image", "files", [read]);
    const outer = requiringTarget("outer", "outer", "dependencies", [
      { reference: new TargetRef({} as TargetSource, "image"), package: image },
    ]);
    const bom = await sbom(
      [
        {
          title: "outer",
          resolved: ResolvedRequirements.of(
            [{ source: outer, reference: new TargetRef({} as TargetSource, "outer") }],
            NO_CONFLICTS,
            NO_COLLECTION
          ),
        },
      ],
      { version: "1.2.3" }
    );
    expect(bom.dependencies).to.deep.equal([
      { ref: "outer", dependsOn: ["image"] },
      { ref: "app", dependsOn: ["pkg:test/lodash@4.17.21"] },
      { ref: "image", dependsOn: ["app"] },
      { ref: "pkg:test/lodash@4.17.21", dependsOn: [] },
    ]);
  });

  it("gives a target made from a reader package that package as its ancestor, and the advisories its build fixes", async () => {
    const lodash = reader("lodash", "4.17.15");
    const patched: Dependency = {
      reference: new TargetRef({} as TargetSource, "lodash"),
      package: patchedTarget("lodash", lodash, ["CVE-2021-23337"]),
    };
    const bom = await sbom([named("app", built("app", "", [patched]))], { version: "1.2.3" });
    expect(bom.components).to.deep.equal([
      {
        type: "library",
        "bom-ref": "lodash@4.17.15",
        name: "lodash",
        version: "4.17.15",
        pedigree: {
          ancestors: [{ type: "library", name: "lodash", version: "4.17.15", purl: "pkg:test/lodash@4.17.15" }],
          patches: [{ type: "unofficial", resolves: [{ type: "security", id: "CVE-2021-23337" }] }],
        },
      },
    ]);
  });

  it("describes a target under another operation by what its build requires", async () => {
    const lodash = reader("lodash", "4.17.15");
    const build = requiringTarget("app", "app", "deps", [lodash]);
    const run = requiringTarget("app", "app", "build", [{ reference: new TargetRef({} as TargetSource, "app"), package: build }]);
    const bom = await sbom([named("app", { reference: new TargetRef({} as TargetSource, "app"), package: run })], {
      version: "1.2.3",
    });
    expect(bom.components.map(component => component["bom-ref"])).to.deep.equal(["pkg:test/lodash@4.17.15"]);
    expect(bom.dependencies[0].dependsOn).to.deep.equal(["pkg:test/lodash@4.17.15"]);
  });

  it("describes nothing for a name resolving to several things, each a component", async () => {
    const a = reader("a", "1.0.0");
    const b = reader("b", "1.0.0");
    const name: ResolvedName = {
      title: "BOTH",
      resolved: ResolvedRequirements.of(
        [
          { source: a.package!, reference: a.reference },
          { source: b.package!, reference: b.reference },
        ],
        NO_CONFLICTS,
        NO_COLLECTION
      ),
    };
    const bom = await sbom([name], { version: "1" });
    expect(bom.metadata.component).to.equal(undefined);
    expect(bom.components.map(component => component["bom-ref"])).to.deep.equal(["pkg:test/a@1.0.0", "pkg:test/b@1.0.0"]);
  });

  it("refuses a name resolving to nothing", () => {
    const name: ResolvedName = { title: "NONE", resolved: ResolvedRequirements.of([], NO_CONFLICTS, NO_COLLECTION) };
    expect(() => sbom([name], { version: "1" })).to.throw(/'NONE' resolves to nothing/);
  });

  it("describes a declaration's requirements (a catalog's) as the declaration, by its name", async () => {
    const lodash = reader("lodash", "4.17.15");
    const express = reader("express", "4.17.1", [lodash]);
    const side = { entries: [{ source: express.package!, reference: express.reference }], reading: "packages", part: 0 };
    const name: ResolvedName = {
      title: "@cat",
      resolved: new ResolvedRequirements(
        new Map([
          ["deps", side],
          ["run_deps", side],
        ]) as never,
        [{ conflicts: NO_CONFLICTS, conflictsAmong: () => Computable.resolve(NO_CONFLICTS), collection: NO_COLLECTION, missing: [] }],
        false
      ),
    };
    const bom = await sbom([name], { version: "1" });
    expect(bom.metadata.component).to.deep.equal({ type: "application", "bom-ref": "@cat", name: "@cat" });
    expect(bom.components.map(component => component["bom-ref"])).to.deep.equal([
      "pkg:test/express@4.17.1",
      "pkg:test/lodash@4.17.15",
    ]);
    expect(bom.dependencies[0]).to.deep.equal({ ref: "@cat", dependsOn: ["pkg:test/express@4.17.1"] });
  });

  it("describes nothing for several names, each target among the components by everything it requires", async () => {
    const lodash = reader("lodash", "4.17.21");
    const semver = reader("semver", "7.6.3");
    const lib = requiringTarget("lib", "lib", "deps", [lodash]);
    const libEdge: Dependency = { reference: new TargetRef({} as TargetSource, "lib"), package: lib };
    const app = requiringTarget("app", "app", "deps", [libEdge, semver]);
    const bom = await sbom(
      [
        named("app", { reference: new TargetRef({} as TargetSource, "app"), package: app }),
        named("lib", libEdge),
        named("@npm:semver:7.6.3", semver),
      ],
      { version: "1" }
    );
    expect(bom.metadata.component).to.equal(undefined);
    expect(bom.components.map(component => [component["bom-ref"], component.type])).to.deep.equal([
      ["app", "application"],
      ["lib", "application"],
      ["pkg:test/lodash@4.17.21", "library"],
      ["pkg:test/semver@7.6.3", "library"],
    ]);
    expect(bom.dependencies).to.deep.equal([
      { ref: "app", dependsOn: ["lib", "pkg:test/semver@7.6.3"] },
      { ref: "lib", dependsOn: ["pkg:test/lodash@4.17.21"] },
      { ref: "pkg:test/lodash@4.17.21", dependsOn: [] },
      { ref: "pkg:test/semver@7.6.3", dependsOn: [] },
    ]);
  });
});

describe("cycloneDxNaming", () => {
  it("splits a purl's namespace from its name, decoded", () => {
    expect(cycloneDxNaming("pkg:npm/lodash@4.17.21")).to.deep.equal({ name: "lodash" });
    expect(cycloneDxNaming("pkg:npm/%40babel/core@7.24.0")).to.deep.equal({ group: "@babel", name: "core" });
    expect(cycloneDxNaming("pkg:maven/org.jacoco/org.jacoco.core@0.8.14")).to.deep.equal({
      group: "org.jacoco",
      name: "org.jacoco.core",
    });
  });
});

describe("cycloneDxLicense", () => {
  it("spells an SPDX id as an id, an expression as an expression, and anything else as a name", () => {
    expect(cycloneDxLicense({ text: "Apache-2.0" })).to.deep.equal({ license: { id: "Apache-2.0" } });
    expect(cycloneDxLicense({ text: "(MIT AND Zlib)" })).to.deep.equal({ expression: "(MIT AND Zlib)" });
    /* A bare token is an id only where the SPDX licence list has it. */
    expect(cycloneDxLicense({ text: "GPL-2.0" })).to.deep.equal({ license: { id: "GPL-2.0" } });
    expect(cycloneDxLicense({ text: "UNLICENSED" })).to.deep.equal({ license: { name: "UNLICENSED" } });
    expect(cycloneDxLicense({ text: "BSD" })).to.deep.equal({ license: { name: "BSD" } });
    expect(
      cycloneDxLicense({ text: "The Apache Software License, Version 2.0", url: "https://www.apache.org/licenses/LICENSE-2.0.txt" })
    ).to.deep.equal({
      license: { name: "The Apache Software License, Version 2.0", url: "https://www.apache.org/licenses/LICENSE-2.0.txt" },
    });
  });
});

describe("cycloneDxHash", () => {
  it("names the algorithm as CycloneDX does and writes the digest in hex", () => {
    expect(
      cycloneDxHash({ algorithm: "sha512", encoding: "base64", value: Buffer.from("ff00", "hex").toString("base64") })
    ).to.deep.equal({ alg: "SHA-512", content: "ff00" });
    expect(cycloneDxHash({ algorithm: "sha1", encoding: "hex", value: "ABC" })).to.deep.equal({ alg: "SHA-1", content: "abc" });
    expect(cycloneDxHash({ algorithm: "md5", encoding: "hex", value: "00" })).to.equal(undefined);
  });
});
