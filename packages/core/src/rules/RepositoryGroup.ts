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

import { Computable } from "../core/Computable";
import { FabrError } from "../core/Errors";
import { Name } from "../core/Name";
import { PackageFileSet, ResolvedNode, UsedFor } from "../core/PackageFileSet";
import { isRepository, Namespace, SourceRef } from "../core/Namespace";
import { isRepositoryReader, RepositoryReader } from "../core/RepositoryReader";
import { RepositoryPublishRef } from "../core/RepositoryWriter";
import { ResolvableRef } from "../core/ResolvableRef";
import { TargetContext } from "../context/index";
import { Requirement, Selected } from "../resolver/Types";
import { PackageFormat } from "../resolver/PackageFormat";
import { vendPackageRef, versionChildren, getTargetRef, resolveSelection } from "../resolver/PackageResolver";
import { contentPackageMember } from "./ContentPackage";
import { IncompleteRef } from "../core/IncompleteRef";
import { NamespaceRef } from "../core/NamespaceRef";
import type { Reference } from "../core/Reference";
import { TargetRef } from "../core/TargetRef";
import { RepositoryImplementation, RepositoryRegistration } from "./Types";
import type { SyntheticTarget } from "../context/TargetContext";

/**
 * A parsed route key: a literal package name, matched against a name's leading
 * components (bounded by `/` or `:`, as in references), its last component
 * optionally a prefix (`@fortawesome/*`, `@acme/legacy-*`). A key matches only
 * as many components as it has, so a version or projection after the package
 * name plays no part.
 */
export interface RouteKey {
  /** The literal text of each claimed component; for a prefix key the last
   * entry is the prefix within its component ("" for the bare catch-all). */
  readonly components: string[];
  /** True where the last component matches as a prefix, not exactly. */
  readonly prefix: boolean;
}

/** One route: names matching `key` are served by `member`. */
export interface Route<V, C> {
  readonly key: RouteKey;
  readonly member: RepositoryReader<V, C>;
}

/** @return the canonical text of a route key (`@fortawesome/*`, `lodash`, `*`). */
export function routeKeyText(key: RouteKey): string {
  return key.components.join("/") + (key.prefix ? "*" : "");
}

/** @return a key's total literal length, the measure of how specific it is. */
function literalLength(key: RouteKey): number {
  return key.components.join("/").length;
}

/** @return true if `a` is the more specific of two keys that match one name,
 * otherwise false: the longer literal is, and of equal literals an exact key is
 * over a prefix one (`foo` over `foo*`). Two distinct canonical keys are never
 * equally specific. */
function moreSpecific(a: RouteKey, b: RouteKey): boolean {
  const byLength = literalLength(a) - literalLength(b);
  return byLength !== 0 ? byLength > 0 : !a.prefix && b.prefix;
}

/**
 * Parse a route key, its variables already substituted: a literal name, or a
 * literal with one trailing `*`.
 * @return the key, or an error message, for the caller to position at the
 * route, for any other pattern (`?`, a character class, an extglob, an interior
 * or doubled `*`) or an empty component.
 */
export function parseRouteKey(text: string): RouteKey | { error: string } {
  const prefix = text.endsWith("*");
  const literal = prefix ? text.slice(0, -1) : text;
  const bad = literal.match(/[*?[\]()]/);
  if (bad) {
    return {
      error:
        bad[0] === "*"
          ? `route key '${text}' may only use '*' as its final character (a literal name prefix)`
          : `route key '${text}' is not a literal name prefix ('${bad[0]}' is a pattern character; routes are a literal, optionally ending in '*')`,
    };
  }
  const components = literal === "" ? [""] : splitComponents(literal);
  if (components.some((component, index) => component === "" && index < components.length - 1)) {
    return { error: `route key '${text}' has an empty name component` };
  }
  return { components, prefix };
}

/** Split a name into components at each `/` and `:`, as reference names are split. */
function splitComponents(text: string): string[] {
  return text.split(/[/:]/);
}

/** @return true if `key` claims `parts` (see {@link RouteKey}), otherwise false. */
function routeMatches(key: RouteKey, parts: string[]): boolean {
  const depth = key.components.length;
  if (depth > parts.length) {
    return false;
  }
  for (let i = 0; i < depth - 1; i++) {
    if (key.components[i] !== parts[i]) {
      return false;
    }
  }
  const last = key.components[depth - 1];
  return key.prefix ? parts[depth - 1].startsWith(last) : parts[depth - 1] === last;
}

/**
 * Find the route serving `name`, a package name or a written reference or
 * coordinate: the most specific matching key ({@link moreSpecific}), whatever
 * the declaration order.
 * @return the route, or undefined where no key matches.
 */
export function bestRoute<R extends { key: RouteKey }>(routes: readonly R[], name: string): R | undefined {
  const parts = splitComponents(name);
  let best: R | undefined;
  for (const route of routes) {
    if (routeMatches(route.key, parts) && (!best || moreSpecific(route.key, best.key))) {
      best = route;
    }
  }
  return best;
}

/**
 * The repository a `repository_group` declares: a reader made of other
 * readers. Each per-package read is passed to the member the package's name
 * routes to ({@link bestRoute}). References written against the group are
 * resolved with the group as their reader, so every requirement in their
 * closure is answered through the routes too.
 *
 * A read of a name no route matches rejects, the routes listed in the
 * message. Keep the list in the message, not in help: a MetadataFetchError
 * wrapping it keeps only the cause's message.
 */
export class RepositoryGroup<V, C> implements Namespace, RepositoryReader<V, C> {
  constructor(
    private readonly context: TargetContext,
    /** The format every member shares: one instance, checked when the group is made. */
    public readonly format: PackageFormat<V, C>,
    private readonly routes: Route<V, C>[]
  ) {}

  /** The group's declared name (`@deps`), which the packages it answers with are named under. */
  public get name(): string {
    return this.context.name;
  }

  /** The group's declared name, for messages. */
  private get groupName(): string {
    return this.context.name;
  }

  /** Look up `name`: a reference addressed to the group, so a consumer
   * resolves every reference to the group together; under `run`, a reference
   * to the target of the version it names ({@link getTarget}). */
  public lookup(name: Name): ResolvableRef | IncompleteRef | TargetRef {
    const vended = vendPackageRef(this, this.format, name);
    return this.operation === "run"
      ? getTargetRef(vended, identity =>
          this.context.getTargetRef(`${this.groupName}:${identity}`, () =>
            Computable.resolve(identity).then(written => this.getTarget(written))
          )
        )
      : vended;
  }

  /** Get the target the version `name` is, named under the group, as
   * {@link targetMember} makes it. Throws where no member makes one. */
  public getTarget(name: string): SyntheticTarget {
    const member = this.targetMember(this.format.splitReference(Name.fromLiteral(name)).name);
    const target = member?.getTarget?.(name);
    if (target === undefined) {
      throw new FabrError(`${this.groupName} has no member that runs '${name}'`);
    }
    return { ...target, name: `${this.groupName}:${name}` };
  }

  /** List a package's versions as the member it routes to lists them, each
   *  version's reference addressed to the group. Rejects for the whole group,
   *  and where no route serves the package. */
  public children(namespace: string): Computable<Map<string, Reference>> {
    if (namespace === "") {
      return Computable.reject(
        new FabrError(`${this.groupName} cannot list every package it serves`).withHelp(
          `name a package to list its versions, as in '${this.groupName}:<package>'`
        )
      );
    }
    const member = this.routed(namespace);
    if (member instanceof Error) {
      return Computable.reject(member);
    }
    const listing = (member as Partial<Namespace>).children;
    if (listing === undefined) {
      return versionChildren(this, this.format, namespace, member.availableVersions?.(namespace) ?? Computable.resolve(undefined));
    }
    return listing
      .call(member, namespace, `${this.groupName}:${namespace}`)
      .then(
        children =>
          new Map(
            [...children].map(([name, child]): [string, Reference] => [
              name,
              child instanceof ResolvableRef
                ? new ResolvableRef(this, { name: child.name, versionConstraint: child.versionConstraint })
                : child,
            ])
          )
      );
  }

  /**
   * Vend the publish reference of the member `name` routes to, which validates
   * the address: the reference is addressed to that member, not the group.
   * Throws where no route serves the coordinate, or it routes to a content
   * route.
   */
  public getRepositoryPublishRef(name: Name): RepositoryPublishRef {
    const member = this.memberFor(name.getLiteralPathPrefix());
    if (!member) {
      throw new FabrError(`${this.groupName} has no route serving publish coordinate '${name.toDisplayString()}'`).withHelp(
        `its routes are: ${this.routes.map(route => routeKeyText(route.key)).join(", ")}`
      );
    }
    const destination = member as Partial<Namespace>;
    if (destination.getRepositoryPublishRef === undefined) {
      throw new FabrError(
        `publish coordinate '${name.toDisplayString()}' routes to a member of ${this.groupName} that is not a publish destination`
      ).withHelp("a content route serves declared files and cannot be published to — route the name to a repository to publish it");
    }
    return destination.getRepositoryPublishRef(name);
  }

  /** The route table as text, each key with its member's identity: the group's identity for a resolution memo. */
  public get identity(): string {
    return this.routes.map(route => `${routeKeyText(route.key)}=${route.member.identity}`).join(" ");
  }

  /** Find the reader serving `pkg`, undefined when no route claims it. */
  private memberFor(pkg: string): RepositoryReader<V, C> | undefined {
    return bestRoute(this.routes, pkg)?.member;
  }

  /** Find the reader serving `pkg`, or make the error for a name no route serves, listing the routes. */
  private routed(pkg: string): RepositoryReader<V, C> | Error {
    const member = this.memberFor(pkg);
    if (member) {
      return member;
    }
    return new FabrError(
      `${this.groupName} has no route serving '${pkg}' (its routes are: ${this.routes
        .map(route => routeKeyText(route.key))
        .join(", ")})`
    );
  }

  public getRequirements(pkg: string, version: V, usage?: UsedFor): Computable<Requirement[]> {
    const member = this.routed(pkg);
    return member instanceof Error ? Computable.reject(member) : member.getRequirements(pkg, version, usage);
  }

  public lowestAvailable(pkg: string, constraint: string): Computable<V | undefined> {
    const member = this.memberFor(pkg);
    return member?.lowestAvailable ? member.lowestAvailable(pkg, constraint) : Computable.resolve(undefined);
  }

  public availableVersions(pkg: string): Computable<V[] | undefined> {
    const member = this.memberFor(pkg);
    return member?.availableVersions ? member.availableVersions(pkg) : Computable.resolve(undefined);
  }

  /** Resolve what `selection` is under this group's operation as the member
   * its name routes to resolves it. Rejects where no route serves it. */
  public resolve(selection: ResolvedNode): Computable<ResolvedNode> {
    const member = this.routed(selection.content.selection?.name ?? selection.packageName);
    return member instanceof Error ? Computable.reject(member) : resolveSelection(member, selection);
  }

  /** Find the member that makes the target of a version of `pkg`: the one its
   * name routes to where it makes one, else (a content route) the first
   * member that does. */
  private targetMember(pkg: string): RepositoryReader<V, C> | undefined {
    const routed = this.memberFor(pkg);
    return routed?.getTarget !== undefined ? routed : this.routes.find(route => route.member.getTarget !== undefined)?.member;
  }

  /** The operation of this group's configuration, which its members are made in too. */
  public get operation(): string {
    return this.context.operation;
  }

  /** @return the members' distinct environment keys, joined. */
  public environmentKey(usage: UsedFor): Computable<string> {
    return Computable.forAll(
      this.routes.map(route => route.member.environmentKey(usage)),
      (...keys: string[]) => [...new Set(keys)].join(",")
    );
  }

  /** Check `selections` with each member's `validateSelections`, over the
   * selections whose names route to it. */
  public validateSelections(selections: Selected<V>[]): Computable<void> {
    const slices = new Map<RepositoryReader<V, C>, Selected<V>[]>();
    for (const sel of selections) {
      const member = this.routed(sel.publishedName ?? sel.name);
      if (member instanceof Error) {
        /* Every selection was read through a route; reached only if a cached
         * resolution outlived a change to the routes. */
        return Computable.reject(member);
      }
      slices.set(member, [...(slices.get(member) ?? []), sel]);
    }
    return Computable.forAll(
      [...slices].map(([member, sliced]) => member.validateSelections?.(sliced) ?? Computable.resolve(undefined)),
      () => undefined
    );
  }

  public fetch(pkg: string, version: V): Computable<PackageFileSet> {
    const member = this.routed(pkg);
    return member instanceof Error ? Computable.reject(member) : member.fetch(pkg, version);
  }
}

/**
 * Make the repository a `repository_group` declares: one ecosystem's packages,
 * served by several readers. Each property of the declaration is a route, a
 * literal package-name prefix mapped to a reader, and references written
 * against the group resolve together, each package's reads answered by the
 * reader its name routes to (the longest literal match; `*`, the empty
 * prefix, matches every name least specifically):
 *
 * ```
 * npm_repository @fa  { url = "https://npm.fontawesome.com/"; }
 * npm_repository @npm { url = ${NPM_REPOSITORY_URL}; }
 *
 * repository_group @deps {
 *     @fortawesome/* = @fa;
 *     *              = @npm;
 * }
 * ```
 *
 * A requirement found in one reader's metadata is answered by whichever
 * reader its name routes to.
 *
 * A route's value may instead be package content (a fetched archive expanded,
 * a local directory): the one package the key names, read from the manifest
 * in it ({@link contentPackageMember}; `amperize = @dl:amperize.tgz:*:**;`).
 * Its key must be a literal name. Content routes take the group's format from
 * its reader routes, so a group needs at least one.
 *
 * No property name is reserved (a route may be named `default`). A name no
 * route matches is served by no member; a group without a `*` route serves
 * only the names its routes match.
 *
 * Rejects where a key is malformed, two keys are the same once parsed (`a:b`
 * and `a/b`), a route's value is neither one reader nor one package's
 * content, a reader is another group, or readers' formats differ.
 */
function createRepositoryGroup(context: TargetContext): Computable<Namespace> {
  const groupName = context.name;
  /* Routes are the properties the targetdef does not declare, each key
   * substituted (`${SCOPE}/* = @fa;`) and its value read under the property
   * name as written. Validate only inside the forAll callback: a provider is
   * called synchronously, so a failure must reject the Computable, not throw
   * past it. */
  return context.getWildcardProperties().then(members =>
    Computable.forAll(
      members.map(member => context.getFileProperty(member.decl.name.toBaseString())),
      (...values) => {
        const routes = members.map(member => {
          const text = member.key.toGlobString();
          const key = parseRouteKey(text);
          if ("error" in key) {
            throw new FabrError(`route '${member.decl.name.toBaseString()}' in ${groupName}: ${key.error}`).withHelp(
              "a route key is a literal package name (`lodash`), a literal with a trailing '*' (`@fortawesome/*`, `acme-*`), " +
                "or the catch-all `*`"
            );
          }
          return { name: member.decl.name.toBaseString(), key };
        });
        if (routes.length === 0) {
          throw new FabrError(`${groupName} declares no routes`).withHelp(
            "declare at least one route (`<name-prefix> = <repository>;`), e.g. `* = @npm;`"
          );
        }
        /* Two keys written differently may parse to one (`a:b` and `a/b`),
         * which the check for duplicate properties does not see. */
        const canonical = new Map<string, string>();
        for (const route of routes) {
          const text = routeKeyText(route.key);
          const existing = canonical.get(text);
          if (existing !== undefined) {
            throw new FabrError(`routes '${existing}' and '${route.name}' in ${groupName} are the same key ('${text}')`).withHelp(
              "':' and '/' are equivalent name-component separators in a route key — remove one of the two routes"
            );
          }
          canonical.set(text, route.name);
        }
        const classified = routes.map((route, index) => routeValue(groupName, route.name, values[index]));
        /* Every reader route must hold the same format object (one per
         * ecosystem). Content routes take theirs from the first reader
         * route. */
        const anchor = classified.findIndex(value => "reader" in value);
        if (anchor === -1) {
          throw new FabrError(
            `${groupName} has no repository route — content routes borrow their package ecosystem from one`
          ).withHelp("declare at least one route naming a repository (e.g. `* = @npm;`) alongside the content routes");
        }
        const format = (classified[anchor] as ReaderRoute).reader.format;
        const foreign = classified.findIndex(value => "reader" in value && value.reader.format !== format);
        if (foreign > anchor) {
          throw new FabrError(
            `route '${routes[foreign].name}' in ${groupName} names a repository speaking a different package format than ` +
              `route '${routes[anchor].name}'`
          ).withHelp("one group resolves one ecosystem's names jointly — declare a separate group (or repository) per ecosystem");
        }
        const table: Route<unknown, unknown>[] = routes.map((route, index) => {
          const value = classified[index];
          if ("reader" in value) {
            return { key: route.key, member: value.reader };
          }
          /* A content route serves the one package its key names: refuse a prefix key. */
          if (route.key.prefix) {
            throw new FabrError(`route '${route.name}' in ${groupName} maps a name prefix to package content`).withHelp(
              "a content route serves exactly one package, so its key must be the package's literal name (`amperize = ./vendor/amperize;`)"
            );
          }
          return { key: route.key, member: contentPackageMember(format, context, routeKeyText(route.key), value.content) };
        });
        return new RepositoryGroup(context, format, table);
      }
    )
  );
}

/** A reader route's member, classified by {@link routeValue}. */
interface ReaderRoute {
  readonly reader: RepositoryReader<unknown, unknown>;
}

/** A content route's declared source, classified by {@link routeValue}. */
interface ContentRoute {
  readonly content: SourceRef;
}

/**
 * Classify one route's value. A value naming a repository is a reader route:
 * it must name exactly one repository, a {@link RepositoryReader} (an
 * `npm_repository`), not a group. A value naming none is a content route: it
 * must be one source, the content of the package the key names
 * (`amperize = @dl:amperize.tgz:*:**;`, or a local directory). Throws for
 * anything else, a namespace of a repository included.
 */
function routeValue(groupName: string, routeName: string, sources: readonly SourceRef[]): ReaderRoute | ContentRoute {
  const within = sources.find((source): source is IncompleteRef => source instanceof IncompleteRef);
  if (within !== undefined) {
    throw new FabrError(
      `route '${routeName}' in ${groupName} names a namespace of a repository ('${within.toString()}'), not a repository`
    ).withHelp(
      "a route's value is a reference to a declared repository, e.g. `@fortawesome/* = @fa;`: the key selects the package names"
    );
  }
  const named = sources.filter((source): source is NamespaceRef => source instanceof NamespaceRef);
  const holding = named.find(source => !isRepository(source.namespace));
  if (holding !== undefined) {
    throw new FabrError(`route '${routeName}' in ${groupName} names a namespace ('${holding.toString()}'), not a repository`).withHelp(
      `name one of its repositories, as in '${holding.toString()}:<name>'`
    );
  }
  const repositories = named.map(source => source.namespace);
  if (repositories.length === 0) {
    if (sources.length !== 1) {
      throw new FabrError(
        `route '${routeName}' in ${groupName} must name a repository or one package's content` +
          (sources.length === 0 ? " (its value resolves to nothing)" : ` (its value resolves to ${sources.length} sources)`)
      ).withHelp(
        "a route's value is a reference to a declared repository (`@fortawesome/* = @fa;`) or the content of the one package " +
          "the key names (`amperize = @dl:amperize.tgz:*:**;`)"
      );
    }
    return { content: sources[0] };
  }
  if (repositories.length > 1 || sources.length !== 1) {
    throw new FabrError(
      `route '${routeName}' in ${groupName} must name exactly one repository` +
        (repositories.length > 1 ? ` (it names ${repositories.length})` : " (its value carries more than the repository)")
    ).withHelp("a route's value is a reference to a declared repository, e.g. `@fortawesome/* = @fa;`");
  }
  const member = repositories[0];
  if (!isRepositoryReader(member) || member instanceof RepositoryGroup) {
    throw new FabrError(
      `route '${routeName}' in ${groupName} does not name a repository that resolves versions` +
        (member instanceof RepositoryGroup ? " (it names another repository group)" : "")
    ).withHelp(
      member instanceof RepositoryGroup
        ? "routes name repositories directly (an npm_repository), never another group — flatten the routes into one group"
        : "a route's value must be a repository declaration such as an npm_repository (a fetch or catalog repository does not resolve package names)"
    );
  }
  return { reader: member };
}

export const repositoryGroupRegistration: RepositoryRegistration = { type: "repository_group", provider: createRepositoryGroup };

/** The implementation STD.fabr's `repository` declaration names. */
export default { provider: createRepositoryGroup } satisfies RepositoryImplementation;
