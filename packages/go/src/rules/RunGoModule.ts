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

/**
 * The go_module[run] rule: the binaries go_module[build] builds, launched
 * directly: each offered by its path (`cmd/stringer`) and by its command name
 * (`stringer`); a module with one main package runs it by default.
 */

import { BUILD_OVERRIDE, defineRule, FabrError, FileSet, IFile, RunnableFileSet, SymlinkFile } from "@fabr-build/core";
import { programName } from "../GoProtocol";

/** The `go_module` rule, under `run`. */
export default defineRule({
  requirements(context) {
    return { run: { binaries: context.getFileSelf(BUILD_OVERRIDE) } };
  },
  evaluateMaterialized(context, { binaries }) {
    const built = FileSet.unionAll(...binaries);
    if (built.isEmpty()) {
      throw new FabrError(`${context.name} cannot be run: it has no main package`);
    }
    /* A command whose name two binaries share is offered by path alone. */
    const byCommand = new Map<string, string[]>();
    for (const [name] of built) {
      const command = programName("", name.replace(/\.exe$/, ""));
      byCommand.set(command, [...(byCommand.get(command) ?? []), name]);
    }
    /* Every binary is a command, the root package's too (named as its file
     * is), so a module with several main packages has no default one. */
    const commands = [...byCommand]
      .filter(([, names]) => names.length === 1)
      .map(([command, [name]]): [string, IFile] => [command, new SymlinkFile(name)]);
    return new RunnableFileSet(built, [], undefined, "", new FileSet(new Map([...built, ...commands])));
  },
});
