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
import { Computable, dependenciesOn, FileSet, IFile, MemoryFile, PackageFileSet } from "@fabr-build/core";
import { isIgnored, mainPackagesOf, packageDirectoriesOf, UNVERSIONED, vendoredTree, writeModulesTxt } from "./Vendor";

/** A module of `files` (name to content), named `path` at `version`, depending on `dependencies`. */
function moduleOf(
  path: string,
  version: string | undefined,
  files: Record<string, string>,
  dependencies: PackageFileSet[] = []
): PackageFileSet {
  return new PackageFileSet(
    new FileSet(new Map(Object.entries(files).map(([name, text]): [string, IFile] => [name, MemoryFile.from(text)]))),
    path,
    version,
    dependenciesOn(...dependencies)
  );
}

function toPromise<T>(computable: Computable<T>): Promise<T> {
  return new Promise((resolve, reject) => computable.then(resolve, reject));
}

describe("a vendored module", () => {
  it("lists the directories holding a package, passing over tests, testdata and hidden directories", () => {
    expect(
      packageDirectoriesOf([
        "go.mod",
        "a.go",
        "a_test.go",
        "cmd/tool/main.go",
        "internal/x/x.go",
        "internal/x/testdata/fixture.go",
        "only_test/t_test.go",
        "_examples/e.go",
        ".hidden/h.go",
        "vendor/v/v.go",
        "docs/README.md",
      ])
    ).to.deep.equal(["", "cmd/tool", "internal/x"]);
  });

  it("passes over a nested module, a directory holding its own go.mod, and everything below it", () => {
    expect(packageDirectoriesOf(["go.mod", "a.go", "tools/go.mod", "tools/t.go", "tools/cmd/x/x.go", "toolsx/y.go"])).to.deep.equal([
      "",
      "toolsx",
    ]);
  });

  it("finds its main packages, passing over one excluded from every build in either spelling", async () => {
    const module = moduleOf("example.com/tools", "v1.0.0", {
      "go.mod": "module example.com/tools\n",
      "main.go": "package main\n",
      "cmd/a/a.go": "package main\n",
      "cmd/b/b.go": "//go:build ignore\n\npackage main\n",
      "cmd/c/c.go": "// +build ignore\n\npackage main\n",
      "lib/lib.go": "package lib\n",
    });
    expect(await toPromise(mainPackagesOf(module))).to.deep.equal(["", "cmd/a"]);
  });

  it("passes over a main package its go.mod's ignore paths leave out", async () => {
    const module = moduleOf("example.com/tools", "v1.0.0", {
      "go.mod": "module example.com/tools\n\nignore (\n\t./cmd/a\n\ttestdata\n)\n",
      "cmd/a/a.go": "package main\n",
      "cmd/b/b.go": "package main\n",
      "cmd/b/testdata/t/t.go": "package main\n",
      "testdata/x.go": "package main\n",
    });
    expect(await toPromise(mainPackagesOf(module))).to.deep.equal(["cmd/b"]);
  });

  it("reads an ignore path starting ./ from the module's root, and any other at any depth", () => {
    expect(isIgnored("cmd/a", ["./cmd"])).to.equal(true);
    expect(isIgnored("x/cmd/a", ["./cmd"])).to.equal(false);
    expect(isIgnored("x/node_modules/y", ["node_modules"])).to.equal(true);
    expect(isIgnored("x/node_modulesy", ["node_modules"])).to.equal(false);
  });

  it("is listed in modules.txt as go mod vendor lists it", () => {
    expect(
      writeModulesTxt([
        { path: "github.com/zeebo/xxh3", version: "v1.1.0", go: "1.22", packages: [""] },
        { path: "golang.org/x/text", version: "v0.38.0", go: "1.25.0", packages: ["language", "transform"] },
        { path: "example.com/old", version: "v1.0.0", packages: [] },
      ])
    ).to.equal(
      [
        "# github.com/zeebo/xxh3 v1.1.0",
        "## explicit; go 1.22",
        "github.com/zeebo/xxh3",
        "# golang.org/x/text v0.38.0",
        "## explicit; go 1.25.0",
        "golang.org/x/text/language",
        "golang.org/x/text/transform",
        "# example.com/old v1.0.0",
        "## explicit",
        "",
      ].join("\n")
    );
  });
});

describe("the tree a Go build runs over", () => {
  const text = moduleOf("golang.org/x/text", "v0.21.0", {
    "go.mod": "module golang.org/x/text\n\ngo 1.18\n",
    "cases/cases.go": "package cases",
  });
  const lib = moduleOf("example.com/lib", undefined, { "go.mod": "module example.com/lib\n", "lib.go": "package lib" });

  it("stages the main module with a go.mod requiring each module reached, at the version selected, each vendored", async () => {
    const main = moduleOf(
      "example.com/hello",
      undefined,
      { "go.mod": "module example.com/hello\n\ngo 1.22\n", "go.sum": "stale", "main.go": "package main" },
      [text, lib]
    );
    const tree = await toPromise(vendoredTree(main));
    expect([...tree].map(([name]) => name).sort()).to.deep.equal([
      "go.mod",
      "main.go",
      "vendor/example.com/lib/go.mod",
      "vendor/example.com/lib/lib.go",
      "vendor/golang.org/x/text/cases/cases.go",
      "vendor/golang.org/x/text/go.mod",
      "vendor/modules.txt",
    ]);
    expect(await toPromise(tree.readFile("go.mod"))).to.equal(
      `module example.com/hello\n\ngo 1.22\n\nrequire (\n\texample.com/lib ${UNVERSIONED}\n\tgolang.org/x/text v0.21.0\n)\n`
    );
    expect(await toPromise(tree.readFile("vendor/modules.txt"))).to.equal(
      `# example.com/lib ${UNVERSIONED}\n## explicit\nexample.com/lib\n# golang.org/x/text v0.21.0\n## explicit; go 1.18\ngolang.org/x/text/cases\n`
    );
  });

  it("keeps the main module's godebug settings and ignore paths, and no dependency's", async () => {
    const dep = moduleOf("example.com/dep", "v1.0.0", {
      "go.mod": "module example.com/dep\n\ngodebug panicnil=0\n",
      "dep.go": "package dep",
    });
    const main = moduleOf(
      "example.com/tool",
      "v1.0.0",
      { "go.mod": "module example.com/tool\n\ngo 1.25\n\ngodebug panicnil=1\n\nignore ./web\n", "main.go": "package main" },
      [dep]
    );
    expect(await toPromise((await toPromise(vendoredTree(main))).readFile("go.mod"))).to.equal(
      "module example.com/tool\n\ngo 1.25\n\nrequire (\n\texample.com/dep v1.0.0\n)\n\ngodebug (\n\tpanicnil=1\n)\n\nignore (\n\t./web\n)\n"
    );
  });

  it("refuses a main module whose go.mod has directives only a main module's source can honour", async () => {
    const fetched = moduleOf("example.com/tool", "v1.0.0", {
      "go.mod": "module example.com/tool\n\ngo 1.22\n\nreplace example.com/a => ./a\nexclude example.com/b v1.0.0\n",
      "main.go": "package main",
    });
    const failure = await toPromise(vendoredTree(fetched)).then(
      () => undefined,
      (err: Error) => err
    );
    expect(failure?.message).to.equal(
      "example.com/tool@v1.0.0 cannot be built as a program: its go.mod has replace and exclude directives, which apply only where it is built from its own source"
    );
  });
});
