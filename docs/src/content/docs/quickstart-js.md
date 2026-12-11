---
title: Quick start (JavaScript / TypeScript)
description: Build, test, and run a TypeScript package with fabr.
---

This guide takes you from an empty directory to a TypeScript package that is compiled, tested and
runnable. The whole project is a `PROJECT.fabr` file and your sources: there is no `package.json`,
`tsconfig.json`, test configuration or lockfile to write. To convert a project you already have,
see [Migrating an npm, Yarn or pnpm project](/guides/migrating-js/).

## Coming from npm, Yarn or pnpm

| With npm, Yarn or pnpm | In fabr |
|---|---|
| `package.json` | A `js_package` target in `PROJECT.fabr`, from which the package's `package.json` is generated; see [Publishing](/reference/js/publishing/#the-generated-packagejson). |
| `dependencies`, `devDependencies` | The target's `deps`, written `@npm:<package>:<version>`, and `test_deps` for what only the tests use; see [Dependencies](/reference/js/dependencies/#coming-from-npm-yarn-or-pnpm). |
| `peerDependencies` | `provided_deps`, or `optional_provided_deps` for an optional peer. |
| `npm install`, the lockfile | None: packages are fetched as a build needs them, and the build file alone decides their versions. |
| Workspaces | A target per package, each usually in its own `BUILD.fabr`; see [Projects with several packages](/guides/multi-package/). |
| `tsconfig.json` | The `TYPESCRIPT` and `JS_TARGET` settings and flags in `deps`; see [Coming from tsconfig.json](/reference/js/typescript/#coming-from-tsconfigjson). |
| `npm run build`, `tsc` | `fabr build`. |
| `npm test` | `fabr test`, with Node.js's test runner, Jest or Vitest; see [Testing](/reference/js/testing/). |
| `dist/`, `build/` | Nothing written into your project: the output stays in fabr's cache, and `fabr ls`, `cat` and `cp` read it. |
| Other `package.json` scripts, `npx` | `fabr run`; see [Running your own tools](/guides/tools/). |
| `npm publish` | A `sync` target; see [Publishing](/reference/js/publishing/). |

## Install

Fabr needs Node.js 22.19 or later to run, and runs on any platform Node.js does; it is tested on
macOS, Linux and Windows. Install the `fabr` command globally:

```sh
npm install -g @fabr-build/cli
```

That also installs `@fabr-build/js`, the plugin with the JavaScript and TypeScript rules, and
`@fabr-build/js-tools`, the compiler driver, test runners and other programs the plugin runs.
Fabr always uses the copy of `@fabr-build/js` installed with the CLI, so there is no need to
install it yourself. Fabr's other plugins, such as `@fabr-build/container`, are separate packages:
add them to the same command (`npm install -g @fabr-build/cli @fabr-build/container`).

Those programs, your tests and your own scripts run on a Node.js release that fabr downloads on
the first build, 24.22.1 unless you choose another, rather than on the Node.js you installed, so
the version on your machine doesn't affect what is built; see
[The Node.js version](/reference/js/dependencies/#the-nodejs-version).

## A minimal project

Create `PROJECT.fabr` in an empty directory:

```
plugin @fabr-build/js;

js_package mylib {
  srcs = src:**/*.ts;
}
```

and a source file, `src/index.ts`:

```ts
export const greet = (name: string): string => `Hello, ${name}!`;
```

Then build it:

```sh
fabr build mylib
```

Fabr downloads the TypeScript compiler, compiles the source, and assembles a package with a
generated `package.json`. The package isn't written into your project; it is kept in fabr's
cache, and you look at it with `fabr`:

```sh
fabr ls mylib                 # list the files in the package
fabr cat mylib/index.js       # print one of them
fabr cp mylib ./out           # copy the package to ./out/mylib/
```

`srcs = src:**/*.ts` means "the `.ts` files under `src`, named without the `src/` prefix", which
is why the package contains `index.js` and not `src/index.js`.

Two settings are worth making explicit from the start: the compiler version, and the JavaScript
to emit. Both have defaults (`typescript` 5.6.3 and `es6-esm`):

```
TYPESCRIPT = @npm:typescript:5.6.3;
JS_TARGET = es2022-esm;
```

[TypeScript compilation](/reference/js/typescript/) lists what else you would have put in
`tsconfig.json` and where it goes.

## Dependencies

Declare an npm dependency with an `@npm:` reference, `@npm:<package>:<version>`, in the target's
`deps`:

```
js_package mylib {
  srcs = src:**/*.ts;
  deps = @npm:lodash:4.17.21 @npm:@types/lodash:4.17.7;
}
```

There is no install step and no lockfile: fabr fetches packages as the build needs them, and the
same build file always selects the same versions. When several targets share dependencies, declare
them once in a **catalog** and refer to its members by name:

```
catalog @pkg {
  deps = @npm:typescript:5.6.3 @npm:@types/node:22.15.3
         @npm:chai:4.3.6 @npm:@types/chai:4.3.1;
}

TYPESCRIPT = @pkg:typescript;

js_package mylib {
  srcs = src:**/*.ts;
  deps = @pkg:@types/node;
}
```

[Dependencies](/reference/js/dependencies/) covers version ranges, how versions are chosen,
resolving version conflicts, patching a package, and private registries.

## Testing

Add a `tests` property naming the test files, and `test_deps` for anything only the tests need.
Test files are left out of the built package.

```
js_package mylib {
  srcs = src:**/*.ts;
  tests = src:**/*.test.ts;
  deps = @pkg:@types/node;
  test_deps = @pkg:chai @pkg:@types/chai;
}
```

By default, tests run with Node.js's built-in test runner. `describe`, `it` and the hooks are
globals, and assertions come from whichever library you add:

```ts
import { expect } from "chai";
import { greet } from "./index";

describe("greet", () => {
  it("greets by name", () => {
    expect(greet("world")).to.equal("Hello, world!");
  });
});
```

```sh
fabr test mylib
```

A summary such as `mylib: 1 test passed` is printed for each target, followed by any failed tests,
and `fabr test` exits with status 1 if any test failed. A run is cached, passing or failing, so
running `fabr test` again without changes reports the same result without re-running the tests;
`fabr test --retry-failed mylib` runs failed tests again. Other options:

```sh
fabr test -t 'greets' mylib      # only the tests whose names match a regular expression
fabr test --coverage mylib       # also measure coverage, writing coverage/lcov.info
```

To run an existing jest or vitest suite, or for snapshots, DOM tests and coverage, see
[Testing](/reference/js/testing/).

## Running programs

A `js_script` is a Node.js program: `entry` is the file to run, and `deps` the packages it
imports. It runs on the same downloaded Node.js release as your tests.

```
js_script tool {
  entry = src:main.ts;
  deps = @npm:chalk:5.3.0 @pkg:@types/node;
}
```

```sh
fabr run tool arg1 arg2
```

The program runs in your current directory with your terminal, and everything after the target
name is passed to it. Options for fabr itself go before the target.

## The commands you'll use

| Command | What it does |
|---|---|
| `fabr build <target>` | Build the target. |
| `fabr test <target>` | Compile and run the target's tests. |
| `fabr run <target> [args…]` | Build a program and run it. |
| `fabr ls <reference>` | List the files a target produces. |
| `fabr cat <reference>` | Print them. |
| `fabr cp <reference…> <dir>` | Copy them into a directory. |
| `fabr deps <target>` | Show the dependency versions the target resolves to. |
| `fabr audit <target>` | Check those dependencies for known security advisories. |
| `fabr list-targets` | List the project's targets and what each can do. |

Two options work with most of them:

- `-D<NAME>=<VALUE>` changes a setting for one run: `fabr build -DBUILD_TYPE=release mylib`.
- `-w` keeps fabr running and rebuilds, retests or restarts as your sources change; see
  [Watch mode & dev servers](/guides/watch/).

The [command-line reference](/reference/command-line/) has the rest.

## Next steps

- [Dependencies](/reference/js/dependencies/): version ranges, catalogs, conflicts, patches and
  private registries.
- [Testing](/reference/js/testing/): the three test frameworks, snapshots, DOM tests and coverage.
- [TypeScript compilation](/reference/js/typescript/): what replaces `tsconfig.json`, and how
  fabr's output differs from `tsc`'s.
- [Module resolution](/reference/js/module-resolution/): what an import can reach.
- [Stylesheets](/reference/js/stylesheets/): CSS, Sass and css-modules.
- [Bundling](/reference/js/bundling/): one-file builds for browsers and for Node.js.
- [Publishing packages](/reference/js/publishing/): the generated `package.json`, and `fabr sync`.
- [Projects with several packages](/guides/multi-package/): the layout that replaces workspaces.
- [Continuous integration](/guides/ci/): caching, output and exit statuses.
- [Targets and configuration](/reference/js/targets/): every `js_*` target and setting.
- [Watch mode & dev servers](/guides/watch/): the live rebuild, retest and relaunch loop.
- [Known limitations](/known-limitations/): rough edges worth knowing about up front.
