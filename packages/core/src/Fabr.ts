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

import { PROJECT_FILENAME } from "./core/Constants";
import { BuildCache } from "./core/BuildCache";
import { Computable, ComputableSource, ComputableState } from "./core/Computable";
import { AbsolutePathSource } from "./core/AbsolutePathSource";
import { FSFileSource } from "./core/FSFileSource";
import { IndexedFileSource } from "./core/IndexedFileSource";
import { cacheDamageIn, FabrError, MultiError, toError } from "./core/Errors";
import { refuseNamespaces } from "./core/NamespaceRef";
import { Dependency, hasOwnRequirements, isPackage, ownRequirements, Package, ResolvedNode } from "./core/PackageFileSet";
import { Reference } from "./core/Reference";
import { ProjectedPackage, Resolved } from "./core/PackageFileSet";
import { SourceRef } from "./core/Namespace";
import type { PackageFormat } from "./resolver/PackageFormat";
import { TargetRef } from "./core/TargetRef";
import { EXTENDS_KEY, ResolvedRequirements } from "./context/index";
import { getSourceFileSource, SourceFileSource } from "./core/SourceFileSource";
import { WatchController } from "./core/WatchController";
import { BuildContext } from "./context/index";
import type { INameValue } from "./model/AST";
import { BuildModel } from "./model/BuildModel";
import { BuildCycle, ExecutionContext, hostFiles } from "./model/ExecutionContext";
import { reportFailure } from "./model/ErrorFormatter";
import { coreContribution, ILoadOptions, loadProject } from "./model/Loader";
import { hostDeclarations } from "./model/HostDeclarations";
import { hostTriple } from "./support/Platform";
import type { PluginContribution } from "./rules/Types";
import { SyncSource } from "./rules/BuildSync";
import { Diagnostic, Log } from "./support/Log";
import { DESCRIPTION_FILE, type IDescription, toDescription } from "./context/Description";
import { readJsonFile } from "./support/Json";

const DIAG_WATCH_WARNING = Diagnostic.Warn<{ message: string }>("{message}");
const DIAG_CACHE_REPAIRED = Diagnostic.Warn<{ damage: string }>("{damage}; removed what named it, and evaluating again");

/** The time, in milliseconds, a watched tree must be free of filesystem
 *  events before a rebuild starts; each event restarts it. */
export const WATCH_QUIET_MS = 100;

/** The options a {@link Fabr} run is made with. */
export interface IFabrOptions {
  /** Root of the project source tree (the directory holding PROJECT.fabr). */
  sourceRoot: string;
  /** The build cache directory. */
  cacheRoot: string;
  /** The run's diagnostic log, which the driver renders. */
  log: Log;
  /** Watch the source tree: filesystem changes become build cycles. */
  watch?: boolean;
  /** The environment fabr was started with, which `ENV` declares, each value masked. */
  environment?: ReadonlyMap<string, string>;
  /** Read every optional lib of each plugin the project uses, as though the
   * project included it (see {@link ILoadOptions}). */
  includeOptionalLibs?: boolean;
  /** Revalidate every mutable fetched document once this run, whatever its
   * freshness (`--refresh`; see {@link BuildCache}). */
  refresh?: boolean;
  /** How many slots the run's process limit has (see
   * {@link ExecutionContext.processLimit}); one per CPU where absent. */
  processSlots?: number;
}

/**
 * Make one fabr run: the interface a driver (the CLI, an IDE, an embedder)
 * runs the engine through. Construction opens the build cache at
 * `cacheRoot`, reads the project tree at `sourceRoot` and, with `watch`,
 * starts watching it, and makes the {@link ExecutionContext} every
 * configuration of the run shares.
 *
 * A driver then:
 * - subscribes to build events through `execution.onBuildEvent`, which carry
 *   all progress, the end of each build cycle included;
 * - calls {@link evaluate} with an operation (such as
 *   {@link buildOperation} or {@link testOperation}) over the loaded model,
 *   and renders its result and failures itself;
 * - when watching, shuts down by awaiting `controller.close()`, and otherwise
 *   awaits {@link maybeCollectGarbage} before it exits.
 *
 * At the end of each build cycle the run saves the source index (and, when
 * watching, then runs {@link maybeCollectGarbage}). Exit codes, signals and
 * the terminal are the driver's.
 */
export class Fabr {
  /** The context the run's configurations share: the cache, the log and the build-event stream. */
  public readonly execution: ExecutionContext;
  /** The project source tree, through which the driver writes files back into
   *  it (the execution holds it as a plain FileSource). */
  public readonly sourceFileSource: SourceFileSource;
  /** The host's files read in place, whose index this run keeps (see {@link ExecutionContext.hostFileSource}). */
  private readonly hostFileSource: AbsolutePathSource<IndexedFileSource>;
  /** Core's contribution to the model: STD.fabr, and the declarations of the machine fabr runs on (`HOST`, `ENV`). */
  private readonly core: PluginContribution;
  /** How the project is read. */
  private readonly loadOptions: ILoadOptions;
  /** The watch controller, present when watching; the driver shuts the run down through {@link WatchController.close}. */
  public readonly controller?: WatchController;
  /** The run's build-cycle counter, which {@link maybeCollectGarbage} watches to stop early. */
  private readonly cycle: BuildCycle;
  /** The run's diagnostic log. */
  private readonly log: Log;

  constructor(options: IFabrOptions) {
    this.core = { ...coreContribution(), contents: hostDeclarations(hostTriple(), options.environment ?? new Map()) };
    this.loadOptions = { includeOptionalLibs: options.includeOptionalLibs };
    this.log = options.log;
    const cache = new BuildCache(options.cacheRoot, options.log, undefined, options.refresh);
    /* The controller advances it per batch of changes applied; the execution
     * reads it to emit the cycle boundaries. */
    const cycle = new BuildCycle();
    this.cycle = cycle;
    /* Watcher errors are reported as failures; its notices are logged as warnings. */
    this.controller = options.watch
      ? new WatchController(
          WATCH_QUIET_MS,
          undefined,
          err => reportFailure(options.log, err),
          () => cycle.advance(),
          message => options.log.log(DIAG_WATCH_WARNING, { message })
        )
      : undefined;
    this.sourceFileSource = getSourceFileSource(options.sourceRoot, cache, this.controller);
    this.hostFileSource = hostFiles(cache, this.controller);
    this.execution = new ExecutionContext(
      cache,
      options.log,
      this.sourceFileSource,
      new AbsolutePathSource(root => new FSFileSource(root)),
      cycle,
      this.hostFileSource,
      undefined,
      options.processSlots
    );
    /* Save the source and host indexes at each cycle-end, which comes even
     * where no result changed (a file touched but not edited changes the
     * index's rows), and once more, unconditionally, when the watch controller
     * closes. Under watch, run the daily cache trim once the source index is
     * saved; a one-shot run's driver runs the trim itself. */
    this.execution.onBuildEvent(event => {
      if (event.kind === "cycle-end") {
        this.persistHostIndexes();
        const persisted = this.sourceFileSource.persistIndex();
        if (this.controller) {
          persisted.then(() => this.maybeCollectGarbage());
        }
      }
    });
    this.controller?.track(
      () =>
        new Promise<void>(resolve =>
          Computable.forAll([this.sourceFileSource.persistIndex(true), this.persistHostIndexes(true)], () => undefined).then(
            () => resolve(),
            () => resolve()
          )
        )
    );
  }

  /** Save the index of each filesystem root the host's files were read under; with `flush`, unconditionally. */
  private persistHostIndexes(flush = false): Computable<void> {
    return Computable.forAll(
      this.hostFileSource.sources.map(source => source.persistIndex(flush)),
      () => undefined
    );
  }

  /**
   * Load the project and evaluate `operation` over its model, as the run's
   * evaluation: each time it settles (again, under watch) the current build
   * cycle ends, with a cycle-end build event saying whether it failed. Once it
   * settles, the source and host indexes are saved.
   *
   * The result is `operation`'s, or, with `after`, what `after` makes of it
   * once the cycle has ended (a one-shot verb's takeover); it rejects where
   * loading the project fails or either does.
   *
   * Where the evaluation or `after` fails holding a {@link CacheDamagedError},
   * the damage is repaired and the project loaded and evaluated again, the
   * damaged evaluation dropped; its failure is not the result (see
   * {@link repairingEvaluation}).
   */
  public evaluate<T, R = T>(operation: (model: BuildModel) => Computable<T>, after?: (value: T) => Computable<R>): Computable<R> {
    const { evaluation, result } = repairingEvaluation(
      () => loadProject(this.execution, PROJECT_FILENAME, this.core, this.loadOptions).then(operation),
      this.log,
      after
    );
    this.execution.observeEvaluation(evaluation);
    const persisted = evaluation.finally(() =>
      Computable.forAll([this.sourceFileSource.persistIndex(), this.persistHostIndexes()], () => undefined)
    );
    return after === undefined ? (persisted as Computable<unknown> as Computable<R>) : persisted.then(() => result);
  }

  /**
   * Trim the cache if its daily trim is due (see
   * {@link BuildCache.maybeCollectGarbage}); otherwise do nothing. The trim
   * stops early where a new build cycle starts. Under watch the run calls this
   * itself at each cycle-end; a one-shot driver calls it at the end of the run
   * (after the program exits, for `run` and `shell`) and awaits it before
   * exiting.
   */
  public maybeCollectGarbage(): Computable<void> {
    const startedAt = this.cycle.current;
    return this.execution.buildCache.maybeCollectGarbage({
      shouldAbort: () => this.cycle.current !== startedAt,
    });
  }
}

/**
 * Throw where any of `resolved` (what `ref` resolved to) is a selection of a
 * target's files rather than the whole target.
 */
export function requireWhole(ref: INameValue, resolved: ReadonlyArray<Resolved>): void {
  for (const source of resolved) {
    if (source instanceof ProjectedPackage && hasOwnRequirements(source.base)) {
      const name = source.base.packageName;
      throw new FabrError(`'${ref.value.toDisplayString()}' selects files of '${name}'`).withHelp(
        `name it without the selection: '${name}'`
      );
    }
  }
}

/**
 * Build what each of `refs` names under `config`'s operation, by materializing
 * it. Each must be a name the project declares (a target, a global, a
 * repository), with any `<k=v>` on it. Each result rejects where any name is
 * a path, a pattern or a selection of a target's files, or not declared
 * (and then none is built), or where what it names is a namespace.
 */
function build(config: BuildContext, refs: INameValue[]): Computable<SourceRef[]>[] {
  const declared = requireAllDeclared(config, refs);
  return refs.map(ref => declared.then(() => config.materialize(ref)).then(sources => refuseNamespaces(sources)));
}

/** Refuse `refs` where any of them is not a name the project declares. */
function requireAllDeclared(config: BuildContext, refs: INameValue[]): Computable<void> {
  return Computable.forAll(
    refs.map(ref =>
      requireDeclared(config, ref, false, "'build' and 'test' act on a declared target or global; read files with ls, cat or cp")
    ),
    () => undefined
  );
}

/**
 * Refuse `ref` where it is not a name the project declares, or, with
 * `prefix`, a name within one ({@link BuildContext.isDeclared}), `help`
 * saying what may be named instead.
 */
function requireDeclared(config: BuildContext, ref: INameValue, prefix: boolean, help: string): Computable<void> {
  return config.isDeclared(ref, prefix).then(declared => {
    if (declared) {
      return undefined;
    }
    /* Resolving it rejects a name that names nothing, with suggestions;
     * anything else is refused here, as a selection of a target's files or as
     * not declared. */
    return config.resolve(ref).then((resolved): void => {
      requireWhole(ref, resolved.denoted);
      throw new FabrError(`'${ref.value.toDisplayString()}' is not a name the project declares`).withHelp(help);
    });
  });
}

/**
 * Resolve `ref` under `config` to what it names, titled `title`, as `deps`,
 * `audit` and `sbom` read their names. It must be a name the project declares
 * or a name within one (a repository's reference, `@npm:express:4.19.2`);
 * a path, a pattern and a selection of a target's files are refused.
 */
export function resolvedName(config: BuildContext, ref: INameValue, title: string): Computable<ResolvedName> {
  return requireDeclared(
    config,
    ref,
    true,
    "name a declared target, global or catalog, or a repository's package; read files with ls, cat or cp"
  )
    .then(() => config.resolve(ref))
    .then(resolved => {
      requireWhole(ref, resolved.denoted);
      return { title, resolved };
    });
}

/**
 * Build what each of `refs` names under `config`'s operation (the `build`
 * verb), and yield what each built, in order. Each must be a name the project
 * declares, with any `<k=v>` on it; a path, a pattern, a selection of a
 * target's files or an undeclared name is refused, and refusing any one
 * builds none. A `sync` target's build also packages every member it
 * publishes, publishing nothing. Rejects where any name is refused or any
 * build fails.
 */
export function buildOperation(config: BuildContext, refs: INameValue[]): Computable<SourceRef[][]> {
  return Computable.forAll(build(config, refs), (...results: SourceRef[][]) =>
    Computable.forAll(results.map(realiseNamespaces), () => results)
  );
}

/** What {@link testOperation} built of one name: the sources built, its test
 * report among them, and the error of each target among it that failed. */
export interface ITestedName {
  readonly sources: SourceRef[];
  readonly failures: Error[];
}

/**
 * Build what each of `refs` names under `config`'s operation (the `test`
 * verb, which runs the tests), and yield what each built, in order, its test
 * report among it (`getTestReport` reads it). A target that fails to build is
 * left out of its name's sources, and its error is among the name's failures;
 * a name that fails as a whole has no sources and its error alone. Names are
 * refused as for {@link buildOperation}: rejects where any name is refused,
 * and with the failures holding a {@link CacheDamagedError} where any does.
 */
export function testOperation(config: BuildContext, refs: INameValue[]): Computable<ITestedName[]> {
  return requireAllDeclared(config, refs).then(() =>
    Computable.forAll(
      refs.map(ref =>
        config
          .materializeEach(ref)
          .then(({ sources, failures }): ITestedName => ({ sources: refuseNamespaces(sources), failures }))
          .catch((err): ITestedName => ({ sources: [], failures: [toError(err)] }))
      ),
      (...tested: ITestedName[]): ITestedName[] => {
        /* Damage to the cache is the evaluation's to repair, before anything
         * reports what was built. */
        const damaged = tested.flatMap(({ failures }) => failures).filter(failure => cacheDamageIn(failure).length > 0);
        if (damaged.length > 0) {
          throw MultiError.of(damaged);
        }
        return tested;
      }
    )
  );
}

/**
 * Build everything the build action of each of `refs` reads, under `config`'s
 * operation, performing none of the actions: for `fabr build` on a target
 * whose type only tests, everything its test run needs short of running it.
 * A name whose rule yields content rather than a build action is built
 * outright. Names are refused as by {@link buildOperation}; rejects where any
 * name is refused or any target fails to build.
 */
export function prepareOperation(config: BuildContext, refs: INameValue[]): Computable<void> {
  return requireAllDeclared(config, refs).then(() =>
    Computable.forAll(
      refs.map(ref =>
        config
          .getAction(ref)
          .then(action => (action === undefined ? config.materialize(ref).then(sources => refuseNamespaces(sources)) : undefined))
      ),
      () => undefined
    )
  );
}

/** A name as written, and what it resolved to. */
export interface ResolvedName {
  readonly title: string;
  readonly resolved: ResolvedRequirements;
}

/**
 * @return the packages `name` resolved to, or undefined where it names a
 * declaration's requirements (a catalog's).
 *
 * Throws a FabrError where it resolves to nothing or to something that is not
 * a package, such as files.
 */
export function namedPackages({ title, resolved }: ResolvedName): Package[] | undefined {
  if (!isDenoted(resolved)) {
    return undefined;
  }
  const { denoted } = resolved;
  const pkgs = denoted.filter(isPackage);
  if (denoted.length === 0 || pkgs.length !== denoted.length) {
    throw new FabrError(
      `'${title}' resolves to ${denoted.length === 0 ? "nothing" : "something that is not a package"}; name a target or a package`
    );
  }
  return pkgs;
}

/** A source among what a target requires, with where it was required. */
export interface RequiredSource {
  /** The target whose rule requires it: the target itself, or what its rule
   * builds under the target's own name. */
  readonly part: ResolvedNode;
  /** The requirement it is among. */
  readonly requirement: string;
  readonly source: Resolved;
  /** The reference it was resolved for, where it was resolved for one. */
  readonly reference: Reference | undefined;
}

/**
 * List what `target` requires: the sources among its rule's requirements, and
 * among the requirements of what its rule builds under the target's own name
 * (a rule block's result, the target under another operation), which is part
 * of the target, not something it requires. `parts` are the targets walked,
 * `target` first. Each source is listed once: the copies of one node (each
 * part reads its own) by their content key, a reference to a target by what
 * it names.
 */
export function requiredSources(target: ResolvedNode): { parts: ResolvedNode[]; required: RequiredSource[] } {
  const parts: ResolvedNode[] = [];
  const required: RequiredSource[] = [];
  const first = firstOfEach();
  const walk = (part: ResolvedNode): void => {
    parts.push(part);
    for (const [requirement, entries] of ownRequirements(part)?.entries ?? []) {
      entries.forEach(({ source, reference }) => {
        if (source instanceof ResolvedNode && source.content.builds === target.content.builds) {
          if (hasOwnRequirements(source) && !parts.includes(source)) {
            walk(source);
          }
          return;
        }
        if (first(source)) {
          required.push({ part, requirement, source, reference });
        }
      });
    }
  };
  walk(target);
  return { parts, required };
}

/**
 * List the sources among `resolved`, the requirements of a declaration that
 * is no target (a catalog's), each once, as {@link requiredSources} lists a
 * target's.
 */
export function declaredSources(resolved: ResolvedRequirements): Array<Omit<RequiredSource, "part">> {
  const first = firstOfEach();
  return [...resolved.entries].flatMap(([requirement, entries]) =>
    entries.flatMap(({ source, reference }) => (first(source) ? [{ requirement, source, reference }] : []))
  );
}

/** @return true if `resolved` is what a name denotes ({@link ResolvedRequirements.of}), otherwise false: it is a declaration's requirements. */
export function isDenoted(resolved: ResolvedRequirements): boolean {
  return resolved.entries.has("");
}

/** Make a test of whether a source is the first of its kind seen: the copies of one node by their content key, a reference to a target by what it names. */
function firstOfEach(): (source: Resolved) => boolean {
  const seen = new Set<unknown>();
  return source => {
    const identity =
      source instanceof TargetRef
        ? [source.toString(), ...source.projections.map(({ pattern, prefix }) => [prefix, pattern.toUnmaskedString()].join(" "))].join(
            ":"
          )
        : source instanceof ResolvedNode
          ? source.content.key
          : source;
    if (seen.has(identity)) {
      return false;
    }
    seen.add(identity);
    return true;
  };
}

/** List the edges to the packages among `entries` that were resolved for a
 * reference, each with that reference. A node known to be no package
 * (`content.plain`) gives none. */
export function edgesOf(entries: ReadonlyArray<{ readonly source: Resolved; readonly reference?: Reference }>): Dependency[] {
  return entries.flatMap(({ source, reference }): Dependency[] =>
    isPackage(source) && !(source instanceof ResolvedNode && source.content.plain) && reference !== undefined
      ? [{ reference, package: source }]
      : []
  );
}

/**
 * List the edges a name's dependencies start from: for one target, the
 * packages among what it requires ({@link requiredSources}); for a
 * declaration's requirements, the packages among them ({@link
 * declaredSources}); for anything else, the packages among what the name
 * denotes.
 */
export function rootEdges(resolved: ResolvedRequirements): Dependency[] {
  if (!isDenoted(resolved)) {
    return edgesOf(declaredSources(resolved));
  }
  const [only] = resolved.denoted;
  if (resolved.denoted.length === 1 && hasOwnRequirements(only)) {
    return requiredEdges(only);
  }
  return edgesOf(resolved.entries.get("") ?? []);
}

/** List the edges to the packages among what `target` requires ({@link requiredSources}). */
export function requiredEdges(target: ResolvedNode): Dependency[] {
  return edgesOf(requiredSources(target).required);
}

/**
 * Resolve the edges to the targets `target` requires for their files: one per
 * {@link TargetRef} among {@link requiredSources}, its reference that one.
 * What they build becomes part of what `target` builds.
 */
export function targetsReadForFiles(target: ResolvedNode): Computable<Dependency[]> {
  const refs = requiredSources(target).required.flatMap(({ source }) => (source instanceof TargetRef ? [source] : []));
  return Computable.forAll(
    refs.map(ref => ref.resolveTarget()),
    (...nodes: ResolvedNode[]) =>
      nodes.flatMap((node, at): Dependency[] => (hasOwnRequirements(node) ? [{ reference: refs[at], package: node }] : []))
  );
}

/** An edge a walk of what a name's build is made of follows, and whether the
 * package it binds is wholly part of that build: a target whose files another
 * target takes in. */
export interface WalkedEdge {
  readonly edge: Dependency;
  readonly whole: boolean;
}

/**
 * List the edges a walk of what a name's build is made of follows from `pkg`:
 * where `whole`, everything it requires ({@link requiredEdges}), otherwise what
 * it passes on; then, for a target, the targets it reads for their files,
 * which `readFor` looks up ({@link walkReadingFiles}).
 */
export function walkedEdges(pkg: Package, whole: boolean, readFor: (target: ResolvedNode) => ReadonlyArray<Dependency>): WalkedEdge[] {
  const target = hasOwnRequirements(pkg) ? pkg : undefined;
  return [
    ...(whole && target !== undefined ? requiredEdges(target) : pkg.dependencies).map(edge => ({ edge, whole: false })),
    ...(target === undefined ? [] : readFor(target)).map(edge => ({ edge, whole: true })),
  ];
}

/**
 * List the edges a walk of what the name that resolved to `resolved` is made
 * of starts from: for one target, everything it requires and the targets it
 * reads for their files; for anything else, the packages among what it denotes.
 */
export function nameEdges(resolved: ResolvedRequirements, readFor: (target: ResolvedNode) => ReadonlyArray<Dependency>): WalkedEdge[] {
  const [only] = resolved.denoted;
  return resolved.denoted.length === 1 && hasOwnRequirements(only)
    ? walkedEdges(only, true, readFor)
    : rootEdges(resolved).map(edge => ({ edge, whole: false }));
}

/**
 * Resolve the targets each target the walk of what the name that resolved to
 * `resolved` is made of reaches reads for their files ({@link nameEdges},
 * {@link walkedEdges}), by the target that reads them.
 */
export function targetsReadWithin(resolved: ResolvedRequirements): Computable<ReadonlyMap<ResolvedNode, ReadonlyArray<Dependency>>> {
  return walkReadingFiles(readFor => {
    const read = new Map<ResolvedNode, ReadonlyArray<Dependency>>();
    const recorded = (target: ResolvedNode): ReadonlyArray<Dependency> => {
      const edges = readFor(target);
      read.set(target, edges);
      return edges;
    };
    const seen = new Map<Package, Set<boolean>>();
    const visit = (edges: ReadonlyArray<WalkedEdge>): void => {
      for (const { edge, whole } of edges) {
        const pkg = edge.package;
        if (pkg === undefined || seen.get(pkg)?.has(whole)) {
          continue;
        }
        seen.set(pkg, (seen.get(pkg) ?? new Set<boolean>()).add(whole));
        visit(walkedEdges(pkg, whole, recorded));
      }
    };
    visit(nameEdges(resolved, recorded));
    return read;
  });
}

/**
 * Run `walk` over what has been resolved of the targets each target reads for
 * its files, looked up through the `readFor` it is given (none yet where a
 * target's are not resolved), and again with those it looked up resolved,
 * until it looks up none that are not: its last result.
 */
export function walkReadingFiles<T>(walk: (readFor: (target: ResolvedNode) => ReadonlyArray<Dependency>) => T): Computable<T> {
  const attempt = (read: ReadonlyMap<ResolvedNode, Dependency[]>): Computable<T> => {
    const unread = new Set<ResolvedNode>();
    const result = walk(target => {
      const edges = read.get(target);
      if (edges === undefined) {
        unread.add(target);
      }
      return edges ?? [];
    });
    if (unread.size === 0) {
      return Computable.resolve(result);
    }
    const targets = [...unread];
    return Computable.forAll(targets.map(targetsReadForFiles), (...edges: Dependency[][]) =>
      attempt(new Map([...read, ...targets.map((target, at) => [target, edges[at]] as const)]))
    );
  };
  return attempt(new Map());
}

/** A version a resolution chose, as an advisory database names it. */
export interface ChosenVersion {
  /** Its package URL. */
  readonly purl: string;
  /** The package's name, as it is required. */
  readonly packageName: string;
  readonly version: string;
  readonly format: PackageFormat<unknown, unknown>;
}

/**
 * @return the version a resolution chose that `pkg` is, or that `pkg`, a
 * target's node, is made from: its `content.selection`, at `pkg`'s version.
 * Undefined where `pkg` carries no selection or no version, or the
 * selection's format has no purl.
 */
export function chosenVersionOf(pkg: Package): ChosenVersion | undefined {
  const selection = pkg instanceof ResolvedNode ? pkg.content.selection : undefined;
  if (selection === undefined || pkg.version === undefined) {
    return undefined;
  }
  const { format } = selection.source;
  const purl = format.purl?.(selection.name, pkg.version, selection.variant);
  return purl === undefined ? undefined : { purl, packageName: selection.renameTo ?? selection.name, version: pkg.version, format };
}

/**
 * @return the advisories the build of `pkg` is declared to fix: those its
 * target's rule declares, with, where it is made from exactly one package
 * (`extends`), those that one's build is declared to fix. Empty for a package
 * that is not a target's node with requirements of its own.
 */
export function getFixes(pkg: Package): ReadonlyArray<string> {
  const requirements = ownRequirements(pkg);
  if (requirements === undefined) {
    return [];
  }
  const sources = requirements.getSources(EXTENDS_KEY);
  const [only] = sources;
  return sources.length === 1 && isPackage(only) ? [...requirements.fixes, ...getFixes(only)] : requirements.fixes;
}

/** A target of a project as it is described, under one of the operations it is described under. */
export interface IDescribingTarget {
  name: string;
  operation: string;
  /** Its description as it lies in the cache's tree pool, or undefined where
   * its rule describes nothing; a rejection where describing it failed. */
  described: Computable<IPooledDescription | undefined>;
}

/** A description put in the cache's tree pool: the description, and the directory its tree lies at. */
export interface IPooledDescription {
  directory: string;
  description: IDescription;
}

/** What {@link describeOperation} yields: each target as it is described, and their settling, all together. */
export interface IDescribing {
  targets: IDescribingTarget[];
  settled: Computable<void>;
}

/**
 * Describe every target the project's own files declare, under each operation
 * its type has a rule for, as that operation would build it, and put each description in the cache's tree pool. `configOf`
 * makes an operation's configuration and `refFor` the reference naming a
 * target.
 *
 * Each target's `described` settles on its own, and again whenever its
 * description changes; it is undefined where the target's rule describes
 * nothing, and rejects where describing it fails. `settled` settles once
 * every target's has, whether or not it failed.
 */
export function describeOperation(
  model: BuildModel,
  configOf: (operation: string) => BuildContext,
  refFor: (name: string) => INameValue,
  execution: ExecutionContext
): IDescribing {
  const targets = model
    .getTargets()
    .filter(({ decl }) => decl.source.fs === execution.sourceFileSource)
    .flatMap(({ name, decl }) =>
      /* `*` is a rule for every operation, which names none to describe under. */
      model
        .getOperations(decl.type)
        .filter(operation => operation !== "*")
        .map((operation): IDescribingTarget => ({
          name,
          operation,
          described: configOf(operation)
            .describe(refFor(name))
            .then(tree =>
              tree === undefined
                ? undefined
                : Computable.forAll([execution.buildCache.ensureTree(tree), tree.get(DESCRIPTION_FILE)], (directory, file) =>
                    file === undefined
                      ? undefined
                      : readJsonFile(file, toDescription).then(description => ({ directory, description }))
                  )
            ),
        }))
    );
  /* A target's failure is its own: `settled` waits for it and does not reject. */
  const settled = Computable.forAll(
    targets.map(({ described }) =>
      described.then(
        (): void => undefined,
        (): void => undefined
      )
    ),
    (): void => undefined
  );
  return { targets, settled };
}

/**
 * Mark the target each of `names` references to be rebuilt rather than
 * served from the cache (the driver's `-f`; see
 * {@link ExecutionContext.forceTarget}). A name that references no declared
 * target (`@npm:esbuild`) marks nothing.
 */
export function forceTargets(model: BuildModel, execution: ExecutionContext, names: string[]): void {
  for (const name of names) {
    const target = model.getReferencedTarget(name);
    if (target) {
      execution.forceTarget(target);
    }
  }
}

/**
 * Package every member of each `sync` result among `sources`, which packages a
 * member only when something names it, so that building a `sync` target
 * packages everything it would publish, without publishing it.
 */
function realiseNamespaces(sources: SourceRef[]): Computable<unknown> {
  return Computable.forAll(
    sources.filter((source): source is SyncSource => source instanceof SyncSource).map(release => release.members()),
    (...realised: unknown[]) => realised
  );
}

/**
 * Make an evaluation of `evaluate`'s result, and of what `after` makes of it,
 * that recovers from damage to the cache: where either fails holding a
 * {@link CacheDamagedError}, each damage is repaired (and logged on `log`)
 * and `evaluate` called again, the failed evaluation dropped, and `after`
 * called on its result. It evaluates again for damage not yet repaired, and
 * once more for damage repaired already (found by work the repair
 * superseded); otherwise, and for any other failure, it fails as it is. What
 * has been repaired is forgotten whenever an evaluation settles holding no
 * damage.
 *
 * @return the evaluation, and the result (`after`'s, or the evaluation itself
 * where there is no `after`).
 */
export function repairingEvaluation<T, R = T>(
  evaluate: () => Computable<T>,
  log: Log,
  after?: (value: T) => Computable<R>
): { evaluation: Computable<T>; result: Computable<R> } {
  const attempts = new EvaluationAttempts();
  /* Since the last evaluation that held no damage: the damage repaired, and
   * of that, the damage evaluated again for a second time. */
  const repaired = new Set<string>();
  const retried = new Set<string>();
  /* Repair what `err` holds and start the next evaluation; rethrow `err`
   * where it holds nothing to evaluate again for. */
  const recover = <U>(err: Error): Computable<U> => {
    const found = [...new Map(cacheDamageIn(err).map(damage => [damage.damage, damage])).values()];
    const fresh = found.filter(damage => !repaired.has(damage.damage));
    const again = found.filter(damage => repaired.has(damage.damage) && !retried.has(damage.damage));
    if (found.length === 0) {
      repaired.clear();
      retried.clear();
    }
    if (fresh.length === 0 && again.length === 0) {
      throw err;
    }
    again.forEach(damage => retried.add(damage.damage));
    for (const damage of fresh) {
      repaired.add(damage.damage);
      damage.repair();
      log.log(DIAG_CACHE_REPAIRED, { damage: damage.message });
    }
    /* Start the next evaluation outside the cascade settling this one, which
     * holds the result unsettled until then. */
    setImmediate(() => attempts.next());
    return Computable.from<U>(() => undefined);
  };
  /* Forget what was repaired once the whole result succeeds: an `after`
   * failing again on the same damage must not find it new. */
  const succeeded = <U>(value: U): U => {
    repaired.clear();
    retried.clear();
    return value;
  };
  const evaluation = attempts.then(() =>
    evaluate().then(
      value => (after === undefined ? succeeded(value) : value),
      err => recover<T>(err)
    )
  );
  const result =
    after === undefined
      ? (evaluation as Computable<unknown> as Computable<R>)
      : evaluation.then(value => after(value).then(succeeded, err => recover<R>(err)));
  return { evaluation, result };
}

/**
 * The count of evaluations {@link repairingEvaluation} has begun:
 * a raw source, settled with 0 when first demanded and with the next count by
 * {@link next}, which its dependant evaluates again for.
 */
class EvaluationAttempts extends ComputableSource<number> {
  private count = 0;

  protected override attach(): void {
    super.attach();
    this.settle(ComputableState.Valid, this.count);
  }

  /** Begin the next evaluation. */
  public next(): void {
    this.count += 1;
    this.invalidate();
    this.settle(ComputableState.Valid, this.count);
  }
}
