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

import { createHash } from "crypto";
import { FabrError } from "@fabr-build/core";

/**
 * Make Go's `h1:` hash of a file tree (`golang.org/x/mod/sumdb/dirhash`'s
 * Hash1): the SHA-256 of one line per file, `<sha256 hex>  <name>\n`, in byte
 * order of their names, base64-encoded. `files` gives each file's name and
 * the hex SHA-256 of its content; a module's are named `<path>@<version>/<file>`.
 */
export function hash1(files: Iterable<readonly [string, string]>): string {
  const lines = [...files].map(([name, sha256]) => {
    if (name.includes("\n")) {
      throw new FabrError(`'${name}' cannot be hashed: its name holds a newline`);
    }
    return [name, `${sha256}  ${name}\n`] as const;
  });
  lines.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const hash = createHash("sha256");
  for (const [, line] of lines) {
    hash.update(line);
  }
  return `h1:${hash.digest("base64")}`;
}

/** The `h1:` hashes the checksum database records for one module version: its files' and its go.mod's. */
export interface IModuleSums {
  readonly zip: string;
  readonly mod: string;
}

/**
 * Read the hashes of `path`@`version` from the checksum database's answer to
 * `lookup/<path>@<version>`: the `<path> <version> h1:…` and
 * `<path> <version>/go.mod h1:…` lines it begins with. Throws where it states
 * neither.
 */
export function toModuleSums(text: string, path: string, version: string): IModuleSums {
  let zip: string | undefined;
  let mod: string | undefined;
  for (const line of text.split("\n")) {
    const [linePath, lineVersion, sum] = line.split(" ");
    if (linePath !== path || sum === undefined || !sum.startsWith("h1:")) {
      continue;
    }
    if (lineVersion === version) {
      zip = sum;
    } else if (lineVersion === `${version}/go.mod`) {
      mod = sum;
    }
  }
  if (zip === undefined || mod === undefined) {
    throw new FabrError(`expected the hashes of ${path}@${version} and of its go.mod`);
  }
  return { zip, mod };
}
