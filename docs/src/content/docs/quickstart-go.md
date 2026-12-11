---
title: Quick start (Go)
description: Build, test, and run a Go module with fabr.
---

This guide takes you from an empty directory to a Go program that fabr builds, tests and runs.
The project is a `PROJECT.fabr` file and your `.go` sources. You don't write a `go.mod`, because
fabr writes it from what `PROJECT.fabr` declares, and you don't need Go installed: fabr downloads
the Go toolchain and the modules you use.

## Coming from the `go` command

| With `go`                            | In fabr                                                                                                                                     |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `go.mod`'s `module` line             | The name of a `go_module` target: `go_module example.com/hello { … }`.                                                                      |
| `go.mod`'s `go` line                 | A `go<version>` flag in the target's `deps`: `deps = go1.22 …;`.                                                                            |
| `go.mod`'s `require` lines, `go get` | The target's `deps`, written `@go:<module path>:<version>`; see [Dependencies](/reference/go/dependencies/).                                |
| `go.sum`                             | None: every module is checked against the Go checksum database as it is fetched.                                                            |
| `go.mod`'s `godebug` block           | `GODEBUG` flags among the target's `deps`: `deps = go1.22 go/panicnil …;`.                                                                  |
| `replace`                            | `!` after a version, or a module of your own required as `<path>!`; see [Forcing a version](/reference/go/dependencies/#forcing-a-version). |
| `go build ./...`                     | `fabr build <module>`: every main package's binary.                                                                                         |
| `go build -o hello ./cmd/hello`      | A `go_program` target, built with `fabr build`.                                                                                             |
| `go run .`, `go run ./cmd/hello`     | `fabr run <module>` or `fabr run <module>:hello`; see [Running programs](/reference/go/building/#running-programs).                         |
| `go test ./...`                      | `fabr test <module>`; see [Testing](/reference/go/testing/).                                                                                |
| `go install example.com/tool@v1.2.3` | `fabr run @go:example.com/tool:v1.2.3:<command>`, with no install step.                                                                     |
| `GOOS` / `GOARCH`                    | The `TARGET` setting: `fabr build -DTARGET=x86_64-unknown-linux-gnu <module>`.                                                              |
| An installed Go, `GOTOOLCHAIN`       | The `GO` setting, by default a Go release fabr downloads; see [The Go toolchain](/reference/go/building/#the-go-toolchain).                 |

## Install

Fabr runs on Node.js, version 22.19 or later, and installs with npm, the package manager that
comes with Node.js. Install the `fabr` command and its Go plugin together, globally:

```sh
npm install -g @fabr-build/cli @fabr-build/go
```

That is the only install: Go itself isn't part of it. The first build downloads a Go release for
your machine from go.dev, checks it against the digest go.dev publishes, and builds with it, so
any Go you have installed doesn't affect what is built.

## A minimal project

Create `PROJECT.fabr` in an empty directory:

```
plugin @fabr-build/go;

go_module example.com/hello {
  srcs = **/*.go;
  deps = go1.22 @go:golang.org/x/text:v0.21.0;
}
```

`plugin @fabr-build/go;` loads fabr's Go support. The `go_module` block declares a _target_,
something fabr can build, test or run; its name is the module path, which `go.mod`'s `module`
line would otherwise give.

- `srcs` are the module's files: here every `.go` file in the directory and below it. Add any
  file the module embeds with `//go:embed`.
- `deps` are the modules it imports from, each written `@go:<module path>:<version>`, plus
  `go1.22`, a _flag_: a name you list in `deps` to state something about the module, here the Go
  version it is written for, which is `go.mod`'s `go` line.

Add `main.go`:

```go
package main

import (
	"fmt"

	"golang.org/x/text/cases"
	"golang.org/x/text/language"
)

func main() {
	fmt.Println(cases.Title(language.English).String("hello, fabr"))
}
```

Then run it:

```sh
fabr run example.com/hello
```

The first run downloads Go, `golang.org/x/text` and the modules it requires, then builds and runs
the program, which prints `Hello, Fabr`. Run it again and nothing is rebuilt.

`fabr build example.com/hello` builds every main package in the module without running anything.
`fabr ls example.com/hello` lists the binaries, and `fabr cp example.com/hello bin` copies them
into `bin/`.

## Tests

Add `main_test.go` beside `main.go`:

```go
package main

import "testing"

func TestAdd(t *testing.T) {
	if got := 1 + 1; got != 2 {
		t.Errorf("1 + 1 = %d, want 2", got)
	}
}
```

name the test files in the module's `tests`:

```
go_module example.com/hello {
  srcs = **/*.go;
  deps = go1.22 @go:golang.org/x/text:v0.21.0;
  tests = **/*_test.go;
}
```

and run the module's tests:

```sh
fabr test example.com/hello
```

Fabr runs `go test ./...` over the module and reports each test, as
[Testing](/reference/go/testing/) describes. The test files are left out of the module wherever
it is built or required, though `srcs` holds them too. If your tests read files under `testdata/`,
add those to the module's `test_resources`, and the modules only the tests import to its
`test_deps`.

## Building one program

A module with several main packages builds a binary for each, named as `go build` names it. To
build one main package into a binary with a name you choose, declare a `go_program` target; the
binary takes the target's name:

```
go_program hello {
  srcs = example.com/hello;
}
```

`fabr build hello` builds the `hello` binary alone, and `fabr run hello` runs it. If the main
package isn't at the module's root, name its directory with `main` (`main = cmd/server;`). `args`
and `env` give the arguments and environment variables the program always starts with; see
[Running programs](/reference/go/building/#running-programs).

## Release builds

Builds are debug builds unless you ask for a release build. A debug build turns off optimization
and inlining so a debugger can step through it; a release build strips the symbol table and debug
information. `BUILD_TYPE` is a _setting_, a value that applies to the whole build, like `GO` and
`TARGET`. Set it for one build with `-D`:

```sh
fabr build -DBUILD_TYPE=release hello
```

or for the project with `BUILD_TYPE = release;` in `PROJECT.fabr`. See
[Build types](/reference/go/building/#build-types).

## Next steps

- [Dependencies](/reference/go/dependencies/): module versions, forcing a version, catalogs, and
  what fabr reads of a module's `go.mod`.
- [Building and running](/reference/go/building/): the Go toolchain, target platforms, build
  types and running programs.
- [Testing](/reference/go/testing/): `go test`, selecting tests and coverage.
- [Go targets and configuration](/reference/go/targets/): every Go target type and property.
