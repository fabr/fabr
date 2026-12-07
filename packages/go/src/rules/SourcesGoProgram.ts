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
 * The go_program[sources] rule: the program's module as a source package.
 * Where `srcs` names one module, that module's sources (the program is made
 * from it); where it holds the program's own Go sources, the module of its
 * own the go_module[sources] rule makes of them, named as the program is.
 */

import { RuleImplementation } from "@fabr-build/core";
import { namedModule } from "../MainModule";
import sourcesGoModule from "./SourcesGoModule";

export default {
  requirements: context =>
    namedModule(context).then(module =>
      module === undefined ? sourcesGoModule.requirements!(context) : { build: { extends: module } }
    ),
  evaluate: (context, requirements) =>
    requirements.resolved.entries.has("extends")
      ? requirements.materialize("extends")
      : sourcesGoModule.evaluate(context, requirements),
} satisfies RuleImplementation;
