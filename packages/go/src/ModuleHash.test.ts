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
import { hash1, toModuleSums } from "./ModuleHash";

/** github.com/peter-evans/patience@v0.3.0's files, each with the SHA-256 of its content, as its zip holds them. */
const PATIENCE: Array<[string, string]> = [
  [".github/workflows/ci.yml", "1ed7ffa959755d5c7964e1550cbccb372b2bb64d37f8d9ac19f3fd74940aa948"],
  [".github/workflows/lint.yml", "54f9da8c09d82888f10add2439e9da0be48aa3bca21101f751485519390b9256"],
  [".golangci.yml", "c95fcde4bae2a5621a5c8771afc9ac5fad3d412e2c236b399eb8977abe964fd9"],
  ["LICENSE", "880398c493d5cc1824498062b253f5c3e6f1bcc4ea62dff1497bdbffe667cb7f"],
  ["README.md", "14fc2492b96de45235782ea96790e04736fe72a9a1c21c81f53606b4ff7e6bcf"],
  ["format.go", "90c601c8c817c2d94dc35fea501e7b2f891c9949ebda1ae0e1991bc3c6308049"],
  ["format_test.go", "92e3f4cc27b295680f1f41e1c2df24f65570535de28d4e9f7571cc4fdfe9b593"],
  ["go.mod", "cd609513d29c931fa8d135ecb37ae90e7569135484a62bb2db21ec899a8c9777"],
  ["lcs.go", "1d6bcde272086299400438e3a99d0b4e769da71f11351f39ab6596b83a19a7d9"],
  ["lcs_test.go", "6c2b538431b11c3f23a06ddc6363401022fb4613d629746043175cd3dc7244d6"],
  ["patience.go", "6b680aceb1b0b2caa0a91052665f712f1b885ed912025e422b19bb867b47fd80"],
  ["patience_api_test.go", "6fd00a2f1f823d0df0687c50696ce0b07d859ba477dd2f008b03234aac544e6b"],
  ["patience_test.go", "b94d19feb42570191811f0b0aaac927916653ee698693ff1b31f532fa8b4cf36"],
  ["unified.go", "81bc665cfc6b980505127e836190076de88ebe8f5b726a7b9c7fabef73d7591f"],
  ["unified_test.go", "718438f4e1421fb97c86a16483bb0078f9ee8b9f6e6c4d41fe48e741b5a7eea5"],
];

/** The checksum database's record of it. */
const LOOKUP = `9786363
github.com/peter-evans/patience v0.3.0 h1:rX0JdJeepqdQl1Sk9c9uvorjYYzL2TfgLX1adqYm9cA=
github.com/peter-evans/patience v0.3.0/go.mod h1:Kmxu5sY1NmBLFSStvXjX1wS9mIv7wMcP/ubucyMOAu0=

go.sum database tree
`;

describe("a Go module's hash", () => {
  it("is the checksum database's for its zip's files, named as the zip names them", () => {
    const named = PATIENCE.map(([name, sha256]): [string, string] => [`github.com/peter-evans/patience@v0.3.0/${name}`, sha256]);
    expect(hash1(named)).to.equal("h1:rX0JdJeepqdQl1Sk9c9uvorjYYzL2TfgLX1adqYm9cA=");
    expect(hash1([...named].reverse())).to.equal("h1:rX0JdJeepqdQl1Sk9c9uvorjYYzL2TfgLX1adqYm9cA=");
  });

  it("is the checksum database's for its go.mod alone, named go.mod", () => {
    expect(hash1([["go.mod", "cd609513d29c931fa8d135ecb37ae90e7569135484a62bb2db21ec899a8c9777"]])).to.equal(
      "h1:Kmxu5sY1NmBLFSStvXjX1wS9mIv7wMcP/ubucyMOAu0="
    );
  });

  it("is read from the checksum database's record", () => {
    expect(toModuleSums(LOOKUP, "github.com/peter-evans/patience", "v0.3.0")).to.deep.equal({
      zip: "h1:rX0JdJeepqdQl1Sk9c9uvorjYYzL2TfgLX1adqYm9cA=",
      mod: "h1:Kmxu5sY1NmBLFSStvXjX1wS9mIv7wMcP/ubucyMOAu0=",
    });
    expect(() => toModuleSums(LOOKUP, "github.com/peter-evans/patience", "v0.4.0")).to.throw("expected the hashes");
  });
});
