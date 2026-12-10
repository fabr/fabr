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
import { runFabr, STUB_TSC, STUB_TSC_CONFIG } from "./harness";

/* A js_package's `metadata` MAP overlays descriptive fields onto the generated
 * package.json; a key fabr computes itself (name/version/...) is rejected. */
describe("e2e: js_package metadata", () => {
  const base = {
    ...STUB_TSC,
    "src/index.ts": "export const x = 1;\n",
  };
  const projectWith = (metadata: string): Record<string, string> => ({
    ...base,
    "PROJECT.fabr":
      "plugin @fabr-build/js;\n\n" + STUB_TSC_CONFIG + `\njs_package thing { srcs = src:**/*; metadata = { ${metadata} } }\n`,
  });

  it("overlays declared metadata onto the generated package.json", () => {
    const result = runFabr(projectWith("description = A build tool; license = MIT;"), [
      "-DJS_TARGET=es2020",
      "cat",
      "thing:package.json",
    ]);
    expect(result.status).to.equal(0);
    const pkg = JSON.parse(result.stdout);
    expect(pkg.description).to.equal("A build tool");
    expect(pkg.license).to.equal("MIT");
    /* fabr-computed identity is unaffected. */
    expect(pkg.name).to.equal("thing");
  });

  it("carries glob metacharacters into the payload as themselves, unescaped", () => {
    /* A MAP value is text, so a metacharacter in it reaches the payload
     * unescaped; only a matcher wants the escaped form. */
    const result = runFabr(projectWith('description = "Fast (and small)! a|b * [x]";'), [
      "-DJS_TARGET=es2020",
      "cat",
      "thing:package.json",
    ]);
    expect(result.status).to.equal(0);
    expect(JSON.parse(result.stdout).description).to.equal("Fast (and small)! a|b * [x]");
  });

  it("declares a sibling depended on under a rename in npm's alias form", () => {
    const project = {
      ...base,
      "lib/index.ts": "export const y = 2;\n",
      "PROJECT.fabr":
        "plugin @fabr-build/js;\n\n" +
        STUB_TSC_CONFIG +
        "\njs_package mylib { srcs = lib:**/*; version = 1.2.3; }\n" +
        "js_package thing { srcs = src:**/*; deps = mylib -> foo; }\n",
    };
    const result = runFabr(project, ["-DJS_TARGET=es2020", "cat", "thing:package.json"]);
    expect(result.status, result.stderr).to.equal(0);
    expect(JSON.parse(result.stdout).dependencies).to.deep.equal({ foo: "npm:mylib@1.2.3" });
  });

  it("declares a variant set as an optional dependency on each of its variants", () => {
    const project = {
      ...base,
      "lib/index.ts": "export const y = 2;\n",
      "PROJECT.fabr":
        "plugin @fabr-build/js;\n\n" +
        STUB_TSC_CONFIG +
        "\nMODE = a;\njs_package native { srcs = lib:**/*; version = 1.2.3; }\n" +
        "variants native-set { native-a = native<MODE=a>; native-b = native<MODE=b>; }\n" +
        "js_package thing { srcs = src:**/*; deps = native-set; }\n",
    };
    const result = runFabr(project, ["-DJS_TARGET=es2020", "cat", "thing:package.json"]);
    expect(result.status, result.stderr).to.equal(0);
    const pkg = JSON.parse(result.stdout);
    expect(pkg).to.not.have.property("dependencies");
    expect(pkg.optionalDependencies).to.deep.equal({ "native-a": "1.2.3", "native-b": "1.2.3" });
  });

  it("refuses a variant set as a peer dependency", () => {
    const project = {
      ...base,
      "lib/index.ts": "export const y = 2;\n",
      "PROJECT.fabr":
        "plugin @fabr-build/js;\n\n" +
        STUB_TSC_CONFIG +
        "\nMODE = a;\njs_package native { srcs = lib:**/*; version = 1.2.3; }\n" +
        "variants native-set { native-a = native<MODE=a>; native-b = native<MODE=b>; }\n" +
        "js_package thing { srcs = src:**/*; provided_deps = native-set; }\n",
    };
    const result = runFabr(project, ["-DJS_TARGET=es2020", "build", "thing"]);
    expect(result.status).to.not.equal(0);
    expect(result.stderr).to.include("thing cannot provide the variant set 'native-set'");
  });

  it("declares a package made from its files at the version its own manifest gives", () => {
    const project = {
      ...base,
      "vendor/package.json": JSON.stringify({ name: "vendored", version: "2.4.1", main: "index.js" }),
      "vendor/index.js": "exports.v = 1;\n",
      "PROJECT.fabr":
        "plugin @fabr-build/js;\n\n" +
        STUB_TSC_CONFIG +
        "\nnpm_package vendored { srcs = vendor:**; }\n" +
        "js_package thing { srcs = src:**/*; deps = vendored; }\n",
    };
    const result = runFabr(project, ["-DJS_TARGET=es2020", "cat", "thing:package.json"]);
    expect(result.status, result.stderr).to.equal(0);
    expect(JSON.parse(result.stdout).dependencies).to.deep.equal({ vendored: "2.4.1" });
  });

  it("rejects ${...}-interpolating a map, teaching the bare-name idiom", () => {
    const project = {
      ...base,
      "PROJECT.fabr":
        "plugin @fabr-build/js;\n\n" +
        STUB_TSC_CONFIG +
        "\nSHARED_META = { license = MIT; };\n" +
        "js_package thing { srcs = src:**/*; metadata = ${SHARED_META}; }\n",
    };
    const result = runFabr(project, ["-DJS_TARGET=es2020", "cat", "thing:package.json"]);
    expect(result.status).to.not.equal(0);
    expect(result.stderr).to.contain("'SHARED_META' is a map and cannot be used as a string");
    expect(result.stderr).to.contain("referenced by bare name");
  });

  it("attributes a rejected computed key through the splice it arrived by", () => {
    const project = {
      ...base,
      "PROJECT.fabr":
        "plugin @fabr-build/js;\n\n" +
        STUB_TSC_CONFIG +
        "\nSHARED_META = { name = evil; };\n" +
        "js_package thing { srcs = src:**/*; metadata = { SHARED_META; }; }\n",
    };
    const result = runFabr(project, ["-DJS_TARGET=es2020", "cat", "thing:package.json"]);
    expect(result.status).to.not.equal(0);
    expect(result.stderr).to.contain("metadata key 'name' is set by fabr");
    /* The origin chain: the written entry in the shared map, via the splice. */
    expect(result.stderr).to.contain("(via 'SHARED_META')");
    expect(result.stderr).to.contain("name = evil;");
  });

  it("shares a block-valued property across targets by bare reference", () => {
    const project = {
      ...base,
      "PROJECT.fabr":
        "plugin @fabr-build/js;\n\n" +
        STUB_TSC_CONFIG +
        "\nSHARED_META = { license = MIT; author = fabr; };\n" +
        "js_package thing { srcs = src:**/*; metadata = SHARED_META; }\n",
    };
    const result = runFabr(project, ["-DJS_TARGET=es2020", "cat", "thing:package.json"]);
    expect(result.status).to.equal(0);
    const pkg = JSON.parse(result.stdout);
    expect(pkg.license).to.equal("MIT");
    expect(pkg.author).to.equal("fabr");
  });

  it("refuses a version npm cannot read, against the package that states it", () => {
    const project = {
      ...base,
      "PROJECT.fabr": "plugin @fabr-build/js;\n\n" + STUB_TSC_CONFIG + "\njs_package thing { version = 1.0; srcs = src:**/*; }\n",
    };
    const result = runFabr(project, ["-DJS_TARGET=es2020", "build", "thing"]);
    expect(result.status).to.not.equal(0);
    expect(result.stderr).to.contain("Failed to build thing: '1.0' is not a valid package version");
    expect(result.stderr).to.contain("write it as major.minor.patch");
  });
});
