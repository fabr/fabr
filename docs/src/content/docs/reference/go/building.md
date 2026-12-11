---
title: Building and running
description: How fabr builds Go modules and programs, the Go toolchain it builds with, target platforms, build types, and running programs.
---

`fabr build` on a `go_module` builds every main package in it, as `go build ./...` does, and
`fabr run` runs one of them. A `go_program` builds one main package into a binary named after the
target, and can carry the arguments and environment variables to run it with. Every build runs
in a sealed environment, with a Go toolchain fabr downloads, so it produces the same result on
every machine.

## Coming from the `go` command

| With `go`                                   | In fabr                                                                                              |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `go build ./...`                            | `fabr build <module>`; see [What a module builds](#what-a-module-builds).                            |
| `go build -o server ./cmd/server`           | A [`go_program`](#programs), `fabr build server`.                                                    |
| `go run .`, `go run ./cmd/server`           | `fabr run <module>` or `fabr run <module>:server`; see [Running programs](#running-programs).        |
| `go install example.com/tool@v1.2.3`        | `fabr run @go:example.com/tool:v1.2.3:<command>`, with no install step.                              |
| `go build -tags=netgo`                      | `-DGO_TAGS=netgo`; see [Build tags](#build-tags).                                                    |
| `GOOS=linux GOARCH=amd64 go build`          | `fabr build -DTARGET=x86_64-unknown-linux-gnu`; see [Target platforms](#target-platforms).           |
| `go build -gcflags='all=-N -l'` (debugging) | The default, a debug build; see [Build types](#build-types).                                         |
| `go build -ldflags='-s -w'` (stripped)      | `-DBUILD_TYPE=release`.                                                                              |
| An installed Go, `GOTOOLCHAIN`              | The `GO` setting, by default a Go release fabr downloads; see [The Go toolchain](#the-go-toolchain). |
| `GOCACHE`                                   | Kept in fabr's cache; see [The Go build cache](#the-go-build-cache).                                 |

## A module's files

A `go_module`'s `srcs` are its files: its `.go` files, any other source `go build` reads (`.s`
assembly files) and files a `//go:embed` directive embeds. Its tests and the files they read are
its `tests` and `test_resources`; see [Testing](/reference/go/testing/).
A file left out of `srcs` isn't there when the module is built, so `srcs = **/*.go;` is enough only
for a module that has none of the others. A `go.mod`, `go.sum`, `go.work` or `go.work.sum` at the
root of `srcs` is ignored: fabr writes the module's `go.mod`; see
[The `go.mod` fabr writes](/reference/go/dependencies/#the-gomod-fabr-writes).

## What a module builds

`fabr build example.com/tools` builds a binary for every main package of the module, named as
`go build` names it:

- the main package at the module's root is named for the module path's last element (`tools`), or
  for the element before a major-version suffix (`example.com/tools/v2` builds `tools`);
- every other main package is named for its directory's last element (`stringer`), and the
  binary is placed at that directory's path (`cmd/stringer`).

`fabr ls example.com/tools` lists the binaries, and `fabr cp example.com/tools bin` copies them. A
module with no main package builds nothing. A main package isn't built if every one of its files
is excluded with `//go:build ignore`, or, for a published module, if the module's `go.mod`
[`ignore`s](/reference/go/dependencies/#what-fabr-reads-from-a-published-modules-gomod) its
directory.

Every package of the module is compiled, with every package it imports, so a compile error
anywhere in the module fails the build, as it does with `go build ./...`.

Two main packages whose binaries would have the same name (`cmd/server` and `tools/server`) fail
the build with `<module>'s main packages cmd/server and tools/server both build a binary named
server`. Build each of them with a [`go_program`](#programs), whose binary takes the target's
name.

## Programs

A `go_program` builds one main package of a module into one binary, named for the last element of
the target's name:

```
go_program server {
  srcs = example.com/backend;
  main = cmd/server;
  args = --port 8080;
  env = { LOG_LEVEL = debug; }
}
```

- `srcs` is the module the program is built from: a `go_module` of your project, or a published
  module (`@go:<path>:<version>`). It can instead be the program's own Go sources; see
  [A program's own sources](#a-programs-own-sources).
- `main` is the main package's directory within the module; the module root by default.
- `args` and `env` are the arguments and environment variables `fabr run` starts the program
  with; see [Running programs](#running-programs).

On Windows targets the binary is `server.exe`. If `main` names a directory with no main package,
the build fails with `<module> has no main package in <directory>, which <program> builds`,
followed by the directories that do hold one.

### A program's own sources

A small program doesn't need a `go_module` of its own. Give the `go_program` its Go sources in
`srcs`, and the modules they import in `deps`, as you would a `go_module`'s:

```
go_program migrate {
  srcs = ./tools/migrate:**/*.go;
  deps = go1.22 example.com/backend @go:github.com/lib/pq:v1.10.9;
}
```

The program is then a module of its own, named as the target is (`migrate`), and fabr writes its
`go.mod` from `deps`, `GODEBUG` flags included, as for a `go_module`. `srcs` holds either
one module or source files: a module beside source files fails with `<program>'s srcs must be one
module or the program's own Go sources, not both`.

## Running programs

`fabr run` builds a program and runs it, passing everything after the target's name to the
program:

```sh
fabr run server --verbose        # a go_program, with its args and env, then --verbose
fabr run example.com/hello       # a module's only main package
fabr run example.com/tools:stringer      # one of a module's main packages, by name
fabr run example.com/tools:cmd/stringer  # or by directory
```

If a module has more than one main package, name the one to run; if you don't, fabr lists them.

A published module's commands run the same way, with no install step. As with
`go install <module>@<version>`, the command is built from the module's published sources, with
the dependency versions the module's own `go.mod` requires:

```sh
fabr run @go:golang.org/x/tools:v0.30.0:stringer -type=Color
```

Nothing is installed or added to your `PATH`. The build is cached, so the second run starts at
once.

## The Go toolchain

Every build uses the `go` command named by the `GO` setting (a _setting_ is a value that applies
to the whole build, set in `PROJECT.fabr` or for one run with `-D`). By default it is Go 1.27.4
from go.dev, downloaded for the machine fabr runs on and checked against the SHA-256 digest go.dev
publishes. To use another release, set `GO` in `PROJECT.fabr`:

```
GO = @gotoolchain:1.26:go;
```

`@gotoolchain:<version>` names a Go release by its version without the `go` prefix
(`@gotoolchain:1.26.3`), and the trailing `:go` names the `go` command in that release's `bin/`.
A minor version alone (`@gotoolchain:1.26`) names its lowest stable release, the first release of
that minor version rather than the latest. `fabr ls @gotoolchain` lists the releases published for
the target platform, which is your machine unless you set [`TARGET`](#target-platforms).

A module's `go.mod` `toolchain` line is ignored: every module builds with `GO`.

To download Go from a mirror of go.dev, declare `@gotoolchain` yourself:

```
go_toolchain @gotoolchain { url = "https://go.example.com/dl/"; }
```

## Target platforms

Builds target the machine fabr runs on. To build for another platform, set `TARGET` to its
target triple, the platform name LLVM and Rust use; fabr turns it into `GOOS`, `GOARCH` and, for
32-bit ARM, `GOARM`:

| `TARGET`                        | Builds for                      |
| ------------------------------- | ------------------------------- |
| `x86_64-unknown-linux-gnu`      | `GOOS=linux GOARCH=amd64`       |
| `aarch64-unknown-linux-gnu`     | `GOOS=linux GOARCH=arm64`       |
| `armv7-unknown-linux-gnueabihf` | `GOOS=linux GOARCH=arm GOARM=7` |
| `aarch64-apple-macosx`          | `GOOS=darwin GOARCH=arm64`      |
| `x86_64-pc-windows-msvc`        | `GOOS=windows GOARCH=amd64`     |
| `wasm32-wasip1`                 | `GOOS=wasip1 GOARCH=wasm`       |

```sh
fabr build -DTARGET=x86_64-unknown-linux-gnu server
```

A triple Go has no `GOOS`/`GOARCH` for fails with `Go cannot build for '<triple>'`. The Go
toolchain that runs the build is always the one for the machine fabr runs on.

To publish a program for several platforms on npm, one package per platform as esbuild does,
declare its platforms as a `variants` set; see
[A program for several platforms](/reference/js/publishing/#a-program-for-several-platforms).

## Build types

The `BUILD_TYPE` setting decides how a build is compiled:

| `BUILD_TYPE`      | `go build` flags       | Result                                                                                                                                           |
| ----------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `debug` (default) | `-gcflags='all=-N -l'` | No optimization or inlining, so a debugger such as [Delve](https://github.com/go-delve/delve) can step through the code and show every variable. |
| `release`         | `-ldflags='-s -w'`     | Optimized, without the symbol table and debug information: a smaller binary.                                                                     |

Set it for one build with `-DBUILD_TYPE=release`, or for the project with `BUILD_TYPE = release;`
in `PROJECT.fabr`. Debug and release builds are cached separately.

## Build tags

The `GO_TAGS` setting holds the build tags every Go build and test runs with, as `go build -tags`
takes them: names separated by spaces or commas. There are none by default. Set it for one build
with `-DGO_TAGS=netgo`, for the project with `GO_TAGS = netgo osusergo;` in `PROJECT.fabr`, or for
what one reference builds with `server<GO_TAGS="netgo,osusergo">`. Builds with different tags are
cached separately.

## How a build runs

Fabr stages the module and every module it requires as a
[vendored](https://go.dev/ref/mod#vendoring) tree, with a `go.mod` it writes, and runs
`go build -trimpath -buildvcs=false` over it with an environment of its own:

- `GOFLAGS=-mod=vendor`, `GO111MODULE=on`, `GOPROXY=off`, `GOSUMDB=off`, `GOWORK=off`,
  `GOENV=off`, `GOTOOLCHAIN=local`: the build reads only the staged modules and the `GO`
  toolchain, never the network, a workspace or your Go environment;
- an empty `PATH` and none of your own environment variables, so nothing on your machine but the
  staged files can change the build;
- `CGO_ENABLED=0`: packages that need cgo can't be built;
- `GOOS`, `GOARCH` and `GOARM` from `TARGET`.

`-trimpath` keeps your machine's paths out of the binary, and `-buildvcs=false` keeps version
control information out of it, so the same sources build the same binary anywhere.

## The Go build cache

The Go compiler's own build cache (`GOCACHE`) is kept in fabr's cache. When fabr rebuilds a
module, Go recompiles only the packages whose inputs changed, as `go build` does, and reuses
packages already compiled by any other build. This needs Go 1.24 or later; with an older `GO`,
each build compiles from scratch.

## Known issues

- **cgo isn't supported.** Every build sets `CGO_ENABLED=0`, so a package that needs cgo fails
  to build, and a package with a pure-Go fallback uses it.
- **No `GOAMD64` or `GO386` level.** A target triple names no microarchitecture level, so amd64
  builds use Go's default, `v1`.
- **A module's `tool` directives aren't supported**, so there is no `go tool <name>`.
- **Workspaces (`go.work`) aren't supported.** Every build runs with `GOWORK=off`.
- **No other `go build` flags.** The command line is fixed apart from the build tags, so there is no
  `-ldflags=-X` to set a variable at link time, no `-race` and no `-buildmode`.
- **Running one command of a module builds them all.** `fabr run <module>:<command>`, including
  for a published module, builds every package of the module, as `go build ./...` does, where
  `go install <module>/<command>@<version>` builds only that command and what it imports. A
  package of the module that can't build for the target, or needs cgo, fails the run. Build the
  one command with a [`go_program`](#programs) instead.
