---
title: Quick start
description: Choose the quick start for your language — TypeScript/JavaScript, Java or Go.
---

Each quick start takes you from an empty directory to a package that is built, tested and run
with fabr. Each starts by installing fabr with npm, so you need Node.js 22.19 or later whichever you choose.
Fabr runs on any platform Node.js does, and is tested on macOS, Linux and Windows; see the
[Windows rough edges](/known-limitations/#on-windows-processes-file-modes-and-links-fall-short).

- **[TypeScript or JavaScript](/quickstart-js/)**: a TypeScript package with an npm dependency,
  tests and a runnable program — no `package.json`, `tsconfig.json` or lockfile to write.
- **[Java](/quickstart-java/)**: a jar with Maven dependencies, JUnit 5 tests and a `main`
  class — no `pom.xml` or `build.gradle`, and no JDK to install.
- **[Go](/quickstart-go/)**: a Go module with a dependency from the Go module mirror, tests and a
  program — no `go.mod` or `go.sum`, and no Go to install.

Converting an existing npm, Yarn or pnpm project instead? See
[Migrating an npm, Yarn or pnpm project](/guides/migrating-js/).
