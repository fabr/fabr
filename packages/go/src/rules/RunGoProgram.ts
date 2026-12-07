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

/** The go_program[run] rule: the binary go_program[build] builds, launched directly with the target's `args` and `env`. */

import { BUILD_OVERRIDE, Computable, defineRule, FabrError, FileSet, RunnableFileSet, toEnvironment } from "@fabr-build/core";

/** The `go_program` rule, under `run`. */
export default defineRule({
  requirements(context) {
    return { run: { program: context.getFileSelf(BUILD_OVERRIDE) } };
  },
  evaluateMaterialized(context, { program }) {
    return Computable.forAll([context.getProperty("args"), context.getMap("env").then(toEnvironment)] as const, (args, env) => {
      const binary = FileSet.unionAll(...program);
      const [entry, ...others] = [...binary].map(([name]) => name);
      if (entry === undefined || others.length > 0) {
        throw new FabrError(`internal: ${context.name}'s build did not yield one binary`);
      }
      return RunnableFileSet.forEntry(binary, entry, args?.getValues() ?? []).withEnvironment(env);
    });
  },
});
