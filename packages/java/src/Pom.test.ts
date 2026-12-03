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
import { Computable } from "@fabr-build/core";
import { coordinateText, EffectivePom, effectivePom, parsePom, passedOnDependencies, PomCoordinate, pomVersion } from "./Pom";
import { parseXml } from "./Xml";

/* jackson-databind's shape: versions come from a parent's properties, and the
 * parent's dependencyManagement imports a BOM. */
const POMS = new Map([
  [
    "com.example:base:1.0",
    `<?xml version="1.0" encoding="UTF-8"?>
<!-- the shared parent -->
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <groupId>com.example</groupId>
  <artifactId>base</artifactId>
  <version>1.0</version>
  <packaging>pom</packaging>
  <properties>
    <annotations.version>\${project.version}.1</annotations.version>
    <junit.version>5.9.2</junit.version>
  </properties>
  <dependencyManagement>
    <dependencies>
      <dependency>
        <groupId>com.example</groupId>
        <artifactId>bom</artifactId>
        <version>\${bom.version}</version>
        <type>pom</type>
        <scope>import</scope>
      </dependency>
      <dependency>
        <groupId>org.junit</groupId>
        <artifactId>junit</artifactId>
        <version>\${junit.version}</version>
        <scope>test</scope>
      </dependency>
    </dependencies>
  </dependencyManagement>
  <dependencies>
    <dependency>
      <groupId>org.junit</groupId>
      <artifactId>junit</artifactId>
    </dependency>
  </dependencies>
</project>`,
  ],
  [
    "com.example:bom:2.0",
    `<project>
  <groupId>com.example</groupId>
  <artifactId>bom</artifactId>
  <version>2.0</version>
  <packaging>pom</packaging>
  <dependencyManagement>
    <dependencies>
      <dependency><groupId>com.example</groupId><artifactId>core</artifactId><version>2.0.3</version></dependency>
      <dependency><groupId>com.example</groupId><artifactId>annotations</artifactId><version>9.9</version></dependency>
    </dependencies>
  </dependencyManagement>
</project>`,
  ],
  [
    "com.example:databind:1.5",
    `<project>
  <parent>
    <groupId>com.example</groupId>
    <artifactId>base</artifactId>
    <version>1.0</version>
  </parent>
  <artifactId>databind</artifactId>
  <version>1.5</version>
  <properties>
    <bom.version>2.0</bom.version>
  </properties>
  <dependencies>
    <dependency><groupId>com.example</groupId><artifactId>annotations</artifactId><version>\${annotations.version}</version></dependency>
    <dependency><groupId>com.example</groupId><artifactId>core</artifactId></dependency>
    <dependency><groupId>com.example</groupId><artifactId>runtime-only</artifactId><version>1</version><scope>runtime</scope></dependency>
    <dependency><groupId>com.example</groupId><artifactId>servlet</artifactId><version>1</version><scope>provided</scope></dependency>
    <dependency><groupId>com.example</groupId><artifactId>extra</artifactId><version>1</version><optional>true</optional></dependency>
    <dependency><groupId>com.example</groupId><artifactId>natives</artifactId><version>1</version><classifier>linux-x86_64</classifier></dependency>
    <dependency><groupId>com.example</groupId><artifactId>harness</artifactId><version>1</version><type>test-jar</type></dependency>
    <dependency><groupId>com.example</groupId><artifactId>bundle</artifactId><version>1</version><type>zip</type></dependency>
  </dependencies>
</project>`,
  ],
]);

function load(coordinate: PomCoordinate): Computable<ReturnType<typeof parsePom>> {
  const text = POMS.get(coordinateText(coordinate));
  if (text === undefined) {
    return Computable.reject(new Error(`no POM for ${coordinateText(coordinate)}`));
  }
  return Computable.resolve(parsePom(text, coordinateText(coordinate)));
}

async function effective(coordinate: string, text = POMS.get(coordinate)!): Promise<EffectivePom> {
  return effectivePom(parsePom(text, coordinate), load, coordinate);
}

const listed = (pom: EffectivePom, dependencies = pom.dependencies): string[] =>
  dependencies.map(
    dependency => `${dependency.groupId}:${dependency.artifactId}:${dependency.version} ${dependency.scope ?? "compile"}`
  );

describe("effectivePom", () => {
  it("inherits, interpolates late and fills versions from imported BOMs", async () => {
    const pom = await effective("com.example:databind:1.5");
    expect([pom.groupId, pom.artifactId, pom.version, pom.packaging]).to.deep.equal(["com.example", "databind", "1.5", "jar"]);
    expect(listed(pom)).to.deep.equal([
      /* ${annotations.version} is the parent's, read with the child's project.version. */
      "com.example:annotations:1.5.1 compile",
      "com.example:core:2.0.3 compile",
      "com.example:runtime-only:1 runtime",
      "com.example:servlet:1 provided",
      "com.example:extra:1 compile",
      "com.example:natives:1 compile",
      "com.example:harness:1 compile",
      "com.example:bundle:1 compile",
      /* Inherited from the parent, its version and scope managed there. */
      "org.junit:junit:5.9.2 test",
    ]);
  });

  it("reads a dependency's exclusions, its managed ones only where it declares none", async () => {
    const pom = `<project><groupId>g</groupId><artifactId>a</artifactId><version>1</version>
      <dependencyManagement><dependencies>
        <dependency><groupId>x</groupId><artifactId>y</artifactId><version>2</version>
          <exclusions><exclusion><groupId>m</groupId><artifactId>managed</artifactId></exclusion></exclusions></dependency>
      </dependencies></dependencyManagement>
      <dependencies>
        <dependency><groupId>x</groupId><artifactId>y</artifactId>
          <exclusions>
            <exclusion><groupId>commons-logging</groupId><artifactId>commons-logging</artifactId></exclusion>
            <exclusion><groupId>org.slf4j</groupId><artifactId>*</artifactId></exclusion>
          </exclusions></dependency>
        <dependency><groupId>x</groupId><artifactId>z</artifactId><version>3</version></dependency>
        <dependency><groupId>x</groupId><artifactId>w</artifactId></dependency>
      </dependencies></project>`;
    const managed = pom.replace(
      "</dependencies></dependencyManagement>",
      `<dependency><groupId>x</groupId><artifactId>w</artifactId><version>4</version>
        <exclusions><exclusion><groupId>m</groupId><artifactId>other</artifactId></exclusion></exclusions></dependency>
      </dependencies></dependencyManagement>`
    );
    const effectivePom = await effective("g:a:1", managed);
    expect(
      passedOnDependencies(effectivePom, "java-runtime").map(dependency => [dependency.artifactId, dependency.exclusions])
    ).to.deep.equal([
      ["y", ["commons-logging/commons-logging", "org.slf4j/*"]],
      ["z", undefined],
      ["w", ["m/other"]],
    ]);
  });

  it("passes on compile and runtime jars, classified ones included, and not optional, provided, test-scoped or other types", async () => {
    const pom = await effective("com.example:databind:1.5");
    expect(passedOnDependencies(pom, "java-runtime").map(dependency => [dependency.artifactId, dependency.classifier])).to.deep.equal([
      ["annotations", undefined],
      ["core", undefined],
      ["runtime-only", undefined],
      ["natives", "linux-x86_64"],
      /* A test-jar is its tests jar. */
      ["harness", "tests"],
    ]);
  });

  it("passes on only compile-scoped jars to compile against", async () => {
    const pom = await effective("com.example:databind:1.5");
    expect(passedOnDependencies(pom, "java-api").map(dependency => dependency.artifactId)).to.deep.equal([
      "annotations",
      "core",
      "natives",
      "harness",
    ]);
  });

  it("refuses a dependency that is left without a version", async () => {
    const orphan = `<project><groupId>g</groupId><artifactId>a</artifactId><version>1</version>
      <dependencies><dependency><groupId>x</groupId><artifactId>y</artifactId></dependency></dependencies></project>`;
    const refused = await effective("g:a:1", orphan).then(
      () => undefined,
      (err: Error) => err.message
    );
    expect(refused).to.match(/x:y has no version, and none is managed/);
  });

  it("refuses a property that refers to itself", async () => {
    const looped = `<project><groupId>g</groupId><artifactId>a</artifactId><version>1</version>
      <properties><v>\${v}</v></properties>
      <dependencies><dependency><groupId>x</groupId><artifactId>y</artifactId><version>\${v}</version></dependency></dependencies></project>`;
    const refused = await effective("g:a:1", looped).then(
      () => undefined,
      (err: Error) => err.message
    );
    expect(refused).to.match(/property 'v' refers to itself/);
  });

  it("refuses a property that expands beyond any real value, without expanding it", async () => {
    /* Each property doubles the one before: p40 would be 2^40 characters. */
    const doubling = Array.from({ length: 40 }, (_, i) => `<p${i + 1}>\${p${i}}\${p${i}}</p${i + 1}>`).join("");
    const bomb = `<project><groupId>g</groupId><artifactId>a</artifactId><version>1</version>
      <properties><p0>x</p0>${doubling}</properties>
      <dependencies><dependency><groupId>x</groupId><artifactId>y</artifactId><version>\${p40}</version></dependency></dependencies></project>`;
    const refused = await effective("g:a:1", bomb).then(
      () => undefined,
      (err: Error) => err.message
    );
    expect(refused).to.match(/property 'p\d+' expands to more than 65536 characters/);
  });
});

describe("parsePom", () => {
  it("refuses a document that is not a POM", () => {
    expect(() => parsePom("<metadata/>", "x.pom")).to.throw(/x.pom is not a POM/);
    expect(() => parsePom("<project><groupId>g</groupId></project>", "x.pom")).to.throw(/no artifactId/);
  });
});

describe("pomVersion", () => {
  const pom = (inner: string): string => `<project><artifactId>legacy</artifactId>${inner}</project>`;

  it("reads a POM's own version, else its parent's, through its own properties", () => {
    expect(pomVersion(pom("<version>1.2</version>"), "legacy.pom")).to.equal("1.2");
    expect(
      pomVersion(pom("<parent><groupId>g</groupId><artifactId>p</artifactId><version>3.0</version></parent>"), "legacy.pom")
    ).to.equal("3.0");
    expect(pomVersion(pom("<version>${revision}</version><properties><revision>4.1</revision></properties>"), "legacy.pom")).to.equal(
      "4.1"
    );
  });

  it("gives no version for a POM that declares none", () => {
    expect(pomVersion(pom(""), "legacy.pom")).to.equal(undefined);
  });

  it("refuses a version referring to a property the POM does not define", () => {
    expect(() => pomVersion(pom("<version>${revision}</version>"), "legacy.pom")).to.throw(
      "legacy.pom: its version '${revision}' refers to a property the POM does not define"
    );
  });
});

describe("parseXml", () => {
  it("reads text with entities and CDATA, past comments, attributes and declarations", () => {
    const root = parseXml(
      `<?xml version="1.0"?>\n<!DOCTYPE project>\n<a x="1 > 0" y='z'><!-- c --><b>&lt;one&gt; &amp; &#65;&#x42;</b><c><![CDATA[<raw>]]></c><d/></a>`,
      "doc"
    );
    expect(root.name).to.equal("a");
    expect(root.children.map(child => [child.name, child.text])).to.deep.equal([
      ["b", "<one> & AB"],
      ["c", "<raw>"],
      ["d", ""],
    ]);
  });

  it("reads the XHTML entities Maven's own reader defines", () => {
    expect(parseXml("<a>x&nbsp;&copy;</a>", "pom.xml").text).to.equal("x\u00a0\u00a9");
  });

  it("names the document and line of a malformed one, and refuses entities it does not know", () => {
    expect(() => parseXml("<a>\n<b></a>", "pom.xml")).to.throw(/^pom.xml is not well-formed XML \(line 2\): /);
    expect(() => parseXml("<a>&bogus;</a>", "pom.xml")).to.throw(/^pom.xml is not well-formed XML \(line 1\): /);
    expect(() => parseXml('<!DOCTYPE a [<!ENTITY e "x">]><a>&e;</a>', "pom.xml")).to.throw(/internal subset/);
    expect(() => parseXml("<a/><b/>", "pom.xml")).to.throw(/not well-formed XML/);
    expect(() => parseXml("", "pom.xml")).to.throw(/no root element/);
  });
});

describe("licenses", () => {
  const POM = (body: string): string =>
    `<project xmlns="http://maven.apache.org/POM/4.0.0"><modelVersion>4.0.0</modelVersion>${body}</project>`;
  const PARENT = POM(
    "<groupId>com.example</groupId><artifactId>parent</artifactId><version>1.0</version><packaging>pom</packaging>" +
      "<licenses><license><name>Apache License, Version 2.0</name><url>https://www.apache.org/licenses/LICENSE-2.0</url></license></licenses>"
  );
  const load = (coordinate: PomCoordinate): Computable<ReturnType<typeof parsePom>> => {
    if (coordinateText(coordinate) !== "com.example:parent:1.0") {
      throw new Error(`no ${coordinateText(coordinate)}`);
    }
    return Computable.resolve(parsePom(PARENT, "parent"));
  };

  it("reads a POM's own licences, with their urls where given", () => {
    const raw = parsePom(
      POM(
        "<groupId>g</groupId><artifactId>a</artifactId><version>1</version><licenses><license><name>MIT</name></license><license><name>X</name><url>https://x</url></license></licenses>"
      ),
      "a"
    );
    expect(raw.licenses).to.deep.equal([{ name: "MIT" }, { name: "X", url: "https://x" }]);
  });

  it("inherits the nearest ancestor's licences where a POM declares none, and keeps its own where it does", async () => {
    const child = parsePom(
      POM(
        "<parent><groupId>com.example</groupId><artifactId>parent</artifactId><version>1.0</version></parent><artifactId>child</artifactId>"
      ),
      "child"
    );
    expect((await effectivePom(child, load, "child")).licenses).to.deep.equal([
      { name: "Apache License, Version 2.0", url: "https://www.apache.org/licenses/LICENSE-2.0" },
    ]);
    const own = parsePom(
      POM(
        "<parent><groupId>com.example</groupId><artifactId>parent</artifactId><version>1.0</version></parent><artifactId>own</artifactId><licenses><license><name>MIT</name></license></licenses>"
      ),
      "own"
    );
    expect((await effectivePom(own, load, "own")).licenses).to.deep.equal([{ name: "MIT" }]);
  });
});
