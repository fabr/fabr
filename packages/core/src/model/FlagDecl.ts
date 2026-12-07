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

import { EMPTY_FILESET } from "../core/FileSet";
import { StringReader } from "../support/StringReader";
import { DeclKind, ITargetDecl, ITargetDefDecl, PropertyType } from "./AST";

/** The type written for a flag declaration (`flag ts/no_strict { provides = …; }`). */
export const FLAG_TYPE = "flag";

/** The virtual file the flag declaration's schema is declared in. */
const FLAG_FILE = "<flag>";

const FLAG_SCHEMA_TEXT = "targetdef flag { provides = FILES; }\n";

/**
 * The schema of a flag declaration: a named switch, not a target. A target
 * turns a flag on by listing it among its sources, and the rules that build
 * the target decide what it means (`dom`, `ts/no_strict`). Looking a flag's
 * name up gives the flag itself (a `Flag`), with the flags its `provides`
 * names; nothing is built.
 */
export const FLAG_TARGETDEF: ITargetDefDecl = {
  kind: DeclKind.TargetDef,
  name: FLAG_TYPE,
  source: { fs: EMPTY_FILESET, file: FLAG_FILE, reader: new StringReader(FLAG_SCHEMA_TEXT) },
  offset: FLAG_SCHEMA_TEXT.indexOf(FLAG_TYPE),
  endOffset: FLAG_SCHEMA_TEXT.indexOf(FLAG_TYPE) + FLAG_TYPE.length,
  properties: new Map([["provides", { type: PropertyType.FileSet, docComment: "Other flags this one turns on." }]]),
  docComment:
    "A named switch. A target turns a flag on by listing it in its `deps`, and the\n" +
    "rules that build the target decide what it means (`dom`, `ts/no_strict`).\n" +
    "Declare your own to give a set of flags one name:\n\n" +
    "    flag legacy_ts { provides = ts/no_strict_null_checks ts/allow_implicit_any; }",
};

/** @return true if `decl` declares a flag, otherwise false. */
export function isFlagDecl(decl: ITargetDecl): boolean {
  return decl.type === FLAG_TYPE;
}

/** @return true if `decl` declares a target, otherwise false: a flag's declaration, written as a target's, declares none. */
export function declaresTarget(decl: { kind: DeclKind } | undefined): decl is ITargetDecl {
  return decl?.kind === DeclKind.Target && !isFlagDecl(decl as ITargetDecl);
}
