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
import { parseName } from "@fabr-build/core";
import { checkModulePath, escapeModulePath, GO_FORMAT, programName } from "./GoProtocol";

describe("a Go module reference", () => {
  it("is split into the module path, its version and a projection", () => {
    expect(GO_FORMAT.splitReference(parseName("golang.org/x/sync:v0.21.0"))).to.deep.equal({
      name: "golang.org/x/sync",
      versionConstraint: "v0.21.0",
    });
    const projected = GO_FORMAT.splitReference(parseName("golang.org/x/sync:v0.21.0:errgroup/*.go"));
    expect(projected.name).to.equal("golang.org/x/sync");
    expect(projected.versionConstraint).to.equal("v0.21.0");
    expect(projected.projection?.pattern.toDisplayString()).to.equal("errgroup/*.go");
    expect(GO_FORMAT.splitReference(parseName("golang.org/x/sync"))).to.deep.equal({
      name: "golang.org/x/sync",
      versionConstraint: undefined,
    });
  });

  it("is refused where its path or version is not Go's", () => {
    expect(() => GO_FORMAT.validateRequirement({ name: "golang.org/x/sync", versionConstraint: "v0.21.0" })).not.to.throw();
    expect(() => GO_FORMAT.validateRequirement({ name: "golang.org/x/sync", versionConstraint: "0.21.0" })).to.throw(
      "not a Go module version"
    );
    expect(() => GO_FORMAT.validateRequirement({ name: "golang.org/x/sync", versionConstraint: undefined })).to.throw(
      "states no version"
    );
    expect(() => GO_FORMAT.validateRequirement({ name: "example.com/a", versionConstraint: "v2.0.0" })).to.throw("not a version of");
  });

  it("names a module by a path Go fetches", () => {
    expect(() => checkModulePath("github.com/Microsoft/go-winio")).not.to.throw();
    expect(() => checkModulePath("gopkg.in/yaml.v3")).not.to.throw();
    expect(() => checkModulePath("example/hello")).to.throw("first element is not a domain name");
    expect(() => checkModulePath("example.com//a")).to.throw("empty");
    expect(() => checkModulePath("example.com/a b")).to.throw("character");
  });

  it("is escaped in the proxy's urls, each capital written `!` and its lower case", () => {
    expect(escapeModulePath("github.com/Microsoft/go-winio")).to.equal("github.com/!microsoft/go-winio");
    expect(GO_FORMAT.purl!("github.com/Microsoft/go-winio", "v0.6.2")).to.equal("pkg:golang/github.com/Microsoft/go-winio@v0.6.2");
  });
});

describe("a Go program's name", () => {
  it("is its main package's last element, as go install names it", () => {
    expect(programName("golang.org/x/tools", "cmd/stringer")).to.equal("stringer");
    expect(programName("github.com/rakyll/hey", ".")).to.equal("hey");
  });

  it("skips a major version suffix", () => {
    expect(programName("github.com/mikefarah/yq/v4", ".")).to.equal("yq");
    expect(programName("example.com/tool", "cmd/tool/v2")).to.equal("tool");
    expect(programName("example.com/tool/v10", ".")).to.equal("tool");
  });

  it("keeps an element that is no major version suffix", () => {
    expect(programName("gopkg.in/tool/v1", ".")).to.equal("v1");
    expect(programName("example.com/tool/v0", ".")).to.equal("v0");
    expect(programName("example.com/tool/v01", ".")).to.equal("v01");
  });
});
