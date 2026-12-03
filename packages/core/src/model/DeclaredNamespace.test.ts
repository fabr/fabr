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
import { DeclKind, IBuildFile, ITargetDecl } from "./AST";
import { Name } from "../core/Name";
import { DeclaredNamespace, newNamespaceNode } from "./DeclaredNamespace";
import { parseBuildString, parseName } from "./Parser";
import { toBuildModel } from "./ModelBuilder";
import { BuildModel } from "./BuildModel";
import { EMPTY_FILESET } from "../core/FileSet";
import { LogFormatter, LogLevel } from "../support/Log";

const fakeFile = {} as IBuildFile;

function targetDecl(name: string): ITargetDecl {
  return {
    kind: DeclKind.Target,
    type: "library",
    typeOffset: 0,
    name: Name.fromLiteral(name),
    offset: 0,
    properties: [],
    source: fakeFile,
  };
}

describe("DeclaredNamespace.getPrefixMatch", () => {
  const node = newNamespaceNode();
  node.content.set("pkg", targetDecl("pkg"));
  const ns = DeclaredNamespace.of(node);

  it("strips everything before ':' (glob immediately after the target)", () => {
    /* `pkg:*.js` — colon projection: result names retain nothing of the prefix. */
    const match = ns.getPrefixMatch(parseName("pkg:*.js"));
    expect(match?.name).to.equal("pkg");
    expect(match?.retainedPrefix).to.equal("");
    expect(match?.rest.toUnmaskedString()).to.equal("*.js");
  });

  it("keeps the written name for a '/' path (glob immediately after the target)", () => {
    /* `pkg/*.txt` — plain path: the `pkg/` prefix is retained on result names. */
    const match = ns.getPrefixMatch(parseName("pkg/*.txt"));
    expect(match?.name).to.equal("pkg");
    expect(match?.retainedPrefix).to.equal("pkg/");
    expect(match?.rest.toUnmaskedString()).to.equal("*.txt");
  });

  it("strips before ':' with a literal path segment before the glob", () => {
    const match = ns.getPrefixMatch(parseName("pkg:build/*.js"));
    expect(match?.name).to.equal("pkg");
    expect(match?.retainedPrefix).to.equal("");
    expect(match?.rest.toUnmaskedString()).to.equal("build/*.js");
  });
});

describe("DeclaredNamespace, read as declarations are added", () => {
  /** @return the model of `input`, failing on any error it reports. */
  function modelOf(input: string): BuildModel {
    const errors: string[] = [];
    const log = new LogFormatter(LogLevel.Info, message => errors.push(message));
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, log)], log, []);
    expect(errors).to.deep.equal([]);
    return model;
  }

  it("answers a name with its default target where nothing else declares it", () => {
    const model = modelOf("targetdef t { }\ndefault t x { }\n");
    expect(model.getTargetDecl("x")?.type).to.equal("t");
    expect(model.getTargets().map(({ name }) => name)).to.deep.equal(["x"]);
  });

  it("answers a name with an ordinary target over its default one, either declared first", () => {
    for (const input of [
      "targetdef t { }\ntargetdef u { }\ndefault t x { }\nu x { }\n",
      "targetdef t { }\ntargetdef u { }\nu x { }\ndefault t x { }\n",
    ]) {
      expect(modelOf(input).getTargetDecl("x")?.type).to.equal("u");
    }
  });

  it("keeps a default target as a property's fallback, either declared first", () => {
    for (const input of [
      "targetdef t { }\ndefault t x { }\nx<K=a> = 1;\nK = b;\n",
      "targetdef t { }\nx<K=a> = 1;\ndefault t x { }\nK = b;\n",
    ]) {
      const entry = modelOf(input).getDecl("x");
      expect(entry?.kind).to.equal(DeclKind.Property);
      expect(entry?.kind === DeclKind.Property ? entry.fallbackTarget?.type : undefined).to.equal("t");
    }
  });
});
