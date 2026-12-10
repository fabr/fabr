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

import { chainSteps } from "../core/Provenance";
import { Computable } from "../core/Computable";
import {
  ConflictError,
  FabrError,
  IConflictSource,
  MultiError,
  NoEntryError,
  RequirementResolutionError,
  TargetNotPackageError,
  toError,
} from "../core/Errors";
import { FileSetRef } from "../core/FileSetRef";
import { EMPTY_FILESET, FileSet } from "../core/FileSet";
import { materializeEachTarget, materializeTargets, TargetRef, Unbuilt } from "../core/TargetRef";
import { Reference } from "../core/Reference";
import { builtWhole, NamespaceRef, refuseNamespaces } from "../core/NamespaceRef";
import {
  contentOf,
  boundTo,
  Dependency,
  hasProvided,
  providedNames,
  unbound,
  dependencyName,
  equalNodes,
  isPackage,
  describePackages,
  materializePackages,
  Package,
  PackageFileSet,
  PackageGraphBuilder,
  packageNodeSignature,
  reachableNodes,
  ResolvedNode,
  UsedFor,
  isBuild,
  isSelection,
} from "../core/PackageFileSet";
import { isRepositoryReader, RefSource, RepositoryReader } from "../core/RepositoryReader";
import { Materialized, readWhole, SourceRef } from "../core/Namespace";
import { ProjectedPackage, Resolved } from "../core/PackageFileSet";
import { ResolvableRef } from "../core/ResolvableRef";
import { PackageRequest, Pin, ResolutionContext, ResolvedCollection } from "../resolver/Types";
import { Resolution } from "../resolver/PackageResolver";
import { FILES_OPERATION } from "../model/Constraints";
import { Conflicts, findConflicts, NO_CONFLICTS, ResolvedBatch } from "../resolver/StrictCollection";
import { constraintOf } from "../resolver/Requirement";
import type { Requirement } from "../resolver/Types";
import {
  bindBuild,
  Bound,
  instantiatePackage,
  isPlainNode,
  packageClosure,
  requestedConstraint,
  resolveBuilds,
  resolveAlone,
  resolvePackages,
  resolveSelection,
} from "../resolver/PackageResolver";

/**
 * Select the references among `extracted` that ask for files rather than a
 * package: those with a projection, whose consumer extracts the files it
 * selects. Such a reference is no requirement. It joins no resolution, pins
 * nothing and brings no closure (see {@link resolveAlone}). A
 * reference also among `kept`, whose consumer takes the package behind the
 * projection (a runnable's entry, a contained part), stays a package request.
 */
function fileRequests(
  extracted: ReadonlyArray<SourceRef | Unbuilt>,
  kept: ReadonlyArray<SourceRef | Unbuilt> = []
): ReadonlySet<ResolvableRef> {
  const packaged = new Set<SourceRef | Unbuilt>(kept);
  return new Set(
    extracted.filter(
      (source): source is ResolvableRef => source instanceof ResolvableRef && source.projections.length > 0 && !packaged.has(source)
    )
  );
}

/**
 * Select the sources among `instantiated` taken as an instance of a package:
 * the package itself, as material to make another from, rather than a
 * requirement. What an instance requires is not resolved here; it stays on
 * the instance's dependencies, for whatever requires the package made from
 * it.
 *
 * - A reader's reference with no projections joins no resolution and pins
 *   nothing. The reader answers it with the package carrying the
 *   requirements its version declares, as references
 *   ({@link instantiatePackage}).
 * - A package already in hand is taken as it stands, and so is a target's
 *   node (a catalog's member's, its edges bound as the catalog bound them).
 */
function instanceRequests(instantiated: ReadonlyArray<SourceRef | Unbuilt>): ReadonlySet<ResolvableRef | Package> {
  return new Set(
    instantiated.filter(
      (source): source is ResolvableRef | Package =>
        isPackage(source) || (source instanceof ResolvableRef && source.projections.length === 0)
    )
  );
}

/** Get the package a resolved source is, or projects into. */
export function packageIn(source: Resolved | SourceRef | Unbuilt): Package | undefined {
  return isPackage(source)
    ? source
    : source instanceof ProjectedPackage
      ? source.base
      : source instanceof FileSetRef && source.source instanceof PackageFileSet
        ? source.source
        : undefined;
}

/** Replace the package of `source` with `pkg`, or with the files a target
 * built where it built no package. */
function withPackage(source: Resolved | SourceRef | Unbuilt, pkg: FileSet): Materialized;
function withPackage(source: Resolved | SourceRef | Unbuilt, pkg: Package | FileSet): Resolved;
function withPackage(source: Resolved | SourceRef | Unbuilt, pkg: Package | FileSet): Resolved {
  if (source instanceof ProjectedPackage || source instanceof FileSetRef) {
    return pkg instanceof FileSet
      ? new FileSetRef(pkg, source.projections, source.miss)
      : new ProjectedPackage(pkg, source.projections, source.miss);
  }
  return pkg;
}

/** Rethrow `err`, saying what a requirement bound to a target that built no
 * package asked for. */
function withConstraint(err: unknown): never {
  throw err instanceof TargetNotPackageError && isPackage(err.requirer) && err.constraint === undefined
    ? new TargetNotPackageError(
        err.requirer,
        err.dependency,
        requestedConstraint(err.requirer.getDependency(err.dependency.packageName)?.reference)
      )
    : err;
}

/** Get a node's content with each source in it read whole ({@link readWhole}). */
function contentReadWhole(
  content: PackageFileSet | ReadonlyArray<SourceRef | FileSetRef>
): Computable<PackageFileSet | ReadonlyArray<SourceRef | FileSetRef>> {
  return content instanceof PackageFileSet
    ? Computable.resolve(content)
    : Computable.forAll(content.map(readWhole), (...each: Array<SourceRef | FileSetRef>) => each);
}

/** Get what a node's content holds as one set of files. Throws where it holds
 * something that is no set of files (a release's members). */
function asOneSet(content: FileSet | ReadonlyArray<SourceRef | FileSetRef>): FileSet {
  if (content instanceof FileSet) {
    return content;
  }
  if (!content.every((source): source is FileSet => source instanceof FileSet)) {
    throw new FabrError("a selection here reaches something that is no set of files, such as a release's members").withHelp(
      "name what is inside it: a member, and the files of that"
    );
  }
  return FileSet.unionAll(...content);
}

/** List the packages among resolved sources, a pending projection's base included. */
function packagesAmong(sources: ReadonlyArray<Resolved>): Package[] {
  return sources.flatMap(source => packageIn(source) ?? []);
}

/** @return a resolved source that needs nothing fetched or built as content:
 * a projection pending over a package in hand selects from its files. */
function inHand(source: Resolved): Materialized {
  if (source instanceof ProjectedPackage && source.base instanceof PackageFileSet) {
    return withPackage(source, source.base);
  }
  if (source instanceof TargetRef || source instanceof ResolvedNode || source instanceof ProjectedPackage) {
    throw new FabrError("internal: a source that must be fetched or built was taken as content");
  }
  return source;
}

/** @return what `answers` holds for `key`, materialized beside it. */
function answerFor<K, V>(answers: ReadonlyMap<K, V>, key: K): V {
  const answer = answers.get(key);
  if (answer === undefined) {
    throw new FabrError("internal: a target was materialized with nothing for it");
  }
  return answer;
}

/** @return what a target built, as content: a build answers with no reference left to resolve. */
function builtContent(sources: ReadonlyArray<SourceRef | FileSetRef>): Materialized[] {
  return refuseNamespaces(sources).map(source => {
    if (source instanceof ResolvableRef || source instanceof TargetRef) {
      throw new FabrError(`internal: a target's build answered with the reference '${source.toString()}'`);
    }
    return source;
  });
}

/**
 * Materialize resolved lists: fetch or build the files of each package among
 * them and of every package it reaches, and build each target still unbuilt.
 * This is the one place a collection fetches or builds.
 *
 * @return the lists materialized, each entry with the written reference its
 * source was resolved for. Each entry becomes:
 * - for a package, the package with its files, a projection pending over it
 *   kept pending over the package with files;
 * - for a target built as a package, that package; for a target that built
 *   files, each source it built as an entry of its own (a projection over it
 *   selects from them as one set);
 * - for anything already in hand, itself.
 *
 * An entry that becomes several carries its reference to each. Rejects with
 * a {@link TargetNotPackageError} where a target answering a reader's
 * reference, or bound to a package's requirement, built no package.
 */
export function materializeLists(
  context: Pick<ResolutionContext, "project">,
  lists: ResolvedLists["lists"],
  /* Describe the packages a target builds, where its rule describes it (see describePackages). */
  describe = false
): Computable<Array<Array<{ readonly source: Materialized; readonly reference?: Reference }>>> {
  const sources = lists.map(list => list.map(({ source }) => source));
  const packages = sources.flatMap(packagesAmong);
  const targets = sources.flat().filter((source): source is TargetRef => source instanceof TargetRef);
  if (targets.length === 0 && !reachableNodes(packages).some(pkg => pkg instanceof ResolvedNode)) {
    return Computable.resolve(lists.map(list => list.map(({ source, reference }) => ({ source: inHand(source), reference }))));
  }
  return Computable.forAll(
    [
      (describe
        ? describePackages(packages)
        : materializePackages(packages).then(withFiles => Computable.forAll(withFiles.map(contentReadWhole), (...each) => each))
      ).catch(withConstraint),
      Computable.forAll(
        targets.map(target => materializeTargets(context, [target])),
        (...built: Array<SourceRef | FileSetRef>[]) => built
      ),
    ] as const,
    (withFiles, built) => {
      const held = new Map<Package, PackageFileSet | ReadonlyArray<SourceRef | FileSetRef>>(
        packages.map((pkg, index) => [pkg, withFiles[index]])
      );
      /* A target that answers a repository's reference must build the package it names. */
      lists.forEach(list =>
        list.forEach(({ source, reference }) => {
          const pkg = packageIn(source);
          /* Except a build from the version chosen for the reference (a
           * program of it, a patched copy): the reader's own answer. */
          if (
            reference instanceof ResolvableRef &&
            pkg !== undefined &&
            isBuild(pkg) &&
            pkg.content.selection === undefined &&
            !(held.get(pkg) instanceof PackageFileSet)
          ) {
            throw new TargetNotPackageError(reference, pkg);
          }
        })
      );
      const delivered = new Map<TargetRef, Materialized[]>(targets.map((target, index) => [target, builtContent(built[index])]));
      const materialized = lists.map(list =>
        list.map(({ source }): Materialized[] => {
          if (source instanceof TargetRef) {
            return answerFor(delivered, source);
          }
          const pkg = packageIn(source);
          const made = pkg === undefined ? undefined : held.get(pkg);
          if (made === undefined) {
            return [inHand(source)];
          }
          /* A target that built no package is its sources, each its own
           * entry; a projection over it selects from them together. */
          return made instanceof PackageFileSet
            ? [withPackage(source, made)]
            : source === pkg
              ? builtContent(made)
              : [withPackage(source, asOneSet(made))];
        })
      );
      return materialized.map((list, index) =>
        list.flatMap((made, at) => made.map(source => ({ source, reference: lists[index][at].reference })))
      );
    }
  );
}

/**
 * Resolve one reader's batch of requests, answering each, aligned with
 * `requests`. Its package requests are resolved jointly
 * ({@link resolvePackages}, then {@link packageClosure}), each answered with
 * the node of the version chosen for it, or an empty set where the
 * resolution selects nothing for it, as the reader answers that version under
 * its {@link RepositoryReader.operation operation} ({@link readAnswer}): read
 * alone, only its own files fetched, under `files` and where the reader
 * answers with plain files.
 *
 * An instance request is answered by {@link instantiatePackage}, and a
 * request for files with its version read alone at its lower bound, joining
 * no resolution. A version read alone that its reader has no entry for in
 * this configuration is answered with that {@link NoEntryError}; any other
 * failure to resolve one, or later to read its files, is attributed to its
 * reference. Given `resolution`, the batch is
 * answered from it, and it must be the resolution of a batch these requests
 * are among, so that a subset keeps the joint selection; absent, the batch is
 * resolved afresh.
 */
function resolveBatch(
  context: ResolutionContext,
  source: RefSource,
  requests: ReadonlyArray<PackageRequest>,
  resolution: (() => Computable<Resolution>) | undefined
): Computable<Array<FileSet | ResolvedNode | NoEntryError>> {
  const joint = requests.filter(request => !resolvedApart(request));
  const position = new Map(joint.map((request, index) => [request, index]));
  /* One joint resolution of the batch, which runs only when a request
   * among it is answered. */
  const closures = joint.length > 0 ? assembleClosures(context, source, joint, resolution) : undefined;
  /* The joint answers, made once from the batch's closures. */
  const answered =
    closures === undefined
      ? Computable.resolve<Array<FileSet | ResolvedNode | NoEntryError>>([])
      : closures().then(assembled =>
          Computable.forAll(
            assembled.map((pkg, index) => readAnswer(source, joint[index].reference, pkg)),
            (...read: Array<FileSet | ResolvedNode | NoEntryError>) => read
          )
        );
  const apart = requests.filter(request => !position.has(request));
  return Computable.forAll(
    [
      answered,
      ...apart.map((request): Computable<FileSet | ResolvedNode | NoEntryError> => {
        const { reference } = request;
        if (request.as === "instance") {
          /* The package itself, as the reader answers it under its operation. */
          return attributedTo(reference, () =>
            instantiatePackage(source, reference).then(node => readerAnswer(source, reference, node))
          );
        }
        /* The version at its lower bound. */
        return attributedTo(reference, () => readerAnswer(source, reference, resolveAlone(source, reference)));
      }),
    ] as const,
    (joint, ...resolved) => {
      const rest = resolved[Symbol.iterator]();
      return requests.map(request => (position.has(request) ? joint[position.get(request)!] : rest.next().value!));
    }
  );
}

/**
 * Read `pkg`, what a joint resolution answered `reference` with, as `reader`
 * answers the version chosen under its operation, named as the resolution
 * named it: under `files`, the version alone, its own files; otherwise as its
 * `resolve` answers, alone where that is plain files (what npm or Maven
 * publishes for `doc` or `sources`) and with its closure where it is a
 * package. Nothing where the resolution answered nothing; anything else as it
 * stands, as plain files under `files`.
 */
function readAnswer(
  reader: RefSource,
  reference: ResolvableRef,
  pkg: Package | undefined
): Computable<FileSet | ResolvedNode | NoEntryError> {
  const files = reader.operation === FILES_OPERATION;
  if (pkg === undefined) {
    return Computable.resolve(EMPTY_FILESET);
  }
  if (!isSelection(pkg)) {
    return Computable.resolve(files && !(pkg instanceof ResolvedNode) ? new FileSet(pkg, pkg.origin) : pkg);
  }
  return attributedTo(reference, () => {
    /* Under `files`, the version chosen alone, keeping how the resolution chose it. */
    const alone = files ? resolveAlone(reader, pkg.content.selection!) : undefined;
    const asked = alone === undefined ? pkg : pkg.origin === undefined ? alone : alone.withOrigin(pkg.origin);
    return readerAnswer(reader, reference, asked).then(answer =>
      answer instanceof NoEntryError || (!files && answer.content.plain !== true) ? answer : answer.withPackageName(pkg.packageName)
    );
  });
}

/**
 * Resolve `version`, a version `reader` publishes, as the reader resolves it
 * under its operation (what it publishes for `doc` or `sources`), a failure to
 * have its files attributed to `reference`: `version` itself where the reader
 * answers with it unchanged; or the {@link NoEntryError} where the reader has
 * nothing for it in this configuration.
 */
function readerAnswer(reader: RefSource, reference: ResolvableRef, version: ResolvedNode): Computable<ResolvedNode | NoEntryError> {
  return resolveSelection(reader, version).then(
    (resolved): ResolvedNode | NoEntryError =>
      resolved === version
        ? version
        : resolved.withContent({ ...resolved.content, files: () => attributedTo(reference, () => resolved.content.files()) }),
    (err: Error): NoEntryError => {
      if (err instanceof NoEntryError) {
        return err;
      }
      throw err;
    }
  );
}

/**
 * Make a thunk for the closures of `requests`, one per request (undefined
 * where the resolution selects nothing), from one resolution of the batch
 * (`resolution`, or a fresh one). The resolution runs once, when the thunk is
 * first called, and not at all where it never is.
 */
function assembleClosures<V, C>(
  context: ResolutionContext,
  source: RepositoryReader<V, C>,
  requests: ReadonlyArray<PackageRequest>,
  resolution: () => Computable<Resolution> = () => resolvePackages(context, source, requests)
): () => Computable<(Package | undefined)[]> {
  let started: Computable<(Package | undefined)[]> | undefined;
  return () => {
    if (!started) {
      started = resolution().then(resolved => packageClosure(context, source, requests, resolved));
    }
    return started;
  };
}

/**
 * The markers a collection's own target references carry (`foo!`, `foo?`), by
 * the node each became: a resolution reads them as it reads a reference's.
 */
export type Markers = Map<Package, "force" | "alternate">;

/** Record `ref`'s marker in `markers` on the `nodes` it became, and return
 * the nodes the collection keeps: none for an alternate, which, like a
 * reader's `?`, resolves to no source. */
export function consumeMarker(ref: TargetRef, nodes: Unbuilt[], markers: Markers): Unbuilt[] {
  const override = ref.override;
  if (override === undefined) {
    return nodes;
  }
  nodes.filter((node): node is ResolvedNode => node instanceof ResolvedNode).forEach(node => markers.set(node, override));
  return override === "alternate" ? [] : nodes;
}

/** Get `context` as the {@link ResolutionContext} of a collection resolved for
 * `usage`: `context` itself where that is its own usage. */
export function withUsage(context: Omit<ResolutionContext, "usage"> | ResolutionContext, usage: UsedFor): ResolutionContext {
  return "usage" in context && context.usage === usage ? context : copiedWith(context, { usage });
}

/** @return `context` with its resolutions intransitive (see {@link ResolutionContext.intransitive}). */
export function intransitively(context: Omit<ResolutionContext, "usage">): Omit<ResolutionContext, "usage"> {
  return copiedWith(context, { intransitive: true });
}

/** @return a copy of `context`, its methods calling `context`'s, with `settings` in place of its own. */
function copiedWith<S extends Partial<Pick<ResolutionContext, "usage" | "intransitive">>>(
  context: Omit<ResolutionContext, "usage"> | ResolutionContext,
  settings: S
): Omit<ResolutionContext, "usage"> & S {
  return {
    name: context.name,
    given: context.given,
    ...("usage" in context ? { usage: context.usage } : {}),
    ...(context.intransitive === undefined ? {} : { intransitive: context.intransitive }),
    ...settings,
    memoize: (tag, key, create) => context.memoize(tag, key, create),
    reshape: (tag, file, convert) => context.reshape(tag, file, convert),
    runTask: (task, run) => context.runTask(task, run),
    project: (sources, projection, miss) => context.project(sources, projection, miss),
  };
}

/**
 * Remove, from the nodes among `sources` and the nodes they reach, the
 * requirements passed on only for the usage other than `side`
 * ({@link Dependency.usage}).
 * Each node with such a requirement, or reaching one, is copied without them,
 * and a projection pending over such a node is made over its copy; `markers`
 * is moved onto the copies. Every other source, and every package in hand,
 * comes back as it is, and `sources` itself where nothing changes.
 */
export function sidedNodes<T extends SourceRef | Unbuilt>(sources: T[], side: UsedFor, markers: Markers): T[] {
  /** @return the node `source` is, or the one a projection pends over. */
  const nodeOf = (source: T): ResolvedNode | undefined =>
    source instanceof ResolvedNode
      ? source
      : source instanceof ProjectedPackage && source.base instanceof ResolvedNode
        ? source.base
        : undefined;
  const leftOut = (dep: Dependency): boolean => dep.usage !== undefined && dep.usage !== side;
  /* Which nodes change: one with a requirement left out, and whatever reaches one. */
  const reached = new Set<ResolvedNode>();
  const parents = new Map<ResolvedNode, ResolvedNode[]>();
  const pending = sources.map(nodeOf).filter((node): node is ResolvedNode => node !== undefined);
  const changed = new Set<ResolvedNode>();
  while (pending.length > 0) {
    const pkg = pending.pop()!;
    if (reached.has(pkg)) {
      continue;
    }
    reached.add(pkg);
    for (const dep of pkg.dependencies) {
      if (leftOut(dep)) {
        changed.add(pkg);
      } else if (dep.package instanceof ResolvedNode) {
        parents.set(dep.package, [...(parents.get(dep.package) ?? []), pkg]);
        pending.push(dep.package);
      }
    }
  }
  if (changed.size === 0) {
    return sources;
  }
  const spreading = [...changed];
  while (spreading.length > 0) {
    for (const parent of parents.get(spreading.pop()!) ?? []) {
      if (!changed.has(parent)) {
        changed.add(parent);
        spreading.push(parent);
      }
    }
  }
  const builder = new PackageGraphBuilder();
  const made = new Map<ResolvedNode, ResolvedNode>();
  const copy = (pkg: ResolvedNode): ResolvedNode => {
    const held = made.get(pkg);
    if (held !== undefined) {
      return held;
    }
    const node = builder.copy(pkg);
    made.set(pkg, node);
    const kept = pkg.dependencies.filter(dep => !leftOut(dep));
    builder.wire(
      node,
      kept.map((dep): Dependency =>
        dep.package instanceof ResolvedNode && changed.has(dep.package) ? boundTo(dep, copy(dep.package)) : dep
      )
    );
    return node;
  };
  const result = sources.map((source): T => {
    const node = nodeOf(source);
    if (node === undefined || !changed.has(node)) {
      return source;
    }
    return (source instanceof ProjectedPackage
      ? new ProjectedPackage(copy(node), source.projections, source.miss)
      : copy(node)) as unknown as T;
  });
  builder.seal();
  for (const [pkg, node] of made) {
    const marker = markers.get(pkg);
    if (marker !== undefined) {
      markers.delete(pkg);
      markers.set(node, marker);
    }
  }
  return result;
}

/**
 * Set up the resolution of `sources` as one collection, resolving nothing yet:
 * gather a request for each reference among them and each reference their
 * packages carry ({@link gatherRequirements}), and make each reader's
 * resolution of its batch, run when first asked for, with the packages built
 * in the project as candidates of every one. The instances of one reader
 * (one `identity`) whose {@link RepositoryReader.environmentKey environments}
 * agree share one resolution. Each batch's resolution is given as pins the
 * reader's selections the sources' bound requirements lead to and those each
 * frozen package among them (`frozen`) reaches, except on a name one of the
 * collection's builds answers for. A frozen package is taken as the
 * collection that resolved it bound it: nothing it reaches is requested here.
 *
 * The references in `files` are {@link fileRequests file requests}, and those
 * in `instances` {@link instanceRequests instance requests}; neither joins a
 * resolution, and a package among `instances` is taken as it stands.
 * `markers` holds the markers on the collection's own target references; a
 * build marked `?` is a candidate though no source holds it.
 *
 * @return the {@link ResolvedCollection}.
 */
export function resolveCollection(
  context: ResolutionContext,
  sources: Array<SourceRef | Unbuilt>,
  files?: ReadonlySet<ResolvableRef>,
  instances?: ReadonlySet<ResolvableRef | Package>,
  /** The markers the collection's own target references carried. */
  markers: Markers = new Map(),
  /** The frozen packages among `sources`, each with the reference that names it. */
  frozen: ReadonlyMap<Package, Reference> = new Map()
): ResolvedCollection {
  const held = new Set([...(instances ?? [])].filter(isPackage));
  const gathered = gatherRequirements(
    sources.filter(source => !(isPackage(source) && held.has(source))),
    frozen
  );
  const requests = gathered.requests.map((request): PackageRequest =>
    files?.has(request.reference) === true
      ? { ...request, as: "files" }
      : instances?.has(request.reference) === true
        ? { ...request, as: "instance" }
        : request
  );
  /* The collection's own builds, each with its marker. A build marked `?` is
   * among them though no source holds it: like a reader's `?`, it is a
   * requirement of the collection that resolves to no source. */
  const alternates = [...markers].filter(([, marker]) => marker === "alternate").map(([pkg]) => pkg);
  const locals = [...gathered.locals, ...alternates.filter(pkg => !gathered.locals.includes(pkg))];
  const own = new Map<Package, Requirement["override"]>([
    ...[...gathered.own].map((pkg): [Package, Requirement["override"]] => [pkg, markers.get(pkg)]),
    ...alternates.map((pkg): [Package, Requirement["override"]] => [pkg, "alternate"]),
  ]);
  const resolutions = new Map<RefSource, () => Computable<Resolution>>();
  /* The instances of one reader (one identity) resolve together, apart only
   * where their environment differs. Each reference is still answered by its
   * own instance. */
  const readers = new Map<string, Array<[RepositoryReader<unknown, unknown>, PackageRequest[]]>>();
  for (const [source, batch] of groupRequests(requests)) {
    const packaged = batch.filter(request => !resolvedApart(request));
    if (isRepositoryReader(source) && packaged.length > 0) {
      readers.set(source.identity, [...(readers.get(source.identity) ?? []), [source, packaged]]);
    }
  }
  /* The collection's builds answer for their names within what another
   * collection resolved, so its selection of one of those names pins nothing. */
  const members = membersOf([...gathered.own], markers);
  /** The pins of the reader `identity`, but on a name one of the collection's builds answers for. */
  const pinsFor = (identity: string): Computable<Pin[]> =>
    Computable.resolve(
      gathered.pins.filter(
        pin => pin.selection.source.identity === identity && !members.has(pin.selection.renameTo ?? pin.selection.name)
      )
    );
  for (const [identity, group] of readers) {
    let started: Computable<Map<RefSource, Computable<Resolution>>> | undefined;
    const byEnvironment = (): Computable<Map<RefSource, Computable<Resolution>>> =>
      (started ??= Computable.forAll(
        [pinsFor(identity), ...group.map(([source]) => source.environmentKey(context.usage))] as const,
        (pins: Pin[], ...environments: string[]) => {
          const shared = new Map<string, Array<[RepositoryReader<unknown, unknown>, PackageRequest[]]>>();
          group.forEach((member, index) => shared.set(environments[index], [...(shared.get(environments[index]) ?? []), member]));
          const resolved = new Map<RefSource, Computable<Resolution>>();
          for (const members of shared.values()) {
            const sources = new Set<RefSource>(members.map(([source]) => source));
            const resolution = resolvePackages(
              context,
              members[0][0],
              members.flatMap(([, batch]) => batch),
              locals,
              own,
              sources,
              pins
            );
            members.forEach(([source]) => resolved.set(source, resolution));
          }
          return resolved;
        }
      ));
    for (const [source] of group) {
      resolutions.set(source, () => byEnvironment().then(resolved => resolved.get(source)!));
    }
  }
  return {
    requests: new Map(requests.map(request => [request.reference, request])),
    resolutions,
    ...(locals.length === 0 ? {} : { builds: buildsResolution(requests, resolutions, locals, own) }),
    locals: new Map(locals.map(pkg => [contentOf(pkg).key, pkg])),
    members,
    instances: held,
    frozen,
    frozenResolutions: gathered.resolutions,
  };
}

/** Get {@link ResolvedCollection.members} from the builds the collection
 * requires outright: of each name, the first, unless a later one is forced
 * (`!`). */
function membersOf(own: ReadonlyArray<Package>, markers: Markers): Map<string, Package> {
  const members = new Map<string, Package>();
  for (const pkg of own) {
    if (!members.has(pkg.packageName) || markers.get(pkg) === "force") {
      members.set(pkg.packageName, pkg);
    }
  }
  return members;
}

/** Choose the resolution the builds are bound from: see {@link ResolvedCollection.builds}. */
function buildsResolution(
  requests: ReadonlyArray<PackageRequest>,
  resolutions: ReadonlyMap<RefSource, () => Computable<Resolution>>,
  locals: ReadonlyArray<Package>,
  own: ReadonlyMap<Package, Requirement["override"]>
): NonNullable<ResolvedCollection["builds"]> {
  const built = new Set(locals.map(pkg => pkg.packageName));
  const forcing = requests.find(
    ({ reference, as }) =>
      as === "package" && reference.override === "force" && built.has(reference.localName) && resolutions.has(reference.source)
  );
  const source = forcing?.reference.source ?? resolutions.keys().next().value;
  if (source === undefined || !isRepositoryReader(source)) {
    let started: Computable<Resolution> | undefined;
    return { resolution: () => (started ??= resolveBuilds(locals, own)) };
  }
  return { reader: source, resolution: resolutions.get(source)! };
}

/**
 * Resolve `sources`, which must be among those `resolved` was set up for,
 * merge the graphs they were answered from into one
 * ({@link mergeResolutions}), and fold the nodes that are one package wired
 * one way into one. Nothing is fetched or built; provided requirements are
 * left for the consumer to bind ({@link bindProvided}), and a projection
 * stays pending over its package.
 *
 * @return `delivered`, the sources as resolved, flat, with `counts` saying how
 * many entries each source became (none for a `?`); and `finished`, what each
 * reference resolved to: the sources' own, and those the collection's builds
 * carry, which a build these sources reach needs whether or not they hold it.
 * Rejects where a source is an incomplete reference, or a reference was not
 * set up in `resolved`.
 */
export function resolveSources(
  context: ResolutionContext,
  resolved: ResolvedCollection,
  sources: Array<SourceRef | Unbuilt>,
  /** Whether a reference among `sources` with no answer in this configuration is left out (see {@link ResolvedLists.missing}). */
  skipMissing = false
): Computable<{
  delivered: Resolved[];
  counts: number[];
  finished: Map<ResolvableRef, Resolved | ResolvableRef>;
  missing: MissingEntry[];
}> {
  /* Each reference's request as the collection made it, so that it is
   * answered as the request its resolution was made with. */
  const requests: PackageRequest[] = [];
  const taken = (source: SourceRef | Unbuilt): boolean => isPackage(source) && resolved.instances.has(source);
  for (const { reference } of gatherReferences([...sources.filter(source => !taken(source)), ...resolved.locals.values()])) {
    const request = resolved.requests.get(reference);
    if (request === undefined) {
      return Computable.reject(
        new FabrError(`internal: '${reference.toString()}' was not resolved with the sources it is delivered among`)
      );
    }
    requests.push(request);
  }
  const builds = resolved.builds;
  return Computable.forAll(
    [
      resolveRequests(context, requests, resolved).then(answers => {
        const skipped = new Set(
          skipMissing ? sources.filter((source): source is ResolvableRef => source instanceof ResolvableRef) : []
        );
        return refuseUnanswered(answers.unanswered, skipped).then(() => answers);
      }),
      builds === undefined ? Computable.resolve(undefined) : builds.resolution(),
    ] as const,
    ({ finished, unanswered }, resolution) => {
      const roots = sources.map((source): Resolved[] => {
        if (source instanceof ResolvableRef) {
          return resolvedAs(finished.get(source)!);
        } else if (source instanceof Reference && source.namesNamespace()) {
          throw source.refused();
        }
        return [source as Resolved];
      });
      const merged = mergeResolutions(
        roots.flat().flatMap(source => (taken(source as SourceRef) ? [] : (packageIn(source) ?? []))),
        finished,
        resolved,
        builds === undefined || resolution === undefined
          ? undefined
          : (requirer: Package | undefined, dep: Package) => bindBuild(builds.reader, resolution, requirer, dep)
      );
      /* Fold what two resolutions answered with (a catalog's member and a
       * direct reference) into one node where it is one package wired one
       * way. */
      const folded = foldEqualNodes([...new Set(merged.values())]);
      const delivered = roots.map(entries =>
        entries.map(entry => {
          const pkg = packageIn(entry);
          const merge = pkg === undefined ? undefined : merged.get(pkg);
          return merge === undefined ? entry : withPackage(entry, folded.get(merge) ?? merge);
        })
      );
      const missing = [...unanswered].map(([reference, error]): MissingEntry => ({ reference, error }));
      return { delivered: delivered.flat(), counts: delivered.map(entries => entries.length), finished, missing };
    }
  );
}

/**
 * Fold the nodes under `roots` that are structurally equal
 * ({@link equalNodes}) into one each, rewiring every dependency that led to a
 * duplicate onto the one kept, and return how each root appears afterwards.
 * Copies only what changes: a node that is kept and leads to no duplicate is
 * itself.
 */
function foldEqualNodes(roots: ReadonlyArray<Package>): Map<Package, Package> {
  const canonical = equalNodes(roots);
  if ([...canonical].every(([pkg, one]) => pkg === one)) {
    return new Map(roots.map(root => [root, root]));
  }
  /* Which kept nodes change: one with a dependency on a duplicate, and whatever
   * reaches one. */
  const parents = new Map<Package, Package[]>();
  const changed = new Set<Package>();
  for (const pkg of canonical.keys()) {
    for (const dep of pkg.packages) {
      parents.set(dep, [...(parents.get(dep) ?? []), pkg]);
      if (canonical.get(dep) !== dep) {
        changed.add(pkg);
      }
    }
  }
  const spreading = [...changed];
  for (let pkg = spreading.pop(); pkg !== undefined; pkg = spreading.pop()) {
    for (const parent of parents.get(pkg) ?? []) {
      if (!changed.has(parent)) {
        changed.add(parent);
        spreading.push(parent);
      }
    }
  }
  const builder = new PackageGraphBuilder();
  const made = new Map<Package, Package>();
  const fold = (pkg: Package): Package => {
    const one = canonical.get(pkg) ?? pkg;
    if (!changed.has(one)) {
      return one;
    }
    const held = made.get(one);
    if (held !== undefined) {
      return held;
    }
    const node = builder.copy(one);
    made.set(one, node);
    builder.wire(
      node,
      one.dependencies.map((dep): Dependency => (dep.package === undefined ? dep : boundTo(dep, fold(dep.package))))
    );
    return node;
  };
  const result = new Map<Package, Package>(roots.map(root => [root, fold(root)]));
  builder.seal();
  return result;
}

/**
 * Merge the graphs a collection's sources were answered from into one, and
 * return how each of `roots` (the packages among the sources) appears in it.
 *
 * Each requirement of a package reached (a {@link Dependency}: its reference,
 * and the package it is bound to, if any) leads, by the first rule that
 * applies:
 * - for an optional provided requirement, to the package it is bound to, or
 *   nowhere where it is unbound;
 * - to the package its reference resolved to in this collection
 *   (`finished`), where that is a package;
 * - nowhere, where it is unbound;
 * - between two of the collection's builds, where the builds' resolution
 *   binds it (`bind`: the build itself, or the candidate a `!` gave the
 *   build's name to, the requirement then carrying an exact pin of that
 *   selection as its reference);
 * - otherwise, to the package it is bound to.
 *
 * A requirement keeps its reference unless `bind` gives it one. Wherever a
 * package is reached:
 * - A package another collection resolved (a catalog's member and what it
 *   reaches, or what a root reaches through bound requirements) is replaced
 *   by the build of its name that answers for it here
 *   ({@link ResolvedCollection.members}), or else by the version of its name
 *   this collection forces (a reference written with `!`), unless this
 *   collection's own batches answered with it or reach it, or the collection
 *   names it itself (a frozen package of {@link ResolvedCollection.frozen}).
 * - A build of this collection is one node however it is reached: the first
 *   reached of its content key.
 * - A root that is one of the collection's builds is bound as the
 *   collection's own requirement on it (`bind` with no requirer).
 * - Anything else is itself where nothing it reaches changes, and a copy with
 *   its requirements merged where something does.
 */
function mergeResolutions(
  roots: ReadonlyArray<Package>,
  finished: ReadonlyMap<ResolvableRef, Resolved | ResolvableRef>,
  collection: ResolvedCollection,
  bind?: (requirer: Package | undefined, dep: Package) => Bound
): Map<Package, Package> {
  const builds = new Map<Package, boolean>();
  const isBuildVersion = (pkg: Package): boolean => {
    let build = builds.get(pkg);
    if (build === undefined) {
      build = collection.locals.has(contentOf(pkg).key) && !isPlainNode(pkg);
      builds.set(pkg, build);
    }
    return build;
  };
  const answer = (reference: Reference): Package | undefined => {
    const resolved = reference instanceof ResolvableRef ? finished.get(reference) : undefined;
    return isPackage(resolved) ? resolved : undefined;
  };
  /* What the frozen packages reach, and what the roots reach through bound
   * requirements, less what this collection's own batches answered with and reach:
   * packages another collection resolved. */
  const frozen = [...collection.frozen.keys()];
  /* The frozen packages the collection names itself, which are never
   * replaced. One only a build's edge leads to is not among them: it is
   * another collection's, as what it reaches is. */
  const asked = new Set(frozen);
  /* The versions this collection forces, by name: what a reference written
   * with `!` resolved to. */
  const forced = new Map<string, Package>();
  for (const [reference, value] of finished) {
    const pkg = packageIn(value);
    if (reference.override === "force" && pkg !== undefined) {
      forced.set(pkg.packageName, pkg);
    }
  }
  /* Read only by `member`, which replaces a package with one of the
   * collection's builds or forced versions: empty, unwalked, where it has
   * none. */
  const replacing = collection.members.size > 0 || forced.size > 0;
  const own = !replacing
    ? new Set<Package>()
    : new Set(reachableNodes([...finished].flatMap(([, value]) => packageIn(value) ?? [])).filter(pkg => !isBuildVersion(pkg)));
  const foreign = !replacing
    ? new Set<Package>()
    : new Set(reachableNodes([...frozen, ...roots]).filter(pkg => !asked.has(pkg) && !own.has(pkg) && !isBuildVersion(pkg)));
  /** The build of this collection, or else the version it forces, that
   * stands for `pkg`, where another collection resolved it under that name. */
  const member = (pkg: Package): Package | undefined => {
    const held =
      foreign.has(pkg) && !isBuildVersion(pkg) && !isPlainNode(pkg)
        ? (collection.members.get(pkg.packageName) ?? forced.get(pkg.packageName))
        : undefined;
    return held === undefined || held === pkg ? undefined : rooted(held);
  };
  /** A root that is one of the collection's builds, as the collection's requirement on it binds it. */
  const rooted = (pkg: Package): Package => (bind !== undefined && isBuildVersion(pkg) ? bind(undefined, pkg).package : pkg);
  /** Get where the requirement `dep` of `requirer` leads before merging, if
   * anywhere, and the reference it then carries where that changes. */
  const target = (requirer: Package, dep: Dependency): Bound | undefined => {
    if (dep.provided === "optional") {
      return dep.package === undefined ? undefined : { package: dep.package };
    }
    const here = answer(dep.reference);
    if (here !== undefined) {
      return { package: here };
    }
    if (dep.package === undefined) {
      return undefined;
    }
    return bind !== undefined && isBuildVersion(requirer) && isBuildVersion(dep.package)
      ? bind(requirer, dep.package)
      : { package: dep.package };
  };

  /* Which packages the merge changes: one replaced, a build that is not its
   * name's one node or whose requirements lead elsewhere, and whatever reaches one. */
  const canonical = new Map<string, Package>();
  const parents = new Map<Package, Package[]>();
  const changed = new Set<Package>();
  const seen = new Set<Package>();
  const pending = roots.map(root => rooted(root));
  for (let pkg = pending.pop(); pkg !== undefined; pkg = pending.pop()) {
    if (seen.has(pkg)) {
      continue;
    }
    seen.add(pkg);
    const instead = member(pkg);
    if (instead !== undefined) {
      changed.add(pkg);
      pending.push(instead);
      continue;
    }
    if (isBuildVersion(pkg)) {
      const key = contentOf(pkg).key;
      if (!canonical.has(key)) {
        canonical.set(key, pkg);
      } else if (canonical.get(key) !== pkg) {
        changed.add(pkg);
      }
    }
    for (const dep of pkg.dependencies) {
      const to = target(pkg, dep);
      if (to === undefined) {
        continue;
      }
      if (to.package !== dep.package || to.reference !== undefined) {
        changed.add(pkg);
      }
      parents.set(to.package, [...(parents.get(to.package) ?? []), pkg]);
      pending.push(to.package);
    }
  }
  const spreading = [...changed];
  for (let pkg = spreading.pop(); pkg !== undefined; pkg = spreading.pop()) {
    for (const parent of parents.get(pkg) ?? []) {
      if (!changed.has(parent)) {
        changed.add(parent);
        spreading.push(parent);
      }
    }
  }

  const builder = new PackageGraphBuilder();
  /* Each node made, by what it is made from. */
  const made = new Map<Package, Package>();
  const merge = (pkg: Package): Package => {
    const instead = member(pkg);
    if (instead !== undefined) {
      return merge(instead);
    }
    const one = isBuildVersion(pkg) ? (canonical.get(contentOf(pkg).key) ?? pkg) : pkg;
    if (!changed.has(one)) {
      return one;
    }
    const held = made.get(one);
    if (held !== undefined) {
      return held;
    }
    const node = builder.copy(one);
    made.set(one, node);
    builder.wire(
      node,
      one.dependencies.map((dep): Dependency => {
        const to = target(one, dep);
        return to === undefined ? dep : { ...dep, reference: to.reference ?? dep.reference, package: merge(to.package) };
      })
    );
    return node;
  };
  const result = new Map<Package, Package>(roots.map(root => [root, merge(rooted(root))]));
  builder.seal();
  return result;
}

/**
 * Materialize what a name on the command line denotes, for
 * `BuildContext.materialize` (`fabr build`/`ls`/`cat`/`cp`/`run`): build each
 * target among `sources`, and fetch each reference among what they hold by
 * itself, never resolved with the others: its version at its lower bound, as
 * its reader answers it under its operation; never what a package among them
 * carries. Other sources pass through untouched. A projected source comes back
 * as a pending {@link FileSetRef} for the caller to finish. Rejects where a
 * source is an incomplete reference.
 */
export function materializeShallow(context: ResolutionContext, sources: Array<SourceRef | FileSetRef>): Computable<Materialized[]> {
  return materializeTargets(context, sources).then(built => materializeBuilt(context, built));
}

/**
 * Materialize `sources` as {@link materializeShallow} does, except that a
 * target failing to build is left out: return what the rest materialized, with
 * the error of each target that failed. Rejects as {@link materializeShallow}
 * does for anything else.
 */
export function materializeShallowEach(
  context: ResolutionContext,
  sources: Array<SourceRef | FileSetRef>
): Computable<{ materialized: Materialized[]; failures: Error[] }> {
  return materializeEachTarget(context, sources).then(({ sources: built, failures }) =>
    materializeBuilt(context, built).then(materialized => ({ materialized, failures }))
  );
}

/** Materialize `built`, the sources a name denotes with its targets built, for
 * {@link materializeShallow}. */
function materializeBuilt(context: ResolutionContext, built: Array<SourceRef | FileSetRef>): Computable<Materialized[]> {
  const held = (built as Array<Exclude<SourceRef | FileSetRef, TargetRef>>).map(source => {
    if (source instanceof Reference && source.namesNamespace()) {
      throw source.refused();
    }
    return source;
  });
  const references = held.filter((source): source is ResolvableRef => source instanceof ResolvableRef);
  /* Each source as resolved, beside the reference it was resolved for. */
  interface IEntry {
    resolved: Resolved;
    reference: Reference | undefined;
  }
  const finish = (finished: Map<ResolvableRef, Resolved | ResolvableRef>): IEntry[] =>
    held.flatMap((source): IEntry[] =>
      source instanceof ResolvableRef
        ? resolvedAs(finished.get(source)!).map(resolved => ({ resolved, reference: source }))
        : [{ resolved: source, reference: undefined }]
    );
  if (references.length === 0) {
    return Computable.resolve(finish(new Map()).map(({ resolved }) => resolved) as Materialized[]);
  }
  /* Each name is what it names by itself, never resolved with the others: its version at its
   * lower bound, as the reader answers it under its operation, joining no resolution — read for
   * its files under `files`, and otherwise the package itself. */
  const requests = references.map((reference): PackageRequest => ({
    reference,
    as: reference.source.operation === FILES_OPERATION ? "files" : "instance",
  }));
  return resolveRequests(context, requests, { resolutions: new Map() }).then(({ finished, unanswered }) =>
    refuseUnanswered(unanswered, new Set())
      .then(() => {
        const entries = finish(finished);
        return materializeLists(context, [entries.map(({ resolved, reference }) => ({ source: resolved, reference }))]);
      })
      .then(([materialized]) => materialized.map(({ source }) => source))
  );
}

/** Reject where versions conflict in a collection, unless it is collected
 * `permissive`ly. */
export function checked(conflicts: Conflicts, permissive: boolean): Computable<void> {
  return permissive ? Computable.resolve(undefined) : refuse(conflicts);
}

/** Reject with the error a strict collection with `conflicts` is refused
 * with, if any. */
function refuse(conflicts: Conflicts): Computable<void> {
  return conflicts.error().then(error => {
    if (error !== undefined) {
      throw error;
    }
  });
}

/**
 * Find what conflicts in the collection `collection` resolved: `finished`
 * holds what each reference among it resolved to, and `shipped` what the
 * collection resolves to.
 */
function conflictsOf(
  context: ResolutionContext,
  collection: ResolvedCollection,
  finished: ReadonlyMap<ResolvableRef, Resolved | ResolvableRef>,
  shipped: ReadonlyArray<Resolved | ResolvableRef>
): Computable<Conflicts> {
  /* Each resolution another collection made that the collection reaches,
   * with the root references of it the collection names. */
  const frozen = [...collection.frozenResolutions].map((resolution): ResolvedBatch => ({
    resolution,
    requests: [...collection.frozen.keys()].flatMap((pkg): PackageRequest[] => {
      const root =
        isPackage(pkg) && pkg instanceof ResolvedNode && pkg.content.resolution === resolution
          ? resolution.getRootReference(pkg)
          : undefined;
      return root === undefined ? [] : [{ reference: root, as: "package" }];
    }),
    builds: false,
    frozen: true,
  }));
  return resolvedBatches(collection, finished.keys()).then(own => {
    const batches = mergedBatches([...own, ...frozen]);
    return batches.length === 0 ? NO_CONFLICTS : findConflicts(context, batches, shipped, finished);
  });
}

/**
 * Get the resolutions of `collection` that `references` were answered from,
 * each with the requests it answered, and the one the collection's builds
 * were resolved in. One resolution may come back more than once: see
 * {@link mergedBatches}.
 */
function resolvedBatches(collection: ResolvedCollection, references: Iterable<ResolvableRef>): Computable<ResolvedBatch[]> {
  const asked = new Map<RefSource, PackageRequest[]>();
  for (const reference of references) {
    const request = collection.requests.get(reference);
    if (request !== undefined && !resolvedApart(request) && collection.resolutions.has(reference.source)) {
      asked.set(reference.source, [...(asked.get(reference.source) ?? []), request]);
    }
  }
  const { builds } = collection;
  return Computable.forAll(
    [
      ...[...asked].map(([source, requests]) =>
        collection.resolutions.get(source)!().then((resolution): ResolvedBatch => ({
          resolution,
          requests,
          builds: false,
        }))
      ),
      ...(builds === undefined
        ? []
        : [builds.resolution().then((resolution): ResolvedBatch => ({ resolution, requests: [], builds: true }))]),
    ],
    (...found: ResolvedBatch[]) => found
  );
}

/**
 * Merge `batches` into one per resolution: the instances of one reader
 * resolve together, and every frozen package a collection reaches through
 * one resolution of another comes from it.
 */
function mergedBatches(batches: ReadonlyArray<ResolvedBatch>): ResolvedBatch[] {
  const merged = new Map<Resolution, ResolvedBatch>();
  for (const batch of batches) {
    const held = merged.get(batch.resolution);
    merged.set(
      batch.resolution,
      held === undefined
        ? batch
        : {
            resolution: batch.resolution,
            requests: [...held.requests, ...batch.requests],
            builds: held.builds || batch.builds,
            frozen: held.frozen === true || batch.frozen === true,
          }
    );
  }
  return [...merged.values()];
}

/**
 * Resolve `lists` as one collection: every reference among them answered
 * from its repository's joint resolution, the packages built in the project
 * merged in, and provided requirements bound by their consumers
 * ({@link bindProvided}); nothing fetched or built. A package among the
 * sources that `context.given` holds is taken as it stands, as `instances`
 * are. Rejects where a list requires one name twice
 * ({@link refuseTwoOfOneName}).
 *
 * @return the sources resolved, flat (`resolved`, with `counts` per source as
 * {@link resolveSources} gives them), what conflicts among them
 * (`conflicts`), how to find what conflicts among a part of them
 * (`conflictsAmong`), and the collection.
 */
function resolveBuilt(
  context: ResolutionContext,
  lists: Array<SourceRef | Unbuilt>[],
  files?: ReadonlySet<ResolvableRef>,
  instances?: ReadonlySet<ResolvableRef | Package>,
  markers?: Markers,
  frozen?: ReadonlyMap<Package, Reference>,
  skipMissing = false
): Computable<{
  resolved: Resolved[];
  counts: number[];
  conflicts: Conflicts;
  conflictsAmong: ResolvedLists["conflictsAmong"];
  collection: ResolvedCollection;
  missing: MissingEntry[];
}> {
  const sources = lists.flat();
  const given = context.given;
  const taken =
    given === undefined
      ? instances
      : new Set([...(instances ?? []), ...sources.filter((source): source is Package => isPackage(source) && given.has(source))]);
  return Computable.resolve(undefined).then(() => {
    lists.forEach(list => refuseTwoOfOneName(list, files, taken));
    const collection = resolveCollection(context, sources, files, taken, markers, frozen);
    return resolveSources(context, collection, sources, skipMissing).then(({ delivered, counts, finished, missing }) => {
      /* Find conflicts in what is bound: an offer the consumer replaced is not
       * installed, so it does not ship. */
      const bound = bindProvided(delivered, taken);
      return conflictsOf(context, collection, finished, bound).then(conflicts => ({
        resolved: bound,
        counts,
        conflicts,
        conflictsAmong: (shipped: ReadonlyArray<Resolved>) => conflictsOf(context, collection, finished, shipped),
        collection,
        missing,
      }));
    });
  });
}

/**
 * Throw a {@link ConflictError} where a list requires one name twice: two of
 * its requests for a package under one name, whatever either resolves to. A
 * `?` asks for nothing, so it is no second request, and the same request
 * written twice is one. A file request, a projection, and what the collection
 * takes as it stands (`taken`) are no request for a package.
 */
function refuseTwoOfOneName(
  sources: ReadonlyArray<SourceRef | Unbuilt>,
  files?: ReadonlySet<ResolvableRef>,
  taken?: ReadonlySet<ResolvableRef | Package>
): void {
  const held = new Map<string, SourceRef | Unbuilt>();
  for (const source of sources) {
    const name = requestedName(source, files, taken);
    if (name === undefined) {
      continue;
    }
    const other = held.get(name);
    if (other === undefined) {
      held.set(name, source);
    } else if (!sameRequest(other, source)) {
      throw twoOfOneName(name, other, source);
    }
  }
}

/** Get the name `source` requests a package under, if it is a request for one. */
function requestedName(
  source: SourceRef | Unbuilt,
  files?: ReadonlySet<ResolvableRef>,
  taken?: ReadonlySet<ResolvableRef | Package>
): string | undefined {
  if (source instanceof ResolvableRef) {
    return files?.has(source) === true || source.override === "alternate" || source.projections.length > 0
      ? undefined
      : source.localName;
  }
  return isPackage(source) && taken?.has(source) !== true && !isPlainNode(source) ? source.packageName : undefined;
}

/** @return true if two requests of one name are the same request, otherwise false. */
function sameRequest(left: SourceRef | Unbuilt, right: SourceRef | Unbuilt): boolean {
  if (left instanceof ResolvableRef && right instanceof ResolvableRef) {
    const sameReader =
      left.source === right.source ||
      (isRepositoryReader(left.source) && isRepositoryReader(right.source) && left.source.identity === right.source.identity);
    return (
      sameReader && left.name === right.name && left.versionConstraint === right.versionConstraint && left.override === right.override
    );
  }
  return isPackage(left) && isPackage(right) && contentOf(left).key === contentOf(right).key;
}

/** Make the error for two different packages a collection requires under `name`. */
function twoOfOneName(name: string, left: SourceRef | Unbuilt, right: SourceRef | Unbuilt): Error {
  const side = (source: SourceRef | Unbuilt): IConflictSource =>
    source instanceof ResolvableRef
      ? { provenance: chainSteps(source.steps, undefined) ?? undefined, detail: source.toString() }
      : { provenance: isPackage(source) ? source.origin : undefined, detail: name };
  /* Each side is named by where it was written; a detail is shown only where
   * there is nothing written to name it by. */
  const named = (source: SourceRef | Unbuilt): IConflictSource => {
    const each = side(source);
    return each.provenance === undefined ? each : { provenance: each.provenance };
  };
  const conflict = new ConflictError("packages", name, named(left), named(right));
  conflict.message = `'${name}' is required here as two different packages (from '${conflict.left.label}' and '${conflict.right.label}')`;
  return conflict.withHelp(`a target requires one package of each name: keep one, or allow the other alongside with '?'`);
}

/**
 * Bind the provided requirements ({@link Dependency.provided}) of every
 * package among `sources`, and of every package they reach, each by the
 * package's consumer, and return the sources with their packages rewired. A
 * provided requirement is bound to the first of:
 *
 * - what its **dependent** binds for that name (one of the dependent's own
 *   dependencies, or the dependent's own provided binding), and so on up the
 *   chain of dependents;
 * - the collection's own **direct member** of that name, at the top of that
 *   chain: of several, the first, except that a repository's package stands
 *   before a target's, and a target known to build files is none. A renamed
 *   member answers for the name it is delivered under;
 * - for an expected (not optional) requirement, the package it is already
 *   bound to, as its resolution offered;
 * - a package the installation holds that its reference's format accepts
 *   for it ({@link answers}); of several, the one with the lowest node
 *   signature, so the choice does not follow input order. The installation
 *   is everything the sources reach other than through an optional provided
 *   requirement.
 *
 * A requirement none of these answers is left unbound, its reference alone.
 * A binding is an ordinary dependency. A package reached through dependents
 * that bind it differently comes back as one node per binding, and one bound
 * alike everywhere as one node. A package in `taken` keeps its bindings and is
 * not descended into. `sources` itself comes back where no package has a
 * provided requirement.
 */
export function bindProvided<S extends Resolved>(sources: S[], taken?: ReadonlySet<Package | ResolvableRef>): Resolved[] {
  const roots = packagesAmong(sources);
  const packages = reachableNodes(roots);
  if (!packages.some(hasProvided)) {
    return sources;
  }
  /* What the installation holds: everything reached by a dependency other than an
   * optional provided one, which installs nothing of its own. */
  const held = [...roots];
  const holding = new Set<Package>(held);
  for (let at = 0; at < held.length; at++) {
    for (const dep of held[at].dependencies) {
      if (dep.package !== undefined && dep.provided !== "optional" && !holding.has(dep.package)) {
        holding.add(dep.package);
        held.push(dep.package);
      }
    }
  }
  const present = new Map<string, Package[]>();
  for (const pkg of held) {
    present.set(pkg.packageName, [...(present.get(pkg.packageName) ?? []), pkg]);
  }
  /** Find the package the installation holds that answers `reference` under
   * `name`: of several, the one with the lowest node signature. */
  const answering = (name: string, reference: ResolvableRef): Package | undefined =>
    (present.get(name) ?? [])
      .filter(pkg => answers(reference, pkg))
      .map(pkg => ({ pkg, signature: packageNodeSignature(pkg) }))
      .reduce<{ pkg: Package; signature: string } | undefined>(
        (lowest, candidate) => (lowest === undefined || candidate.signature < lowest.signature ? candidate : lowest),
        undefined
      )?.pkg;
  const wanted = providedNamesBelow(packages);
  const ids = new Map<Package, number>(packages.map((pkg, index) => [pkg, index]));

  /** What a name is supplied by: the package, and the scope its own provided
   * requirements are answered in. */
  interface ISupply {
    readonly pkg: Package;
    readonly scope: IScope;
  }
  /** One dependent's bindings by name, over its own dependent's. */
  interface IScope {
    readonly id: number;
    readonly parent?: IScope;
    readonly bindings: Map<string, ISupply>;
  }
  const supplied = (scope: IScope | undefined, name: string): ISupply | undefined => {
    for (let at = scope; at !== undefined; at = at.parent) {
      const supply = at.bindings.get(name);
      if (supply !== undefined) {
        return supply;
      }
    }
    return undefined;
  };
  let scopes = 0;
  const top: IScope = { id: scopes++, bindings: new Map() };
  /* A direct member answers for its name: the first of that name, except
   * that a repository's package stands before a target's, and a target known
   * to build files answers for none. */
  for (const root of roots) {
    const held = top.bindings.get(root.packageName)?.pkg;
    if (!isPlainNode(root) && (held === undefined || (contentOf(held).builds !== undefined && contentOf(root).builds === undefined))) {
      top.bindings.set(root.packageName, { pkg: root, scope: top });
    }
  }

  const builder = new PackageGraphBuilder();
  /** @return true if `pkg` is wired the same way in scopes `a` and `b`,
   * otherwise false: each name anything below it wants supplied is answered in
   * both by nothing, or by one package itself wired the same way in the two
   * scopes answering it. A pair
   * in `assumed` is one this comparison is already deciding, and counts as
   * alike — a package supplied by itself round a cycle is one wiring. */
  const wiredAlike = (pkg: Package, a: IScope, b: IScope, assumed: Set<string>): boolean => {
    const pair = `${ids.get(pkg)}:${a.id}:${b.id}`;
    if (a === b || assumed.has(pair)) {
      return true;
    }
    assumed.add(pair);
    return wanted.get(pkg)!.every(name => {
      const left = supplied(a, name);
      const right = supplied(b, name);
      return left === undefined || right === undefined
        ? left === right
        : left.pkg === right.pkg && wiredAlike(left.pkg, left.scope, right.scope, assumed);
    });
  };
  const copies = new Map<Package, Array<{ scope: IScope; node: Package }>>();
  /** Copy `pkg` as its dependent's `scope` wires it: one node per distinct
   * wiring ({@link wiredAlike}). */
  const copy = (pkg: Package, scope: IScope): Package => {
    /* A package the collection takes as it stands keeps its bindings, and one
     * with no provided requirement at or below it is wired alike in every
     * scope, as it stands. */
    if (taken?.has(pkg) || wanted.get(pkg)!.length === 0) {
      return pkg;
    }
    const made = copies.get(pkg) ?? [];
    const held = made.find(other => wiredAlike(pkg, scope, other.scope, new Set()));
    if (held !== undefined) {
      return held.node;
    }
    const node = builder.copy(pkg);
    copies.set(pkg, [...made, { scope, node }]);
    const own: IScope = { id: scopes++, parent: scope, bindings: new Map() };
    /* Each dependency with what supplies it: an ordinary one is supplied by
     * what it is bound to, here; a provided one is decided below. */
    const edges = pkg.dependencies.map(dep => {
      const provided = dep.provided !== undefined;
      const supply: ISupply | undefined = !provided && dep.package !== undefined ? { pkg: dep.package, scope: own } : undefined;
      if (supply !== undefined) {
        own.bindings.set(supply.pkg.packageName, supply);
      }
      return { dep, provided, supply };
    });
    /* Decide every binding before copying anything below: how a dependency
     * is wired depends on all of them. */
    const bound = edges.map(({ dep, provided, supply }) => {
      if (!provided) {
        return { dep, supply };
      }
      const name = dependencyName(dep);
      /* Never answer an optional one with the package it is bound to (for a
       * built package, the copy it was compiled against): only with what the
       * consumer supplies or its installation holds. */
      const optional = dep.provided === "optional";
      const answer =
        supplied(scope, name) ??
        (dep.package !== undefined && !optional
          ? { pkg: dep.package, scope: own }
          : dep.reference instanceof ResolvableRef
            ? ((held): ISupply | undefined => held && { pkg: held, scope: top })(answering(name, dep.reference))
            : undefined);
      if (answer !== undefined) {
        own.bindings.set(name, answer);
      }
      return { dep, supply: answer };
    });
    builder.wire(
      node,
      /* A requirement nothing answers keeps its reference alone, unbound (an
       * optional one would otherwise keep the package it was built
       * against). */
      bound.map(({ dep, supply }) => (supply === undefined ? unbound(dep) : boundTo(dep, copy(supply.pkg, supply.scope))))
    );
    return node;
  };
  const result = sources.map((source): Resolved => {
    const pkg = packageIn(source);
    return pkg === undefined ? source : withPackage(source, copy(pkg, top));
  });
  builder.seal();
  return result;
}

/**
 * Collect, for each package, the provided names that it or anything it
 * reaches asks to be supplied, sorted: the names whose answers decide how its
 * subtree is wired.
 */
function providedNamesBelow(packages: Package[]): Map<Package, string[]> {
  const names = new Map(packages.map(pkg => [pkg, new Set(providedNames(pkg))]));
  const dependents = new Map<Package, Package[]>();
  for (const pkg of packages) {
    for (const dep of pkg.packages) {
      const held = dependents.get(dep);
      if (held === undefined) {
        dependents.set(dep, [pkg]);
      } else {
        held.push(pkg);
      }
    }
  }
  /* Carry each package's names up to its dependents, again from each that gains one. */
  const pending = packages.filter(hasProvided);
  for (let pkg = pending.pop(); pkg !== undefined; pkg = pending.pop()) {
    const own = names.get(pkg)!;
    for (const dependent of dependents.get(pkg) ?? []) {
      const theirs = names.get(dependent)!;
      const before = theirs.size;
      own.forEach(name => theirs.add(name));
      if (theirs.size > before) {
        pending.push(dependent);
      }
    }
  }
  return new Map([...names].map(([pkg, wanted]) => [pkg, [...wanted].sort()]));
}

/**
 * Resolve several source lists as ONE collection, so every reference across
 * them resolves together, and materialize them, returning the results
 * partitioned back per input list. Rejects where versions conflict, unless
 * `options` is permissive. For a collection made in one step, such as a tool
 * read to be run (`getGlobalRunnable`/`getRunnableProperty`, a command stage),
 * a command's `<` source, or `TargetContext.materializeSources`.
 *
 * `extracted` says, per list, whether its consumer extracts the files a
 * projection selects (so the list's projected references are
 * {@link fileRequests file requests}) rather than taking the package behind
 * it. Absent, no list is extracted. `instantiated` says, per list, whether its
 * consumer takes each package the list names as an
 * {@link instanceRequests instance}. Absent, no list is.
 */
export function collectLists(
  context: ResolutionContext,
  lists: SourceRef[][],
  options?: ResolutionOptions,
  extracted?: ReadonlyArray<boolean>,
  instantiated?: ReadonlyArray<boolean>
): Computable<Materialized[][]> {
  return resolveLists(context, lists, extracted, instantiated).then(({ lists: resolved, conflicts }) =>
    checked(conflicts, options?.resolutionMode === "permissive")
      .then(() => materializeLists(context, resolved))
      .then(materialized => materialized.map(list => list.map(({ source }) => source)))
  );
}

/**
 * Resolve several source lists as one collection, as {@link collectLists}
 * does, without materializing them, and leave the strict check to the caller:
 * `conflicts` is what conflicts in what was resolved. For a collection checked
 * only when it is given its content, and for a reading not checked at all.
 */
export function resolveLists(
  context: ResolutionContext,
  lists: Array<SourceRef | Unbuilt>[],
  extracted?: ReadonlyArray<boolean>,
  instantiated?: ReadonlyArray<boolean>,
  /** The lists read for their files and nothing more (`"files"`): a target
   * among them is no node and is built for its files, a repository's
   * reference is a {@link fileRequests file request}, and a package in hand
   * is taken as it stands. */
  reads?: ReadonlyArray<"files" | undefined>
): Computable<ResolvedLists> {
  return resolveListsFor(context, [context.usage], lists, extracted, instantiated, reads).then(([resolved]) => resolved);
}

/**
 * Resolve the same source lists as {@link resolveLists} does, once for each
 * of `usages`, a collection per usage, aligned with them. Where two usages
 * resolve the lists alike ({@link resolvedAlike}), they share one collection.
 */
export function resolveListsFor(
  context: Omit<ResolutionContext, "usage">,
  usages: ReadonlyArray<UsedFor>,
  lists: Array<SourceRef | Unbuilt>[],
  extracted?: ReadonlyArray<boolean>,
  instantiated?: ReadonlyArray<boolean>,
  reads?: ReadonlyArray<"files" | undefined>,
  /** Whether a source of the lists with no answer in this configuration (a
   * target with no rule for its operation, a reference its repository has no
   * entry for) is left out, its failure kept ({@link ResolvedLists.missing}). */
  skipMissing = false
): Computable<ResolvedLists[]> {
  /* A target is wired in as a node, with what it passes on. One whose files
   * alone a list takes is resolved and stays a reference: it joins no
   * resolution, and is built when the list is given its content. Each entry
   * opened from a written reference is resolved for that reference. */
  const markers: Markers = new Map();
  /* What a written source opens to, or, where it is left out, why: a target
   * whose own resolution answers that it has none in this configuration. */
  const wired = (written: SourceRef | Unbuilt, extracts: boolean, read: "files" | undefined): Computable<Opened[] | MissingEntry> => {
    /* A namespace named whole is taken as its root target, where it has one (a variant set, a catalog, a release). */
    const target = written instanceof NamespaceRef ? builtWhole(written) : written;
    const opened = opening(target, extracts, read);
    return !skipMissing || !(target instanceof TargetRef)
      ? opened
      : opened.catch((failure: Error): Computable<MissingEntry> =>
          /* The target's own resolution by its source, which the opening reached, says whether it was that. */
          target.source.resolvedTarget(target.name).then(
            (): never => {
              throw failure;
            },
            (error: Error): MissingEntry => {
              if (!(error instanceof NoEntryError)) {
                throw failure;
              }
              return { reference: target, error };
            }
          )
        );
  };
  const opening = (source: SourceRef | Unbuilt, extracts: boolean, read: "files" | undefined): Computable<Opened[]> => {
    return !(source instanceof TargetRef)
      ? Computable.resolve([{ source, reference: source instanceof ResolvableRef ? source : undefined }])
      : read === "files"
        ? source.nodes().then((): Opened[] => [{ source, reference: source }])
        : source
            .nodes()
            .then(unbuilt =>
              (extracts && unbuilt.some(each => each instanceof ProjectedPackage)
                ? [source]
                : consumeMarker(source, unbuilt, markers)
              ).map((each): Opened => ({ source: each, reference: source }))
            );
  };
  return Computable.forAll(
    lists.map((list, index) =>
      Computable.forAll(
        list.map(source => wired(source, extracted?.[index] === true, reads?.[index])),
        (...wiredSources: Array<Opened[] | MissingEntry>) => wiredSources
      )
    ),
    (...wiredLists: Array<Array<Opened[] | MissingEntry>>) => wiredLists
  ).then(wiredLists => {
    const opened = wiredLists.map(list => list.flatMap(each => (Array.isArray(each) ? each : [])));
    const missing = wiredLists.flat().filter((each): each is MissingEntry => !Array.isArray(each));
    const flat = opened.flat().map(({ source }) => source);
    /* The nodes as each usage reads them, each still resolved for its reference. */
    const sides = usages.map(usage => sidedNodes(flat, usage, markers));
    const resolve = (at: number): Computable<ResolvedLists> => {
      let index = 0;
      const sided = sides[at];
      return resolveBuiltLists(
        withUsage(context, usages[at]),
        opened.map(list => list.map(({ reference }) => ({ source: sided[index++], reference }))),
        extracted,
        instantiated,
        reads,
        markers,
        skipMissing
      ).then(resolved => ({ ...resolved, missing: [...missing, ...resolved.missing] }));
    };
    const [first] = usages;
    const held = resolve(0);
    return Computable.forAll(
      usages.map((usage, at) =>
        at === 0
          ? held
          : sides[at] !== flat || sides[0] !== flat
            ? resolve(at)
            : resolvedAlike(flat, first, usage).then(alike => (alike ? held : resolve(at)))
      ),
      (...resolved: ResolvedLists[]) => resolved
    );
  });
}

/**
 * @return true if a collection of `sources`, which neither usage changes
 * ({@link sidedNodes}), resolves alike for the usages `a` and `b` (every
 * reader its requests are addressed to gives both one
 * {@link RepositoryReader.environmentKey environment}), otherwise false.
 */
function resolvedAlike(sources: Array<SourceRef | Unbuilt>, a: UsedFor, b: UsedFor): Computable<boolean> {
  const requests = gatherRequirements(sources).requests.filter(request => !resolvedApart(request));
  const readers = [...new Set(requests.map(({ reference }) => reference.source))];
  return Computable.forAll(
    readers.map(reader =>
      Computable.forAll([reader.environmentKey(a), reader.environmentKey(b)], (left: string, right: string) => left === right)
    ),
    (...agree: boolean[]) => agree.every(each => each)
  );
}

/**
 * Reject with the failure of a reference among `unanswered`, each with no
 * answer in this configuration, that is not among `skipped`, attributed to
 * the reference; resolve where there is none.
 */
function refuseUnanswered(
  unanswered: ReadonlyMap<ResolvableRef, NoEntryError>,
  skipped: ReadonlySet<ResolvableRef>
): Computable<void> {
  const refused = [...unanswered]
    .filter(([reference]) => !skipped.has(reference))
    .map(([reference, error]) => new RequirementResolutionError([reference], error));
  return refused.length === 0 ? Computable.resolve(undefined) : Computable.reject(MultiError.of(refused));
}

/** An entry of a collection left out as having no answer in its configuration, and why. */
export interface MissingEntry {
  readonly reference: Reference;
  readonly error: Error;
}

/** One source of a list as opened for resolution, and the written reference
 * it is resolved for: none where it is content in hand. */
interface Opened {
  readonly source: SourceRef | Unbuilt;
  readonly reference: Reference | undefined;
}

/**
 * Source lists resolved as one collection: each list's sources resolved, each
 * with the written reference it was resolved for (a repository's or a
 * target's, none for content in hand), and what conflicts in the collection.
 */
export interface ResolvedLists {
  readonly lists: Array<Array<{ readonly source: Resolved; readonly reference?: Reference }>>;
  readonly conflicts: Conflicts;
  /** Find what conflicts among `shipped`, some of what the collection
   * resolved, used together without the rest. */
  conflictsAmong(shipped: ReadonlyArray<Resolved>): Computable<Conflicts>;
  /** The collection the lists were resolved as. */
  readonly collection: ResolvedCollection;
  /** The entries left out as having no answer in the configuration, where the lists were resolved to leave them out. */
  readonly missing: ReadonlyArray<MissingEntry>;
}

/**
 * Resolve opened lists as one collection ({@link resolveBuilt}), and
 * partition the result back per list, each entry with the written reference
 * it was resolved for. File requests are the projected references of the
 * `extracted` lists and the references of the lists `reads` reads for files;
 * instances are the packages of the `instantiated` lists and the packages in
 * hand of the lists read for files. A source that another list reads for its
 * packages is neither.
 */
function resolveBuiltLists(
  context: ResolutionContext,
  opened: Opened[][],
  extracted?: ReadonlyArray<boolean>,
  instantiated?: ReadonlyArray<boolean>,
  reads?: ReadonlyArray<"files" | undefined>,
  markers?: Markers,
  skipMissing = false
): Computable<ResolvedLists> {
  const lists = opened.map(list => list.map(({ source }) => source));
  const forFiles = lists.filter((_, index) => reads?.[index] === "files").flat();
  const others = lists.filter((_, index) => reads?.[index] !== "files");
  const packaged = new Set<SourceRef | Unbuilt>(others.flat());
  const files = new Set<ResolvableRef>([
    ...(extracted === undefined
      ? []
      : fileRequests(lists.filter((_, index) => extracted[index]).flat(), lists.filter((_, index) => !extracted[index]).flat())),
    ...forFiles.filter((source): source is ResolvableRef => source instanceof ResolvableRef && !packaged.has(source)),
  ]);
  const instances = new Set<ResolvableRef | Package>([
    ...(instantiated === undefined ? [] : instanceRequests(lists.filter((_, index) => instantiated[index]).flat())),
    ...forFiles.filter(isPackage).filter(pkg => !packaged.has(pkg)),
  ]);
  /* The versions another collection chose among the lists, by the reference that names each. */
  const frozen = new Map(
    opened
      .flat()
      .flatMap(({ source, reference }): Array<[Package, Reference]> =>
        isPackage(source) && isSelection(source) && reference !== undefined ? [[source, reference]] : []
      )
  );
  return resolveBuilt(context, lists, files, instances, markers, frozen, skipMissing).then(
    ({ resolved, counts, conflicts, conflictsAmong, collection, missing }) => {
      /* A source resolves to one entry, or to none: a `?` alternate. */
      const partitioned: ResolvedLists["lists"] = [];
      let source = 0;
      let index = 0;
      for (const list of opened) {
        const entries = list.flatMap(({ reference }, at) =>
          resolved.slice(index, (index += counts[source + at])).map(each => ({ source: each, reference }))
        );
        partitioned.push(entries);
        source += list.length;
      }
      return { lists: partitioned, conflicts, conflictsAmong, collection, missing };
    }
  );
}

/**
 * Gather a request for every reference among `sources` and every reference
 * the packages among them carry: a package's unbound requirement is its
 * reference, and one bound to a target's node or a package in hand is
 * followed into that package. There is one request per reference. One among
 * the sources themselves is the collection's own (`as: "package"`) whoever
 * else carries it; any other is `"carried"`.
 *
 * Left out: a carried reference with projections (it names files) or marked
 * `?` (its writer's collection point's); an optional provided requirement; a
 * requirement bound to a reader's selection (taken as bound, see
 * {@link gatherRequirements}); and a node known to build no package.
 */
function gatherReferences(sources: Array<SourceRef | Unbuilt>): PackageRequest[] {
  return gatherRequirements(sources).requests;
}

/**
 * Gather the requests {@link gatherReferences} does, and:
 * - `locals`: the packages the sources hold, and those reached through
 *   requirements bound to something other than a reader's selection: each
 *   a candidate of every resolution here, its carried references its own
 *   requirements;
 * - `own`: those of `locals` the sources hold outright;
 * - `pins`: the pins that requirements bound to a reader's selection make
 *   ({@link takenPins}), but on a name the sources force with `!`.
 */
function gatherRequirements(
  sources: Array<SourceRef | Unbuilt>,
  frozen: ReadonlyMap<Package, Reference> = new Map()
): {
  requests: PackageRequest[];
  locals: Package[];
  own: Set<Package>;
  /** The readers' selections the sources reach through bound requirements, taken
   * as they stand: each a pin of the reader's resolution here. */
  pins: Pin[];
  /** The resolutions that chose those selections. */
  resolutions: Set<Resolution>;
} {
  const locals: Package[] = [];
  const pins: Pin[] = [];
  const pinned = new Set<Package>();
  const resolutions = new Set<Resolution>();

  /* Those of them the sources hold outright: the collection's own
   * requirements, as a reference among the sources is. */
  const own = new Set<Package>();
  const references: ResolvableRef[] = [];
  const direct = new Set<ResolvableRef>();
  const visited = new Set<ResolvableRef | Package>();
  const gather = (source: SourceRef | Unbuilt | Package | Reference, carried: boolean): void => {
    if (source instanceof ResolvableRef) {
      if (!carried) {
        direct.add(source);
      }
      if ((!carried || (source.projections.length === 0 && source.override !== "alternate")) && !visited.has(source)) {
        visited.add(source);
        references.push(source);
      }
    } else if (source instanceof ResolvedNode && source.content.plain === true) {
      /* Known to be no package: it claims no name and requires nothing. */
    } else if (isPackage(source) && !visited.has(source)) {
      /* A package held or built here: what it carries is its own
       * requirements. One bound to nothing is its reference, asked here; one
       * bound to a reader's selection is taken as bound; one bound to a
       * target's node or to a package in hand leads into that. */
      visited.add(source);
      locals.push(source);
      if (!carried) {
        own.add(source);
      }
      for (const dep of source.dependencies) {
        const provided = dep.provided;
        if (provided === "optional") {
          continue;
        }
        const bound = dep.package;
        if (bound === undefined) {
          gather(dep.reference, true);
        } else if (isSelection(bound)) {
          /* Bound to a reader's selection by whatever resolved this package:
           * taken as it stands, a pin of the batch — unless the requirement is a
           * provided requirement, whose binding is the offer the consumer may
           * replace, neither pinned nor asked again. */
          if (provided === undefined) {
            take(bound, source);
          } else if (bound.content.resolution !== undefined) {
            resolutions.add(bound.content.resolution);
          }
        } else {
          gather(bound, true);
        }
      }
    } else if (source instanceof FileSetRef) {
      /* A pending projection's base carries its references, resolved here
       * like any package's. */
      gather(source.source, carried);
    } else if (source instanceof ProjectedPackage) {
      gather(source.base, carried);
    }
  };
  /* A node bound into a package here by another collection is taken as it
   * stands, with what it reaches through its dependencies: each reader's
   * selection among them a pin, reached through `via`. */
  const take = (node: Package, via: Reference | Package): void => takenPins(node, via, pins, pinned, resolutions);
  for (const source of sources) {
    const via = isPackage(source) ? frozen.get(source) : undefined;
    if (via === undefined) {
      gather(source, false);
    } else {
      take(source as Package, via);
    }
  }
  const requests = references.map((reference): PackageRequest => ({ reference, as: direct.has(reference) ? "package" : "carried" }));
  /* A name the collection forces with `!` is the forced version's, whatever
   * another collection pinned it to. */
  const forced = new Set([...direct].filter(reference => reference.override === "force").map(reference => reference.localName));
  return { requests, locals, own, pins: pins.filter(pin => !forced.has(pin.selection.localName)), resolutions };
}

/**
 * Gather into `pins` the pins the package `pkg`, taken as another collection
 * bound it, makes for whatever reaches it through `via`: each reader's
 * selection among itself and what it reaches through bound dependencies,
 * other than provided ones, whose binding is the consumer's to make; and into
 * `resolutions` the resolutions that chose them. `seen` holds what was
 * gathered already.
 */
function takenPins(pkg: Package, via: Reference | Package, pins: Pin[], seen: Set<Package>, resolutions: Set<Resolution>): void {
  if (seen.has(pkg)) {
    return;
  }
  seen.add(pkg);
  if (isSelection(pkg)) {
    pins.push({ selection: pkg.content.selection!, via });
    if (pkg.content.resolution !== undefined) {
      resolutions.add(pkg.content.resolution);
    }
  }
  for (const dep of pkg.dependencies) {
    if (dep.provided === undefined && dep.package !== undefined) {
      takenPins(dep.package, via, pins, seen, resolutions);
    }
  }
}

/** Group `requests` by repository, in the order each was asked. */
function groupRequests(requests: ReadonlyArray<PackageRequest>): Map<RefSource, PackageRequest[]> {
  const groups = new Map<RefSource, PackageRequest[]>();
  for (const request of requests) {
    groups.set(request.reference.source, [...(groups.get(request.reference.source) ?? []), request]);
  }
  return groups;
}

/** Get the resolved sources an answer stands for: itself, or none for a `?`
 * alternate (answered by its own reference), which installs nothing. */
function resolvedAs(delivery: Resolved | ResolvableRef): Resolved[] {
  return delivery instanceof ResolvableRef ? [] : [delivery];
}

/** @return true if `request` is for a package its reference only permits (a
 * `?` alternate), otherwise false. Such a request installs nothing, and is
 * answered by its own reference. */
function installsNothing(request: PackageRequest): boolean {
  return request.reference.override === "alternate" && request.as === "package";
}

/** @return true if `request` is answered apart from its reader's joint
 * batch (an instance, or a request for files), otherwise false. */
function resolvedApart(request: PackageRequest): boolean {
  return request.as === "instance" || request.as === "files";
}

/**
 * Resolve `requests`, each repository's as one batch ({@link resolveBatch}),
 * and apply what each reference states to its answer
 * ({@link ResolvableRef.applyTo}). A `?` alternate is answered by its own
 * reference. A repository with a resolution in `collection` answers its batch
 * from it. A request for files joins no resolution: it is answered on its
 * own.
 *
 * @return what each reference resolved to, by reference (`finished`), and
 * the references with no answer in this configuration, each with why
 * (`unanswered`), which `finished` answers with the reference itself.
 */
function resolveRequests(
  context: ResolutionContext,
  requests: ReadonlyArray<PackageRequest>,
  collection: Pick<ResolvedCollection, "resolutions">
): Computable<{ finished: Map<ResolvableRef, Resolved | ResolvableRef>; unanswered: Map<ResolvableRef, NoEntryError> }> {
  const { resolutions } = collection;
  const batches = [
    ...groupRequests(requests.filter(request => request.as !== "files")),
    ...requests
      .filter(request => request.as === "files")
      .map((request): [RefSource, PackageRequest[]] => [request.reference.source, [request]]),
  ];
  return Computable.forAll(
    batches.map(([repository, batch]) => resolveBatch(context, repository, batch, resolutions.get(repository))),
    (...results: Array<FileSet | ResolvedNode | NoEntryError>[]) => {
      const finished = new Map<ResolvableRef, Resolved | ResolvableRef>();
      const unanswered = new Map<ResolvableRef, NoEntryError>();
      /* A failure to apply what the reference states (a rename of files) is attributed to the reference. */
      const finish = (request: PackageRequest, resolved: FileSet | ResolvedNode): Resolved | ResolvableRef => {
        const { reference } = request;
        try {
          /* A rename on a request the joint resolution answered is the name it selected it under, which `resolved` has. */
          return (resolvedApart(request) ? reference : reference.withoutRename()).applyTo(resolved);
        } catch (err) {
          throw new RequirementResolutionError([reference], toError(err));
        }
      };
      batches.forEach(([, batch], batchIndex) =>
        batch.forEach((request, index) => {
          const result = results[batchIndex][index];
          if (result instanceof NoEntryError) {
            unanswered.set(request.reference, result);
          }
          finished.set(
            request.reference,
            installsNothing(request) || result instanceof NoEntryError ? request.reference : finish(request, result)
          );
        })
      );
      return { finished, unanswered };
    }
  );
}

/**
 * @return true if `pkg` is what `reference` names (a version its repository's
 * format accepts for the requirement the reference states, or a package with
 * no version), otherwise false. Asked of a package already known by the name
 * the reference is required under. A reference whose repository resolves no
 * versions is answered by nothing.
 */
function answers(reference: ResolvableRef, pkg: Package): boolean {
  const source = reference.source;
  if (!isRepositoryReader(source)) {
    return false;
  }
  if (pkg.version === undefined) {
    /* A package with no version is built in the project, and answers any
     * requirement on its name. */
    return true;
  }
  const { format } = source;
  try {
    return format.satisfies(format.parseVersion(pkg.version), constraintOf(format, reference.versionConstraint));
  } catch {
    return false;
  }
}

/**
 * How a collection point treats a package at several versions. `"strict"`
 * (the default): a package shipped at more than one version, from any source,
 * is refused unless each version is sanctioned ({@link findConflicts}).
 * `"permissive"`: several versions
 * are accepted, each nested where it is required; for a closure run as a
 * program (a runnable's install). The framework gives it to a single-surface
 * collection (`collectLists`, `materializeShallow`); a rule's own
 * requirements state it with `permissive` (`ResolutionSpec`).
 */
export interface ResolutionOptions {
  resolutionMode?: "strict" | "permissive";
}

/** The mode of every launch-bound materialization: the runnable accessors, a
 * command stage's tool, the `run` verb's own name. */
export const PERMISSIVE_RESOLUTION: ResolutionOptions = { resolutionMode: "permissive" };

/**
 * Run `deliver`, the work one reference asks of its repository, and attribute
 * any failure, thrown or rejected, to the written reference: it is thrown or
 * rejected in turn as a {@link RequirementResolutionError}, which the driver
 * reports at the requirement as written (`@npm:pkg:ver`, `@catalog:name`).
 */
export function attributedTo<T>(reference: ResolvableRef, deliver: () => Computable<T>): Computable<T> {
  try {
    return deliver().catch(err => {
      throw new RequirementResolutionError([reference], toError(err));
    });
  } catch (err) {
    throw new RequirementResolutionError([reference], toError(err));
  }
}
