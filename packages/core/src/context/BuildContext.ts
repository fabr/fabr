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

import type { BuildAction, BuildResult } from "../core/BuildAction";
import type { ActionContext, ICreateOptions } from "../core/BuildCache";
import type { Computable } from "../core/Computable";
import type { FileSet, FileSource } from "../core/FileSet";
import type { NamespaceRef } from "../core/NamespaceRef";
import type { IncompleteRef } from "../core/IncompleteRef";
import type { Name, NameConstraint } from "../core/Name";
import type { Materialized, Namespace, SourceRef } from "../core/Namespace";
import type { Credential } from "../core/Credential";
import type { ResolvedNode } from "../core/PackageFileSet";
import type { ResolvedRequirements } from "./Collection";
import type { IDecl, INameValue, IPropertyDecl, ISpliceDecl, ITargetDecl } from "../model/AST";
import type { IPropertyEntry } from "../model/DeclaredNamespace";
import type { Constraints } from "../model/Constraints";
import type { ExecutionContext } from "../model/ExecutionContext";
import type { Property } from "../model/Property";
import type { SyntheticTarget, SyntheticTargetInputs } from "./TargetContext";
import type { IProjection, Miss } from "../core/Reference";
import type { TargetRef, Unbuilt } from "../core/TargetRef";
import type { FileSetRef } from "../core/FileSetRef";
import type { SecureString } from "../core/SecureString";
import type { CommandListLookup } from "./Commands";
import type { PropertyMap } from "./PropertyMap";
import type { IDependencyStack } from "./Stack";
import type { TargetContext } from "./TargetContext";

/** An entry a splice in a target's body supplies: its declaration, and the configuration its values are looked up in. */
export interface ISplicedEntry {
  readonly decl: IPropertyDecl;
  readonly context: InternalBuildContext;
}

/**
 * A configuration of the build model: the model under one set of constraints,
 * in one run. `BuildModel.getConfig` makes them, one per constraint set.
 *
 * Each method takes a written reference: a name as it would appear in a build
 * file, with where it was written. For a driver that is an argument on the
 * command line. The siting roots a bare path and positions a diagnostic.
 */
export interface BuildContext {
  /**
   * Get the configuration a program is resolved in to run it on this machine:
   * this one with {@link InternalBuildContext.runOverrides} applied, as a
   * rule's tool is.
   */
  getRunContext(): BuildContext;

  /**
   * Resolve what `ref` names, fetching and building nothing. A target comes
   * back as its node ({@link ResolvedNode}, which holds what it requires by
   * name), or as a projection over it where the reference selects its files;
   * an external requirement or a catalog member as its package, with its
   * dependencies bound; each as one unnamed requirement. A repository
   * declaration's name (a catalog's) comes back as the declaration's own
   * requirements, by name. Versions that conflict are kept on the result,
   * not rejected. Rejects where a name or reference fails to resolve.
   */
  resolve(ref: INameValue): Computable<ResolvedRequirements>;

  /**
   * Materialize what `ref` names: build every target it reaches and fetch
   * every external reference, and return the content. A package comes back as
   * its own files, without its dependency closure. A reference that names a
   * namespace (a {@link NamespaceRef}: a repository named on its own; or an
   * {@link IncompleteRef}: a name in one that is not yet a complete reference,
   * such as `@npm:glob`) has no content and comes back as it stands: a caller
   * wanting content refuses it ({@link refuseNamespaces}), and one listing
   * names lists its children. A namespace with a root target
   * ({@link NamespaceRef.rootTarget}: a `catalog` or `sync` release under `build`)
   * is built, and what that builds comes back. Each thing named is built by
   * itself, never resolved with the others: a target by its own rule (under
   * `BUILD_OPERATION=run`, a program, which collects what it requires
   * permissively), and a reader's reference as its version at its lower bound,
   * as its reader answers it under the operation. Rejects where a target fails
   * to build, or a reference fails to resolve or fetch. A marker (`?`, `!`)
   * on a name has no collection to apply to here: it is read and has no effect.
   */
  materialize(ref: INameValue): Computable<Array<FileSource | IncompleteRef | NamespaceRef>>;

  /**
   * Materialize what `ref` names as {@link materialize} does, except that a
   * target failing to build is left out: return the content of the rest, with
   * the error of each target that failed. Rejects as {@link materialize} does
   * for anything else.
   */
  materializeEach(ref: INameValue): Computable<{ sources: Array<FileSource | IncompleteRef | NamespaceRef>; failures: Error[] }>;

  /**
   * Materialize what `ref` names as {@link materializeEach} does, one element
   * at a time, each with the text it was written as: a global named exactly
   * stands for its values, each taken in turn as a property's value is (so
   * `TOOLS = tools/*;` is taken as `tools/*`); then each whole reference a
   * value names (a target, package or namespace with no selection of its
   * files: `tools/*` gives `tools/a` and `tools/sub`) on its own, written as
   * its name, and the rest of what the value names (files, selections)
   * together, written as the value. Each comes back with its content (a
   * namespace as it stands) and the errors of what failed in it.
   */
  materializeElements(
    ref: INameValue
  ): Computable<Array<{ written: Name; sources: Array<FileSource | IncompleteRef | NamespaceRef>; failures: Error[] }>>;

  /**
   * Materialize each child of `namespace`, an enumerable namespace (see
   * {@link Namespace.children}), as {@link materializeEach} materializes a
   * name, each on its own, and return each child's name, whether it is whole
   * (a reference with no projection, whose files are not named by a
   * selection of its own), its content and the errors of what failed in it
   * (a child that fails as a whole has no content and its error alone), in
   * the order the namespace lists them. A child that is itself a namespace is
   * taken as its own children in turn, each named `<child>/<name>`; one that
   * cannot be expanded is a child that failed. Rejects, saying why, where the
   * namespace is not enumerable.
   */
  materializeChildren(
    namespace: IncompleteRef | NamespaceRef
  ): Computable<Array<{ name: string; whole: boolean; sources: FileSource[]; failures: Error[] }>>;

  /**
   * Look `ref` up as a build file's value is: the references and content it
   * names, nothing resolved or built (under `build`, a repository whose type
   * builds something, named whole, is the reference to its node:
   * {@link NamespaceRef.rootTarget}). Rejects where a literal name names nothing.
   */
  lookUp(ref: INameValue): Computable<SourceRef[]>;

  /**
   * Get the build action that the rule of the target `ref` names yields,
   * without running it. The rule is evaluated to yield it, so whatever
   * requirements it materializes are built. Undefined where the rule yields
   * content and no action.
   */
  getAction(ref: INameValue): Computable<BuildAction | undefined>;

  /**
   * Describe the target `ref` names as its rule for this configuration's
   * operation would build it (see `context/Description`): the description's
   * files, or undefined where that rule describes nothing.
   */
  describe(ref: INameValue): Computable<FileSet | undefined>;

  /**
   * Get a constraint's value as this configuration was given it, or undefined.
   * Declarations are not consulted, so a `default` property is not seen: use
   * {@link getProperty} for a value that a declaration may supply.
   */
  getConstraint(name: string): string | undefined;

  /**
   * Get the value of the global `name` in this configuration, as a rule reads
   * it: the declarations that apply here, or the value the configuration was
   * given. Rejects where nothing declares it or no declaration applies.
   */
  getProperty(name: string): Computable<Property>;

  /** Get the constraints this configuration was given. */
  getConstraints(): Constraints;

  /**
   * Get the constraint overrides for resolving a target to run it:
   * BUILD_OPERATION=run, with TARGET pinned to the host (a HOST constraint,
   * else the machine fabr runs on) so that a tool is its host build even in a
   * cross-build, and COVERAGE pinned off so that a tool is never measured, and
   * then `extra`. Where COVERAGE is unconstrained, it is left to its default.
   */
  runOverrides(extra?: Constraints): Constraints;
}

/**
 * A configuration as the framework's own code holds it: what a target's
 * context looks its properties up through, and resolves and builds other
 * targets through. Not exported from the package.
 *
 * Where a method takes a `stack`, it is the chain of requesters that led to
 * the call, used to say what required a piece of work.
 * Where it takes `callerOverrides`, they are constraints the caller imposes,
 * which outrank a `<k=v>` written on a property's value.
 */
export interface InternalBuildContext extends BuildContext {
  /** Get the target `name` names in this configuration, resolved. Where
   * nothing here has resolved it, the node `make` gives, made once and kept by
   * this configuration under `name` (a target a repository made here answers
   * with). */
  resolvedTarget(name: string, make?: () => Computable<ResolvedNode>): Computable<ResolvedNode>;

  /**
   * @return the operations the type of the target declared as `name` has
   * rules for (`build`, `doc`; `*` for a rule of any operation), or none where
   * `name` declares no target.
   */
  getTargetOperations(name: string): string[];
  /**
   * Resolve to true if a rule builds the target declared as `name` in this
   * configuration, otherwise false: one of its type's rules, or one of the
   * type of what it is made from (which resolves the target under `build`).
   * False where `name` declares no target. Loads no rule.
   */
  hasRuleFor(name: string, stack?: IDependencyStack): Computable<boolean>;

  /** The run this configuration belongs to: its cache, log and event listeners. */
  readonly execution: ExecutionContext;

  /**
   * Get the configuration of these constraints with `overrides` applied. With
   * no overrides that is this one: configurations are interned by constraint set.
   */
  getContextWithOverrides(overrides?: Constraints): InternalBuildContext;

  /**
   * Get the configuration of exactly `constraints` in which the same names are
   * looked up as in this one: a rule's block's own names in a configuration
   * of its block, the file's elsewhere.
   */
  inConfiguration(constraints: Constraints): InternalBuildContext;

  /** Substitute every `${NAME}` and command in the written `value`'s name, as
   *  the file it is written in reads them. */
  substituteName(value: INameValue, stack?: IDependencyStack): Computable<Name>;

  /**
   * Get the declarations of a property that apply in this configuration: those
   * whose guard admits it, taken from the ordinary declarations if any of them
   * apply, else from the `default` ones. Empty means the property is unwritten
   * here. Several may apply, and combining them is the reader's business
   * (`mergedDecls` for a list, `soleDecl` for a scalar).
   *
   * Call it on the configuration the read happens in: for a read under an
   * override, on `getContextWithOverrides(overrides)`.
   */
  getAvailableDecls(entry: IPropertyEntry | undefined, stack?: IDependencyStack, owner?: ITargetDecl): Computable<IPropertyDecl[]>;

  /**
   * Get the value of the global STRING property `name`. A name that is a target,
   * or that nothing declares and no constraint supplies, is an error.
   */
  getProperty(name: string, stack?: IDependencyStack, callerOverrides?: Constraints): Computable<Property>;

  /**
   * Look up a property's values as names, substituted. A value is not looked
   * up as a reference: this is for STRING and REWRITE values, which name nothing.
   */
  lookupNameProperty(
    prop: IPropertyDecl,
    target?: ITargetDecl,
    stack?: IDependencyStack,
    callerOverrides?: Constraints
  ): Computable<Name[]>;

  /** Look up a STRING property's values, substituted. */
  lookupStringProperty(
    prop: IPropertyDecl,
    target?: ITargetDecl,
    stack?: IDependencyStack,
    callerOverrides?: Constraints
  ): Computable<Property>;

  /**
   * Look up a MAP property's value, keys in declaration order. The value is one
   * `{ key = value; }` block, or references to other block-valued properties,
   * merged in written order with a later entry replacing an earlier one. An
   * entry holds strings, a nested map, or a list of nested maps. An empty
   * property yields an empty map.
   */
  lookupMap(
    prop: IPropertyDecl,
    target?: ITargetDecl,
    stack?: IDependencyStack,
    callerOverrides?: Constraints
  ): Computable<PropertyMap>;

  /** Look up the global MAP property `name`, which must be declared. */
  lookupGlobalMap(name: string, stack?: IDependencyStack, callerOverrides?: Constraints): Computable<PropertyMap>;

  /**
   * Look up the entries `splice`, written in a target's body, supplies: those of
   * the map it names, in written order, a later entry of a name replacing an
   * earlier one. Each is a declaration with the configuration its values are
   * looked up in. A map property nothing sets here supplies none; a name that
   * is no map property is an error.
   */
  lookupSplice(splice: ISpliceDecl, stack?: IDependencyStack): Computable<ISplicedEntry[]>;

  /**
   * Look up a projection property's one selector, substituted. Undefined
   * where the property is unwritten. More than one value is an error.
   */
  lookupProjection(
    prop: IPropertyDecl,
    target?: ITargetDecl,
    stack?: IDependencyStack,
    callerOverrides?: Constraints
  ): Computable<Name | undefined>;

  /**
   * Look up a target's wildcard properties: of `props`, the declarations
   * whose guard admits this configuration under `callerOverrides`, each with
   * its key substituted. A member's guard decides whether it exists here;
   * members are never combined. With `deferGuards`, every declaration is
   * looked up, its guard left for the caller to judge ({@link guardAdmits}).
   */
  lookupWildcardProperties(
    props: IPropertyDecl[],
    stack?: IDependencyStack,
    callerOverrides?: Constraints,
    deferGuards?: boolean
  ): Computable<{ key: Name; decl: IPropertyDecl }[]>;

  /** @return true if every key of `guard` has a value in this configuration
   *  its pattern matches, as a declaration's guard is judged, otherwise false. */
  guardAdmits(guard: readonly NameConstraint[] | undefined, stack?: IDependencyStack): Computable<boolean>;

  /**
   * Look up a COMMAND property's stages, with every name in them substituted
   * and none yet materialized as a runnable or matched against sources. A value
   * that is the bare name of another COMMAND property yields that property's stages.
   */
  lookupCommand(prop: IPropertyDecl, target?: ITargetDecl, stack?: IDependencyStack): Computable<CommandListLookup>;

  /**
   * Look up the sources a FILES property's values name. Each records the
   * written value and the constraints it was read under in its provenance. Targets
   * among them are resolved and not built (see {@link resolveTarget}).
   */
  lookupFileProperty(
    prop: IPropertyDecl,
    target?: ITargetDecl,
    stack?: IDependencyStack,
    callerOverrides?: Constraints
  ): Computable<SourceRef[]>;

  /**
   * Look up the sources one written reference names: target prefix, `:` projection,
   * glob or bare path, under the reference's own `<k=v>` and any
   * `callerOverrides`. `relativeTo` is the declaration whose file a bare path
   * is rooted at. With `provenance`, each source records the written value,
   * and a failure of a target it names is attributed to that value.
   */
  lookupFileValue(
    name: Name,
    stack: IDependencyStack | undefined,
    options?: {
      callerOverrides?: Constraints;
      relativeTo?: IDecl;
      provenance?: { value: INameValue; property: IPropertyDecl; target?: ITargetDecl };
    }
  ): Computable<SourceRef[]>;

  /**
   * Find the declared name that is the longest literal prefix of `name`, if
   * there is one, and return what it resolves to (`target`), the declared `name`, the `rest` of
   * the written name, and the written prefix that result names keep
   * (`mylib/lib/*` keeps `mylib/`; `mylib:lib/*` keeps nothing). A glob is
   * never part of the prefix.
   */
  getPrefixTargetIfExists(
    name: Name,
    stack?: IDependencyStack
  ): { target: Computable<SourceRef[]>; rest: Name; name: string; retainedPrefix: string } | undefined;

  /**
   * Get this configuration as the build file `file` names sees it: where the
   * file declares private names, the configuration that looks those up first;
   * otherwise this one.
   */
  inFile(file: string | undefined): InternalBuildContext;

  /**
   * Resolve the declared name `name`, building nothing.
   *
   * - A **target** resolves to a {@link TargetRef}, selecting no rule and
   *   resolving nothing: the target is resolved where a collection point reads
   *   the reference, and built when something holding it materializes it.
   * - A **property** resolves to the sources its value names, a target among
   *   them as a reference to it.
   * - A **repository** resolves to a {@link NamespaceRef} over the namespace
   *   its type's provider makes.
   *
   * `name` is a whole declared name, with no projection and no `<k=v>`. One
   * that nothing declares and no constraint supplies throws. The result is
   * memoised per configuration.
   */
  resolveTarget(name: string, stack?: IDependencyStack, callerOverrides?: Constraints): Computable<SourceRef[]>;

  /**
   * Build an anonymous target of `type` from `inputs`, for `owner`: how a rule
   * composes one build from others. The sub-target's rule is selected and run
   * as a declared target's is, under `owner`'s configuration with
   * `options.constraints` applied, and reads `inputs` as its properties.
   * `options.label` names the step in progress reports and failures; without
   * one the work is reported as `owner`'s own.
   */
  buildSubTarget(
    owner: TargetContext,
    type: string,
    inputs: SyntheticTargetInputs,
    options?: { label?: string; constraints?: Constraints }
  ): Computable<SourceRef[]>;

  /** Apply `projection` to `sources`, as a reference selecting their files
   * does (see {@link ResolutionContext.project}). */
  project(
    sources: Array<SourceRef | Unbuilt | FileSetRef>,
    projection: IProjection,
    miss: Miss | undefined
  ): Array<SourceRef | Unbuilt | FileSetRef> | Computable<Array<SourceRef | Unbuilt | FileSetRef>>;

  /** Make a reference to the target named `name` in this configuration that
   * the namespace whose context is `creator` states (see
   * {@link TargetContext.getTargetRef}). */
  getTargetRef(creator: TargetContext, name: string, target: () => Computable<SyntheticTarget | TargetRef>): TargetRef;

  /** Make the repository of `type` that `owner`, a repository's context, holds as a member (see {@link TargetContext.makeRepository}). */
  makeRepository(owner: TargetContext, type: string, member: IRepositoryMember): Computable<Namespace>;

  /** @return true if a plugin in use (or core) defines the repository type `type`, otherwise false. */
  hasRepositoryType(type: string): boolean;

  /** Describe a sub-target as {@link buildSubTarget} would build it, or
   * undefined where its rule describes nothing. */
  describeSubTarget(
    owner: TargetContext,
    type: string,
    inputs: SyntheticTargetInputs,
    options?: { label?: string; constraints?: Constraints }
  ): Computable<FileSet | undefined>;

  /**
   * Apply every projection still pending on materialized sources: each
   * {@link FileSetRef} becomes the files it selects from its base, descending
   * into an archive where a projection crosses one, and anything else is
   * returned as it is. A literal projection that selects nothing rejects.
   */
  applyProjections(sources: ReadonlyArray<Materialized>): Computable<Array<FileSource | FileSet>>;

  /**
   * Get the entry the build cache holds under `manifest`, making it with
   * `create` if it is not there. `create` is handed the run's process funnel
   * (`ActionContext.processLimit`) for any work it admits.
   */
  getCachedOrBuild(
    manifest: string,
    create: (ctx: ActionContext) => Computable<BuildResult>,
    options?: ICreateOptions
  ): Computable<FileSet>;
}

/** A repository a namespace holds as a member: what it is named there, and what it is made with. */
export interface IRepositoryMember {
  /** Its name in the namespace (`ecr` of `@aws`). */
  readonly name: string;
  /** Values it is made with, read as if its declaration wrote them. */
  readonly properties?: SyntheticTargetInputs;
  /** The url it is made with, where its properties write none. */
  readonly url?: SecureString;
  /** What signs its requests in. */
  readonly credential?: Credential;
}
