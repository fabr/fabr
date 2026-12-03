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
import {
  BUILD_OVERRIDE,
  Computable,
  FileSet,
  Flag,
  MemoryFile,
  PackageFileSet,
  packToZip,
  RefSource,
  ResolvableRef,
  SecureString,
  TargetContext,
} from "@fabr-build/core";
import BuildMavenPackage from "./rules/BuildMavenPackage";
import TestJarPackage from "./rules/TestJarPackage";
import {
  checkMainClass,
  classFileOf,
  classpathOf,
  installationOf,
  isModularJar,
  jarMainClass,
  javaRelease,
  MANIFEST_NAME,
  manifestAttributes,
  manifestFile,
  packageOf,
  toDefineOptions,
} from "./JarPackage";

const files = (...names: string[]): FileSet => new FileSet(new Map(names.map(name => [name, MemoryFile.from(name)])));

describe("jar_package[test]", () => {
  it("reads every requirement under build, so a target among them is read as a package, not tested", () => {
    /* Each read the rule makes, by the TargetContext member and the overrides it was given. */
    const reads: Array<[string, unknown]> = [];
    const context = new Proxy(
      {},
      {
        get:
          (_target, member) =>
          (...args: unknown[]) => {
            reads.push(member === "getPackageSelf" ? [String(member), args[0]] : [`${String(member)} ${String(args[0])}`, args[1]]);
            /* A stand-in for a read's result: its `then` returns it again, so
             * a rule may chain on it. */
            const value: { then: () => unknown } = { then: () => value };
            return value;
          },
      }
    ) as unknown as TargetContext;
    TestJarPackage.requirements!(context);
    expect(reads.length).to.be.greaterThan(1);
    expect(reads.filter(([, overrides]) => overrides !== BUILD_OVERRIDE).map(([read]) => read)).to.deep.equal([]);
  });
});

describe("maven_package[build]", () => {
  /** Build a maven_package named `name` from `files`, requiring the package `dep` as `deps` and nothing else. */
  const build = (name: string, files: FileSet, dep?: PackageFileSet): Promise<unknown> => {
    const requirements = {
      materialize: () => Computable.resolve([files]),
      packages: (key: string) =>
        Computable.resolve(
          key === "dependencies" && dep !== undefined ? [{ reference: { name: dep.packageName }, package: dep }] : []
        ),
    };
    return new Promise((resolve, reject) =>
      BuildMavenPackage.evaluate({ name } as unknown as TargetContext, requirements as never).then(resolve, reject)
    );
  };
  const file = (name: string, text: string): [string, MemoryFile] => [name, MemoryFile.from(text)];

  it("makes the package named as the target from its files, at its POM's version, requiring what is written", async () => {
    const dep = new PackageFileSet([], "org.slf4j/slf4j-api", "1.7.36");
    const contents = new FileSet(
      new Map([
        file("legacy-1.2.jar", "jar"),
        file("legacy-1.2.pom", "<project><artifactId>legacy</artifactId><version>1.2</version></project>"),
      ])
    );
    const built = (await build("com.example/legacy", contents, dep)) as PackageFileSet;
    expect(built).to.be.instanceOf(PackageFileSet);
    expect([built.packageName, built.version]).to.deep.equal(["com.example/legacy", "1.2"]);
    expect([...built.packages].map(pkg => pkg.packageName)).to.deep.equal(["org.slf4j/slf4j-api"]);
    expect([...built].map(([name]) => name).sort()).to.deep.equal(["legacy-1.2.jar", "legacy-1.2.pom"]);
  });

  it("has no version without a POM, and refuses several", async () => {
    expect(((await build("com.example/legacy", files("legacy.jar"))) as PackageFileSet).version).to.equal(undefined);
    const twice = new FileSet(
      new Map([
        file("a.pom", "<project><artifactId>a</artifactId></project>"),
        file("b.pom", "<project><artifactId>b</artifactId></project>"),
      ])
    );
    const err = await build("com.example/legacy", twice).then(
      () => undefined,
      (error: Error) => error
    );
    expect(err?.message).to.equal("'com.example/legacy' has several POMs: 'a.pom', 'b.pom'");
  });
});

describe("javaRelease", () => {
  it("compiles for JVM_TARGET, or for the highest source flag at or below it", () => {
    expect(javaRelease("jvm21", [])).to.equal(21);
    expect(javaRelease("jvm21", [new Flag("java11", []), new Flag("java17", [])])).to.equal(17);
    expect(() => javaRelease("jvm17", [new Flag("java21", [])])).to.throw(/written for Java 21/);
    expect(() => javaRelease("java17", [])).to.throw(/not a JVM_TARGET/);
  });
});

describe("packageOf", () => {
  it("reads the package a source declares, past comments and package annotations", () => {
    expect(packageOf("package com.example;\nclass A {}")).to.equal("com.example");
    expect(packageOf("/* licence */\n// note\n@Deprecated\npackage com . example ;\n")).to.equal("com.example");
    expect(packageOf("// package not.this;\nclass A {}")).to.equal("");
    expect(packageOf("import x.Y;\nclass A {}")).to.equal("");
  });
});

describe("isModularJar", () => {
  it("knows a module by its descriptor, a multi-release one's, or its Automatic-Module-Name", async () => {
    const jar = async (...entries: Array<[string, string]>): Promise<MemoryFile> =>
      new MemoryFile(await packToZip(new FileSet(new Map(entries.map(([name, text]) => [name, MemoryFile.from(text)])))));
    expect(await isModularJar(await jar(["module-info.class", "x"], ["a/A.class", "x"]))).to.equal(true);
    expect(
      await isModularJar(
        await jar([MANIFEST_NAME, "Manifest-Version: 1.0\r\nMulti-Release: true\r\n"], ["META-INF/versions/9/module-info.class", "x"])
      )
    ).to.equal(true);
    expect(
      await isModularJar(await jar([MANIFEST_NAME, "Manifest-Version: 1.0\r\n"], ["META-INF/versions/9/module-info.class", "x"]))
    ).to.equal(false);
    expect(await isModularJar(await jar([MANIFEST_NAME, "Manifest-Version: 1.0\r\nAutomatic-Module-Name: org.lib\r\n"]))).to.equal(
      true
    );
    expect(await isModularJar(await jar([MANIFEST_NAME, "Manifest-Version: 1.0\r\n"], ["a/A.class", "x"]))).to.equal(false);
  });
});

describe("checkMainClass", () => {
  it("accepts a class the jar holds or one a package it requires holds, and refuses any other", async () => {
    expect(classFileOf("com.example.Main")).to.equal("com/example/Main.class");
    await checkMainClass("app", "com.example.Main", files("com/example/Main.class"), []);
    const jar = await packToZip(files("org/lib/Main.class"));
    const lib = new PackageFileSet(new FileSet(new Map([["lib-1.0.jar", new MemoryFile(jar)]])), "org/lib", "1.0");
    await checkMainClass("app", "org.lib.Main", files(), [lib]);
    let refused: Error | undefined;
    await checkMainClass("app", "com.example.Missing", files("com/example/Main.class"), [lib]).catch((err: Error) => (refused = err));
    expect(refused?.message).to.match(/main_class 'com.example.Missing' is no class/);
  });
});

describe("classpathOf", () => {
  it("lays out every jar a package reaches under its package's name, nearest first", () => {
    const leaf = new PackageFileSet(files("leaf-1.0.jar", "leaf-1.0.pom"), "org.example/leaf", "1.0");
    const reference = new ResolvableRef({} as RefSource, { name: "org.example/leaf", versionConstraint: "1.0" });
    const app = new PackageFileSet(files("app.jar"), "com.example/app", undefined, [{ reference, package: leaf }]);
    expect(classpathOf([app, files("local.jar"), new Flag("java17", [])]).map(([name]) => name)).to.deep.equal([
      "com.example/app/app.jar",
      "org.example/leaf/leaf-1.0.jar",
      "local.jar",
    ]);
  });
});

describe("installationOf", () => {
  it("names every jar a package reaches by its file name, with loose files as they are", () => {
    const leaf = new PackageFileSet(files("leaf-1.0.jar", "leaf-1.0.pom"), "org.example/leaf", "1.0");
    const reference = new ResolvableRef({} as RefSource, { name: "org.example/leaf", versionConstraint: "1.0" });
    const app = new PackageFileSet(files("app.jar"), "com.example/app", undefined, [{ reference, package: leaf }]);
    expect(
      [...installationOf([app, files("com/example/Extra.class"), new Flag("java17", [])])].map(([name]) => name).sort()
    ).to.deep.equal(["app.jar", "com/example/Extra.class", "leaf-1.0.jar"]);
  });

  /* A package of `name` holding `<name>.jar`, with an edge to each of `edges`, those under `provided` named provided. */
  const jarPackage = (name: string, edges: PackageFileSet[] = [], provided: PackageFileSet[] = []): PackageFileSet =>
    new PackageFileSet(
      files(`${name}-1.0.jar`),
      `org.example/${name}`,
      "1.0",
      [...edges, ...provided].map(pkg => ({
        reference: new ResolvableRef({} as RefSource, { name: pkg.packageName!, versionConstraint: "1.0" }),
        package: pkg,
        ...(provided.includes(pkg) ? { provided: "expected" as const } : {}),
      }))
    );
  const installed = (deps: FileSet[], provided?: FileSet[]): string[] =>
    [...installationOf(deps, provided)].map(([name]) => name).sort();

  it("installs a package a provided requirement reaches only where another edge reaches it too", () => {
    const api = jarPackage("api");
    expect(installed([jarPackage("lib", [], [api])])).to.deep.equal(["lib-1.0.jar"]);
    expect(installed([jarPackage("lib", [], [api]), jarPackage("other", [api])])).to.deep.equal([
      "api-1.0.jar",
      "lib-1.0.jar",
      "other-1.0.jar",
    ]);
  });

  it("leaves out the packages provided_deps hold, and everything they require, however deps reach them", () => {
    const shared = jarPackage("shared");
    const api = jarPackage("api", [shared]);
    const lib = jarPackage("lib", [shared, jarPackage("own")], [api]);
    expect(installed([lib, jarPackage("other", [api])], [api])).to.deep.equal(["lib-1.0.jar", "other-1.0.jar", "own-1.0.jar"]);
  });

  it("refuses files among provided_deps that are no package", () => {
    expect(() => installationOf([jarPackage("lib")], [files("container.jar")])).to.throw(
      /provided_deps holds files that are no package/
    );
  });
});

describe("manifests", () => {
  it("wraps long attributes at 72 bytes, and reads them back whole", async () => {
    const classpath = Array.from({ length: 20 }, (_, index) => `lib/org.example/library-${index}/library-${index}-1.0.jar`).join(" ");
    const text = await manifestFile([
      ["Manifest-Version", "1.0"],
      ["Class-Path", classpath],
    ]).readString();
    expect(text.split("\r\n").every(line => Buffer.byteLength(line) <= 72)).to.equal(true);
    expect(manifestAttributes(text).get("Class-Path")).to.equal(classpath);
  });

  it("reads the Main-Class a package's jar names", async () => {
    const jar = await packToZip(new FileSet(new Map([[MANIFEST_NAME, manifestFile([["Main-Class", "com.example.Tool"]])]])));
    const pkg = new PackageFileSet(new FileSet(new Map([["tool-1.0.jar", new MemoryFile(jar)]])), "com.example/tool", "1.0");
    expect(await jarMainClass(pkg)).to.equal("com.example.Tool");
  });
});

describe("toDefineOptions", () => {
  it("makes a -D option per entry in name order, a value's words joined by a space", () => {
    const words = (...text: string[]): SecureString[] => text.map(word => SecureString.of(word));
    const defines = new Map([
      ["spring.profiles.active", words("dev")],
      ["app.banner", words("hello", "world")],
      ["flag", words()],
    ]);
    expect(toDefineOptions(defines).map(option => option.toUnmaskedString())).to.deep.equal([
      "-Dapp.banner=hello world",
      "-Dflag=",
      "-Dspring.profiles.active=dev",
    ]);
  });

  it("refuses a name holding '=' and a nested map", () => {
    expect(() => toDefineOptions(new Map([["a=b", [SecureString.of("c")]]]))).to.throw("'a=b' is not a valid system property name");
    expect(() => toDefineOptions(new Map([["a", new Map([["b", [SecureString.of("c")]]])]]))).to.throw(
      "system property 'a' must be a string"
    );
  });
});
