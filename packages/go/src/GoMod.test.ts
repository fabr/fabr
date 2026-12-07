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
import { parseGoMod, prunesModuleGraph, writeGoMod } from "./GoMod";

/** typescript-go's go.mod, abridged. */
const TSGO = `module github.com/microsoft/typescript-go

go 1.26

require (
	github.com/Microsoft/go-winio v0.6.2
	golang.org/x/sync v0.21.0 // a comment
)

require golang.org/x/mod v0.37.0 // indirect

tool (
	github.com/matryer/moq
)

ignore (
	./_extension
	node_modules
)

replace example.com/old => ./old
`;

describe("a go.mod", () => {
  it("is read as its module path, language version, requirements and ignore paths", () => {
    expect(parseGoMod(TSGO, "go.mod")).to.deep.equal({
      module: "github.com/microsoft/typescript-go",
      go: "1.26",
      require: [
        { path: "github.com/Microsoft/go-winio", version: "v0.6.2" },
        { path: "golang.org/x/sync", version: "v0.21.0" },
        { path: "golang.org/x/mod", version: "v0.37.0" },
      ],
      godebug: [],
      ignore: ["./_extension", "node_modules"],
      mainModuleOnly: ["replace"],
    });
  });

  it("reads quoted paths, and a file with no go line", () => {
    expect(parseGoMod('module "example.com/a"\nrequire "example.com/b c" v1.0.0\n', "go.mod")).to.deep.equal({
      module: "example.com/a",
      require: [{ path: "example.com/b c", version: "v1.0.0" }],
      godebug: [],
      ignore: [],
      mainModuleOnly: [],
    });
  });

  it("notes the directives Go applies only in the main module, in either form", () => {
    expect(
      parseGoMod("module a\nexclude (\n\tb v1.0.0\n)\nreplace c => ./c\nreplace d => ./d\n", "go.mod").mainModuleOnly
    ).to.deep.equal(["exclude", "replace"]);
  });

  it("reads its godebug settings and ignore paths, in either form", () => {
    const goMod = parseGoMod(
      'module a\ngodebug panicnil=1\ngodebug (\n\thttp2client=0\n)\nignore ./node_modules\nignore (\n\t"static files"\n)\n',
      "go.mod"
    );
    expect([goMod.godebug, goMod.ignore]).to.deep.equal([
      ["panicnil=1", "http2client=0"],
      ["./node_modules", "static files"],
    ]);
    expect(() => parseGoMod("module a\ngodebug panicnil\n", "go.mod")).to.throw("expected a godebug setting");
  });

  it("has a pruned module graph where it declares go 1.17 or later", () => {
    expect(prunesModuleGraph(parseGoMod("module a\ngo 1.17\n", "go.mod").go)).to.equal(true);
    expect(prunesModuleGraph(parseGoMod("module a\ngo 1.26.1\n", "go.mod").go)).to.equal(true);
    expect(prunesModuleGraph(parseGoMod("module a\ngo 1.16\n", "go.mod").go)).to.equal(false);
    expect(prunesModuleGraph(parseGoMod("module a\n", "go.mod").go)).to.equal(false);
  });

  it("is refused where a block is left open or a directive is malformed", () => {
    expect(() => parseGoMod("module a\nrequire (\n\tb v1.0.0\n", "go.mod")).to.throw("not closed");
    expect(() => parseGoMod("module a\ngo one\n", "go.mod")).to.throw("go.mod:2");
    expect(() => parseGoMod("module a\nrequire b\n", "go.mod")).to.throw("expected a requirement");
  });

  it("is written with its module path, go line and requirements, and read back as written", () => {
    const written = writeGoMod({
      module: "example.com/hello",
      go: "1.22",
      require: [{ path: "golang.org/x/text", version: "v0.21.0" }],
    });
    expect(written).to.equal("module example.com/hello\n\ngo 1.22\n\nrequire (\n\tgolang.org/x/text v0.21.0\n)\n");
    expect(parseGoMod(written, "go.mod")).to.deep.equal({
      module: "example.com/hello",
      go: "1.22",
      require: [{ path: "golang.org/x/text", version: "v0.21.0" }],
      godebug: [],
      ignore: [],
      mainModuleOnly: [],
    });
    expect(writeGoMod({ module: "example.com/a", require: [] })).to.equal("module example.com/a\n");
    const settings = writeGoMod({ module: "example.com/a", require: [], godebug: ["panicnil=1"], ignore: ["./x", "a b"] });
    expect(settings).to.equal('module example.com/a\n\ngodebug (\n\tpanicnil=1\n)\n\nignore (\n\t./x\n\t"a b"\n)\n');
    expect(parseGoMod(settings, "go.mod")).to.deep.include({ godebug: ["panicnil=1"], ignore: ["./x", "a b"] });
    expect(
      writeGoMod({
        module: "example.com/a",
        require: [{ path: "example.com/x", version: "v1.0.0" }],
        replace: [{ path: "example.com/x", by: { path: "example.com/fork", version: "v1.0.0" } }],
      })
    ).to.equal(
      "module example.com/a\n\nrequire (\n\texample.com/x v1.0.0\n)\n\nreplace (\n\texample.com/x => example.com/fork v1.0.0\n)\n"
    );
  });
});
