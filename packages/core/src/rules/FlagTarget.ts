/*
 * Copyright (c) 2022 Nathan Keynes <nkeynes@deadcoderemoval.net>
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

import { Flag } from "../core/Flag";
import { defineRule } from "./Types";

/**
 * The `flag` rule: a flag target builds its Flag, a marker of the target's
 * name among the sources of a property that names it, implying the flags its
 * `provides` names. Nothing is run or cached.
 */
export default defineRule({
  requirements(context) {
    return { build: { provides: context.getFileProperty("provides") }, result: "files" };
  },
  evaluateMaterialized(context, { provides }) {
    return new Flag(
      context.name,
      provides.filter((source): source is Flag => source instanceof Flag)
    );
  },
});
