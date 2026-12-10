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

import { Reference } from "../core/Reference";
import { Computable } from "../core/Computable";
import { FabrError, RequirementResolutionError, toError } from "../core/Errors";
import { FileSet } from "../core/FileSet";
import { FileSetRef } from "../core/FileSetRef";
import { Materialized, readWhole, SourceRef } from "../core/Namespace";
import { ResolvableRef } from "../core/ResolvableRef";
import { checked, intransitively, materializeLists, MissingEntry, ResolvedLists, resolveListsFor } from "./CollectionPoint";
import { Conflicts } from "../resolver/StrictCollection";
import type { ResolvedCollection } from "../resolver/Types";
import { Builds, PackageFileSet, Dependency, NodeRequirements, ResolvedNode, UsedFor } from "../core/PackageFileSet";
import type { PackageFormat } from "../resolver/PackageFormat";
import { Resolved } from "../core/PackageFileSet";
import type { InternalBuildContext } from "./BuildContext";
import type { TargetContext } from "./TargetContext";
import type { Unbuilt } from "../core/TargetRef";

/**
 * A property's sources, read contained: the collection point materializes them
 * with their projections still pending, for a consumer that places the
 * container and locates within it ({@link FileSetRef.locate}) rather than
 * extracting the files.
 */
export class ContainedSources {
  /** Tells this from the other readings by type: they are the same shape. */
  public readonly read = "contained";
  constructor(public readonly sources: SourceRef[]) {}
}

/**
 * A property's sources, read as packages: a target among them is the package
 * of its name, and a repository's reference a requirement, all resolved
 * together with the target's other packages. Loose files and flags among
 * them are themselves. Where `format` is given, every package among them
 * whose format is known must be in it.
 */
export class PackageSources {
  /** Tells this from the other readings by type. */
  public readonly read = "packages";
  constructor(
    public readonly sources: Array<SourceRef | Unbuilt>,
    public readonly format?: PackageFormat<unknown, unknown>
  ) {}
}

/**
 * A property's sources, read for publishing: as the `files` reading reads
 * them, a target built for its files and nothing joining the target's
 * resolution, except that a package keeps its identity and the edges its own
 * build bound, which a publish writes into the package's manifest. For `sync`
 * alone.
 */
export class SyncSources {
  /** Tells this from the other readings by type. */
  public readonly read = "sync";
  constructor(public readonly sources: SourceRef[]) {}
}

/**
 * The requirement keys the framework reads a meaning from: what a target
 * states under them it passes on, as requirements of whatever requires the
 * target too. Every other key is private to the target's build.
 */
export const DEPENDENCIES_KEY = "dependencies";
/** As {@link DEPENDENCIES_KEY}, for the requirements the package's consumer
 * supplies (its provided requirements). */
export const PROVIDED_KEY = "provided";
/** As {@link PROVIDED_KEY}, for the provided requirements the consumer may
 * leave out: the target is built against them, and a consumer binds each only
 * to what it supplies or its installation already holds. */
export const OPTIONAL_PROVIDED_KEY = "optional_provided";
/** As {@link DEPENDENCIES_KEY}, for the requirements passed on to what a
 * consumer runs with alone (its `run` collection): Maven's `runtime` scope,
 * Gradle's `runtimeOnly`. */
export const RUNTIME_KEY = "runtime";
/** As {@link DEPENDENCIES_KEY}, for the requirements passed on to what a
 * consumer compiles against alone (its `build` collection): Gradle's
 * `compileOnlyApi`. */
export const COMPILE_KEY = "compile";
/**
 * The package the target is made from: resolved on its own, as material and
 * not as a requirement. Where it is exactly one package, the target is a
 * package with that one's version and requirements.
 */
export const EXTENDS_KEY = "extends";
const TRANSITIVE_KEYS: ReadonlySet<string> = new Set([
  DEPENDENCIES_KEY,
  PROVIDED_KEY,
  OPTIONAL_PROVIDED_KEY,
  RUNTIME_KEY,
  COMPILE_KEY,
  EXTENDS_KEY,
]);

/**
 * What a requirement settles to once materialized: one read
 * {@link ContainedSources contained} keeps its projections pending, and every
 * other is plain content.
 */
export type MaterializedRequirements<P> = {
  [K in keyof P]: P[K] extends ContainedSources | Computable<ContainedSources> ? (FileSet | FileSetRef)[] : FileSet[];
};

/** One requirement's sources as its reader returned them: bare, they are read
 * for their files alone. */
export type Read = SourceRef[] | PackageSources | ContainedSources | SyncSources;

/** One requirement as a rule states it: the sources a FILES or PACKAGES
 * property names, as its reader returned them. */
export type RequiredSources = Read | Computable<Read>;

/** What a rule's `requirements` returns: the sources its target requires, by
 * name. A Map where the names are the user's (a `sync`'s coordinates). */
export type Requirements = Record<string, RequiredSources> | ReadonlyMap<string, RequiredSources>;

/**
 * What a rule's `requirements` returns: what its target requires, by name, in
 * two collections, and what resolution needs to know of what it builds. A name
 * is one requirement whichever collection holds it, so the two collections
 * hold different names.
 */
export interface ResolutionSpec<B extends Requirements = Requirements, R extends Requirements = NoRequirements> {
  /** What the target compiles against or otherwise builds with, resolved for
   * `build` (a Maven package's compile scope). */
  readonly build?: B;
  /** What the target installs or runs, resolved for `run` (a Maven package's
   * runtime scope). */
  readonly run?: R;
  /** True where versions that conflict among the requirements do not refuse
   * the target, as for a program's sealed install. */
  readonly permissive?: boolean;
  /** True where the requirements' resolution is intransitive
   * ({@link ResolutionContext.intransitive}). */
  readonly intransitive?: boolean;
  /** True where a requirement's own entry with no answer in the configuration
   * (a target with no rule for its operation, a reference its repository has
   * no entry for, a `NoEntryError`) is left out rather than failing the
   * collection, its failure kept in {@link ResolvedRequirements.missing}.
   * What an entry requires in turn is never left out. */
  readonly skipMissing?: boolean;
  /** What the target builds, where the rule knows. */
  readonly result?: Builds;
  /** The advisories the target's build fixes in the package it is made from,
   * by the ids an advisory database names them by (aliases included), which
   * an audit reports as fixed by the target. */
  readonly fixes?: ReadonlyArray<string>;
}

/** A collection of a {@link ResolutionSpec} that states nothing. */
export type NoRequirements = Record<never, never>;

/** The usages a {@link ResolutionSpec}'s collections are resolved for, by the field holding each. */
const SIDES = ["build", "run"] as const satisfies ReadonlyArray<UsedFor>;

/** @return each requirement `spec` states, by name, with the usage its
 * collection is resolved for. Rejects a name stated in both collections. */
export function specEntries(spec: ResolutionSpec): Array<[string, RequiredSources, UsedFor]> {
  const entries = SIDES.flatMap(side => {
    const requirements = spec[side];
    return requirements === undefined
      ? []
      : requirementEntries(requirements).map(([name, value]): [string, RequiredSources, UsedFor] => [name, value, side]);
  });
  const names = new Set<string>();
  for (const [name] of entries) {
    if (names.has(name)) {
      throw new FabrError(`internal: the requirement '${name}' is stated for both build and run`).withHelp(
        "name the two requirements apart: a name is one requirement whichever collection holds it"
      );
    }
    names.add(name);
  }
  return entries;
}

/** How a requirement's sources are read: for their files alone, as packages,
 * as packages kept in their containers, or for publishing. */
type Reading = "files" | "packages" | "contained" | "sync";

/** One resolved requirement: its sources as the target's collection resolved
 * them, each with the written reference it was resolved for, and how they are
 * finished. */
interface ResolvedRequirement {
  readonly entries: ResolvedLists["lists"][number];
  readonly reading: Reading;
  /** The collection that resolved it: its index among the requirements'
   * parts. */
  readonly part: number;
}

/** A target's requirements, resolved, by name in the order stated. */
export class ResolvedRequirements implements NodeRequirements {
  /** Each requirement's resolved sources, each with the written reference it
   * was resolved for: none for content in hand. */
  public readonly entries: ReadonlyMap<string, ResolvedLists["lists"][number]>;
  /** The versions that conflict in the collections the requirements were
   * resolved in. */
  public readonly conflicts: Conflicts;
  /** The entries left out as having no answer in the configuration
   * ({@link ResolutionSpec.skipMissing}), each with its failure. */
  public readonly missing: ReadonlyArray<MissingEntry>;

  constructor(
    private readonly requirements: ReadonlyMap<string, ResolvedRequirement>,
    /** The collections the requirements were resolved in, each without its lists. */
    private readonly parts: ReadonlyArray<Omit<ResolvedLists, "lists">>,
    /** Whether the requirements are collected {@link ResolutionSpec.permissive permissively}. */
    public readonly permissive: boolean,
    /** What the target builds, as its rule declares it, where it does. */
    public readonly result?: Builds,
    /** The advisories the target's build fixes in the package it is made from, as its rule declares them ({@link ResolutionSpec.fixes}). */
    public readonly fixes: ReadonlyArray<string> = []
  ) {
    this.entries = new Map([...requirements].map(([name, requirement]) => [name, requirement.entries]));
    this.conflicts = Conflicts.union(parts.map(part => part.conflicts));
    /* Each part that left an entry out keeps it: one per reference. */
    this.missing = [...new Map(parts.flatMap(part => part.missing).map(entry => [entry.reference, entry])).values()];
  }

  /** Make the requirements of one unnamed list: what a name denotes, resolved
   * as one collection, `collection`. */
  public static of(
    entries: ResolvedLists["lists"][number],
    conflicts: Conflicts,
    collection: ResolvedCollection
  ): ResolvedRequirements {
    return new ResolvedRequirements(
      new Map([["", { entries, reading: "packages", part: 0 }]]),
      [{ conflicts, conflictsAmong: () => Computable.resolve(conflicts), collection, missing: [] }],
      false
    );
  }

  /** The sources of the one unnamed requirement, where the requirements are
   * what a name denotes ({@link of}). */
  public get denoted(): ReadonlyArray<Resolved> {
    return this.getSources("");
  }

  /** Get the sources of the requirement `name`: an empty list where it is not one of these. */
  public getSources(name: string): Resolved[] {
    return (this.entries.get(name) ?? []).map(({ source }) => source);
  }

  /** Get the collection the requirement `name` was resolved in. */
  public collectionOf(name: string): ResolvedCollection {
    const entry = this.requirements.get(name);
    if (entry === undefined) {
      throw new FabrError(`internal: '${name}' is not one of the requirements`);
    }
    return this.parts[entry.part].collection;
  }

  /** Check that the target may be built with what the collection resolved:
   * rejects where it collects strictly and versions conflict. */
  public check(): Computable<void> {
    return checked(this.conflicts, this.permissive);
  }

  /** Narrow to the requirements `names`. Throws where one is not among them. */
  public only(...names: string[]): ResolvedRequirements {
    const kept = names.map((name): [string, ResolvedRequirement] => {
      const entry = this.requirements.get(name);
      if (entry === undefined) {
        throw new FabrError(`'${name}' is not one of the rule's requirements`);
      }
      return [name, entry];
    });
    return new ResolvedRequirements(new Map(kept), this.parts, this.permissive, this.result, this.fixes);
  }

  /**
   * Get the requirements of the target `target` among these: each one named
   * `<target>.<name>`, renamed `<name>`. The result is collected strictly
   * unless `permissive`, declares `result` and `fixes` as a
   * {@link ResolutionSpec} does, and has as its conflicts only those among
   * its own sources, in each collection that resolved them.
   */
  public ofTarget(
    target: string,
    { permissive, result, fixes }: Pick<ResolutionSpec, "permissive" | "result" | "fixes">
  ): Computable<ResolvedRequirements> {
    const kept = [...this.requirements]
      .filter(([name]) => name.startsWith(`${target}.`))
      .map(([name, entry]): [string, ResolvedRequirement] => [name.substring(target.length + 1), entry]);
    return Computable.forAll(
      this.parts.map((part, index) =>
        part.conflictsAmong(kept.flatMap(([, entry]) => (entry.part === index ? entry.entries.map(({ source }) => source) : [])))
      ),
      (...conflicts: Conflicts[]) =>
        new ResolvedRequirements(
          new Map(kept),
          this.parts.map((part, index) => ({
            conflicts: conflicts[index],
            conflictsAmong: part.conflictsAmong,
            collection: part.collection,
            missing: part.missing,
          })),
          permissive === true,
          result,
          fixes
        )
    );
  }

  /** Materialize every requirement into what a rule reads, each source
   * with the reference it was resolved for. With `describe`, a
   * package a target builds is its description where its rule describes it.
   * Does not apply {@link check}. */
  public materialize(config: InternalBuildContext, describe = false): Computable<Map<string, Collected>> {
    const names = [...this.requirements.keys()];
    const requirements = [...this.requirements.values()];
    return materializeLists(
      config,
      requirements.map(({ entries }) => entries),
      describe
    ).then(lists =>
      Computable.forAll(
        lists.map((list, index) => finish(config, list, requirements[index].reading)),
        (...finished: Collected[]) => new Map(finished.map((collected, index) => [names[index], collected]))
      )
    );
  }
}

/** One requirement as a rule reads it: its content, each piece with the
 * written reference it was resolved for. */
export type Collected = Array<{ readonly source: CollectedSource; readonly reference?: Reference }>;

/** Finish one materialized requirement: apply its pending projections unless
 * it is read contained, and keep the content. Read for files, a package is
 * its files. */
function finish(
  config: InternalBuildContext,
  kept: ReadonlyArray<{ readonly source: Materialized; readonly reference?: Reference }>,
  reading: Reading
): Computable<Collected> {
  const settled: Computable<ReadonlyArray<unknown>> = (
    reading === "contained"
      ? Computable.resolve(kept.map(({ source }) => source))
      : config.applyProjections(kept.map(({ source }) => source))
  ).then(sources => Computable.forAll(sources.map(readWhole), (...whole) => whole));
  return settled.then(sources =>
    sources.flatMap((source, at) =>
      source instanceof FileSet || source instanceof FileSetRef
        ? [
            {
              source: reading === "files" && source instanceof PackageFileSet ? new FileSet(source, source.origin) : source,
              reference: kept[at].reference,
            },
          ]
        : []
    )
  );
}

/** What a requirement's source settles to: content, or a pending projection
 * where it was read contained. */
type CollectedSource = FileSet | FileSetRef;

/*
 * A target's collection point, as the framework runs it. A rule does not call
 * these: it states what its target requires and is handed the result.
 */

/**
 * Resolve the requirements `spec` states for `target`, fetching and building
 * nothing. Each of the spec's collections is resolved as one collection, for
 * its usage: every reference is answered from its repository's joint
 * resolution, and the packages among the collection are bound to one
 * another. Two collections that read exactly the same sources the same way
 * are resolved together, as one where both usages resolve them alike
 * (see resolveListsFor). The versions that conflict are found and kept on
 * the result; whether they refuse the target is decided when the
 * requirements are materialized ({@link ResolvedRequirements.check}).
 *
 * Rejects where a name is stated in both collections, a requirement the
 * target passes on (`dependencies`, `provided`, …) is read for its files, a
 * package is not of the `format` its {@link PackageSources} names, or a
 * reference fails to resolve.
 */
export function resolveRequirements(target: TargetContext, spec: ResolutionSpec): Computable<ResolvedRequirements> {
  let entries: Array<[string, RequiredSources, UsedFor]>;
  try {
    entries = specEntries(spec);
  } catch (err) {
    return Computable.reject(toError(err));
  }
  return Computable.forAll(
    entries.map(([, value]) => (value instanceof Computable ? value : Computable.resolve(value))),
    (...values: Read[]) => {
      const names = entries.map(([name]) => name);
      const lists = values.map((value): Array<SourceRef | Unbuilt> => (Array.isArray(value) ? value : value.sources));
      const readings = values.map((value): Reading => (Array.isArray(value) ? "files" : value.read));
      /* What a target passes on is packages. */
      const misread = names.find(
        (name, index) => TRANSITIVE_KEYS.has(requirementName(name)) && readings[index] === "files" && lists[index].length > 0
      );
      if (misread !== undefined) {
        throw new FabrError(`internal: the rule of '${target.name}' reads its '${misread}' requirement for files`).withHelp(
          "what a target passes on is packages: read it with getPackageProperty"
        );
      }
      /* The requirements of each usage, as one collection; usages whose
       * requirements are the same reads are resolved together, sharing their
       * collection where they resolve it alike. */
      const sides = [...new Set(entries.map(([, , usage]) => usage))].map(usage => ({
        usage,
        at: names.flatMap((_, index) => (entries[index][2] === usage ? [index] : [])),
      }));
      const sameReads = (left: number[], right: number[]): boolean =>
        left.length === right.length &&
        left.every((index, position) => values[index] === values[right[position]] && readings[index] === readings[right[position]]);
      const groups: Array<typeof sides> = [];
      sides.forEach(side => {
        const group = groups.find(([first]) => sameReads(first.at, side.at));
        if (group === undefined) {
          groups.push([side]);
        } else {
          group.push(side);
        }
      });
      return Computable.forAll(
        groups.map(group => {
          const [{ at }] = group;
          return resolveListsFor(
            spec.intransitive === true ? intransitively(target) : target,
            group.map(({ usage }) => usage),
            at.map(index => lists[index]),
            at.map(index => readings[index] !== "contained"),
            at.map(index => requirementName(names[index]) === EXTENDS_KEY),
            at.map(index => (readings[index] === "files" || readings[index] === "sync" ? "files" : undefined)),
            spec.skipMissing === true
          ).then(resolved => group.map(({ at: each }, position) => ({ at: each, resolved: resolved[position] })));
        }),
        (...grouped: Array<Array<{ at: number[]; resolved: ResolvedLists }>>) => grouped.flat()
      ).then((parts: Array<{ at: number[]; resolved: ResolvedLists }>) => {
        const resolvedEntries = new Map<number, ResolvedRequirement>();
        parts.forEach(({ at, resolved }, part) =>
          at.forEach((index, position) => {
            const value = values[index];
            const entry: ResolvedRequirement = {
              entries: resolved.lists[position],
              reading: readings[index],
              part,
            };
            if (value instanceof PackageSources && value.format !== undefined) {
              refuseOtherFormats(target, entry, value.format);
            }
            resolvedEntries.set(index, entry);
          })
        );
        return new ResolvedRequirements(
          new Map(names.map((name, index) => [name, resolvedEntries.get(index)!])),
          parts.map(({ resolved }) => ({
            conflicts: resolved.conflicts,
            conflictsAmong: resolved.conflictsAmong,
            collection: resolved.collection,
            missing: resolved.missing,
          })),
          spec.permissive === true,
          spec.result,
          spec.fixes
        );
      });
    }
  );
}

/** Refuse a package among `entry`'s sources whose format is known and is not `format`, attributed to the reference it was resolved for. */
function refuseOtherFormats(target: TargetContext, { entries }: ResolvedRequirement, format: PackageFormat<unknown, unknown>): void {
  entries.forEach(({ source, reference }) => {
    const found = source instanceof ResolvedNode ? source.format : undefined;
    if (!(source instanceof ResolvedNode) || found === undefined || found === format) {
      return;
    }
    const written =
      reference === undefined
        ? source.packageName
        : reference instanceof ResolvableRef && reference.repositoryName !== undefined
          ? `${reference.repositoryName}:${reference.toString()}`
          : reference.toString();
    const error = new FabrError(`'${written}' is no ${format.name} package`).withHelp(
      `it is a package of ${found.name}, and '${target.name}' takes ${format.name} packages here`
    );
    throw reference === undefined ? error : new RequirementResolutionError([reference], error);
  });
}

/**
 * Get the requirement name `key` stands for: its last part, so that a name a
 * rule qualifies (`classes.extends`) is read as the name it qualifies. Only
 * a plain name is passed on by the target itself.
 */
function requirementName(key: string): string {
  return key.substring(key.lastIndexOf(".") + 1);
}

/**
 * A target's requirements as its rule's `evaluate` receives them: resolved,
 * and given their content when the rule asks. Nothing is fetched or built
 * until it does. `materializeAll`, `materialize` and `packages` materialize
 * each requirement at most once between them, and `describeAll` once of its
 * own. Where the requirements are collected strictly and
 * versions conflict, `materializeAll`, `materialize` and `packages` reject.
 */
export interface Unmaterialized<P> {
  /** Materialize every requirement, and return their content by name. */
  materializeAll(): Computable<MaterializedRequirements<P>>;
  /** Materialize the requirement `name` alone, and return its content. */
  materialize<K extends keyof P & string>(name: K): Computable<MaterializedRequirements<P>[K]>;
  /** Materialize the requirement `name`, read as packages, and return the
   * packages among it, each as a `Dependency` with the reference it was
   * resolved for. Loose files among it are left out. Rejects where a package
   * among it was handed over as content, with no reference. */
  packages<K extends keyof P & string>(name: K): Computable<Array<Dependency<PackageFileSet>>>;
  /** The requirements as resolved, nothing materialized. */
  readonly resolved: ResolvedRequirements;
  /** Materialize every requirement as a description needs it (see
   * context/Description): a package a target builds, where its rule describes
   * it, is its description, a `DescribedPackage`, and not its build. Versions
   * that conflict are described as the resolution selected them, as `fabr deps`
   * shows them: this never rejects for them. */
  describeAll(): Computable<MaterializedRequirements<P>>;
}

/** Make `resolved` what a rule receives: see {@link Unmaterialized}. */
export function unmaterialized(
  config: InternalBuildContext,
  resolved: ResolvedRequirements
): Unmaterialized<Record<string, RequiredSources>> {
  let held: Computable<void> | undefined;
  const check = (): Computable<void> => (held ??= resolved.check());
  /* One memo per requirement, shared by `materializeAll`, `materialize` and
   * `packages`. The names a call finds unmaterialized are materialized
   * together, as one collection. */
  const each = new Map<string, Computable<Collected>>();
  let described: Computable<unknown> | undefined;
  const materialize = (names: string[]): Computable<Collected[]> => {
    const pending = names.filter(name => !each.has(name));
    if (pending.length > 0) {
      const collected = resolved.only(...pending).materialize(config);
      for (const name of pending) {
        each.set(
          name,
          collected.then(lists => lists.get(name) ?? [])
        );
      }
    }
    return Computable.forAll(
      names.map(name => each.get(name)!),
      (...lists: Collected[]) => lists
    );
  };
  return {
    resolved,
    materializeAll: () =>
      check().then(() => {
        const names = [...resolved.entries.keys()];
        return materialize(names).then(lists =>
          Object.assign(Object.create(null), Object.fromEntries(names.map((name, index) => [name, sourcesIn(lists[index])])))
        );
      }) as Computable<MaterializedRequirements<Record<string, RequiredSources>>>,
    materialize: name => check().then(() => materialize([name]).then(([list]) => sourcesIn(list))) as Computable<FileSet[]>,
    packages: name => check().then(() => materialize([name]).then(([list]) => packageEdges(name, list))),
    describeAll: () =>
      (described ??= resolved
        .materialize(config, true)
        .then(lists =>
          Object.assign(
            Object.create(null),
            Object.fromEntries([...resolved.entries.keys()].map(name => [name, sourcesIn(lists.get(name) ?? [])]))
          )
        )) as Computable<MaterializedRequirements<Record<string, RequiredSources>>>,
  };
}

/** List the packages among a collected requirement, each as a `Dependency`
 * with the reference it was resolved for. Throws for a package with no
 * reference (one a sub-target was handed as content): read such a
 * requirement with `materialize`. */
function packageEdges(name: string, collected: Collected): Array<Dependency<PackageFileSet>> {
  return collected.flatMap(({ source, reference }): Array<Dependency<PackageFileSet>> => {
    if (!(source instanceof PackageFileSet)) {
      return [];
    }
    if (reference === undefined) {
      throw new FabrError(
        `'${source.packageId}' among '${name}' was handed over as a package, not resolved for a reference, so it is no edge`
      ).withHelp(`read '${name}' materialized where its packages were given rather than written`);
    }
    return [{ reference, package: source }];
  });
}

/** @return the content of a collected requirement, without the references. */
function sourcesIn(collected: Collected): CollectedSource[] {
  return collected.map(({ source }) => source);
}

/** List a rule's requirements as pairs of name and sources, in the order written. */
function requirementEntries(requirements: Requirements): Array<[string, RequiredSources]> {
  return requirements instanceof Map ? [...requirements] : Object.entries(requirements);
}
