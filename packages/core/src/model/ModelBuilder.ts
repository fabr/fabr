/*
 * Copyright (c) 2022 Nathan Keynes <nkeynes@deadcoderemoval.net>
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

import { FLAG_TARGETDEF, FLAG_TYPE } from "./FlagDecl";
import {
  DeclKind,
  declPosn,
  IBuildFileContents,
  IIncludeDecl,
  IBuildFile,
  INameValue,
  IPluginDecl,
  IPropertyDecl,
  IRepositoryDecl,
  IRuleBlock,
  IRuleDecl,
  isRuleBlock,
  ITargetDecl,
  ITargetDefDecl,
  optionalLibOf,
  PropertyType,
  declName,
} from "./AST";
import { IDeclaredMatch, IPropertyEntry, DeclaredNamespace } from "./DeclaredNamespace";
import { BuildModel } from "./BuildModel";
import { NamespaceBuilder } from "./NamespaceBuilder";
import { BuildContext } from "../context/index";
import { blockRuleDefinition, BuildContextImpl } from "../context/BuildContextImpl";
import { BUILD_OPERATION, Constraints } from "./Constraints";
import { ExecutionContext } from "./ExecutionContext";
import { Name } from "../core/Name";
import { parseName } from "./Parser";
import {
  TargetRules,
  RuleBlockDefinition,
  RuleDefinition,
  PluginContribution,
  RepositoryImplementation,
  SelectableRule,
  RuleImplementation,
} from "../rules/Types";
import { FabrError, MultiError, toError } from "../core/Errors";
import { compareText } from "../support/Functional";
import { Computable } from "../core/Computable";
import { NameConstraint } from "../core/Name";
import { Diagnostic, ErrorTrackingLog, ISourcePosition, Log } from "../support/Log";
import { BuildFilesInvalidError, DependencyFailedError, ReferenceFailedError } from "./Errors";
import { checkPluginFile, implementationLoader, PluginPackage } from "./Plugin";
import { validateRuleBlock } from "./Validate";

const DIAG_RULE_UNKNOWN_TYPE = Diagnostic.Error<{ type: string; loc: ISourcePosition }>("A rule for unknown target type '{type}'");
const DIAG_FLAG_TYPE = Diagnostic.Error<{ declaration: string; loc: ISourcePosition }>(
  "A {declaration} for 'flag', which declares flags: a flag is no target, and has no rule or repository"
);
const DIAG_RULE_TARGET_PROPERTY = Diagnostic.Error<{ type: string; key: string; loc: ISourcePosition }>(
  "A rule for '{type}' selects on its property '{key}', which '{type}' does not declare as a STRING"
);
const DIAG_REPOSITORY_UNKNOWN_TYPE = Diagnostic.Error<{ type: string; loc: ISourcePosition }>(
  "A repository of unknown target type '{type}'"
);
const DIAG_REPOSITORY_DUPLICATE = Diagnostic.Error<{ type: string; loc: ISourcePosition }>("Duplicate repository type '{type}'");

/** A `plugin <name>;` naming no plugin fabr can use, with the reason as its detail. */
const DIAG_PLUGIN_UNUSABLE = Diagnostic.Error<{ detail: string; loc: ISourcePosition }>("{detail}");

/** An include of a plugin's optional libs that names none of them. */
const DIAG_OPTIONAL_LIB = Diagnostic.Error<{ detail: string; loc: ISourcePosition }>("Included file not found: {detail}");

/** An include of the optional libs of a package no `plugin` declaration uses. */
const DIAG_OPTIONAL_LIB_UNUSED = Diagnostic.Error<{ plugin: string; loc: ISourcePosition }>(
  "Included file not found: '{plugin}' is not a plugin this project uses"
);

/**
 * Load what the package entry `implementation` names, a `rule` or `repository`
 * declaration's: the module's default export.
 */
export type LoadImplementation = (implementation: INameValue) => Computable<unknown>;

/** A rule written in `.fabr`, its block's declarations indexed by name. */
class DeclaredBlockRule implements RuleBlockDefinition {
  public readonly type?: string;
  public readonly properties: Record<string, string>;
  public readonly targetProperties?: Record<string, string>;
  private readonly targets = new Map<string, ITargetDecl>();
  private readonly declarations = new Map<string, IPropertyDecl[]>();

  constructor(
    selectable: SelectableRule,
    public readonly decl: IRuleDecl & { implementation: IRuleBlock }
  ) {
    this.type = selectable.type;
    this.properties = selectable.properties;
    this.targetProperties = selectable.targetProperties;
    for (const target of decl.implementation.targets) {
      this.targets.set(declName(target), target);
    }
    for (const prop of decl.implementation.properties) {
      const name = declName(prop);
      this.declarations.set(name, [...(this.declarations.get(name) ?? []), prop]);
    }
  }

  public local(name: string): ITargetDecl | IPropertyEntry | undefined {
    const target = this.targets.get(name);
    if (target !== undefined) {
      return target;
    }
    const decls = this.declarations.get(name);
    return decls === undefined ? undefined : { kind: DeclKind.Property, decls, defaults: [] };
  }

  public localTarget(name: string): ITargetDecl | undefined {
    return this.targets.get(name);
  }

  public declares(target: ITargetDecl): boolean {
    return this.targets.get(declName(target)) === target;
  }

  public declaresProperty(prop: IPropertyDecl): boolean {
    return this.declarations.get(declName(prop))?.includes(prop) ?? false;
  }
}

/**
 * A rule declared in a `.fabr` file: selected from its declaration, its
 * implementation loaded the first time it is selected ({@link definition}).
 */
export class DeclaredRule implements SelectableRule {
  public readonly type?: string;
  public readonly properties: Record<string, string>;
  public readonly targetProperties: Record<string, string>;
  private loaded?: Computable<RuleDefinition>;
  private block?: RuleDefinition;

  constructor(
    public readonly decl: IRuleDecl,
    private readonly load: LoadImplementation
  ) {
    this.type = decl.type;
    this.properties = guardRecord(decl.properties);
    this.targetProperties = guardRecord(decl.targetProperties);
  }

  /** @return the rule, its implementation loaded; a rule written in `.fabr` loads nothing. */
  public definition(): Computable<RuleDefinition> {
    const { decl } = this;
    if (isRuleBlock(decl.implementation)) {
      return Computable.resolve(
        (this.block ??= blockRuleDefinition(new DeclaredBlockRule(this, decl as IRuleDecl & { implementation: IRuleBlock })))
      );
    }
    const entry = decl.implementation;
    this.loaded ??= loadedImplementation(this.load, entry, "rule").then(implementation => {
      const { requirements, evaluate, describe, action } = toRuleImplementation(implementation, entry);
      return {
        type: this.type,
        properties: this.properties,
        targetProperties: this.targetProperties,
        requirements,
        evaluate,
        describe,
        action,
      };
    });
    return this.loaded;
  }
}

/** Convert a loaded module's default export to a rule implementation, refusing
 * one whose members are not what a rule's are. */
function toRuleImplementation(implementation: unknown, entry: INameValue): RuleImplementation {
  const refuse = (why: string): never => {
    throw new FabrError(`'${entry.value.toDisplayString()}' is not a rule implementation (${why})`);
  };
  if (typeof implementation !== "object" || implementation === null) {
    return refuse("not an object");
  }
  const members: Partial<Record<keyof RuleImplementation, unknown>> = implementation;
  if (typeof members.evaluate !== "function") {
    refuse("no evaluate");
  }
  for (const member of ["requirements", "describe", "action"] as const) {
    if (members[member] !== undefined && typeof members[member] !== "function") {
      refuse(`its ${member} is not a function`);
    }
  }
  return implementation as RuleImplementation;
}

/** @return a guard, as a rule's record of patterns. */
function guardRecord(guard: NameConstraint[]): Record<string, string> {
  return Object.fromEntries(guard.map(([key, pattern]) => [key, pattern.toUnmaskedString()]));
}

/** Load the implementation `implementation` names, attributing a failure to it. */
function loadedImplementation(load: LoadImplementation, implementation: INameValue, what: string): Computable<unknown> {
  const failed = (err: unknown): never => {
    /* A plugin that failed to build is that build's failure, its tree intact. */
    if (isBuildFailure(err)) {
      throw err;
    }
    throw new FabrError(
      `The ${what} implementation '${implementation.value.toDisplayString()}' could not be loaded: ${toError(err).message}`
    );
  };
  try {
    return load(implementation).then(loaded => loaded, failed);
  } catch (err) {
    return failed(err);
  }
}

/** @return true if `err` is a target's failure to build (rendered as its failure tree), otherwise false. */
function isBuildFailure(err: unknown): err is Error {
  return err instanceof DependencyFailedError || err instanceof ReferenceFailedError || err instanceof MultiError;
}

/**
 * Make the loader of the implementation of the repository type `decl`
 * declares: loaded the first time it is asked for, once.
 */
function declaredImplementation(decl: IRepositoryDecl, load: LoadImplementation): () => Computable<RepositoryImplementation> {
  let loaded: Computable<RepositoryImplementation> | undefined;
  return () =>
    (loaded ??= loadedImplementation(load, decl.implementation, "repository").then(implementation => {
      const made = implementation as Partial<RepositoryImplementation> | undefined;
      if (typeof made?.provider !== "function" || (made.requirements !== undefined && typeof made.requirements !== "function")) {
        throw new FabrError(
          `'${decl.implementation.value.toDisplayString()}' is not a repository implementation (no provider function)`
        );
      }
      return made as RepositoryImplementation;
    }));
}

/**
 * The {@link BuildModel} as it is made: the loader adds each round's files
 * ({@link addFiles}) and the plugins their `plugin` declarations resolve to
 * ({@link addPlugin}), and checks the whole once loading ends ({@link finish});
 * everything else holds it as the read-only {@link BuildModel}.
 */
export class ModelBuilder implements BuildModel {
  /** What the files added so far declare, collated; {@link root} reads it. */
  private readonly builder: NamespaceBuilder;
  private readonly root: DeclaredNamespace;
  private configs: BuildContextImpl[] = [];
  /**
   * The rules and repository providers available to this model: those core's
   * contribution lists, and those the files added declare.
   */
  private readonly targetRules: Map<string, SelectableRule[]> = new Map();
  private readonly defaultRules: SelectableRule[] = [];
  private readonly repositories: Map<string, () => Computable<RepositoryImplementation>> = new Map();
  /** The rules the contributions list, checked against their types by {@link validate}. */
  private readonly contributedRules: RuleDefinition[] = [];
  /** The rules and repository types the files declare, checked against their types by {@link validate}. */
  private readonly declaredRules: DeclaredRule[] = [];
  private readonly declaredRepositories: IRepositoryDecl[] = [];
  /** The package each plugin's implementations are loaded from, by its package's own name. */
  private readonly packages = new Map<string, () => Computable<string>>();
  /** Each plugin added, by its package's own name. */
  private readonly plugins = new Map<string, PluginPackage>();
  /** The includes of plugins' optional libs the files added make. */
  private readonly optionalLibIncludes: IIncludeDecl[] = [];
  /** The includes of optional libs resolved, to files or not. */
  private readonly resolvedOptionalLibs = new Set<IIncludeDecl>();
  /** The first `plugin` declaration of each name the files added make. */
  private readonly pluginDecls = new Map<string, IPluginDecl>();
  /** The names of the `plugin` declarations resolved, to a plugin or not. */
  private readonly resolvedPlugins = new Set<string>();
  /** Loads the implementations `rule` and `repository` declarations name. */
  private readonly load: LoadImplementation;
  /** The log the model reports through, counting its errors; its diagnostics are held until {@link finish} reports them to `out`. */
  private readonly log: ErrorTrackingLog;
  /** The diagnostics reported about what was added, each a report to make. */
  private readonly held: Array<(log: Log) => void> = [];
  /** The number of errors reported elsewhere about what was added: reading its files, resolving its plugins. */
  private reported = 0;
  /** The files that failed to parse, by name: their declarations are not validated. */
  private readonly unparsed = new Set<string>();
  /** The plugins that failed to build, whose failures {@link finish} rejects with. */
  private readonly failedBuilds: Error[] = [];
  /** How many `plugin` declarations resolved to no plugin, their reasons reported. */
  private unusablePlugins = 0;

  /**
   * Make a model of no files, with the rules and repositories of
   * `contributions`, whose declared implementations `load` loads (by default,
   * from core and the plugins added). What is wrong in what is added is
   * reported through `out` only when the model is finished, so a model dropped
   * before then reports nothing. Throws where two contributions register one
   * repository type.
   */
  constructor(
    private readonly out: Log,
    contributions: PluginContribution[],
    load?: LoadImplementation
  ) {
    this.load = load ?? implementationLoader(this.packages);
    const held = this.held;
    this.log = new ErrorTrackingLog({
      log(diagnostic, params) {
        held.push(log => log.log(diagnostic, params));
      },
    });
    this.builder = new NamespaceBuilder(this.log);
    this.root = this.builder.toNamespace();
    for (const contribution of contributions) {
      for (const rule of contribution.rules ?? []) {
        this.contributedRules.push(rule);
        this.addRule(rule);
      }
      for (const repository of contribution.repositories ?? []) {
        /* Two contributions may not register one repository type. */
        if (this.repositories.has(repository.type)) {
          throw new FabrError(`Duplicate repository type '${repository.type}' registered by more than one plugin`);
        }
        const implementation = Computable.resolve<RepositoryImplementation>(repository);
        this.repositories.set(repository.type, () => implementation);
      }
    }
  }

  /**
   * Add the declarations of `files` to the model. `reported` counts the errors
   * already reported reading them; the files named in `unparsed` failed to
   * parse, hold only what parsed, and their declarations are not validated. A
   * name the model already declares is reported as a conflict. Nothing is
   * checked against a targetdef until {@link finish}, so a file may use a type
   * a file added later declares. A plugin's files (`fromPlugin`) may declare
   * only defaults, and no `fabr_plugin`; anything else is reported.
   */
  public addFiles(
    files: IBuildFileContents[],
    { fromPlugin, reported = 0, unparsed = [] }: { fromPlugin: boolean; reported?: number; unparsed?: ReadonlyArray<string> }
  ): void {
    this.reported += reported;
    unparsed.forEach(file => this.unparsed.add(file));
    for (const file of files) {
      if (fromPlugin) {
        checkPluginFile(file, this.log);
      }
      for (const decl of file.plugins) {
        if (!this.pluginDecls.has(decl.name.toUnmaskedString())) {
          this.pluginDecls.set(decl.name.toUnmaskedString(), decl);
        }
      }
      this.optionalLibIncludes.push(...file.includes.filter(include => optionalLibOf(include.name) !== undefined));
      this.builder.addFile(file);
      for (const decl of file.rules) {
        const rule = new DeclaredRule(decl, this.load);
        this.declaredRules.push(rule);
        this.addRule(rule);
      }
      for (const decl of file.repositories) {
        if (this.repositories.has(decl.type)) {
          this.log.log(DIAG_REPOSITORY_DUPLICATE, { type: decl.type, loc: declPosn(decl) });
        } else {
          this.declaredRepositories.push(decl);
          this.repositories.set(decl.type, declaredImplementation(decl, this.load));
        }
      }
    }
  }

  /**
   * Add what the `plugin` declaration `decl` resolved to, `reported` counting
   * the errors already reported resolving it. A plugin package is added, and
   * its implementations are then loaded from it. An error (the reason it names
   * no plugin, or the failure of the plugin's build) is reported here, as is a
   * second plugin whose package has the same name.
   */
  public addPlugin(decl: IPluginDecl, resolved: PluginPackage | Error, reported = 0): void {
    this.resolvedPlugins.add(decl.name.toUnmaskedString());
    this.reported += reported;
    if (isBuildFailure(resolved)) {
      this.log.log(DIAG_PLUGIN_UNUSABLE, {
        detail: `Plugin '${decl.name.toDisplayString()}' could not be built`,
        loc: declPosn(decl),
      });
      this.failedBuilds.push(resolved);
      this.unusablePlugins++;
    } else if (resolved instanceof Error) {
      this.log.log(DIAG_PLUGIN_UNUSABLE, { detail: resolved.message, loc: declPosn(decl) });
      this.unusablePlugins++;
    } else if (this.packages.has(resolved.name)) {
      this.log.log(DIAG_PLUGIN_UNUSABLE, {
        detail: `Plugin '${decl.name.toDisplayString()}' is a second plugin named '${resolved.name}'`,
        loc: declPosn(decl),
      });
    } else {
      let code: Computable<string> | undefined;
      this.packages.set(resolved.name, () => (code ??= resolved.code(this)));
      this.plugins.set(resolved.name, resolved);
    }
  }

  /**
   * @return the plugin added whose package is named `name`, or undefined where
   * no plugin added is.
   */
  public getPlugin(name: string): PluginPackage | undefined {
    return this.plugins.get(name);
  }

  public getPlugins(): PluginPackage[] {
    return [...this.plugins.values()];
  }

  /**
   * Add what the include of a plugin's optional libs `decl` resolved to: the
   * files it names, or the reason it names none, which is reported here.
   */
  public addOptionalLibs(decl: IIncludeDecl, resolved: string[] | Error): void {
    this.resolvedOptionalLibs.add(decl);
    if (resolved instanceof Error) {
      this.log.log(DIAG_OPTIONAL_LIB, { detail: resolved.message, loc: declPosn(decl) });
    }
  }

  /** @return each include of a plugin's optional libs not yet resolved, in the order the files added make them. */
  public pendingOptionalLibs(): IIncludeDecl[] {
    return this.optionalLibIncludes.filter(decl => !this.resolvedOptionalLibs.has(decl));
  }

  /** @return each `plugin` declaration not yet resolved, in name order. */
  public pendingPlugins(): IPluginDecl[] {
    return [...this.pluginDecls.entries()]
      .filter(([name]) => !this.resolvedPlugins.has(name))
      .sort(([a], [b]) => compareText(a, b))
      .map(([, decl]) => decl);
  }

  /**
   * Finish the model: check the whole, report every diagnostic held to `out`,
   * and @return the model. Each `plugin` declaration still pending is reported
   * as naming nothing. Where every `plugin` declaration resolved to a plugin,
   * each include of optional libs still pending is reported as naming a
   * plugin the project does not use.
   *
   * Throws, after reporting, where anything added held an error: a MultiError
   * of the failures of plugins that did not build, or else a
   * {@link BuildFilesInvalidError} counting the errors reported, which carries
   * no detail of its own.
   */
  public finish(): BuildModel {
    const pending = this.pendingPlugins();
    for (const decl of pending) {
      this.log.log(DIAG_PLUGIN_UNUSABLE, {
        detail: `Plugin '${decl.name.toDisplayString()}' names nothing the project declares`,
        loc: declPosn(decl),
      });
    }
    /* Where a plugin declaration resolved to nothing, its error is the one to
     * report: an include of its optional libs may be waiting on it. */
    for (const decl of pending.length > 0 || this.unusablePlugins > 0 ? [] : this.pendingOptionalLibs()) {
      const plugin = optionalLibOf(decl.name)?.plugin;
      this.log.log(DIAG_OPTIONAL_LIB_UNUSED, {
        plugin: plugin ?? "",
        loc: declPosn(decl),
        help: [`use the plugin with a \`plugin\` declaration; '${plugin ?? ""}' is its package's own name`],
      });
    }
    this.validate();
    this.held.splice(0).forEach(report => report(this.out));
    if (this.failedBuilds.length > 0) {
      throw MultiError.of(this.failedBuilds);
    }
    const errorCount = this.reported + this.log.errorCount;
    if (errorCount > 0) {
      throw new BuildFilesInvalidError(errorCount);
    }
    return this;
  }

  /**
   * Check every declaration added against the targetdefs added: each target
   * against its type, each rule block's declarations, and each rule and
   * repository type against the type it is for. A declared rule or repository
   * type that fails is reported and withdrawn; a contributed rule that fails
   * throws.
   */
  private validate(): void {
    const parsed = (decl: { source: IBuildFile }): boolean => !this.unparsed.has(decl.source.file);
    this.builder.validate(parsed);
    for (const rule of this.contributedRules) {
      if (rule.type !== undefined) {
        this.assertTargetProperties(rule.type, rule);
      }
    }
    for (const rule of this.declaredRules) {
      const { decl } = rule;
      if (!parsed(decl)) {
        continue;
      }
      if (isRuleBlock(decl.implementation)) {
        validateRuleBlock(decl, decl.implementation, type => this.root.getTargetDef(type), this.log);
      }
      if (decl.type === undefined) {
        continue;
      }
      const def = this.root.getTargetDef(decl.type);
      const key = decl.targetProperties
        .map(([name]) => name)
        .find(name => (def?.properties.get(name) ?? def?.properties.get("*"))?.type !== PropertyType.String);
      if (decl.type === FLAG_TYPE) {
        this.log.log(DIAG_FLAG_TYPE, { declaration: "rule", loc: declPosn(decl) });
      } else if (def === undefined) {
        this.log.log(DIAG_RULE_UNKNOWN_TYPE, { type: decl.type, loc: declPosn(decl) });
      } else if (key !== undefined) {
        this.log.log(DIAG_RULE_TARGET_PROPERTY, { type: decl.type, key, loc: declPosn(decl) });
      } else {
        continue;
      }
      this.targetRules.set(
        decl.type,
        (this.targetRules.get(decl.type) ?? []).filter(other => other !== rule)
      );
    }
    for (const decl of this.declaredRepositories.filter(parsed)) {
      if (decl.type === FLAG_TYPE) {
        this.log.log(DIAG_FLAG_TYPE, { declaration: "repository", loc: declPosn(decl) });
        this.repositories.delete(decl.type);
      } else if (this.root.getTargetDef(decl.type) === undefined) {
        this.log.log(DIAG_REPOSITORY_UNKNOWN_TYPE, { type: decl.type, loc: declPosn(decl) });
        this.repositories.delete(decl.type);
      }
    }
  }

  /** Add `rule` to the table selection reads for its type. */
  private addRule(rule: SelectableRule): void {
    if (rule.type === undefined) {
      this.defaultRules.push(rule);
    } else {
      this.targetRules.set(rule.type, [...(this.targetRules.get(rule.type) ?? []), rule]);
    }
  }

  /**
   * Check that each of a type-specific rule's `targetProperties` is a STRING
   * property of its type's targetdef, throwing where one is not. A type with
   * no targetdef is not checked.
   */
  private assertTargetProperties(type: string, rule: RuleDefinition): void {
    const schema = this.root.getTargetDef(type)?.properties;
    if (!schema) {
      return;
    }
    for (const key of Object.keys(rule.targetProperties ?? {})) {
      if ((schema.get(key) ?? schema.get("*"))?.type !== PropertyType.String) {
        throw new FabrError(`A rule for '${type}' selects on its property '${key}', which '${type}' does not declare as a STRING`);
      }
    }
  }

  public getTargetRules(type: string): TargetRules[] {
    const chain = this.root.getTargetDefChain(type).map(def => def.name);
    return (chain.length === 0 ? [type] : chain).map(name => ({ type: name, rules: this.targetRules.get(name) ?? [] }));
  }

  public getDefaultRules(): SelectableRule[] {
    return this.defaultRules;
  }

  public getRuleDefinition(rule: SelectableRule): Computable<RuleDefinition> {
    return rule instanceof DeclaredRule ? rule.definition() : Computable.resolve(rule as RuleDefinition);
  }

  public hasRepositoryType(type: string): boolean {
    return this.repositories.has(type);
  }

  public getRepositoryImplementation(type: string): Computable<RepositoryImplementation> | undefined {
    return this.repositories.get(type)?.();
  }

  public getTargetDefs(): ITargetDefDecl[] {
    return this.root.getTargetDefs().filter(def => def !== FLAG_TARGETDEF);
  }

  public getTargets(): { name: string; decl: ITargetDecl }[] {
    return this.root.getTargets().filter(target => !this.repositories.has(target.decl.type));
  }

  public getDeclaredTargets(): { name: string; decl: ITargetDecl }[] {
    return this.root.getTargets();
  }

  public getFlags(): { name: string; decl: ITargetDecl }[] {
    return this.root.getFlags();
  }

  public getProperties(): { name: string; decl: IPropertyDecl }[] {
    return this.root.getProperties();
  }

  public getOperations(type: string): string[] {
    const rules = this.getTargetRules(type).flatMap(({ rules }) => rules);
    return [...new Set(rules.map(rule => rule.properties[BUILD_OPERATION] ?? "*"))].sort();
  }

  public getConfig(constraints: Constraints, execution: ExecutionContext): BuildContext {
    /* Todo: hash the constraints instead of linearly scanning */
    for (const config of this.configs) {
      if (config.execution === execution && config.hasConstraints(constraints)) {
        return config;
      }
    }
    const config = new BuildContextImpl(this, constraints, execution);
    this.configs.push(config);
    return config;
  }

  public getDecl(name: string): IPropertyEntry | ITargetDecl | undefined {
    return this.root.getDecl(name);
  }

  public getPrivateScope(file: string): DeclaredNamespace | undefined {
    return this.builder.getScope(file);
  }

  public getPrivateFiles(name: string): string[] {
    return this.builder.getPrivateFiles(name);
  }

  public getTargetDecl(name: string): ITargetDecl | undefined {
    const decl = this.getDecl(name);
    return decl?.kind === DeclKind.Target ? decl : undefined;
  }

  public getTargetDef(name: string): ITargetDefDecl | undefined {
    return this.root.getTargetDef(name);
  }

  public getPrefixMatch(name: Name, file?: string): IDeclaredMatch | undefined {
    const own = file === undefined ? undefined : this.builder.getScope(file)?.getPrefixMatch(name);
    const outer = this.root.getPrefixMatch(name);
    return own !== undefined && (outer === undefined || own.name.length >= outer.name.length) ? own : outer;
  }

  public getDeclaredNamespace(path: string): DeclaredNamespace | undefined {
    return path === "" ? undefined : this.root.getNamespace(path);
  }

  public getReferencedTarget(name: string): ITargetDecl | undefined {
    const match = this.getPrefixMatch(parseName(name).withConstraints([]));
    return match && this.getTargetDecl(match.name);
  }
}

/**
 * Make the model of `files` alone, with the rules and repositories of
 * `contributions` and those the files declare, whose implementations `load`
 * loads: for a test, which reads what is wrong from `log` and is given the
 * model whatever it holds.
 */
export function toBuildModel(
  files: IBuildFileContents[],
  log: Log,
  contributions: PluginContribution[],
  load?: LoadImplementation
): BuildModel {
  const model = new ModelBuilder(log, contributions, load);
  model.addFiles(files, { fromPlugin: false });
  try {
    return model.finish();
  } catch (err) {
    if (err instanceof BuildFilesInvalidError) {
      return model;
    }
    throw err;
  }
}
