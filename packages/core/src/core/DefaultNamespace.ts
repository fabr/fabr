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

import { andThen, Computable } from "./Computable";
import { FabrError, NoEntryError } from "./Errors";
import { Name, NAME_LEVEL_SEPARATOR, NameBuilder } from "./Name";
import { matchAt } from "./Namespace";
import type { INamespaceMatch, Namespace } from "./Namespace";
import { IncompleteRef } from "./IncompleteRef";
import { childPath, NamespaceRef } from "./NamespaceRef";
import type { Reference } from "./Reference";
import { TargetRef } from "./TargetRef";
import { descentPrefixes } from "../support/Expand";

/**
 * A namespace that holds a set of names (a `sync` release's members, a
 * catalog's, a `fabr_home` scope's packages, a namespace of the project's
 * targets), answering a name by matching it against them: a subclass says
 * what each name is ({@link lookup}) and, where it can, which names there are
 * ({@link getNames}).
 *
 * A literal name, or one whose first component is literal, is looked up
 * directly, its shortest prefix ending at a `:` or `/` that is an entry first,
 * with nothing listed: the rest of the name goes on in that entry. A pattern
 * is matched across the names as {@link findWithDescent} matches one across a
 * directory, with each entry in the place of a file and a namespace among them
 * in the place of an archive (see {@link matchEntries}).
 */
export abstract class DefaultNamespace implements Namespace {
  /**
   * Look up the entry named exactly `name`, or undefined where no entry has
   * that name. Rejects where looking it up failed.
   */
  protected abstract lookup(name: string): Reference | undefined | Computable<Reference | undefined>;

  /**
   * Get the names of the entries under `within` (empty for the whole
   * namespace), each as it lies under `within`, in the order {@link list}
   * lists them, or undefined where they cannot be listed. Rejects, with why,
   * where `within` cannot be listed here.
   */
  protected getNames(_within: string): string[] | Computable<string[]> | undefined {
    return undefined;
  }

  /** What an entry names, where it is not resolved, so a marker on a name it answers whole is refused (see {@link matchAt}); undefined where a marker is taken. */
  protected readonly unmarked?: string;

  /** Make the error for the literal name `name` that names no entry. */
  protected unknownName(name: Name): Error {
    return new FabrError(`'${name.toDisplayString()}' names nothing here`);
  }

  public getPrefixMatches(name: Name): INamespaceMatch[] | Computable<INamespaceMatch[]> {
    return andThen(this.matchLiteral(name), found => {
      if (Array.isArray(found)) {
        return found;
      }
      /* A name ending in a `?` that names no entry is matched as a pattern, and is no name where it matches none. */
      const literal = name.getMarker() === "alternate" && !name.withoutMarker().hasGlob();
      return andThen(this.matchPattern(name, found), matches => {
        if (literal && matches.length === 0) {
          throw new NoEntryError(this.unknownName(name));
        }
        return matches;
      });
    });
  }

  public children(within: string): Computable<Map<string, Reference>> {
    return this.listed(within).then(names =>
      Computable.forAll(
        names.map(key =>
          Computable.resolve(undefined)
            .then(() => this.lookup(under(within, key)))
            .then(entry => [key, entry] as const)
        ),
        (...entries: Array<readonly [string, Reference | undefined]>) =>
          new Map(entries.filter((entry): entry is readonly [string, Reference] => entry[1] !== undefined))
      )
    );
  }

  /**
   * Match `name` at its literal head: the shortest prefix of its literal first
   * part, ending at a `:` or `/` or at the end of a name with no pattern, that
   * names an entry. A prefix naming an incomplete reference into this
   * namespace (a scope) is no entry while more of the name follows: it is
   * where the name goes on, which a pattern after it is listed under. @return
   * the match; or, where the name has a pattern, or ends in a `?`, and no such
   * prefix names an entry, the deepest scope passed (empty where none). Throws
   * a {@link NoEntryError} of {@link unknownName} where the name has no pattern and none does, and
   * as {@link matchAt} does for a marker on an entry that is not resolved
   * ({@link unmarked}).
   */
  private matchLiteral(name: Name): INamespaceMatch[] | string | Computable<INamespaceMatch[] | string> {
    const base = name.withoutMarker();
    const literal = base.getLiteralPrefix();
    const ends = [...literal.matchAll(/[:/]/g)].map(match => match.index).filter(end => end > 0);
    const whole = !base.hasGlob() && base.getSubstitutions().length === 0;
    const candidates = whole ? [...ends, literal.length] : ends;
    const probe = (index: number, scope: string): INamespaceMatch[] | string | Computable<INamespaceMatch[] | string> => {
      if (index === candidates.length) {
        /* A `?` ending a name that names nothing is part of a pattern. */
        if (whole && name.getMarker() !== "alternate") {
          throw new NoEntryError(this.unknownName(name));
        }
        return scope;
      }
      const end = candidates[index];
      const key = literal.substring(0, end);
      return andThen(this.lookup(key), entry => {
        /* A marker marks a target or a package; on a namespace named whole, a `?` or `!` is part of the name, which names no entry. */
        const unmarkable = entry?.namesNamespace() === true && end === literal.length && name.getMarker() !== undefined;
        if (entry === undefined || unmarkable) {
          return probe(index + 1, scope);
        }
        if (entry instanceof IncompleteRef && entry.repository === this && name.substring(end + 1).toBaseString() !== "") {
          return probe(index + 1, key);
        }
        return [matchAt(name, end, entry, this.unmarked)];
      });
    };
    return probe(0, "");
  }

  /**
   * Match the pattern `name` across the names listed under `scope` (empty for
   * the whole namespace): each name is laid out as levels ({@link childPath}),
   * and an entry is looked up only where the pattern after `scope`, or one of
   * its probes ({@link descentPrefixes}, `**` crossing levels), matches its
   * path (see {@link matchEntries}). Results keep `scope` where it was written
   * before a `/`.
   */
  private matchPattern(name: Name, scope: string): Computable<INamespaceMatch[]> {
    const separator = scope === "" ? undefined : name.getLiteralPrefix()[scope.length];
    const kept = separator === "/" ? `${scope.substring(scope.lastIndexOf(":") + 1)}/` : "";
    return this.matchUnder(scope === "" ? name : name.substring(scope.length + 1), scope, "").then(matches =>
      matches.map(match => (match.rest.isEmpty() ? match : { ...match, retainedPrefix: `${kept}${match.retainedPrefix}` }))
    );
  }

  /** Match the pattern `name` across the names listed under `scope`, laid out at `at` (see {@link matchEntries}), each entry matched whole named under `scope`. */
  private matchUnder(name: Name, scope: string, at: string): Computable<INamespaceMatch[]> {
    return this.listed(scope).then(names =>
      matchEntries(
        names.map(key => [key, () => this.lookup(under(scope, key))] as const),
        name,
        at
      ).then(matches => matches.map(match => (match.name === "" ? match : { ...match, name: under(scope, match.name) })))
    );
  }

  /**
   * Match the pattern `name` across the entries of the namespace `entry`,
   * laid out at `at`: by its names where it is a {@link DefaultNamespace}, so
   * only the entries the pattern reaches are looked up, else across what it
   * lists.
   */
  public static matchNested(entry: IncompleteRef | NamespaceRef, name: Name, at: string): Computable<INamespaceMatch[]> {
    const [namespace, scope] = entry instanceof IncompleteRef ? [entry.repository, entry.name] : [entry.namespace, ""];
    if (namespace instanceof DefaultNamespace) {
      return namespace.matchUnder(name, scope, at);
    }
    return entry.children().then(children =>
      matchEntries(
        [...children].map(([key, child]) => [key, () => child as Reference] as const),
        name,
        at
      )
    );
  }

  /** Get the names under `within`, rejecting where they cannot be listed. */
  private listed(within: string): Computable<string[]> {
    return Computable.resolve(undefined)
      .then(() => this.getNames(within))
      .then(names => {
        if (names === undefined) {
          throw new FabrError(`'${within}' is not enumerable: names in it can be looked up, but not listed`);
        }
        return names;
      });
  }
}

/**
 * Match the pattern `name` across `entries`, each a name and a way to look its
 * entry up, laid out at `at`; an entry is looked up only where the pattern, or
 * one of its probes, matches its path:
 *
 * - a pattern with no `**` that matches the path whole answers with the
 *   entry, renamed as the `-> x` on `name` renames its path; a namespace so
 *   matched answers with nothing of the name left but the rename, which it
 *   refuses where it is taken;
 * - a namespace the pattern's leading levels reach is answered, under its
 *   name, with what follows those levels, looked up in it as any rest is;
 *   one a `**` reaches into, with the whole pattern, which the caller
 *   matches across its names in turn, laid out under its path, so `**`
 *   reaches every level;
 * - any other entry it reaches answers with the whole pattern projected over
 *   its files laid out at its path ({@link projectChild}), or, for one that
 *   selects files of its target, at the path that target lies at
 *   ({@link laidOutSelection}).
 */
function matchEntries(
  entries: ReadonlyArray<readonly [string, () => Reference | undefined | Computable<Reference | undefined>]>,
  name: Name,
  at: string
): Computable<INamespaceMatch[]> {
  const whole = name.makeProjector();
  const prefixes = descentPrefixes(name, true);
  const probes = prefixes.map(probe => probe.makeProjector());
  const reaches = (path: string): boolean => whole(path) !== undefined || probes.some(probe => probe(path) !== undefined);
  const crossing = name.components().some(component => component.getGlobUnits().some(unit => unit.includes("**")));
  const rest = Name.fromLiteral("");
  return Computable.forAll(
    entries
      .map(([key, entryOf]) => [key, at === "" ? childPath(key) : `${at}/${childPath(key)}`, entryOf] as const)
      .filter(([, path]) => reaches(path))
      .map(([key, path, entryOf]) =>
        Computable.resolve(undefined)
          .then(entryOf)
          .then((entry): INamespaceMatch[] | Computable<INamespaceMatch[]> => {
            if (entry === undefined) {
              return [];
            }
            /* Matched whole, the name it gives the entry: its path, renamed by a `-> x` on `name` as each match is. */
            const named = crossing ? undefined : whole(path);
            if (entry.namesNamespace()) {
              if (named !== undefined) {
                /* A rename stays on the rest, refused where the namespace is taken. */
                return [{ name: key, retainedPrefix: "", rest: rest.withRenameTo(name.getRenameTo()), ref: entry }];
              }
              if (crossing) {
                /* What is left of a pattern past a `**` is not one pattern: the whole pattern goes on into it. */
                return [{ name: key, retainedPrefix: "", rest: name, ref: entry }];
              }
              /* The pattern's leading levels reached it: what follows them is looked up in it. */
              const reached = prefixes.findIndex((_, at) => probes[at](path) !== undefined);
              const end = prefixes[reached].toUnmaskedString().length;
              const separator = name.toUnmaskedString()[end];
              const leaf = key.substring(key.lastIndexOf(NAME_LEVEL_SEPARATOR) + 1);
              return [{ name: key, retainedPrefix: separator === "/" ? `${leaf}/` : "", rest: name.substring(end + 1), ref: entry }];
            }
            if (named !== undefined) {
              return [
                { name: key, retainedPrefix: "", rest, ref: name.getRenameTo() === undefined ? entry : entry.withRenameTo(named) },
              ];
            }
            if (!(entry instanceof TargetRef)) {
              return [];
            }
            const child = entry.whole ? projectChild(entry, path) : laidOutSelection(entry, path, at);
            return [{ name: "", retainedPrefix: "", rest: name, ref: child }];
          })
      ),
    (...found: INamespaceMatch[][]) => found.flat()
  );
}

/** @return the name of the entry `key` under `within`: `key` itself under the whole namespace. */
function under(within: string, key: string): string {
  return within === "" ? key : `${within}/${key}`;
}

/**
 * Lay `child`'s files out at `path` (a projection renaming each `<file>` to
 * `<path>/<file>`), so a pattern projected over the result selects and names
 * them as it would over one tree of every child's files.
 */
function projectChild(child: TargetRef, path: string): TargetRef {
  const everyFile = new NameBuilder().appendGlobMetachars("**").appendLiteralString("/").appendGlobMetachars("*").name();
  const laidOut = new NameBuilder()
    .appendLiteralString(`${path}/`)
    .appendGlobMetachars("**")
    .appendLiteralString("/")
    .appendGlobMetachars("*")
    .name();
  return child.find(everyFile.withRenameTo(laidOut));
}

/**
 * Lay out `child`, a child that selects files of its target, whose names are
 * as they lie in that target (an S3 object's key, a `fetch` member's path),
 * found at `path`: at the path its target lies at, `path` less the name the
 * child selects, else at `at`, where the namespace listing it lies.
 */
function laidOutSelection(child: TargetRef, path: string, at: string): TargetRef {
  const selected = child.projections.at(-1)?.pattern.getLiteralPrefix();
  const base =
    selected !== undefined && path.endsWith(`/${selected}`) ? path.slice(0, -selected.length - 1) : path === selected ? "" : at;
  return base === "" ? child : projectChild(child, base);
}
