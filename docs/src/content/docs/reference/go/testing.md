---
title: Testing
description: How fabr runs a go_module's tests with go test, selects tests, reports failures, and measures coverage.
---

`fabr test` on a `go_module` runs `go test ./...` over the module with the `GO` toolchain and
reports each test and subtest. The tests are the `_test.go` files the module's `tests` holds, the
modules only they import are its `test_deps`, and the files they read are its `test_resources`:

```
go_module example.com/parser {
  srcs = **/*.go;
  deps = go1.22;
  tests = **/*_test.go;
  test_deps = @go:github.com/google/go-cmp:v0.7.0;
  test_resources = **/testdata/**;
}
```

Each is laid out at its path within the module, beside the sources, when the tests run, and only
then: building the module, or a module that depends on it, leaves them out, even where `srcs` holds
them too. A test file among `srcs` but not `tests` is part of the module and runs all the same.

## Coming from the `go` command

| With `go`                         | In fabr                                                                                                                                                      |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `go test ./...`                   | `fabr test <module>`.                                                                                                                                        |
| `go test -run 'TestParse'`        | `fabr test -t TestParse <module>`; see [Running some of the tests](#running-some-of-the-tests).                                                              |
| `go test -cover`, `-coverprofile` | `fabr test --coverage <module>`; see [Coverage](#coverage).                                                                                                  |
| `go test -tags=integration`       | `fabr test -DGO_TAGS=integration <module>`; see [Build tags](/reference/go/building/#build-tags).                                                            |
| `_test.go` files                  | `tests`.                                                                                                                                                     |
| `testdata/`                       | `test_resources`.                                                                                                                                            |
| Test-only modules in `go.mod`     | `test_deps`; see [Test-only modules](#test-only-modules).                                                                                                    |
| The test cache                    | Fabr caches each module's results, failures included; `fabr test --retry-failed <module>` reruns after a failure; see [When tests rerun](#when-tests-rerun). |

## Running tests

```sh
fabr test example.com/hello
```

Tests are built and run as [`fabr build`](/reference/go/building/#how-a-build-runs) builds the
module, vendored and in the same sealed environment, with two differences:

- they are always built for the machine fabr runs on, since that is where they run, so `TARGET`
  doesn't change them;
- `BUILD_TYPE` doesn't change them either: tests are compiled with Go's defaults.

A version a module forces with `!` holds in its tests as in its build.

The tests run in fabr's environment, not yours: `PATH` is empty and variables such as `HOME` are
unset, so a test that runs another program by name (`exec.Command("go", …)`, `exec.LookPath`) or
reads your home directory fails.

A test that reads a file reads it from the module's directory, so give the files it reads, such as
`testdata/`, in `test_resources`, at their paths within the module.

## Test-only modules

`test_deps` are resolved together with the module's `deps`, so a version either forces with `!`
holds in both, and are vendored beside them when the tests run. Unlike a module whose `go.mod`
lists the modules only its tests import, the `go.mod` fabr writes for the module leaves them out,
so a module that depends on it never requires them.

## Reading the results

Fabr reports each test and subtest by the name Go gives it, with its package and the message Go
printed:

```
error:example.com/hello: 2 of 4 tests failed
  TestSub (example.com/hello): a subtest failed
  TestSub/bad (example.com/hello): sub_test.go:7: want 1, got 2
```

As with `go test`, a test fails when one of its subtests fails. A package that fails without
running a test, because it doesn't compile or its `TestMain` exits, is reported as a failure of
its own, named for the package.

## Running some of the tests

`fabr test -t <regex>` runs only the tests whose names match, passing the pattern to `go test` as
`-run`:

```sh
fabr test -t 'TestParse' example.com/parser
fabr test -t 'TestSub/bad' example.com/hello
```

The pattern is Go's: a `/` separates a test's name from its subtests'. See
[the `go test` flags](https://pkg.go.dev/cmd/go#hdr-Testing_flags).

## Coverage

`fabr test --coverage` measures which lines the tests run, with `-covermode=count`, and writes an
lcov report of the module's own code to `coverage/lcov.info`:

```
$ fabr test --coverage example.com/hello
info:example.com/hello: 1 test passed
info:Coverage: lines 0.00% (0/2), functions n/a, branches n/a
info:Coverage report written to coverage/lcov.info
```

Each file in the report is named by its path in your project, so editors and coverage services
find it. Go measures statements, not functions or branches, so the report has line counts only.
See [`fabr test`](/reference/command-line/#test) for the report's options.

## When tests rerun

`fabr test` reruns a module's tests when the module or anything it depends on changes. Otherwise
it reports the cached results, failures included; to run a module's tests again after a failed
run, use `fabr test --retry-failed`.

When the tests do run, Go's own test cache, kept in fabr's cache, replays the results of each
package whose compiled code hasn't changed, so only the changed packages and the packages that
import them run their tests again. The exception is a package whose tests open files, `testdata/`
among them: it runs its tests every time, because Go's test cache records the path of each file a
test opens, and each run builds in a directory of its own.

## Known issues

- **No other `go test` flags.** The command line is fixed apart from `-run`, coverage and the build
  tags, so there is no `-short`, `-race`, `-bench`, `-timeout` or `-count`; tests run with
  `go test`'s default 10-minute timeout per package.
- **Tests can't run programs from your machine**, as [Running tests](#running-tests) describes.
