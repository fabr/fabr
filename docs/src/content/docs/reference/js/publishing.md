---
title: Publishing packages
description: What a js_package's generated package.json contains, how to control it, and how to publish packages to an npm registry with a sync target.
---

A `js_package` is built with a `package.json` that fabr generates from the target, and a `sync`
target publishes one or more of them to an npm registry. This page covers both: what ends up in
the package, and how it gets published.

```
VERSION = 1.4.0;

js_package @acme/widgets {
  srcs = src:**/*.ts README.md LICENSE;
  exports = src:index.ts;
  deps = @npm:lodash:^4.17.0;
  metadata = { description = Widgets for Acme; license = MIT; }
}

sync release {
  @npm:@acme/widgets:${VERSION} = @acme/widgets<BUILD_TYPE=release>;
}
```

```sh
fabr build release    # produce the package, without uploading
fabr sync release     # publish it
```

## Coming from npm publish

| With npm | In fabr |
|---|---|
| A hand-written `package.json` | Generated. The target's name, `deps`, `exports` and `metadata` supply its contents. |
| `"files"` and `.npmignore` | The package contains what the target builds: nothing more to list or exclude. |
| `"version"`, `npm version` | The version is written in the `sync` entry. Nothing bumps it or tags the repository for you. |
| `prepublishOnly`, `prepack` scripts | Not run. Building is what `fabr` does. |
| `npm publish --dry-run`, `npm pack` | `fabr build` on the `sync` target, then `fabr ls`, `cat` or `cp`. |
| `npm publish --tag next` | Not supported: every publish is tagged `latest`. |
| `npm publish --provenance` | Automatic from GitHub Actions and GitLab; see [Provenance](#provenance). |
| `npm stage publish` | The registry's `staging = on`; see [Staging](#staging). |
| `NPM_TOKEN` in `.npmrc` | The same; see [Credentials](#credentials). |
| Trusted publishing from GitHub Actions, GitLab or CircleCI | The same; see [Trusted publishing](#trusted-publishing). |
| Workspace packages published together | Several entries in one `sync`; dependencies between them get the right versions. |

## What a package contains

- The compiled JavaScript and its type declarations (`.js`, `.d.ts`).
- Source maps, in `debug` and `relwithdebinfo` builds. They include your TypeScript source.
  A `release` build has none.
- Stylesheets, compiled to CSS; see [Stylesheets](/reference/js/stylesheets/).
- Any other file in `srcs`, as it is: `README.md`, `LICENSE`, JSON data.
- The files in `resources`, as they are.
- The generated `package.json`.

It doesn't contain your TypeScript sources, your tests, or anything listed in `test_deps`,
`test_resources` or `test_expectations`. To get the sources themselves, as for a sources archive
beside the package, use [`fabr sources`](/reference/command-line/#an-operations-name): it gives
the target's `srcs` and `resources` as files, named as those properties name them.

Nothing is added automatically, so list the README and licence in `srcs`. A file from outside the
package's directory keeps only its own name: `srcs = src:**/*.ts ../../LICENSE;` puts `LICENSE`
at the root of the package.

## The generated package.json

For the target at the top of this page, built as ES modules:

```json
{
  "name": "@acme/widgets",
  "version": "1.4.0",
  "description": "Widgets for Acme",
  "license": "MIT",
  "type": "module",
  "main": "index.js",
  "types": "index.d.ts",
  "exports": {
    ".": { "types": "./index.d.ts", "default": "./index.js" },
    "./package.json": "./package.json"
  },
  "dependencies": {
    "lodash": "^4.17.0"
  }
}
```

| Field | Comes from |
|---|---|
| `name` | The target's name. |
| `version` | The `sync` entry when published. In an ordinary build, the target's `version` property, if it has one. |
| `type` | `JS_TARGET`: `"module"` for `esm`, `"commonjs"` for `commonjs` and `dual`. |
| `main`, `types` | `index.js` and `index.d.ts`, when the package has them at its root. |
| `exports` | The `exports` property; see [below](#entry-points). |
| `bin` | Scripts in the package's `bin/` directory; see [below](#command-line-programs). |
| `dependencies` | `deps`, with the version or range as you wrote it. |
| `peerDependencies` | `provided_deps` and `optional_provided_deps`, likewise. |
| `peerDependenciesMeta` | `optional_provided_deps`, each marked `optional`. |
| anything else | `metadata`. |

There are no `devDependencies`: test dependencies and `compile_deps` aren't recorded, and build
tools aren't dependencies.

### Entry points

Without an `exports` property, the package has no `exports` field, and every file in it can be
imported by path.

Set `exports` to the source files that are the package's public entry points. Each becomes an
entry named after the source, without its extension, and files not listed can no longer be
imported from outside. `exports` is read as `srcs` is: a reference to a package there is that
package's files, compiled as this package's own.

```
exports = src:index.ts src:server.ts src:lib/api.ts;
```

```json
"exports": {
  ".":         { "types": "./index.d.ts",   "default": "./index.js" },
  "./lib/api": { "types": "./lib/api.d.ts", "default": "./lib/api.js" },
  "./server":  { "types": "./server.d.ts",  "default": "./server.js" },
  "./package.json": "./package.json"
}
```

A stylesheet or data file can be listed too, and is exported under its built name:
`src:theme.scss` as `"./theme.css"`.

To publish an entry point at another subpath, rename it in `exports`. The file stays where `srcs`
or `resources` put it; only the subpath changes. Keep the file's extension in the new name: the
subpath is made from it as from any other name, so `index` at the top is the package's root.

```
srcs = src:**/*.ts;
resources = lib/version.cjs lib/version.d.cts;
exports = lib/version.cjs -> index.cjs src:api/sync/api.ts -> sync.ts src:ast/*.ts -> ast/*.ts;
```

```json
"exports": {
  ".":        { "types": "./lib/version.d.cts", "default": "./lib/version.cjs" },
  "./ast/is": { "types": "./ast/is.d.ts",       "default": "./ast/is.js" },
  "./sync":   { "types": "./api/sync/api.d.ts", "default": "./api/sync/api.js" },
  "./package.json": "./package.json"
}
```

A renamed entry point is found among `srcs` and `resources` as the same file, from the same source,
that the renamed reference names. A file neither holds is compiled under its new name.

### Both module formats

With a `dual` module format (`JS_TARGET = es2022-dual;`), the package holds both: CommonJS as
`.js` with `.d.ts`, and ES modules as `.mjs` with `.d.mts`. Each entry gets both conditions:

```json
".": {
  "import":  { "types": "./index.d.mts", "default": "./index.mjs" },
  "require": { "types": "./index.d.ts",  "default": "./index.js" }
}
```

With no `exports` property, a dual package still gets an `exports` field, mapping every file so
that `import` and `require` each reach the right format.

[TypeScript compilation](/reference/js/typescript/#one-package-in-both-module-formats) describes
what a dual build compiles, when a package needs one, and which parts of a package stay in one
format.

### Command-line programs

A script directly inside the package's `bin/` directory becomes a command named after the file:
`src/bin/acme.ts`, with `srcs = src:**/*.ts`, gives `"bin": { "acme": "bin/acme.js" }`. Fabr adds
the `#!/usr/bin/env node` line if the file doesn't start with one. A native program in `bin/` is left as it is, and runs as itself.
`fabr run @acme/widgets` runs it.

### Native code

A package that holds native code is published for the platform that code is built for: fabr reads
each program and library's headers and writes `os` and `cpu`, and `libc` where every Linux binary
is linked against the same one (a static program, as Go builds by default, runs on either). Where
the package holds code for several platforms it writes them only if every pairing of their `os` and
`cpu` is present.

To say something else, state the fields in `metadata`, which wins field by field. A package whose
native code is optional, used where it can run and replaced by JavaScript elsewhere, is
installable everywhere with `any`:

```
metadata = { os = any; cpu = any; libc = any; };
```

npm and pnpm read a field of `any` alone as admitting every platform. Yarn does not, but Yarn
applies `os`, `cpu` and `libc` only to packages installed as optional dependencies, so a package
depended on directly installs there too.

### Other fields

`metadata` supplies any other field. A value is a string, a block for an object, or several blocks
for an array; `keywords`, `os`, `cpu` and `libc` become arrays of their words:

```
metadata = {
  description = Widgets for Acme;
  license = MIT;
  keywords = widgets acme;
  repository = { type = git; url = https://github.com/acme/widgets.git; };
  engines = { node = ">=20"; };
}
```

Fields shared between packages can be kept in one map and included in each; see
[Map properties](/reference/syntax/#map-properties).

Two groups of fields can't be set, and are errors in `metadata`:

- Fields fabr generates: `name`, `version`, `type`, `main`, `types`, `exports`, `bin`,
  `dependencies`, `peerDependencies`, `peerDependenciesMeta`.
- Fields that only mean something in a source checkout: `devDependencies`, `scripts`, `files`,
  `private`, `publishConfig`, `packageManager`, `workspaces`, `overrides`, `resolutions`,
  `bundleDependencies` and `bundledDependencies`.

If you are converting a package, you can instead list its existing `package.json` in `srcs`.
Fields from it are carried into the generated one, except for those two groups, which are
replaced or dropped; `metadata` overrides the rest. Its `dependencies` are not read: declare
them in `deps`. It is read only for the generated manifest, so it has no effect on how the sources
compile. A `package.json` anywhere else among the sources is an error
(`'legacy/package.json' is a package.json below the package's root`): a `js_package` builds one
package.

## Publishing with sync

A `sync` target lists what to publish. Each entry is the registry, package name and exact version
to publish as, and the target that supplies the package:

```
sync release {
  @npm:@acme/core:${VERSION}    = @acme/core<BUILD_TYPE=release>;
  @npm:@acme/widgets:${VERSION} = @acme/widgets<BUILD_TYPE=release>;
}
```

**Write `<BUILD_TYPE=release>` on each target.** It is a
[constraint](/reference/syntax/#constraints): it makes the entry a release build whatever the
build type of the run. Without it, `sync` publishes whatever build type it is run with, and the
default is `debug`, whose source maps contain your TypeScript sources.

The name in the entry is the name published. Keep it the same as the target's name, so that other
packages' dependencies on the target match it.

### Check, then publish

`fabr build` on the target produces exactly what would be uploaded, a tarball and its
`package.json` for each entry, and uploads nothing. Each entry is named by its coordinate:

```sh
fabr build release
fabr ls release
#   @npm:@acme/core:1.4.0
#   @npm:@acme/widgets:1.4.0
fabr ls release:@npm:@acme/core:1.4.0
#   @acme/core-1.4.0.tgz
#   package.json
fabr cat release:@npm:@acme/widgets:1.4.0:package.json
fabr cp release ./to-publish
```

`fabr cp` lays each entry out under its coordinate, one directory per level
(`to-publish/release/@npm/@acme/core/1.4.0/`).

`fabr sync` uploads them:

```sh
fabr sync release
```

- **Packages are uploaded in dependency order**, one at a time, with a line for each:
  `Published …`, or `… is already synced`.
- **A version that is already on the registry is skipped**, not an error, so a `sync` that failed
  part-way can be run again.
- **If a package fails to upload**, the packages that depend on it are skipped, the others are
  still published, and `fabr sync` exits with a failure.
- **Every publish is tagged `latest`**, prereleases included.

### Dependencies between the packages

When one entry depends on another, the published `package.json` requires the version being
published: `"@acme/core": "^1.4.0"` in `dependencies`, and the exact version in
`peerDependencies`. That is why the packages don't need `version` properties of their own.

A package that depends on another package of the project has to be published together with it.
If `@acme/widgets` depends on `@acme/core` and only `@acme/widgets` is in the `sync`, there is no
version to record:

```
cannot publish @acme/widgets: no version to record for '@acme/core' — a dependency built here must be published by this sync (at a single version) for its dependants to be resolvable
```

Add the dependency to the `sync`, or give it a `version` property, which is then what dependants
require.

A package published under a name other than its target's is required under the target's name, as
an npm alias, since that is the name the dependant's code imports. With
`@npm:@acme/widgets:1.2.0 = widgets;` in the `sync`, a dependant built with `deps = widgets;`
publishes `"widgets": "npm:@acme/widgets@^1.2.0"`.

A sibling depended on under another name (`deps = @acme/core -> core;`) is required the same way,
as an npm alias: `"core": "npm:@acme/core@^1.4.0"`.

### A program for several platforms

A native program published on npm, such as esbuild, swc or Biome, is usually split into one
package per platform, each holding that platform's binary and stating its `os` and `cpu`, and a
package of JavaScript that lists them all as `optionalDependencies`. npm installs only the
platform package whose `os` and `cpu` match the machine. In fabr you declare the platforms once,
as a `variants` set, and the release expands it:

```
go_program mytool { srcs = example.com/mytool; }

# The package for one platform: the binary, built for whatever TARGET it is built for.
js_package mytool-bin { resources = mytool:* -> bin/*; }

variants @acme/mytool-native {
  @acme/mytool-linux-x64    = mytool-bin<TARGET=x86_64-unknown-linux-gnu>;
  @acme/mytool-darwin-arm64 = mytool-bin<TARGET=aarch64-apple-macosx>;
  @acme/mytool-win32-x64    = mytool-bin<TARGET=x86_64-pc-windows-msvc>;
}

js_package @acme/mytool { srcs = src:**/*.ts; deps = @acme/mytool-native; }

sync release {
  @npm:@acme/mytool:${VERSION}        = @acme/mytool<BUILD_TYPE=release>;
  @npm:@acme/mytool-native:${VERSION} = @acme/mytool-native<BUILD_TYPE=release>;
}
```

- **Each variant is published as a package of its own name**, in place of the set's name the
  entry gives, at the entry's version: the entry for `@acme/mytool-native` publishes
  `@acme/mytool-linux-x64`, `@acme/mytool-darwin-arm64` and `@acme/mytool-win32-x64`, and no
  package named `@acme/mytool-native`. Each states the `os` and `cpu` read off its binary (see
  [Native code](#native-code)). An entry naming another package is an error: `'…' publishes the
  variant set @acme/mytool-native, so must name it`.
- **A dependency on the set becomes `optionalDependencies`** on every variant. In the built
  package all are at the version of the one variant built for it, and in the published package at
  the exact version published: `@acme/mytool` requires `"@acme/mytool-linux-x64": "1.4.0"` and the
  others. The variants are uploaded before it. A set is a dependency in `deps` alone: a peer
  dependency (`provided_deps`, `optional_provided_deps`) cannot name one.
- **Your package's code finds the binary** by resolving whichever of its optional dependencies is
  installed, as esbuild's does. Inside the project it is installed under the same name.
- **In the project, a dependency on the set is the variant built for its own platform.** Building
  `@acme/mytool` on an Apple silicon Mac uses `@acme/mytool-darwin-arm64`, and only that variant
  is built. A variant matches where its `TARGET` is a platform the dependent's runs: the same
  architecture and operating system, an OS version no later than the dependent's
  (`aarch64-apple-macosx` matches `aarch64-apple-macosx15.0`), and the same C library, or none for
  a static program. A variant may set other properties too (`<BUILD_TYPE=release>`); each must
  equal the dependent's.
- **Platforms are a closed list.** Building for a `TARGET` no variant matches is an error naming
  the variants; add one for that platform.

A guard on a variant's name chooses it instead, apart from how it is built, so the variant's
reference can set properties that select nothing:

```
variants @acme/mytool-native {
  @acme/mytool-linux-x64<TARGET=x86_64-*-linux-[gm]*> = mytool-bin<TARGET=x86_64-unknown-linux-musl, BUILD_TYPE=release>;
  @acme/mytool-darwin-arm64<TARGET=aarch64-apple-*>    = mytool-bin<TARGET=aarch64-apple-macosx, BUILD_TYPE=release>;
}
```

- **In the project, a dependent gets the variant whose guard admits its configuration**, as any
  [guard](/reference/syntax/#guarded-properties) is judged; two admitting it is an error. A variant with no
  guard is chosen by what its reference sets, as above.
- **Published, a variant states where its guard admits and its build runs:** the `os`, `cpu` and
  `libc` its guard admits, narrowed to those read off its binary. The guard above publishes the
  musl build as `os: [linux], cpu: [x64]`: a static build runs on glibc too. A guard that admits
  nowhere the build runs is an error, as is a guard on its own build's platform that rejects it.
- **npm can publish a guard on `TARGET` alone**, and only one that admits every combination of
  the `os` and `cpu` values it admits. A guard on another property, or on an unguarded variant's
  reference (`<…, STAGE=1>` with no guard), is refused when the set is published.
- **Write `TARGET` guards against canonical triples**, as fabr prints them
  (`x86_64-unknown-linux-gnu`, `aarch64-apple-macosx`). A guard matches the spelling, so
  `x86_64-*-linux*` also admits Android, `x86_64-unknown-linux-android`; write
  `x86_64-*-linux-[gm]*` for Linux with glibc or musl alone.

`<BUILD_TYPE=release>` on the set's entry builds every variant as a release build, as on any other
entry. `fabr build release` builds every platform's binary from one machine wherever the toolchain
can cross-compile, as Go's does. Give each variant a different platform: npm tells the packages
apart only by their `os`, `cpu` and `libc`, and installs every one that matches.

### Versions

The version is whatever the entry says. Keeping it in a property, as `${VERSION}` above, lets one
line change the version of every package and lets it be set from the command line:

```sh
fabr sync -DVERSION=1.5.0-beta.1 release
```

Fabr doesn't choose versions, write a changelog, check that the working tree is clean, or create
a tag. Do those around the `fabr sync` step.

### Credentials

Credentials are read from `.npmrc`, in the project's root directory and then your home directory,
in npm's format:

```
//registry.npmjs.org/:_authToken=${NPM_TOKEN}
```

`${NPM_TOKEN}` is taken from the environment. Use a token that can publish without a second
factor, such as an npm granular access token, when publishing from CI.

On a terminal, a registry that asks for a second factor is handled interactively: fabr opens the
browser for a passkey, or asks for a one-time password. Without a terminal that isn't possible,
and the publish fails saying so.

### Trusted publishing

From GitHub Actions, GitLab CI/CD or CircleCI, `fabr sync` can publish with no stored token, using
npm's [trusted publishing](https://docs.npmjs.com/trusted-publishers): the registry accepts the
job's identity in place of a credential. npm accepts it from GitHub-hosted runners, GitLab.com's
shared runners and CircleCI's cloud.

To set it up, name the workflow or pipeline as each package's trusted publisher on npm, on the
package's settings page or with [`npm trust`](https://docs.npmjs.com/cli/commands/npm-trust/):

```sh
npm trust github @acme/widgets --repo acme/widgets --file release.yml --allow-publish
```

Then give the job its identity. On GitHub, grant the workflow `id-token: write`:

```yaml
# .github/workflows/release.yml
on:
  release:
    types: [published]
permissions:
  contents: read
  id-token: write
jobs:
  publish:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: '24'
      - run: npm install -g @fabr-build/cli
      - run: fabr sync release
```

On GitLab and CircleCI, put an identity token for npm's registry in `NPM_ID_TOKEN`, as for
`npm publish`:

```yaml
# .gitlab-ci.yml
publish:
  id_tokens:
    NPM_ID_TOKEN:
      aud: "npm:registry.npmjs.org"
  script:
    - fabr sync release
```

```yaml
# .circleci/config.yml, in the publishing job's steps
- run: |
    export NPM_ID_TOKEN=$(circleci run oidc get --claims '{"aud": "npm:registry.npmjs.org"}')
    fabr sync release
```

Each publish then asks the registry for a token for that one package. Where the registry refuses
one (no trusted publisher is configured for the package, or the configured one names another
repository or workflow), fabr publishes with the `.npmrc` credential instead, and if that fails
too, the error says why trusted publishing was refused. Where the registry can't be reached, or
the job's identity token can't be had, the package isn't published.

- **A package's first version can't be published this way.** npm configures a trusted publisher
  only for a package that already exists, so publish the first version with a token.
- **npm doesn't accept trusted publishing from self-hosted runners.** Use a token there.
- Outside a job with an identity, fabr publishes with the `.npmrc` credential as usual.

### Provenance

From a GitHub Actions workflow granted `id-token: write`, or a GitLab CI/CD job given an identity
token for Sigstore, each package is published with a signed
[provenance statement](https://docs.npmjs.com/generating-provenance-statements): it says the
package's tarball was built by this workflow run or job, from this repository at this commit. It is
signed with [Sigstore](https://www.sigstore.dev/) and recorded in its public transparency log, and
npm shows it on the package's page.

A package is published with one wherever npm accepts it, which is where:

- the repository is public, and
- the package is public, or is new and published with `access = public` (as `@npm` is).

Elsewhere it is published without one. `fabr sync` says which packages got one, on each one's
line: `✓ Publishing @npm:@acme/widgets:1.4.0 [provenance] (5.3s)`.

Where a package gets one, it must also name its repository,
matching the workflow's, in its `metadata`:

```
js_package @acme/widgets {
  metadata = { repository = https://github.com/acme/widgets; }
}
```

If signing fails, the package isn't published. To publish without provenance where it would apply,
set `provenance = off;` on the registry:

```
npm_repository @npm-unsigned {
  url = https://registry.npmjs.org/;
  access = public;
  provenance = off;
}
```

On GitLab, give the job a token for Sigstore in `SIGSTORE_ID_TOKEN`, beside the one for npm:

```yaml
# .gitlab-ci.yml
publish:
  id_tokens:
    NPM_ID_TOKEN:
      aud: "npm:registry.npmjs.org"
    SIGSTORE_ID_TOKEN:
      aud: "sigstore"
  script:
    - fabr sync release
```

npm doesn't accept provenance from CircleCI.

### Staging

With `staging = on`, each publish is staged, as with
[`npm stage publish`](https://docs.npmjs.com/cli/v11/commands/npm-stage): the registry holds it
until you approve it with `npm stage approve <stage id>` or on npmjs.com. The stage id is shown on
the publish's line, `✓ Publishing @npm:@acme/widgets:1.4.0 [stage 5f2c9a0e-…]`. To stage on
`@npm`, declare it yourself:

```
npm_repository @npm {
  url = ${NPM_REPOSITORY_URL};
  access = public;
  staging = on;
}
```

### Other registries, and private packages

`@npm` publishes to the public npm registry, with public access. To publish somewhere else, or
privately, declare a registry and name it in the entries:

```
npm_repository @internal {
  url = https://npm.example.com/;
  access = private;
}

sync release {
  @internal:@acme/widgets:${VERSION} = @acme/widgets<BUILD_TYPE=release>;
}
```

`access` is `public` or `private`, and `provenance` and `staging` are `on` or `off`. One `sync`
can publish to several registries.

## Not supported

- **Dist-tags.** Every publish becomes `latest`. Publishing a prerelease or a patch to an old
  release line moves `latest` to it.
- **A one-time password from a flag or environment variable.** Use a token that doesn't need one.

## Troubleshooting

| What you see | Cause | What to do |
|---|---|---|
| `publish coordinate '…' must pin an exact version` | A range or a missing version in a `sync` entry | Write an exact version: `@npm:name:1.4.0`. |
| `no version to record for 'x'` | A dependency on a package of the project that this `sync` doesn't publish | Add it to the `sync`, or give it a `version`. |
| `'1.0' is not a valid package version` | A `version` that isn't `major.minor.patch` | Write `1.0.0`. |
| `metadata key 'x' is set by fabr and cannot be overridden` | A generated field in `metadata` | Remove it; set the corresponding property instead. |
| `metadata key 'x' is not carried into a published package` | A checkout-only field in `metadata` | Remove it. |
| `'x' is named in exports, but produces nothing importable in the built package` | An `exports` entry such as a `.d.ts` file | List a source that compiles to JavaScript. |
| `'x' is exported as 'y', which names no module` | A module renamed in `exports` to a name without a module's extension | Keep the extension: `src:x.ts -> y.ts`. |
| `'a' and 'b' are both exported at './x'` | Two `exports` entries whose names give one subpath | Rename one of them. |
| `'x' in exports is the file the package holds at 'a', 'b'` | A renamed entry that `srcs` and `resources` hold at two names | Rename it from the name it has in one of them. |
| `publishing … failed (401)` or `(403)` | No credential for the registry, or one that can't publish this package | Check the `.npmrc` entry and that the environment variable it names is set. |
| `trusted publishing was refused for x` | No trusted publisher is configured for the package, or it names another repository or workflow | Configure the workflow or pipeline as the package's trusted publisher, or give a credential in `.npmrc`. |
| `cannot publish x with provenance: its package.json names no repository` | The package would be published with provenance, which npm accepts only from the repository the package names | Add `repository` to the target's `metadata`, or set `provenance = off;` on the registry. |
| `Fulcio at … failed`, `Rekor at … failed` | Signing the provenance statement failed; the package wasn't published | Run the release again. |
| `none of the job's identity tokens is for '…'` | No token the job was given was issued for that audience | Issue one with the audience the message names. |
| `requires a second factor (2FA), and this run has no terminal` | A token that needs a one-time password, used in CI | Use a token that publishes unattended. |
| `x has no variant for TARGET=…` | The project is built for a platform the `variants` set has no variant for | Add a variant for that platform, or build for one the set has. |
| `x has several variants for TARGET=…` | Two variants both match the platform | Give each variant a configuration no other matches. |
| `'…' publishes the variant set x, so must name it` | A set's `sync` entry whose coordinate names another package | Name the set: `@npm:x:1.0.0 = x;` (on Maven, as the artifact or the classifier). |
| `'…' cannot publish a variant set` | A `variants` entry in a release to a repository that can't publish one | Publish the set to npm or a [Maven repository](/reference/java/publishing/#native-code-for-several-platforms). |
| The published package has `.js.map` files containing sources | The `sync` entry doesn't require a release build | Write `<BUILD_TYPE=release>` on the entry's target. |
