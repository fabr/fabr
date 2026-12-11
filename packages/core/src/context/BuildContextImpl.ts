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

import { versionName } from "../resolver/PackageResolver";
import { ActionContext, ICreateOptions } from "../core/BuildCache";
import { andThen, Computable, ComputableSource } from "../core/Computable";
import { EMPTY_FILESET, FileSet, FileSource, IFile } from "../core/FileSet";
import { INamespaceMatch, isNamespace, Materialized, Namespace, SourceRef, writtenSeparator } from "../core/Namespace";
import { DefaultNamespace } from "../core/DefaultNamespace";
import { isRepositoryReader } from "../core/RepositoryReader";
import { ProjectedPackage, Resolved } from "../core/PackageFileSet";
import { renamedAs, ResolvableRef } from "../core/ResolvableRef";
import { ResolutionContext } from "../resolver/Types";
import { materializeShallow, materializeShallowEach, resolveLists } from "./CollectionPoint";
import { FileSetRef } from "../core/FileSetRef";
import { soleWholeTarget, TargetRef, TargetSource, Unbuilt } from "../core/TargetRef";
import { IncompleteRef } from "../core/IncompleteRef";
import { IProjection, jointMiss, Miss, Reference } from "../core/Reference";
import { registerReferenceStep } from "../core/Provenance";
import {
  DEPENDENCIES_KEY,
  EXTENDS_KEY,
  OPTIONAL_PROVIDED_KEY,
  PackageSources,
  ResolutionSpec,
  PROVIDED_KEY,
  Read,
  RequiredSources,
  specEntries,
  resolveRequirements,
  unmaterialized,
  Unmaterialized,
} from "./Collection";
import { RunnableArgument, RunnableFileSet } from "../core/RunnableFileSet";
import { Builds, Dependency, isPackage, isSelection, ownRequirements, PackageFileSet, ResolvedNode } from "../core/PackageFileSet";
import { BuildAction, BuildResult } from "../core/BuildAction";
import {
  TargetRules,
  RuleBlockDefinition,
  RuleDefinition,
  RuleResult,
  RepositoryImplementation,
  RepositoryProvider,
  SelectableRule,
} from "../rules/Types";
import { compatibilityReader } from "../resolver/Compatibility";
import {
  BUILD_OPERATION,
  FILES_OPERATION,
  COMPATIBILITY_OPERATION,
  Constraints,
  COVERAGE,
  HOST,
  operationOf,
  BUILD_OVERRIDE,
  RUN_OVERRIDE,
  TARGET,
} from "../model/Constraints";
import { TaskDescription } from "../model/BuildEvents";
import { ExecutionContext } from "../model/ExecutionContext";
import {
  CommandList,
  DeclKind,
  declName,
  declPosn,
  hasMapValue,
  ICommandStage,
  IDecl,
  IMapItemDecl,
  ISpliceDecl,
  INameValue,
  IPropertyDecl,
  isMapValue,
  isNameValue,
  isPropertyDecl,
  ITargetDecl,
  ITargetDefDecl,
  guardText,
  mergedDecls,
  parameterProperty,
  soleDecl,
} from "../model/AST";
import { declaresTarget, isFlagDecl } from "../model/FlagDecl";
import { Flag } from "../core/Flag";
import { EXPAND_TAG, expandOnce, findWithDescent } from "../support/Expand";
import { DependencyFailedError, NameResolutionError, NoRuleFoundError, ReferenceFailedError } from "../model/Errors";
import {
  cacheDamageIn,
  ConflictError,
  NoEntryError,
  FabrError,
  IConflictSide,
  IConflictSource,
  RequirementResolutionError,
  toError,
  toleratingFailure,
} from "../core/Errors";
import { hasTestFailures } from "../support/TestResult";
import { createPipelineAction, stagePipeline } from "../core/PipelineAction";
import { closestMatch } from "../support/Suggest";
import { hostTriple } from "../support/Platform";
import { mapKeyOf, Name, NAME_COMPONENT_SEPARATOR, NAME_LEVEL_SEPARATOR, NameConstraint, NamePart, NamePartKind } from "../core/Name";
import { SecureString } from "../core/SecureString";
import { COMMAND_LINE_FILE } from "../core/Constants";
import { globMatcher } from "../support/Glob";
import { applyPatternEdit, isUnsetEdit, PatternEdit, UnsetEdit, unsetWord } from "../support/PatternEdit";
import { parseName } from "../model/Parser";
import { IDeclaredMatch, IPropertyEntry, DeclaredNamespace } from "../model/DeclaredNamespace";
import { Property } from "../model/Property";
import { IModelStep, ISubstitution, MODEL_PROVENANCE } from "../model/ModelProvenance";
import { BuildContext, InternalBuildContext, IRepositoryMember, ISplicedEntry } from "./BuildContext";
import { isWords, mapEntryError, mapEntryOrigin, mergeMapInto, PropertyMap, PropertyMapValue, recordMapOrigin } from "./PropertyMap";
import { IDependencyStack, IUseFrame, useFrameOf, useSiteOf } from "./Stack";
import { NameLabel, ReferenceLabel } from "../model/Errors";
import { builtWhole, childPath, NamespaceRef } from "../core/NamespaceRef";
import { IRuleSelection, selectRule } from "./RuleSelection";
import { blockTargetNode, NodeContext, passedOn, getResolvedRequirements, targetNode } from "./ResolvedTarget";
import {
  collectRunnable,
  captureStages,
  CommandListLookup,
  ICommandStageLookup,
  IPositionedName,
  normalizeCommandOutput,
  MaterializedCommandList,
  MaterializedCommandStage,
  substCapture,
} from "./Commands";
import { ResolvedRequirements } from "./Collection";
import type { Credential } from "../core/Credential";
import {
  DeclaredTargetContext,
  enclosingRules,
  MemberTargetContext,
  Named,
  ScopedTargetContext,
  SyntheticTargetContext,
  TargetContext,
  SyntheticTarget,
  SyntheticTargetInputs,
} from "./TargetContext";

/** Attach a name's remedies to its error as the `help:` line, if there are any. */
function withHints<T extends FabrError>(err: T, hints: string[]): T {
  return hints.length > 0 ? err.withHelp(hints.join("; ")) : err;
}

/** The build model as a configuration reads it. */
interface IBuildModel {
  getConfig(constraints: Constraints, execution: ExecutionContext): BuildContext;
  getDecl(name: string): IPropertyEntry | ITargetDecl | undefined;
  getPrivateScope(file: string): DeclaredNamespace | undefined;
  getPrivateFiles(name: string): string[];
  getTargetDef(name: string): ITargetDefDecl | undefined;
  getPrefixMatch(name: Name, file?: string): IDeclaredMatch | undefined;
  getDeclaredNamespace(path: string): DeclaredNamespace | undefined;
  /** Get every declared target, for nearest-match suggestions. */
  getTargets(): { name: string; decl: ITargetDecl }[];
  /** Get every declared property, for nearest-match suggestions. */
  getProperties(): { name: string; decl: IPropertyDecl }[];
  /** Get the rules declared for targets of `type`, from core and the plugins in use. */
  getTargetRules(type: string): TargetRules[];
  /** Get the rules declared for targets of any type. */
  getDefaultRules(): SelectableRule[];
  /** Get the operations `type` has rules of its own for, `*` for a rule of any operation. */
  getOperations(type: string): string[];
  /** Get a selected rule with its implementation, loaded where it was declared. */
  getRuleDefinition(rule: SelectableRule): Computable<RuleDefinition>;
  hasRepositoryType(type: string): boolean;
  getRepositoryImplementation(type: string): Computable<RepositoryImplementation> | undefined;
}

/** Resolve the requirements the repository type `implementation` states for the declaration `context` evaluates, as a target's are. */
function requirementsOf(
  implementation: Computable<RepositoryImplementation>,
  context: TargetContext
): Computable<ResolvedRequirements> {
  return implementation.then(made => made.requirements?.(context) ?? {}).then(spec => resolveRequirements(context, spec));
}

/** Make the node of the repository `context` declares: its resolved
 * `requirements`, and the build its type's `build` makes of `repository`
 * where it has one, else none. */
function repositoryNode(
  config: InternalBuildContext,
  context: DeclaredTargetContext,
  requirements: ResolvedRequirements,
  implementation: RepositoryImplementation,
  repository: Computable<Namespace>
): ResolvedNode {
  const { build } = implementation;
  /* A failure building it is the declaration's, as a target's is. */
  return targetNode(context, requirements, () =>
    build === undefined
      ? Computable.reject(new FabrError(`'${context.name}' is a repository, which names no files of its own`))
      : repository
          .then(made => build(made, unmaterialized(config, requirements)))
          .catch((err: Error): never => {
            throw context.failure(err);
          })
  );
}

/** Make what the repository type `implementation` provides for the declaration `context` evaluates, given its `requirements`. */
function provided(
  config: InternalBuildContext,
  implementation: Computable<RepositoryImplementation>,
  context: TargetContext,
  requirements: Computable<ResolvedRequirements>,
  url?: SecureString,
  credential?: Credential
): ReturnType<RepositoryProvider> {
  return implementation.then(made =>
    requirements.then(resolved =>
      made
        .provider(context, url, credential, unmaterialized(config, resolved))
        .then(repository =>
          context.operation === COMPATIBILITY_OPERATION && isRepositoryReader(repository)
            ? compatibilityReader(repository)
            : repository
        )
    )
  );
}

/**
 * Get `err`, a failure of what the written reference `step` records names, as
 * the reference's failure: a target's failure (`DependencyFailedError`,
 * `NoRuleFoundError`) is wrapped in a `ReferenceFailedError` naming the use
 * site, and a `ConflictError` gets `step` added to the provenance of both
 * sides. Any other error is returned as it is.
 */
function failureOfReference(step: IModelStep, err: Error): Error {
  if (err instanceof DependencyFailedError || err instanceof NoRuleFoundError) {
    return new ReferenceFailedError(step.value, step.property, step.target, err);
  }
  if (err instanceof ConflictError) {
    const chain = (side: IConflictSide): IConflictSource => ({
      provenance: { ...step, parent: side.provenance },
      detail: side.detail,
    });
    return new ConflictError(err.kind, err.key, chain(err.left), chain(err.right));
  }
  return err;
}

/* A model step attributes a failure, and labels a cycle, by the written reference. */
registerReferenceStep(MODEL_PROVENANCE, {
  failure: (step, err) => failureOfReference(step as IModelStep, err),
  label: step =>
    new ReferenceLabel({
      value: (step as IModelStep).value,
      property: (step as IModelStep).property,
      target: (step as IModelStep).target,
    }),
});

/**
 * A configuration: the build model with a set of constraints (possibly none)
 * applied, implementing both {@link BuildContext} and
 * {@link InternalBuildContext}. It looks names up, reads and substitutes
 * properties, resolves targets and repositories (each memoised by name), and
 * evaluates targets with their rules. The model holds one per constraint set
 * ({@link getContextWithOverrides}, {@link inConfiguration}); a build file
 * that declares private names sees it through a {@link FileScopedContext}
 * ({@link inFile}).
 */
export class BuildContextImpl implements InternalBuildContext {
  public readonly execution: ExecutionContext;
  protected readonly constraints: Constraints;
  public readonly model: IBuildModel;
  /** The value of each property read here with no caller override, by name. */
  private propCache: Map<string, Computable<Property | undefined>>;
  /** What each name resolves to here with no caller override ({@link resolveTarget}), by name. */
  private targetCache: Map<string, Computable<SourceRef[]>>;
  /** What each global (and each name a constraint gives a value) resolves to
   * here with no caller override, by value ({@link IValueGroup}), by name:
   * what its entry in `targetCache` is made from. */
  private readonly groupCache = new Map<string, Computable<IValueGroup[]>>();
  /** This configuration as each build file declaring private names sees it, by the file's name. */
  private readonly fileScopes = new Map<string, FileScopedContext>();
  /** The node of each target this configuration resolved, by name: a
   * declared target's (a rule-built target's entry in `targetCache` is the
   * reference to it; a repository declaration's holds its resolved
   * requirements), a stated target's, and each target a repository made here
   * answers with, by its full name (`@aws:s3:acme`). */
  private readonly resolvedTargets = new Map<string, Computable<ResolvedNode>>();
  /** The targets a namespace states in this configuration and no declaration
   * does (see {@link getTargetRef}), by name: the context of the namespace
   * stating each (`creator`), and what the target is, computed when first
   * resolved. */
  private readonly statedTargets = new Map<string, { creator: TargetContext; target: Computable<SyntheticTarget | TargetRef> }>();
  /** The value of each property found constant here ({@link constantValue}),
   * by name; null where it is not constant. */
  private readonly constantValues = new Map<string, string | null>();

  constructor(model: IBuildModel, constraints: Constraints, execution: ExecutionContext) {
    this.model = model;
    this.constraints = constraints;
    this.execution = execution;
    this.propCache = new Map();
    this.targetCache = new Map();
  }

  /** The operation this configuration is under (see {@link operationOf}). */
  protected get operation(): string {
    return operationOf(this.constraints);
  }

  /** @return true if this configuration's constraints give `name` a value,
   *  which is then read in place of any declaration of it, otherwise false. */
  protected constrains(name: string): boolean {
    return this.constraints.has(name);
  }

  /**
   * Get this configuration as seen from the build file `file`: where the file
   * declares private names, a configuration that looks those up first (one per
   * file); otherwise this one.
   */
  public inFile(file: string | undefined): BuildContextImpl {
    const names = file === undefined ? undefined : this.model.getPrivateScope(file);
    if (names === undefined) {
      return this;
    }
    let scoped = this.fileScopes.get(file!);
    if (scoped === undefined) {
      scoped = new FileScopedContext(this.model, this.constraints, this.execution, file!, names, this);
      this.fileScopes.set(file!, scoped);
    }
    return scoped;
  }

  /**
   * Expand an archive file through the build cache, keyed on its content hash
   * under EXPAND_TAG, so an archive is expanded once however many projections
   * reach into it.
   */
  private expandArchive(file: IFile): Computable<FileSet> {
    return this.getCachedOrBuild(`memo:${EXPAND_TAG} ${file.hash}`, () => expandOnce(file).then(result => ({ result })));
  }

  /**
   * Make the {@link ResolutionContext} for a collection point this
   * configuration enters itself (`materialize`, `resolve`, a command
   * substitution's tools), named `name` in progress output.
   */
  private resolutionContext(name = "<command line>"): ResolutionContext {
    const context: ResolutionContext = {
      name,
      /* No rule states a usage here: under `build` the sources are read for
       * the `build` side, under any other operation for `run`. */
      usage: this.operation === "build" ? "build" : "run",
      memoize: (tag, key, create) =>
        this.getCachedOrBuild(`memo:${tag} ${key}`, ctx => create(ctx.workDir).then(result => ({ result }))),
      reshape: (tag, file, convert) => this.execution.buildCache.reshape(tag, file, convert),
      runTask: (task, run) => this.execution.runTask(task, run),
      project: (sources, projection, miss) => this.project(sources, projection, miss),
    };
    return context;
  }

  /**
   * Project `source` by `pattern`, descending into archives through this
   * context's cached expansion ({@link expandArchive}).
   */
  private findWithDescent(source: FileSource, pattern: Name, prefix: string): ComputableSource<FileSet> {
    return findWithDescent(source, pattern, prefix, file => this.expandArchive(file));
  }

  /**
   * Apply `projections` to `source` in order, each over what the one before
   * selected and descending into archives where it crosses one, and throw
   * the error `miss` returns where the result is empty. A projection over a runnable
   * selects its entry instead ({@link RunnableFileSet.selectEntry}).
   */
  private applyProjection(source: FileSource, projections: ReadonlyArray<IProjection>, miss?: Miss): ComputableSource<FileSet> {
    let result: ComputableSource<FileSet>;
    if (source instanceof RunnableFileSet) {
      /* An entry not found is the empty set, judged by `miss` below as any
       * other projection is. */
      result = Computable.resolve(source.selectEntry(projections) ?? EMPTY_FILESET);
    } else {
      /* A projection list always has at least one projection. */
      const [first, ...narrowing] = projections;
      result = this.findWithDescent(source, first.pattern, first.prefix);
      for (const projection of narrowing) {
        result = result.then(files => this.findWithDescent(files, projection.pattern, projection.prefix));
      }
    }
    if (miss) {
      /* A `miss` is given only where selecting nothing may be an error,
       * decided from the written name (see lookupSubstituted). It returns the
       * error once every source the name reached has reported selecting
       * nothing. */
      result = result.then(files => {
        const err = miss(!files.isEmpty());
        if (err !== undefined) {
          throw err;
        }
        return files;
      });
    }
    return result;
  }

  public applyProjections(sources: ReadonlyArray<Materialized>): Computable<Array<FileSource | FileSet>> {
    return Computable.forAll(
      sources.map(source =>
        source instanceof FileSetRef
          ? this.applyProjection(source.source, source.projections, source.miss)
          : Computable.resolve(source)
      ),
      (...applied: Array<FileSource | FileSet>) => applied
    );
  }

  /**
   * Apply `projection` to `sources`, the sources one written name reached or
   * what a target built, and return the projected sources, each kept separate:
   * - a {@link TargetRef} or {@link ResolvableRef} has the projection added to
   *   it (`find`), applied once it is built or fetched, and so has a
   *   {@link FileSetRef};
   * - a {@link ResolvedNode} becomes, and a {@link ProjectedPackage} stays, a
   *   `ProjectedPackage` with the projection pending;
   * - a package or a runnable becomes a `FileSetRef` with the projection
   *   pending, keeping the package's identity or the runnable's launch
   *   descriptor (a runnable's projection selects an entry, not files);
   * - a {@link NamespaceRef} looks the pattern up in its namespace, and an
   *   {@link IncompleteRef} is completed by it, answering with the references
   *   it names;
   * - any other source (a container) is projected now, descending into
   *   archives. A container that selects nothing is dropped, and where none
   *   selects anything one empty set is kept in their place.
   *
   * `miss` makes the error for a literal name that selects nothing. Each
   * target and node answers it with its own share ({@link jointMiss}), the
   * containers with one between them, and the error is raised once every
   * share has answered and none selected anything; a target a namespace's
   * lookup answers with takes a share in place of the namespace's own miss. The result is a Computable where a container is projected or a
   * namespace looked up.
   */
  public project(
    sources: Array<SourceRef | Unbuilt | FileSetRef>,
    projection: IProjection,
    miss: Miss | undefined
  ): Array<SourceRef | Unbuilt | FileSetRef> | Computable<Array<SourceRef | Unbuilt | FileSetRef>> {
    const { pattern, prefix } = projection;
    /* Each projected source, or a Computable of them where a namespace's member must be made first. */
    const references: Array<SourceRef | Unbuilt | FileSetRef | Computable<Array<SourceRef | Unbuilt | FileSetRef>>> = [];
    const containers: FileSource[] = [];
    const participant: () => Miss | undefined = miss === undefined ? () => undefined : jointMiss(miss);
    /* Every share is made before any source is looked up, since a lookup may answer its share at once. */
    const isContainer = (source: SourceRef | Unbuilt | FileSetRef): boolean =>
      !(
        source instanceof Reference ||
        source instanceof FileSetRef ||
        source instanceof ResolvedNode ||
        source instanceof ProjectedPackage ||
        source instanceof PackageFileSet ||
        source instanceof RunnableFileSet
      );
    const shares = sources.map(source =>
      source instanceof ResolvableRef || source instanceof FileSetRef || isContainer(source) ? undefined : participant()
    );
    const answer = sources.some(isContainer) ? participant() : undefined;
    sources.forEach((source, at) => {
      const share = shares[at];
      if (source instanceof TargetRef) {
        /* Projected over what the target builds, which answers its share of the miss. */
        references.push(source.find(pattern, prefix, share));
      } else if (source instanceof ResolvedNode) {
        references.push(new ProjectedPackage(source, [projection], share));
      } else if (source instanceof ProjectedPackage) {
        references.push(new ProjectedPackage(source.base, [...source.projections, projection], share));
      } else if (source instanceof ResolvableRef || source instanceof FileSetRef) {
        references.push(source.find(pattern, prefix));
      } else if (source instanceof NamespaceRef || source instanceof IncompleteRef) {
        /* The pattern is looked up in the namespace, each candidate it answers with expanded here. */
        references.push(this.lookUpIn(source, pattern, prefix, share));
      } else if (source instanceof PackageFileSet || source instanceof RunnableFileSet) {
        references.push(new FileSetRef(source, [projection], share));
      } else {
        /* A container projects by its own `find`, which also applies a rename. */
        containers.push(source);
      }
    });
    if (containers.length === 0) {
      return references.some(reference => reference instanceof Computable)
        ? had(references)
        : (references as Array<SourceRef | Unbuilt | FileSetRef>);
    }
    /* Each container is projected now and stays a separate source. They answer one share of the
     * miss together, below. The empty set kept where none selects anything is what the driver
     * reports as "matched no files". */
    return Computable.forAll(
      containers.map(container => this.applyProjection(container, [projection])),
      (...projected: FileSet[]) => projected
    ).then(projected => {
      const matched = projected.filter(set => !set.isEmpty());
      const err = answer?.(matched.length > 0);
      if (err !== undefined) {
        throw err;
      }
      return had(references).then(held => [...held, ...(matched.length > 0 ? matched : [EMPTY_FILESET])]);
    });
  }

  /**
   * Look `pattern`, written after `prefix`, up in the namespace `source`
   * names: ask the namespace which of its entries the name starts with
   * ({@link Namespace.getPrefixMatches}; an incomplete reference's name
   * completed first, the repository asked for the whole of it) and expand
   * each ({@link expandMatches}). A reference the namespace answers with
   * carries the namespace's written name as its repository's, where nothing
   * nearer named it. A name it has no entry of ({@link NoEntryError}) selects
   * nothing here, judged by `miss` with the other sources the written name
   * reached. Rejects, attributed to `source`, where the namespace refuses the
   * name, or has no entry of it and nothing else the name reached selected
   * anything.
   */
  private lookUpIn(
    source: NamespaceRef | IncompleteRef,
    pattern: Name,
    prefix: string,
    miss: Miss | undefined
  ): Computable<Array<SourceRef | Unbuilt | FileSetRef>> {
    const separator = writtenSeparator(prefix);
    const incomplete = source instanceof IncompleteRef;
    const namespace = incomplete ? source.repository : source.namespace;
    const repositoryName = incomplete ? source.repositoryName : source.name;
    const name = incomplete ? source.complete(pattern, separator) : pattern;
    const written = incomplete
      ? repositoryName === undefined
        ? ""
        : `${repositoryName}${NAME_LEVEL_SEPARATOR}`
      : `${source.name}${separator}`;
    /* What the incomplete reference held of the name, which the path written before it stands for. */
    const held = incomplete && source.name !== "" ? `${source.name}${separator}` : "";
    return Computable.resolve(undefined)
      .then(() => andThen(namespace.getPrefixMatches(name), matches => this.expandMatches(matches, written, prefix, held, miss, name)))
      .then(
        found =>
          repositoryName === undefined
            ? found
            : found.map(each => (each instanceof Reference ? each.withRepositoryName(repositoryName, false) : each)),
        (err): Array<SourceRef | Unbuilt | FileSetRef> => {
          /* No entry of the name is this source selecting nothing, an error only where every source the name reached selected nothing. */
          if (err instanceof NoEntryError && miss !== undefined && miss(false) === undefined) {
            return [];
          }
          const reason = err instanceof NoEntryError ? err.reason : toError(err);
          throw reason instanceof RequirementResolutionError ? reason : new RequirementResolutionError([source], reason);
        }
      );
  }

  /**
   * Expand `matches`, the entries a namespace written as `written` (`@aws:`,
   * `release/`) answered a name with: an entry with nothing of the name left
   * as itself; one a pattern was matched into across levels by matching the
   * pattern across its names in turn, laid out under its path
   * ({@link DefaultNamespace.matchNested}); any other with what is left of the
   * name projected over it ({@link project}), keeping in result names
   * `kept`, the path written since the last `:` before the namespace, and
   * what was written of the entry after it: `held`, the part of the name an
   * incomplete reference held (`@fabr-build/`), is written there as `kept`.
   * Two entries renamed to one name are a {@link ConflictError}. `asked` is
   * the name the namespace was asked.
   */
  private expandMatches(
    matches: readonly INamespaceMatch[],
    written: string,
    kept: string,
    held: string,
    miss: Miss | undefined,
    asked: Name
  ): Computable<Array<SourceRef | Unbuilt | FileSetRef>> {
    const pattern = asked.hasGlob();
    return Computable.resolve(placeMatches(matches, written, kept, held, asked, "")).then(placed => {
      const participant: () => Miss | undefined = miss === undefined ? () => undefined : jointMiss(miss);
      /* Every share is made before any match is expanded, since an expansion may answer its share at once. */
      const shares = placed.map(() => participant());
      return had(placed.map((each, at) => this.expandMatch(each, shares[at], pattern))).then(refuseSharedNames);
    });
  }

  /** Expand `placed`, one entry a namespace answered with, as {@link expandMatches} describes. */
  private expandMatch(
    placed: IPlacedMatch,
    miss: Miss | undefined,
    pattern: boolean
  ): SourceRef | Computable<Array<SourceRef | Unbuilt | FileSetRef>> {
    const { match, written, kept } = placed;
    const { name, rest } = match;
    const retainedPrefix = pastHeld(placed, match.retainedPrefix);
    const consumed = pastHeld(placed, name);
    /* A namespace answered for a name is named as written. */
    const ref = (name !== "" && match.ref instanceof NamespaceRef ? match.ref.withName(`${written}${name}`) : match.ref) as SourceRef;
    if (rest.isEmpty()) {
      /* A namespace a pattern matched whole is taken as it would be named
       * alone where it has a root target, and by listing and copying; any
       * other names nothing. */
      const nothing =
        pattern &&
        match.ref.namesNamespace() &&
        this.operation !== FILES_OPERATION &&
        !(match.ref instanceof NamespaceRef && match.ref.rootTarget !== undefined);
      if (nothing) {
        return Computable.resolve([]);
      }
      const renameTo = rest.getRenameTo();
      return renameTo === undefined ? ref : ((ref as Reference).withRenameTo(renameTo.toUnmaskedString()) as SourceRef);
    }
    /* Nothing written consumed: the rest is the whole of it, written where `written` ends. */
    const after =
      consumed === ""
        ? ref instanceof NamespaceRef || ref instanceof IncompleteRef || !rest.hasLevelSeparator()
          ? `${kept}${retainedPrefix}`
          : ""
        : retainedPrefix === `${consumed}${NAME_COMPONENT_SEPARATOR}`
          ? `${kept}${retainedPrefix}`
          : retainedPrefix;
    return Computable.resolve(this.project([ref], { pattern: rest, prefix: after }, miss));
  }

  /**
   * File a node for `name` in the target cache that runs `compute` when first
   * depended on, so that a request for `name` made while it is computed,
   * however indirectly, depends on that node (and a cycle through it is
   * found).
   */
  private answer(name: string, target: ITargetDecl | undefined, compute: () => Computable<SourceRef[]>): Computable<SourceRef[]> {
    const result = Computable.detached(compute).labelled(new NameLabel(name, target));
    this.targetCache.set(name, result);
    return result;
  }

  /** File a node for `name` as {@link answer} does, whose value is what `compute` gives by value ({@link groupCache}), and its entry in the target cache those values' sources. */
  private answerGroups(name: string, compute: () => Computable<IValueGroup[]>): Computable<SourceRef[]> {
    /* Both filed before either runs, so a request for `name` while it is computed finds them. */
    const groups = Computable.detached(compute).labelled(new NameLabel(name));
    const result = Computable.detached(() => groups.then(sourcesOfGroups)).labelled(new NameLabel(name));
    this.groupCache.set(name, groups);
    this.targetCache.set(name, result);
    return result;
  }

  /** Get what `name` resolves to here by value: a global's (or a name a constraint gives a value) as its values, anything else as one value written as `name`. */
  private resolveGroups(name: string, stack?: IDependencyStack): Computable<IValueGroup[]> {
    const resolved = this.resolveTarget(name, stack);
    const groups = this.valueGroups(name);
    /* Reached through `resolved`, which the target cache holds, so a global reading itself is a cycle the graph finds. */
    return resolved.then(sources => groups ?? [{ written: Name.fromLiteral(name), sources }]);
  }

  /** Get what the global `name` has resolved to here by value ({@link groupCache}), or undefined where it is no global or has not been resolved. */
  protected valueGroups(name: string): Computable<IValueGroup[]> | undefined {
    return this.groupCache.get(name);
  }

  /** Get {@link valueGroups} of `name` in this configuration, for a configuration scoped over it. */
  public valueGroupsOf(name: string): Computable<IValueGroup[]> | undefined {
    return this.valueGroups(name);
  }

  /** @return true if this is the configuration of exactly `constraints`, otherwise false. */
  public hasConstraints(constraints: Constraints): boolean {
    return this.constraints.equals(constraints);
  }

  public getRunContext(): BuildContextImpl {
    return this.getContextWithOverrides(this.runOverrides());
  }

  public getContextWithOverrides(overrides?: Constraints): BuildContextImpl {
    /* The model makes its configurations of this class and no other. */
    return this.model.getConfig(this.constraints.with(overrides), this.execution) as BuildContextImpl;
  }

  public runOverrides(extra?: Constraints): Constraints {
    const host = this.constantValue(HOST) ?? hostTriple();
    /* A key is pinned only where it would read otherwise, so a run hop over a
     * configuration that already reads these values makes no configuration of
     * its own. */
    const pins = new Map([
      [TARGET, host],
      [COVERAGE, "off"],
    ]);
    const changed = [...pins].filter(([key, value]) => value !== "" && this.constantValue(key) !== value);
    return RUN_OVERRIDE.with(Constraints.of(Object.fromEntries(changed))).with(extra);
  }

  /**
   * Get the value the property `name` reads in this configuration and in every
   * configuration below it, where the model alone says so; otherwise
   * undefined. Such a property is a **constant property**: one a constraint
   * gives a value, or one answered by a single unguarded declaration (an
   * ordinary one, else a `default`) whose value is text substituting only
   * constant properties and the entries of constant MAP properties. Reads
   * nothing. A configuration below that constrains a property the value
   * substitutes reads the value afresh.
   */
  public constantValue(name: string): string | undefined {
    if (this.constrains(name)) {
      return this.constraints.get(name);
    }
    const known = this.constantValues.get(name);
    if (known !== undefined) {
      return known ?? undefined;
    }
    /* Not constant while it is being decided, so a substitution cycle is not. */
    this.constantValues.set(name, null);
    const key = mapKeyOf(name);
    const value = key !== undefined ? this.constantMapEntry(key.map, key.key) : this.constantDeclValue(this.soleUnguardedDecl(name));
    this.constantValues.set(name, value ?? null);
    return value;
  }

  /** @return the one declaration answering the property `name` in every
   * configuration, where it has one unguarded declaration in the tier that
   * answers (its ordinary declarations, else its `default` ones), otherwise
   * undefined. */
  private soleUnguardedDecl(name: string): IPropertyDecl | undefined {
    const def = this.lookupDecl(name);
    if (def?.kind !== DeclKind.Property) {
      return undefined;
    }
    const tier = def.decls.length > 0 ? def.decls : def.defaults;
    return tier.length === 1 && !tier[0].name.hasConstraints() ? tier[0] : undefined;
  }

  /** @return the text `decl`'s values read as where each is constant
   * ({@link constantValue}), otherwise undefined. */
  private constantDeclValue(decl: IPropertyDecl | IMapItemDecl | undefined): string | undefined {
    if (decl === undefined || !isPropertyDecl(decl) || !decl.values.every(isNameValue)) {
      return undefined;
    }
    const scope = this.inFile(decl.source.file);
    const words = decl.values.map(value => scope.constantText(value.value));
    return words.every(word => word !== undefined) ? words.join(" ") : undefined;
  }

  /** @return the text the written `name` substitutes to where every name it
   * substitutes is constant ({@link constantValue}), otherwise undefined. */
  private constantText(name: Name): string | undefined {
    if (name.hasConstraints() || name.getRenameTo() !== undefined || name.getMarker() !== undefined) {
      return undefined;
    }
    const resolved = new Map<NamePart, SecureString>();
    for (const part of name.getSubstitutions()) {
      const value = part.kind === NamePartKind.VarSubst && part.constraints === undefined ? this.constantValue(part.value) : undefined;
      if (value === undefined) {
        return undefined;
      }
      resolved.set(part, SecureString.of(value));
    }
    return name.substitute(resolved).toUnmaskedString();
  }

  /** @return the text of the entry `key` of the MAP property `map` where the
   * map is answered by one unguarded declaration of one block holding no
   * splice, and the entry is declared once there and is constant, otherwise
   * undefined. */
  private constantMapEntry(map: string, key: string): string | undefined {
    const decl = this.constrains(map) ? undefined : this.soleUnguardedDecl(map);
    if (decl === undefined || decl.values.length !== 1 || !isMapValue(decl.values[0])) {
      return undefined;
    }
    const items = decl.values[0].entries;
    if (!items.every(isPropertyDecl)) {
      return undefined;
    }
    const entries = items.filter(item => !item.name.hasConstraints() && item.name.toUnmaskedString() === key);
    return entries.length === 1 ? this.constantDeclValue(entries[0]) : undefined;
  }

  public getConstraint(name: string): string | undefined {
    return this.constraints.get(name);
  }

  public getConstraints(): Constraints {
    return this.constraints;
  }

  public inConfiguration(constraints: Constraints): BuildContextImpl {
    return this.model.getConfig(constraints, this.execution) as BuildContextImpl;
  }

  public getTargetOperations(name: string): string[] {
    const decl = this.lookupDecl(name);
    return declaresTarget(decl) ? this.model.getOperations(decl.type) : [];
  }

  public substituteName(value: INameValue, stack?: IDependencyStack): Computable<Name> {
    return this.inFile(value.source.file).substituteNameVars(value.value, stack);
  }

  /** Look up the declaration of `name` in the scope this configuration's names are looked up in. */
  public lookupDecl(name: string): IPropertyEntry | ITargetDecl | undefined {
    return this.model.getDecl(name);
  }

  /** Make the context the declared target `target` is evaluated in. */
  protected targetContextFor(target: ITargetDecl, stack?: IDependencyStack): DeclaredTargetContext {
    return new DeclaredTargetContext(target, this.targetDefOf(target.type), this, stack);
  }

  /** @return true if each key of `guard` has a value its pattern matches, otherwise false. */
  public guardAdmits(guard: readonly NameConstraint[] | undefined, stack?: IDependencyStack): Computable<boolean> {
    if (!guard) {
      return Computable.resolve(true);
    }
    return Computable.forAll(
      guard.map(([key, pattern]) => this.getProperty(key, stack).then(value => this.patternAdmits(pattern, value, stack))),
      (...admitted: boolean[]) => admitted.every(match => match)
    );
  }

  /** @return true if a guard's `pattern`, substituted, matches the property
   * `value` it is written against, otherwise false. */
  private patternAdmits(pattern: Name, value: Property, stack?: IDependencyStack): Computable<boolean> {
    return this.substituteNameVars(pattern, stack).then(substituted =>
      globMatcher(substituted.toGlobString())(value.toString().toUnmaskedString())
    );
  }

  /** Select the rule that builds `target`, a target of `type`, in this
   * configuration: see {@link selectRule}. */
  private selectRule(type: string, target: TargetContext, defaults = this.model.getDefaultRules()): Computable<IRuleSelection> {
    /* Read where the target is evaluated: a private target's names are not its file's. */
    const config = target.getDeclaredContext().configurationOf(this.constraints) as BuildContextImpl;
    return selectRule(this.model.getTargetRules(type), defaults, target, {
      read: (key, stack) => config.getOptionalProperty(key, stack),
      admits: (pattern, value, stack) => config.patternAdmits(pattern, value, stack),
    });
  }

  public getAvailableDecls(
    entry: IPropertyEntry | undefined,
    stack?: IDependencyStack,
    owner?: ITargetDecl
  ): Computable<IPropertyDecl[]> {
    if (!entry) {
      return Computable.resolve([]);
    }
    const { decls, defaults } = entry;
    const candidates = [...decls, ...defaults];
    if (!candidates.some(candidate => candidate.name.hasConstraints())) {
      /* With no guard, every declaration applies: the ordinary ones where
       * there are any, else the defaults. No property is read. */
      return Computable.resolve(decls.length > 0 ? decls : defaults);
    }
    /* The guards are read with the property on the stack (its first
     * declaration's key as the use site, `owner` as its target), so what a
     * guard reads is attributed to the property. */
    const guarded = candidates[0];
    const frame: IUseFrame = {
      property: guarded,
      target: owner,
      value: {
        kind: DeclKind.NameValue,
        source: guarded.source,
        offset: guarded.offset,
        endOffset: guarded.endOffset ?? guarded.offset,
        value: guarded.name,
      },
      next: stack,
    };
    try {
      return Computable.forAll(
        candidates.map(candidate => this.inFile(candidate.source.file).guardAdmits(candidate.name.getConstraints(), frame)),
        (...admitted: boolean[]) => {
          /* The ordinary declarations that apply, else the `default` ones that do. */
          const matched = candidates.filter((_, i) => admitted[i]);
          const ordinary = matched.filter(candidate => decls.includes(candidate));
          return ordinary.length > 0 ? ordinary : matched;
        }
      ).labelled(new ReferenceLabel({ value: frame.value, property: guarded, target: owner }));
    } catch (err) {
      /* A guard reading an unknown property throws as its read is made, not
       * when it settles. */
      return Computable.reject(toError(err));
    }
  }

  /**
   * Make the unresolved-name error for `name`: positioned at the referencing
   * value where the stack has a use frame (a name written in a build file),
   * else a plain message (a command-line name), with `hints` as its `help:`
   * line.
   */
  private unresolvedNameError(name: string, stack: IDependencyStack | undefined, reason: string, hints: string[]): Error {
    const frame = useFrameOf(stack);
    const err = frame
      ? new NameResolutionError(Name.fromLiteral(name), declPosn(frame.value), useSiteOf(frame), reason)
      : new FabrError(reason);
    return withHints(err, hints);
  }

  /**
   * Get the help for a name nothing declares: the files that declare it
   * privately, else the declared target or property nearest to the part
   * before any `:` projection. A name written on the command line also gets a
   * pointer to `fabr list-targets`.
   */
  private unknownNameHints(name: Name, onCommandLine: boolean): string[] {
    const written = name.toUnmaskedString();
    const files = this.model.getPrivateFiles(written.split(":")[0]);
    if (files.length > 0) {
      return [`'${name.toDisplayString().split(":")[0]}' is private to ${files.join(", ")}`];
    }
    const nearest = closestMatch(written.split(":")[0], [
      ...this.model.getTargets().map(target => target.name),
      ...this.model.getProperties().map(prop => prop.name),
    ]);
    const listing = "'fabr list-targets' shows the available targets";
    if (nearest) {
      return [onCommandLine ? `did you mean '${nearest}'? (${listing})` : `did you mean '${nearest}'?`];
    }
    return onCommandLine ? [listing] : [];
  }

  public getProperty(name: string, stack?: IDependencyStack, callerOverrides?: Constraints): Computable<Property> {
    if (callerOverrides) {
      /* A caller's override outranks a `<k=v>` written on the property's value
       * (ambient < the value's requirement < caller), so for a declared property it
       * is passed to the value's lookup, not merged into this configuration. Any
       * other name is read in the overridden configuration. Not cached. */
      if (!this.constrains(name)) {
        const def = this.lookupDecl(name);
        if (def?.kind === DeclKind.Property) {
          return this.getContextWithOverrides(callerOverrides)
            .getAvailableDecls(def, stack)
            .then(applicable =>
              this.lookupStringProperty(unmatchedIfAbsent(soleDecl(applicable), name, def), undefined, stack, callerOverrides)
            );
        }
      }
      return this.getContextWithOverrides(callerOverrides).getProperty(name, stack);
    }
    const key = mapKeyOf(name);
    if (key !== undefined) {
      return this.mapEntry(key.map, key.key, stack).then(value => {
        if (value === undefined) {
          const reason =
            this.lookupDecl(key.map) === undefined && !this.constrains(key.map)
              ? `Unknown property '${key.map}'`
              : `'${key.map}' has no key '${key.key}'`;
          throw this.unresolvedNameError(name, stack, reason, []);
        }
        return value;
      });
    }
    const def = this.lookupDecl(name);
    const entry = def?.kind === DeclKind.Property ? def : undefined;
    if (!entry && !this.constrains(name)) {
      const reason = def
        ? `'${name}' names a ${def.kind === DeclKind.Target ? "target" : "namespace"}, not a property`
        : `Unknown property '${name}'`;
      const nearest = def
        ? undefined
        : closestMatch(
            name,
            this.model.getProperties().map(prop => prop.name)
          );
      throw this.unresolvedNameError(name, stack, reason, nearest ? [`did you mean '${nearest}'?`] : []);
    }
    return this.getOptionalProperty(name, stack).then(value => {
      if (value === undefined) {
        /* Only a declared property can be without a value: a name a constraint
         * supplies always has one. */
        throw entry ? unmatchedError(name, entry) : new FabrError(`'${name}' has no value`);
      }
      return value;
    });
  }

  /**
   * Get the property `name` as {@link getProperty} does, but undefined where it
   * has no value in this configuration: nothing declares it as a property (and
   * no constraint supplies it), or no declaration of it applies here. A name
   * `M.key` is the entry `key` of the MAP property `M` ({@link mapEntry}).
   */
  public getOptionalProperty(name: string, stack?: IDependencyStack): Computable<Property | undefined> {
    const cached = this.propCache.get(name);
    if (cached) {
      return cached;
    }
    const key = mapKeyOf(name);
    if (key !== undefined) {
      return this.mapEntry(key.map, key.key, stack);
    }
    if (this.constrains(name)) {
      const supplied = Computable.resolve<Property | undefined>(new Property([SecureString.of(this.constraints.get(name)!)]));
      this.propCache.set(name, supplied);
      return supplied;
    }
    const def = this.lookupDecl(name);
    if (def?.kind !== DeclKind.Property) {
      return Computable.resolve(undefined);
    }
    const result = Computable.detached<Property | undefined>(() =>
      this.getAvailableDecls(def, stack).then(applicable => {
        const decl = soleDecl(applicable);
        return decl ? this.lookupStringProperty(decl, undefined, stack) : undefined;
      })
    ).labelled(new NameLabel(name));
    this.propCache.set(name, result);
    return result;
  }

  /**
   * Read the entry `key` of the MAP property `map` (`${map.key}`), as a
   * property whose words are the entry's, declared where the entry is written;
   * undefined where nothing declares `map`, or the map has no entry `key`.
   * Rejects, at the use `stack` names, where `map` cannot be read as a map, or
   * the entry is a map rather than words.
   */
  private mapEntry(map: string, key: string, stack: IDependencyStack | undefined): Computable<Property | undefined> {
    if (this.lookupDecl(map) === undefined && !this.constrains(map)) {
      return Computable.resolve(undefined);
    }
    return this.lookupGlobalMap(map, stack).then(
      entries => {
        const value = entries.get(key);
        if (value === undefined) {
          return undefined;
        }
        if (!isWords(value)) {
          throw mapEntryError(entries, key, `'${map}.${key}' is a map, not a value to substitute`);
        }
        return new Property([...value], mapEntryOrigin(entries, key)?.entry);
      },
      err => {
        if (cacheDamageIn(err).length > 0) {
          throw err;
        }
        throw this.unresolvedNameError(`${map}.${key}`, stack, `'${map}' cannot be read as a map: ${toError(err).message}`, []);
      }
    );
  }

  public resolveTarget(name: string, stack?: IDependencyStack, callerOverrides?: Constraints): Computable<SourceRef[]> {
    if (callerOverrides) {
      /* A caller's override outranks a `<k=v>` written on a property's value
       * (ambient < the value's requirement < caller, see lookupContextFor), so
       * for a property it is passed to the value's lookup, not merged into this
       * configuration, and the result is not cached. A name the constraints
       * supply, and a target, are resolved and cached by the overridden
       * configuration. */
      const def = this.lookupDecl(name);
      if (!this.constrains(name) && def?.kind === DeclKind.Property) {
        /* A fallback target has no written value for the override to outrank. */
        return this.resolveProperty(
          name,
          def,
          stack,
          () => this.getContextWithOverrides(callerOverrides).resolveTarget(name, stack),
          callerOverrides
        ).then(sourcesOfGroups);
      }
      return this.getContextWithOverrides(callerOverrides).resolveTarget(name, stack);
    }
    const cached = this.targetCache.get(name);
    if (cached) {
      return cached;
    } else if (this.constrains(name)) {
      /* A constraint given for the name replaces its declaration here too, as
       * for its string value (getOptionalProperty): the value is parsed as a
       * whole reference and looked up, so `-Dchai=@npm:chai:5.0.0` replaces a
       * dependency written as `chai`, and a `:` projection or `<k=v>` in the
       * value applies. */
      return this.answerGroups(name, () => this.lookupFileValueGroups(parseName(this.constraints.get(name)!), stack));
    } else {
      const def = this.lookupDecl(name);
      if (def?.kind === DeclKind.Target) {
        /* A flag is no target: a cycle through one is reported as the flag's, not as a target's failure. */
        return this.answer(name, declaresTarget(def) ? def : undefined, () => this.resolveTargetDecl(def, stack));
      } else if (def?.kind === DeclKind.Property) {
        return this.answerGroups(name, () => this.resolveProperty(name, def, stack, target => this.resolveTargetDecl(target, stack)));
      } else if (this.isWithinRepository(name)) {
        /* A name within a declared repository (`@npm:foo:1.0`): what the
         * repository answers it with here. */
        return this.answer(name, undefined, () => this.lookupFileValueGroups(parseName(name), stack).then(sourcesOfGroups));
      } else {
        const hints: string[] = [];
        hints.push(...this.unknownNameHints(Name.fromLiteral(name), !useFrameOf(stack)));
        throw this.unresolvedNameError(name, stack, `Unknown name '${name}'`, hints);
      }
    }
  }

  /**
   * Resolve the property `name` (the entry `def`) to the sources its
   * applicable declarations name, by value, read under `callerOverrides`;
   * where none applies and it has a `default` target, to what `fallback`
   * resolves that target to, as one value written as `name`.
   */
  private resolveProperty(
    name: string,
    def: IPropertyEntry,
    stack: IDependencyStack | undefined,
    fallback: (target: ITargetDecl) => Computable<SourceRef[]>,
    callerOverrides?: Constraints
  ): Computable<IValueGroup[]> {
    return this.getContextWithOverrides(callerOverrides)
      .getAvailableDecls(def, stack)
      .then(applicable => {
        const merged = mergedDecls(applicable);
        if (merged === undefined && def.fallbackTarget !== undefined) {
          return fallback(def.fallbackTarget).then(sources => [{ written: Name.fromLiteral(name), sources }]);
        }
        const decl = unmatchedIfAbsent(merged, name, def);
        return this.lookupValues(decl, undefined, stack, "files", (value, info) =>
          this.lookupFileValueGroups(value.value, info, { callerOverrides, provenance: { value, property: decl } })
        ).then(lists => lists.flat());
      });
  }

  public getPrefixTargetIfExists(name: Name, stack?: IDependencyStack): IPrefixTarget | undefined {
    const result = this.model.getPrefixMatch(name);
    if (result) {
      return prefixTarget(this.resolvePrefixGroups(result, stack), result);
    }
    /* A name nothing declares, which this configuration was given a value
     * for: it names what the value names. */
    const written = name.toUnmaskedString();
    if (this.constrains(written)) {
      return prefixTarget(this.resolveGroups(written, stack), { rest: Name.fromLiteral(""), name: written, retainedPrefix: "" });
    }
    return this.matchDeclaredNamespace(name, stack);
  }

  /**
   * Match `name` to a namespace the project declares with no property of its
   * name: the longest whose levels lead the name, where the name is the
   * namespace or a pattern over its children (its next level has a pattern).
   * @return the match, as {@link getPrefixTargetIfExists} gives one, or
   * undefined where no such namespace leads the name, or the name goes on
   * under it with a literal, which names a path.
   */
  private matchDeclaredNamespace(name: Name, stack?: IDependencyStack): IPrefixTarget | undefined {
    const components = name.components();
    const levels: string[] = [];
    let declared: { path: string; ns: DeclaredNamespace; next?: Name } | undefined;
    for (const [index, component] of components.entries()) {
      if (component.hasGlob() || component.hasVarSubst()) {
        break;
      }
      levels.push(component.toUnmaskedString());
      const path = levels.join(NAME_COMPONENT_SEPARATOR);
      const ns = this.model.getDeclaredNamespace(path);
      if (ns !== undefined) {
        declared = { path, ns, next: components[index + 1] };
      }
    }
    if (declared === undefined || (declared.next !== undefined && !declared.next.hasGlob() && !declared.next.isEmpty())) {
      return undefined;
    }
    const groups = Computable.resolve<IValueGroup[]>([
      { written: Name.fromLiteral(declared.path), sources: [this.makeNamespaceRef(declared.path, declared.ns, undefined, stack)] },
    ]);
    /* What follows the namespace's levels, and what of them a projection after it keeps, as a prefix match gives them. */
    const literal = name.getLiteralPrefix();
    const matched = literal.substring(0, declared.path.length + 1);
    const colon = matched.lastIndexOf(NAME_LEVEL_SEPARATOR);
    return prefixTarget(groups, {
      rest: name.substring(declared.path.length + 1),
      name: declared.path,
      retainedPrefix: colon === -1 ? matched : matched.substring(colon + 1),
    });
  }

  /**
   * Resolve what the prefix `match` names, by value ({@link resolveGroups}):
   * what its declaration resolves to, except where the name is a declared namespace whose fallback (the property
   * of its name) is itself a namespace: then the declared namespace, its
   * fallback answering for the names it does not declare.
   */
  protected resolvePrefixGroups(
    match: Pick<IDeclaredMatch, "name" | "namespace">,
    stack?: IDependencyStack
  ): Computable<IValueGroup[]> {
    const { namespace } = match;
    if (namespace === undefined) {
      return this.resolveGroups(match.name, stack);
    }
    return this.resolveGroups(match.name, stack).then(groups => {
      const sources = sourcesOfGroups(groups);
      const [only] = sources;
      return sources.length === 1 && only instanceof Reference && only.namesNamespace()
        ? [
            {
              written: Name.fromLiteral(match.name),
              sources: [this.makeNamespaceRef(match.name, namespace, only as IncompleteRef | NamespaceRef, stack)],
            },
          ]
        : groups;
    });
  }

  /**
   * Make the reference to the declared namespace `ns`, named `name`, as a
   * namespace of this configuration ({@link DeclaredNamespaceView}): its
   * entries are what looking up each name declared in it answers in this
   * configuration ({@link lookUpChild}), then those of `fallback`, the
   * namespace its own name's property names, that it does not declare.
   */
  private makeNamespaceRef(
    name: string,
    ns: DeclaredNamespace,
    fallback: IncompleteRef | NamespaceRef | undefined,
    stack?: IDependencyStack
  ): NamespaceRef {
    const declared = new Map(ns.getChildren());
    const view = new DeclaredNamespaceView(
      name,
      declared,
      fallback,
      key => this.lookUpChild(`${name}${NAME_COMPONENT_SEPARATOR}${key}`, declared.get(key)!, stack),
      this.operation
    );
    return new NamespaceRef(view, name);
  }

  /**
   * Look up the child `name` of a declared namespace, declared as `item`, as
   * looking up the name answers in this configuration (a repository declared
   * in it, its namespace). A target whose type has no rule for this
   * configuration's operation is no child: resolves to
   * undefined. A target that fails to resolve for another reason is still a
   * child, the reference to it failing where it is materialized, as the name
   * would.
   */
  private lookUpChild(
    name: string,
    item: ITargetDecl | DeclaredNamespace,
    stack?: IDependencyStack
  ): Computable<Reference | undefined> {
    if (!(item instanceof DeclaredNamespace) && this.model.getRepositoryImplementation(item.type) === undefined) {
      return this.hasRuleFor(name, stack).then(
        has => (has ? new TargetRef(this, name) : undefined),
        () => new TargetRef(this, name)
      );
    }
    const found =
      item instanceof DeclaredNamespace
        ? (this.getPrefixTargetIfExists(Name.fromLiteral(name), stack)?.target ?? Computable.resolve<SourceRef[]>([]))
        : this.resolveTarget(name, stack);
    return found.then(
      (sources): Reference | undefined => {
        const [reference] = sources.flatMap(source => (source instanceof Reference ? [source] : []));
        return reference;
      },
      (err: unknown) => {
        if (item instanceof DeclaredNamespace) {
          throw err;
        }
        return new TargetRef(this, name);
      }
    );
  }

  public getCachedOrBuild(
    manifest: string,
    create: (ctx: ActionContext) => Computable<BuildResult>,
    options?: ICreateOptions
  ): Computable<FileSet> {
    return this.execution.buildCache.getOrCreate(manifest, create, {
      processLimit: this.execution.processLimit,
      socket: this.execution.socket,
      ...options,
    });
  }

  /**
   * Look up each of `prop`'s values with `tail` ({@link lookupStringValue} or
   * {@link lookupFileValue}), handing it the value's use frame. A value that is
   * not a name (a map block) is refused with a message naming the use
   * `expects` ("a string", "files"). This is the only check of
   * that for `default` and global properties and sync coordinates, which
   * Validate does not see.
   */
  private lookupValues<T>(
    prop: IPropertyDecl,
    target: ITargetDecl | undefined,
    stack: IDependencyStack | undefined,
    expects: string,
    tail: (value: INameValue, info: IDependencyStack) => Computable<T>
  ): Computable<T[]> {
    return Computable.forAll(
      prop.values.map(value =>
        isNameValue(value)
          ? tail(value, { property: prop, target, value, next: stack }).labelled(new ReferenceLabel({ value, property: prop, target }))
          : Computable.reject<T>(mapInWrongContextError(prop, expects))
      ),
      (...resolved: T[]) => resolved
    );
  }

  public lookupNameProperty(
    prop: IPropertyDecl,
    target?: ITargetDecl,
    stack?: IDependencyStack,
    callerOverrides?: Constraints
  ): Computable<Name[]> {
    return this.lookupValues(prop, target, stack, "a string", (value, info) => this.lookupStringValue(value, info, callerOverrides));
  }

  /**
   * Look up one written value in a STRING context as its substituted Name. No
   * reference is resolved and no provenance is stamped. A caller override
   * applies; a `<k=v>` written on the value is part of its text, not a
   * requirement. The Name keeps its rename facet, for REWRITE and projection
   * readers.
   */
  private lookupStringValue(value: INameValue, info: IDependencyStack, callerOverrides?: Constraints): Computable<Name> {
    return this.getContextWithOverrides(callerOverrides)
      .inFile(value.source.file)
      .substituteNameVars(value.value, info, callerOverrides);
  }

  public lookupStringProperty(
    prop: IPropertyDecl,
    target?: ITargetDecl,
    stack?: IDependencyStack,
    callerOverrides?: Constraints
  ): Computable<Property> {
    return this.lookupNameProperty(prop, target, stack, callerOverrides).then(
      names =>
        new Property(
          names.map(name => name.toString()),
          prop
        )
    );
  }

  public lookupMap(
    prop: IPropertyDecl,
    target?: ITargetDecl,
    stack?: IDependencyStack,
    callerOverrides?: Constraints
  ): Computable<PropertyMap> {
    return this.lookupMapDecl(prop, target, stack, new Set(), callerOverrides);
  }

  public lookupGlobalMap(name: string, stack?: IDependencyStack, callerOverrides?: Constraints): Computable<PropertyMap> {
    return this.lookupMapReference(Name.fromLiteral(name), stack, stack, new Set(), false, callerOverrides);
  }

  /** Look up the MAP property `prop` as {@link lookupMap} does, `seen` holding
   * the properties already on the chain of map references. */
  private lookupMapDecl(
    prop: IPropertyDecl,
    target: ITargetDecl | undefined,
    stack: IDependencyStack | undefined,
    seen: Set<IPropertyDecl>,
    callerOverrides?: Constraints
  ): Computable<PropertyMap> {
    if (seen.has(prop)) {
      return Computable.reject(new FabrError(`Circular map reference at '${prop.name.toDisplayString()}'`));
    }
    const nextSeen = new Set(seen).add(prop);
    if (hasMapValue(prop)) {
      /* One `{ … }` block. Validate checks this for a target's property; a
       * global is checked only here. */
      if (prop.values.length > 1) {
        return Computable.reject(
          new FabrError(`'${prop.name.toDisplayString()}' must be a single \`{ ... }\` block or bare reference(s), not a mix`)
        );
      }
      const block = prop.values[0];
      return this.lookupMapBlock(isMapValue(block) ? block.entries : [], target, stack, nextSeen, callerOverrides);
    }
    /* References: each value names a block-valued property, looked up in this
     * configuration (so a shared map's `${...}` reads the consumer's), and the
     * maps are merged in written order, a later entry replacing an earlier one.
     * Each merged entry's origin records the written reference it came through. */
    return Computable.forAll(
      prop.values.filter(isNameValue).map(value =>
        this.inFile(value.source.file)
          .lookupMapReference(value.value, { property: prop, target, value, next: stack }, stack, nextSeen, true, callerOverrides)
          .then((map): [PropertyMap, INameValue] => [map, value])
      ),
      (...maps: [PropertyMap, INameValue][]) => {
        const merged: PropertyMap = new Map();
        for (const [map, value] of maps) {
          mergeMapInto(merged, map, value);
        }
        return merged;
      }
    );
  }

  /** Chase a map reference (a top-level bare value or an in-block splice) to
   * the named block-valued property and look it up, `seen`-guarded. Where
   * `written` (the reference is written in a build file), a property read only
   * an entry at a time ({@link IPropertyDecl.entriesOnly}) is refused. */
  private lookupMapReference(
    name: Name,
    info: IDependencyStack | undefined,
    stack: IDependencyStack | undefined,
    seen: Set<IPropertyDecl>,
    written: boolean,
    callerOverrides?: Constraints
  ): Computable<PropertyMap> {
    return this.referencedProperty(name, info).then(({ prop, property, name: substituted, context }) => {
      if (written && prop?.entriesOnly) {
        throw wholeMapError(substituted);
      }
      if (!prop) {
        /* A property nothing sets here is an empty map. */
        if (property) {
          return new Map();
        }
        throw new FabrError(`'${substituted.toDisplayString()}' does not name a map property`);
      }
      return context.lookupMapDecl(prop, undefined, stack, seen, callerOverrides);
    });
  }

  /** Look up one block's items in written order: a `key = value;` entry sets its
   * key (strings to their word list; a nested block to a sub-map, several to a
   * list of sub-maps; strings and blocks mixed are an error, which Validate
   * checks only for a target's property); a `NAME;` splice merges the named
   * map's entries in at that position. A later value replaces an earlier one.
   * Each entry records its origin ({@link recordMapOrigin}): the written entry,
   * and the splices it came through. */
  private lookupMapBlock(
    entries: IMapItemDecl[],
    target: ITargetDecl | undefined,
    stack: IDependencyStack | undefined,
    seen: Set<IPropertyDecl>,
    callerOverrides?: Constraints
  ): Computable<PropertyMap> {
    return Computable.forAll(
      entries.map((item): Computable<PropertyMapValue | PropertyMap> => {
        if (item.kind === DeclKind.Splice) {
          return this.inFile(item.source.file).lookupMapReference(item.ref, stack, stack, seen, true, callerOverrides);
        }
        const blocks = item.values.filter(isMapValue);
        if (blocks.length === 0) {
          /* A scalar entry keeps its value list (like any property), so a consumer
           * can serialize it as an array or join it per its own schema. */
          return this.lookupStringProperty(item, target, stack, callerOverrides).then(prop => prop.getValues());
        }
        if (blocks.length < item.values.length) {
          return Computable.reject(new FabrError(`map value '${item.name.toDisplayString()}' is either strings or maps, not a mix`));
        }
        return Computable.forAll(
          blocks.map(value => this.lookupMapBlock(value.entries, target, stack, seen, callerOverrides)),
          (...maps: PropertyMap[]) => (maps.length === 1 ? maps[0] : maps)
        );
      }),
      (...resolved: (PropertyMapValue | PropertyMap)[]) => {
        const map: PropertyMap = new Map();
        entries.forEach((item, i) => {
          if (item.kind === DeclKind.Splice) {
            mergeMapInto(map, resolved[i] as PropertyMap, item);
          } else {
            map.set(item.name.toBaseString(), resolved[i] as PropertyMapValue);
            recordMapOrigin(map, item.name.toBaseString(), { entry: item, via: [] });
          }
        });
        return map;
      }
    );
  }

  public lookupSplice(splice: ISpliceDecl, stack?: IDependencyStack): Computable<ISplicedEntry[]> {
    return this.inFile(splice.source.file).splicedEntries(splice.ref, stack, new Set());
  }

  /** Look up the entries of the map property `name` names, as declarations, chasing references to other maps `seen`-guarded. */
  private splicedEntries(name: Name, stack: IDependencyStack | undefined, seen: Set<IPropertyDecl>): Computable<ISplicedEntry[]> {
    return this.referencedProperty(name, stack).then(({ prop, property, name: substituted, context }) => {
      if (prop?.entriesOnly) {
        throw wholeMapError(substituted);
      }
      if (!prop) {
        /* A property nothing sets here supplies nothing. */
        if (property) {
          return [];
        }
        throw new FabrError(`'${substituted.toDisplayString()}' does not name a map property, so it cannot be spliced`);
      }
      return context.mapEntries(prop, stack, seen);
    });
  }

  /** Look up the entries of the MAP property `prop` as declarations, in written order (see {@link lookupMapDecl}). */
  private mapEntries(prop: IPropertyDecl, stack: IDependencyStack | undefined, seen: Set<IPropertyDecl>): Computable<ISplicedEntry[]> {
    if (seen.has(prop)) {
      return Computable.reject(new FabrError(`Circular map reference at '${prop.name.toDisplayString()}'`));
    }
    const nextSeen = new Set(seen).add(prop);
    const flat = (lists: ISplicedEntry[][]): ISplicedEntry[] => lists.flat();
    if (hasMapValue(prop)) {
      if (prop.values.length > 1) {
        return Computable.reject(
          new FabrError(`'${prop.name.toDisplayString()}' must be a single \`{ ... }\` block or bare reference(s), not a mix`)
        );
      }
      const block = prop.values[0];
      return Computable.forAll(
        (isMapValue(block) ? block.entries : []).map(item =>
          item.kind === DeclKind.Splice
            ? this.inFile(item.source.file).splicedEntries(item.ref, stack, nextSeen)
            : Computable.resolve([{ decl: item, context: this }])
        ),
        (...lists: ISplicedEntry[][]) => flat(lists)
      );
    }
    return Computable.forAll(
      prop.values
        .filter(isNameValue)
        .map(value => this.inFile(value.source.file).splicedEntries(value.value, { property: prop, value, next: stack }, nextSeen)),
      (...lists: ISplicedEntry[][]) => flat(lists)
    );
  }

  public lookupWildcardProperties(
    props: IPropertyDecl[],
    stack?: IDependencyStack,
    callerOverrides?: Constraints,
    deferGuards = false
  ): Computable<{ key: Name; decl: IPropertyDecl }[]> {
    const context = this.getContextWithOverrides(callerOverrides);
    return Computable.forAll(
      props.map(prop =>
        deferGuards ? Computable.resolve(true) : context.inFile(prop.source.file).guardAdmits(prop.name.getConstraints(), stack)
      ),
      (...admitted: boolean[]) => props.filter((_, i) => admitted[i])
    ).then(members =>
      Computable.forAll(
        members.map(prop => context.inFile(prop.source.file).substituteNameVars(prop.name.withConstraints([]), stack)),
        (...keys: Name[]) => keys.map((key, i) => ({ key, decl: members[i] }))
      )
    );
  }

  public lookupProjection(
    prop: IPropertyDecl,
    target?: ITargetDecl,
    stack?: IDependencyStack,
    callerOverrides?: Constraints
  ): Computable<Name | undefined> {
    return this.lookupNameProperty(prop, target, stack, callerOverrides).then(names => {
      if (names.length > 1) {
        throw new FabrError(
          `property '${prop.name.toDisplayString()}' is a projection and takes a single value (found ${names.length})`
        );
      }
      return names[0];
    });
  }

  public lookupFileProperty(
    prop: IPropertyDecl,
    target?: ITargetDecl,
    stack?: IDependencyStack,
    callerOverrides?: Constraints
  ): Computable<SourceRef[]> {
    return this.lookupValues(prop, target, stack, "files", (value, info) =>
      this.lookupFileValue(value.value, info, { callerOverrides, provenance: { value, property: prop, target } })
    ).then(lists => lists.flat());
  }

  public lookupFileValue(
    name: Name,
    stack: IDependencyStack | undefined,
    options?: {
      callerOverrides?: Constraints;
      relativeTo?: IDecl;
      provenance?: { value: INameValue; property: IPropertyDecl; target?: ITargetDecl };
    }
  ): Computable<SourceRef[]> {
    return this.lookupFileValueGroups(name, stack, options).then(sourcesOfGroups);
  }

  /** Look up `ref`, a name a verb was given, as {@link lookupFileValue} does, a namespace it names whole with a root target taken as that target ({@link builtWhole}). */
  private lookupNamed(ref: INameValue, stack?: IDependencyStack): Computable<SourceRef[]> {
    return this.lookupFileValue(ref.value, stack, { relativeTo: ref }).then(sources => sources.map(builtWhole));
  }

  /**
   * Look up `name` as {@link lookupFileValue} does, by value: where it is
   * exactly a global, each value it holds (in turn, where that is a global
   * too) with what it names; otherwise one value, written as `name` is once
   * substituted.
   */
  protected lookupFileValueGroups(
    name: Name,
    stack: IDependencyStack | undefined,
    options?: {
      callerOverrides?: Constraints;
      relativeTo?: IDecl;
      provenance?: { value: INameValue; property: IPropertyDecl; target?: ITargetDecl };
    }
  ): Computable<IValueGroup[]> {
    const provenance = options?.provenance;
    /* A bare path is rooted at the property's declaration, unless `relativeTo`
     * says otherwise (a stdin redirect). */
    const relativeTo = options?.relativeTo ?? provenance?.property;
    /* Judged on the name as written: a `${NAME}` or a `` `cmd` `` part makes
     * it no literal target name, whatever text it substitutes to. */
    const substituted = name.getSubstitutions().length > 0;
    /* A value written as `ref<k=v>` is looked up in this configuration with its
     * requirement applied, so the target it names builds under those
     * constraints and the model step (made by that configuration) records them. */
    return this.inFile(relativeTo?.source.file)
      .lookupContextFor(name, options?.callerOverrides, stack)
      .then(({ context, reference, substitutions }) => {
        const resolved = context.lookupFileSource(reference, relativeTo, stack, substituted);
        if (!provenance) {
          return resolved;
        }
        const { value, property, target } = provenance;
        /* A failure looking the value up is the reference's. A target's own
         * failure becomes the reference's when the target is built, through the
         * step stamped on it. */
        const step = context.modelStep(value, property, target, substitutions);
        return resolved
          .then(groups =>
            groups.map(group => ({ ...group, sources: group.sources.map(source => context.withModelStep(source, step)) }))
          )
          .catch((err: Error): never => {
            throw failureOfReference(step, err);
          });
      });
  }

  /**
   * Get the configuration a reference is looked up in, the reference fully
   * substituted with its `<k=v>` stripped, and the substitutions made.
   * Constraints apply lowest to highest as this configuration's, the
   * reference's own `<k=v>`, then `callerOverrides`, so a caller's override (a
   * rule forcing `BUILD_OPERATION=run` on a tool) wins over a requirement on
   * the same key.
   */
  private lookupContextFor(
    name: Name,
    callerOverrides?: Constraints,
    stack?: IDependencyStack
  ): Computable<{ context: BuildContextImpl; reference: Name; substitutions: ISubstitution[] }> {
    return this.substituteTraced(name, stack).then(({ name: substituted, substitutions }) => {
      if (!substituted.hasConstraints()) {
        return { context: this.getContextWithOverrides(callerOverrides), reference: substituted, substitutions };
      }
      /* Caller override last, so it wins on a shared key. */
      const merged = constraintsOf(substituted.getConstraints()).with(callerOverrides);
      return { context: this.getContextWithOverrides(merged), reference: substituted.withConstraints([]), substitutions };
    });
  }

  public modelStep(
    value: INameValue,
    property: IPropertyDecl,
    target?: ITargetDecl,
    substitutions?: readonly ISubstitution[]
  ): IModelStep {
    return {
      kind: MODEL_PROVENANCE,
      value,
      constraints: this.constraints,
      property,
      target,
      ...(substitutions !== undefined && substitutions.length > 0 ? { substitutions } : {}),
    };
  }

  /** Stamp `step`, the written reference `source` was found by, on it. */
  private withModelStep(source: SourceRef, step: IModelStep): SourceRef {
    if (source instanceof FileSet || source instanceof Reference) {
      return source.withStep(step);
    }
    return source;
  }

  public materialize(ref: INameValue, stack?: IDependencyStack): Computable<Array<FileSource | IncompleteRef | NamespaceRef>> {
    return this.materializeWith(ref, stack, (context, sources) =>
      materializeShallow(context, sources).then(materialized => ({ materialized, failures: [] }))
    ).then(({ sources }) => sources);
  }

  public materializeEach(
    ref: INameValue
  ): Computable<{ sources: Array<FileSource | IncompleteRef | NamespaceRef>; failures: Error[] }> {
    return this.materializeWith(ref, undefined, materializeShallowEach);
  }

  public materializeChildren(
    namespace: IncompleteRef | NamespaceRef
  ): Computable<Array<{ name: string; whole: boolean; sources: FileSource[]; failures: Error[] }>> {
    type Child = { name: string; whole: boolean; sources: FileSource[]; failures: Error[] };
    return namespace.children().then(children =>
      Computable.forAll(
        [...children].map(([name, child]): Computable<Child[]> => {
          if (child instanceof NamespaceRef || child instanceof IncompleteRef) {
            /* A namespace it holds is taken as its own children in turn, named under its name. */
            return this.materializeChildren(child).then(
              inner => inner.map(each => ({ ...each, name: `${name}${NAME_COMPONENT_SEPARATOR}${each.name}` })),
              (err: unknown) => [{ name, whole: true, sources: [], failures: [toError(err)] }]
            );
          }
          const { whole } = child;
          return materializeShallowEach(this.resolutionContext(), [child as SourceRef])
            .then(({ materialized, failures }) =>
              this.applyProjections(materialized).then(sources => [{ name, whole, sources, failures }])
            )
            .catch(err => [{ name, whole, sources: [] as FileSource[], failures: [toError(err)] }]);
        }),
        (...found: Child[][]) => found.flat()
      )
    );
  }

  /** Materialize what `ref` names with `shallow`, for {@link materialize} and
   * {@link materializeEach}. */
  private materializeWith(
    ref: INameValue,
    stack: IDependencyStack | undefined,
    shallow: typeof materializeShallowEach
  ): Computable<{ sources: Array<FileSource | IncompleteRef | NamespaceRef>; failures: Error[] }> {
    return this.lookupNamed(ref, stack).then(found => this.materializeFound(found.map(versionsOf), shallow));
  }

  /** Materialize `sources`, what a name was looked up to, with `shallow`: each namespace among them as it stands, the rest as their content. */
  private materializeFound(
    sources: SourceRef[],
    shallow: typeof materializeShallowEach
  ): Computable<{ sources: Array<FileSource | IncompleteRef | NamespaceRef>; failures: Error[] }> {
    const incomplete = sources.filter(
      (source): source is IncompleteRef | NamespaceRef => source instanceof Reference && source.namesNamespace()
    );
    return shallow(
      this.resolutionContext(),
      sources.filter(source => !(source instanceof Reference && source.namesNamespace()))
    ).then(({ materialized, failures }) =>
      this.applyProjections(materialized).then(content => ({
        sources: [...content, ...incomplete] as Array<FileSource | IncompleteRef | NamespaceRef>,
        failures,
      }))
    );
  }

  public materializeElements(
    ref: INameValue
  ): Computable<Array<{ written: Name; sources: Array<FileSource | IncompleteRef | NamespaceRef>; failures: Error[] }>> {
    return this.lookupFileValueGroups(ref.value, undefined, { relativeTo: ref }).then(groups => {
      /* Each whole reference a value names on its own, written as its name; the rest of the value together, written as the value. */
      const elements = groups.flatMap(({ written, sources }) => {
        const taken = sources.map(versionsOf);
        const isElement = (source: SourceRef): boolean => source instanceof Reference && source.whole;
        const rest = taken.filter(source => !isElement(source));
        return [
          ...taken.filter(isElement).map(element => ({ written: writtenAs(element as Reference), sources: [element] })),
          ...(rest.length === 0 ? [] : [{ written, sources: rest }]),
        ];
      });
      return Computable.forAll(
        elements.map(({ written, sources }) =>
          this.materializeFound(sources, materializeShallowEach).then(materialized => ({ written, ...materialized }))
        ),
        (...each: Array<{ written: Name; sources: Array<FileSource | IncompleteRef | NamespaceRef>; failures: Error[] }>) => each
      );
    });
  }

  /** Look up the sources `name` names, after substituting it, by value: a
   * name that is exactly a global (or a name a constraint gives a value), as
   * the values it holds ({@link resolveGroups}); anything else as one value,
   * written as `name` once substituted. A name ending in `?` or `!` whose rest
   * is a declared target's name is a reference to the target with that
   * marker, unless `substituted` says the written name made substitutions. */
  private lookupFileSource(
    name: Name,
    relativeTo: IDecl | undefined,
    stack?: IDependencyStack,
    substituted = false
  ): Computable<IValueGroup[]> {
    return this.substituteNameVars(name, stack).then((substName): IValueGroup[] | Computable<IValueGroup[]> => {
      /* `foo?` / `foo!`, `foo` a declared target: a marker on the reference
       * to it, for the collection it is written in. Where `foo` resolves to
       * anything but references to targets, the name is looked up as
       * written. */
      const marked = substituted ? undefined : this.markedTarget(substName);
      if (marked !== undefined) {
        return Computable.resolve(this.lookupSubstituted(marked.unmarked, relativeTo, stack)).then(groups => {
          const sources = sourcesOfGroups(groups);
          return sources.length > 0 && sources.every(source => source instanceof TargetRef)
            ? [{ written: substName, sources: sources.map(source => (source as TargetRef).marked(marked.override)) }]
            : this.lookupSubstituted(substName, relativeTo, stack);
        });
      }
      return this.lookupSubstituted(substName, relativeTo, stack);
    });
  }

  /**
   * Look up the sources `substName` names, its substitutions already made, by
   * value ({@link IValueGroup}):
   * - where a declared name, or a name the constraints give a value, is the
   *   whole of it, what that name resolves to by value, or, with a `-> name`
   *   written on it, renamed, as one value;
   * - where one is a prefix of it ({@link getPrefixTargetIfExists}), the rest
   *   of the name projected over what it resolves to ({@link project}), as one
   *   value;
   * - otherwise, where it is written in a build file (`relativeTo`), the files
   *   it selects relative to that file's directory, as one set, one value;
   * - otherwise (a constraint's value, which has nothing to root a path at),
   *   it throws `Unknown name`.
   *
   * A literal name written in a build file that selects nothing is an error:
   * a {@link NameResolutionError}, or `Unknown name` with suggestions where no
   * use frame is on the stack (a name on the command line). A name with a glob
   * that selects nothing is no error.
   */
  private lookupSubstituted(
    substName: Name,
    relativeTo: IDecl | undefined,
    stack?: IDependencyStack
  ): IValueGroup[] | Computable<IValueGroup[]> {
    if (substName.isEmpty()) {
      return [];
    }
    const targetDep = this.getPrefixTargetIfExists(substName, stack);
    const renameTo = substName.getRenameTo()?.toUnmaskedString();
    if (targetDep !== undefined && targetDep.rest.isEmpty()) {
      /* The whole name: what it resolves to, by value; with a `-> name`, what
       * that renames ({@link renamedAs}), as it renames a reader's package. */
      return renameTo === undefined
        ? targetDep.groups
        : targetDep.target.then(sources => [
            { written: substName, sources: sources.map(source => renamedAs(source, renameTo, substName.toDisplayString())) },
          ]);
    }
    return andThen(this.lookupPart(substName, relativeTo, stack, targetDep), sources => [{ written: substName, sources }]);
  }

  /** Look up `substName` where it is no whole prefix target, as {@link lookupSubstituted} describes, `targetDep` the prefix of it that is one, if any. */
  private lookupPart(
    substName: Name,
    relativeTo: IDecl | undefined,
    stack: IDependencyStack | undefined,
    targetDep: IPrefixTarget | undefined
  ): SourceRef[] | Computable<SourceRef[]> {
    if (targetDep) {
      const { target, rest, retainedPrefix } = targetDep;
      /* `rest`, the name after the declared prefix, is projected over what
       * the prefix resolves to. A rename (`sel -> tmpl`) rides on `rest`
       * (Name.substring keeps it) and is applied by `find`, its names taking
       * the place of `retainedPrefix`. A slash-form reference keeps the
       * written prefix in result names, a colon-form one does not. */
      const project = (
        t: Array<SourceRef | Unbuilt>,
        miss: Miss | undefined
      ): Array<SourceRef | Unbuilt> | Computable<Array<SourceRef | Unbuilt>> =>
        this.project(t, { pattern: rest, prefix: retainedPrefix }, miss) as
          Array<SourceRef | Unbuilt> | Computable<Array<SourceRef | Unbuilt>>;
      /* Selecting nothing is an error only for a name with a declaration
       * to report at (`relativeTo`; otherwise the driver reports "matched
       * no files"), and only where the whole of `substName` is literal, not
       * just `rest`: after a glob, the projection applies to whatever the
       * glob matched, and finding nothing there is no error. */
      const miss: Miss | undefined =
        relativeTo && !substName.hasGlob()
          ? selected =>
              selected
                ? undefined
                : new NameResolutionError(substName, declPosn(useFrameOf(stack)?.value ?? relativeTo), useSiteOf(stack))
          : undefined;
      return target.then(reached => project(reached, miss) as SourceRef[] | Computable<SourceRef[]>);
    } else if (relativeTo) {
      /* A path relative to the build file's directory, projected now over the
       * source the file was read through: the project's tree, or for a
       * plugin's lib file its package's files. `Name.relativeTo` adds the directory as a `:`
       * prefix, which `find` strips, so a result keeps the name as written:
       * `./astro.config.mjs` in `docs/BUILD.fabr` is the file
       * `astro.config.mjs`. A leading `../` is dropped by FileSet's name
       * canonicalization (`../scripts/gendoc.ts` is `scripts/gendoc.ts`), so
       * two files that flatten to one name conflict. */
      /* A literal naming neither a declaration nor a file: a failed lookup of
       * the value in a build file, or `Unknown name` with suggestions on the
       * command line (no use frame), as in resolveTarget. */
      const miss: Miss | undefined = substName.hasGlob()
        ? undefined
        : selected => {
            if (selected) {
              return undefined;
            }
            const frame = useFrameOf(stack);
            const reason = frame ? undefined : `Unknown name '${substName.toDisplayString()}'`;
            return withHints(
              new NameResolutionError(substName, declPosn(frame?.value ?? relativeTo), useSiteOf(stack), reason),
              this.unknownNameHints(substName, !frame)
            );
          };
      /* An absolute path names no target: written `/x` anywhere (on the Windows
       * command line, `\\server\share` too, read as `//server/share`), or
       * `C:\x` on the command line on Windows (read as `C:/x`). */
      const onCommandLine = relativeTo.source.file.split(NAME_COMPONENT_SEPARATOR).at(-1) === COMMAND_LINE_FILE;
      const windowsPath = onCommandLine && process.platform === "win32" && WINDOWS_ABSOLUTE.test(substName.toUnmaskedString());
      if (isAbsoluteName(substName) || windowsPath) {
        throw new NameResolutionError(
          substName,
          declPosn(useFrameOf(stack)?.value ?? relativeTo),
          useSiteOf(stack),
          `'${substName.toDisplayString()}' is an absolute path, which names no target`
        );
      }
      const pattern = substName.relativeTo(relativeTo.source.file);
      return this.applyProjection(relativeTo.source.fs, [{ pattern, prefix: "" }], miss).then(data => [data]);
    } else {
      /* A constraint's value (see resolveTarget), from `-D` or a `<k=v>`,
       * carries no declaration to root a path at: only a declared name
       * answers it. */
      throw this.unresolvedNameError(
        substName.toUnmaskedString(),
        undefined,
        `Unknown name '${substName.toDisplayString()}'`,
        this.unknownNameHints(substName, true)
      );
    }
  }

  /** Substitute every `${NAME}` and command in `name`. `callerOverrides` is the
   * reader's override, applied over a `${NAME<k=v>}`'s requirement. */
  private substituteNameVars(name: Name, stack?: IDependencyStack, callerOverrides?: Constraints): Computable<Name> {
    return this.substituteTraced(name, stack, callerOverrides).then(({ name: substituted }) => substituted);
  }

  /** Substitute `name` as {@link substituteNameVars} does, also answering what
   * each `${NAME}` gave and where that came from. */
  private substituteTraced(
    name: Name,
    stack?: IDependencyStack,
    callerOverrides?: Constraints
  ): Computable<{ name: Name; substitutions: ISubstitution[] }> {
    const parts = name.getSubstitutions();
    if (parts.length === 0) {
      return Computable.resolve({ name, substitutions: [] });
    }
    return Computable.forAll(
      parts.map(part => this.substitutedText(part, stack, callerOverrides)),
      (...texts: Array<{ text: SecureString; substitution?: ISubstitution }>) => ({
        name: name.substitute(new Map(parts.map((part, i) => [part, texts[i].text]))),
        substitutions: texts.flatMap(({ substitution }) => (substitution === undefined ? [] : [substitution])),
      })
    );
  }

  /** Get one substituted part's text, with what it substituted: a property's
   * value (with its pattern edit applied, or its unset edit, which reads a
   * name with no value as unset), or a command's stdout. Two
   * identically-written commands are one action to the build cache, so run
   * once. */
  private substitutedText(
    part: NamePart,
    stack?: IDependencyStack,
    callerOverrides?: Constraints
  ): Computable<{ text: SecureString; substitution?: ISubstitution }> {
    if (part.kind === NamePartKind.CommandSubst) {
      return this.runCommandSubst(part, stack).then(text => ({ text }));
    }
    const edit = part.edit;
    const read = (context: BuildContextImpl): Computable<{ text: SecureString; substitution?: ISubstitution }> =>
      edit !== undefined && isUnsetEdit(edit)
        ? (part.constraints === undefined || callerOverrides === undefined
            ? context
            : context.getContextWithOverrides(callerOverrides)
          )
            .getOptionalProperty(part.value, stack)
            .then(prop => {
              const text = this.unsetEditedText(prop?.toString(), edit, part.value, stack);
              return { text, substitution: { name: part.value, value: text.toDisplayString(), origin: prop?.origin } };
            })
        : context.getProperty(part.value, stack, part.constraints === undefined ? undefined : callerOverrides).then(prop => {
            const text = edit === undefined ? prop.toString() : editedText(prop.toString(), edit, part);
            return { text, substitution: { name: part.value, value: text.toDisplayString(), origin: prop.origin } };
          });
    if (part.constraints === undefined) {
      return read(this);
    }
    /* `${NAME<k=v>}`: NAME is read under the requirement, whose values are
     * substituted here first. */
    const constraints = part.constraints;
    return Computable.forAll(
      constraints.map(([, value]) => this.substituteNameVars(value, stack, callerOverrides)),
      (...values: Name[]) => constraintsOf(constraints.map(([key], i): NameConstraint => [key, values[i]]))
    ).then(required => read(this.getContextWithOverrides(required)));
  }

  /**
   * @return the text the unset edit `edit` makes of `value`, the value of
   * `name` (undefined where it has none): for `:-`, the word where the value
   * is unset or empty, else the value; for `:+`, the word where it is neither,
   * else empty text; for `:?`, the value. Throws for `:?` where the value is
   * unset or empty, the word its message.
   */
  private unsetEditedText(
    value: SecureString | undefined,
    edit: UnsetEdit,
    name: string,
    stack: IDependencyStack | undefined
  ): SecureString {
    const missing = value === undefined || value.length === 0;
    switch (edit.operator) {
      case ":-":
        return missing ? SecureString.of(unsetWord(edit)) : value;
      case ":+":
        return SecureString.of(missing ? "" : unsetWord(edit));
      case ":?":
        if (missing) {
          const word = unsetWord(edit);
          throw this.unresolvedNameError(name, stack, word === "" ? `'${name}' is unset or empty` : word, []);
        }
        return value;
    }
  }

  /**
   * Run one `` `cmd` `` substitution and return the text it produced: look up
   * the command list the parser attached and run it for its output
   * ({@link runResolvedCommand}).
   */
  private runCommandSubst(part: NamePart, stack?: IDependencyStack): Computable<SecureString> {
    const command = part.command;
    if (command === undefined || command.length === 0) {
      return Computable.reject(new FabrError(`Malformed command substitution '${part.value}'`));
    }
    const written = useFrameOf(stack);
    return this.lookupCommandList(command, written?.property, written?.target, stack).then(substituted =>
      this.runResolvedCommand(substituted, part.value, stack)
    );
  }

  /**
   * Materialize each looked-up stage's command as a runnable and run the
   * command list for its output ({@link captureOutput}). `written` names the
   * command in errors and in the work item it reports as.
   */
  private runResolvedCommand(substituted: CommandListLookup, written: string, stack?: IDependencyStack): Computable<SecureString> {
    return Computable.forAll(
      substituted.map(stages =>
        Computable.forAll(
          stages.map(stage => this.materializeSubstStage(stage, written, stack)),
          (...resolved: MaterializedCommandStage[]) => resolved
        )
      ),
      (...pipelines: MaterializedCommandList) => pipelines
    ).then(pipelines =>
      this.captureOutput(pipelines, written).then(text =>
        pipelines.flat().some(stageIsMasked) ? SecureString.masked(text, `\`${written}\``) : SecureString.of(text)
      )
    );
  }

  /**
   * Run a resolved command list and return its stdout as text: stage it as
   * `generate` does, perform it as a build action through the cache, and
   * normalize the output of its pipelines, taken in order
   * ({@link normalizeCommandOutput}). The action belongs to no target
   * ({@link runOwnAction}) and stages no `srcs`, only what its stages carry.
   * `written` labels the work.
   */
  private captureOutput(pipelines: MaterializedCommandList, written: string): Computable<string> {
    if (pipelines.length === 0) {
      return Computable.resolve("");
    }
    const captured = captureStages(pipelines);
    const { files, specs } = stagePipeline(captured, EMPTY_FILESET);
    const action = createPipelineAction(
      files,
      specs,
      captured.map(stages => stages[0].stdin),
      undefined
    );
    return this.runOwnAction(action, { kind: "command-subst", command: written })
      .then(output =>
        Computable.forAll(
          captured.map((_, index) => output.get(substCapture(index)).then(file => (file ? file.readString() : ""))),
          (...texts: string[]) => texts.join("")
        )
      )
      .then(normalizeCommandOutput);
  }

  /** Materialize one stage for execution: its command as a runnable, its args
   * taken literally. A substitution has no `srcs`, so unlike a `generate` stage
   * no arg is glob-expanded. */
  private materializeSubstStage(
    stage: ICommandStageLookup,
    written: string,
    stack?: IDependencyStack
  ): Computable<MaterializedCommandStage> {
    if (stage.stdin !== undefined) {
      return Computable.reject(new FabrError(`'< ' is not available in a command substitution (in \`${written}\`)`));
    }
    return this.lookupFileValue(stage.command.name, stack, {
      relativeTo: stage.command.ref,
      callerOverrides: this.runOverrides(),
    })
      .then(sources => collectRunnable(this, this.resolutionContext(`\`${written}\``), sources, stage.command.name.toDisplayString()))
      .then(runnable => ({
        runnable,
        args: stage.args.map(arg => arg.name.toString()),
        stdout: stage.stdout?.name.toString(),
        stderr: stage.stderr?.name.toString(),
        mergedTo: stage.mergedTo,
      }));
  }

  /**
   * Look up the property the bare reference `ref` names: substitute it
   * (positioned by `info`) and find the one declaration of it that applies
   * here (see {@link ReferencedProperty}). Chases a map reference (`metadata =
   * SHARED`) or a command reference (`run = shared_cmd`); the caller decides
   * what a name that is no property means.
   */
  public referencedProperty(ref: Name, info?: IDependencyStack): Computable<ReferencedProperty> {
    return this.substituteNameVars(ref, info).then((name): Computable<ReferencedProperty> | ReferencedProperty => {
      const def = this.lookupDecl(name.toUnmaskedString());
      if (def?.kind !== DeclKind.Property) {
        return { prop: undefined, property: false, name, context: this };
      }
      /* A map or command property takes one declaration, as a scalar does; with
       * none applying here it is unset. */
      return this.getAvailableDecls(def, info).then(applicable => ({
        prop: soleDecl(applicable),
        property: true,
        name,
        context: this,
      }));
    });
  }

  public lookupCommand(prop: IPropertyDecl, target?: ITargetDecl, stack?: IDependencyStack): Computable<CommandListLookup> {
    return this.getCommandList(prop, target, stack, new Set()).then(command => this.lookupCommandList(command, prop, target, stack));
  }

  /** Substitute every name of each pipeline of `command` ({@link lookupCommandStage}). */
  private lookupCommandList(
    command: CommandList,
    prop: IPropertyDecl | undefined,
    target: ITargetDecl | undefined,
    stack: IDependencyStack | undefined
  ): Computable<CommandListLookup> {
    return Computable.forAll(
      command.map(stages =>
        Computable.forAll(
          stages.map(stage => this.lookupCommandStage(stage, prop, target, stack)),
          (...resolved: ICommandStageLookup[]) => resolved
        )
      ),
      (...pipelines: CommandListLookup) => pipelines
    );
  }

  /** Get the raw (unsubstituted) command list of a command property: its
   * parsed command, a single `cmd args…` stage, or — when the sole value
   * references another command-valued property — that property's command list
   * (chased, `seen`-guarded, mirroring lookupMapDecl). Rejects a malformed
   * command, which Validate does not see in a global. */
  private getCommandList(
    prop: IPropertyDecl,
    target: ITargetDecl | undefined,
    stack: IDependencyStack | undefined,
    seen: Set<IPropertyDecl>
  ): Computable<CommandList> {
    if (seen.has(prop)) {
      return Computable.reject(new FabrError(`Circular command reference at '${prop.name.toDisplayString()}'`));
    }
    const command = prop.command;
    if (command !== undefined) {
      return "error" in command
        ? Computable.reject(
            new NameResolutionError(
              Name.fromLiteral(declName(prop)),
              { ...prop.source, offset: command.offset },
              useSiteOf(stack),
              `Invalid command: ${command.error}`
            )
          )
        : Computable.resolve(command.pipelines);
    }
    const names = prop.values.filter(isNameValue);
    if (names.length === 0) {
      return Computable.resolve([]);
    }
    /* A sole bare name may name another command-valued property
     * ({@link referencedProperty}); otherwise it is a one-stage `cmd`. */
    if (names.length === 1) {
      const value = names[0];
      const info: IUseFrame = { property: prop, target, value, next: stack };
      const nextSeen = new Set(seen).add(prop);
      /* A property nothing sets here is no command. */
      return this.inFile(value.source.file)
        .referencedProperty(value.value, info)
        .then(({ prop: ref, property, context }) =>
          ref
            ? context.getCommandList(ref, undefined, stack, nextSeen)
            : Computable.resolve<CommandList>(property ? [] : [[{ command: value, args: [] }]])
        );
    }
    const [command0, ...args] = names;
    return Computable.resolve([[{ command: command0, args }]]);
  }

  /** Substitute every name of one stage, keeping each written {@link INameValue}
   * as the resolved name's `ref`. */
  private lookupCommandStage(
    stage: ICommandStage,
    prop: IPropertyDecl | undefined,
    target: ITargetDecl | undefined,
    stack: IDependencyStack | undefined
  ): Computable<ICommandStageLookup> {
    /* A command substitution in a value with no property (a global's) uses the
     * caller's stack as it stands, with no use frame per name. */
    const position = (value: INameValue): Computable<IPositionedName> =>
      this.substituteName(value, prop ? { property: prop, target, value, next: stack } : stack).then(name => ({ name, ref: value }));
    const positionOpt = (value: INameValue | undefined): Computable<IPositionedName | undefined> =>
      value ? position(value) : Computable.resolve(undefined);
    return Computable.forAll(
      [
        position(stage.command),
        Computable.forAll(stage.args.map(position), (...args: IPositionedName[]) => args),
        positionOpt(stage.stdin),
        positionOpt(stage.stdout),
        positionOpt(stage.stderr),
      ],
      (command, args, stdin, stdout, stderr): ICommandStageLookup => ({
        site: prop && { property: prop, target },
        command,
        args,
        stdin,
        stdout,
        stderr,
        mergedTo: stage.mergedTo,
      })
    );
  }

  /** Get the targetdef of the declared type `type`. */
  protected targetDefOf(type: string): ITargetDefDecl {
    const targetDef = this.model.getTargetDef(type);
    if (!targetDef) {
      throw new FabrError("Targetdef '" + type + "' not found"); /* Can't happen due to earlier checks */
    }
    return targetDef;
  }

  /** Select the rule that builds the target `context` evaluates, of `type`,
   * with the context it runs in: `context`, or where no rule of its type
   * applies, the one {@link extendedRule} selects. Rejects with the error
   * `noRule` makes where neither applies, and with the target's failure where
   * the rule's implementation fails to load. */
  protected ruleFor<C extends TargetContext>(
    type: string,
    context: C,
    noRule: (selection: IRuleSelection) => Error
  ): Computable<{ context: C | DeclaredTargetContext | SyntheticTargetContext; rule: RuleDefinition }> {
    return this.selectRule(type, context)
      .then(
        (
          selection
        ):
          | { context: C | DeclaredTargetContext | SyntheticTargetContext; rule: SelectableRule }
          | Computable<{ context: C | DeclaredTargetContext | SyntheticTargetContext; rule: SelectableRule }> =>
          selection.rule !== undefined
            ? { context, rule: selection.rule }
            : this.extendedRule(type, context).then(extended => {
                if (extended === undefined) {
                  throw noRule(selection);
                }
                return extended;
              })
      )
      .then(({ context: runsIn, rule }) =>
        this.model.getRuleDefinition(rule).then(
          definition => ({ context: runsIn, rule: definition }),
          err => {
            throw context.failure(err);
          }
        )
      );
  }

  /**
   * Select a rule for the declared target `target`, of `type`, where no rule
   * of its type applies: the rule of the target it is made from, with a
   * context reading that target's properties and resolving itself as `target`
   * (see {@link contextAs}). The target it is made from is found under
   * `build` ({@link madeFromUnder}), or, where it is made from nothing there
   * (a Go module's version, which is a package under `sources` alone), under
   * the first other operation `type` has a rule for, by name, under which it
   * is: one under which resolving it fails is passed over.
   * @return undefined where `target` is not a declared target, no rule of
   * `type` applies under `build`, or it is made from nothing under any of
   * those operations.
   */
  private extendedRule(
    type: string,
    target: TargetContext
  ): Computable<{ context: DeclaredTargetContext | SyntheticTargetContext; rule: SelectableRule } | undefined> {
    if (!(target instanceof DeclaredTargetContext)) {
      return Computable.resolve(undefined);
    }
    const others = this.model.getOperations(type).filter(operation => operation !== "build" && /^[\w-]+$/.test(operation));
    const tryOthers = (
      remaining: readonly string[]
    ): Computable<{ context: DeclaredTargetContext | SyntheticTargetContext; rule: SelectableRule } | undefined> =>
      remaining.length === 0
        ? Computable.resolve(undefined)
        : this.madeFromUnder(type, target, remaining[0])
            .catch(toleratingFailure(undefined))
            .then(found => found ?? tryOthers(remaining.slice(1)));
    return this.getContextWithOverrides(BUILD_OVERRIDE)
      .selectRule(type, target)
      .then(({ rule }) =>
        rule === undefined ? undefined : this.madeFromUnder(type, target, "build").then(found => found ?? tryOthers(others))
      );
  }

  /**
   * Select the rule of the target the declared target `target`, of `type`, is
   * made from under `operation`, with the context it runs in (see
   * {@link extendedRule}): what the reference its one `extends` source was
   * resolved for there names when looked up again here, where that source is
   * a version a reader chose, the target the reader here states it is.
   * @return undefined where no rule of `type` applies under `operation`,
   * `extends` holds other than one source, that source names no declaration
   * or synthetic target here, or no rule of that target's own type applies
   * (default rules are not tried).
   */
  private madeFromUnder(
    type: string,
    target: DeclaredTargetContext,
    operation: string
  ): Computable<{ context: DeclaredTargetContext | SyntheticTargetContext; rule: SelectableRule } | undefined> {
    const override = Constraints.of({ [BUILD_OPERATION]: operation });
    return this.getContextWithOverrides(override)
      .selectRule(type, target)
      .then(({ rule }) =>
        rule === undefined
          ? undefined
          : target
              .resolveSelfWithOverrides(override)
              .then(([self, ...rest]) => (rest.length === 0 && self instanceof TargetRef ? self.resolveTarget() : undefined))
              .then(self => {
                const extended = self === undefined ? [] : (ownRequirements(self)?.entries.get(EXTENDS_KEY) ?? []);
                if (extended.length !== 1) {
                  return undefined;
                }
                const [{ reference, source }] = extended;
                return reference === undefined
                  ? undefined
                  : target.lookupReference(reference).then(sources => {
                      const [here, ...others] = sources;
                      if (others.length > 0) {
                        return undefined;
                      }
                      /* A version a reader chose is the target the reader here states it is. */
                      if (here instanceof ResolvableRef) {
                        return isSelection(source) ? here.source.getTarget?.(versionName(source)) : undefined;
                      }
                      return here instanceof TargetRef ? this.getBase(here) : undefined;
                    });
              })
              .then(base => {
                if (base === undefined || base instanceof TargetRef) {
                  return undefined;
                }
                const context = this.contextAs(base, target.name, target);
                return this.selectRule(context.type, context, []).then(({ rule: madeFrom }) =>
                  madeFrom === undefined ? undefined : { context, rule: madeFrom }
                );
              })
      );
  }

  /**
   * Get the base the target `reference` names, which another target may be
   * made from: its declaration, the synthetic target a namespace states under
   * its name ({@link getTargetRef}), followed where that is a reference to
   * another target, or, for a repository's own target, `reference` itself.
   * @return undefined where its configuration has no target of its name.
   */
  private getBase(reference: TargetRef): Computable<Base | undefined> {
    const { source } = reference;
    if (!(source instanceof BuildContextImpl)) {
      return Computable.resolve(reference);
    }
    const stated = source.statedTargets.get(reference.name);
    if (stated !== undefined) {
      return stated.target.then(target => (target instanceof TargetRef ? this.getBase(target) : target));
    }
    const decl = source.lookupDecl(reference.name);
    return Computable.resolve(decl?.kind === DeclKind.Target ? decl : undefined);
  }

  /**
   * Make the context of `base`, a declaration or a synthetic target, as the
   * target named `name` that `creator` makes: its properties read from `base`,
   * and itself resolved by `name` in `creator`'s own scope.
   */
  private contextAs(
    base: ITargetDecl | SyntheticTarget,
    name: string,
    creator: TargetContext
  ): DeclaredTargetContext | SyntheticTargetContext {
    const named: Named = { name, scope: creator.ownConfiguration };
    return isTargetDecl(base)
      ? new DeclaredTargetContext(base, this.targetDefOf(base.type), this, creator.stack, named, creator.getDeclaredContext())
      : new SyntheticTargetContext(
          this,
          this.targetDefOf(base.type),
          base.properties,
          creator.getDeclaredContext(),
          undefined,
          creator.stack,
          creator,
          named
        );
  }

  /**
   * Resolve `base` as the target named `name` that `creator` makes (see
   * {@link contextAs}), by the rule selected for it, once per name here. A
   * repository's own target resolves as that repository resolves it.
   */
  private resolveAs(base: Base, name: string, creator: TargetContext): Computable<ResolvedNode> {
    if (base instanceof TargetRef) {
      return base.source.resolvedTarget(base.name);
    }
    let resolved = this.resolvedTargets.get(name);
    if (resolved === undefined) {
      const context = this.contextAs(base, name, creator);
      resolved = Computable.detached(() =>
        this.ruleFor(context.type, context, () => this.noRuleError(context)).then(({ context: runsIn, rule }) =>
          this.resolvedTargetByRule(runsIn, rule)
        )
      ).labelled(new NameLabel(name));
      this.resolvedTargets.set(name, resolved);
    }
    return resolved;
  }

  public getTargetRef(creator: TargetContext, name: string, target: () => Computable<SyntheticTarget | TargetRef>): TargetRef {
    if (!this.statedTargets.has(name)) {
      this.statedTargets.set(name, { creator, target: Computable.detached(target).labelled(new NameLabel(name)) });
    }
    return new TargetRef(this, name);
  }

  public hasRuleFor(name: string, stack?: IDependencyStack): Computable<boolean> {
    const decl = this.lookupDecl(name);
    if (!declaresTarget(decl)) {
      return Computable.resolve(false);
    }
    const context = this.targetContextFor(decl, stack);
    return this.selectRule(decl.type, context).then(({ rule }) =>
      rule !== undefined ? true : this.extendedRule(decl.type, context).then(extended => extended !== undefined)
    );
  }

  /** Make the context the declared target `target` is evaluated in, with the
   * target on the stack as under evaluation, and select its rule. */
  public declaredRule(
    target: ITargetDecl,
    stack?: IDependencyStack
  ): Computable<{ context: DeclaredTargetContext | SyntheticTargetContext; rule: RuleDefinition }> {
    const context = this.targetContextFor(target, { evaluating: target, next: stack });
    const noRule = ({ candidates }: IRuleSelection): Error => new NoRuleFoundError(target, this.constraints, candidates);
    return this.ruleFor(target.type, context, noRule);
  }

  /**
   * Resolve the declared target `target`:
   * - a repository declaration to a {@link NamespaceRef} over what its type's
   *   provider makes, once its requirements are resolved and kept in
   *   `resolvedTargets`; a failure is a `DependencyFailedError` for it;
   * - any other to a {@link TargetRef}, its rule selected and the target
   *   resolved by it when the reference is resolved.
   */
  private resolveTargetDecl(target: ITargetDecl, stack?: IDependencyStack): Computable<SourceRef[]> {
    if (isFlagDecl(target)) {
      return this.resolveFlag(target, stack);
    }
    /* A repository has no rule and no build action of its own; the target
     * cache holds one per configuration. */
    const implementation = this.model.getRepositoryImplementation(target.type);
    if (implementation) {
      const context = this.targetContextFor(target, stack);
      const requirements = requirementsOf(implementation, context);
      const repository = provided(this, implementation, context, requirements);
      this.resolvedTargets.set(
        declName(target),
        Computable.forAll([requirements, implementation] as const, (resolved, made) =>
          repositoryNode(this, context, resolved, made, repository)
        )
      );
      /* A repository named whole is the target it says it is in this configuration, where it has one. */
      return repository
        .then((made): SourceRef[] => [new NamespaceRef(made, context.name)])
        .catch(err => {
          throw new DependencyFailedError(target, err);
        });
    }
    return this.resolveDeclaredTarget(target, stack);
  }

  /** Resolve the flag `flag` declares: the {@link Flag} of its name, with the flags its `provides` names. Nothing is built. Rejects where `provides` names anything but flags. */
  private resolveFlag(flag: ITargetDecl, stack?: IDependencyStack): Computable<SourceRef[]> {
    const name = declName(flag);
    return this.targetContextFor(flag, stack)
      .getFileProperty("provides")
      .then((sources): SourceRef[] => {
        const other = sources.find(source => !(source instanceof Flag));
        if (other !== undefined) {
          throw new FabrError(`Flag '${name}' provides something other than flags`).withHelp(
            "a flag's `provides` names other flags only, the switches it turns on with it"
          );
        }
        return [new Flag(name, sources as Flag[])];
      });
  }

  /**
   * Answer the declared target `target` with a reference to it, filing its
   * node, which selects its rule and resolves it when first demanded.
   */
  protected resolveDeclaredTarget(target: ITargetDecl, stack?: IDependencyStack): Computable<SourceRef[]> {
    const name = declName(target);
    if (!this.resolvedTargets.has(name)) {
      this.resolvedTargets.set(
        name,
        Computable.detached(() =>
          this.declaredRule(target, stack).then(({ context, rule }) => this.resolvedTargetByRule(context, rule))
        ).labelled(new NameLabel(name))
      );
    }
    /* A reference to the target with nothing written on it. */
    return Computable.resolve([new TargetRef(this, name)]);
  }

  /** Resolve the target `context` evaluates with `rule`, and @return the reference to it. */
  protected resolveByRule(context: DeclaredTargetContext | SyntheticTargetContext, rule: RuleDefinition): Computable<SourceRef[]> {
    return this.holdResolved(context, this.resolvedTargetByRule(context, rule));
  }

  /** Hold `resolved` as what the target `context` evaluates resolves to, and @return the reference to it. */
  protected holdResolved(
    context: DeclaredTargetContext | SyntheticTargetContext,
    resolved: Computable<ResolvedNode>
  ): Computable<SourceRef[]> {
    const name = context.declaredName;
    this.resolvedTargets.set(name, resolved);
    return resolved.then((): SourceRef[] => [new TargetRef(this, name)]);
  }

  /** Resolve the target `context` evaluates with `rule`. */
  protected resolvedTargetByRule(
    context: DeclaredTargetContext | SyntheticTargetContext,
    rule: RuleDefinition
  ): Computable<ResolvedNode> {
    /* Every requirement is read and the lot resolved as one collection:
     * versions selected and the graph wired, nothing fetched or built. What
     * that fails with (a cycle, a name that resolves to nothing, versions that
     * cannot be reconciled) is the target's failure. */
    return this.resolvedWith(
      context,
      rule,
      statedRequirements(context, rule).then(required => resolveRequirements(context, required))
    );
  }

  /** Make the resolved target `context` evaluates with `rule`, whose requirements resolve to `requirements`. A failure is the target's. */
  protected resolvedWith(
    context: NodeContext,
    rule: RuleDefinition,
    requirements: Computable<ResolvedRequirements>
  ): Computable<ResolvedNode> {
    return requirements
      .then(resolved =>
        targetNode(
          context,
          resolved,
          () => this.evaluateTarget(context, rule, resolved),
          rule.describe === undefined ? undefined : () => this.describeWith(context, rule, resolved)
        )
      )
      .catch(err => {
        throw context.failure(err);
      });
  }

  public resolvedTarget(name: string, make?: () => Computable<ResolvedNode>): Computable<ResolvedNode> {
    const stated = this.statedTargets.get(name);
    if (stated !== undefined) {
      return this.getBase(new TargetRef(this, name)).then(base => {
        if (base === undefined) {
          throw new FabrError(`'${name}' names no target`);
        }
        return this.resolveAs(base, name, stated.creator);
      });
    }
    let resolved = this.resolvedTargets.get(name);
    if (resolved === undefined) {
      if (make === undefined && this.lookupDecl(name)?.kind === DeclKind.Target) {
        /* A declared target named before anything resolved it here: resolve it now. */
        return this.resolveTarget(name).then(() => {
          const held = this.resolvedTargets.get(name);
          if (held === undefined) {
            throw new FabrError(`'${name}' names no target`);
          }
          return held;
        });
      }
      if (make === undefined) {
        throw new FabrError(`internal: '${name}' is referred to before it is resolved`);
      }
      resolved = Computable.detached(make).labelled(new NameLabel(name));
      this.resolvedTargets.set(name, resolved);
    }
    return resolved;
  }

  /** Get the resolved requirements of the declared target `name` where it has been resolved here, otherwise undefined. */
  private heldRequirements(name: string): Computable<ResolvedRequirements> | undefined {
    return this.resolvedTargets.get(name)?.then(getResolvedRequirements);
  }

  public lookUp(ref: INameValue): Computable<SourceRef[]> {
    return this.lookupNamed(ref);
  }

  /**
   * Get the marker `name` ends with, and the name without it, where the rest
   * is literally the name of a target declared where names are looked up here
   * (`foo!`), not a repository; undefined otherwise.
   */
  private markedTarget(name: Name): { override: "force" | "alternate"; unmarked: Name } | undefined {
    const override = name.getMarker();
    if (override === undefined) {
      return undefined;
    }
    const unmarked = name.withoutMarker();
    const text = unmarked.toBaseString();
    const decl = text === "" ? undefined : this.lookupDecl(text);
    return declaresTarget(decl) && !this.model.hasRepositoryType(decl.type) ? { override, unmarked } : undefined;
  }

  public getAction(ref: INameValue, stack?: IDependencyStack): Computable<BuildAction | undefined> {
    return this.inFile(ref.source.file)
      .lookupContextFor(ref.value, undefined, stack)
      .then(({ context, reference }) => context.actionOfTarget(reference.toUnmaskedString(), stack));
  }

  /**
   * Get the build action the rule of the declared target `name` yields, not
   * performed: the one its `action` gives where the rule has one
   * ({@link RuleDefinition.action}), else the one it evaluates to; undefined
   * where the rule yields content. The target's requirements
   * are read from its resolution where it has been resolved, and are resolved
   * here otherwise. A name that is no target throws.
   */
  public actionOfTarget(name: string, stack?: IDependencyStack): Computable<BuildAction | undefined> {
    const def = this.lookupDecl(name);
    if (!declaresTarget(def)) {
      throw new FabrError(`'${name}' is not a target that runs a command`);
    }
    return this.declaredRule(def, stack).then(({ context, rule }): Computable<BuildAction | undefined> | undefined => {
      if (rule.action !== undefined) {
        return rule.action(context).catch(err => {
          throw context.failure(err);
        });
      }
      const resolved = this.heldRequirements(context.declaredName);
      const applied = (parts?: ResolvedRequirements): Computable<BuildAction | undefined> =>
        this.applyRule(context, rule, parts)
          .then(result => (result instanceof BuildAction ? result : undefined))
          .catch(err => {
            throw context.failure(err);
          });
      /* A resolution read here failed as the target's already. */
      return resolved === undefined ? applied() : resolved.then(applied);
    });
  }

  public describe(ref: INameValue, stack?: IDependencyStack): Computable<FileSet | undefined> {
    return this.inFile(ref.source.file)
      .lookupContextFor(ref.value, undefined, stack)
      .then(({ context, reference }) => context.describeTarget(reference.toUnmaskedString(), stack));
  }

  /**
   * Describe the declared target `name` with its rule ({@link describeWith}):
   * undefined where the rule describes nothing. A name that is
   * no target throws.
   */
  private describeTarget(name: string, stack?: IDependencyStack): Computable<FileSet | undefined> {
    const def = this.lookupDecl(name);
    if (!declaresTarget(def)) {
      throw new FabrError(`'${name}' is not a target`);
    }
    return this.declaredRule(def, stack).then(({ context, rule }): Computable<FileSet | undefined> | undefined => {
      if (rule.describe === undefined) {
        return undefined;
      }
      /* A target already resolved has its requirements read from there. */
      const resolved = this.heldRequirements(context.declaredName);
      return resolved === undefined
        ? this.describeWith(context, rule)
        : resolved.then(parts => this.describeWith(context, rule, parts));
    });
  }

  /**
   * Describe a target with `rule`, over `resolved`, its requirements, or where
   * none are given over the rule's requirements resolved here: a yielded
   * BuildAction is performed through the cache, and the files the description
   * is made of are returned as one set.
   */
  private describeWith(context: TargetContext, rule: RuleDefinition, resolved?: ResolvedRequirements): Computable<FileSet> {
    const describe = rule.describe!;
    const held =
      resolved === undefined
        ? statedRequirements(context, rule).then(required => resolveRequirements(context, required))
        : Computable.resolve(resolved);
    return held
      .then(requirements => describe(context, unmaterialized(this, requirements)))
      .then(result => (result instanceof BuildAction ? this.runAction(result, context) : result))
      .then(result =>
        FileSet.unionAll(...(Array.isArray(result) ? result : [result]).filter((part): part is FileSet => part instanceof FileSet))
      )
      .catch(err => {
        throw context.failure(err);
      });
  }

  public resolve(ref: INameValue, stack?: IDependencyStack): Computable<ResolvedRequirements> {
    return this.lookupNamed(ref, stack).then(sources => this.resolveSources(sources));
  }

  /** Resolve `sources` as one unnamed requirement, one collection: a target
   * among them as its node, with each entry the reference it was resolved for. */
  private resolveSources(sources: SourceRef[]): Computable<ResolvedRequirements> {
    return resolveLists(this.resolutionContext(), [sources]).then(({ lists: [resolved], conflicts, collection }) =>
      ResolvedRequirements.of(resolved, conflicts, collection)
    );
  }

  /**
   * Apply a rule to a target: evaluate it over `resolved`, the target's
   * requirements, or where none are given over the rule's requirements resolved
   * here.
   */
  private applyRule(context: TargetContext, rule: RuleDefinition, resolved?: ResolvedRequirements): Computable<RuleResult> {
    const held =
      resolved === undefined
        ? statedRequirements(context, rule).then(required => resolveRequirements(context, required))
        : Computable.resolve(resolved);
    return held.then(requirements => rule.evaluate(context, unmaterialized(this, requirements)));
  }

  /**
   * Evaluate a declared or anonymous target with `rule`: apply the rule, perform
   * a yielded BuildAction through the cache, stamp each FileSet result with the
   * target's provenance, and wrap any failure to identify the target. A plural
   * result (a `sync`'s member carriers) yields each element as its own source.
   */
  protected evaluateTarget(
    context: TargetContext,
    rule: RuleDefinition,
    requirements?: ResolvedRequirements
  ): Computable<SourceRef[]> {
    return this.applyRule(context, rule, requirements)
      .then(result => (result instanceof BuildAction ? this.runAction(result, context) : result))
      .then(result =>
        (Array.isArray(result) ? result : [result]).map(source =>
          source instanceof FileSet ? context.stampProvenance(source) : source
        )
      )
      .catch(err => {
        throw context.failure(err);
      });
  }

  public buildSubTarget(
    owner: TargetContext,
    type: string,
    inputs: SyntheticTargetInputs,
    options?: { label?: string; constraints?: Constraints }
  ): Computable<SourceRef[]> {
    return this.subTargetRule(owner, type, inputs, options).then(({ configuration, context, rule }) =>
      configuration.evaluateTarget(context, rule)
    );
  }

  /** Make the sub-target of `type` that `owner` makes from `inputs`
   * (see {@link buildSubTarget}), and select its rule in its configuration. */
  private subTargetRule(
    owner: TargetContext,
    type: string,
    inputs: SyntheticTargetInputs,
    options?: { label?: string; constraints?: Constraints }
  ): Computable<{ configuration: BuildContextImpl; context: TargetContext; rule: RuleDefinition }> {
    const configuration = this.getContextWithOverrides(options?.constraints);
    /* A sub-target's type without a targetdef is a plugin's internal error. */
    const targetDef = this.model.getTargetDef(type);
    if (!targetDef) {
      throw new FabrError(`Internal error: sub-target type '${type}' has no registered targetdef`);
    }
    const context = new SyntheticTargetContext(
      configuration,
      targetDef,
      inputs,
      owner.getDeclaredContext(),
      options?.label,
      owner.stack,
      owner
    );
    return configuration.ruleFor(type, context, () => this.noRuleError(context)).then(chosen => ({ configuration, ...chosen }));
  }

  /** Make the error for the target `context` (a sub-target, or a target resolved as another is), for which no rule applies: no answer in this configuration. */
  private noRuleError(context: TargetContext): Error {
    return new NoEntryError(
      new FabrError(`No rule matches target '${context.name}' of type '${context.type}' under '${context.operation}'`)
    );
  }

  /** @return true if `name` is a name within a repository declared where this configuration looks names up, otherwise false. */
  private isWithinRepository(name: string): boolean {
    const match = this.getPrefixTargetIfExists(parseName(name));
    const decl = match === undefined ? undefined : this.lookupDecl(match.name);
    return decl?.kind === DeclKind.Target && this.model.hasRepositoryType(decl.type);
  }

  public hasRepositoryType(type: string): boolean {
    return this.model.hasRepositoryType(type) && this.model.getTargetDef(type) !== undefined;
  }

  public makeRepository(
    owner: TargetContext,
    type: string,
    { name, properties = {}, url, credential }: IRepositoryMember
  ): Computable<Namespace> {
    const implementation = this.model.getRepositoryImplementation(type);
    const targetDef = this.model.getTargetDef(type);
    const written = `${owner.name}:${name}`;
    if (implementation === undefined || targetDef === undefined) {
      return Computable.reject(new FabrError(`'${written}' is a ${type}, which no plugin in use defines`));
    }
    const context = new MemberTargetContext(this, targetDef, properties, owner.getDeclaredContext(), name, owner.stack, owner);
    return provided(this, implementation, context, requirementsOf(implementation, context), url, credential);
  }

  public describeSubTarget(
    owner: TargetContext,
    type: string,
    inputs: SyntheticTargetInputs,
    options?: { label?: string; constraints?: Constraints }
  ): Computable<FileSet | undefined> {
    return this.subTargetRule(owner, type, inputs, options).then(({ configuration, context, rule }) =>
      rule.describe === undefined ? undefined : configuration.describeWith(context, rule)
    );
  }

  /**
   * Perform `context`'s build action through the cache, reported as the
   * target's work. A target the run was asked to force
   * ({@link ExecutionContext.forceTarget}) is rebuilt rather than served (see
   * {@link forcedBuild}).
   */
  private runAction(action: BuildAction, context: TargetContext): Computable<FileSet> {
    /* A sub-target's build state is keyed by its declared owner and its own
     * label ({@link BuildAction.targetKey}). */
    const task = context.taskDescription();
    return this.performAction(action, task, {
      force: this.forcedBuild(context),
      targetKey: action.targetKey(context.getDeclaredContext().target, task.label),
    });
  }

  /**
   * Perform an action that belongs to no target, reported as `task`: a
   * `` `cmd` `` substitution, which may be written in a global. Never forced,
   * since `-f` marks targets.
   */
  private runOwnAction(action: BuildAction, task: TaskDescription): Computable<FileSet> {
    return this.performAction(action, task, {});
  }

  /**
   * Perform `action` through the build cache, reported as `task` where the
   * cache does not hold it, and @return its output with the action's
   * `reshape` applied (to a cached output as to a new one). `options.force`
   * performs it whether or not the cache holds it; `targetKey` names the
   * target's build state, absent for an action of no target. Where the run
   * retries failed tests (`--retry-failed`), a cached output with failed
   * tests is performed again, once.
   */
  private performAction(
    action: BuildAction,
    task: TaskDescription,
    options: { force?: boolean; retry?: boolean; targetKey?: string }
  ): Computable<FileSet> {
    const execution = this.execution;
    /* Run only where the cache misses, so a task is reported for each action
     * performed, and only then. */
    const create = (ctx: ActionContext): Computable<BuildResult> =>
      execution.runTask(task, report => action.step.run(action, ctx, report));
    /* The cache derives the key (anchor or complete, by the action's shape),
     * the discoverable deps and the change tracking from the action itself. */
    const outcome = execution.buildCache.getOrCreateAction(action, create, {
      ...options,
      processLimit: execution.processLimit,
      socket: execution.socket,
    });
    const reshape = action.reshape;
    const delivered = (files: FileSet): Computable<FileSet> =>
      reshape === undefined ? Computable.resolve(files) : Computable.resolve(files).then(reshape);
    /* A failed test run served from the cache is performed again, once, under
     * `--retry-failed`, from its own last run: the step decides what it
     * reruns. */
    return outcome.then(({ files, created }) =>
      execution.retryFailed && !created && !options.retry
        ? hasTestFailures(files).then(failed =>
            failed ? this.performAction(action, task, { ...options, retry: true }) : delivered(files)
          )
        : delivered(files)
    );
  }

  /**
   * @return true if `context` belongs to a target the run was asked to force
   * (`-f`, see {@link ExecutionContext.forceTarget}), otherwise false. A
   * sub-target is asked about by its declared owner, so it is forced with the
   * owner, while the declared targets the owner depends on are not.
   */
  private forcedBuild(context: TargetContext): boolean {
    return this.execution.isForced(context.getDeclaredContext().target);
  }
}

/** State what `rule` requires of the target `context` builds: nothing, for a
 * rule without `requirements`. */
function statedRequirements(context: TargetContext, rule: RuleDefinition): Computable<ResolutionSpec> {
  const stated = rule.requirements?.(context) ?? {};
  return stated instanceof Computable ? stated : Computable.resolve(stated);
}

/**
 * Make the error for reading a map (block-valued) property in a non-map
 * context, where it would otherwise yield an empty result (`version =
 * 1.0-${MAP}` interpolating to "1.0-", `deps = MAP` contributing no files).
 */
function mapInWrongContextError(prop: IPropertyDecl, context: string): Error {
  return new FabrError(`'${prop.name.toDisplayString()}' is a map and cannot be used as ${context}`).withHelp(
    `a map is referenced by bare name from a MAP property (\`metadata = ${prop.name.toDisplayString()};\`); ` +
      `it cannot be \${...}-interpolated or read as files`
  );
}

/**
 * Get the selected declaration, or throw {@link unmatchedError} where no
 * declaration of the property, ordinary or `default`, applies to this
 * configuration.
 */
function unmatchedIfAbsent(selected: IPropertyDecl | undefined, name: string, entry: IPropertyEntry): IPropertyDecl {
  if (selected) {
    return selected;
  }
  throw unmatchedError(name, entry);
}

/** Make the error for a property that is declared, but none of whose
 * declarations applies to this configuration. */
function unmatchedError(name: string, entry: IPropertyEntry): Error {
  const guards = [...entry.decls, ...entry.defaults].map(guardText);
  /* A private declaration has no `default` tier. */
  const remedy = entry.decls.some(decl => decl.private)
    ? "add an unguarded declaration"
    : `add an unguarded declaration, or a 'default ${name} = …;'`;
  return new FabrError(`'${name}' is declared, but no declaration of it applies to this configuration`).withHelp(
    `it is declared under ${guards.join(", ")} — ${remedy}`
  );
}

/**
 * @return `source`, or, where it is a reference to a reader's package that
 * states no version, has no marker and selects no files, an
 * {@link IncompleteRef} naming the package's published versions
 * (`fabr ls @mvn:g:a`), where the reader can list them.
 */
function versionsOf(source: SourceRef): SourceRef {
  return source instanceof ResolvableRef &&
    source.versionConstraint === undefined &&
    source.override === undefined &&
    source.projections.length === 0 &&
    isRepositoryReader(source.source) &&
    isNamespace(source.source) &&
    source.source.list !== undefined
    ? new IncompleteRef(source.source, source.name, undefined, source.repositoryName)
    : source;
}

/** Make the error for `rule` selected for a target inside its own application. */
function recursiveRuleError(rule: RuleBlockDefinition): FabrError {
  const { decl } = rule;
  const guards = [
    ...decl.properties.map(([key, pattern]) => `${key}=${pattern.toDisplayString()}`),
    ...decl.targetProperties.map(([key, pattern]) => `${decl.param}.${key}=${pattern.toDisplayString()}`),
  ];
  const head = `${decl.type === undefined ? "default rule" : `rule ${decl.type}`} ${decl.param}${guards.length > 0 ? `<${guards.join(", ")}>` : ""}`;
  return new FabrError(`'${head}' is applied inside its own application`).withHelp(
    "a target its block declares, or one made from it, is matched by the same rule again, which would apply it without end"
  );
}

/**
 * What a reference to a property names (see `referencedProperty`): the one
 * declaration of it that applies here (`prop`), none where nothing sets it
 * here; whether the name is a property at all (`property`); the name as
 * substituted; and the configuration its values are looked up in.
 */
interface ReferencedProperty {
  readonly prop?: IPropertyDecl;
  readonly property: boolean;
  readonly name: Name;
  readonly context: BuildContextImpl;
}

/** Make the error for `name`, a MAP property read only an entry at a time ({@link IPropertyDecl.entriesOnly}), used as a whole map. */
function wholeMapError(name: Name): FabrError {
  const shown = name.toDisplayString();
  return new FabrError(`'${shown}' is read only an entry at a time, so it cannot be used as a whole map`).withHelp(
    `name each entry to pass on, as in '{ HOME = \${${shown}.HOME}; }'`
  );
}

/** @return the constraints a reference requires (`ref<k=v>`), if it requires any. */
function requirementOf(name: Name): Constraints | undefined {
  return name.hasConstraints() ? constraintsOf(name.getConstraints()) : undefined;
}

/** Make the {@link Constraints} `constraints`, each value's text the key's value. */
function constraintsOf(constraints: readonly NameConstraint[]): Constraints {
  const required: Record<string, string> = Object.create(null);
  for (const [key, value] of constraints) {
    if (value.isMasked()) {
      throw new FabrError(`'${key}=${value.toDisplayString()}' may hold a secret, which cannot be a configuration value`);
    }
    required[key] = value.toUnmaskedString();
  }
  return Constraints.of(required);
}

/** What the result of a rule's block and the block's targets it reaches require ({@link RuleScope.lookupBlockRequirements}). */
interface BlockRequirements {
  /** What the result reference names, under {@link RESULT_KEY}, and each requirement of each target reached that its rule states for `build`, named `<target>.<requirement>`. */
  readonly build: ReadonlyMap<string, RequiredSources>;
  /** Each requirement of each target reached that its rule states for `run`, named as in `build`. */
  readonly run: ReadonlyMap<string, RequiredSources>;
  /** What the result reference names. */
  readonly result: ReadonlyArray<SourceRef>;
  /** The requirement name each key of `build` and `run` stands for. */
  readonly names: ReadonlyMap<string, string>;
  /** Each target reached, by name, with whether its rule collects permissively, what it declares it builds and the advisories it declares its build fixes. */
  readonly reachedTargets: ReadonlyMap<string, Pick<ResolutionSpec, "permissive" | "result" | "fixes">>;
}

/** The name of what a block's result reference names among the requirements of a rule written in `.fabr`: no `<target>.<requirement>`. */
const RESULT_KEY = "result";

/**
 * @return what the target `node` stands for builds, as its rule declares it:
 * `"files"` where it is plain, the package its rule declares (renamed where it
 * was) at the node's version where the rule states none, or undefined where
 * the rule declares nothing or `node` is no target's node.
 */
function builtBy(node: Unbuilt | undefined): Builds | undefined {
  if (!(node instanceof ResolvedNode)) {
    return undefined;
  }
  const { declared, plain } = node.content;
  if (plain === true) {
    return "files";
  }
  return declared === undefined
    ? undefined
    : {
        package: node.packageName,
        ...(declared.format === undefined ? {} : { format: declared.format }),
        ...(node.version === undefined ? {} : { version: node.version }),
      };
}

/** A Windows absolute path as the command line reads one (`C:/x`). */
const WINDOWS_ABSOLUTE = /^[A-Za-z]:\//;

/**
 * Apply a substitution's pattern edit to the text it read. Where any of the
 * text is masked, the whole result is, shown as the substitution as written
 * (`${KEY%%-*}`): an edit may keep any part of it.
 */
function editedText(text: SecureString, edit: PatternEdit, part: NamePart): SecureString {
  const edited = applyPatternEdit(text.toUnmaskedString(), edit);
  return text.isMasked() ? SecureString.masked(edited, new Name([part]).toDisplayString()) : SecureString.of(edited);
}

/** @return true if `stage` holds text from a masked source (its arguments, or its runnable's arguments or environment), otherwise false. */
function stageIsMasked(stage: MaterializedCommandStage): boolean {
  return (
    stage.args.some(arg => arg.isMasked()) ||
    stage.runnable.args.some(argumentIsMasked) ||
    [...stage.runnable.env.values()].some(value => value.isMasked())
  );
}

/** @return true if `arg` holds text from a masked source, otherwise false. */
function argumentIsMasked(arg: RunnableArgument): boolean {
  if (arg instanceof SecureString) {
    return arg.isMasked();
  }
  return typeof arg === "object" && "join" in arg && arg.parts.some(argumentIsMasked);
}

/** @return true if `name` is written as an absolute path, starting `/`,
 * otherwise false. In a build file `C:/x` is a projection out of `C` on every host. */
function isAbsoluteName(name: Name): boolean {
  return name.toString().startsWith("/");
}

/** @return the sources of a requirement as read. */
function sourcesOf(read: Read): Array<SourceRef | Unbuilt> {
  return Array.isArray(read) ? read : read.sources;
}

/**
 * Make the definition of a rule written in `.fabr`, `block`: a rule as any
 * other, its implementation the block's application to each target it is
 * selected for ({@link RuleScope}).
 */
export function blockRuleDefinition(block: RuleBlockDefinition): RuleDefinition {
  const scopeOf = (context: TargetContext): RuleScope =>
    context.ruleState(block, () => {
      /* A rule selected inside its own application would apply without end:
       * its block's targets are made anew in each application. */
      if (enclosingRules(context).some(enclosing => enclosing.decl === block.decl)) {
        throw context.failure(recursiveRuleError(block));
      }
      return new RuleScope(block, context);
    });
  return {
    type: block.type,
    properties: block.properties,
    targetProperties: block.targetProperties,
    requirements: context => Computable.resolve(undefined).then(() => scopeOf(context).requirements(context.stack)),
    evaluate: (context, requirements) => scopeOf(context).evaluate(requirements),
    action: context => scopeOf(context).action(context.stack),
  };
}

/**
 * One application of a rule written in `.fabr`: its block, applied to the
 * target it matched (`matched`), in that target's configuration. It is the
 * rule's implementation for that target:
 * - {@link requirements} states what the block's result and the block's
 *   targets it reaches require, so they all resolve as the matched target's
 *   one collection;
 * - {@link evaluate} builds the matched target from them.
 *
 * It also answers the names the block scopes: the block's configurations,
 * made on demand, two per constraint set ({@link config}); the block's
 * targets, resolved there; the matched target as `<param>`; and its
 * properties as `<param>.<name>` (the `aliased*` methods).
 */
class RuleScope {
  /** The block's configurations made so far. */
  private readonly configs: ScopedBuildContext[] = [];
  /** The state the rules of the block's targets keep, per configuration and target. */
  private readonly states = new Map<ScopedBuildContext, Map<string, Map<object, unknown>>>();
  /** The configuration the result is built in, once computed. */
  private resultConstraints?: Computable<Constraints>;
  /** What the block looks up for the matched target, once started. */
  private lookedUp?: Computable<BlockRequirements>;
  /** The matched target's requirements as resolved, where it has no resolved target to read them from (a target a rule's code made). */
  private given?: ResolvedRequirements;
  /** The configuration the rule applies in: the matched target's. */
  private readonly constraints: Constraints;

  constructor(
    public readonly rule: RuleBlockDefinition,
    public readonly matched: TargetContext
  ) {
    this.constraints = matched.taskDescription().constraints;
  }

  /** The rule's parameter, the name the block gives the matched target. */
  public get param(): string {
    return this.rule.decl.param;
  }

  /**
   * Get the block's configuration of `constraints`, made on first use over the
   * rule file's configuration of them; with `unresolved`, the one in which
   * each of the block's targets is its node with its requirements left
   * unresolved ({@link ScopedBuildContext.unresolved}).
   */
  public config(constraints: Constraints, unresolved = false): ScopedBuildContext {
    const held = this.configs.find(config => config.unresolved === unresolved && config.hasConstraints(constraints));
    if (held !== undefined) {
      return held;
    }
    const parent = (this.matched.getDeclaredContext().configurationOf(constraints) as BuildContextImpl).inFile(
      this.rule.decl.source.file
    );
    const config = new ScopedBuildContext(parent.model, constraints, parent.execution, this, parent, unresolved);
    this.configs.push(config);
    return config;
  }

  /** Get the configuration the result is built in: the matched target's, with the `<k=v>` written on the result reference applied once substituted. Done once. */
  public resultConfiguration(): Computable<Constraints> {
    return (this.resultConstraints ??= this.config(this.constraints)
      .substituteName(this.rule.decl.implementation.result)
      .then(name => this.constraints.with(requirementOf(name))));
  }

  /**
   * State what the matched target requires: what the block looks up for it
   * ({@link lookupBlockRequirements}), collected permissively. Where the
   * result is one whole target, it is what the matched target is made from
   * (`extends`), so the matched target builds and passes on what the result
   * does; otherwise the matched target builds files.
   */
  public requirements(stack?: IDependencyStack): Computable<ResolutionSpec> {
    return this.lookupBlockRequirements(stack).then(({ build, run, result }) => {
      const whole = soleWholeTarget([...result]);
      if (whole === undefined) {
        return { build: new Map(build), run: new Map(run), permissive: true, result: "files" as const };
      }
      const rest = [...build].filter(([key]) => key !== RESULT_KEY);
      return whole.nodes().then(([node]): ResolutionSpec => ({
        build: new Map<string, RequiredSources>([[EXTENDS_KEY, new PackageSources([whole])], ...rest]),
        run: new Map(run),
        permissive: true,
        result: builtBy(node),
      }));
    });
  }

  /**
   * Build the matched target from `requirements`, its requirements resolved:
   * what it is made from where the result is one whole target, with what the
   * result reference wrote on it (a `-> name`) applied, and otherwise the files
   * the result names, as one set.
   */
  public evaluate(requirements: Unmaterialized<Record<string, RequiredSources>>): Computable<RuleResult> {
    this.given = requirements.resolved;
    return requirements.resolved.entries.has(EXTENDS_KEY)
      ? requirements.materialize(EXTENDS_KEY)
      : requirements.materialize(RESULT_KEY).then((sets): FileSet => (sets.length === 1 ? sets[0] : FileSet.unionAll(...sets)));
  }

  /**
   * Get the build action that builds the matched target, not performed: where
   * the result is one whole target, that target's action, in the
   * configuration the block resolves it in; otherwise undefined.
   */
  public action(stack?: IDependencyStack): Computable<BuildAction | undefined> {
    return Computable.forAll([this.lookupBlockRequirements(stack), this.resultConfiguration()] as const, ({ result }, constraints) => {
      const whole = soleWholeTarget([...result]);
      if (whole === undefined) {
        return undefined;
      }
      /* The block looks its result up in its unresolved configuration, where a
       * target of the block is its node; the action is the one the resolved
       * configuration builds. A target outside the block is its own
       * configuration's. */
      const source =
        whole.source instanceof BuildContextImpl && !(whole.source instanceof ScopedBuildContext && whole.source.unresolved)
          ? whole.source
          : this.config(constraints);
      return source.actionOfTarget(whole.name, stack);
    });
  }

  /** Get the matched target's requirements as resolved, which hold what each target of the block the result reaches requires. */
  private collection(): Computable<ResolvedRequirements> {
    const { matched } = this;
    if (matched instanceof DeclaredTargetContext) {
      return matched.resolvedSelf().then(getResolvedRequirements);
    }
    return this.given === undefined
      ? Computable.reject(new FabrError(`internal: the requirements of '${matched.name}' are read before it is evaluated`))
      : Computable.resolve(this.given);
  }

  /** Get the requirements of the block's target `name`, which the result reaches: its part of the matched target's, with how its rule collects and what it declares it builds (`reached`). */
  public requirementsOf(
    name: string,
    reached: Pick<ResolutionSpec, "permissive" | "result" | "fixes">
  ): Computable<ResolvedRequirements> {
    return this.collection().then(collected => collected.ofTarget(name, reached));
  }

  /** Get the state `rule` keeps for the block's target `name` in the configuration of `constraints`, made by `make` on first use: one in each configuration, however the target is looked up there. */
  public ruleState<T>(name: string, constraints: Constraints, rule: object, make: () => T): T {
    const config = this.config(constraints);
    const byTarget = this.states.get(config) ?? new Map<string, Map<object, unknown>>();
    this.states.set(config, byTarget);
    const byRule = byTarget.get(name) ?? new Map<object, unknown>();
    byTarget.set(name, byRule);
    if (!byRule.has(rule)) {
      byRule.set(rule, make());
    }
    return byRule.get(rule) as T;
  }

  /** Resolve the block's target `name` in the block's ordinary configuration of `constraints`, and @return it resolved. */
  public resolvedTarget(name: string, constraints: Constraints, stack?: IDependencyStack): Computable<ResolvedNode> {
    const config = this.config(constraints);
    return config.resolveTarget(name, stack).then(() => config.resolvedTarget(name));
  }

  /**
   * Look up what the block's result and every target of the block it reaches
   * require, in the configuration the result is built in: the targets the
   * result names, and those named by what each of them requires, however
   * read. They are read in the unresolved configuration, so nothing here
   * waits on the targets this answers. Done once. Each requirement is named
   * `<target>.<requirement>` (`names` gives the requirement each key stands
   * for), in the order the block declares its targets, after what the result
   * reference itself names, under {@link RESULT_KEY}. A target named under
   * other constraints is not reached.
   */
  public lookupBlockRequirements(stack?: IDependencyStack): Computable<BlockRequirements> {
    /* Held before it runs, so a request made while it runs depends on it. */
    return (this.lookedUp ??= Computable.detached(() => this.lookupReached(stack)));
  }

  /** Look up what {@link lookupBlockRequirements} returns. */
  private lookupReached(stack?: IDependencyStack): Computable<BlockRequirements> {
    interface Requires {
      readonly permissive: boolean;
      readonly result?: Builds;
      readonly fixes?: ReadonlyArray<string>;
      /** Each requirement, with the operation its collection is resolved for. */
      readonly entries: ReadonlyArray<[string, Read, string]>;
    }
    return this.resultConfiguration().then(constraints => {
      const at = this.config(constraints, true);
      const named = (sources: ReadonlyArray<SourceRef | Unbuilt>): ITargetDecl[] => [
        ...new Set(
          sources.flatMap(source =>
            source instanceof TargetRef && source.source === at.nodes ? (this.rule.localTarget(source.name) ?? []) : []
          )
        ),
      ];
      /* What each target requires, read once. */
      const read = new Map<ITargetDecl, Computable<Requires>>();
      const requirementsOf = (target: ITargetDecl): Computable<Requires> => {
        const held = read.get(target);
        if (held !== undefined) {
          return held;
        }
        const requires = at.declaredRule(target, stack).then(({ context, rule }): Computable<Requires> => {
          return statedRequirements(context, rule).then(stated => {
            const entries = specEntries(stated);
            return Computable.forAll(
              entries.map(([, required]) => (required instanceof Computable ? required : Computable.resolve(required))),
              (...values: Read[]): Requires => ({
                permissive: stated.permissive === true,
                result: stated.result,
                fixes: stated.fixes,
                entries: entries.map(([name, , operation], index): [string, Read, string] => [name, values[index], operation]),
              })
            );
          });
        });
        read.set(target, requires);
        return requires;
      };
      /* `reached` with the targets reached from `frontier` added, each with what it requires. */
      const reach = (
        frontier: ReadonlyArray<ITargetDecl>,
        reached: ReadonlyMap<ITargetDecl, Requires>
      ): Computable<ReadonlyMap<ITargetDecl, Requires>> =>
        frontier.length === 0
          ? Computable.resolve(reached)
          : Computable.forAll(frontier.map(requirementsOf), (...found: Array<Requires>) => found).then(found => {
              const next = new Map(reached);
              frontier.forEach((target, index) => next.set(target, found[index]));
              const further = found
                .flatMap(each => named(each.entries.flatMap(([, value]) => sourcesOf(value))))
                .filter(target => !next.has(target));
              return reach([...new Set(further)], next);
            });
      const { targets } = this.rule.decl.implementation;
      return this.result(constraints, stack, true).then(sources =>
        reach(named(sources), new Map()).then(reached => {
          const build = new Map<string, RequiredSources>([[RESULT_KEY, sources]]);
          const run = new Map<string, RequiredSources>();
          const names = new Map<string, string>([[RESULT_KEY, RESULT_KEY]]);
          const reachedTargets = new Map<string, Pick<ResolutionSpec, "permissive" | "result" | "fixes">>();
          for (const target of targets) {
            const found = reached.get(target);
            if (found !== undefined) {
              const local = declName(target);
              reachedTargets.set(local, { permissive: found.permissive, result: found.result, fixes: found.fixes });
              for (const [name, value, operation] of found.entries) {
                (operation === "run" ? run : build).set(`${local}.${name}`, value);
                names.set(`${local}.${name}`, name);
              }
            }
          }
          return { build, run, result: sources, names, reachedTargets };
        })
      );
    });
  }

  /**
   * Make the node of the block's target `context` evaluates with `rule`, for
   * the unresolved configuration, its requirements left unresolved. Its
   * dependencies are the references among its `dependencies`, `provided` and
   * `optional_provided` requirements, unbound, except that a reference to
   * another of the block's targets is bound to that one's node; what it passes
   * on is what any target's node passes on ({@link passedOn}), its `extends`
   * read as material; and its build is the target's in the block's ordinary
   * configuration of `constraints`. Every requirement is read, as resolving a
   * target reads them, so a cycle among the block's targets is found here. A
   * failure is the target's.
   */
  public blockTargetNode(context: DeclaredTargetContext, rule: RuleDefinition, constraints: Constraints): Computable<ResolvedNode> {
    const name = declName(context.target);
    const target = (): Computable<ResolvedNode> => this.resolvedTarget(name, constraints, context.stack);
    const edgesOf = (sources: ReadonlyArray<SourceRef | Unbuilt>): Computable<Dependency[]> =>
      Computable.forAll(
        sources.map((source): Computable<Dependency[]> =>
          source instanceof ResolvableRef
            ? Computable.resolve([{ reference: source }])
            : source instanceof TargetRef
              ? source
                  .nodes()
                  .then(nodes =>
                    nodes
                      .filter((node): node is ResolvedNode => isPackage(node))
                      .map((pkg): Dependency => ({ reference: source, package: pkg }))
                  )
              : Computable.resolve([])
        ),
        (...edges: Dependency[][]) => edges.flat()
      );
    return statedRequirements(context, rule)
      .then(stated => {
        const entries = specEntries(stated);
        return Computable.forAll(
          entries.map(([, required]) => (required instanceof Computable ? required : Computable.resolve(required))),
          (...values: Read[]) => ({ result: stated.result, lists: new Map(entries.map(([key], index) => [key, values[index]])) })
        );
      })
      .then(({ result, lists }) => {
        /* What the target is made from is read as material, joining no
         * resolution, as any target's is. */
        const made = lists.get(EXTENDS_KEY);
        const material =
          made === undefined || sourcesOf(made).length === 0
            ? Computable.resolve<ReadonlyArray<Resolved>>([])
            : resolveRequirements(context, { build: new Map([[EXTENDS_KEY, made]]) }).then(resolved =>
                resolved.getSources(EXTENDS_KEY)
              );
        const transitive = [DEPENDENCIES_KEY, PROVIDED_KEY, OPTIONAL_PROVIDED_KEY];
        const edges = Computable.forAll(
          transitive.map(key => edgesOf(sourcesOf(lists.get(key) ?? []))),
          (...each: Dependency[][]) => new Map(transitive.map((key, index) => [key, each[index]]))
        );
        return Computable.forAll([material, edges] as const, (madeFrom, byName) =>
          blockTargetNode(
            context,
            passedOn(madeFrom, key => byName.get(key) ?? []),
            target,
            result
          )
        );
      })
      .catch(err => {
        throw context.failure(err);
      });
  }

  /** Resolve the block's target `name` in the block's ordinary configuration of `constraints`. */
  public resolveLocalTarget(name: string, constraints: Constraints, stack?: IDependencyStack): Computable<SourceRef[]> {
    return this.config(constraints).resolveTarget(name, stack);
  }

  /** Look up what the block's result names, in the block's configuration of `constraints` (the unresolved one, with `unresolved`). */
  public result(constraints: Constraints, stack?: IDependencyStack, unresolved = false): Computable<SourceRef[]> {
    const result = this.rule.decl.implementation.result;
    return this.config(constraints, unresolved).lookupFileValue(result.value, stack, { relativeTo: result });
  }

  /** Read the matched target's property `name` for files, as `<param>.name` (see {@link DeclaredTargetContext.aliasedFiles}). */
  public aliasedFiles(
    name: string,
    reader: Constraints,
    alias: Constraints | undefined,
    stack?: IDependencyStack
  ): Computable<SourceRef[]> {
    const { matched } = this;
    return matched instanceof DeclaredTargetContext
      ? matched.aliasedFiles(name, reader, alias, stack)
      : matched.getFileProperty(name, alias);
  }

  /** Get the matched target's one declaration of `name` that applies, with the configuration its values are looked up in, for reading as a map or command property. A target a rule's code made rejects. */
  public aliasedDecl(
    name: string,
    reader: Constraints,
    alias: Constraints | undefined,
    stack?: IDependencyStack
  ): Computable<{ prop?: IPropertyDecl; context: BuildContextImpl }> {
    const { matched } = this;
    if (!(matched instanceof DeclaredTargetContext)) {
      return Computable.reject(
        new FabrError(
          `'${this.param}.${name}' is a property of a target a rule's code made, which has no declaration to read as a map or command`
        )
      );
    }
    return matched
      .aliasedDecl(name, reader, alias, stack)
      .then(({ prop, context }) => ({ prop, context: context as BuildContextImpl }));
  }

  /** Read the matched target's STRING property `name`, with `overrides` applied. */
  public aliasedString(name: string, overrides?: Constraints): Computable<Property | undefined> {
    return this.matched.getProperty(name, overrides);
  }

  /** @return the parameter's value as a property: an alias of the matched target, whose text is the target's name (`${<param>}`). */
  public matchedName(): Property {
    return new Property([SecureString.of(this.matched.name)]);
  }

  /** Resolve the matched target in the configuration of `constraints`, as `<param>` names it. A target a rule's code made rejects. */
  public resolveMatched(constraints: Constraints, stack?: IDependencyStack): Computable<SourceRef[]> {
    return this.matched.resolveIn(constraints, stack);
  }

  /** @return the property of the parameter a value written as `name` reads in full (`pkg.args`), if it reads one. */
  public wholeAlias(name: Name): string | undefined {
    const property = parameterProperty(name, this.param);
    return property !== undefined && name.withConstraints([]).toUnmaskedString() === `${this.param}.${property}`
      ? property
      : undefined;
  }
}

/** A prefix of a name matched by a declaration a scope holds: see {@link IDeclaredMatch}. */
type ScopedMatch = Pick<IDeclaredMatch, "name" | "rest" | "retainedPrefix" | "namespace">;

/**
 * A configuration in which a scope's own names are looked up first. A name the
 * scope declares ({@link ownDecl}, {@link ownPrefixMatch}) is read, resolved
 * and cached here, and a constraint of that name does not replace it. Every
 * other name is passed to `parent`, the configuration of the same constraints
 * outside the scope. A subclass says what the scope declares.
 */
abstract class ScopedConfiguration extends BuildContextImpl {
  constructor(
    model: IBuildModel,
    constraints: Constraints,
    execution: ExecutionContext,
    protected readonly parent: BuildContextImpl
  ) {
    super(model, constraints, execution);
  }

  /** @return the scope's own declaration of `name`, or undefined where it declares none. */
  protected abstract ownDecl(name: string): IPropertyEntry | ITargetDecl | undefined;

  /** @return the scope's own match for a prefix of `name`, or undefined where none of its names is one. */
  protected abstract ownPrefixMatch(name: Name): ScopedMatch | undefined;

  /** @return true if the scope declares `name`, or, for an entry `M.key` of a MAP property (`${M.key}`), `M`, otherwise false. */
  protected owns(name: string): boolean {
    return this.ownDecl(mapKeyOf(name)?.map ?? name) !== undefined;
  }

  public lookupDecl(name: string): IPropertyEntry | ITargetDecl | undefined {
    return this.ownDecl(name) ?? this.parent.lookupDecl(name);
  }

  protected constrains(name: string): boolean {
    return !this.owns(name) && super.constrains(name);
  }

  /** @return true if `name` is one of the scope's own names or a name within
   * one (a target a repository the scope declares answers with), otherwise
   * false. */
  private ownsTarget(name: string): boolean {
    return this.owns(name) || this.ownPrefixMatch(Name.fromLiteral(name)) !== undefined;
  }

  public resolveTarget(name: string, stack?: IDependencyStack, callerOverrides?: Constraints): Computable<SourceRef[]> {
    return this.ownsTarget(name)
      ? super.resolveTarget(name, stack, callerOverrides)
      : this.parent.resolveTarget(name, stack, callerOverrides);
  }

  public resolvedTarget(name: string, make?: () => Computable<ResolvedNode>): Computable<ResolvedNode> {
    return this.ownsTarget(name) ? super.resolvedTarget(name, make) : this.parent.resolvedTarget(name, make);
  }

  public getTargetRef(creator: TargetContext, name: string, target: () => Computable<SyntheticTarget | TargetRef>): TargetRef {
    return this.ownsTarget(name) ? super.getTargetRef(creator, name, target) : this.parent.getTargetRef(creator, name, target);
  }

  public getProperty(name: string, stack?: IDependencyStack, callerOverrides?: Constraints): Computable<Property> {
    return this.owns(name) ? super.getProperty(name, stack, callerOverrides) : this.parent.getProperty(name, stack, callerOverrides);
  }

  public getOptionalProperty(name: string, stack?: IDependencyStack): Computable<Property | undefined> {
    return this.owns(name) ? super.getOptionalProperty(name, stack) : this.parent.getOptionalProperty(name, stack);
  }

  public getPrefixTargetIfExists(name: Name, stack?: IDependencyStack): IPrefixTarget | undefined {
    const match = this.ownPrefixMatch(name);
    if (match === undefined) {
      return this.parent.getPrefixTargetIfExists(name, stack);
    }
    return prefixTarget(this.resolvePrefixGroups(match, stack), match);
  }

  protected valueGroups(name: string): Computable<IValueGroup[]> | undefined {
    return this.ownsTarget(name) ? super.valueGroups(name) : this.parent.valueGroupsOf(name);
  }
}

/**
 * A configuration of a rule's block ({@link RuleScope}), over `parent`, the
 * configuration of the same constraints as the rule's file sees it. The
 * block's own names and the rule's parameter are looked up here, and every
 * other name in `parent`:
 * - `<param>` is the matched target, and `${<param>}` its name;
 * - `<param>.<name>` is the matched target's property `name`, read as the
 *   reader asks (files, strings, a map or command), and a `NAME;`
 *   splice of `<param>` supplies each of its properties;
 * - a target of the block resolves in the result's configuration as part of
 *   the matched target's collection where the result reaches it, and alone
 *   otherwise (a tool the block runs, or another configuration).
 *
 * In the `unresolved` configuration each of the block's targets is instead its
 * node with its requirements left unresolved ({@link RuleScope.blockTargetNode}).
 */
class ScopedBuildContext extends ScopedConfiguration {
  constructor(
    model: IBuildModel,
    constraints: Constraints,
    execution: ExecutionContext,
    private readonly scope: RuleScope,
    parent: BuildContextImpl,
    /** True in the configuration where each of the block's targets is its
     * node with its requirements left unresolved, so what they require is
     * looked up without waiting on any of them. */
    public readonly unresolved: boolean
  ) {
    super(model, constraints, execution, parent);
  }

  /** The node made for each of the block's targets in this configuration, by name. */
  private readonly blockTargetNodes = new Map<string, Computable<ResolvedNode>>();

  /** Where a reference to one of the block's targets in the unresolved configuration finds its node. */
  public readonly nodes: TargetSource = {
    resolvedTarget: name =>
      this.blockTargetNodes.get(name) ??
      Computable.reject(new FabrError(`internal: '${name}' is referred to before its node is made`)),
  };

  /** A target the block declares is resolved by its rule where it is looked up ({@link resolveByRule}). */
  protected resolveDeclaredTarget(target: ITargetDecl, stack?: IDependencyStack): Computable<SourceRef[]> {
    if (!this.scope.rule.declares(target)) {
      return super.resolveDeclaredTarget(target, stack);
    }
    return this.declaredRule(target, stack).then(({ context, rule }) => this.resolveByRule(context, rule));
  }

  protected resolveByRule(context: DeclaredTargetContext | SyntheticTargetContext, rule: RuleDefinition): Computable<SourceRef[]> {
    if (!(context instanceof ScopedTargetContext) || !this.scope.rule.declares(context.target)) {
      return super.resolveByRule(context, rule);
    }
    return this.scope.resultConfiguration().then((constraints): Computable<SourceRef[]> => {
      if (!this.hasConstraints(constraints)) {
        /* Outside the result's configuration a target of the block resolves alone. */
        return this.unresolved
          ? this.scope.resolveLocalTarget(declName(context.target), this.constraints, context.stack)
          : super.resolveByRule(context, rule);
      }
      if (this.unresolved) {
        const name = declName(context.target);
        const node = this.scope.blockTargetNode(context, rule, this.constraints);
        this.blockTargetNodes.set(name, node);
        return node.then((): SourceRef[] => [new TargetRef(this.nodes, name)]);
      }
      /* A target the result reaches is resolved as part of the one collection;
       * any other, a tool the block runs, resolves alone. */
      const local = declName(context.target);
      return this.holdResolved(
        context,
        this.scope.lookupBlockRequirements(context.stack).then(({ reachedTargets }) => {
          const reached = reachedTargets.get(local);
          return reached === undefined
            ? this.resolvedTargetByRule(context, rule)
            : this.resolvedWith(context, rule, this.scope.requirementsOf(local, reached));
        })
      );
    });
  }

  public getContextWithOverrides(overrides?: Constraints): BuildContextImpl {
    return this.scope.config(this.constraints.with(overrides), this.unresolved);
  }

  public inConfiguration(constraints: Constraints): BuildContextImpl {
    return this.scope.config(constraints, this.unresolved);
  }

  protected ownDecl(name: string): IPropertyEntry | ITargetDecl | undefined {
    return this.scope.rule.local(name);
  }

  /** @return true if `name` is the rule's parameter or one the block declares, otherwise false. */
  protected owns(name: string): boolean {
    return name === this.scope.param || super.owns(name);
  }

  /** @return the block's match for `name` where its first part is the parameter or one the block declares, otherwise undefined. */
  protected ownPrefixMatch(name: Name): ScopedMatch | undefined {
    const literal = name.getLiteralPathPrefix();
    const first = literal.split(/[:/]/)[0];
    if (first === "" || !this.owns(first)) {
      return undefined;
    }
    const matched = literal.substring(0, first.length + 1);
    const colon = matched.lastIndexOf(":");
    return {
      name: first,
      rest: name.substring(first.length + 1),
      retainedPrefix: colon === -1 ? matched : matched.substring(colon + 1),
    };
  }

  public inFile(file: string | undefined): BuildContextImpl {
    return file === undefined || file === this.scope.rule.decl.source.file ? this : this.parent.inFile(file);
  }

  protected targetContextFor(target: ITargetDecl, stack?: IDependencyStack): DeclaredTargetContext {
    return this.scope.rule.declares(target)
      ? new ScopedTargetContext(target, this.targetDefOf(target.type), this, stack, this.scope)
      : super.targetContextFor(target, stack);
  }

  public resolveTarget(name: string, stack?: IDependencyStack, callerOverrides?: Constraints): Computable<SourceRef[]> {
    if (name === this.scope.param) {
      return this.scope.resolveMatched(this.constraints.with(callerOverrides), stack);
    }
    return super.resolveTarget(name, stack, callerOverrides);
  }

  public getProperty(name: string, stack?: IDependencyStack, callerOverrides?: Constraints): Computable<Property> {
    if (name === this.scope.param) {
      return Computable.resolve(this.scope.matchedName());
    }
    const property = parameterProperty(name, this.scope.param);
    if (property !== undefined) {
      return this.scope.aliasedString(property, callerOverrides).then(value => {
        if (value === undefined) {
          throw new FabrError(`'${name}' has no value`);
        }
        return value;
      });
    }
    return super.getProperty(name, stack, callerOverrides);
  }

  public getOptionalProperty(name: string, stack?: IDependencyStack): Computable<Property | undefined> {
    if (name === this.scope.param) {
      return Computable.resolve(this.scope.matchedName());
    }
    const property = parameterProperty(name, this.scope.param);
    if (property !== undefined) {
      return this.scope.aliasedString(property);
    }
    return super.getOptionalProperty(name, stack);
  }

  protected lookupFileValueGroups(
    name: Name,
    stack: IDependencyStack | undefined,
    options?: {
      callerOverrides?: Constraints;
      relativeTo?: IDecl;
      provenance?: { value: INameValue; property: IPropertyDecl; target?: ITargetDecl };
    }
  ): Computable<IValueGroup[]> {
    const property = parameterProperty(name, this.scope.param);
    if (property === undefined) {
      return super.lookupFileValueGroups(name, stack, options);
    }
    return this.aliasedValue(name, property, stack, options?.callerOverrides).then(sources => [{ written: name, sources }]);
  }

  /** Look up `name`, `<param>.<property>` with any projection after it, as what the matched target's `property` names. */
  private aliasedValue(
    name: Name,
    property: string,
    stack: IDependencyStack | undefined,
    callerOverrides?: Constraints
  ): Computable<SourceRef[]> {
    /* `<param>.<property>`, then any projection into what it names. */
    const read = this.scope.aliasedFiles(property, this.constraints.with(callerOverrides), requirementOf(name), stack);
    const written = `${this.scope.param}.${property}`;
    const rest = name.withConstraints([]).substring(written.length + 1);
    if (rest.isEmpty()) {
      return read;
    }
    const matched = name.getLiteralPathPrefix().substring(0, written.length + 1);
    const colon = matched.lastIndexOf(":");
    const prefix = colon === -1 ? matched : matched.substring(colon + 1);
    return read.then(sources => this.project(sources, { pattern: rest, prefix }, undefined) as SourceRef[] | Computable<SourceRef[]>);
  }

  public lookupNameProperty(
    prop: IPropertyDecl,
    target?: ITargetDecl,
    stack?: IDependencyStack,
    callerOverrides?: Constraints
  ): Computable<Name[]> {
    const aliases = prop.values.map(value => (isNameValue(value) ? this.scope.wholeAlias(value.value) : undefined));
    if (aliases.every(alias => alias === undefined)) {
      return super.lookupNameProperty(prop, target, stack, callerOverrides);
    }
    /* A value that is `<param>.<property>` reads that property's values, each a name. */
    return Computable.forAll(
      prop.values.map((value, index) => {
        const alias = aliases[index];
        return alias === undefined
          ? super.lookupNameProperty({ ...prop, values: [value] }, target, stack, callerOverrides)
          : this.scope
              .aliasedString(alias, requirementOf((value as INameValue).value))
              .then(found => (found?.getValues() ?? []).map(text => Name.fromSecureString(text)));
      }),
      (...lists: Name[][]) => lists.flat()
    );
  }

  /** Look up what `splice` supplies, the rule's parameter being the matched target as a map of its properties, each read as `<param>.name`. */
  public lookupSplice(splice: ISpliceDecl, stack?: IDependencyStack): Computable<ISplicedEntry[]> {
    if (splice.ref.toUnmaskedString() !== this.scope.param) {
      return super.lookupSplice(splice, stack);
    }
    const site = { source: splice.source, offset: splice.offset, endOffset: splice.endOffset };
    return this.scope.matched.getPropertyNames().then(names =>
      names.map((name): ISplicedEntry => ({
        decl: {
          kind: DeclKind.Property,
          ...site,
          name: Name.fromLiteral(name),
          values: [{ kind: DeclKind.NameValue, ...site, value: Name.fromLiteral(`${this.scope.param}.${name}`) }],
        },
        context: this,
      }))
    );
  }

  public referencedProperty(ref: Name, info?: IDependencyStack): Computable<ReferencedProperty> {
    const alias = this.scope.wholeAlias(ref);
    if (alias !== undefined) {
      /* The parameter's property, set by the target or not. */
      return this.scope
        .aliasedDecl(alias, this.constraints, requirementOf(ref), info)
        .then(({ prop, context }) => ({ prop, property: true, name: ref, context }));
    }
    /* A property the block does not declare has its values looked up where the file's names are. */
    return super
      .referencedProperty(ref, info)
      .then(found =>
        found.prop !== undefined && !this.scope.rule.declaresProperty(found.prop) ? { ...found, context: this.parent } : found
      );
  }
}

/**
 * A configuration as the build file `file` sees it: the names the file
 * declares privately (`names`) are looked up here first, and every other name
 * in `parent`. A target is evaluated in `parent` ({@link targetContextFor}),
 * so the file's private names are seen only by values written in the file.
 */
class FileScopedContext extends ScopedConfiguration {
  constructor(
    model: IBuildModel,
    constraints: Constraints,
    execution: ExecutionContext,
    private readonly file: string,
    private readonly names: DeclaredNamespace,
    parent: BuildContextImpl
  ) {
    super(model, constraints, execution, parent);
  }

  protected ownDecl(name: string): IPropertyEntry | ITargetDecl | undefined {
    return this.names.getDecl(name);
  }

  /** @return the file's match for a prefix of `name`: a private name where it
   *  is the longest declared prefix (a public name declared under it is matched
   *  as itself), otherwise undefined. */
  protected ownPrefixMatch(name: Name): ScopedMatch | undefined {
    const match = this.model.getPrefixMatch(name, this.file);
    return match !== undefined && this.names.getDecl(match.name) === match.decl ? match : undefined;
  }

  public inFile(file: string | undefined): BuildContextImpl {
    return file === undefined || file === this.file ? this : this.parent.inFile(file);
  }

  public getContextWithOverrides(overrides?: Constraints): BuildContextImpl {
    return this.parent.getContextWithOverrides(overrides).inFile(this.file);
  }

  public inConfiguration(constraints: Constraints): BuildContextImpl {
    return this.parent.inConfiguration(constraints).inFile(this.file);
  }

  protected targetContextFor(target: ITargetDecl, stack?: IDependencyStack): DeclaredTargetContext {
    return new DeclaredTargetContext(target, this.targetDefOf(target.type), this.parent, stack);
  }
}

/** Wait for each of `references` that is a Computable, and @return them all in order, flattened. */
function had<T>(references: ReadonlyArray<T | Computable<T[]>>): Computable<T[]> {
  return Computable.forAll(
    references.map(reference => (reference instanceof Computable ? reference : Computable.resolve<T[]>([reference]))),
    (...held: T[][]) => held.flat()
  );
}

/** What a target may be made from: a declaration, a synthetic target, or a repository's own target. */
type Base = ITargetDecl | SyntheticTarget | TargetRef;

/** @return true if `base` is a target's declaration, otherwise false. */
function isTargetDecl(base: ITargetDecl | SyntheticTarget): base is ITargetDecl {
  return (base as ITargetDecl).kind === DeclKind.Target;
}

/**
 * A namespace of the project's targets (`@acme` holding `@acme/core`), as a
 * configuration has it: each name declared in it, as looking it up answers
 * (`entryOf`; a target with no rule for the operation is no entry), then
 * those of `fallback`, the namespace its own name's property names, that it
 * does not declare. A name whose first part it does not declare is the
 * fallback's, read by the fallback's own syntax.
 */
class DeclaredNamespaceView extends DefaultNamespace {
  /** The fallback's entries, once listed. */
  private inherited?: Computable<Map<string, Reference>>;

  constructor(
    /** The namespace's name. */
    private readonly name: string,
    /** What is declared in it, by name. */
    private readonly declared: ReadonlyMap<string, ITargetDecl | DeclaredNamespace>,
    private readonly fallback: IncompleteRef | NamespaceRef | undefined,
    private readonly entryOf: (key: string) => Computable<Reference | undefined>,
    /** The operation of the configuration, for messages. */
    private readonly operation: string
  ) {
    super();
  }

  public override getPrefixMatches(name: Name): INamespaceMatch[] | Computable<INamespaceMatch[]> {
    const [first] = name.withoutMarker().components();
    if (this.fallback !== undefined && !first.hasGlob() && !this.declared.has(first.toUnmaskedString())) {
      return [{ name: "", retainedPrefix: "", rest: name, ref: this.fallback }];
    }
    return super.getPrefixMatches(name);
  }

  /** Get the children, rejecting where it declares names but none is an entry under this configuration's operation. */
  public override children(within: string): Computable<Map<string, Reference>> {
    return super.children(within).then(all => {
      if (all.size === 0 && this.declared.size > 0) {
        throw new FabrError(`'${this.name}' holds nothing with a rule for '${this.operation}'`);
      }
      return all;
    });
  }

  protected lookup(key: string): Computable<Reference | undefined> | undefined {
    if (this.declared.has(key)) {
      return this.entryOf(key);
    }
    return this.inherited?.then(entries => entries.get(key));
  }

  protected override getNames(): Computable<string[]> {
    const own = [...this.declared.keys()];
    if (this.fallback === undefined) {
      return Computable.resolve(own);
    }
    this.inherited ??= this.fallback.children();
    return this.inherited.then(entries => [...own, ...[...entries.keys()].filter(key => !this.declared.has(key))]);
  }

  protected override unknownName(name: Name): Error {
    const key = name.components()[0].toUnmaskedString();
    const decl = this.declared.get(key);
    if (decl !== undefined && !(decl instanceof DeclaredNamespace)) {
      return new FabrError(`'${this.name}/${key}' has no rule for '${this.operation}'`);
    }
    return new FabrError(`'${this.name}' declares nothing named '${name.components()[0].toDisplayString()}'`);
  }
}

/** An entry a namespace answered a name with, and how what it answers is named. */
interface IPlacedMatch {
  match: INamespaceMatch;
  /** How the namespace that answered was written, with the separator after it. */
  written: string;
  /** The path written since the last `:` before that namespace. */
  kept: string;
  /** What of the name an incomplete reference held, written there as `kept`. */
  held: string;
}

/** @return what of `text`, a match's name or retained prefix, was written after `placed`'s held part. */
function pastHeld({ held }: IPlacedMatch, text: string): string {
  if (held === "") {
    return text;
  }
  return `${text}${held.slice(-1)}` === held ? "" : text.startsWith(held) ? text.substring(held.length) : text;
}

/** A declared name that is a prefix of a name, as {@link BuildContextImpl.getPrefixTargetIfExists} finds it: what it resolves to, also by value (`groups`). */
interface IPrefixTarget {
  readonly target: Computable<SourceRef[]>;
  readonly groups: Computable<IValueGroup[]>;
  readonly rest: Name;
  readonly name: string;
  readonly retainedPrefix: string;
}

/** What a name names, by the value it was written as: a global's values each with what it names, or one value, written as the name. */
interface IValueGroup {
  /** The value, substituted, as it was written. */
  readonly written: Name;
  readonly sources: SourceRef[];
}

/** @return the sources of `groups`, in order. */
function sourcesOfGroups(groups: readonly IValueGroup[]): SourceRef[] {
  return groups.flatMap(group => group.sources);
}

/** Make the prefix target `match` names, given what its name resolves to by value. */
function prefixTarget(
  groups: Computable<IValueGroup[]>,
  match: Pick<IPrefixTarget, "rest" | "name" | "retainedPrefix">
): IPrefixTarget {
  /* `target` made only when read: a node nothing depends on would keep `groups` attached for good. */
  return {
    ...match,
    groups,
    get target(): Computable<SourceRef[]> {
      return groups.then(sourcesOfGroups);
    },
  };
}

/** @return the name `element`, a whole reference, is written as: its own, with its rename. */
function writtenAs(element: Reference): Name {
  const written = Name.fromLiteral(element.withoutRename().toString());
  return element.renameTo === undefined ? written : written.withRenameTo(Name.fromLiteral(element.renameTo));
}

/**
 * Place `matches`, the entries a namespace written as `written` answered the
 * name `asked` with: each where it stands, except a namespace an entry
 * consumed none of a pattern for (its `rest` is `asked` itself: a `**` goes on
 * into it), which is replaced by the entries the pattern matches across its
 * names, laid out under its path (`path`, the names gone through so far,
 * joined), named as written under it.
 */
function placeMatches(
  matches: readonly INamespaceMatch[],
  written: string,
  kept: string,
  held: string,
  asked: Name,
  path: string
): IPlacedMatch[] | Computable<IPlacedMatch[]> {
  const placed = matches.map((match): IPlacedMatch[] | Computable<IPlacedMatch[]> => {
    const here: IPlacedMatch = { match, written, kept, held };
    const { ref, rest } = match;
    /* The entry consumed none of the pattern: its rest is the pattern asked (less what an incomplete reference held). */
    const unconsumed = rest.toUnmaskedString() === pastHeld(here, asked.toUnmaskedString());
    if (rest.isEmpty() || !unconsumed || !(ref instanceof NamespaceRef || ref instanceof IncompleteRef)) {
      return [here];
    }
    const level = childPath(pastHeld(here, match.name));
    const under = path === "" ? level : `${path}${NAME_COMPONENT_SEPARATOR}${level}`;
    return Computable.resolve(DefaultNamespace.matchNested(ref, rest, under)).then(nested =>
      placeMatches(
        nested,
        `${written}${match.name}${NAME_COMPONENT_SEPARATOR}`,
        `${kept}${pastHeld(here, match.retainedPrefix)}`,
        "",
        rest,
        under
      )
    );
  });
  return placed.some(each => each instanceof Computable)
    ? Computable.forAll(
        placed.map(each => Computable.resolve(each)),
        (...all: IPlacedMatch[][]) => all.flat()
      )
    : (placed as IPlacedMatch[][]).flat();
}

/** @return `found`, what a name was matched to, throwing where two different references among them are renamed to one name. */
function refuseSharedNames<T>(found: T[]): T[] {
  const renamedBy = new Map<string, string>();
  for (const each of found) {
    const renamed = each instanceof Reference ? each.renameTo : undefined;
    if (renamed === undefined) {
      continue;
    }
    const at = (each as Reference).withoutRename().toString();
    const other = renamedBy.get(renamed);
    if (other !== undefined && other !== at) {
      throw new ConflictError("names", renamed, { detail: other }, { detail: at });
    }
    renamedBy.set(renamed, at);
  }
  return found;
}
