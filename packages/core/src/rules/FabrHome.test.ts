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

import { holdsNodes } from "../core/TargetRef";
import { expect } from "chai";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Computable } from "../core/Computable";
import { FileSet } from "../core/FileSet";
import { Name } from "../core/Name";
import { IncompleteRef } from "../core/IncompleteRef";
import { materializePackages, PackageFileSet, reachablePackages } from "../core/PackageFileSet";
import { AbsolutePathSource } from "../core/AbsolutePathSource";
import { FSFileSource } from "../core/FSFileSource";
import { TargetRef } from "../core/TargetRef";
import type { TargetContext } from "../context/index";
import { FabrHomeRepository } from "./FabrHome";
import { installedDirectoryOf } from "../model/Plugin";
import { BuildCache } from "../core/BuildCache";
import { LogFormatter, LogLevel } from "../support/Log";

/** A fixture installation: its `node_modules`, holding fabr's own package
 * (with `host` inside it, where fabr's code would be, looked up from) beside
 * the others. */
let root: string;
let host: string;

function install(dir: string, manifest: Record<string, unknown>, files: Record<string, string> = {}): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(manifest));
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), content);
  }
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fabr-home-")));
  install(path.join(root, "node_modules", "@fabr-build", "core"), { name: "@fabr-build/core", version: "1.0.0" });
  host = path.join(root, "node_modules", "@fabr-build", "core", "build");
  fs.mkdirSync(host, { recursive: true });
  install(
    path.join(root, "node_modules", "@fabr-build", "tool"),
    { name: "@fabr-build/tool", version: "1.2.3", dependencies: { helper: "^1.0.0" }, optionalDependencies: { absent: "^1.0.0" } },
    { "index.js": "tool", "lib/x.js": "x", "node_modules/nested/package.json": "{}" }
  );
  install(path.join(root, "node_modules", "helper"), { name: "helper", version: "1.0.0" }, { "index.js": "helper" });
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function toPromise<T>(computable: Computable<T>): Promise<T> {
  return new Promise((resolve, reject) => computable.then(resolve, reject));
}

/** Make the context of a `fabr_home` declared as `@fabr-home`. */
const declaration = (): TargetContext => ({ ...holdsNodes(), name: "@fabr-home", operation: "build" }) as unknown as TargetContext;

const repository = (): FabrHomeRepository =>
  new FabrHomeRepository(declaration(), new AbsolutePathSource(root => new FSFileSource(root)), host);

/** @return the reference `repo` answers `name` with, where that names a package. */
async function packageRef(repo: FabrHomeRepository, name: Name): Promise<TargetRef> {
  const [{ ref: entry, rest, retainedPrefix }] = await Computable.resolve(repo.getPrefixMatches(name));
  const ref = rest.isEmpty() ? entry : entry.find(rest, retainedPrefix);
  if (!(ref instanceof TargetRef)) {
    throw new Error(`'${name.toDisplayString()}' vended no reference to a package`);
  }
  return ref;
}

/** Get the installed package `ref` names, its node materialized with the nodes it reaches. */
function installed(repo: FabrHomeRepository, ref: TargetRef): Computable<PackageFileSet> {
  return repo.resolvedTarget(ref.name).then(node => materializePackages([node], true).then(([pkg]) => pkg));
}

describe("FabrHomeRepository", () => {
  it("delivers the installed package, its nested node_modules left out, with its installed dependencies", async () => {
    const repo = repository();
    const reference = await packageRef(repo, Name.fromLiteral("@fabr-build/tool"));
    const delivered = await toPromise(installed(repo, reference));
    expect(delivered.packageName).to.equal("@fabr-build/tool");
    expect(delivered.version).to.equal("1.2.3");
    expect([...delivered].map(([name]) => name).sort()).to.deep.equal(["index.js", "lib/x.js", "package.json"]);
    /* The optional dependency that is not installed is simply absent. */
    const deps = delivered.packages;
    expect(deps.map(dep => `${dep.packageName}@${dep.version}`)).to.deep.equal(["helper@1.0.0"]);
  });

  it("delivers a dependency whose exports publish no package.json, found where it is installed", async () => {
    install(
      path.join(root, "node_modules", "helper"),
      { name: "helper", version: "1.0.0", exports: "./index.mjs" },
      { "index.mjs": "helper" }
    );
    const repo = repository();
    const delivered = await toPromise(installed(repo, await packageRef(repo, Name.fromLiteral("@fabr-build/tool"))));
    expect(delivered.packages.map(dep => `${dep.packageName}@${dep.version}`)).to.deep.equal(["helper@1.0.0"]);
  });

  it("delivers an installation with a cycle through the package as one graph, the package one node of it", async () => {
    /* helper requires tool back, as a plugin requires its host: the edge back
     * leads to the very package materialized. */
    install(
      path.join(root, "node_modules", "helper"),
      { name: "helper", version: "1.0.0", dependencies: { "@fabr-build/tool": "*" } },
      { "index.js": "helper" }
    );
    const repo = repository();
    const reference = await packageRef(repo, Name.fromLiteral("@fabr-build/tool"));
    const delivered = await toPromise(installed(repo, reference));
    const tools = reachablePackages([delivered]).filter(pkg => pkg.packageName === "@fabr-build/tool");
    expect(tools).to.have.lengthOf(1);
    expect(delivered.packages[0].packages[0]).to.equal(delivered);
  });

  it("delivers copies held in the blob pool, the package itself found where it is installed", async () => {
    const cacheRoot = path.join(root, "cache");
    const repo = new FabrHomeRepository(
      declaration(),
      new AbsolutePathSource(
        root => new FSFileSource(root, undefined, new BuildCache(cacheRoot, new LogFormatter(LogLevel.Info, () => undefined)))
      ),
      host
    );
    const delivered = await toPromise(installed(repo, await packageRef(repo, Name.fromLiteral("@fabr-build/tool"))));
    for (const [, file] of [...delivered, ...delivered.packages[0]]) {
      expect(file.getAbsPath()?.startsWith(cacheRoot + path.sep)).to.equal(true);
    }
    expect(installedDirectoryOf(delivered)).to.equal(path.join(root, "node_modules", "@fabr-build", "tool"));
    expect(installedDirectoryOf(delivered.packages[0])).to.equal(path.join(root, "node_modules", "helper"));
    expect(installedDirectoryOf(new FileSet(new Map()))).to.equal(undefined);
  });

  it("chains the reference's provenance into the package built for it", async () => {
    const repo = repository();
    const step = { kind: "test-step" };
    const [delivered] = (await toPromise(
      (await packageRef(repo, Name.fromLiteral("@fabr-build/tool"))).withStep(step).materialize(declaration())
    )) as [PackageFileSet];
    expect(delivered.origin?.kind).to.equal("test-step");
    expect(delivered.origin?.parent?.kind).to.equal("fabr-home");
  });

  it("refuses an override marker: an installed package is not resolved", async () => {
    const err = await Computable.resolve(undefined)
      .then(() => repository().getPrefixMatches(Name.fromLiteral("@fabr-build/tool!").withMarker()))
      .then(
        () => undefined,
        (failure: Error) => failure
      );
    expect(err?.message).to.equal(
      "'@fabr-build/tool!' is installed with fabr, not resolved, so an override marker means nothing on it"
    );
  });

  it("names a bare scope as the namespace of it, which a package name goes on from", async () => {
    const [{ ref: scope }] = await Computable.resolve(repository().getPrefixMatches(Name.fromLiteral("@fabr-build")));
    expect(scope).to.be.instanceOf(IncompleteRef);
    expect((scope as IncompleteRef).name).to.equal("@fabr-build");
  });

  it("lists the packages installed in a scope, and refuses to list the whole installation", async () => {
    install(path.join(root, "node_modules", "@fabr-build", "core", "node_modules", "@fabr-build", "inner"), {
      name: "@fabr-build/inner",
    });
    install(path.join(root, "node_modules", "@other", "x"), { name: "@other/x" });
    const repo = repository();
    const children = await toPromise(new IncompleteRef(repo, "@fabr-build").children());
    /* Every node_modules node's search from fabr's code looks in is listed, nearest or not; another
     * scope is not. */
    expect([...children.keys()]).to.deep.equal(["core", "inner", "tool"]);
    expect((children.get("tool") as TargetRef).name).to.equal("@fabr-build/tool");
    const whole = await toPromise(new IncompleteRef(repo).children()).then(
      () => undefined,
      (err: Error) => err.message
    );
    expect(whole).to.equal("fabr's whole installation cannot be listed");
  });

  it("projects into the package after a ':'", async () => {
    const ref = await packageRef(repository(), Name.fromLiteral("@fabr-build/tool:lib/x.js"));
    expect(ref.name).to.equal("@fabr-build/tool");
    expect(ref.projections).to.have.lengthOf(1);
  });

  it("fails for a package not installed with fabr", async () => {
    const repo = repository();
    const failure = await toPromise(installed(repo, await packageRef(repo, Name.fromLiteral("@fabr-build/missing")))).then(
      () => undefined,
      (err: Error) => err.message
    );
    expect(failure).to.match(/@fabr-build\/missing is not installed with fabr/);
  });

  it("treats a name listed as both a dependency and an optional one as optional, as npm does", async () => {
    install(
      path.join(root, "node_modules", "@fabr-build", "native"),
      {
        name: "@fabr-build/native",
        version: "1.0.0",
        dependencies: { "native-other-os": "1.0.0" },
        optionalDependencies: { "native-other-os": "1.0.0" },
      },
      { "index.js": "native" }
    );
    const repo = repository();
    const delivered = await toPromise(installed(repo, await packageRef(repo, Name.fromLiteral("@fabr-build/native"))));
    expect(delivered.dependencies).to.deep.equal([]);
  });

  it("names the installed manifest it cannot read", async () => {
    fs.writeFileSync(path.join(root, "node_modules", "helper", "package.json"), JSON.stringify({ version: 1 }));
    const repo = repository();
    const failure = await toPromise<FileSet>(installed(repo, await packageRef(repo, Name.fromLiteral("@fabr-build/tool")))).then(
      () => undefined,
      (err: Error) => err.message
    );
    expect(failure).to.match(/Invalid .*node_modules[\\/]helper[\\/]package\.json: 'version' is not a string/);
  });

  it("fails for a required dependency that is not installed", async () => {
    fs.rmSync(path.join(root, "node_modules", "helper"), { recursive: true });
    const repo = repository();
    const failure = await toPromise<FileSet>(installed(repo, await packageRef(repo, Name.fromLiteral("@fabr-build/tool")))).then(
      () => undefined,
      (err: Error) => err.message
    );
    expect(failure).to.match(/@fabr-build\/tool requires helper, which is not installed with fabr/);
  });
});
