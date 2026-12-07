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
 * Go's coverage profile (`go test -coverprofile`), converted to the lcov
 * report a measured test run yields: each block's count given to every line
 * it spans, a line's count the greatest of the blocks spanning it, each file
 * named by its source path.
 */

import { FabrError } from "@fabr-build/core";

/**
 * Convert a coverage profile to lcov. `sourcePaths` names each file the
 * profile may name (`<module path>/<file>`) by its source path
 * (`./packages/x/greeting.go`); a file it does not name is left out. Throws
 * where a line is not a profile block.
 */
export function toLcov(profile: string, sourcePaths: ReadonlyMap<string, string>): string {
  const files = new Map<string, Map<number, number>>();
  profile.split("\n").forEach((line, index) => {
    if (line.trim() === "" || line.startsWith("mode:")) {
      return;
    }
    const block = /^(.+):(\d+)\.\d+,(\d+)\.\d+ \d+ (\d+)$/.exec(line);
    if (!block) {
      throw new FabrError(`line ${index + 1} of the coverage profile is not a block: ${line}`);
    }
    const [, file, start, end, count] = block;
    const source = sourcePaths.get(file);
    if (source === undefined) {
      return;
    }
    const lines = files.get(source) ?? new Map<number, number>();
    files.set(source, lines);
    for (let at = Number(start); at <= Number(end); at++) {
      lines.set(at, Math.max(lines.get(at) ?? 0, Number(count)));
    }
  });
  return [...files]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([source, lines]) => {
      const sorted = [...lines].sort(([a], [b]) => a - b);
      return [
        "TN:",
        `SF:${source}`,
        ...sorted.map(([at, count]) => `DA:${at},${count}`),
        `LF:${sorted.length}`,
        `LH:${sorted.filter(([, count]) => count > 0).length}`,
        "end_of_record",
      ].join("\n");
    })
    .map(record => record + "\n")
    .join("");
}
