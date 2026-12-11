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
 */

/**
 * Fabr's TypeScript driver (`fabr-tsc`), run under node in a `js_compile`
 * build step. It compiles the staged `tsconfig.json`, resolving modules
 * through the step's PnP table, and applies the emit corrections listed in the
 * docs' `reference/js/typescript.md`. Otherwise it behaves as `tsc` does: the
 * same tsconfig, diagnostics and exit codes.
 *
 * Usage: `fabr-tsc [-p <tsconfig>] [driver flags]`, run in the staged
 * workspace as `tsc` would be (see {@link main}). With no `.pnp.data.json`
 * beside the tsconfig it resolves through the filesystem, as `tsc` does.
 *
 * It runs in the build step's process, not in fabr: it `require`s typescript
 * from its own staged install and must not depend on @fabr-build/core at
 * runtime.
 */

import { compileTs6, ITypeScript } from "./Ts6Compile";
import { compileTs7, nativeCompilerOf } from "./Ts7Compile";

/**
 * Compile the project in the current directory (the staged workspace) as `tsc`
 * would, with the `typescript` package this driver is installed with: a
 * TypeScript 7 compiler that drives itself as this driver does
 * ({@link compileTs7}), else a TypeScript 5 or 6 compiler driven through its
 * compiler API ({@link compileTs6}). Return `tsc`'s exit code: 0 with no
 * diagnostics, 1 where there are diagnostics and emit was skipped, 2 where
 * there are diagnostics and output was emitted. Diagnostics are written to
 * stdout, as `tsc` writes them.
 *
 * `argv` holds the arguments after the program name. The project is the one
 * `-p`/`--project` names, else `tsconfig.json`.
 *
 * Driver flags:
 * - `--deps-report <file>`: write what the compile read of its packages and
 *   the dependency edges it used, with the incremental run's telemetry.
 * - `--state-dir <dir>` (needs `--deps-report`) with `--changes <file>`:
 *   compile incrementally, from this driver's memo in `<dir>` and the change
 *   lists, checking and emitting only the files the change reaches (a wave),
 *   then write the new memo to `<dir>`. Where the change reaches no file this
 *   compile checks, nothing is compiled.
 * - `--source-declarations <dir>`: compile a source whose declaration is in
 *   `<dir>` (another compile emitted it) against that declaration, neither
 *   checking nor emitting it.
 * - `--emit-extension .mjs`: rename the `.js` output; needs an ES-module emit.
 * - `--rewrite-imports <file>`: the import rewrite rules, a JSON array of
 *   `{pattern, replacement}`.
 * - `--resources <file>`: the target's own resource names, a JSON array of
 *   rootDir-relative names.
 * - `--source-paths <file>`: name each source map's sources by the references
 *   the file lists.
 *
 * Throws as the compile does.
 */
export function main(argv: string[]): number {
  const compiler = nativeCompilerOf();
  if (compiler !== undefined) {
    return compileTs7(compiler, argv);
  }
  // typescript is fetched by fabr into this step's own install and required at
  // runtime: its types are not available at compile time.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return compileTs6(require("typescript") as ITypeScript, argv);
}
