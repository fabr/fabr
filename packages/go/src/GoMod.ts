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
 * go.mod files: read as a published module's metadata (its path, language
 * version and requirements), and written as a module built in the project
 * declares itself and as a build stages its main module.
 */

import { FabrError } from "@fabr-build/core";

/** A requirement a go.mod states: a module path and its minimum version. */
export interface IGoModRequirement {
  readonly path: string;
  readonly version: string;
}

/** A `replace` line: the module `path`, whatever its version, replaced by `by`. */
export interface IGoModReplacement {
  readonly path: string;
  readonly by: IGoModRequirement;
}

/** What fabr reads of a go.mod. */
export interface IGoMod {
  /** The module's path, where the file states one. */
  readonly module?: string;
  /** The language version (`go 1.21`), where the file states one. */
  readonly go?: string;
  readonly require: readonly IGoModRequirement[];
  /** Its `godebug` settings, each `<key>=<value>`, in order: the default
   * `GODEBUG` of a program it is the main module of. */
  readonly godebug: readonly string[];
  /** Its `ignore` paths, in order: the directories `./...` leaves out where
   * it is the main module. */
  readonly ignore: readonly string[];
  /** The directives it holds that Go applies only where the module is the main module, each once, in order. */
  readonly mainModuleOnly: readonly MainModuleDirective[];
}

/**
 * @return true if a go.mod whose `go` line states `go` (undefined where it
 * states none, which Go reads as 1.16) has a pruned module graph, otherwise
 * false: at Go 1.17 or later it lists every module its packages need, and as
 * the main module's it is read no further below the modules each dependency's
 * go.mod lists.
 */
export function prunesModuleGraph(go: string | undefined): boolean {
  const [, major, minor] = /^(\d+)\.(\d+)/.exec(go ?? "")?.map(Number) ?? [];
  return major > 1 || (major === 1 && minor >= 17);
}

/** A directive Go applies only in the main module's go.mod, and ignores in a dependency's. */
export type MainModuleDirective = "replace" | "exclude";

const MAIN_MODULE_ONLY: readonly string[] = ["replace", "exclude"];

/** Split a line into its fields: words, or Go string literals (`"a b"`, `` `a b` ``), less any `//` comment. */
function fieldsOf(line: string, where: string): string[] {
  const fields: string[] = [];
  let i = 0;
  while (i < line.length) {
    const c = line[i];
    if (c === " " || c === "\t" || c === "\r") {
      i++;
    } else if (line.startsWith("//", i)) {
      break;
    } else if (c === '"' || c === "`") {
      const end = c === "`" ? line.indexOf("`", i + 1) : closingQuote(line, i + 1);
      if (end === -1) {
        throw new FabrError(`${where}: unterminated string`);
      }
      const literal = line.substring(i, end + 1);
      fields.push(c === "`" ? literal.slice(1, -1) : (JSON.parse(literal) as string));
      i = end + 1;
    } else {
      let end = i;
      while (end < line.length && !' \t\r"`'.includes(line[end]) && !line.startsWith("//", end)) {
        end++;
      }
      fields.push(line.substring(i, end));
      i = end;
    }
  }
  return fields;
}

/** @return the index of the `"` closing a string that opens before `from`, or -1. */
function closingQuote(line: string, from: number): number {
  for (let i = from; i < line.length; i++) {
    if (line[i] === "\\") {
      i++;
    } else if (line[i] === '"') {
      return i;
    }
  }
  return -1;
}

/**
 * Parse a go.mod's `module`, `go`, `require`, `godebug` and `ignore`
 * directives, in single-line and block form, and note whether it holds
 * `replace` or `exclude`; every other directive is passed over. `what` names the file in errors. Throws
 * where a directive fabr reads is malformed.
 */
export function parseGoMod(text: string, what: string): IGoMod {
  let module: string | undefined;
  let go: string | undefined;
  const require: IGoModRequirement[] = [];
  const godebug: string[] = [];
  const ignore: string[] = [];
  const mainModuleOnly: MainModuleDirective[] = [];
  /* Read one entry of a `require`, `godebug` or `ignore` directive. */
  const entry = (verb: string, fields: string[], where: string): void => {
    if (verb === "require") {
      require.push(requirementOf(fields, where));
    } else if (verb === "godebug") {
      godebug.push(godebugOf(fields, where));
    } else if (verb === "ignore") {
      if (fields.length !== 1) {
        throw new FabrError(`${where}: expected 'ignore <path>'`);
      }
      ignore.push(fields[0]);
    }
  };
  let block: string | undefined;
  const lines = text.split("\n");
  lines.forEach((line, index) => {
    const where = `${what}:${index + 1}`;
    const fields = fieldsOf(line, where);
    if (fields.length === 0) {
      return;
    }
    if (block !== undefined) {
      if (fields.length === 1 && fields[0] === ")") {
        block = undefined;
      } else {
        entry(block, fields, where);
      }
      return;
    }
    const [verb, ...rest] = fields;
    if (MAIN_MODULE_ONLY.includes(verb) && !mainModuleOnly.includes(verb as MainModuleDirective)) {
      mainModuleOnly.push(verb as MainModuleDirective);
    }
    if (rest.length === 1 && rest[0] === "(") {
      block = verb;
      return;
    }
    if (verb === "module") {
      if (rest.length !== 1) {
        throw new FabrError(`${where}: expected 'module <path>'`);
      }
      module = rest[0];
    } else if (verb === "go") {
      if (rest.length !== 1 || !/^\d+(\.\d+)*((rc|beta)\d+)?$/.test(rest[0])) {
        throw new FabrError(`${where}: expected 'go <version>'`);
      }
      go = rest[0];
    } else {
      entry(verb, rest, where);
    }
  });
  if (block !== undefined) {
    throw new FabrError(`${what}: the '${block} (' block is not closed`);
  }
  return {
    ...(module === undefined ? {} : { module }),
    ...(go === undefined ? {} : { go }),
    require,
    godebug,
    ignore,
    mainModuleOnly,
  };
}

/** Read a requirement's fields, `<path> <version>`. */
function requirementOf(fields: string[], where: string): IGoModRequirement {
  if (fields.length !== 2) {
    throw new FabrError(`${where}: expected a requirement, '<module path> <version>'`);
  }
  return { path: fields[0], version: fields[1] };
}

/** Read a `godebug` setting's fields, `<key>=<value>`. */
function godebugOf(fields: string[], where: string): string {
  if (fields.length !== 1 || !/^[^=]+=[^=]*$/.test(fields[0])) {
    throw new FabrError(`${where}: expected a godebug setting, '<key>=<value>'`);
  }
  return fields[0];
}

/** @return `text` as a go.mod writes a module path or version: bare where it can be, else quoted. */
function quoted(text: string): string {
  return /^[^\s"`'()\\]+$/.test(text) && !text.includes("//") ? text : JSON.stringify(text);
}

/** Write a go.mod: its `module`, `go` line where there is one, its
 * requirements, replacements, `godebug` settings and `ignore` paths, each in
 * order. */
export function writeGoMod(mod: {
  module: string;
  go?: string;
  require: readonly IGoModRequirement[];
  replace?: readonly IGoModReplacement[];
  godebug?: readonly string[];
  ignore?: readonly string[];
}): string {
  const lines = [`module ${quoted(mod.module)}`];
  if (mod.go !== undefined) {
    lines.push("", `go ${mod.go}`);
  }
  const block = (verb: string, entries: readonly string[]): void => {
    if (entries.length > 0) {
      lines.push("", `${verb} (`, ...entries.map(entry => `\t${entry}`), ")");
    }
  };
  block(
    "require",
    mod.require.map(({ path, version }) => `${quoted(path)} ${quoted(version)}`)
  );
  block(
    "replace",
    (mod.replace ?? []).map(({ path, by }) => `${quoted(path)} => ${quoted(by.path)} ${quoted(by.version)}`)
  );
  block("godebug", mod.godebug ?? []);
  block("ignore", (mod.ignore ?? []).map(quoted));
  return lines.join("\n") + "\n";
}
