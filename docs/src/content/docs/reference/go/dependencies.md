---
title: Dependencies
description: How a go_module declares the modules it uses, how fabr chooses their versions, and what it reads of a module's go.mod.
---

A `go_module` lists the modules it imports from in its `deps`, as `go.mod`'s `require` lines do.
Fabr fetches each one from the Go module mirror, checks it against the Go checksum database, and
chooses versions with the same minimal version selection the `go` command uses. You don't keep a
`go.mod` or `go.sum` in your source: fabr writes the `go.mod` from the target.

## Coming from the `go` command

| With `go`                                    | In fabr                                                                                                             |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `require golang.org/x/text v0.21.0`          | `deps = @go:golang.org/x/text:v0.21.0;`                                                                             |
| `go get example.com/m@v1.2.3`                | Edit the version in `deps`.                                                                                         |
| `go 1.22` in `go.mod`                        | The `go1.22` flag in `deps`; see [Language version](#language-version).                                             |
| `godebug panicnil=1` in `go.mod`             | `go/panicnil` in `deps`; see [`godebug` settings](#godebug-settings).                                               |
| `go.sum`                                     | None; see [Integrity](#integrity).                                                                                  |
| `go mod tidy`                                | None: the `go.mod` is written from `deps`, so it lists what `deps` lists.                                           |
| `replace m => m v1.2.3` (a version)          | `!` after the version; see [Forcing a version](#forcing-a-version).                                                 |
| `replace m => other v1.2.3` (another module) | `@go:other:v1.2.3 -> m!`; see [Using another module in its place](#using-another-module-in-its-place).              |
| `exclude m v1.2.3`                           | None; force the version you want instead, with `!`.                                                                 |
| `replace m => ./m` (a module of yours)       | A `go_module` named `m`, required as `m!`; see [Using your own copy of a module](#using-your-own-copy-of-a-module). |
| `go list -m all`, `go mod graph`             | `fabr deps <module>`.                                                                                               |
| `go list -m -versions m`                     | `fabr ls @go:m`.                                                                                                    |
| `GOPROXY`, `GOSUMDB`                         | The `@go` repository's `url` and `checksum_url`; see [Mirrors](#mirrors).                                           |
| `GOPRIVATE`                                  | A `go_repository` for your private proxy, with no `checksum_url`; see [Private modules](#private-modules).          |

## Declaring a dependency

A published module is written `@go:<module path>:<version>`, with the version spelled as Go spells
it: a release (`v1.2.3`), a pseudo-version (`v0.0.0-20260708042240-2bd066d87f5b`) or an
`+incompatible` version (`v2.0.0+incompatible`). As in `go.mod`, the version must match the
module path's major-version suffix: `v2.3.0` is a version of `example.com/m/v2`, not of
`example.com/m`. A reference with no version (`@go:golang.org/x/text`) is refused in `deps`.

A module of your own project is written by its target name:

```
go_module example.com/hello {
  srcs = hello:**/*.go;
  deps = go1.22 @go:golang.org/x/text:v0.21.0 example.com/greet;
}

go_module example.com/greet {
  srcs = greet:**/*.go;
  deps = go1.22;
}
```

Here `greet:**/*.go` takes the `.go` files under `greet/`, named relative to that directory, so
`greet/` is the root of the `example.com/greet` module, and `hello/` likewise of
`example.com/hello`; see
[Projection and renaming](/reference/syntax/#projection-and-renaming).

`deps` also holds the module's [language version](#language-version) flag.

### The `go.mod` fabr writes

The `go.mod` fabr writes for `example.com/hello` requires each module in its `deps`:

```
module example.com/hello

go 1.22

require (
	example.com/greet v0.0.0-00010101000000-000000000000
	golang.org/x/text v0.21.0
)
```

A module of your project has no version, so it is required at the placeholder version
`v0.0.0-00010101000000-000000000000`.

A `go.mod` at the root of `srcs` is ignored, as are `go.sum`, `go.work` and `go.work.sum` there,
since the target already states everything they would: the module path is the target's name, the
`go` line a `go<version>` flag and the requirements the modules in `deps`.

To see the `go.mod` fabr writes, read it from the module's sources:

```sh
fabr cat "example.com/hello<BUILD_OPERATION=sources>:go.mod"
```

`<BUILD_OPERATION=sources>` reads the module under fabr's `sources` operation, which gives the
files that a module depending on it compiles against, the written `go.mod` among them; see
[An operation's name](/reference/command-line/#an-operations-name).

### Language version

A `go<version>` flag in `deps` is the module's `go` line; there is one for each Go version from
`go1.16` to `go1.27`. A module with none states no `go` line, which Go reads as Go 1.16, and a
module with several takes the highest. Go uses the version to decide which language features the
module may use and, from Go 1.17, which of its dependencies' `go.mod` files it needs to read (see
[How versions are chosen](#how-versions-are-chosen)).

### `godebug` settings

A `go.mod`'s `godebug` block sets the default `GODEBUG` settings compiled into programs built with
the module as the main module. Write them as flags in `deps`, beside the language version:
`go/<setting>` is `<setting>=1`, and `go/no-<setting>` is `<setting>=0`.

```
go_module example.com/server {
  srcs = **/*.go;
  deps = go1.22 go/panicnil go/no-http2client;
}
```

fabr writes these into the module's `go.mod` as `godebug panicnil=1` and `godebug http2client=0`.
A setting whose default follows the module's `go` line, such as `panicnil`, has both flags: one
pins the old behaviour under a newer `go` line, the other opts in early under an older one. A
setting whose default never changes has only the flag for its other value (`go/no-http2client`,
`go/x509usefallbackroots`). A setting with values other than `0` and `1`, such as `netdns=go` or
`tlsmaxrsasize=8192`, has none: set it with a `//go:debug` line in the main package, or in the
`GODEBUG` environment variable the program runs with (`env`). Turning one setting both on and off
fails with `<module>'s deps set the GODEBUG setting <setting> both on and off`.

As with `go`, a module's settings apply only when it is the main module; a dependency's are
ignored. See [Go, Backwards Compatibility, and GODEBUG](https://go.dev/doc/godebug).

## How versions are chosen

A version in `deps` is a minimum, as a `require` line is: for each module path, fabr selects the
highest version any requirement asks for, which is Go's
[minimal version selection](https://go.dev/ref/mod#minimal-version-selection). A build has one
version of each module path; a new major version (`/v2`) is a different module path, so it can sit
beside the old one, as it can with `go`.

Fabr reads and fetches the same `go.mod` files Go would. Each published module's requirements
come from its `go.mod`. When the main module declares `go 1.17` or later, Go treats each
dependency's `go.mod` at 1.17 or later as listing every module its packages need, and reads no
further below the modules it names ([graph pruning](https://go.dev/ref/mod#graph-pruning)); below
1.17, or with no `go` line, it reads the whole graph. Fabr takes the main module's Go version from
its `go<version>` flag or, when you build or run a published module, from that module's own
`go.mod`.

`fabr deps` shows the result: each module, the version asked for and the one selected.

```
$ fabr deps example.com/hello
example.com/hello
deps
├── golang.org/x/text:v0.21.0
│   ├── golang.org/x/tools:v0.21.1-0.20240508182429-e35e4ccd0d2d
│   ├── golang.org/x/mod:v0.17.0
│   └── golang.org/x/sync:v0.10.0
└── example.com/greet
```

### Forcing a version

A `!` after a version makes it the version of that module throughout the build, whatever else
requires it, as a `replace` directive with a version does:

```
deps = go1.22 @go:golang.org/x/text:v0.21.0 @go:golang.org/x/sync:v0.9.0!;
```

`fabr deps` then shows each other requirement on the module replaced by the forced version
(`golang.org/x/sync:v0.10.0 -> v0.9.0`). Use it to hold a module back below what a dependency asks
for; like `replace`, it can break that dependency.

Like `replace`, a `!` applies only when the module that writes it is the main module, that is when
you build, run or test that module, and not when another module depends on it. A `go_program`
builds its module with the versions its own `deps` force, so write the `!` there too:

```
go_program hello {
  srcs = example.com/hello;
  deps = @go:golang.org/x/sync:v0.9.0!;
}
```

### Using another module in its place

To build with a different module in place of one your code imports, as `replace example.com/lib =>
example.com/fork v1.2.0` does, require the other module renamed to the path it replaces, and
force it:

```
go_module example.com/hello {
  srcs = **/*.go;
  deps = go1.22 @go:example.com/fork:v1.2.0 -> example.com/lib!;
}
```

Your code keeps importing `example.com/lib`, and gets the fork's packages. The `go.mod` fabr writes
says the same as `go` would: `require example.com/lib v1.2.0` and
`replace example.com/lib => example.com/fork v1.2.0`. The `!` may be written before the `->` or
after the new path.

### Using your own copy of a module

To build with your own copy of a published module, as `replace <path> => ./dir` does, declare a
`go_module` with the published module's path and require it with `!`:

```
go_module golang.org/x/sync {
  srcs = third_party/sync:**/*.go;
  deps = go1.22;
}

go_module example.com/hello {
  srcs = *.go;
  deps = go1.22 @go:golang.org/x/text:v0.21.0 golang.org/x/sync!;
}
```

Building, running and testing `example.com/hello` then use your copy wherever the build needs
`golang.org/x/sync`, including where `golang.org/x/text` requires it.

## Catalogs

A catalog is a named set of module versions that several modules of your project share, so you
state each version once. Declare one, under a name of your choosing, and refer to its members by
module path:

```
catalog @gomods {
  deps = @go:golang.org/x/text:v0.21.0 @go:golang.org/x/sync:v0.10.0;
}

go_module example.com/hello {
  srcs = **/*.go;
  deps = go1.22 @gomods:golang.org/x/text;
}
```

The catalog selects versions for its `deps` together, by minimal version selection, as it would
for one module's requirements. A module that uses a member gets the version the catalog selected,
and the catalog's versions of every module that member requires. A version a module forces with
`!` still overrides the catalog's.

A member named on its own is also built, run or read against the catalog's versions:
`fabr run @gomods:<module path>:<command>` runs one of its commands, and

```sh
fabr deps "@gomods:golang.org/x/text<BUILD_OPERATION=sources>"
```

shows its requirements at the versions the catalog selected.

Catalogs work the same way for every language; [Catalogs](/reference/js/dependencies/#catalogs)
in the JavaScript reference describes them in general, with npm packages as its examples.

## What fabr reads from a published module's `go.mod`

| Directive            | How fabr treats it                                                                                                                                                                  |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `module`, `go`       | Read, as Go reads them.                                                                                                                                                             |
| `require`            | The module's requirements, read as [How versions are chosen](#how-versions-are-chosen) describes.                                                                                   |
| `godebug`, `ignore`  | Applied when the module is the main module, that is when you build or run a published module's programs, as `go install` applies them; ignored in a dependency, as Go ignores them. |
| `replace`, `exclude` | Ignored in a dependency, as Go ignores them. A published module whose `go.mod` has either can't be the main module; see below.                                                      |
| `retract`            | Ignored. It never changes a build; Go reads it only to choose a version for `@latest`, which fabr has no use for.                                                                   |
| `toolchain`          | Ignored: every module builds with the Go toolchain `GO` names; see [The Go toolchain](/reference/go/building/#the-go-toolchain).                                                    |
| `tool`               | Not supported.                                                                                                                                                                      |

Like `go install`, fabr refuses to build, run or test a published module as the main module when
its `go.mod` has `replace` or `exclude` directives. It fails with
`<module>@<version> cannot be built as a program: its go.mod has replace directives`. Declare a
`go_module` of the module's source instead, and write what the directives say in its `deps`.

## Listing and reading published modules

`fabr ls` lists a module's published versions, newest first:

```sh
fabr ls @go:golang.org/x/sync
```

A published module version is a `go_module` too: you can build, run and test it as the main
module, from the sources the module proxy publishes. So `fabr ls @go:golang.org/x/tools:v0.30.0` lists
the commands it builds, `fabr test @go:golang.org/x/text:v0.21.0` runs its tests, and its sources
are read under the [`sources` operation](#the-gomod-fabr-writes):

```sh
fabr ls "@go:golang.org/x/text:v0.21.0<BUILD_OPERATION=sources>"
fabr cat "@go:golang.org/x/text:v0.21.0<BUILD_OPERATION=sources>:go.mod"
```

Read this way on its own, a version's requirements resolve to the versions its own `go.mod`
selects; read through a [catalog](#catalogs), to the catalog's.

To run one of a published module's commands, see
[Running programs](/reference/go/building/#running-programs).

## Integrity

Before fabr keeps a module, its `go.mod` and zip are checked against the hashes the
[Go checksum database](https://go.dev/ref/mod#checksum-database) records for that version, so a
module that differs from what everyone else downloads fails the build. There is no `go.sum` to
commit: the database is the record. A repository with no checksum database (see
[Private modules](#private-modules)) checks nothing, as `GONOSUMDB` does.

## Mirrors

`@go` is the Go module mirror, `https://proxy.golang.org`, checked against
`https://sum.golang.org`. To use another module proxy, declare `@go` yourself:

```
go_repository @go {
  url = "https://goproxy.example.com";
  checksum_url = "https://sum.golang.org";
}
```

Any server that speaks the [module proxy protocol](https://go.dev/ref/mod#goproxy-protocol) works.
Compared with `GOPROXY` and `GOSUMDB`:

- `url` is one proxy, where `GOPROXY` may be a list with fallbacks and `direct`.
- Leaving out `checksum_url` is `GOSUMDB=off` for that repository: its modules are used as the
  proxy serves them.
- Fabr never fetches a module from version control, as `GOPROXY=direct` does.

### Private modules

`GOPRIVATE` makes `go` fetch matching modules straight from version control and skip the
checksum database, which has never seen them. Fabr fetches only through a module proxy, so serve
your private modules from one (Athens, JFrog Artifactory, or any server that speaks the protocol)
and declare it with no `checksum_url`:

```
go_repository @corp {
  url = "https://goproxy.corp.example.com";
}

go_module example.com/app {
  srcs = **/*.go;
  deps = go1.22 @corp:git.corp.example.com/platform/auth:v1.4.0;
}
```

A module read from `@corp` has its own requirements resolved from `@corp` too, so the proxy must
also serve the public modules your private ones require, as private proxies such as Athens and
Artifactory can.

Fabr signs its requests to a module proxy with your `.netrc`, as `go` does by default
(`GOAUTH=netrc`): the entry whose `machine` is the proxy's host, or its host and a leading part of
its path, gives the login and password sent with each request, over https only. Fabr reads the file
`NETRC` names, else `~/.netrc` (`~/_netrc` on Windows, where it exists):

```
machine goproxy.corp.example.com login ci-bot password <token>
```

Where the proxy's URL has a port, the machine name includes it (`machine goproxy.corp.example.com:8443`).
Without a matching entry, the proxy's refusal fails the build with
`401 Unauthorized: <url>`. `GOAUTH`'s other methods, `git` and a command of your own, aren't
supported.

## Known issues

- **A module that uses your own copy of another module can't be read as a dependency.** If a
  module uses [your own copy of a module](#using-your-own-copy-of-a-module),
  `fabr deps "<module><BUILD_OPERATION=sources>"` and any module that depends on it fail with
  `no published version of <path> satisfies '<version>'`, where `go` would ignore the
  dependency's `replace` and use the published version.
- **The checksum database's signed tree is not verified.** Fabr trusts the database's answers
  over TLS, where `go` also verifies them against the database's signed transparency log.
- **Versions can differ from Go's where a published `go.mod` isn't tidy.** Like `go`, fabr skips
  reading the dependencies of a module whose `go.mod` is at Go 1.17 or later (graph pruning), but
  it stops in slightly different places: one level later below your own modules, one level earlier
  below a published module you build or run, and it keeps pruning below a module older than Go
  1.17, where `go` reads everything. A `go.mod` that `go mod tidy` leaves unchanged selects the
  same versions either way.
- **More modules are fetched than `go mod vendor` would fetch.** Fabr fetches every module in the
  selected set, including ones that provide no package your code imports.
