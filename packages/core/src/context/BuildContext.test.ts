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

import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import * as nodePath from "node:path";
import { Computable } from "../core/Computable";
import { EMPTY_FILESET, FileSet, FileSource } from "../core/FileSet";
import { MemoryFile } from "../core/MemoryFS";
import { SecretFile } from "../core/SecretFile";
import { Dependency, ProjectedPackage, Resolved } from "../core/PackageFileSet";
import {
  PublishMember,
  PublishedVariantSet,
  PublishStatus,
  PackagePublishRef,
  RepositoryPublishRef,
  RepositoryWriter,
  PublishAttachment,
} from "../core/RepositoryWriter";
import { INamespaceMatch, isNamespace, matchAt, Namespace, SourceRef } from "../core/Namespace";
import { DefaultNamespace } from "../core/DefaultNamespace";
import { Reference } from "../core/Reference";
import { ResolvableRef } from "../core/ResolvableRef";
import {
  dependencyName,
  isPackage,
  ownRequirements,
  PackageFileSet,
  reachablePackages,
  ResolvedNode,
  UsedFor,
} from "../core/PackageFileSet";
import { buildOperation, describeOperation, prepareOperation, resolvedName } from "../Fabr";
import { materializeTargets, TargetRef, TargetSource } from "../core/TargetRef";
import { PublishableFileSet } from "../core/PublishableFileSet";
import syncRepository from "../rules/SyncRepository";
import variantsRepository, { variantsNamedBy } from "../rules/VariantsRepository";
import { expandNamespaces, IExpanded } from "../Fabr";
import { getResolvedRequirements } from "./ResolvedTarget";
import files from "../rules/DefaultFilesRule";
import { RunnableArgument, RunnableFileSet } from "../core/RunnableFileSet";
import { HostLink } from "../core/SymlinkFile";
import hostSearchPath from "../rules/HostSearchPath";
import { makeRewrite, Name } from "../core/Name";
import { SecureString } from "../core/SecureString";
import { describeProvenance, renderProvenance } from "../core/Provenance";
import {
  ConflictError,
  CycleError,
  FabrError,
  findCause,
  helpOf,
  MultiError,
  RequirementResolutionError,
  toError,
} from "../core/Errors";
import { cycleErrorOf } from "../model/ErrorFormatter";
import { LogFormatter, LogLevel } from "../support/Log";
import { BuildAction, IBuildActionDefinition } from "../core/BuildAction";
import { DiscoveredDeps } from "../core/Manifest";
import type { Credential } from "../core/Credential";
import type { TargetContext } from "./TargetContext";
import {
  defineRule,
  PluginContribution,
  RepositoryProvider,
  RepositoryRegistration,
  RuleDefinition,
  RuleImplementation,
} from "../rules/Types";
import type { SyntheticTarget } from "./TargetContext";
import script from "../rules/RunScript";
import { BuildContext, InternalBuildContext } from "./BuildContext";
import { ResolvedRequirements, unmaterialized } from "./Collection";
import { isWords, mapEntryOrigin, PropertyMap, PropertyMapValue } from "./PropertyMap";
import {
  BUILD_OPERATION,
  BUILD_OVERRIDE,
  Constraints,
  COVERAGE,
  FILES_OPERATION,
  FILES_OVERRIDE,
  HOST,
  SOURCES_OVERRIDE,
  TARGET,
} from "../model/Constraints";
import { PERMISSIVE_RESOLUTION, sidedNodes } from "./CollectionPoint";
import { DESCRIPTION_FILE, describeTarget, descriptionFile, toDescription } from "./Description";
import { SEMVER, SemverConstraint, SemverVersion, versionToString } from "../resolver/Semver";
import { PackageFormat } from "../resolver/PackageFormat";
import { Requirement } from "../resolver/Types";
import { instantiatePackage, publishesNothingFor, vendPackageRef } from "../resolver/PackageResolver";
import { dependenciesOn } from "../core/ResolvableRef";
import { RepositoryReader } from "../core/RepositoryReader";
import { IncompleteRef } from "../core/IncompleteRef";
import { Flag } from "../core/Flag";
import { NamespaceRef, refuseNamespaces } from "../core/NamespaceRef";
import {
  CircularDependencyError,
  DependencyFailedError,
  NameResolutionError,
  NoRuleFoundError,
  ReferenceFailedError,
} from "../model/Errors";
import { ExecutionContext } from "../model/ExecutionContext";
import { declName, INameValue, syntheticValue } from "../model/AST";
import { StringReader } from "../support/StringReader";
import { parseBuildString, parseName } from "../model/Parser";
import { toBuildModel } from "../model/ModelBuilder";
import { hostDeclarations } from "../model/HostDeclarations";
import { hostTriple } from "../support/Platform";
import { BuildModel } from "../model/BuildModel";
import chai, { expect } from "chai";
import chaiAsPromised from "chai-as-promised";
import { BuildCache } from "../core/BuildCache";
import { catalogRepositoryRegistration } from "../rules/CatalogRepository";
import { toPosix } from "../support/Paths";
import { deleteTreeSync } from "../core/FSWrapper";

/** The requirements of a repository whose type states none. */
/* A repository's requirements where it states none, as its provider is given them. */
const NO_REQUIREMENTS = unmaterialized({} as InternalBuildContext, new ResolvedRequirements(new Map(), [], false));

chai.use(chaiAsPromised);

/* The model never writes to it, but ExecutionContext requires a log; these
 * tests don't inspect it, so a stderr-backed one (as the driver uses) serves. */
const testLog = new LogFormatter(LogLevel.Info, console.error);

/* The runtime surroundings for evaluation: one throwaway store serves every
 * test here that does not need its own. A reader's resolution is memoized
 * through it, so it is written to even where nothing is built. */
const cacheRoot = fs.mkdtempSync(nodePath.join(os.tmpdir(), "fabr-context-test-"));
afterAll(() => deleteTreeSync(cacheRoot));
const execution = new ExecutionContext(new BuildCache(cacheRoot, testLog), testLog, EMPTY_FILESET, EMPTY_FILESET);

/** Make a name as the driver hands one over. Every {@link BuildContext} method
 * takes the decl its reference was written in (the CLI synthesizes one over
 * the command line, see CommandLineSource). */
function writtenOnCommandLine(name: string): INameValue {
  const source = { fs: EMPTY_FILESET, file: "<command-line>", reader: new StringReader(name) };
  return syntheticValue(parseName(name), source, 0, name.length);
}

/** Gather what `resolved` requires, by requirement name: a target's
 * requirements under their own names, and anything else as itself under the
 * empty name. */
function requirementsOf(resolved: ResolvedRequirements): Map<string, Resolved[]> {
  const sections = new Map<string, Resolved[]>();
  for (const source of resolved.denoted) {
    const entries: Array<[string, ReadonlyArray<Resolved>]> =
      ownRequirements(source) !== undefined
        ? [...ownRequirements(source)!.entries].map(([name, entries]): [string, Resolved[]] => [
            name,
            entries.map(each => each.source),
          ])
        : [["", [source]]];
    entries.forEach(([name, sources]) => sections.set(name, [...(sections.get(name) ?? []), ...sources]));
  }
  return sections;
}

/** A configuration as the framework's own code holds it. */
const internal = (config: BuildContext): InternalBuildContext => config as InternalBuildContext;

/* These tests exercise the evaluation engine with throwaway rules, collected
 * into one contribution that each test's model is built with. Each rule is
 * added to `testRules` and each repository type to `testRepos`, directly or
 * through `registerRule` and `registerRepositoryProvider`. */
const testRules: RuleDefinition[] = [];
/* Core's rules, with the type and guards STD.fabr declares them with. */
const defaultFilesRule: RuleDefinition = { properties: { [BUILD_OPERATION]: FILES_OPERATION }, ...files };
const scriptRunRule: RuleDefinition = { type: "script", properties: { [BUILD_OPERATION]: "run" }, ...script };
const testRepos: RepositoryRegistration[] = [];
function registerRule(type: string, properties: Record<string, string>, evaluate: RuleDefinition["evaluate"]): void {
  testRules.push({ type, properties, evaluate });
}
function registerRepositoryProvider(type: string, provider: RepositoryProvider): void {
  testRepos.push({ type, provider });
}

/* Trivial rules for exercising target-to-target dependency behaviour */
let lastDeps: FileSet | undefined;
/* The delivered sets before the union, for a test that cares about the identity
 * a delivery carries rather than its content. */
let lastDepSets: FileSet[] = [];
testRules.push(
  defineRule({
    type: "test_good",
    properties: {},
    requirements: context => Computable.resolve({ build: { deps: context.getPackageProperty("deps") } }),
    evaluateResolved: (_context, requirements) =>
      requirements.materializeAll().then(({ deps }) => {
        lastDepSets = deps;
        lastDeps = FileSet.unionAll(...deps);
        return Computable.resolve(EMPTY_FILESET);
      }),
  })
);
/* States what it requires only after an asynchronous step, so that another
 * target can begin, and ask for this one, before this one has asked for anything. */
testRules.push(
  defineRule({
    type: "test_slow",
    properties: {},
    requirements: context =>
      Computable.from<void>(resolve => setTimeout(resolve, 5)).then(() => ({ build: { deps: context.getPackageProperty("deps") } })),
    evaluateResolved: (_context, requirements) => requirements.materializeAll().then(() => EMPTY_FILESET),
  })
);
/* The flags each `test_flagreader` read among its `deps` in its requirements, by target. */
const flagsRead = new Map<string, string[]>();
/* Reads the flags among its `deps` in its requirements, which state nothing. */
testRules.push({
  type: "test_flagreader",
  properties: {},
  requirements: context =>
    context.getFlags("deps").then(flags => {
      flagsRead.set(
        context.name,
        flags.map(flag => flag.name)
      );
      return {};
    }),
  evaluate: () => Computable.resolve(EMPTY_FILESET),
});
/* Yields a package under its own target name, so a reference to it delivers one
 * — the subject of a `-> name` package rename. */
testRules.push({
  type: "test_package",
  properties: {},
  evaluate: context => Computable.resolve(new PackageFileSet(new Map([["index.js", MemoryFile.from("")]]), context.name, "1.0.0")),
});
/* A package built against its `deps`, which it states and carries; its one
 * file holds the `MODE` it was built in. */
testRules.push(
  defineRule({
    type: "test_carrier",
    properties: { [BUILD_OPERATION]: "build" },
    requirements: context => Computable.resolve({ build: { dependencies: context.getPackageProperty("deps") } }),
    evaluateResolved: (context, requirements) =>
      Computable.forAll(
        [requirements.packages("dependencies"), context.getGlobalString("MODE")],
        (dependencies, mode) =>
          new PackageFileSet(new Map([["mode.txt", MemoryFile.from(mode.toUnmaskedString())]]), context.name, undefined, dependencies)
      ),
    /* Its description: core's fields, the files of its `deps` as its sources, and a payload. */
    describe: (context, requirements) =>
      requirements
        .describeAll()
        .then(({ dependencies }) =>
          describeTarget(context, requirements.resolved, {
            sources: dependencies,
            tags: ["library"],
            languageIds: ["x"],
            dataKind: "x",
            data: { a: 1 },
          })
        )
        .then(descriptionFile),
  })
);
/* A `test_carrier` whose requirements' resolution is intransitive. */
testRules.push(
  defineRule({
    type: "test_intransitive",
    properties: { [BUILD_OPERATION]: "build" },
    requirements: context => Computable.resolve({ build: { dependencies: context.getPackageProperty("deps") }, intransitive: true }),
    evaluateResolved: (context, requirements) =>
      requirements
        .packages("dependencies")
        .then(
          dependencies => new PackageFileSet(new Map([["mode.txt", MemoryFile.from("m")]]), context.name, undefined, dependencies)
        ),
  })
);
/* A program, which has a rule under `run` alone, and describes its `deps`, read under build, as its sources. */
testRules.push(
  defineRule({
    type: "test_program",
    properties: { [BUILD_OPERATION]: "run" },
    requirements: context => Computable.resolve({ build: { deps: context.getPackageProperty("deps", BUILD_OVERRIDE) } }),
    evaluateResolved: () => Computable.resolve(EMPTY_FILESET),
    describe: (context, requirements) =>
      requirements
        .describeAll()
        .then(({ deps }) => describeTarget(context, requirements.resolved, { sources: deps, tags: ["application"] }))
        .then(descriptionFile),
  })
);
/* Holds what its `deps` were materialized as, entry by entry, and the edges to the packages among them. */
let heldDeps: FileSet[] = [];
let heldEdges: Dependency<PackageFileSet>[] = [];
testRules.push(
  defineRule({
    type: "test_holds",
    properties: {},
    requirements: context => Computable.resolve({ build: { deps: context.getPackageProperty("deps") } }),
    evaluateResolved: (_context, requirements) =>
      Computable.forAll([requirements.materializeAll(), requirements.packages("deps")] as const, ({ deps }, edges) => {
        heldDeps = deps;
        heldEdges = edges;
        return EMPTY_FILESET;
      }),
  })
);
/* Takes the packages of the test reader's format alone in its `deps`. */
testRules.push(
  defineRule({
    type: "test_formatted",
    properties: {},
    requirements: context => Computable.resolve({ build: { deps: context.getPackageProperty("deps", undefined, REGISTRY_FORMAT) } }),
    evaluateResolved: () => Computable.resolve(EMPTY_FILESET),
  })
);
/* A package made from the package its `srcs` names, as `patched` is: named
 * as the target, at that package's version. */
testRules.push(
  defineRule({
    type: "test_made",
    properties: {},
    requirements: context => Computable.resolve({ build: { extends: context.getPackageProperty("srcs") } }),
    evaluateMaterialized: (context, { extends: made }) => {
      const base = made.find((pkg): pkg is PackageFileSet => pkg instanceof PackageFileSet);
      return new PackageFileSet(new Map([["made.txt", MemoryFile.from(context.name)]]), context.name, base?.version);
    },
  })
);
/* Builds files, as its rule declares. */
testRules.push(
  defineRule({
    type: "test_plain",
    properties: {},
    requirements: () => ({ build: {}, result: "files" }),
    evaluateResolved: context => Computable.resolve(new FileSet(new Map([["plain.txt", MemoryFile.from(context.name)]]))),
  })
);
/* Declares it builds a package named as the target, and builds files. */
testRules.push(
  defineRule({
    type: "test_misdeclared",
    properties: {},
    requirements: context => ({ build: {}, result: { package: context.name } }),
    evaluateResolved: () => Computable.resolve(EMPTY_FILESET),
  })
);
/** The names of the packages each of test_split's collections materialized to, closure included. */
let lastSplit: { compile: string[]; install: string[] } | undefined;
/** @return the names of `sets`' packages and every package they reach, sorted. */
function closureNames(sets: FileSet[]): string[] {
  const seen = new Set<string>();
  const visit = (pkg: PackageFileSet): void => {
    if (!seen.has(pkg.packageName)) {
      seen.add(pkg.packageName);
      pkg.packages.forEach(dep => visit(dep as PackageFileSet));
    }
  };
  sets.filter((set): set is PackageFileSet => set instanceof PackageFileSet).forEach(visit);
  return [...seen].sort();
}
/* Reads `deps` twice: to build with, and to run with. */
testRules.push(
  defineRule({
    type: "test_split",
    properties: {},
    requirements: context => ({
      build: { compile: context.getPackageProperty("deps") },
      run: { install: context.getPackageProperty("deps") },
    }),
    evaluateMaterialized: (_context, { compile, install }) => {
      lastSplit = { compile: closureNames(compile), install: closureNames(install) };
      return EMPTY_FILESET;
    },
  })
);
/* A package passing on its `deps` to both of a consumer's collections, its
 * `runtime_deps` to what runs it alone and its `compile_api_deps` to what
 * compiles against it alone. */
testRules.push(
  defineRule({
    type: "test_scoped",
    properties: {},
    requirements: context => ({
      build: { dependencies: context.getPackageProperty("deps"), compile: context.getPackageProperty("compile_api_deps") },
      run: { runtime: context.getPackageProperty("runtime_deps") },
    }),
    evaluateResolved: (context, requirements) =>
      Computable.forAll(
        [requirements.packages("dependencies"), requirements.packages("runtime"), requirements.packages("compile")],
        (dependencies, runtime, compile) =>
          new PackageFileSet(new Map([["scoped.txt", MemoryFile.from("")]]), context.name, undefined, [
            ...dependencies,
            ...runtime.map(dep => ({ ...dep, usage: "run" as const })),
            ...compile.map(dep => ({ ...dep, usage: "build" as const })),
          ])
      ),
  })
);
/* Reads `tool` as a runnable, and `processors` as a tool's packages. */
testRules.push(
  defineRule({
    type: "test_tool_user",
    properties: {},
    requirements: () => ({}),
    evaluateResolved: context =>
      Computable.forAll(
        [
          context.getRunnableProperty("tool"),
          context
            .getFileProperty("processors", BUILD_OVERRIDE)
            .then(sources => context.materializeSources(sources, PERMISSIVE_RESOLUTION)),
        ],
        () => EMPTY_FILESET
      ),
  })
);
/* States one requirement in both collections. */
testRules.push(
  defineRule({
    type: "test_split_twice",
    properties: {},
    requirements: context => ({
      build: { deps: context.getPackageProperty("deps") },
      run: { deps: context.getPackageProperty("deps") },
    }),
    evaluateResolved: () => Computable.resolve(EMPTY_FILESET),
  })
);
/* As test_good, collecting its `deps` permissively. */
testRules.push(
  defineRule({
    type: "test_loose",
    properties: {},
    requirements: context => Computable.resolve({ build: { deps: context.getPackageProperty("deps") }, permissive: true }),
    evaluateResolved: (_context, requirements) =>
      requirements.materializeAll().then(({ deps }) => {
        lastDepSets = deps;
        return EMPTY_FILESET;
      }),
  })
);
/* Reads `deps` from its evaluate, for the files in hand alone. */
registerRule("test_loose_files", {}, context =>
  context.getLooseFileProperty("deps").then(files => {
    lastDepSets = files;
    return EMPTY_FILESET;
  })
);
registerRule("test_fail", {}, () => Computable.reject(new Error("reasons")));
/* The operation-hop shape: a rule for one operation whose result IS its own
 * target under another (what `js_package[run]` and the `files` rule do — build
 * myself, then present the result differently). The hop is a dependency edge
 * like any other, so it must carry the stack; this rule is here to hold that. */
registerRule("test_good", { [BUILD_OPERATION]: "run" }, context =>
  context
    .getFileSelf(BUILD_OVERRIDE)
    .then(sources => materializeTargets(context, sources))
    .then(() => EMPTY_FILESET)
);
/* Passes on its `base`, as an image passes on the image it is built on. */
testRules.push(
  defineRule({
    type: "test_layered",
    properties: {},
    requirements: context =>
      Computable.resolve({ build: { dependencies: context.getPackageProperty("base") }, result: { package: context.name } }),
    evaluateResolved: (context, requirements) =>
      requirements.materializeAll().then(({ dependencies: base }) => {
        lastDeps = FileSet.unionAll(...base);
        return Computable.resolve(new PackageFileSet(new Map([[`${context.name}.txt`, MemoryFile.from("layer")]]), context.name));
      }),
  })
);
/* Resolves its dep under a caller-supplied constraint override, for testing
 * override precedence against a reference's own <k=v> requirement. */
testRules.push(
  defineRule({
    type: "test_override",
    properties: {},
    requirements: context =>
      Computable.resolve({ build: { dep: context.getPackageProperty("dep", Constraints.of({ FLAVOR: "caller" })) } }),
    evaluateResolved: (_context, requirements) =>
      requirements.materializeAll().then(({ dep }) => {
        lastDeps = FileSet.unionAll(...dep);
        return Computable.resolve(EMPTY_FILESET);
      }),
  })
);
/* Resolves a GLOBAL under a caller-supplied override, for testing override
 * precedence against a <k=v> requirement written on the global's value (the
 * getGlobalFileProperty path — e.g. getGlobalRunnable forcing BUILD_OPERATION=run). */
testRules.push(
  defineRule({
    type: "test_globaltool",
    properties: {},
    requirements: context =>
      Computable.resolve({ build: { tool: context.getGlobalFileProperty("GLOBALTOOL", Constraints.of({ FLAVOR: "caller" })) } }),
    evaluateResolved: (_context, requirements) =>
      requirements.materializeAll().then(({ tool }) => {
        lastDeps = FileSet.unionAll(...tool);
        return Computable.resolve(EMPTY_FILESET);
      }),
  })
);
/* Resolve a tool to launch, through the two accessors that own that contract:
 * a FILES property naming one, and a global naming one. */
registerRule("test_tool", {}, context => context.getRunnableProperty("tool").then(() => EMPTY_FILESET));
registerRule("test_globalrunnable", {}, context => context.getGlobalRunnable("TOOLGLOBAL").then(() => EMPTY_FILESET));
/* Records the command line of the tool a global names. */
let lastCommandLine: RunnableArgument[] | undefined;
registerRule("test_toolline", {}, context =>
  context.getGlobalRunnable("TOOLGLOBAL").then(tool => {
    lastCommandLine = tool.toCommandLine(["x"]);
    return EMPTY_FILESET;
  })
);
/* Reads a STRING global under a caller override, for testing override precedence
 * against a <k=v> requirement written on the global's value (the getGlobalString /
 * string path — the counterpart of test_globaltool). */
let lastString: string | undefined;
registerRule("test_globalstr", {}, context =>
  context.getGlobalString("GLOBALSTR", Constraints.of({ FLAVOR: "caller" })).then(value => {
    lastString = value.toUnmaskedString();
    return EMPTY_FILESET;
  })
);
registerRule("test_file", {}, context =>
  context.getRequiredString("content").then(content => new FileSet(new Map([["f.txt", MemoryFile.from(content.toUnmaskedString())]])))
);
/* Produces a small multi-file, multi-directory tree, for exercising rename
 * projections (`sel -> tmpl`) into a target's content. */
registerRule("test_dir", {}, () =>
  Computable.resolve(
    new FileSet(
      new Map([
        ["a.expect", MemoryFile.from("A")],
        ["sub/b.expect", MemoryFile.from("B")],
        ["c.txt", MemoryFile.from("C")],
      ])
    )
  )
);
/* Yields two separate sources (a sync-like multi-member result), each with a
 * same-named file plus a unique one, for exercising per-source projection */
registerRule("test_multi", {}, () =>
  Computable.resolve([
    new FileSet(
      new Map([
        ["package.json", MemoryFile.from("one")],
        ["one.tgz", MemoryFile.from("1")],
      ])
    ),
    new FileSet(
      new Map([
        ["package.json", MemoryFile.from("two")],
        ["two.tgz", MemoryFile.from("2")],
      ])
    ),
  ])
);
/* Registered only under a specific constraint, so selection under {} fails */
registerRule("test_constrained", { FLAVOR: "special" }, () => Computable.resolve(EMPTY_FILESET));
/* Reads a REWRITE property and applies it to a fixed set of names, so a test
 * can observe the resolved name mapping. */
let lastRewrite: Array<string | undefined> | undefined;
registerRule("test_rw", {}, context =>
  context
    .getRewriteRules("out")
    .then(makeRewrite)
    .then(rewrite => {
      lastRewrite = ["a.entry.js", "b.entry.js", "keep.txt"].map(name => rewrite(name));
      return EMPTY_FILESET;
    })
);

/* Reads a MAP property, so a test can observe the resolved key -> value map
 * (order preserved, strings substituted and kept as word lists, sub-maps recursive);
 * `testMapObserver` additionally receives the map itself (for origin probes). */
let lastMap: Array<[string, unknown]> | undefined;
let testMapObserver: ((map: PropertyMap) => void) | undefined;
/** @return a map entry's value with its words as text, for comparing against what is written. */
function plainMapValue(value: PropertyMapValue): unknown {
  if (isWords(value)) {
    return value.map(word => word.toUnmaskedString());
  }
  return Array.isArray(value) ? value.map(plainMap) : plainMap(value);
}
/** @return `map` with its words as text ({@link plainMapValue}). */
function plainMap(map: PropertyMap): Map<string, unknown> {
  return new Map([...map].map(([key, value]) => [key, plainMapValue(value)]));
}
registerRule("test_map", {}, context =>
  context.getMap("defines").then(map => {
    lastMap = [...plainMap(map)];
    testMapObserver?.(map);
    return EMPTY_FILESET;
  })
);

/* One entry per name a repository double below was asked for, labelled with
 * the repository's declared name. */
const batchCalls: { repo: string; name: string }[] = [];

/* A repository double whose every name is a target of it, named by the whole
 * name as written (no part of it is a projection), its node made from what
 * `answer` gives for the name the first time it is asked for: plain files, a
 * package, or a node. */
abstract class TestTargets implements Namespace, TargetSource {
  private readonly nodes = new Map<string, Computable<ResolvedNode>>();

  public getPrefixMatches(name: Name): INamespaceMatch[] {
    /* The reference vended consumes the whole name. */
    return [{ name: "", retainedPrefix: "", rest: Name.fromLiteral(""), ref: this.lookup(name) }];
  }

  public lookup(name: Name): TargetRef | IncompleteRef {
    const ref = new TargetRef(this, name.toBaseString());
    const renameTo = name.getRenameTo()?.toUnmaskedString();
    return renameTo === undefined ? ref : ref.withRenameTo(renameTo);
  }

  public resolvedTarget(name: string): Computable<ResolvedNode> {
    let node = this.nodes.get(name);
    if (node === undefined) {
      node = Computable.detached(() =>
        this.answer(name).then((answer): ResolvedNode => {
          if (answer instanceof ResolvedNode) {
            return answer;
          }
          const content = { key: `test ${name}`, files: () => Computable.resolve(answer) };
          return answer instanceof PackageFileSet
            ? new ResolvedNode(content, answer.packageName, answer.version, answer.dependencies, answer.origin)
            : new ResolvedNode({ ...content, plain: true }, name, undefined, [], answer.origin);
        })
      );
      this.nodes.set(name, node);
    }
    return node;
  }

  /** Get what the target `name` is. */
  protected abstract answer(name: string): Computable<FileSet | ResolvedNode>;
}

/* Repository double: answers each name with one file, `<name>/data.txt`, and
 * records the name in batchCalls. */
class TestRepo extends TestTargets {
  private readonly cache = new Map<string, FileSet>();

  constructor(private readonly label: string = "repo") {
    super();
  }

  public getPublishRef(name: Name): RepositoryPublishRef {
    throw new Error(`test_repo is not a publish destination ('${name.toDisplayString()}')`);
  }

  protected answer(name: string): Computable<FileSet> {
    batchCalls.push({ repo: this.label, name });
    return Computable.resolve(this.filesFor(name));
  }

  private filesFor(name: string): FileSet {
    let files = this.cache.get(name);
    if (!files) {
      files = new FileSet(new Map([[`${name}/data.txt`, MemoryFile.from(name)]]));
      this.cache.set(name, files);
    }
    return files;
  }
}
registerRepositoryProvider("test_repo", context => Computable.resolve(new TestRepo(context.name)));

/* Repository double named as an S3 bucket is: its first part a bucket, a namespace alone, the
 * target holding `v3/model.bin` where more of the name follows. */
class TestBucketRepo extends TestRepo {
  public override getPrefixMatches(name: Name): INamespaceMatch[] {
    const literal = name.getLiteralPrefix();
    const end = literal.search(/[:/]/);
    return end === -1
      ? [matchAt(name, literal.length, new IncompleteRef(this, literal))]
      : [matchAt(name, end, new TargetRef(this, literal.substring(0, end)))];
  }

  protected override answer(): Computable<FileSet> {
    return Computable.resolve(new FileSet(new Map([["v3/model.bin", MemoryFile.from("model")]])));
  }
}
registerRepositoryProvider("test_bucket_repo", context => Computable.resolve(new TestBucketRepo(context.name)));

/* Repository double that answers every name with one secret file, `key`. */
class TestSecretRepo extends TestRepo {
  protected override answer(name: string): Computable<FileSet> {
    return Computable.resolve(new FileSet(new Map([["key", new SecretFile(`vault:${name}`, `${name}:1`, Buffer.from("hidden"))]])));
  }
}
registerRepositoryProvider("test_secret_repo", context => Computable.resolve(new TestSecretRepo(context.name)));

/* Repository double that defers its fetch: it answers each name with the node
 * of a package named for the repository and the name, at the version `1`, and
 * records the name in batchCalls only when its files are fetched. */
class TestDeferringRepo extends TestTargets {
  constructor(private readonly label: string) {
    super();
  }

  public getPublishRef(name: Name): RepositoryPublishRef {
    throw new Error(`test_deferring_repo is not a publish destination ('${name.toDisplayString()}')`);
  }

  /* Each answer is one file, named for the repository and the name. */
  protected answer(name: string): Computable<ResolvedNode> {
    const pkg = `${this.label}/${name}`;
    const files = (): Computable<FileSet> => {
      batchCalls.push({ repo: this.label, name });
      return Computable.resolve(new PackageFileSet(new Map([[`${pkg}.txt`, MemoryFile.from(name)]]), pkg, "1"));
    };
    return Computable.resolve(new ResolvedNode({ key: `deferred ${pkg}`, files }, pkg, "1"));
  }
}
registerRepositoryProvider("test_deferring_repo", context => Computable.resolve(new TestDeferringRepo(context.name)));

/* Answers each name with a runnable rather than plain files, so the launch-bound accessors
 * (getRunnableProperty / getGlobalRunnable / the run verb's materialize) can be
 * driven against a repository reference — what they ask FOR is recorded in
 * batchCalls by the base class. */
class TestToolRepo extends TestRepo {
  protected override answer(name: string): Computable<FileSet> {
    return super.answer(name).then(files => RunnableFileSet.forEntry(files, [...files].map(([file]) => file)[0]));
  }
}
registerRepositoryProvider("test_tool_repo", context => Computable.resolve(new TestToolRepo(context.name)));

/* A reader, whose references resolve jointly: a written name is the package
 * at 1.0.0, or `name:version`; what each version requires is what
 * `readerRequirements` holds for `name@version`, nothing where it holds
 * nothing. A package is one file; under `run` a version is a `test_version`
 * target, a program. */
const REGISTRY_FORMAT: PackageFormat<SemverVersion, SemverConstraint> = {
  ...SEMVER,
  name: "test",
  resolutionTag: "buildcontexttest:resolve:1",
  providedMismatch: "tolerate",
  splitReference: (name: Name) => {
    const written = name.toBaseString();
    const colon = written.lastIndexOf(":");
    const named = colon === -1 ? written : written.substring(0, colon);
    /* `name/variant` names a variant, as a Maven classifier is written. */
    const slash = named.startsWith("@") ? -1 : named.indexOf("/");
    const identity = slash === -1 ? { name: named } : { name: named.substring(0, slash), variant: named.substring(slash + 1) };
    return { ...identity, versionConstraint: colon === -1 ? "1.0.0" : written.substring(colon + 1) };
  },
  validateRequirement: () => undefined,
  parsePublishCoordinate: () => {
    throw new Error("not used");
  },
  readContentPackage: () => {
    throw new Error("not used");
  },
};
const readerRequirements = new Map<string, Requirement[]>();
/* Every `<pkg>@<version>` whose requirements a TestReader says are its complete list. */
const completeLists = new Set<string>();
/* Every `<pkg>@<version> <usage>` a TestReader was asked the requirements of. */
const requirementsAsked: string[] = [];
class TestReader implements Namespace, RepositoryReader<SemverVersion, SemverConstraint> {
  public readonly format = REGISTRY_FORMAT;

  constructor(
    public readonly identity: string,
    public readonly operation: string,
    public readonly name: string,
    /** The context of its declaration, which its versions are resolved as targets in under `run`. */
    protected readonly context?: TargetContext
  ) {}

  public getPrefixMatches(name: Name): INamespaceMatch[] {
    /* The reference vended consumes the whole name. */
    return [{ name: "", retainedPrefix: "", rest: Name.fromLiteral(""), ref: this.lookup(name) }];
  }

  public lookup(name: Name): ResolvableRef | IncompleteRef {
    return vendPackageRef(this, this.format, name);
  }

  /** Get the target a version is under `run`: a `test_version` of no properties, whose `run` rule makes the program of its `data.txt`. */
  public getTarget(name: string): SyntheticTarget | undefined {
    return this.operation === "run" ? { type: "test_version", name: `${this.name}:${name}`, properties: {} } : undefined;
  }

  public getPublishRef(name: Name): never {
    throw new Error(`test_reader is not a publish destination ('${name.toDisplayString()}')`);
  }

  public environmentKey(usage?: string): Computable<string> {
    return Computable.resolve(`test-env ${usage ?? ""}`);
  }

  /** Answer what `readerRequirements` holds for the package for `usage`
   * (`<pkg>@<version> <usage>`), else for any. */
  public getRequirements(pkg: string, version: SemverVersion, usage?: string): Computable<Requirement[]> {
    const key = `${pkg}@${versionToString(version)}`;
    requirementsAsked.push(`${key} ${usage}`);
    return Computable.resolve(readerRequirements.get(`${key} ${usage}`) ?? readerRequirements.get(key) ?? []);
  }

  public fetch(pkg: string, version: SemverVersion): Computable<PackageFileSet> {
    return Computable.resolve(new PackageFileSet(new Map([[`${pkg}/data.txt`, MemoryFile.from(pkg)]]), pkg, versionToString(version)));
  }

  /** @return true if `completeLists` holds `<pkg>@<version>`, otherwise false. */
  public listsEveryRequirement(pkg: string, version: SemverVersion): Computable<boolean> {
    return Computable.resolve(completeLists.has(`${pkg}@${versionToString(version)}`));
  }

  /** Resolve a version under `doc` to one page for the version, and refuse it
   * under `sources`; under `run`, to its target; under any other operation, to itself. */
  public resolve(selection: ResolvedNode): Computable<ResolvedNode> {
    const { operation } = this;
    const { packageName: pkg, version } = selection;
    if (operation === "doc") {
      const page = new FileSet(new Map([[`${pkg}/index.html`, MemoryFile.from(`doc of ${pkg}@${version}`)]]));
      return Computable.resolve(
        new ResolvedNode({ key: `doc ${selection.content.key}`, plain: true, files: () => Computable.resolve(page) }, pkg, version)
      );
    }
    if (operation === "sources") {
      return Computable.reject(publishesNothingFor(this, pkg, operation));
    }
    return this.context === undefined ? Computable.resolve(selection) : this.context.resolveVersionTarget(this, selection);
  }

  /** Answer a variant with one file naming it. */
  public fetchVariant(pkg: string, version: SemverVersion, variant: string): Computable<FileSet> {
    return Computable.resolve(
      new FileSet(new Map([[`${pkg}-${variant}.txt`, MemoryFile.from(`${pkg}@${versionToString(version)}`)]]))
    );
  }
}
/* A fresh identity per instance: a resolution is memoized by it through the
 * cache, and each test's model is a fresh reader. */
let readers = 0;
/* Core's catalog, under a type of its own here. */
testRepos.push({ ...catalogRepositoryRegistration, type: "test_catalog" });
registerRepositoryProvider("test_reader", context =>
  Computable.resolve(new TestReader(`${context.name}#${++readers}`, context.operation, context.name, context))
);
/* A test reader's version under `run`: the program of its `data.txt`, its closure inside it. */
testRules.push(
  defineRule({
    type: "test_version",
    properties: { [BUILD_OPERATION]: "run" },
    requirements: context => ({
      run: { pkg: context.getPackageSelf(BUILD_OVERRIDE) },
      permissive: true,
    }),
    evaluateMaterialized: (_context, { pkg }) => {
      const built = pkg.find((source): source is PackageFileSet => source instanceof PackageFileSet)!;
      return RunnableFileSet.forEntry(built, `${built.packageName}/data.txt`, [], new HostLink("node", process.execPath));
    },
  })
);

/* A reader shaped as a Go module proxy: a version is its sources under
 * `sources`, and under any other operation a `test_module` built from them. */
class TestSourcesReader extends TestReader {
  public override getTarget(name: string): SyntheticTarget | undefined {
    return this.operation === "sources" ? undefined : { type: "test_module", name: `${this.name}:${name}`, properties: {} };
  }

  public override resolve(selection: ResolvedNode): Computable<ResolvedNode> {
    return this.context!.resolveVersionTarget(this, selection);
  }
}
/* A `test_module` under `build`: `built.txt`, naming each package of its
 * sources' closure at the version it compiles against. */
testRules.push(
  defineRule({
    type: "test_module",
    properties: { [BUILD_OPERATION]: "build" },
    requirements: context => ({ build: { module: context.getPackageSelf(SOURCES_OVERRIDE) }, result: "files" }),
    evaluateMaterialized: (_context, { module }) => {
      const roots = module.filter((source): source is PackageFileSet => source instanceof PackageFileSet);
      const closure = reachablePackages(roots).map(pkg => `${pkg.packageName}@${pkg.version}`);
      return new FileSet(new Map([["built.txt", MemoryFile.from(closure.sort().join(" "))]]));
    },
  })
);
registerRepositoryProvider("test_sources_reader", context =>
  Computable.resolve(new TestSourcesReader(`${context.name}#${++readers}`, context.operation, context.name, context))
);

/* A reader whose references must state a version, as npm's must: a name with
 * none is not yet a complete reference. */
const VERSIONED_FORMAT: PackageFormat<SemverVersion, SemverConstraint> = {
  ...REGISTRY_FORMAT,
  name: "versioned",
  resolutionTag: "buildcontexttest:versioned:1",
  splitReference: (name: Name) => {
    const written = name.toBaseString();
    const colon = written.lastIndexOf(":");
    return colon === -1
      ? { name: written, versionConstraint: undefined }
      : { name: written.substring(0, colon), versionConstraint: written.substring(colon + 1) };
  },
  validateRequirement: requirement => {
    if (requirement.versionConstraint === undefined) {
      throw new Error(`'${requirement.name}' states no version`);
    }
  },
};
class TestVersionedReader extends TestReader {
  public override readonly format = VERSIONED_FORMAT;

  public override lookup(name: Name): ResolvableRef | IncompleteRef {
    return vendPackageRef(this, VERSIONED_FORMAT, name);
  }
}
registerRepositoryProvider("test_versioned_reader", context =>
  Computable.resolve(new TestVersionedReader(`${context.name}#${++readers}`, context.operation, context.name, context))
);
/** List each child of `expanded` by name, with the names of its files. */
function childFiles(expanded: IExpanded): Array<[string, string[]]> {
  return expanded.children.map(({ name, sources }) => [
    name,
    sources.flatMap(source => [...(source as FileSet)].map(([file]) => file)).sort(),
  ]);
}

/* A reader of one identity in every configuration, as npm's, named by its URL, is. */
registerRepositoryProvider("test_url_reader", context =>
  Computable.resolve(new TestReader(`url:${context.name}`, context.operation, context.name, context))
);

/** A repository answering every name with the package of that name, marked as
 * its answer, and a bare scope with the namespace of it — a stand-in for
 * `fabr_home`. */
class TestNamespaceRepo extends TestTargets {
  constructor(private readonly operation: string = "build") {
    super();
  }

  public override lookup(name: Name): TargetRef | IncompleteRef {
    const literal = name.toUnmaskedString();
    return /^@[^/:]+$/.test(literal) ? new IncompleteRef(this, literal) : super.lookup(name);
  }

  public getPublishRef(name: Name): RepositoryPublishRef {
    throw new Error(`not a publish destination: ${name.toDisplayString()}`);
  }

  protected answer(name: string): Computable<FileSet> {
    return Computable.resolve(new PackageFileSet(new Map([["from-fallback", MemoryFile.from("")]]), name, "1.0.0"));
  }

  /** Get a scope's packages, `tool` and `other`, as `fabr_home` lists them: under any operation. */
  public children(within: string): Computable<Map<string, Reference>> {
    return Computable.resolve(
      new Map(["tool", "other"].map((child): [string, Reference] => [child, new TargetRef(this, `${within}/${child}`)]))
    );
  }
}
registerRepositoryProvider("test_ns_repo", context => Computable.resolve(new TestNamespaceRepo(context.operation)));
/* A repository whose provider fails. */
registerRepositoryProvider("test_broken_repo", () => Computable.reject(new FabrError("the repository is broken")));

/* Every member any destination has been asked to package, in call order — the
 * probe behind the "packages only what is named" test. */
const packagedMembers: string[] = [];
/* The content each member was handed to the writer as. */
const packagedContent: FileSet[] = [];
/* The targets each packaging was told the release publishes, by name. */
const packagedTargets: Array<ReadonlyMap<string, readonly RepositoryPublishRef[]>> = [];

/* The variant sets each packaging was given. */
const packagedSets: Array<{ member: string; sets: readonly PublishedVariantSet[] | undefined }> = [];

/* Publish-capable repository double: vends publish refs — a package's
 * `name:version`, or a directory's path ending in `/` — and packages each
 * member's content verbatim plus a `manifest.txt` naming its address — for
 * exercising the sync rules. */
class TestPubRepo extends TestRepo implements RepositoryWriter {
  public override getPublishRef(name: Name): RepositoryPublishRef {
    const written = name.toBaseString();
    if (written.endsWith("/")) {
      return new RepositoryPublishRef(this, { name: written });
    }
    const colon = written.lastIndexOf(":");
    return new PackagePublishRef(this, { name: written.substring(0, colon), version: written.substring(colon + 1) });
  }

  public package(
    member: PublishMember,
    _release: readonly RepositoryPublishRef[],
    targets: ReadonlyMap<string, readonly RepositoryPublishRef[]>
  ): Computable<PublishableFileSet> {
    packagedTargets.push(targets);
    packagedSets.push({ member: member.destination.toString(), sets: member.variantSets });
    packagedMembers.push(member.destination.toString());
    packagedContent.push(member.content);
    return Computable.resolve(
      new PublishableFileSet(
        FileSet.unionAll(member.content, new FileSet(new Map([["manifest.txt", MemoryFile.from(member.destination.toString())]]))),
        member.destination
      )
    );
  }

  public publish(): Computable<PublishStatus> {
    return Computable.resolve<PublishStatus>("published");
  }

  /* A variant is published as a package of its own name in place of the set's, at the entry's version. */
  public variantRef(destination: RepositoryPublishRef, set: string, variant: string): RepositoryPublishRef {
    if (destination.name !== set) {
      throw new FabrError(`'${destination.toString()}' must name the set it publishes, ${set}`);
    }
    return new PackagePublishRef(
      this,
      { name: variant, version: (destination as PackagePublishRef).version },
      destination.repositoryName
    );
  }

  /* A member whose name starts `attached` has a `-doc` member beside it, built under `doc`. */
  public attachments(destination: RepositoryPublishRef): PublishAttachment[] {
    return destination.name.startsWith("attached") && !destination.name.endsWith("-doc")
      ? [
          {
            destination: new PackagePublishRef(
              this,
              { name: `${destination.name}-doc`, version: (destination as PackagePublishRef).version },
              destination.repositoryName
            ),
            operation: "doc",
          },
        ]
      : [];
  }
}
registerRepositoryProvider("test_pub", () => Computable.resolve(new TestPubRepo()));

/* What each member repository was made with, as its provider saw it. */
const madeMembers: Array<{ name: string; url?: string; credential?: Credential; flavour?: string }> = [];
/* A credential that signs nothing, compared by identity. */
const MEMBER_CREDENTIAL: Credential = { authorize: () => Computable.resolve(new Map()) };
registerRepositoryProvider("test_member", (context, url, credential) =>
  context.getProperty("flavour").then(flavour => {
    madeMembers.push({
      name: context.name,
      url: url?.toUnmaskedString(),
      credential,
      flavour: flavour?.toString().toUnmaskedString(),
    });
    return new TestRepo("member");
  })
);
/* A namespace holding a repository of the type `memberType` as `m`, made as the namespace is made, and as `n` a namespace like this one. */
class TestAccountRepo extends DefaultNamespace {
  constructor(public readonly member: Computable<Namespace>) {
    super();
  }

  protected lookup(first: string): Computable<NamespaceRef> {
    return (first === "n" ? Computable.resolve<Namespace>(new TestAccountRepo(this.member)) : this.member).then(
      made => new NamespaceRef(made, first)
    );
  }
}
const accountProvider =
  (memberType: string): RepositoryProvider =>
  context =>
    Computable.resolve<Namespace>(
      new TestAccountRepo(
        context.makeRepository(memberType, {
          name: "m",
          properties: { flavour: "blue" },
          url: SecureString.of("https://m.example"),
          credential: MEMBER_CREDENTIAL,
        })
      )
    );
registerRepositoryProvider("test_account", accountProvider("test_member"));
registerRepositoryProvider("test_account_of_nothing", accountProvider("no_such_type"));
/* The real sync repository type, exercised against the double — with the
 * generic files rule, which serves every target under `files`. */
testRepos.push({ type: "sync", ...syncRepository });
testRepos.push({ type: "variants", ...variantsRepository });
testRules.push(defaultFilesRule);

/* A rule gathering two properties and a global through ONE collection point:
 * all of their references must land in a single joint resolution batch */
testRules.push(
  defineRule({
    type: "test_joint",
    properties: {},
    requirements: context =>
      Computable.resolve({
        build: {
          adeps: context.getPackageProperty("adeps"),
          bdeps: context.getPackageProperty("bdeps"),
          globalSrc: context.getGlobalFileProperty("JOINT_GLOBAL"),
        },
      }),
    evaluateResolved: (_context, requirements) =>
      requirements.materializeAll().then(({ adeps, bdeps, globalSrc }) => {
        lastDeps = FileSet.unionAll(...adeps, ...bdeps, ...globalSrc);
        return Computable.resolve(EMPTY_FILESET);
      }),
  })
);

/* A leaf build step and a rule that yields it as a build action, for
 * exercising the boundary caching. The step counts its executions so a
 * cache hit (no run) is observable. */
let leafRuns = 0;
const TEST_LEAF_STEP: IBuildActionDefinition = {
  id: "test:leaf",
  version: 1,
  run: action => {
    leafRuns++;
    return Computable.resolve({ result: new FileSet(new Map([["out.txt", MemoryFile.from(action.config.data as string)]])) });
  },
};
registerRule("test_parent", {}, context =>
  context
    .getRequiredString("content")
    .then(content => new BuildAction(TEST_LEAF_STEP, {}, { data: content.toUnmaskedString() }, { label: "leaf" }))
);

/* An internal type built only as a sub-target: it reads its input through the
 * same context accessors as any target (unaware it is anonymous) and yields
 * the leaf action. */
registerRule("test_sub", {}, context =>
  context
    .getRequiredString("data")
    .then(data => new BuildAction(TEST_LEAF_STEP, {}, { data: data.toUnmaskedString() }, { label: "sub" }))
);
/* A rule that composes the sub-target: builds it, then wraps its output —
 * the wrap runs in resolution (every evaluation), reconstructing shape on the
 * cache-hit path too. */
let wrapRuns = 0;
registerRule("test_composer", {}, context =>
  context.getRequiredString("content").then(content =>
    context.subTarget("test_sub", { data: content }, { label: "sub" }).then(output => {
      wrapRuns++;
      return output.withStep({ kind: "composed-marker" });
    })
  )
);

/* A composer that supplies an EMPTY input bag, so every property the sub-target
 * reads must come from its type's declared defaults. */
registerRule("test_default_composer", {}, context => context.subTarget("test_sub", {}, { label: "sub" }));

/* A composer that hands its sub-target a REWRITE as already-substituted Names —
 * the form a rule computing exact pairs produces (js_compile's `assets`). */
registerRule("test_rw_composer", {}, context =>
  context.subTarget(
    "test_rw",
    {
      out: [
        Name.fromLiteral("a.entry.js").withRenameTo(Name.fromLiteral("one.js")),
        Name.fromLiteral("b.entry.js").withRenameTo(Name.fromLiteral("two.js")),
      ],
    },
    { label: "sub" }
  )
);

/* A composer that hands its sub-target the MAP it read, as it read it. */
registerRule("test_map_composer", {}, context =>
  context.getMap("defines").then(defines => context.subTarget("test_map", { defines }, { label: "sub" }))
);

/* A sub-target that resolves its COMMAND against sources of its own, and a
 * composer that hands it the command as it read it. */
let lastCommand: Array<Array<{ args: string[]; stdout?: string }>> | undefined;
registerRule("test_cmd", {}, context =>
  context
    .getCommandProperty(
      "run",
      new FileSet(
        new Map([
          ["a.txt", MemoryFile.from("a")],
          ["b.txt", MemoryFile.from("b")],
          ["c.md", MemoryFile.from("c")],
        ])
      )
    )
    .then(pipelines => {
      lastCommand = pipelines.map(stages =>
        stages.map(stage => ({ args: stage.args.map(arg => arg.toUnmaskedString()), stdout: stage.stdout?.toUnmaskedString() }))
      );
      return EMPTY_FILESET;
    })
);
registerRule("test_cmd_composer", {}, context =>
  context.getCommand("run").then(run => context.subTarget("test_cmd", { run }, { label: "sub" }))
);

/* A composer that builds a sub-target whose type has a rule but NO targetdef —
 * used to assert subTarget rejects a type missing from the build vocabulary. */
registerRule("test_orphan_sub", {}, context =>
  context.getRequiredString("data").then(data => new BuildAction(TEST_LEAF_STEP, {}, { data }, { label: "orphan" }))
);
registerRule("test_orphan_composer", {}, context =>
  context.getRequiredString("content").then(content => context.subTarget("test_orphan_sub", { data: content }, { label: "sub" }))
);

/* A step with **discoverable deps**: it is given the whole `headers` package
 * but reads only the files its source names, and reports those as a selection
 * — so the framework keys it on that selection rather than on everything it
 * could have read. The package is module state so a test can change a header
 * between builds under an unchanged source. */
let compileRuns = 0;
let testHeaders = new PackageFileSet(new Map(), "headers", "1.0.0");
const TEST_COMPILE_STEP: IBuildActionDefinition = {
  id: "test:compile",
  version: 1,
  run: action => {
    compileRuns++;
    const pkg = (action.discoverable!.headers as PackageFileSet[])[0];
    const included = (action.config.includes as string).split(",").filter(name => pkg.getFile(name) !== undefined);
    /* The output IS what it read, so reusing the wrong entry shows up as
     * content rather than only as a missing run. */
    return Computable.forAll(
      included.map(name =>
        pkg
          .getFile(name)!
          .readString()
          .then(text => `${name}=${text}`)
      ),
      (...lines: string[]) => ({
        result: new FileSet(new Map([["out.o", MemoryFile.from(lines.sort().join("\n"))]])),
        /* Each read stated as the path that found it: the `headers` edge of the
         * input's own members, then the file. */
        discoveredDeps: new Map([["headers", included.map(name => ["headers", name])]]) as DiscoveredDeps,
      })
    );
  },
};
registerRule("test_compile", {}, context =>
  context
    .getRequiredString("includes")
    .then(
      includes =>
        new BuildAction(TEST_COMPILE_STEP, {}, { includes: includes.toUnmaskedString() }, { discoverable: { headers: [testHeaders] } })
    )
);

/* Reports the wildcard members (keys the schema never named) its target
 * declares, so a test can observe which of them a configuration admits. */
let lastMemberKeys: string[] | undefined;
registerRule("test_members", {}, context =>
  context.getWildcardProperties().then(members => {
    lastMemberKeys = members.map(member => member.key.toUnmaskedString());
    return EMPTY_FILESET;
  })
);

/* Read a GLOBAL on the target's behalf — `TOOL` as files, built as a rule
 * builds a tool it reads, or `MODE` as a string where the target sets `mode`
 * — after an asynchronous step where it sets `wait`. By then the target's own
 * evaluation is in the target cache, which is what a request re-entering it
 * finds. */
registerRule("test_reads_global", {}, context =>
  Computable.forAll([context.getString("wait"), context.getString("mode")], (wait, mode) =>
    (wait ? Computable.from<void>(resolve => setTimeout(resolve, 5)) : Computable.resolve(undefined))
      .then((): Computable<unknown> =>
        mode
          ? context.getGlobalString("MODE")
          : context.getGlobalFileProperty("TOOL").then(sources => materializeTargets(context, sources))
      )
      .then(() => EMPTY_FILESET)
  )
);

/* Records who its task says required it. */
let lastRequiredBy: string[] = [];
registerRule("test_records_requirer", {}, context => {
  const task = context.taskDescription();
  lastRequiredBy = task.kind === "target-build" ? task.requiredBy.map(declName) : [];
  return Computable.resolve(EMPTY_FILESET);
});

/* Records the names its task gives it as a target of a rule's block. */
let lastSubtargetNames: readonly string[] | undefined;
registerRule("test_records_names", {}, context => {
  const task = context.taskDescription();
  lastSubtargetNames = task.kind === "target-build" ? task.subtargetNames : undefined;
  return Computable.resolve(EMPTY_FILESET);
});

const testContributions: PluginContribution[] = [{ rules: testRules, repositories: testRepos }];

/** Get the cycle `err` reports: unwrapped from the target boundaries around it, and read as the report reads it. */
function circularOf(err: unknown): CircularDependencyError {
  let cause = err;
  while (cause instanceof DependencyFailedError || cause instanceof ReferenceFailedError || cause instanceof MultiError) {
    cause = cause instanceof MultiError ? cause.errors[0] : cause.cause;
  }
  expect(cause, cause instanceof Error ? cause.message : String(cause)).to.be.instanceOf(CycleError);
  const circular = cycleErrorOf((cause as CycleError).labels);
  return (circular instanceof DependencyFailedError ? circular.cause : circular) as CircularDependencyError;
}

/** Await `outcome`, or yield `otherwise` if it has not settled within two
 * seconds — so a build that never settles fails its test rather than hanging
 * the suite. */
function settledOr<T>(outcome: Promise<T>, otherwise: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const expiry = new Promise<T>(resolve => {
    timer = setTimeout(() => resolve(otherwise), 2000);
  });
  return Promise.race([outcome, expiry]).finally(() => clearTimeout(timer));
}

async function testGetProperty(input: string, prop: string, constraints?: Record<string, string>): Promise<string[]> {
  const errors: string[] = [];
  const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
  const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
  if (errors.length !== 0) {
    throw new Error("Parse error:\n" + errors.join("\n"));
  }

  const context = model.getConfig(Constraints.of(constraints ?? {}), execution);
  const result = await internal(context).getProperty(prop);
  return result.getValues().map(value => value.toUnmaskedString());
}

describe("BuildContext", () => {
  it("describes a target as its rule would build it: its identity, the operations it has rules for, the targets it requires", async () => {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input = "MODE = m;\ntargetdef test_carrier { deps = PACKAGES; }\ntest_carrier lib { }\ntest_carrier app { deps = lib; }\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);
    const described = await model
      .getConfig(Constraints.of({ [BUILD_OPERATION]: "build" }), execution)
      .describe(writtenOnCommandLine("app"));
    const file = await described!.get(DESCRIPTION_FILE);
    const text = (await file!.getBuffer()).toString("utf8");
    expect(JSON.parse(text)).to.deep.equal({
      target: {
        id: { uri: "fabr:app" },
        displayName: "app",
        baseDirectory: "./",
        tags: ["library"],
        languageIds: ["x"],
        dependencies: [{ uri: "fabr:lib" }],
        capabilities: { canCompile: true, canTest: false, canRun: false, canDebug: false },
        dataKind: "x",
        data: { a: 1 },
      },
      /* `lib`'s files are no project file of `app`'s. */
      sources: [],
      roots: [],
    });
  });

  it("reads a description back only where it is one", () => {
    const description = {
      target: {
        id: { uri: "fabr:app" },
        displayName: "app",
        tags: [],
        languageIds: [],
        dependencies: [],
        capabilities: { canCompile: true, canTest: false, canRun: false, canDebug: false },
      },
      sources: [{ uri: "./a.ts", kind: 1, generated: false }],
      roots: ["./"],
    };
    expect(toDescription(description)).to.deep.equal(description);
    expect(() => toDescription({ ...description, target: { ...description.target, tags: "library" } })).to.throw(/BSP build target/);
    expect(() => toDescription({ ...description, sources: [{ uri: "./a.ts" }] })).to.throw(/BSP source items/);
  });

  it("describes every target of the project under each of its operations, each settling on its own, its description in the tree pool", async () => {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input =
      "MODE = m;\ntargetdef test_carrier { deps = PACKAGES; }\ntargetdef test_program { deps = PACKAGES; }\n" +
      "test_carrier lib { }\ntest_carrier app { deps = lib; }\ntest_program tool { deps = lib; }\n";
    /* The project's files are read through the run's source tree. */
    const tree = new FileSet(new Map());
    const run = new ExecutionContext(new BuildCache(cacheRoot, testLog), testLog, tree, new FileSet(new Map()));
    const model = toBuildModel([parseBuildString(tree, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);
    const describing = describeOperation(
      model,
      operation => model.getConfig(Constraints.of({ [BUILD_OPERATION]: operation }), run),
      name => writtenOnCommandLine(name),
      run
    );
    expect(describing.targets.map(({ name, operation }) => ({ name, operation }))).to.deep.equal([
      { name: "lib", operation: "build" },
      { name: "app", operation: "build" },
      { name: "tool", operation: "run" },
    ]);
    await describing.settled;
    const app = await describing.targets[1].described;
    expect(app?.description.target.dependencies).to.deep.equal([{ uri: "fabr:lib" }]);
    expect(fs.existsSync(path.join(app!.directory, DESCRIPTION_FILE))).to.equal(true);
    const tool = await describing.targets[2].described;
    expect(tool?.description.target.tags).to.deep.equal(["application"]);
    expect(tool?.description.target.capabilities).to.deep.equal({ canCompile: false, canTest: false, canRun: true, canDebug: false });
  });

  it("describes a target whose versions conflict as the resolution selected them, where its build refuses them", async () => {
    readerRequirements.set("cx-raiser@1.0.0", [{ name: "cx", versionConstraint: "^2.0.0" }]);
    try {
      const errors: string[] = [];
      const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
      const input =
        "MODE = m;\ntargetdef test_reader { }\ntest_reader @reg { }\ntargetdef test_carrier { deps = PACKAGES; }\n" +
        "test_carrier app { deps = @reg:cx:^1.0.0 @reg:cx-raiser:^1.0.0; }\n";
      const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
      expect(errors).to.deep.equal([]);
      const config = model.getConfig(Constraints.of({ [BUILD_OPERATION]: "build" }), execution);
      const refused = await config.materialize(writtenOnCommandLine("app")).then(
        () => undefined,
        (err: unknown) => err
      );
      expect(refused).to.be.instanceOf(Error);
      const described = await config.describe(writtenOnCommandLine("app"));
      expect(described?.getFile(DESCRIPTION_FILE)).to.not.equal(undefined);
    } finally {
      readerRequirements.delete("cx-raiser@1.0.0");
    }
  });

  it("reads no further below a complete list for a target whose resolution is intransitive", async () => {
    readerRequirements.set("pa@1.0.0", [{ name: "pb", versionConstraint: "^1.0.0" }]);
    readerRequirements.set("pb@1.0.0", [{ name: "pc", versionConstraint: "^1.0.0" }]);
    completeLists.add("pa@1.0.0");
    try {
      const errors: string[] = [];
      const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
      const input =
        "MODE = m;\ntargetdef test_reader { }\ntest_reader @reg { }\ntargetdef test_carrier { deps = PACKAGES; }\n" +
        "targetdef test_intransitive { deps = PACKAGES; }\ntest_carrier transitive { deps = @reg:pa:1.0.0; }\n" +
        "test_intransitive intransitive { deps = @reg:pa:1.0.0; }\n";
      const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
      expect(errors).to.deep.equal([]);
      const config = model.getConfig(Constraints.of({ [BUILD_OPERATION]: "build" }), execution);
      const closure = async (name: string): Promise<string[]> => {
        const [built] = await config.materialize(writtenOnCommandLine(name));
        return reachablePackages([built as FileSet])
          .map(pkg => `${pkg.packageName}@${pkg.version}`)
          .sort();
      };
      expect(await closure("transitive")).to.deep.equal(["pa@1.0.0", "pb@1.0.0", "pc@1.0.0", "transitive@undefined"]);
      expect(await closure("intransitive")).to.deep.equal(["intransitive@undefined", "pa@1.0.0", "pb@1.0.0"]);
    } finally {
      readerRequirements.delete("pa@1.0.0");
      readerRequirements.delete("pb@1.0.0");
      completeLists.clear();
    }
  });

  it("ships the version a collection forces in place of the one a catalog member it uses was bound to", async () => {
    readerRequirements.set("ca@1.0.0", [{ name: "cs", versionConstraint: "^1.1.0" }]);
    try {
      const errors: string[] = [];
      const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
      const input =
        "MODE = m;\ntargetdef test_reader { }\ntest_reader @reg { }\ntargetdef test_catalog { deps = PACKAGES; }\n" +
        "test_catalog @fcat { deps = @reg:ca:1.0.0; }\ntargetdef test_carrier { deps = PACKAGES; }\n" +
        "test_carrier forcing { deps = @fcat:ca @reg:cs:1.0.0!; }\n";
      const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
      expect(errors).to.deep.equal([]);
      const [built] = await model
        .getConfig(Constraints.of({ [BUILD_OPERATION]: "build" }), execution)
        .materialize(writtenOnCommandLine("forcing"));
      expect(
        reachablePackages([built as FileSet])
          .map(pkg => `${pkg.packageName}@${pkg.version}`)
          .sort()
      ).to.deep.equal(["ca@1.0.0", "cs@1.0.0", "forcing@undefined"]);
    } finally {
      readerRequirements.delete("ca@1.0.0");
    }
  });

  it("reads a package's files as its build, whatever versions its own collection sanctioned", async () => {
    readerRequirements.set("fa@1.0.0", [{ name: "fc", versionConstraint: "^1.0.0" }]);
    readerRequirements.set("fb@1.0.0", [{ name: "fc", versionConstraint: "^2.0.0" }]);
    try {
      const errors: string[] = [];
      const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
      const input =
        "MODE = m;\ntargetdef test_reader { }\ntest_reader @reg { }\ntargetdef test_carrier { deps = PACKAGES; }\n" +
        "test_carrier forked { deps = @reg:fa:1.0.0 @reg:fb:1.0.0 @reg:fc:1.0.0? @reg:fc:2.0.0?; }\n";
      const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
      expect(errors).to.deep.equal([]);
      const files = await model.getConfig(FILES_OVERRIDE, execution).materialize(writtenOnCommandLine("forked"));
      expect(files.flatMap(set => [...(set as FileSet)].map(([name]) => name))).to.deep.equal(["mode.txt"]);
    } finally {
      readerRequirements.delete("fa@1.0.0");
      readerRequirements.delete("fb@1.0.0");
    }
  });

  it("resolves a collection holding a build once for configurations that differ in a key the build does not read", async () => {
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), "fabr-memo-builds-test-"));
    try {
      const run = new ExecutionContext(new BuildCache(root, testLog), testLog, EMPTY_FILESET, EMPTY_FILESET);
      const errors: string[] = [];
      const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
      const input =
        "MODE = m;\ntargetdef test_url_reader { }\ntest_url_reader @reg { }\n" +
        "targetdef test_carrier { deps = PACKAGES; }\ntargetdef test_holds { deps = PACKAGES; }\n" +
        "test_carrier lib { deps = @reg:util:^1.0.0; }\ntest_holds app { deps = lib @reg:dep:^1.0.0; }\n";
      const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
      expect(errors).to.deep.equal([]);
      const build = (unrelated: string): Promise<string[]> => {
        requirementsAsked.length = 0;
        return Promise.resolve(
          model
            .getConfig(Constraints.of({ [BUILD_OPERATION]: "build", UNRELATED: unrelated }), run)
            .materialize(writtenOnCommandLine("app"))
        ).then(() => requirementsAsked.filter(asked => asked.startsWith("dep@") || asked.startsWith("util@")).sort());
      };
      /* lib's own collection and app's, which resolves what lib carries, both ask for util. */
      expect(await build("one")).to.deep.equal(["dep@1.0.0 build", "util@1.0.0 build", "util@1.0.0 build"]);
      expect(await build("two")).to.deep.equal([]);
      /* The resolution read back names this configuration's build of lib. */
      expect(heldDeps.map(deps => (deps instanceof PackageFileSet ? deps.packageName : undefined)).sort()).to.deep.equal([
        "dep",
        "lib",
      ]);
    } finally {
      deleteTreeSync(root);
    }
  });

  it("Reads only the files in hand for loose files, so a target named there may depend on the reader", async () => {
    const source = new FileSet(new Map([["notes.txt", MemoryFile.from("notes")]]));
    const input =
      "targetdef test_loose_files { deps = PACKAGES; }\ntargetdef test_good { deps = PACKAGES; }\n" +
      "test_good support { deps = app; }\ntest_loose_files app { deps = support ./notes.txt; }\n";
    const model = toBuildModel([parseBuildString(source, "TEST.fabr", input, testLog)], testLog, testContributions);

    await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("app"));
    expect(lastDepSets.flatMap(set => [...set].map(([name]) => name))).to.deep.equal(["notes.txt"]);
  });

  it("Renames a built package a reference delivers ('mylib -> other')", async () => {
    /* The same `-> ` rule an external delivery goes through, applied where a
     * built package is referenced: nothing to project, so the rename is the
     * package's own identity — what a consumer mounts it as. */
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input =
      "targetdef test_good { deps = PACKAGES; }\n" +
      "targetdef test_package { }\n" +
      "test_package mylib { }\n" +
      "test_good a { deps = mylib -> renamedlib; }\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);

    await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("a"));
    const delivered = lastDepSets[0] as PackageFileSet;
    expect(delivered).to.be.instanceOf(PackageFileSet);
    expect(delivered.packageName).to.equal("renamedlib");
    /* Only the identity is the rename's — the content is the target's own, and
     * the target is still built and referred to under its declared name. */
    expect([...delivered].map(([name]) => name)).to.deep.equal(["index.js"]);
  });

  it("Rejects renaming a target that does not deliver a package", async () => {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input =
      "targetdef test_good { deps = PACKAGES; }\n" +
      "targetdef test_file { content = STRING; }\n" +
      "test_file plain { content = hello; }\n" +
      "test_good a { deps = plain -> renamed; }\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);

    try {
      await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("a"));
      expect.fail("expected target a to fail");
    } catch (err) {
      /* Never a silent no-op: a dropped rename is a mount under the wrong name,
       * which shows up far from the mistake. */
      expect(err).to.be.instanceOf(DependencyFailedError);
      const cause = (err as DependencyFailedError).cause;
      /* Intrinsic to a's own resolution (the referenced target built fine), so
       * it arrives unwrapped, naming the reference the rename was written on. */
      expect(cause.message).to.contain("'plain -> renamed' does not deliver a package");
    }
  });

  it("Wraps dependent target failures with their target chain", async () => {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input =
      "targetdef test_good { deps = PACKAGES; }\n" + "targetdef test_fail { }\n" + "test_fail b { }\n" + "test_good a { deps = b; }\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);

    try {
      await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("a"));
      expect.fail("expected target a to fail");
    } catch (err) {
      expect(err).to.be.instanceOf(DependencyFailedError);
      const outer = err as DependencyFailedError;
      expect(declName(outer.target)).to.equal("a");
      /* The failure crossed the written reference 'b' in a's deps: the hop
       * records the use site (value span, property, owning target) */
      expect(outer.cause).to.be.instanceOf(ReferenceFailedError);
      const hop = outer.cause as ReferenceFailedError;
      expect(hop.value.value.toUnmaskedString()).to.equal("b");
      expect(hop.property.name.toBaseString()).to.equal("deps");
      expect(hop.target && declName(hop.target)).to.equal("a");
      expect(hop.cause).to.be.instanceOf(DependencyFailedError);
      const inner = hop.cause as DependencyFailedError;
      expect(declName(inner.target)).to.equal("b");
      expect(inner.cause.message).to.equal("reasons");
    }
  });

  it("Reports a name that resolves to itself as a cycle at the reference that closed it", async () => {
    /* Name shadowing: 'base:*.ts' reads as a directory but a target of that
     * name takes precedence, so the target's srcs are its own output. The
     * cycle is one use site — the written reference, which is the mistake. */
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input = "targetdef test_good { deps = PACKAGES; }\ntest_good base { deps = base:*.ts; }\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);

    try {
      await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("base"));
      expect.fail("expected target base to fail");
    } catch (err) {
      const circular = circularOf(err);
      expect(circular.name).to.equal("base");
      expect(circular.message).to.equal("Circular dependency: 'base' depends on itself");
      expect(circular.cycle.map(site => site.value.value.toUnmaskedString())).to.deep.equal(["base:*.ts"]);
      expect(circular.cycle[0].property.name.toBaseString()).to.equal("deps");
      expect(circular.cycle[0].target && declName(circular.cycle[0].target!)).to.equal("base");
    }
  });

  it("Reports a cycle through several targets as the whole loop", async () => {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input = "targetdef test_good { deps = PACKAGES; }\ntest_good one { deps = two; }\ntest_good two { deps = one; }\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);

    try {
      await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("one"));
      expect.fail("expected target one to fail");
    } catch (err) {
      const circular = circularOf(err);
      expect(circular.name).to.equal("one");
      /* Closing reference first ('one', written in two's deps), back to the use
       * site that entered the cycle ('two', written in one's deps). */
      expect(
        circular.cycle.map(
          site =>
            `${site.target && declName(site.target)} ${site.property.name.toBaseString()} = ${site.value.value.toUnmaskedString()}`
        )
      ).to.deep.equal(["two deps = one", "one deps = two"]);
    }
  });

  it("Reports a cycle that closes through an operation hop, rather than overflowing", async () => {
    /* `one[build]` needs `two[run]`, whose rule's result is `two[build]` (the
     * js_package[run] shape), and two's own deps close back on one. The cycle
     * is named rather than recursing to a RangeError. */
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input =
      "targetdef test_good { deps = PACKAGES; }\n" +
      "test_good one { deps = two<BUILD_OPERATION=run>; }\n" +
      "test_good two { deps = one; }\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);

    try {
      await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("one"));
      expect.fail("expected target one to fail");
    } catch (err) {
      const circular = circularOf(err);
      /* The whole loop, both use sites: one's deps naming two under `run`, and
       * two's deps naming one back. */
      expect(
        circular.cycle.map(
          site =>
            `${site.target && declName(site.target)} ${site.property.name.toBaseString()} = ${site.value.value.toUnmaskedString()}`
        )
      ).to.deep.equal(["one deps = two<BUILD_OPERATION=run>", "two deps = one"]);
    }
  });

  describe("a cycle entered through something a target's rule reads", () => {
    /* The target reaches itself only through what its rule reads, never through
     * one of its own properties. The cycle must be found however the timing
     * falls, including a re-entry that arrives after the evaluation was cached
     * and joins it. */
    /* (Under `run`, test_good reaches itself under `build`, so the loops below
     * close in the build configuration: on `u`, by the global naming it.) */
    const DEFS = "targetdef test_reads_global { wait = STRING; mode = STRING; }\ntargetdef test_good { deps = PACKAGES; }\n";

    async function cycleOf(input: string, name: string, operation = "run"): Promise<CircularDependencyError> {
      const errors: string[] = [];
      const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
      const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", DEFS + input, logger)], logger, testContributions);
      expect(errors).to.deep.equal([]);
      const failure = await settledOr(
        Promise.resolve(
          model.getConfig(Constraints.of({ BUILD_OPERATION: operation }), execution).materialize(writtenOnCommandLine(name))
        ).then(
          () => new Error("built"),
          (err: Error) => err
        ),
        new Error("never settled")
      );
      /* Where several named targets are in the cycle each reports it, so one
       * of them is followed. */
      return circularOf(failure);
    }
    const sites = (circular: CircularDependencyError): string[] =>
      circular.cycle.map(
        site =>
          `${site.target ? declName(site.target) + " " : ""}${site.property.name.toBaseString()} = ${site.value.value.toUnmaskedString()}`
      );

    for (const wait of ["", " wait = yes;"]) {
      const timing = wait ? "after an asynchronous step" : "immediately";

      it(`names a FILES global that names the target reading it (${timing})`, async () => {
        const circular = await cycleOf(`TOOL = t;\ntest_reads_global t {${wait} }\n`, "t");
        expect(circular.name).to.equal("t");
        expect(sites(circular)).to.deep.equal(["TOOL = t"]);
      });

      it(`names a FILES global naming a target that depends on the one reading it (${timing})`, async () => {
        const circular = await cycleOf(`TOOL = u;\ntest_good u { deps = t; }\ntest_reads_global t {${wait} }\n`, "t");
        /* Read from `t`, the first of the cycle to be asked for: the closing
         * reference, then the one that led to it. */
        expect(circular.name).to.equal("t");
        expect(sites(circular)).to.deep.equal(["u deps = t", "TOOL = u"]);
      });

      it(`names a string global whose command needs the target reading it (${timing})`, async () => {
        const circular = await cycleOf(`MODE = \`u\`;\ntest_good u { deps = t; }\ntest_reads_global t { mode = yes;${wait} }\n`, "t");
        expect(sites(circular)).to.deep.equal(["MODE = `u`", "u deps = t"]);
      });
    }

    it("names the command that runs a tool depending on the target running it", async () => {
      const circular = await cycleOf(
        "targetdef test_cmd { run = COMMAND; }\ntest_cmd g { run = u a.txt; }\ntest_good u { deps = g; }\n",
        "g",
        "build"
      );
      /* Running `u` pins TARGET to the host, so the `g` it requires is `g`
       * under that TARGET, and the cycle closes at `u`, asked for again. */
      expect(circular.name).to.equal("u");
      expect(sites(circular)).to.deep.equal(["g run = u", "u deps = g"]);
    });

    it("names the redirect that reads from a target depending on the one running the command", async () => {
      const circular = await cycleOf(
        "targetdef test_cmd { run = COMMAND; }\ntest_cmd g { run = echo < u; }\ntest_good u { deps = g; }\n",
        "g",
        "build"
      );
      expect(sites(circular)).to.deep.equal(["u deps = g", "g run = u"]);
    });

    it("finds the cycle when the target the global names was resolved before the one reading it", async () => {
      /* `t` and then `u` are resolved by the name that lists them, neither
       * under the other, so the answer is already in hand when `t`'s rule reads
       * TOOL. The cycle is found by carrying on through what `u` requires to
       * `t`. */
      const circular = await cycleOf("TOOL = u;\nALL = t u;\ntest_good u { deps = t; }\ntest_reads_global t { }\n", "ALL", "build");
      expect(circular.name).to.equal("t");
    });

    for (const order of ["w t u", "u w t", "t u w"]) {
      it(`finds the cycle through a global another target resolved first (${order})`, async () => {
        /* `w` and `u` both reach `t` through COMMON, and whichever is resolved
         * second gets COMMON's answer without asking for `t` itself. The
         * cycle closes when `t` is built and its rule reads TOOL. */
        const circular = await cycleOf(
          `TOOL = u;\nCOMMON = t;\nALL = ${order};\ntest_good w { deps = COMMON; }\ntest_good u { deps = COMMON; }\ntest_reads_global t { }\n`,
          "ALL",
          "build"
        );
        /* Reported at whichever target of the cycle is being asked for again. */
        expect(["t", "u"]).to.include(circular.name);
      });
    }

    it("finds the cycle through a string global another target read first", async () => {
      /* `w` is the first to read MODE, whose command needs `u`, which needs
       * `t`; `t` then reads MODE while it is still being answered for `w`. */
      const circular = await cycleOf(
        "MODE = `u`;\nALL = w t;\ntest_good u { deps = t; }\ntest_reads_global w { mode = yes; }\ntest_reads_global t { mode = yes; }\n",
        "ALL",
        "build"
      );
      /* MODE's command runs `u` with TARGET pinned to the host, so the cycle may close at `u`. */
      expect(["t", "MODE", "u"]).to.include(circular.name);
    });

    for (const order of ["a b", "b a"]) {
      it(`finds a cycle between two targets resolved side by side (${order})`, async () => {
        /* Neither is resolved under the other: `a` pauses before it asks for
         * `b`, and `b`, begun in the meantime, asks for `a` and joins it. */
        const circular = await cycleOf(
          `targetdef test_slow { deps = PACKAGES; }\nALL = ${order};\ntest_slow a { deps = b; }\ntest_good b { deps = a; }\n`,
          "ALL",
          "build"
        );
        expect(["a", "b"]).to.include(circular.name);
        expect(sites(circular).sort()).to.deep.equal(["a deps = b", "b deps = a"]);
      });
    }

    it("finds a cycle between two slow targets resolved side by side", async () => {
      const circular = await cycleOf(
        "targetdef test_slow { deps = PACKAGES; }\nALL = a b;\ntest_slow a { deps = b; }\ntest_slow b { deps = a; }\n",
        "ALL",
        "build"
      );
      expect(sites(circular).sort()).to.deep.equal(["a deps = b", "b deps = a"]);
    });

    describe("through a global read under the reader's own overrides, which is not cached", () => {
      const TOOLS = "targetdef test_globalrunnable { }\ntargetdef test_globalstr { }\n";

      it("finds a tool global that names the target reading it", async () => {
        const circular = await cycleOf(`${TOOLS}TOOLGLOBAL = t;\ntest_globalrunnable t { }\n`, "t", "build");
        expect(circular.name).to.equal("t");
        expect(sites(circular)).to.deep.equal(["TOOLGLOBAL = t"]);
      });

      it("finds a tool global naming a target that depends on the one reading it", async () => {
        const circular = await cycleOf(
          `${TOOLS}TOOLGLOBAL = u;\ntest_good u { deps = t; }\ntest_globalrunnable t { }\n`,
          "t",
          "build"
        );
        expect(sites(circular)).to.include.members(["TOOLGLOBAL = u", "u deps = t"]);
      });

      it("finds two tool globals that reach each other through targets that read them", async () => {
        const circular = await cycleOf(
          `${TOOLS}targetdef test_tool { tool = PACKAGES; }\nTOOLGLOBAL = u;\ntest_tool u { tool = t; }\ntest_globalrunnable t { }\n`,
          "t",
          "build"
        );
        expect(sites(circular)).to.include.members(["TOOLGLOBAL = u", "u tool = t"]);
      });

      it("finds a string global whose value reads itself back", async () => {
        const circular = await cycleOf(
          `${TOOLS}FLAVOR = ambient;\nGLOBALSTR = \${OTHER};\nOTHER = \${GLOBALSTR};\ntest_globalstr t { }\n`,
          "t",
          "build"
        );
        expect(["GLOBALSTR", "OTHER"]).to.include(circular.name);
      });
    });

    it("says which target the cycle re-entered, where no property of its own did", async () => {
      const circular = await cycleOf("TOOL = t;\ntest_reads_global t { wait = yes; }\n", "t");
      expect(circular.entered && declName(circular.entered)).to.equal("t");
    });
  });

  it("Names the target whose rule read a global as the requirer of what the global names", async () => {
    /* No property of `t` names `u` — its rule reads TOOL — so only t's own
     * evaluation on the stack says who wanted it. */
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input =
      "targetdef test_reads_global { wait = STRING; mode = STRING; }\ntargetdef test_records_requirer { }\ntargetdef test_good { deps = PACKAGES; }\n" +
      "TOOL = u;\ntest_records_requirer u { }\ntest_reads_global t { }\ntest_good top { deps = t; }\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);

    await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("top"));
    expect(lastRequiredBy).to.deep.equal(["t", "top"]);
  });

  it("Reports a cycle between global FILES properties instead of overflowing", async () => {
    /* A cycle between globals is found in the Computable graph like any other,
     * and reported positioned rather than overflowing. */
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input = "A = B;\nB = A;\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);

    try {
      await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("A"));
      expect.fail("expected property A to fail");
    } catch (err) {
      const circular = circularOf(err);
      expect(circular.name).to.equal("A");
      expect(
        circular.cycle.map(site => `${site.property.name.toBaseString()} = ${site.value.value.toUnmaskedString()}`)
      ).to.deep.equal(["B = A", "A = B"]);
    }
  });

  it("Reports a self-referential global FILES property as a one-site cycle", async () => {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input = "DEPS = DEPS;\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);

    try {
      await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("DEPS"));
      expect.fail("expected property DEPS to fail");
    } catch (err) {
      const circular = circularOf(err);
      expect(circular.name).to.equal("DEPS");
      expect(circular.cycle.map(site => site.value.value.toUnmaskedString())).to.deep.equal(["DEPS"]);
    }
  });

  it("Reports a guard reading its own property as a cycle instead of overflowing", async () => {
    /* Judging FOO's guard reads FOO, so the loop is the ordinary positioned
     * cycle error, not a RangeError. */
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input = "FOO<FOO=x> = y;\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);

    try {
      await internal(model.getConfig(Constraints.of({}), execution)).getProperty("FOO");
      expect.fail("expected property FOO to fail");
    } catch (err) {
      expect(circularOf(err).name).to.equal("FOO");
    }
  });

  it("Reports mutually-guarded properties as a cycle instead of overflowing", async () => {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input = "A<B=1> = x;\nB<A=1> = y;\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);

    try {
      await internal(model.getConfig(Constraints.of({}), execution)).getProperty("A");
      expect.fail("expected property A to fail");
    } catch (err) {
      const circular = circularOf(err);
      expect(circular.name).to.equal("A");
      /* Both use sites — each frame's value is the guarded declaration's key. */
      expect(circular.cycle.map(site => site.value.value.toUnmaskedString())).to.deep.equal(["B<A=1>", "A<B=1>"]);
    }
  });

  it("Reports a transitive guard cycle that closes through an ordinary value", async () => {
    /* The guard-judgment frame is the stack for everything the guard
     * transitively demands — here MODE carries no guard at all, and the loop
     * closes through its VALUE reading FOO back. */
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input = "FOO<MODE=x> = y;\nMODE = ${FOO};\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);

    try {
      await internal(model.getConfig(Constraints.of({}), execution)).getProperty("FOO");
      expect.fail("expected property FOO to fail");
    } catch (err) {
      const circular = circularOf(err);
      expect(circular.name).to.equal("FOO");
      /* Both hops: MODE's value reading FOO back, and the guarded key that
       * demanded MODE. */
      expect(circular.cycle.map(site => site.value.value.toUnmaskedString())).to.deep.equal(["${FOO}", "FOO<MODE=x>"]);
    }
  });

  it("Lets a target property reference a same-named global (not a cycle)", async () => {
    /* Target properties are not in the `${}` namespace, so `${deps}` inside the
     * target's own `deps` binds to the global — and, not being referenceable, a
     * target property can never close a cycle: this is no cycle, and must not
     * be reported as one. */
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input = "targetdef test_good { deps = PACKAGES; }\ndeps = sub;\ntest_good t { deps = ${deps}/*.txt; }\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);

    await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("t"));
    expect(lastDeps?.isEmpty()).to.equal(true);
  });

  it("Attributes file conflicts to the dependencies that introduced them", async () => {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input =
      "targetdef test_good { deps = PACKAGES; }\n" +
      "targetdef test_file { content = STRING; }\n" +
      "test_file c1 { content = one; }\n" +
      "test_file c2 { content = two; }\n" +
      "test_good a { deps = c1 c2; }\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);

    try {
      await model.getConfig(Constraints.of({ arch: "armv7" }), execution).materialize(writtenOnCommandLine("a"));
      expect.fail("expected target a to fail");
    } catch (err) {
      expect(err).to.be.instanceOf(DependencyFailedError);
      const cause = (err as DependencyFailedError).cause;
      expect(cause.message).to.equal("Conflicting files for f.txt (from 'c1' and 'c2')");
      expect(cause).to.be.instanceOf(ConflictError);
      const conflict = cause as ConflictError;
      expect(conflict.key).to.equal("f.txt");
      expect(conflict.left.label).to.equal("c1");
      expect(conflict.right.label).to.equal("c2");

      /* Each side carries a provenance chain: the model reference (the
       * written value's span, its use site, active constraints as the label)
       * chained onto the producing target's step */
      const rendered = renderProvenance(conflict.left.provenance, { path: "f.txt" });
      expect(rendered[0].message).to.equal("from 'c1' (a deps)");
      expect(rendered[0].label).to.equal("with arch=armv7");
      const loc = rendered[0].loc!;
      expect(loc.file).to.equal("TEST.fabr");
      const pos = loc.reader.resolvePosition(loc.offset)!;
      expect(pos.line).to.equal(5);
      expect(pos.lineText).to.equal("test_good a { deps = c1 c2; }");
      /* The span underlines exactly the written 'c1' */
      expect(loc.endOffset! - loc.offset).to.equal(2);
      expect(rendered.some(note => note.message === "built by test_file 'c1'")).to.equal(true);

      /* A caller's ambient keys are elided from the "with" annotation */
      const elided = renderProvenance(conflict.left.provenance, { path: "f.txt", elideConstraintKeys: new Set(["arch"]) });
      expect(elided[0].label).to.equal(undefined);
    }
  });

  it("Says where a substituted reference got its value", async () => {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input =
      "targetdef test_good { deps = PACKAGES; }\n" +
      "targetdef test_file { content = STRING; }\n" +
      "test_file c1 { content = one; }\n" +
      "test_file c2 { content = two; }\n" +
      "FIRST = c1;\n" +
      "test_good a { deps = ${FIRST} c2; }\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);

    try {
      await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("a"));
      expect.fail("expected target a to fail");
    } catch (err) {
      const conflict = (err as DependencyFailedError).cause as ConflictError;
      const rendered = renderProvenance(conflict.left.provenance, { path: "f.txt" });
      expect(rendered[0].message).to.equal("from '${FIRST}' (a deps)");
      /* The note after it points at the value FIRST was given, where it was
       * given — the line to change when that value is what is wrong. */
      expect(rendered[1].message).to.equal("FIRST is 'c1'");
      const loc = rendered[1].loc!;
      const pos = loc.reader.resolvePosition(loc.offset)!;
      expect(pos.lineText).to.equal("FIRST = c1;");
      expect(loc.endOffset! - loc.offset).to.equal(2);
    }
  });

  it("Attributes a conflict raised mid-resolution to the written value that caused it", async () => {
    /* A projection into a multi-source property (`x:f.txt`) unions two producers
     * that both emit `f.txt` — the conflict is raised inside the value's own
     * resolution (a rename projection collapsing names is the same path), before
     * the model step is stamped, so it must be chained on so the driver
     * traces it to the written `x:f.txt`, not just the underlying producers. */
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input =
      "targetdef test_good { deps = PACKAGES; }\n" +
      "targetdef test_file { content = STRING; }\n" +
      "test_file c1 { content = one; }\n" +
      "test_file c2 { content = two; }\n" +
      "x = c1 c2;\n" +
      "test_good a { deps = x:f.txt; }\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);

    try {
      await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("a"));
      expect.fail("expected target a to fail");
    } catch (err) {
      expect(err).to.be.instanceOf(DependencyFailedError);
      const cause = (err as DependencyFailedError).cause;
      expect(cause).to.be.instanceOf(ConflictError);
      const conflict = cause as ConflictError;
      /* The outermost provenance hop is the written value `x:f.txt` in a's deps,
       * chained on by the mid-resolution enrichment — above the producing
       * targets' own steps. */
      const rendered = renderProvenance(conflict.left.provenance, { path: "f.txt" });
      expect(rendered[0].message).to.equal("from 'x:f.txt' (a deps)");
      const pos = rendered[0].loc!.reader.resolvePosition(rendered[0].loc!.offset)!;
      expect(pos.lineText).to.equal("test_good a { deps = x:f.txt; }");
    }
  });

  it("Wraps an unmatched target type per written reference, like a failed build", async () => {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input =
      "targetdef test_good { deps = PACKAGES; }\n" +
      "targetdef test_constrained { }\n" +
      "test_constrained n { }\n" +
      "test_good a { deps = n; }\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);

    try {
      await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("a"));
      expect.fail("expected target a to fail");
    } catch (err) {
      expect(err).to.be.instanceOf(DependencyFailedError);
      /* The no-rule failure crossed the written reference 'n' in a's deps */
      const hop = (err as DependencyFailedError).cause;
      expect(hop).to.be.instanceOf(ReferenceFailedError);
      expect((hop as ReferenceFailedError).value.value.toUnmaskedString()).to.equal("n");
      expect((hop as ReferenceFailedError).property.name.toBaseString()).to.equal("deps");
      const cause = (hop as ReferenceFailedError).cause;
      expect(cause).to.be.instanceOf(NoRuleFoundError);
      const noRule = cause as NoRuleFoundError;
      expect(noRule.message).to.equal("No rule matches target 'n' of type 'test_constrained'");
      expect(declName(noRule.target)).to.equal("n");
      /* The full constraint set rides as data; presentation decides what shows */
      expect(noRule.constraints.isEmpty()).to.equal(true);
    }
  });

  it("rejects a prototype-polluting name instead of resolving an inherited member", async () => {
    /* Names are user-controlled. A name like `toString` or `__proto__` must
     * resolve as an ordinary unknown name, not hit an Object.prototype member. */
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const model = toBuildModel(
      [parseBuildString(EMPTY_FILESET, "TEST.fabr", "targetdef test_good { deps = PACKAGES; }\n", logger)],
      logger,
      testContributions
    );
    expect(errors).to.deep.equal([]);

    for (const name of ["toString", "valueOf", "__proto__", "constructor"]) {
      let threw = false;
      try {
        await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine(name));
      } catch (err) {
        threw = true;
        expect((err as Error).message, name).to.match(/^Unknown name '/);
      }
      expect(threw, `expected '${name}' to be unresolved`).to.equal(true);
    }
    /* The `${valueOf}` property path is guarded the same way. */
    expect(() => internal(model.getConfig(Constraints.of({}), execution)).getProperty("valueOf")).to.throw(/Unknown property/);
  });

  it("refuses an absolute path as a target, on the command line and in a build file", async () => {
    const input =
      "targetdef test_good { deps = PACKAGES; }\n" +
      "test_good a { deps = /etc/hosts; }\n" +
      "test_good b { deps = C:/Windows/win.ini; }\n";
    const logger = new LogFormatter(LogLevel.Info, () => undefined);
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    const config = model.getConfig(Constraints.of({}), execution);
    const failureOf = async (name: string): Promise<Error> => {
      try {
        await config.materialize(writtenOnCommandLine(name));
      } catch (err) {
        return err instanceof DependencyFailedError ? err.cause : (err as Error);
      }
      return expect.fail(`expected '${name}' to fail`);
    };
    expect((await failureOf("/etc/hosts")).message).to.equal("'/etc/hosts' is an absolute path, which names no target");
    expect((await failureOf("a")).message).to.equal("'/etc/hosts' is an absolute path, which names no target");
    /* In a build file a drive's spelling is a projection out of `C`, on every host. */
    expect((await failureOf("b")).message).to.not.contain("absolute path");
    /* On the command line it is the host's path, refused, on Windows only. */
    const onCommandLine = (await failureOf("C:/Windows/win.ini")).message;
    if (process.platform === "win32") {
      expect(onCommandLine).to.equal("'C:/Windows/win.ini' is an absolute path, which names no target");
    } else {
      expect(onCommandLine).to.not.contain("absolute path");
    }
  });

  it("Fails a literal name that names no target and matches no file", async () => {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input = "targetdef test_good { deps = PACKAGES; }\n" + "test_good a { deps = fooff; }\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);

    try {
      await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("a"));
      expect.fail("expected target a to fail");
    } catch (err) {
      expect(err).to.be.instanceOf(DependencyFailedError);
      const cause = (err as DependencyFailedError).cause;
      expect(cause).to.be.instanceOf(NameResolutionError);
      expect(cause.message).to.equal("Unable to resolve 'fooff'");
      /* The use site identifies whose property the name was written in */
      const useSite = (cause as NameResolutionError).useSite;
      expect(useSite && useSite.property.name.toBaseString()).to.equal("deps");
      expect(useSite?.target && declName(useSite.target)).to.equal("a");
      /* The position points at the written value, not the target declaration */
      const position = (cause as NameResolutionError).position;
      expect(position.file).to.equal("TEST.fabr");
      const resolved = position.reader.resolvePosition(position.offset);
      expect(resolved?.line).to.equal(2);
      expect(resolved?.lineText).to.equal("test_good a { deps = fooff; }");
      expect(resolved && resolved.lineText[resolved.column - 1]).to.equal("f");
    }
  });

  it("resolves a naked FILES reference against the constraint map (override repins)", async () => {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input =
      "targetdef test_good { deps = PACKAGES; }\n" +
      "targetdef test_file { content = STRING; }\n" +
      "test_file t1 { content = one; }\n" +
      "test_file t2 { content = two; }\n" +
      "tool = t1;\n" +
      "test_good a { deps = tool; }\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);

    /* No override: the naked `tool` resolves the declared value t1. */
    await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("a"));
    expect(await lastDeps!.readFile("f.txt")).to.equal("one");

    /* `-Dtool=t2` (a constraint) repins the same bare reference to t2. */
    await model.getConfig(Constraints.of({ tool: "t2" }), execution).materialize(writtenOnCommandLine("a"));
    expect(await lastDeps!.readFile("f.txt")).to.equal("two");
  });

  it("Leaves a glob matching nothing as an empty resolution", async () => {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input = "targetdef test_good { deps = PACKAGES; }\n" + "test_good a { deps = fooff*; }\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);

    await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("a"));
    expect(lastDeps?.isEmpty()).to.equal(true);
  });

  it("Fails a literal projection into a target that matches no file", async () => {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input =
      "targetdef test_good { deps = PACKAGES; }\n" +
      "targetdef test_file { content = STRING; }\n" +
      "test_file b { content = one; }\n" +
      "test_good a { deps = b:missing.txt; }\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);

    try {
      await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("a"));
      expect.fail("expected target a to fail");
    } catch (err) {
      expect(err).to.be.instanceOf(DependencyFailedError);
      const cause = (err as DependencyFailedError).cause;
      expect(cause).to.be.instanceOf(NameResolutionError);
      expect(cause.message).to.equal("Unable to resolve 'b:missing.txt'");
    }
  });

  it("Judges a literal projection over every source the name reached, targets among them", async () => {
    /* `P` reaches two targets, each answering for the name once it is built:
     * the name fails only where neither has the file, and passes where either
     * does. */
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input =
      "targetdef test_good { deps = PACKAGES; }\n" +
      "targetdef test_file { content = STRING; }\n" +
      "targetdef test_dir { }\n" +
      "test_file b { content = one; }\n" +
      "test_dir d { }\n" +
      "P = b d;\n" +
      "test_good either { deps = P:c.txt; }\n" +
      "test_good neither { deps = P:missing.txt; }\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);
    const config = model.getConfig(Constraints.of({}), execution);
    /* Only `d` has c.txt. */
    await config.materialize(writtenOnCommandLine("either"));
    try {
      await config.materialize(writtenOnCommandLine("neither"));
      expect.fail("expected target neither to fail");
    } catch (err) {
      expect(err).to.be.instanceOf(DependencyFailedError);
      const cause = (err as DependencyFailedError).cause;
      expect(cause).to.be.instanceOf(NameResolutionError);
      expect(cause.message).to.equal("Unable to resolve 'P:missing.txt'");
    }
  });

  it("Projects a multi-source target per source, never unioning across members", async () => {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input = "targetdef test_multi { }\n" + "test_multi m { }\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);
    const config = model.getConfig(Constraints.of({}), execution);

    /* A name every member matches: one projected source per member — the
     * same-named files are NOT a conflict here (union, and its conflict
     * detection, is the consumer's act). */
    const both = await config.materialize(writtenOnCommandLine("m:package.json"));
    expect(both).to.have.length(2);
    const contents = await Promise.all(both.map(source => (source as FileSet).get("package.json").then(file => file!.readString())));
    expect(contents.sort()).to.deep.equal(["one", "two"]);

    /* A name only one member matches: the missed members are dropped, not
     * kept as empty sources. */
    const one = await config.materialize(writtenOnCommandLine("m:one.tgz"));
    expect(one).to.have.length(1);
    expect([...(one[0] as FileSet)].map(([name]) => name)).to.deep.equal(["one.tgz"]);
  });

  it("Hands a target that requires a multi-source target each of its sources", async () => {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input =
      "targetdef test_multi { }\ntargetdef test_holds { deps = PACKAGES; }\ntest_multi m { }\ntest_holds u { deps = m; }\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);
    await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("u"));
    /* The same-named files of two sources are no conflict: nothing unions them. */
    expect(heldDeps).to.have.length(2);
    const contents = await Promise.all(heldDeps.map(source => source.get("package.json").then(file => file!.readString())));
    expect(contents.sort()).to.deep.equal(["one", "two"]);
  });

  describe("variants", () => {
    const VARIANTS =
      "targetdef test_carrier { deps = PACKAGES; }\ntargetdef test_holds { deps = PACKAGES; }\ntargetdef variants { * = PACKAGES; }\n" +
      "MODE = m;\ndefault TARGET = x86_64-unknown-linux-gnu;\n" +
      "test_carrier bin { }\n" +
      "variants native { native-linux = bin<TARGET=x86_64-unknown-linux-gnu>; native-mac = bin<TARGET=aarch64-apple-macosx>; }\n" +
      "variants modes { modes-debug = bin<MODE=debug>; modes-release = bin<MODE=release>; }\n" +
      "RELEASE_MODE = release;\nvariants substituted { substituted-release = bin<MODE=${RELEASE_MODE}>; }\n" +
      "test_holds user { deps = native; }\ntest_holds one { deps = native:native-mac; }\ntest_holds moded { deps = modes; }\n" +
      "test_holds renamed { deps = native -> local; }\ntest_holds via { deps = substituted; }\n" +
      "variants guarded {\n" +
      "  guarded-linux<TARGET=x86_64-*-linux*> = bin<TARGET=x86_64-unknown-linux-gnu, MODE=release>;\n" +
      "  guarded-mac<TARGET=aarch64-apple-*> = bin<TARGET=aarch64-apple-macosx, MODE=release>;\n" +
      "  guarded-wrong<TARGET=*-windows-*> = bin<TARGET=x86_64-unknown-linux-gnu>;\n" +
      "}\ntest_holds selects { deps = guarded; }\n" +
      "variants twice { both<TARGET=*-linux-*> = bin<TARGET=x86_64-unknown-linux-gnu>; both<TARGET=*-apple-*> = bin<TARGET=aarch64-apple-macosx>; }\n" +
      "test_holds doubled { deps = twice; }\n" +
      "variants shipped { shipped-linux<TARGET=x86_64-*-linux*> = bin<TARGET=x86_64-unknown-linux-gnu>; shipped-mac<TARGET=aarch64-apple-*> = bin<TARGET=aarch64-apple-macosx>; }\n";

    function variantsConfig(constraints: Record<string, string>): BuildContext {
      const errors: string[] = [];
      const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
      const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", VARIANTS, logger)], logger, testContributions);
      expect(errors).to.deep.equal([]);
      return model.getConfig(Constraints.of({ [BUILD_OPERATION]: "build", ...constraints }), execution);
    }

    it("is the variant whose TARGET a build for runs on, as its own named package", async () => {
      await variantsConfig({}).materialize(writtenOnCommandLine("user"));
      expect(heldDeps.map(dep => (dep as PackageFileSet).packageName)).to.deep.equal(["native-linux"]);
      /* A variant naming no OS version runs on any later one. */
      await variantsConfig({ TARGET: "aarch64-apple-macosx15.0" }).materialize(writtenOnCommandLine("user"));
      expect(heldDeps.map(dep => (dep as PackageFileSet).packageName)).to.deep.equal(["native-mac"]);
    });

    it("names its variants through the edge to the variant it binds", async () => {
      await variantsConfig({}).materialize(writtenOnCommandLine("user"));
      expect(heldEdges.map(edge => [edge.package?.packageName, variantsNamedBy(edge.reference)])).to.deep.equal([
        ["native-linux", ["native-linux", "native-mac"]],
      ]);
      /* A reference to one variant names no set. */
      await variantsConfig({}).materialize(writtenOnCommandLine("one"));
      expect(heldEdges.map(edge => [edge.package?.packageName, variantsNamedBy(edge.reference)])).to.deep.equal([
        ["native-mac", undefined],
      ]);
    });

    it("is the variant whose configuration is the dependent's, in any property", async () => {
      await variantsConfig({ MODE: "release" }).materialize(writtenOnCommandLine("moded"));
      const [dep] = heldDeps as PackageFileSet[];
      expect(dep.packageName).to.equal("modes-release");
      expect(await (await dep.get("mode.txt"))!.readString()).to.equal("release");
    });

    it("refuses a rename written on the set's name, as on any repository's", async () => {
      const failure = await Promise.resolve(variantsConfig({}).materialize(writtenOnCommandLine("renamed"))).then(
        () => undefined,
        (error: Error) => error
      );
      const messages: string[] = [];
      for (let at: unknown = failure; at instanceof Error; at = (at as { cause?: unknown }).cause) {
        messages.push(at.message);
      }
      expect(messages.join("\n")).to.include("'native' names a repository, which cannot be renamed");
    });

    it("matches a variant by the values its reference sets once substituted", async () => {
      await variantsConfig({ MODE: "release" }).materialize(writtenOnCommandLine("via"));
      expect(heldDeps.map(dep => (dep as PackageFileSet).packageName)).to.deep.equal(["substituted-release"]);
    });

    it("refuses a variant published at another member's coordinate", async () => {
      const errors: string[] = [];
      const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
      const input =
        VARIANTS +
        "targetdef test_pub { }\ntargetdef sync { * = FILES; }\ntest_pub pub { }\n" +
        "sync release { pub:native-mac:1.0.0 = bin; pub:native:1.0.0 = native; }\n";
      const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
      const failure = await Promise.resolve(
        model.getConfig(Constraints.of({ [BUILD_OPERATION]: "build" }), execution).materialize(writtenOnCommandLine("release"))
      ).then(
        () => undefined,
        (error: Error) => error
      );
      const messages: string[] = [];
      for (let at: unknown = failure; at instanceof Error; at = (at as { cause?: unknown }).cause) {
        messages.push(at.message);
      }
      expect(messages.join("\n")).to.include("'pub:native-mac:1.0.0' is already published by this sync");
    });

    it("selects a guarded variant by its guard alone, whatever else its build sets", async () => {
      /* MODE=m here, the variant's build MODE=release: only the guard selects. */
      await variantsConfig({ TARGET: "x86_64-unknown-linux-musl" }).materialize(writtenOnCommandLine("selects"));
      const [dep] = heldDeps as PackageFileSet[];
      expect(dep.packageName).to.equal("guarded-linux");
      expect(await (await dep.get("mode.txt"))!.readString()).to.equal("release");
    });

    it("refuses a variant whose guard does not admit the configuration it is built in", async () => {
      const failure = await Promise.resolve(
        variantsConfig({ TARGET: "x86_64-pc-windows-msvc" }).materialize(writtenOnCommandLine("selects"))
      ).then(
        () => undefined,
        (error: Error) => error
      );
      const messages: string[] = [];
      for (let at: unknown = failure; at instanceof Error; at = (at as { cause?: unknown }).cause) {
        messages.push(at.message);
      }
      expect(messages.join("\n")).to.include(
        "variant 'guarded-wrong' of guarded is guarded by <TARGET=*-windows-*>, which does not admit the configuration it is built in"
      );
    });

    it("publishes a guarded variant from a configuration its guard does not admit", async () => {
      const errors: string[] = [];
      const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
      const input =
        VARIANTS +
        "targetdef test_pub { }\ntargetdef sync { * = FILES; }\ntest_pub pub { }\nsync release { pub:shipped:1.0.0 = shipped; }\n";
      const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
      expect(errors).to.deep.equal([]);
      /* Here TARGET is Linux's, which the Mac variant's guard does not admit. */
      const [member] = await model
        .getConfig(Constraints.of({ [BUILD_OPERATION]: "build" }), execution)
        .materialize(writtenOnCommandLine("release:pub:shipped-mac:1.0.0"));
      expect((member as PublishableFileSet).destination.toString()).to.equal("pub:shipped-mac:1.0.0");
    });

    it("refuses a set declaring one variant twice", async () => {
      const failure = await Promise.resolve(variantsConfig({}).materialize(writtenOnCommandLine("doubled"))).then(
        () => undefined,
        (error: Error) => error
      );
      const messages: string[] = [];
      for (let at: unknown = failure; at instanceof Error; at = (at as { cause?: unknown }).cause) {
        messages.push(at.message);
      }
      expect(messages.join("\n")).to.include("twice declares the variant 'both' twice");
    });

    it("names one variant by its name in the set", async () => {
      const [variant] = await variantsConfig({}).materialize(writtenOnCommandLine("native:native-mac"));
      expect((variant as PackageFileSet).packageName).to.equal("native-mac");
    });

    it("is published by a release as one member per variant, each at the coordinate its destination gives it", async () => {
      const errors: string[] = [];
      const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
      const input =
        VARIANTS +
        "targetdef test_pub { }\ntargetdef sync { * = FILES; }\ntest_pub pub { }\ntest_carrier lib { deps = native; }\n" +
        "sync release { pub:native:1.0.0 = native; pub:lib:1.0.0 = lib; pub:other:1.0.0 = lib<MODE=other>; }\n";
      const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
      expect(errors).to.deep.equal([]);
      const config = model.getConfig(Constraints.of({ [BUILD_OPERATION]: "files" }), execution);
      const listed = await (await config.materialize(writtenOnCommandLine("release")))[0];
      expect([...(await (listed as NamespaceRef).children())].map(([name]) => name).sort()).to.deep.equal([
        "pub:lib:1.0.0",
        "pub:native-linux:1.0.0",
        "pub:native-mac:1.0.0",
        "pub:other:1.0.0",
      ]);
      const build = model.getConfig(Constraints.of({ [BUILD_OPERATION]: "build" }), execution);
      packagedSets.length = 0;
      const [member] = await build.materialize(writtenOnCommandLine("release:pub:native-mac:1.0.0"));
      expect((member as PublishableFileSet).destination.toString()).to.equal("pub:native-mac:1.0.0");
      expect(packagedSets[0].sets).to.equal(undefined);
      /* A member requiring the set is given it, with its dependency on it, and finds each
       * variant's coordinate among the release's targets, by the variant's name in the set. */
      const given = async (name: string): Promise<{ dependency: string; variants: string[]; coordinates: string[] }> => {
        packagedSets.length = 0;
        await build.materialize(writtenOnCommandLine(name));
        const [set] = packagedSets[0].sets!;
        expect(set.name).to.equal("native");
        const targets = packagedTargets[packagedTargets.length - 1];
        return {
          dependency: set.dependency.reference.toString(),
          variants: set.variants.map(variant => variant.name),
          coordinates: set.variants.flatMap(variant => (targets.get(`native:${variant.name}`) ?? []).map(String)),
        };
      };
      const expected = {
        dependency: "native",
        variants: ["native-linux", "native-mac"],
        coordinates: ["pub:native-linux:1.0.0", "pub:native-mac:1.0.0"],
      };
      expect(await given("release:pub:lib:1.0.0")).to.deep.equal(expected);
      /* Built in a configuration of its own, it reads the set there, and finds the release's entry for it all the same. */
      expect(await given("release:pub:other:1.0.0")).to.deep.equal(expected);
    });

    it("is published from a namespace by an entry naming the set as it is declared", async () => {
      const errors: string[] = [];
      const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
      const input =
        VARIANTS +
        "variants ns/native { ns/native-linux = bin<TARGET=x86_64-unknown-linux-gnu>; }\n" +
        "targetdef test_pub { }\ntargetdef sync { * = FILES; }\ntest_pub pub { }\nsync release { pub:ns/native:1.0.0 = ns/native; }\n";
      const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
      expect(errors).to.deep.equal([]);
      const config = model.getConfig(Constraints.of({ [BUILD_OPERATION]: "files" }), execution);
      const listed = await (await config.materialize(writtenOnCommandLine("release")))[0];
      expect([...(await (listed as NamespaceRef).children())].map(([name]) => name)).to.deep.equal(["pub:ns/native-linux:1.0.0"]);
    });

    it("refuses a set's entry whose coordinate does not name the set", async () => {
      const errors: string[] = [];
      const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
      const input =
        VARIANTS +
        "targetdef test_pub { }\ntargetdef sync { * = FILES; }\ntest_pub pub { }\nsync release { pub:other:1.0.0 = native; }\n";
      const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
      let failure: unknown;
      try {
        const [listed] = await model
          .getConfig(Constraints.of({ [BUILD_OPERATION]: "files" }), execution)
          .materialize(writtenOnCommandLine("release"));
        await (listed as NamespaceRef).children();
      } catch (error) {
        failure = error;
      }
      const messages: string[] = [];
      for (let at: unknown = failure; at instanceof Error; at = (at as { cause?: unknown }).cause) {
        messages.push(at.message);
      }
      expect(messages.join("\n")).to.include("'pub:other:1.0.0' must name the set it publishes, native");
    });

    it("refuses a dependent for whose configuration no variant is built", async () => {
      const failure = await Promise.resolve(
        variantsConfig({ TARGET: "riscv64-unknown-linux-gnu" }).materialize(writtenOnCommandLine("user"))
      ).then(
        () => undefined,
        (error: Error) => error
      );
      const message = String(failure) + String((failure as { cause?: unknown })?.cause);
      expect(message).to.include("native has no variant for TARGET=riscv64-unknown-linux-gnu");
    });
  });

  const RELEASE_INPUT =
    "targetdef test_pub { }\n" +
    "targetdef test_file { content = STRING; }\n" +
    "targetdef sync { * = FILES; }\n" +
    "test_pub pub { }\n" +
    "test_file c1 { content = one; }\n" +
    "test_file c2 { content = two; }\n" +
    "sync release { pub:alpha:1.0.0 = c1; pub:beta:2.0.0 = c2; }\n";

  /** @return the release above, or the one `input` declares, as the given operation sees it. */
  function releaseConfig(operation: string, input = RELEASE_INPUT): BuildContext {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);
    return model.getConfig(Constraints.of({ [BUILD_OPERATION]: operation }), execution);
  }

  const namesOf = (sources: unknown[]): string[] => sources.flatMap(source => [...(source as FileSet)].map(([name]) => name)).sort();

  it("Addresses a sync member's files by coordinate, identically under build and files", async () => {
    /* The release is a namespace whose targets are its members: a projection
     * after a member's coordinate names a file of its artifact, and means the
     * same thing under either operation. */
    for (const operation of ["files", "build"]) {
      const config = releaseConfig(operation);
      const colon = await config.materialize(writtenOnCommandLine("release:pub:alpha:1.0.0:manifest.txt"));
      expect(namesOf(colon), operation).to.deep.equal(["manifest.txt"]);
      /* The vended ref's display form is the full written coordinate — the
       * resolver attached the repository's declared name (`pub`) at vend time. */
      const file = await (colon[0] as FileSet).get("manifest.txt");
      expect(await file!.readString(), operation).to.equal("pub:alpha:1.0.0");
    }
  });

  it("Addresses a member published to a directory by the directory, and a path into it as a path in the release", async () => {
    const config = releaseConfig("build", RELEASE_INPUT.replace("pub:alpha:1.0.0 = c1;", "pub:site/ = c1;"));
    expect(namesOf(await config.materialize(writtenOnCommandLine("release:pub:site")))).to.deep.equal(["f.txt", "manifest.txt"]);
    /* A `/` keeps the levels written after the last `:`, as after a declared name. */
    const files = await config.materialize(writtenOnCommandLine("release:pub:site/manifest.txt"));
    expect(namesOf(files)).to.deep.equal(["site/manifest.txt"]);
    const file = await (files[0] as FileSet).get("site/manifest.txt");
    expect(await file!.readString()).to.equal("pub:site/");
    const missing = await Promise.resolve(config.materialize(writtenOnCommandLine("release:pub:site/absent.txt"))).then(
      () => undefined,
      (error: Error) => error
    );
    expect(String(missing)).to.include("Unable to resolve 'release:pub:site/absent.txt'");
  });

  it("Yields the carrier itself for a member named in full, and every member's files for the release", async () => {
    const config = releaseConfig("build");
    /* Naming a member outright yields the entity — still publishable, which is
     * what lets `fabr sync release:pub:alpha:1.0.0` publish just that one. */
    const member = await config.materialize(writtenOnCommandLine("release:pub:alpha:1.0.0"));
    expect(member).to.have.length(1);
    expect(member[0]).to.be.instanceOf(PublishableFileSet);
    expect((member[0] as PublishableFileSet).destination.toString()).to.equal("pub:alpha:1.0.0");
    /* Its content is the wire artifact as the destination made it, root-relative. */
    expect(namesOf(member)).to.deep.equal(["f.txt", "manifest.txt"]);

    /* The release itself is a namespace, copied as its children: each
     * member's files under its coordinate's levels. */
    const files = releaseConfig("files");
    const all = await files.materialize(writtenOnCommandLine("release"));
    expect(all[0]).to.be.instanceOf(NamespaceRef);
    expect(childFiles(await expandNamespaces(files, all))).to.deep.equal([
      ["pub:alpha:1.0.0", ["f.txt", "manifest.txt"]],
      ["pub:beta:2.0.0", ["f.txt", "manifest.txt"]],
    ]);
    /* Built, it is its declaration's node, whose build is every member packaged. */
    const built = await config.materialize(writtenOnCommandLine("release"));
    expect(built.map(carrier => (carrier as PublishableFileSet).destination.toString())).to.deep.equal([
      "pub:alpha:1.0.0",
      "pub:beta:2.0.0",
    ]);
  });

  it("Publishes one package in two configurations, each as its own build", async () => {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input =
      "default MODE = plain;\n" +
      "targetdef test_pub { }\n" +
      "targetdef test_package { }\n" +
      "targetdef test_carrier { deps = PACKAGES; }\n" +
      "targetdef sync { * = FILES; }\n" +
      "test_pub pub { }\n" +
      "test_package base { }\n" +
      "test_carrier lib { deps = base; }\n" +
      "sync twice { pub:lib-debug:1.0.0 = lib<MODE=debug>; pub:lib:1.0.0 = lib<MODE=release>; }\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);
    const config = model.getConfig(Constraints.of({ [BUILD_OPERATION]: "build" }), execution);
    const modeOf = async (member: string): Promise<string> => {
      const [files] = await config.materialize(writtenOnCommandLine(`twice:pub:${member}:1.0.0:mode.txt`));
      return (await (files as FileSet).get("mode.txt"))!.readString();
    };
    expect(await modeOf("lib-debug")).to.equal("debug");
    expect(await modeOf("lib")).to.equal("release");
  });

  it("Hands the writer a member's package with the edges its build bound, under any operation", async () => {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input =
      "default MODE = plain;\n" +
      "targetdef test_pub { }\n" +
      "targetdef test_package { }\n" +
      "targetdef test_carrier { deps = PACKAGES; }\n" +
      "targetdef sync { * = FILES; }\n" +
      "test_pub pub { }\n" +
      "test_package base { }\n" +
      "test_carrier lib { deps = base; }\n" +
      "sync shipped { pub:lib:1.0.0 = lib; }\n";
    for (const operation of ["files", "build"]) {
      /* A fresh model each time: under `files` the release is the one built under `build`. */
      const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
      expect(errors).to.deep.equal([]);
      packagedContent.length = 0;
      await model
        .getConfig(Constraints.of({ [BUILD_OPERATION]: operation }), execution)
        .materialize(writtenOnCommandLine("shipped:pub:lib:1.0.0:mode.txt"));
      const [content] = packagedContent;
      expect(content, operation).to.be.instanceOf(PackageFileSet);
      const pkg = content as PackageFileSet;
      expect(pkg.packageName).to.equal("lib");
      expect(pkg.dependencies.map(dep => [dependencyName(dep), dep.package?.packageName])).to.deep.equal([["base", "base"]]);
    }
  });

  it("Adds the members a repository publishes beside one, where the content's type has a rule for their operation", async () => {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input =
      "default MODE = plain;\n" +
      "targetdef test_pub { }\n" +
      "targetdef test_file { content = STRING; }\n" +
      "targetdef test_package { }\n" +
      "targetdef test_carrier { deps = PACKAGES; }\n" +
      "targetdef sync { * = FILES; }\n" +
      "test_pub pub { }\n" +
      "test_file c1 { content = one; }\n" +
      "test_file c2 { content = two; }\n" +
      "test_package base { }\n" +
      "test_carrier lib { deps = base; }\n" +
      "sync release {\n" +
      "  pub:attachedfile:1.0.0 = c1;\n" +
      "  pub:attachedlib:1.0.0 = lib;\n" +
      "  pub:attachedown:1.0.0 = c1;\n" +
      "  pub:attachedown-doc:1.0.0 = c2;\n" +
      "}\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);
    const config = model.getConfig(Constraints.of({ [BUILD_OPERATION]: "build" }), execution);
    const carriers = (await config.materialize(writtenOnCommandLine("release"))) as PublishableFileSet[];
    /* `test_file` has a rule for any operation, so `c1` is attached; `test_carrier`
     * has one for `build` only, so `lib` is not; a declared member at an
     * attachment's coordinate is that member. */
    expect(carriers.map(carrier => carrier.destination.toString()).sort()).to.deep.equal([
      "pub:attachedfile-doc:1.0.0",
      "pub:attachedfile:1.0.0",
      "pub:attachedlib:1.0.0",
      "pub:attachedown-doc:1.0.0",
      "pub:attachedown:1.0.0",
    ]);
    const contentOf = async (member: string): Promise<string> => {
      const carrier = carriers.find(each => each.destination.toString() === member)!;
      return (await carrier.get("f.txt"))!.readString();
    };
    expect(await contentOf("pub:attachedfile-doc:1.0.0")).to.equal("one");
    expect(await contentOf("pub:attachedown-doc:1.0.0")).to.equal("two");
  });

  it("Tells the writer every target the release publishes, packaging one member or all", async () => {
    packagedTargets.length = 0;
    await releaseConfig("build").materialize(writtenOnCommandLine("release:pub:alpha:1.0.0:manifest.txt"));
    const [targets] = packagedTargets;
    expect([...targets].map(([name, coordinates]) => [name, coordinates.map(each => each.toString())])).to.deep.equal([
      ["c1", ["pub:alpha:1.0.0"]],
      ["c2", ["pub:beta:2.0.0"]],
    ]);
  });

  it("Refuses to publish a secret", async () => {
    const config = releaseConfig(
      "files",
      "targetdef test_pub { }\ntargetdef test_secret_repo { }\ntargetdef sync { * = FILES; }\ntest_pub pub { }\ntest_secret_repo vault { }\nsync release { pub:alpha:1.0.0 = vault:ca; }\n"
    );
    const [release] = await config.materialize(writtenOnCommandLine("release"));
    const [member] = await config.materializeChildren(release as NamespaceRef);
    expect(member.sources).to.deep.equal([]);
    expect(member.failures.map(String).join("\n")).to.contain(
      "'key' is a secret (vault:ca), so it cannot be published (sync member 'pub:alpha:1.0.0')"
    );
  });

  it("Packages only the members a reference names", async () => {
    /* The declaration is a list of outputs, not an instruction to make all of
     * them: naming one member must not build the others (the same property a
     * `fetch` table has — the table is a pin, not a download list). */
    packagedMembers.length = 0;
    const config = releaseConfig("build");
    await config.materialize(writtenOnCommandLine("release:pub:alpha:1.0.0:manifest.txt"));
    expect(packagedMembers).to.deep.equal(["pub:alpha:1.0.0"]);

    /* And the whole release when the whole release is built. */
    packagedMembers.length = 0;
    await releaseConfig("build").materialize(writtenOnCommandLine("release"));
    expect([...packagedMembers].sort()).to.deep.equal(["pub:alpha:1.0.0", "pub:beta:2.0.0"]);
  });

  it("Reports a name that no member answers against the declared members", async () => {
    const config = releaseConfig("files");
    try {
      await config.materialize(writtenOnCommandLine("release:pub:gamma:3.0.0:manifest.txt"));
      expect.fail("expected an unknown-member failure");
    } catch (err) {
      const messages: string[] = [];
      for (let current: unknown = err; current instanceof Error; current = (current as { cause?: unknown }).cause) {
        messages.push(current.message);
      }
      expect(messages.join("\n")).to.match(/release has no member matching 'pub:gamma:3\.0\.0:manifest\.txt'/);
    }
  });

  it("Matches a member by whole coordinate levels, the longest declared first", async () => {
    const config = releaseConfig("build", RELEASE_INPUT.replace("pub:beta:2.0.0 = c2;", "pub:alpha-x:1.0.0 = c2;"));
    const [file] = await config.materialize(writtenOnCommandLine("release:pub:alpha:1.0.0:manifest.txt"));
    expect(await (await (file as FileSet).get("manifest.txt"))!.readString()).to.equal("pub:alpha:1.0.0");
  });

  it("Refuses a file and a directory published at one path", async () => {
    const config = releaseConfig("build", RELEASE_INPUT.replace("pub:beta:2.0.0 = c2;", "pub:alpha:1.0.0/ = c2;"));
    const messages: string[] = [];
    await Promise.resolve(config.materialize(writtenOnCommandLine("release"))).catch((err: unknown) => {
      for (let current: unknown = err; current instanceof Error; current = (current as { cause?: unknown }).cause) {
        messages.push(current.message);
      }
    });
    expect(messages.join("\n")).to.contain("is already published by this sync");
  });

  it("Builds a release named with a requirement in the configuration it requires", async () => {
    const config = releaseConfig("build", "default MODE = plain;\n" + RELEASE_INPUT.replace("content = one;", "content = ${MODE};"));
    const carriers = (await config.materialize(writtenOnCommandLine("release<MODE=fancy>"))) as PublishableFileSet[];
    const alpha = carriers.find(each => each.destination.toString() === "pub:alpha:1.0.0")!;
    expect(await (await alpha.get("f.txt"))!.readString()).to.equal("fancy");
  });

  it("Builds a release a pattern matches, as it builds one named", async () => {
    const config = releaseConfig(
      "build",
      RELEASE_INPUT.replace("sync release", "sync pkgs/release") +
        "REL = pkgs/release;\nRELS = pkgs:*;\nR2 = REL;\nP = pkgs;\nRSUB = ${P}/release;\n"
    );
    /* Whatever way it is named: a pattern after `/` or `:`, or a global holding it, nested or substituted. */
    for (const name of ["pkgs/*", "pkgs/re*", "pkgs:*", "pkgs:re*", "REL", "RELS", "R2", "RSUB", "REL<MODE=x>"]) {
      const carriers = (await config.materialize(writtenOnCommandLine(name))) as PublishableFileSet[];
      expect(carriers.map(carrier => carrier.destination.toString()).sort(), name).to.deep.equal([
        "pub:alpha:1.0.0",
        "pub:beta:2.0.0",
      ]);
      /* Resolved, it is its node, whatever way it is named. */
      expect([...(await config.resolve(writtenOnCommandLine(name))).entries.keys()], name).to.have.lengthOf(1);
    }
    /* A name written after a global holding it reaches a member, as after the release's own name. */
    for (const name of ["pkgs/release:pub:alpha:1.0.0", "REL:pub:alpha:1.0.0", "R2:pub:alpha:1.0.0"]) {
      const [member] = (await config.materialize(writtenOnCommandLine(name))) as PublishableFileSet[];
      expect(member.destination.toString(), name).to.equal("pub:alpha:1.0.0");
    }
    /* And a global a constraint gives (`-DGIVEN=pkgs/release`, overriding its declaration), whole or before a member. */
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const given = toBuildModel(
      [
        parseBuildString(
          EMPTY_FILESET,
          "TEST.fabr",
          RELEASE_INPUT.replace("sync release", "sync pkgs/release") + "GIVEN = c1;\n",
          logger
        ),
      ],
      logger,
      testContributions
    ).getConfig(Constraints.of({ [BUILD_OPERATION]: "build", GIVEN: "pkgs/release" }), execution);
    const whole = (await given.materialize(writtenOnCommandLine("GIVEN"))) as PublishableFileSet[];
    expect(whole.map(carrier => carrier.destination.toString()).sort()).to.deep.equal(["pub:alpha:1.0.0", "pub:beta:2.0.0"]);
    const [member] = (await given.materialize(writtenOnCommandLine("GIVEN:pub:alpha:1.0.0"))) as PublishableFileSet[];
    expect(member.destination.toString()).to.equal("pub:alpha:1.0.0");
  });

  it("Builds an empty release as nothing", async () => {
    const config = releaseConfig("build", "targetdef test_pub { }\ntargetdef sync { * = FILES; }\ntest_pub pub { }\nsync empty { }\n");
    expect(await config.materialize(writtenOnCommandLine("empty"))).to.deep.equal([]);
  });

  it("Reports a member that fails beside the members that build", async () => {
    const config = releaseConfig(
      "files",
      RELEASE_INPUT.replace("test_file c2 { content = two; }\n", "targetdef test_fail { }\ntest_fail c2 { }\n")
    );
    const [release] = await config.materialize(writtenOnCommandLine("release"));
    const expanded = await expandNamespaces(config, [release]);
    expect(
      expanded.children.flatMap(child => child.sources).map(source => (source as PublishableFileSet).destination.toString())
    ).to.deep.equal(["pub:alpha:1.0.0"]);
    expect(expanded.failures.map(String).join("\n")).to.contain("dependency 'c2' failed");
  });

  it("Has no member a test applies to, and packages none to find that out", async () => {
    packagedMembers.length = 0;
    const config = releaseConfig("test");
    const [release] = await config.materialize(writtenOnCommandLine("release"));
    expect(await config.materializeChildren(release as NamespaceRef)).to.deep.equal([]);
    expect(packagedMembers).to.deep.equal([]);
  });
  it("Resolves a release, as a target is, to its node, which holds what it publishes", async () => {
    const resolved = await releaseConfig("build").resolve(writtenOnCommandLine("release"));
    const [node] = resolved.denoted;
    expect(node).to.be.instanceOf(ResolvedNode);
    expect([...getResolvedRequirements(node as ResolvedNode).entries.keys()].sort()).to.deep.equal([
      "pub:alpha:1.0.0",
      "pub:beta:2.0.0",
    ]);
  });

  it("Matches a pattern across the members, naming results as a projection is named", async () => {
    const config = releaseConfig("files");
    /* Colon form: the result is named after the last `:`. */
    expect(namesOf(await config.materialize(writtenOnCommandLine("release:pub:*:*:manifest.txt")))).to.deep.equal([
      "manifest.txt",
      "manifest.txt",
    ]);
    /* Slash form keeps the path, each member's levels among it. */
    expect(namesOf(await config.materialize(writtenOnCommandLine("release/**/manifest.txt")))).to.deep.equal([
      "release/pub/alpha/1.0.0/manifest.txt",
      "release/pub/beta/2.0.0/manifest.txt",
    ]);
    /* A pattern reaching no member selects nothing. */
    expect(namesOf(await config.materialize(writtenOnCommandLine("release:pub:gamma:*:manifest.txt")))).to.deep.equal([]);
  });

  it("Reads a pattern glued to a member's coordinate as a pattern across the members", async () => {
    const config = releaseConfig("files");
    /* `1.0.0*` matches the member `pub:alpha:1.0.0` whole, as a glob would. */
    expect(namesOf(await config.materialize(writtenOnCommandLine("release:pub:alpha:1.0.0*")))).to.deep.equal([
      "f.txt",
      "manifest.txt",
    ]);
  });

  it("Matches a pattern across the members as one tree of their files, `**` crossing into them", async () => {
    const config = releaseConfig("files");
    const names = async (name: string): Promise<string[]> => namesOf(await config.materialize(writtenOnCommandLine(name))).sort();
    expect(await names("release:**/manifest.txt")).to.deep.equal(["pub/alpha/1.0.0/manifest.txt", "pub/beta/2.0.0/manifest.txt"]);
    expect(await names("release:**/1.0.0/manifest.txt")).to.deep.equal(["pub/alpha/1.0.0/manifest.txt"]);
    /* `**` descends into every member it reaches, never taking one whole. */
    const everyFile = ["pub/alpha/1.0.0/f.txt", "pub/alpha/1.0.0/manifest.txt", "pub/beta/2.0.0/f.txt", "pub/beta/2.0.0/manifest.txt"];
    expect(await names("release:**")).to.deep.equal(everyFile);
    expect(await names("release:**/*")).to.deep.equal(everyFile);
    expect(await names("release:**/1.0.0")).to.deep.equal([]);
    /* Without `**`, a pattern matching a member whole is the member; one reaching into it selects its files. */
    expect(await names("release:pub:*:*")).to.deep.equal(["f.txt", "f.txt", "manifest.txt", "manifest.txt"]);
    /* Each such member is an element, written as its coordinate. */
    const elements = await config.materializeElements(writtenOnCommandLine("release:pub:*:*"));
    expect(elements.map(element => [element.written.toUnmaskedString(), namesOf(element.sources)])).to.deep.equal([
      ["release:pub:alpha:1.0.0", ["f.txt", "manifest.txt"]],
      ["release:pub:beta:2.0.0", ["f.txt", "manifest.txt"]],
    ]);
    expect(await names("release:pub/*/*/*")).to.deep.equal(everyFile);
    /* After a `/`, the levels written since the last `:` are kept. */
    expect(await names("release/pub/*/2.0.0/f.txt")).to.deep.equal(["release/pub/beta/2.0.0/f.txt"]);
  });

  it("Gives a member's node what the member is made of, for a walk of a name reading it", async () => {
    const config = releaseConfig("files");
    const [release] = await config.materialize(writtenOnCommandLine("release"));
    const member = (await (release as NamespaceRef).children()).get("pub:alpha:1.0.0") as TargetRef;
    const node = await member.resolveTarget();
    expect([...getResolvedRequirements(node).entries.keys()]).to.deep.equal(["pub:alpha:1.0.0"]);
  });

  it("Defers a multi-source same-name collision to the consumer that unions", async () => {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input =
      "targetdef test_good { deps = PACKAGES; }\n" +
      "targetdef test_multi { }\n" +
      "test_multi m { }\n" +
      "test_good a { deps = m:package.json; }\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);

    try {
      await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("a"));
      expect.fail("expected target a to fail");
    } catch (err) {
      expect(err).to.be.instanceOf(DependencyFailedError);
      const cause = (err as DependencyFailedError).cause;
      expect(cause).to.be.instanceOf(ConflictError);
      expect((cause as ConflictError).key).to.equal("package.json");
    }
  });

  it("Renames a recursive projection into a target, structure-preserving", async () => {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input =
      "targetdef test_good { deps = PACKAGES; }\n" +
      "targetdef test_dir { }\n" +
      "test_dir d { }\n" +
      "test_good a { deps = d:**/*.expect -> **/*.out; }\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);

    await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("a"));
    /* `.expect` files renamed to `.out`, directory structure kept, `c.txt`
     * dropped (not selected); the root-level file gets no leading slash. */
    expect(lastDeps && [...lastDeps].map(([name]) => name).sort()).to.deep.equal(["a.out", "sub/b.out"]);
  });

  it("Handles a colon reaching the projection selector (multi-colon ref), renamed", async () => {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    /* `d:sub:*.expect` — getPrefixMatch stops at target `d`, so the projection
     * selector is `sub:*.expect` (a reached colon): it matches `sub/…` and the
     * `sub/` alias is stripped, then renamed. */
    const input =
      "targetdef test_good { deps = PACKAGES; }\n" +
      "targetdef test_dir { }\n" +
      "test_dir d { }\n" +
      "test_good a { deps = d:sub:*.expect -> *.out; }\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);

    await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("a"));
    expect(lastDeps && [...lastDeps].map(([name]) => name).sort()).to.deep.equal(["b.out"]);
  });

  it("Renames a single-segment projection, leaving subdirectories unselected", async () => {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input =
      "targetdef test_good { deps = PACKAGES; }\n" +
      "targetdef test_dir { }\n" +
      "test_dir d { }\n" +
      "test_good a { deps = d:*.expect -> *.out; }\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);

    await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("a"));
    /* `*` is segment-bounded, so only the root `a.expect` matches. */
    expect(lastDeps && [...lastDeps].map(([name]) => name).sort()).to.deep.equal(["a.out"]);
  });

  it("Resolves a REWRITE property to a first-match name mapping", async () => {
    lastRewrite = undefined;
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input = "targetdef test_rw { out = REWRITE; }\n" + "test_rw t { out = *.entry.js -> *.min.js; }\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);

    await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("t"));
    /* Matched names replay into the template; an unmatched name maps to undefined. */
    expect(lastRewrite).to.deep.equal(["a.min.js", "b.min.js", undefined]);
  });

  it("Resolves a bare REWRITE value as a constant output name", async () => {
    lastRewrite = undefined;
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input = "targetdef test_rw { out = REWRITE; }\n" + "test_rw t { out = bundle.js; }\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);

    await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("t"));
    /* A bare constant maps every input to itself. */
    expect(lastRewrite).to.deep.equal(["bundle.js", "bundle.js", "bundle.js"]);
  });

  describe("declared property defaults", () => {
    /* Own cache root: the sub-target cases run a real BuildAction, and the shared
     * `execution` caches into the cwd (which would litter the source tree). */
    let root: string;
    let runExecution: ExecutionContext;
    beforeEach(() => {
      root = fs.mkdtempSync(nodePath.join(os.tmpdir(), "fabr-defaults-test-"));
      runExecution = new ExecutionContext(new BuildCache(root, testLog), testLog, EMPTY_FILESET, EMPTY_FILESET);
    });
    afterEach(() => deleteTreeSync(root));

    /** Build target `t` from a source declaring the targetdefs and the target,
     * yielding its content (for the rules that turn a property into a file). */
    async function build(input: string): Promise<FileSet> {
      const errors: string[] = [];
      const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
      const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
      expect(errors).to.deep.equal([]);
      const sources = await model.getConfig(Constraints.of({}), runExecution).materialize(writtenOnCommandLine("t"));
      return sources[0] as FileSet;
    }

    it("Supplies an unwritten STRING property from the targetdef's default", async () => {
      const files = await build("targetdef test_file { content = STRING default from the schema; }\n" + "test_file t { }\n");
      expect(await files.readFile("f.txt")).to.equal("from the schema");
    });

    it("Prefers a written value over the default", async () => {
      const files = await build(
        "targetdef test_file { content = STRING default from the schema; }\n" + "test_file t { content = written; }\n"
      );
      expect(await files.readFile("f.txt")).to.equal("written");
    });

    it("Substitutes globals in a default under the using target's context", async () => {
      const files = await build(
        "targetdef test_file { content = STRING default v${VERSION}; }\n" + "VERSION = 2.1;\n" + "test_file t { }\n"
      );
      expect(await files.readFile("f.txt")).to.equal("v2.1");
    });

    it("Supplies an unwritten FILES property from the default, resolving its references", async () => {
      lastDeps = undefined;
      await build(
        "targetdef test_file { content = STRING; }\n" +
          "targetdef test_good { deps = PACKAGES default fallback; }\n" +
          "test_file fallback { content = defaulted; }\n" +
          "test_good t { }\n"
      );
      expect(await lastDeps!.readFile("f.txt")).to.equal("defaulted");
    });

    it("Supplies an unwritten MAP property from the default", async () => {
      lastMap = undefined;
      await build("targetdef test_map { defines = MAP default { DEBUG = false; } }\n" + "test_map t { }\n");
      expect(lastMap).to.deep.equal([["DEBUG", ["false"]]]);
    });

    it("Supplies an unwritten REWRITE property from the default", async () => {
      lastRewrite = undefined;
      await build("targetdef test_rw { out = REWRITE default *.entry.js -> *.min.js; }\n" + "test_rw t { }\n");
      expect(lastRewrite).to.deep.equal(["a.min.js", "b.min.js", undefined]);
    });

    it("Supplies a sub-target's absent input from its type's default", async () => {
      /* The footgun this closes: a sub-target reads through the same accessors as
       * a declared target, so a type whose schema declares a default must get it
       * whether the rule composing the bag supplied the key or not. */
      const files = await build(
        "targetdef test_sub { data = STRING default from the schema; }\n" +
          "targetdef test_default_composer { }\n" +
          "test_default_composer t { }\n"
      );
      expect(await files.readFile("out.txt")).to.equal("from the schema");
    });

    it("Reports a default that resolves back to its own target as a cycle", async () => {
      /* A default is resolved against the using target, so a self-reference in one
       * closes a cycle exactly as a written value would — it must be diagnosed,
       * not recursed into. */
      try {
        await build("targetdef test_good { deps = PACKAGES default t; }\n" + "test_good t { }\n");
        expect.fail("expected target t to fail");
      } catch (err) {
        expect(circularOf(err).name).to.equal("t");
      }
    });

    it("Reads a sub-target's REWRITE input from the Names the composer supplied", async () => {
      /* A rule that has computed exact name pairs states them as literal renames
       * and gets first-match-wins for free — the same semantics a written
       * REWRITE property has, since it is the same value one resolves to. */
      lastRewrite = undefined;
      await build("targetdef test_rw { out = REWRITE; }\n" + "targetdef test_rw_composer { }\n" + "test_rw_composer t { }\n");
      /* Each literal rename answers its own name, and a name none of them
       * selects maps to nothing — passthrough, for the rule to decide. */
      expect(lastRewrite).to.deep.equal(["one.js", "two.js", undefined]);
    });

    it("Reads a sub-target's MAP input from the map the composer supplied", async () => {
      /* A sub-target takes what any target takes: the composer passes on the
       * map it resolved, and the sub-rule reads it with the same accessor. */
      lastMap = undefined;
      await build(
        "targetdef test_map { defines = MAP; }\n" +
          "targetdef test_map_composer { defines = MAP; }\n" +
          "test_map_composer t { defines = { MODE = fast; FLAGS = a b; } }\n"
      );
      expect([...lastMap!]).to.deep.equal([
        ["MODE", ["fast"]],
        ["FLAGS", ["a", "b"]],
      ]);
    });

    it("Reads a sub-target's COMMAND input from the command the composer supplied", async () => {
      /* The composer passes the command on unresolved, so the sub-target's own
       * read resolves the tool and expands the glob over ITS sources. */
      lastCommand = undefined;
      await build(
        "targetdef test_tool_repo { }\n" +
          "targetdef test_cmd { run = COMMAND; }\n" +
          "targetdef test_cmd_composer { run = COMMAND; }\n" +
          "test_tool_repo tools { }\n" +
          "test_cmd_composer t { run = tools:fmt --check *.txt | tools:count > report; }\n"
      );
      expect(lastCommand).to.deep.equal([
        [
          { args: ["--check", "a.txt", "b.txt"], stdout: undefined },
          { args: [], stdout: "report" },
        ],
      ]);
    });

    it("Reads a command's words joined by '&&' as a command list", async () => {
      lastCommand = undefined;
      await build(
        "targetdef test_tool_repo { }\n" +
          "targetdef test_cmd { run = COMMAND; }\n" +
          "targetdef test_cmd_composer { run = COMMAND; }\n" +
          "test_tool_repo tools { }\n" +
          "test_cmd_composer t { run = tools:fmt *.md && tools:count a.txt && tools:sum *.txt > report; }\n"
      );
      expect(lastCommand).to.deep.equal([
        [{ args: ["c.md"], stdout: undefined }],
        [{ args: ["a.txt"], stdout: undefined }],
        [{ args: ["a.txt", "b.txt"], stdout: "report" }],
      ]);
    });

    it("Prefers a sub-target's supplied input over its type's default", async () => {
      const files = await build(
        "targetdef test_sub { data = STRING default from the schema; }\n" +
          "targetdef test_composer { content = STRING; }\n" +
          "test_composer t { content = supplied; }\n"
      );
      expect(await files.readFile("out.txt")).to.equal("supplied");
    });
  });

  it("Resolves a MAP property to an ordered, substituted key -> string-list map", async () => {
    lastMap = undefined;
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input =
      "targetdef test_map { defines = MAP; }\n" +
      "NAME = production;\n" +
      "test_map t { defines = { process.env.NODE_ENV = ${NAME}; DEBUG = false; } }\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);

    await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("t"));
    expect(lastMap).to.deep.equal([
      ["process.env.NODE_ENV", ["production"]],
      ["DEBUG", ["false"]],
    ]);
  });

  it("Resolves nested blocks to sub-maps and block lists to arrays of maps", async () => {
    lastMap = undefined;
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input =
      "targetdef test_map { defines = MAP; }\n" +
      "test_map t { defines = { repository = { type = git; url = ${U}; }; maintainers = { name = a; } { name = b; }; }; }\n" +
      "U = example.com;\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);

    await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("t"));
    expect(lastMap).to.deep.equal([
      [
        "repository",
        new Map([
          ["type", ["git"]],
          ["url", ["example.com"]],
        ]),
      ],
      ["maintainers", [new Map([["name", ["a"]]]), new Map([["name", ["b"]]])]],
    ]);
  });

  it("Splices a shared map into a block, later entries winning in written order", async () => {
    lastMap = undefined;
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input =
      "targetdef test_map { defines = MAP; }\n" +
      "SHARED = { license = gpl3; description = generic; }\n" +
      "test_map t { defines = { before = x; SHARED; description = specific; }; }\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);

    await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("t"));
    /* The splice lands at its written position; the later literal entry
     * overrides the spliced `description`. */
    expect(lastMap).to.deep.equal([
      ["before", ["x"]],
      ["license", ["gpl3"]],
      ["description", ["specific"]],
    ]);
  });

  it("Records ghost origins through a splice (entry decl + via-hop)", async () => {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input =
      "targetdef test_map { defines = MAP; }\n" +
      "SHARED = { license = gpl3; }\n" +
      "test_map t { defines = { SHARED; description = own; }; }\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);

    let map: PropertyMap | undefined;
    testMapObserver = resolved => {
      map = resolved;
    };
    await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("t"));
    testMapObserver = undefined;

    /* license arrived via the SHARED splice: origin names the written entry in
     * the shared block plus one via-hop; the literal entry has no hops. */
    const licenseOrigin = map && mapEntryOrigin(map, "license");
    expect(licenseOrigin && licenseOrigin.entry.name.toBaseString()).to.equal("license");
    expect(licenseOrigin?.via).to.have.lengthOf(1);
    const ownOrigin = map && mapEntryOrigin(map, "description");
    expect(ownOrigin && ownOrigin.entry.name.toBaseString()).to.equal("description");
    expect(ownOrigin?.via).to.deep.equal([]);
  });

  it("Fails a splice cycle", async () => {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input = "targetdef test_map { defines = MAP; }\n" + "A = { B; }\n" + "B = { A; }\n" + "test_map t { defines = A; }\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);

    let caught: Error | undefined;
    await model
      .getConfig(Constraints.of({}), execution)
      .materialize(writtenOnCommandLine("t"))
      .catch((err: Error) => {
        caught = err;
      });
    const cause = caught instanceof DependencyFailedError ? caught.cause : caught;
    expect(cause?.message).to.match(/Circular map reference/);
  });

  it("Resolves a MAP property written as a bare reference to a shared block", async () => {
    lastMap = undefined;
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input =
      "targetdef test_map { defines = MAP; }\n" +
      "SHARED = { license = gpl3; owner = ${WHO}; };\n" +
      "WHO = nathan;\n" +
      "test_map t { defines = SHARED; }\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);

    await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("t"));
    /* The shared block's `${WHO}` resolves under the consuming build's config. */
    expect(lastMap).to.deep.equal([
      ["license", ["gpl3"]],
      ["owner", ["nathan"]],
    ]);
  });

  it("Fails a MAP reference that does not name a map property", async () => {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input = "targetdef test_map { defines = MAP; }\n" + "test_map t { defines = missing; }\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);

    let caught: Error | undefined;
    await model
      .getConfig(Constraints.of({}), execution)
      .materialize(writtenOnCommandLine("t"))
      .catch((err: Error) => {
        caught = err;
      });
    /* The reference failure is wrapped by the target boundary; its cause carries
     * the map-reference message. */
    const cause = caught instanceof DependencyFailedError ? caught.cause : caught;
    expect(cause?.message).to.match(/does not name a map property/);
  });

  it("Rejects ${...}-interpolating a map property, with the bare-name hint", async () => {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input =
      "targetdef test_map { defines = MAP; }\n" + "SHARED = { license = gpl3; };\n" + "test_map t { defines = ${SHARED}; }\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);

    let caught: Error | undefined;
    await model
      .getConfig(Constraints.of({}), execution)
      .materialize(writtenOnCommandLine("t"))
      .catch((err: Error) => {
        caught = err;
      });
    const cause = caught instanceof DependencyFailedError ? caught.cause : caught;
    expect(cause?.message).to.match(/'SHARED' is a map and cannot be used as a string/);
  });

  it("Rejects resolving a map property as files", async () => {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input = "SHARED = { license = gpl3; };\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);

    /* `fabr cat SHARED` / `deps = SHARED` territory: a bare name resolving to a
     * block-valued property decl in files context. */
    let caught: Error | undefined;
    await model
      .getConfig(Constraints.of({}), execution)
      .materialize(writtenOnCommandLine("SHARED"))
      .catch((err: Error) => {
        caught = err;
      });
    expect(caught?.message).to.match(/'SHARED' is a map and cannot be used as files/);
  });

  it("Resolves an absent MAP property to an empty map", async () => {
    lastMap = undefined;
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input = "targetdef test_map { defines = MAP; }\n" + "test_map t { }\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);

    await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("t"));
    expect(lastMap).to.deep.equal([]);
  });

  /* The wildcard rules are the parser's (they read only the written name — see
   * Parser.test); what needs the REWRITE *type* is checked here. */
  it("Rejects REWRITE values that violate the type's rules", () => {
    const cases: Array<[string, string]> = [
      ["test_rw t { out = *.js; }", "must be a literal constant"],
      ["test_rw t { out = a:b -> c; }", "REWRITE selector cannot contain ':'"],
      ["test_rw t { out = a<K=v> -> c; }", "REWRITE selector cannot carry constraints"],
    ];
    for (const [decl, fragment] of cases) {
      const errors: string[] = [];
      const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
      toBuildModel(
        [parseBuildString(EMPTY_FILESET, "TEST.fabr", "targetdef test_rw { out = REWRITE; }\n" + decl + "\n", logger)],
        logger,
        testContributions
      );
      expect(errors.join("\n"), decl).to.contain(fragment);
    }
  });

  it("Resolves external references jointly at the consuming target", async () => {
    batchCalls.length = 0;
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input =
      "targetdef test_repo { }\n" +
      "targetdef test_good { deps = PACKAGES; }\n" +
      "test_repo repo { }\n" +
      "x = repo:one;\n" +
      "test_good a { deps = x repo:two; }\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);

    await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("a"));
    /* Both references delivered — the one reached through the property
     * expansion of 'x' as well as the direct one */
    expect(batchCalls.map(call => call.name).sort()).to.deep.equal(["one", "two"]);
    expect(lastDeps && [...lastDeps].map(([path]) => path).sort()).to.deep.equal(["one/data.txt", "two/data.txt"]);
  });

  it("Fetches a deferring lookup's reference only when its collection is given its content", async () => {
    batchCalls.length = 0;
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input =
      "targetdef test_deferring_repo { }\n" +
      "targetdef test_good { deps = PACKAGES; }\n" +
      "test_deferring_repo repo { }\n" +
      "test_deferring_repo other { }\n" +
      "x = repo:one;\n" +
      "y = repo:two;\n" +
      "test_good a { deps = x y:repo/*.txt other:three; }\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);
    const config = model.getConfig(Constraints.of({}), execution);

    const [node] = (await config.resolve(writtenOnCommandLine("x"))).denoted;
    expect(node).to.be.instanceOf(ResolvedNode);
    expect(batchCalls).to.deep.equal([]);

    await config.materialize(writtenOnCommandLine("a"));
    expect(batchCalls.map(call => `${call.repo}:${call.name}`).sort()).to.deep.equal(["other:three", "repo:one", "repo:two"]);
    expect(lastDeps && [...lastDeps].map(([path]) => path).sort()).to.deep.equal(["other/three.txt", "repo/one.txt", "repo/two.txt"]);
  });

  it("Chains what targets pass on through a deferring lookup's package, fetching it only when built", async () => {
    batchCalls.length = 0;
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input =
      "targetdef test_deferring_repo { }\n" +
      "targetdef test_layered { base = PACKAGES; }\n" +
      "test_deferring_repo repo { }\n" +
      "test_layered lower { base = repo:one; }\n" +
      "test_layered upper { base = lower; }\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);
    const config = model.getConfig(Constraints.of({}), execution);

    const [lower] = requirementsOf(await config.resolve(writtenOnCommandLine("upper"))).get("dependencies")!;
    expect(ownRequirements(lower)).to.not.equal(undefined);
    const [image] = (lower as ResolvedNode).packages;
    expect(image).to.be.instanceOf(ResolvedNode);
    expect((image as ResolvedNode).packageId).to.equal("repo/one@1");
    expect(batchCalls).to.deep.equal([]);

    await config.materialize(writtenOnCommandLine("upper"));
    expect(lastDeps && [...lastDeps].map(([path]) => path)).to.deep.equal(["lower.txt"]);
    expect([...new Set(batchCalls.map(call => `${call.repo}:${call.name}`))]).to.deep.equal(["repo:one"]);
  });

  it("Gathers external references through multiple levels of property indirection", async () => {
    batchCalls.length = 0;
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input =
      "targetdef test_repo { }\n" +
      "targetdef test_good { deps = PACKAGES; }\n" +
      "test_repo repo { }\n" +
      "one = repo:one;\n" +
      "two = repo:two;\n" +
      "mydeps = one two;\n" +
      "test_good a { deps = mydeps; }\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);

    await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("a"));
    expect(batchCalls.map(call => call.name).sort()).to.deep.equal(["one", "two"]);
    expect(lastDeps && [...lastDeps].map(([path]) => path).sort()).to.deep.equal(["one/data.txt", "two/data.txt"]);
  });

  it("Partitions references by repository for resolution", async () => {
    batchCalls.length = 0;
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input =
      "targetdef test_repo { }\n" +
      "targetdef test_good { deps = PACKAGES; }\n" +
      "test_repo repoA { }\n" +
      "test_repo repoB { }\n" +
      "test_good a { deps = repoA:one repoB:two; }\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);

    await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("a"));
    /* Each repository delivers its own references */
    expect(batchCalls.map(call => `${call.repo}:${call.name}`).sort()).to.deep.equal(["repoA:one", "repoB:two"]);
    expect(lastDeps && [...lastDeps].map(([path]) => path).sort()).to.deep.equal(["one/data.txt", "two/data.txt"]);
  });

  it("Suspends projections into external references until resolution", async () => {
    batchCalls.length = 0;
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input =
      "targetdef test_repo { }\n" +
      "targetdef test_good { deps = PACKAGES; }\n" +
      "test_repo repo { }\n" +
      "x = repo:one;\n" +
      "test_good a { deps = x:one/*.txt; }\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);

    await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("a"));
    expect(batchCalls.map(call => call.name)).to.deep.equal(["one"]);
    /* The projection was applied to the resolved files */
    expect(lastDeps && [...lastDeps].map(([path]) => path)).to.deep.equal(["one/data.txt"]);
  });

  it("Keeps the written prefix for slash-form references into a target", async () => {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input =
      "targetdef test_good { deps = PACKAGES; }\n" +
      "targetdef test_file { content = STRING; }\n" +
      "test_file c1 { content = one; }\n" +
      "test_good a { deps = c1/f.txt c1:f.txt; }\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);

    await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("a"));
    /* Slash-form keeps the written name; colon-form strips the prefix */
    expect(lastDeps && [...lastDeps].map(([path]) => path).sort()).to.deep.equal(["c1/f.txt", "f.txt"]);
  });

  it("Keeps the written prefix for slash-form projections into external references", async () => {
    batchCalls.length = 0;
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input =
      "targetdef test_repo { }\n" +
      "targetdef test_good { deps = PACKAGES; }\n" +
      "test_repo repo { }\n" +
      "x = repo:one;\n" +
      "test_good a { deps = x/one/*.txt; }\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);

    await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("a"));
    expect(batchCalls.map(call => call.name)).to.deep.equal(["one"]);
    expect(lastDeps && [...lastDeps].map(([path]) => path)).to.deep.equal(["x/one/data.txt"]);
  });

  it("Get String Property", async () => {
    await expect(testGetProperty("a = b c; d = ${a};", "a")).to.eventually.deep.equal(["b", "c"]);
    await expect(testGetProperty("a = b c; d = ${a};", "d")).to.eventually.deep.equal(["b c"]);
    await expect(testGetProperty("a = b c; d = ${a} ${a};", "d")).to.eventually.deep.equal(["b c", "b c"]);
    await expect(testGetProperty("a = b c; d = a${a};", "d", { a: "QUUX" })).to.eventually.deep.equal(["aQUUX"]);
  });

  it("Reads a value's <k=v> as part of its text", async () => {
    await expect(testGetProperty("default K = a; g = foo<K=V>; h = ${g};", "g")).to.eventually.deep.equal(["foo<K=V>"]);
    await expect(testGetProperty("default K = a; g = foo<K=V>; h = ${g};", "h")).to.eventually.deep.equal(["foo<K=V>"]);
    /* The requirement does not configure the value's own substitutions. */
    await expect(testGetProperty("default K = a; g = ${K}<K=b>;", "g")).to.eventually.deep.equal(["a<K=b>"]);
  });

  it("Reads ${NAME<k=v>} under the requirement", async () => {
    const input = "default K = a; default L = x; X = b; g = ${K}${K<K=b>}; h = ${K<K=${X}, L=y>}; i = ${L<K=b>};";
    await expect(testGetProperty(input, "g")).to.eventually.deep.equal(["ab"]);
    await expect(testGetProperty(input, "h")).to.eventually.deep.equal(["b"]);
    await expect(testGetProperty(input, "i")).to.eventually.deep.equal(["x"]);
    /* Inside double quotes too. */
    await expect(testGetProperty('default K = a; g = "v ${K<K=b>}";', "g")).to.eventually.deep.equal(["v b"]);
  });

  it("Reads a guarded declaration under a ${NAME<k=v>} requirement", async () => {
    const input = "default K = a; V<K=b> = guarded; V<K=a> = plain; g = ${V<K=b>} ${V};";
    await expect(testGetProperty(input, "g")).to.eventually.deep.equal(["guarded", "plain"]);
  });

  it("Fails a reference substituted with its <k=v>, as the literal name it is", async () => {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input =
      "targetdef test_good { deps = PACKAGES; }\n" +
      "targetdef test_package { }\n" +
      "default FLAVOR = plain;\n" +
      "test_package core { }\n" +
      "G = core<FLAVOR=fancy>;\n" +
      "test_good a { deps = ${G}; }\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);

    try {
      await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("a"));
      expect.fail("expected target a to fail");
    } catch (err) {
      expect(err).to.be.instanceOf(DependencyFailedError);
      const cause = (err as DependencyFailedError).cause;
      expect(cause).to.be.instanceOf(NameResolutionError);
      expect(cause.message).to.equal("Unable to resolve 'core<FLAVOR=fancy>'");
    }
  });

  it("Collects an evaluation's requirements into one joint batch across properties and globals", async () => {
    batchCalls.length = 0;
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input =
      "targetdef test_repo { }\n" +
      "targetdef test_joint { adeps = PACKAGES; bdeps = PACKAGES; }\n" +
      "test_repo repo { }\n" +
      "JOINT_GLOBAL = repo:three;\n" +
      "test_joint a { adeps = repo:one; bdeps = repo:two; }\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);

    await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("a"));
    /* One batch for the whole evaluation — not one per property/global */
    expect(batchCalls.map(call => call.name).sort()).to.deep.equal(["one", "three", "two"]);
    expect(lastDeps && [...lastDeps].map(([path]) => path).sort()).to.deep.equal(["one/data.txt", "three/data.txt", "two/data.txt"]);
  });

  describe("A requirement read to build with and to run with", () => {
    /* lib requires x to compile against, and x and y to run. */
    let root: string;
    let splitExecution: ExecutionContext;
    beforeEach(() => {
      root = fs.mkdtempSync(nodePath.join(os.tmpdir(), "fabr-split-test-"));
      splitExecution = new ExecutionContext(new BuildCache(root, testLog), testLog, EMPTY_FILESET, EMPTY_FILESET);
      readerRequirements.clear();
      readerRequirements.set("lib@1.0.0", [{ name: "x", versionConstraint: "^1.0.0" }]);
      readerRequirements.set("lib@1.0.0 run", [
        { name: "x", versionConstraint: "^1.0.0" },
        { name: "y", versionConstraint: "^1.0.0" },
      ]);
      lastSplit = undefined;
    });
    afterEach(() => {
      readerRequirements.clear();
      deleteTreeSync(root);
    });

    const input =
      "targetdef test_reader { }\n" +
      "targetdef test_split { deps = PACKAGES; }\n" +
      "targetdef test_split_twice { deps = PACKAGES; }\n" +
      "test_reader @reg { }\n" +
      "test_split app { deps = @reg:lib; }\n" +
      "targetdef test_catalog { deps = PACKAGES; }\n" +
      "test_catalog @cat { deps = @reg:lib; }\n" +
      "test_split viacatalog { deps = @cat:lib; }\n" +
      "test_split_twice twice { deps = @reg:lib; }\n";

    function configOf(): BuildContext {
      const errors: string[] = [];
      const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
      const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
      expect(errors).to.deep.equal([]);
      return model.getConfig(Constraints.of({ [BUILD_OPERATION]: "build" }), splitExecution);
    }

    it("resolves each collection for its operation, as a separate graph", async () => {
      await configOf().materialize(writtenOnCommandLine("app"));
      expect(lastSplit).to.deep.equal({ compile: ["lib", "x"], install: ["lib", "x", "y"] });
    });

    it("resolves a catalog's member for each collection that asks for it", async () => {
      await configOf().materialize(writtenOnCommandLine("viacatalog"));
      expect(lastSplit).to.deep.equal({ compile: ["lib", "x"], install: ["lib", "x", "y"] });
    });

    it("passes a built package's edges for one collection on to that collection alone", async () => {
      const errors: string[] = [];
      const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
      const scoped =
        "targetdef test_scoped { deps = PACKAGES; runtime_deps = PACKAGES; compile_api_deps = PACKAGES; }\n" +
        "targetdef test_split { deps = PACKAGES; }\ntargetdef test_package { }\n" +
        "test_package lib { }\ntest_package driver { }\ntest_package annotations { }\n" +
        "test_scoped mylib { deps = lib; runtime_deps = driver; compile_api_deps = annotations; }\n" +
        "test_split app { deps = mylib; }\n";
      const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", scoped, logger)], logger, testContributions);
      expect(errors).to.deep.equal([]);
      await model.getConfig(Constraints.of({ [BUILD_OPERATION]: "build" }), splitExecution).materialize(writtenOnCommandLine("app"));
      expect(lastSplit).to.deep.equal({ compile: ["annotations", "lib", "mylib"], install: ["driver", "lib", "mylib"] });
    });

    it("resolves a tool for run, whatever the operation of the target reading it", async () => {
      const errors: string[] = [];
      const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
      const tools =
        "targetdef test_reader { }\ntest_reader @reg { }\ntargetdef test_version { }\n" +
        "targetdef test_tool_user { tool = FILES; processors = PACKAGES; }\n" +
        "test_tool_user app { tool = @reg:lib:1.0.0; processors = @reg:proc:1.0.0; }\n";
      const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", tools, logger)], logger, testContributions);
      expect(errors).to.deep.equal([]);
      requirementsAsked.length = 0;
      await model.getConfig(Constraints.of({ [BUILD_OPERATION]: "build" }), splitExecution).materialize(writtenOnCommandLine("app"));
      /* The version and its program each resolve the tool's closure: both for run. */
      expect(
        [...new Set(requirementsAsked.filter(asked => asked.startsWith("lib@") || asked.startsWith("proc@")))].sort()
      ).to.deep.equal(["lib@1.0.0 run", "proc@1.0.0 run"]);
    });

    it("carries each requirement an instance declares for one usage to a collection of that usage alone", async () => {
      readerRequirements.set("lib@1.0.0 undefined", [
        { name: "x", versionConstraint: "^1.0.0" },
        { name: "y", versionConstraint: "^1.0.0", usage: "run" },
      ]);
      const reader = new TestReader("reg", "build", "@reg");
      const node = await instantiatePackage(reader, reader.lookup(Name.fromLiteral("lib:1.0.0")) as ResolvableRef);
      expect(node.dependencies.map(dep => [dep.reference.localName, dep.usage])).to.deep.equal([
        ["x", undefined],
        ["y", "run"],
      ]);
      const [compiled] = sidedNodes([node], "build", new Map());
      expect((compiled as ResolvedNode).dependencies.map(dep => dep.reference.localName)).to.deep.equal(["x"]);
      const [run] = sidedNodes([node], "run", new Map());
      expect(run).to.equal(node);
    });

    it("leaves an edge for the other collection out of a node a projection pends over", () => {
      const nodeOf = (name: string, deps: ResolvedNode[] = [], usage = new Map<string, UsedFor>()): ResolvedNode =>
        new ResolvedNode(
          { key: name, files: () => Computable.resolve(EMPTY_FILESET) },
          name,
          "1.0.0",
          dependenciesOn(...deps).map(dep => {
            const only = usage.get(dep.reference.localName);
            return only === undefined ? dep : { ...dep, usage: only };
          })
        );
      const lib = nodeOf("lib", [nodeOf("driver"), nodeOf("api")], new Map<string, UsedFor>([["driver", "run"]]));
      const [projected] = sidedNodes([new ProjectedPackage(lib, [])], "build", new Map());
      expect(projected).to.be.instanceOf(ProjectedPackage);
      expect((projected as ProjectedPackage).base.packages.map(pkg => pkg.packageName)).to.deep.equal(["api"]);
    });

    it("refuses a requirement stated for both", async () => {
      const refused = await Promise.resolve(configOf().materialize(writtenOnCommandLine("twice"))).then(
        () => undefined,
        (err: unknown) => {
          let cause = err;
          while (cause instanceof DependencyFailedError || cause instanceof ReferenceFailedError) {
            cause = cause.cause;
          }
          return (cause as Error).message;
        }
      );
      expect(refused).to.contain("the requirement 'deps' is stated for both build and run");
    });
  });

  describe("A requirement read as packages of one format", () => {
    let root: string;
    let formatExecution: ExecutionContext;
    beforeEach(() => {
      root = fs.mkdtempSync(nodePath.join(os.tmpdir(), "fabr-format-test-"));
      formatExecution = new ExecutionContext(new BuildCache(root, testLog), testLog, EMPTY_FILESET, EMPTY_FILESET);
    });
    afterEach(() => deleteTreeSync(root));

    const input =
      "targetdef test_reader { }\ntargetdef test_versioned_reader { }\ntargetdef test_catalog { deps = PACKAGES; }\n" +
      "targetdef test_formatted { deps = PACKAGES; }\ntargetdef test_package { }\n" +
      "test_reader @reg { }\ntest_versioned_reader @ver { }\n" +
      "test_catalog @cat { deps = @reg:lib; }\ntest_catalog @vcat { deps = @ver:other:1.0.0; }\n" +
      "targetdef test_made { srcs = PACKAGES; }\ntest_made madeok { srcs = @reg:y; }\ntest_made madebad { srcs = @ver:other:1.0.0; }\n" +
      "test_package built { }\n" +
      "test_formatted ok { deps = @reg:x @cat:lib built madeok; }\n" +
      "test_formatted made { deps = madebad; }\n" +
      "test_formatted direct { deps = @ver:other:1.0.0; }\n" +
      "test_formatted catalogued { deps = @vcat:other; }\n";

    function refusal(name: string): Promise<string | undefined> {
      const errors: string[] = [];
      const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
      const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
      expect(errors).to.deep.equal([]);
      return Promise.resolve(
        model.getConfig(Constraints.of({ [BUILD_OPERATION]: "build" }), formatExecution).materialize(writtenOnCommandLine(name))
      ).then(
        () => undefined,
        (err: unknown) => {
          let cause = err;
          while (
            cause instanceof DependencyFailedError ||
            cause instanceof ReferenceFailedError ||
            cause instanceof RequirementResolutionError
          ) {
            cause = cause.cause;
          }
          return (cause as Error).message;
        }
      );
    }

    it("takes the format's packages, directly, through a catalog, or made from one, and a build that declares no format", async () => {
      expect(await refusal("ok")).to.equal(undefined);
    });

    it("refuses a package of another format, directly, through a catalog, or as the one package a target is made from", async () => {
      expect(await refusal("direct")).to.equal("'@ver:other:1.0.0' is no test package");
      expect(await refusal("catalogued")).to.equal("'@vcat:other' is no test package");
      expect(await refusal("made")).to.equal("'madebad' is no test package");
    });
  });

  describe("A package whose closure needs two versions of one package", () => {
    /* tool needs a and b, which need x at ^2.0.0 and (through y) at ^1.0.0:
     * no one version of x is both. A target linked against it is refused for
     * it. A program is a sealed install, so whatever launches one is not:
     * a rule reading it as a tool, by property or by global, and the run verb. */
    let root: string;
    let runExecution: ExecutionContext;
    beforeEach(() => {
      /* Own cache root: a reader's resolution is memoized through the cache. */
      root = fs.mkdtempSync(nodePath.join(os.tmpdir(), "fabr-closure-test-"));
      runExecution = new ExecutionContext(new BuildCache(root, testLog), testLog, EMPTY_FILESET, EMPTY_FILESET);
      readerRequirements.clear();
      readerRequirements.set("tool@1.0.0", [
        { name: "a", versionConstraint: "^1.0.0" },
        { name: "b", versionConstraint: "^1.0.0" },
      ]);
      readerRequirements.set("a@1.0.0", [{ name: "x", versionConstraint: "^2.0.0" }]);
      readerRequirements.set("b@1.0.0", [{ name: "y", versionConstraint: "1.0.0" }]);
      readerRequirements.set("y@1.0.0", [{ name: "x", versionConstraint: "^1.0.0" }]);
    });
    afterEach(() => deleteTreeSync(root));

    const input =
      "targetdef test_reader { }\n" +
      "targetdef test_version { }\n" +
      "targetdef test_good { deps = PACKAGES; }\n" +
      "targetdef test_tool { tool = PACKAGES; }\n" +
      "targetdef test_globalrunnable { }\n" +
      "test_reader @reg { }\n" +
      "TOOLGLOBAL = @reg:tool;\n" +
      "test_good linked { deps = @reg:tool; }\n" +
      "test_tool byproperty { tool = @reg:tool; }\n" +
      "test_globalrunnable byglobal { }\n";
    const REFUSED = "Resolution requires multiple versions of the same package:";

    /** Materialize `name` under `operation`: "accepted", or the first line of
     * the failure under the target boundaries around it. */
    function outcome(name: string, operation = "build"): Promise<string> {
      const errors: string[] = [];
      const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
      const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
      expect(errors).to.deep.equal([]);
      return Promise.resolve(
        model.getConfig(Constraints.of({ [BUILD_OPERATION]: operation }), runExecution).materialize(writtenOnCommandLine(name))
      ).then(
        () => "accepted",
        (err: unknown) => {
          let cause = err;
          while (cause instanceof DependencyFailedError || cause instanceof ReferenceFailedError) {
            cause = cause.cause;
          }
          return (cause as Error).message.split("\n")[0];
        }
      );
    }

    it("is refused where a target depends on it", async () => {
      expect(await outcome("linked")).to.equal(REFUSED);
    });

    it("is accepted where a rule reads it as a tool, by property or by global", async () => {
      expect(await outcome("byproperty")).to.equal("accepted");
      expect(await outcome("byglobal")).to.equal("accepted");
    });

    it("is no conflict where a repository's own target is the version a catalog selected", async () => {
      const errors: string[] = [];
      const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
      const text =
        "MODE = m;\ntargetdef test_reader { }\ntargetdef test_catalog { deps = PACKAGES; }\ntargetdef test_ns_repo { }\n" +
        "targetdef test_carrier { deps = PACKAGES; }\ntest_reader @reg { }\ntest_ns_repo @home { }\n" +
        "test_catalog @cat { deps = @reg:a:1.0.0 @reg:x:1.0.0; }\ntest_carrier app { deps = @cat:a @home:x; }\n";
      const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", text, logger)], logger, testContributions);
      expect(errors).to.deep.equal([]);
      readerRequirements.clear();
      const [built] = await model
        .getConfig(Constraints.of({ [BUILD_OPERATION]: "build" }), runExecution)
        .materialize(writtenOnCommandLine("app"));
      expect((built as PackageFileSet).packages.map(pkg => pkg.packageId).sort()).to.deep.equal(["a@1.0.0", "x@1.0.0"]);
    });

    it("is accepted where it is the program named to run", async () => {
      expect(await outcome("@reg:tool", "run")).to.equal("accepted");
    });
  });

  it("Resolves a tool for the host, whatever the configuration targets", () => {
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), "fabr-run-overrides-test-"));
    try {
      const execution = new ExecutionContext(new BuildCache(root, testLog), testLog, EMPTY_FILESET, EMPTY_FILESET);
      const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", "", testLog)], testLog, testContributions);
      const config = internal(
        model.getConfig(Constraints.of({ HOST: "arm64-apple-darwin", TARGET: "x86_64-unknown-linux-gnu" }), execution)
      );
      const overrides = config.runOverrides();
      expect(overrides.get("TARGET")).to.equal("arm64-apple-darwin");
      expect(overrides.get(BUILD_OPERATION)).to.equal("run");
      const run = internal(config.getRunContext());
      expect(run.getConstraint("TARGET")).to.equal("arm64-apple-darwin");
      expect(run.getConstraint(BUILD_OPERATION)).to.equal("run");
    } finally {
      deleteTreeSync(root);
    }
  });

  it("Reads plain files named as a tool as a program launched directly", async () => {
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), "fabr-plain-tool-test-"));
    try {
      const execution = new ExecutionContext(new BuildCache(root, testLog), testLog, EMPTY_FILESET, EMPTY_FILESET);
      const source = new FileSet(new Map([["bin/tool", new MemoryFile(Buffer.from("#!/bin/sh\n"), 0o755)]]));
      const input = "targetdef test_toolline { }\nTOOLGLOBAL = bin/tool;\ntest_toolline t { }\n";
      const model = toBuildModel([parseBuildString(source, "TEST.fabr", input, testLog)], testLog, testContributions);
      lastCommandLine = undefined;
      await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("t"));
      expect(lastCommandLine).to.deep.equal([{ installFile: "bin/tool" }, "x"]);
    } finally {
      deleteTreeSync(root);
    }
  });

  it("Caches build steps at the boundary and announces only real work", async () => {
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), "fabr-boundary-test-"));
    const input = "targetdef test_parent { content = STRING; }\ntest_parent a { content = hello; }\n";
    leafRuns = 0;
    try {
      const run = async (): Promise<string[]> => {
        const errors: string[] = [];
        const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
        const events: string[] = [];
        const runExecution = new ExecutionContext(new BuildCache(root, testLog), testLog, EMPTY_FILESET, EMPTY_FILESET);
        runExecution.onBuildEvent(event => events.push(event.kind));
        const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
        expect(errors).to.deep.equal([]);
        await model.getConfig(Constraints.of({}), runExecution).materialize(writtenOnCommandLine("a"));
        return events;
      };

      /* Cold: the leaf evaluate runs once; its action is one task, reported
       * from start to end */
      const first = await run();
      expect(leafRuns).to.equal(1);
      expect(first).to.deep.equal(["task-start", "task-end"]);

      /* Warm (fresh model + execution, same cache): served entirely from the
       * entry — no rule evaluate runs, nothing is announced */
      const second = await run();
      expect(leafRuns).to.equal(1);
      expect(second).to.deep.equal([]);
    } finally {
      deleteTreeSync(root);
    }
  });

  it("Ends a task with the annotations it reported, each once", async () => {
    const run = new ExecutionContext(new BuildCache(cacheRoot, testLog), testLog, EMPTY_FILESET, EMPTY_FILESET);
    const annotations: Array<readonly string[] | undefined> = [];
    run.onBuildEvent(event => {
      if (event.kind === "task-end") {
        annotations.push(event.annotations);
      }
    });
    await Promise.resolve(
      run.runTask({ kind: "publish", destination: "@npm:x:1.0.0" }, report => {
        report.annotate("provenance");
        report.annotate("provenance");
        return Computable.resolve(undefined);
      })
    );
    await Promise.resolve(run.runTask({ kind: "publish", destination: "@npm:y:1.0.0" }, () => Computable.resolve(undefined)));
    expect(annotations).to.deep.equal([["provenance"], undefined]);
  });

  it("Builds a sub-target once and reshapes its output in resolution every run", async () => {
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), "fabr-subtarget-test-"));
    const input =
      "targetdef test_sub { data = STRING; }\n" +
      "targetdef test_composer { content = STRING; }\n" +
      "test_composer a { content = shape; }\n";
    leafRuns = 0;
    wrapRuns = 0;
    try {
      const run = async (): Promise<FileSet> => {
        const errors: string[] = [];
        const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
        const runExecution = new ExecutionContext(new BuildCache(root, testLog), testLog, EMPTY_FILESET, EMPTY_FILESET);
        const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
        expect(errors).to.deep.equal([]);
        const sources = await new Promise<SourceRef[]>((resolve, reject) =>
          model.getConfig(Constraints.of({}), runExecution).materialize(writtenOnCommandLine("a")).then(resolve, reject)
        );
        return sources[0] as FileSet;
      };

      /* Cold: the sub-target's leaf builds once; resolution wraps its output */
      const cold = await run();
      expect(leafRuns).to.equal(1);
      expect(wrapRuns).to.equal(1);
      /* Shape is: target provenance → composed-marker → sub-target output */
      expect(cold.origin?.parent?.kind).to.equal("composed-marker");

      /* Warm: the sub-target is a cache hit (leaf did not re-run) but
       * resolution — and its reshaping — runs every evaluation */
      const warm = await run();
      expect(leafRuns).to.equal(1);
      expect(wrapRuns).to.equal(2);
      expect(warm.origin?.parent?.kind).to.equal("composed-marker");
    } finally {
      deleteTreeSync(root);
    }
  });

  it("Rejects a sub-target whose type has no registered targetdef", async () => {
    const input = "targetdef test_orphan_composer { content = STRING; }\n" + "test_orphan_composer a { content = shape; }\n";
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);
    /* test_orphan_sub has a rule but no targetdef, so building it as a sub-target
     * is an internal inconsistency — wrapped to the composing declared target. */
    let caught: Error | undefined;
    await new Promise<void>(resolve =>
      model
        .getConfig(Constraints.of({}), execution)
        .materialize(writtenOnCommandLine("a"))
        .then(
          () => resolve(),
          err => {
            caught = err;
            resolve();
          }
        )
    );
    expect(caught).to.be.instanceOf(Error);
    /* The guard error is wrapped to the composing declared target; walk the
     * cause chain for it. */
    const messages: string[] = [];
    for (let e: unknown = caught; e instanceof Error; e = (e as { cause?: unknown }).cause) {
      messages.push(e.message);
    }
    expect(messages.join(" | ")).to.match(/sub-target type 'test_orphan_sub' has no registered targetdef/);
  });

  it("Interns configurations by constraint value", () => {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", "a = b;", logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);

    expect(model.getConfig(Constraints.of({ x: "1" }), execution)).to.equal(model.getConfig(Constraints.of({ x: "1" }), execution));
    expect(model.getConfig(Constraints.of({ x: "2" }), execution)).to.not.equal(
      model.getConfig(Constraints.of({ x: "1" }), execution)
    );

    /* Configs are per execution context: a fresh run never shares evaluation
     * state with another */
    const other = new ExecutionContext(new BuildCache(cacheRoot, testLog), testLog, EMPTY_FILESET, EMPTY_FILESET);
    expect(model.getConfig(Constraints.of({ x: "1" }), other)).to.not.equal(model.getConfig(Constraints.of({ x: "1" }), execution));
  });

  it("Applies a reference's <k=v> requirement to the referenced target's build", async () => {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    /* `leaf` bakes ${FLAVOR} into its output; the dependant references it once
     * plainly and once with a FLAVOR override, so the override must reach leaf's
     * own evaluation (not the ambient config). */
    const input =
      "targetdef test_good { deps = PACKAGES; }\n" +
      "targetdef test_file { content = STRING; }\n" +
      "default FLAVOR = plain;\n" +
      "test_file leaf { content = ${FLAVOR}; }\n" +
      "test_good plain_root { deps = leaf; }\n" +
      "test_good fancy_root { deps = leaf<FLAVOR=fancy>; }\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);
    const config = model.getConfig(Constraints.of({}), execution);
    const readLeaf = (): Computable<string | undefined> => lastDeps!.get("f.txt").then(file => file?.readString());

    await config.materialize(writtenOnCommandLine("plain_root"));
    expect(await readLeaf()).to.equal("plain");

    await config.materialize(writtenOnCommandLine("fancy_root"));
    expect(await readLeaf()).to.equal("fancy");
  });

  it("A caller's constraint override takes precedence over a reference's own requirement", async () => {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    /* The rule resolves `dep` under an explicit {FLAVOR: caller} override while
     * the reference carries <FLAVOR=ref>; the caller's requirement must win
     * (e.g. a `run` rule forcing BUILD_OPERATION=run over a stray requirement). */
    const input =
      "targetdef test_override { dep = PACKAGES; }\n" +
      "targetdef test_file { content = STRING; }\n" +
      "default FLAVOR = ambient;\n" +
      "test_file leaf { content = ${FLAVOR}; }\n" +
      "test_override root { dep = leaf<FLAVOR=ref>; }\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);

    await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("root"));
    expect(await lastDeps!.get("f.txt").then(file => file?.readString())).to.equal("caller");
  });

  it("A caller's override also wins over a requirement on a GLOBAL's value", async () => {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    /* Same precedence rule, through getGlobalFileProperty: the rule forces
     * {FLAVOR: caller} while the global's written value carries <FLAVOR=ref>.
     * The override must ride as callerOverrides (applied after the
     * requirement), not be demoted to the ambient set (which it would beat). */
    const input =
      "targetdef test_globaltool { }\n" +
      "targetdef test_file { content = STRING; }\n" +
      "default FLAVOR = ambient;\n" +
      "test_file leaf { content = ${FLAVOR}; }\n" +
      "GLOBALTOOL = leaf<FLAVOR=ref>;\n" +
      "test_globaltool root { }\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);

    await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("root"));
    expect(await lastDeps!.get("f.txt").then(file => file?.readString())).to.equal("caller");
  });

  it("A caller's override wins over a requirement on a substitution in a STRING global", async () => {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    /* The rule forces {FLAVOR: caller} while the substitution carries
     * <FLAVOR=ref>, so the override (threaded as callerOverrides, applied last)
     * wins, rather than being folded into ambient, which the requirement would
     * beat. */
    const input =
      "targetdef test_globalstr { }\n" +
      "default FLAVOR = ambient;\n" +
      "GLOBALSTR = ${FLAVOR<FLAVOR=ref>};\n" +
      "test_globalstr root { }\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);

    lastString = undefined;
    await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("root"));
    expect(lastString).to.equal("caller");
  });

  describe("the machine fabr runs on", () => {
    const ENVIRONMENT = new Map([
      ["TOKEN", "s3cret"],
      ["ARCHIVE", "tool.tar.gz"],
      ["EMPTY", ""],
    ]);
    /** Load `input` beside the declarations of a machine `x86_64-linux-gnu` with {@link ENVIRONMENT}. */
    const load = (input: string): { context: InternalBuildContext; errors: string[] } => {
      const errors: string[] = [];
      const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
      const files = [
        ...hostDeclarations("x86_64-linux-gnu", ENVIRONMENT),
        parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger),
      ];
      const model = toBuildModel(files, logger, testContributions);
      return { context: internal(model.getConfig(Constraints.of({}), execution)), errors };
    };
    /** @return the value of `name` in `context`, and as output shows it. */
    const forms = async (context: InternalBuildContext, name: string): Promise<[string, string]> => {
      const value = (await context.getProperty(name)).toString();
      return [value.toUnmaskedString(), value.toDisplayString()];
    };
    const failure = (context: InternalBuildContext, name: string): Promise<string | undefined> =>
      Promise.resolve(context.getProperty(name)).then(
        () => undefined,
        (err: Error) => err.message
      );

    it("declares HOST, and refuses a project's own declaration of it", async () => {
      const { context, errors } = load("TRIPLE = ${HOST};\n");
      expect(errors).to.deep.equal([]);
      expect(await forms(context, "TRIPLE")).to.deep.equal(["x86_64-linux-gnu", "x86_64-linux-gnu"]);
      expect(load("HOST = other;\n").errors.join("\n")).to.contain("Duplicate declaration of property 'HOST'");
    });

    it("reads an environment variable as its value, shown as the substitution written wherever the value goes", async () => {
      const { context, errors } = load(
        "TOKEN = ${ENV.TOKEN};\n" +
          "FLAG = --token=${TOKEN};\n" +
          "STEM = ${ENV.ARCHIVE%%.*};\n" +
          "PLAIN = --token=x;\n" +
          "MISSING = ${ENV.UNSET_VARIABLE};\n"
      );
      expect(errors).to.deep.equal([]);
      expect(await forms(context, "TOKEN")).to.deep.equal(["s3cret", "${ENV.TOKEN}"]);
      /* Through another property, the value keeps its mask. */
      expect(await forms(context, "FLAG")).to.deep.equal(["--token=s3cret", "--token=${ENV.TOKEN}"]);
      /* An edit of a masked value masks the whole result, shown as the edit written. */
      expect(await forms(context, "STEM")).to.deep.equal(["tool", "${ENV.ARCHIVE%%.*}"]);
      expect((await context.getProperty("PLAIN")).toString().isMasked()).to.equal(false);
      expect(await failure(context, "MISSING")).to.contain("'ENV' has no key 'UNSET_VARIABLE'");
    });

    it("gives a substitution's word where its value is unset or empty, as bash does", async () => {
      const { context, errors } = load(
        "DEFAULTED = ${ENV.UNSET_VARIABLE:-fallback};\n" +
          "EMPTIED = ${ENV.EMPTY:-fallback};\n" +
          "KEPT = ${ENV.TOKEN:-fallback};\n" +
          "UNDECLARED = ${NOT_DECLARED:-fallback\\}};\n" +
          "ALTERNATE = x${ENV.TOKEN:+on}x;\n" +
          "NO_ALTERNATE = x${ENV.UNSET_VARIABLE:+on}x;\n" +
          "REQUIRED = ${ENV.TOKEN:?TOKEN must be set};\n" +
          "UNMET = ${ENV.EMPTY:?EMPTY must be set};\n" +
          "UNMET_PLAIN = ${ENV.UNSET_VARIABLE:?};\n"
      );
      expect(errors).to.deep.equal([]);
      expect(await forms(context, "DEFAULTED")).to.deep.equal(["fallback", "fallback"]);
      expect(await forms(context, "EMPTIED")).to.deep.equal(["fallback", "fallback"]);
      expect(await forms(context, "KEPT")).to.deep.equal(["s3cret", "${ENV.TOKEN}"]);
      expect(await forms(context, "UNDECLARED")).to.deep.equal(["fallback}", "fallback}"]);
      expect(await forms(context, "ALTERNATE")).to.deep.equal(["xonx", "xonx"]);
      expect(await forms(context, "NO_ALTERNATE")).to.deep.equal(["xx", "xx"]);
      expect(await forms(context, "REQUIRED")).to.deep.equal(["s3cret", "${ENV.TOKEN}"]);
      expect(await failure(context, "UNMET")).to.contain("EMPTY must be set");
      expect(await failure(context, "UNMET_PLAIN")).to.contain("'ENV.UNSET_VARIABLE' is unset or empty");
    });

    it("refuses ENV used as a whole map, spliced or named, while its entries read", async () => {
      const { context, errors } = load("SPLICED = { ENV; };\nNAMED = ENV;\nOWN = { TOKEN = ${ENV.TOKEN}; };\n");
      expect(errors).to.deep.equal([]);
      for (const name of ["SPLICED", "NAMED"]) {
        const refused = await Promise.resolve(context.lookupGlobalMap(name)).then(
          () => undefined,
          (err: Error) => err.message
        );
        expect(refused).to.equal("'ENV' is read only an entry at a time, so it cannot be used as a whole map");
      }
      const own = await Promise.resolve(context.lookupGlobalMap("OWN"));
      expect((own.get("TOKEN") as SecureString[]).map(word => word.toDisplayString())).to.deep.equal(["${ENV.TOKEN}"]);
    });

    it("reads an entry of a private map, refuses a property that is no map, and takes an undeclared one as unset", async () => {
      const { context, errors } = load(
        "private PM = { k = pv; };\nA = ${PM.k};\nS = hello;\nB = ${S.k};\nC = ${TYPO.k};\nD = ${TYPO.k:-d};\n"
      );
      expect(errors).to.deep.equal([]);
      expect(await forms(context, "A")).to.deep.equal(["pv", "pv"]);
      expect(await failure(context, "B")).to.match(/^'S' cannot be read as a map: /);
      expect(await failure(context, "C")).to.equal("Unknown property 'TYPO'");
      expect(await forms(context, "D")).to.deep.equal(["d", "d"]);
    });

    it("pins a run's TARGET to the machine's host, or to a HOST constraint, which overrides it", () => {
      const errors: string[] = [];
      const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
      const model = toBuildModel([...hostDeclarations(hostTriple(), new Map())], logger, testContributions);
      expect(
        internal(model.getConfig(Constraints.of({}), execution))
          .runOverrides()
          .get(TARGET)
      ).to.equal(hostTriple());
      const overridden = model.getConfig(Constraints.of({ [HOST]: "riscv64-unknown-linux-gnu" }), execution);
      expect(internal(overridden).runOverrides().get(TARGET)).to.equal("riscv64-unknown-linux-gnu");
    });

    it("pins a run's TARGET and COVERAGE only where they are not constant at the pinned value", () => {
      const host = "aarch64-apple-darwin";
      const pinsOf = (
        text: string,
        constraints: Record<string, string> = {},
        environment = new Map<string, string>()
      ): Array<string | undefined> => {
        const errors: string[] = [];
        const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
        const files = [
          ...hostDeclarations(host, environment),
          parseBuildString(EMPTY_FILESET, "TEST.fabr", "default TARGET = ${HOST};\ndefault COVERAGE = off;\n" + text, logger),
        ];
        const model = toBuildModel(files, logger, testContributions);
        expect(errors).to.deep.equal([]);
        const overrides = internal(model.getConfig(Constraints.of(constraints), execution)).runOverrides();
        expect(overrides.get(BUILD_OPERATION)).to.equal("run");
        return [overrides.get(TARGET), overrides.get(COVERAGE)];
      };
      /* The defaults read the pinned values in every configuration. */
      expect(pinsOf("")).to.deep.equal([undefined, undefined]);
      expect(pinsOf("", { [HOST]: "riscv64-unknown-linux-gnu" })).to.deep.equal([undefined, undefined]);
      expect(pinsOf("", { [TARGET]: host })).to.deep.equal([undefined, undefined]);
      /* Text substituting constant MAP entries, the environment's included. */
      expect(pinsOf("ARCH = { a = aarch64; };\nTARGET = ${ARCH.a}-apple-darwin;\n")).to.deep.equal([undefined, undefined]);
      expect(pinsOf("TARGET = ${ENV.T};\n", {}, new Map([["T", host]]))).to.deep.equal([undefined, undefined]);
      /* Pinned where the value read would differ, or is not known from the model. */
      expect(pinsOf("", { [TARGET]: "x86_64-unknown-linux-gnu" })).to.deep.equal([host, undefined]);
      expect(pinsOf("COVERAGE = on;\n")).to.deep.equal([undefined, "off"]);
      expect(pinsOf("", { [COVERAGE]: "on" })).to.deep.equal([undefined, "off"]);
      expect(pinsOf("TARGET<BUILD_TYPE=release> = x86_64-unknown-linux-gnu;\n")).to.deep.equal([host, undefined]);
      expect(pinsOf("TARGET = ${X};\nX = ${TARGET};\n")).to.deep.equal([host, undefined]);
      expect(pinsOf("TARGET = `echo " + host + "`;\n")).to.deep.equal([host, undefined]);
    });

    it("reads an entry of any MAP property, and refuses one that is a map", async () => {
      const { context, errors } = load("M = { a = one two; sub = { b = c; }; };\nX = ${M.a};\nY = ${M.sub};\nZ = ${M.none:-d};\n");
      expect(errors).to.deep.equal([]);
      expect(await forms(context, "X")).to.deep.equal(["one two", "one two"]);
      expect(await failure(context, "Y")).to.contain("'M.sub' is a map, not a value to substitute");
      expect(await forms(context, "Z")).to.deep.equal(["d", "d"]);
    });
  });

  it("edits a substituted value as one text, as bash does", async () => {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input =
      "default TRIPLE = aarch64-apple-darwin;\n" +
      "IMAGE = ${TRIPLE/-*/-unknown-linux};\n" +
      "FILES = a.tar.gz dir/b.tar.gz;\n" +
      "LISTED = ${FILES// /,};\n" +
      "STEM = ${FILES%%.*};\n" +
      "OTHER = ${TRIPLE<TRIPLE=x86_64-unknown-linux-gnu>%%-*};\n" +
      "default FLAVOR = plain;\n" +
      "default MODE = ref-fast;\n" +
      "PICK<FLAVOR=ref> = picked;\n" +
      "PICK<FLAVOR=plain> = ambient;\n" +
      "PICKED = ${PICK<FLAVOR=${MODE%%-*}>};\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);
    const context = internal(model.getConfig(Constraints.of({}), execution));

    expect((await context.getProperty("IMAGE")).toString().toUnmaskedString()).to.equal("aarch64-unknown-linux");
    /* The words are one text, joined by spaces, before the edit. */
    expect((await context.getProperty("LISTED")).getValues().map(word => word.toUnmaskedString())).to.deep.equal([
      "a.tar.gz,dir/b.tar.gz",
    ]);
    expect((await context.getProperty("STEM")).getValues().map(word => word.toUnmaskedString())).to.deep.equal(["a"]);
    /* The edit applies to the value read under the requirement. */
    expect((await context.getProperty("OTHER")).toString().toUnmaskedString()).to.equal("x86_64");
    /* An edit in a requirement's value is applied before the requirement is. */
    expect((await context.getProperty("PICKED")).toString().toUnmaskedString()).to.equal("picked");
  });

  describe("a default target beside other declarations of its name", () => {
    const load = (body: string): { model: ReturnType<typeof toBuildModel>; errors: string[] } => {
      const errors: string[] = [];
      const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
      const input =
        "targetdef test_good { deps = PACKAGES; }\n" +
        "targetdef test_file { content = STRING; }\n" +
        "default FLAVOR = plain;\n" +
        "test_file other { content = overridden; }\n" +
        body;
      return { model: toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions), errors };
    };
    const built = async (model: ReturnType<typeof toBuildModel>, constraints: Record<string, string>): Promise<string | undefined> => {
      lastDeps = undefined;
      await model.getConfig(Constraints.of(constraints), execution).materialize(writtenOnCommandLine("root"));
      return lastDeps!.get("f.txt").then(file => file?.readString());
    };

    it("is the fallback wherever no guarded property declaration applies", async () => {
      const { model, errors } = load(
        "default test_file foo { content = fallback; }\nfoo<FLAVOR=special> = other;\ntest_good root { deps = foo; }\n"
      );
      expect(errors).to.deep.equal([]);
      expect(await built(model, {})).to.equal("fallback");
      expect(await built(model, { FLAVOR: "special" })).to.equal("overridden");
    });

    it("is superseded by an unguarded property", async () => {
      const { model, errors } = load("default test_file foo { content = fallback; }\nfoo = other;\ntest_good root { deps = foo; }\n");
      expect(errors).to.deep.equal([]);
      expect(await built(model, {})).to.equal("overridden");
    });

    it("yields to an ordinary target when it is a property, whichever is declared first", async () => {
      for (const body of [
        "default foo = other;\ntest_file foo { content = target; }\ntest_good root { deps = foo; }\n",
        "test_file foo { content = target; }\ndefault foo = other;\ntest_good root { deps = foo; }\n",
      ]) {
        const { model, errors } = load(body);
        expect(errors, body).to.deep.equal([]);
        expect(await built(model, {}), body).to.equal("target");
      }
    });

    it("conflicts with a default of the other kind, and ordinary with ordinary", () => {
      for (const body of [
        "default test_file foo { content = fallback; }\ndefault foo = other;\n",
        "default foo = other;\ndefault test_file foo { content = fallback; }\n",
        "foo = other;\ntest_file foo { content = target; }\n",
      ]) {
        const { errors } = load(body);
        expect(errors.join("\n"), body).to.match(/conflict|duplicate/i);
      }
    });

    it("conflicts with a namespace of its name, whichever is declared first", () => {
      for (const body of [
        "default test_file foo { content = fallback; }\ntest_file foo/bar { content = x; }\n",
        "test_file foo/bar { content = x; }\ndefault test_file foo { content = fallback; }\n",
      ]) {
        const { errors } = load(body);
        expect(errors.join("\n"), body).to.match(/conflict/i);
      }
    });
  });

  describe("guards judged under a caller's override", () => {
    /* Each read forces {FLAVOR: caller} against an ambient `FLAVOR = ambient`;
     * the declaration guarded on the caller's value must be the one selected,
     * exactly as it is when a written <FLAVOR=caller> requirement reaches it. */
    const guardedModel = (body: string): ReturnType<typeof toBuildModel> => {
      const errors: string[] = [];
      const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
      const input =
        "targetdef test_override { dep = PACKAGES; }\n" +
        "targetdef test_globaltool { }\n" +
        "targetdef test_globalstr { }\n" +
        "targetdef test_good { deps = PACKAGES; }\n" +
        "targetdef test_file { content = STRING; }\n" +
        "default FLAVOR = ambient;\n" +
        "test_file leaf { content = ${FLAVOR}; }\n" +
        "test_file wrong { content = wrong; }\n" +
        body;
      const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
      expect(errors).to.deep.equal([]);
      return model;
    };
    const leafContent = (): Computable<string | undefined> => lastDeps!.get("f.txt").then(file => file?.readString());

    it("for a target property", async () => {
      const model = guardedModel("test_override root { dep<FLAVOR=ambient> = wrong; dep<FLAVOR=caller> = leaf; }\n");
      lastDeps = undefined;
      await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("root"));
      expect(await leafContent()).to.equal("caller");
    });

    it("for a global FILES property", async () => {
      const model = guardedModel("GLOBALTOOL<FLAVOR=ambient> = wrong;\nGLOBALTOOL<FLAVOR=caller> = leaf;\ntest_globaltool root { }\n");
      lastDeps = undefined;
      await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("root"));
      expect(await leafContent()).to.equal("caller");
    });

    it("for a global STRING property", async () => {
      const model = guardedModel(
        "GLOBALSTR<FLAVOR=ambient> = wrong;\nGLOBALSTR<FLAVOR=caller> = ${FLAVOR};\ntest_globalstr root { }\n"
      );
      lastString = undefined;
      await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("root"));
      expect(lastString).to.equal("caller");
    });

    it("agreeing with a written requirement on a reference to the property", async () => {
      const model = guardedModel(
        "GLOBALTOOL<FLAVOR=ambient> = wrong;\nGLOBALTOOL<FLAVOR=caller> = leaf;\n" +
          "test_good root { deps = GLOBALTOOL<FLAVOR=caller>; }\n"
      );
      lastDeps = undefined;
      await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("root"));
      expect(await leafContent()).to.equal("caller");
    });
  });

  it("substitutes ${vars} in a whole target name (build/test parity with cat/ls)", async () => {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    /* build/test substitute a ${...} in a whole target name as ls/cat do for
     * any name. */
    const input = "targetdef test_file { content = STRING; }\n" + "default WHICH = leaf;\n" + "test_file leaf { content = hi; }\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);

    const [sources] = await buildOperation(model.getConfig(Constraints.of({}), execution), [writtenOnCommandLine("${WHICH}")]);
    const files = FileSet.unionAll(...sources.filter((source): source is FileSet => source instanceof FileSet));
    expect(await files.get("f.txt").then(file => file?.readString())).to.equal("hi");
  });

  it("builds a name that only a -D gives a value to, as what the value names", async () => {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const input = "targetdef test_file { content = STRING; }\n" + "test_file leaf { content = hi; }\n";
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);
    const [sources] = await buildOperation(model.getConfig(Constraints.of({ zz: "leaf" }), execution), [writtenOnCommandLine("zz")]);
    const files = FileSet.unionAll(...sources.filter((source): source is FileSet => source instanceof FileSet));
    expect(await files.get("f.txt").then(file => file?.readString())).to.equal("hi");
  });
});

/**
 * A step whose real inputs are only known after it ran: the framework demands
 * it under an *anchor* (its always-real inputs, the discoverable deps omitted
 * entirely) and keys the entry on the subset the run reports reading.
 */
describe("discovered dependencies", () => {
  let root: string;
  let runExecution: ExecutionContext;

  beforeEach(() => {
    root = fs.mkdtempSync(nodePath.join(os.tmpdir(), "fabr-discovery-test-"));
    runExecution = new ExecutionContext(new BuildCache(root, testLog), testLog, EMPTY_FILESET, EMPTY_FILESET);
    compileRuns = 0;
  });
  afterEach(() => deleteTreeSync(root));

  const input = "targetdef test_compile { includes = STRING; }\n" + "test_compile t { includes = a.h; }\n";

  /** Build `t` against the delivery as it currently stands. */
  async function compile(headers: Record<string, string>): Promise<string> {
    testHeaders = new PackageFileSet(
      new Map(Object.entries(headers).map(([name, text]) => [name, MemoryFile.from(text)])),
      "headers",
      "1.0.0"
    );
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);
    const sources = await model.getConfig(Constraints.of({}), runExecution).materialize(writtenOnCommandLine("t"));
    return (sources[0] as FileSet).readFile("out.o");
  }

  it("does not rebuild when a discoverable dep the step never read changes", async () => {
    const first = await compile({ "a.h": "one", "b.h": "unused" });
    expect(compileRuns).to.equal(1);
    /* b.h is staged for the step and could have been read, but wasn't — so it
     * is in neither the anchor (which omits them) nor the precise key
     * (which holds only the reported reads), and its new bytes change nothing. */
    expect(await compile({ "a.h": "one", "b.h": "edited" })).to.equal(first);
    expect(compileRuns).to.equal(1);
  });

  it("does not rebuild when an unrelated discoverable dep appears", async () => {
    await compile({ "a.h": "one", "b.h": "unused" });
    /* Discoverable NAMES are out of the anchor as well as their contents: fabr
     * stages them all, so a new file cannot shadow what a name already
     * resolved to, and adding one invalidates nothing. */
    await compile({ "a.h": "one", "b.h": "unused", "c.h": "new" });
    expect(compileRuns).to.equal(1);
  });

  it("rebuilds when a discoverable dep the step read changes", async () => {
    const first = await compile({ "a.h": "one", "b.h": "unused" });
    const second = await compile({ "a.h": "two", "b.h": "unused" });
    expect(compileRuns).to.equal(2);
    expect(second).to.not.equal(first);
    expect(second).to.equal("a.h=two");
    /* Reverting reconstructs the first entry's key, which is still in the
     * store — no run, no memo change. */
    expect(await compile({ "a.h": "one", "b.h": "unused" })).to.equal(first);
    expect(compileRuns).to.equal(2);
  });
});

describe("default target declarations", () => {
  /** Build a model from `input`, materialize `leaf` and read the content its
   * rule wrote, which says which of the collated declarations won. */
  async function leafContent(input: string): Promise<string | undefined> {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);
    const sources = await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("leaf"));
    const files = FileSet.unionAll(...sources.filter((source): source is FileSet => source instanceof FileSet));
    return files.get("f.txt").then(file => file?.readString());
  }

  const targetdef = "targetdef test_file { content = STRING; }\n";

  it("builds a default target when nothing shadows it", async () => {
    expect(await leafContent(targetdef + "default test_file leaf { content = fallback; }\n")).to.equal("fallback");
  });

  it("lets a plain declaration shadow a default target", async () => {
    /* Same rule as a default property: the default is used if and only if there
     * is no non-default declaration of that name, whichever order they appear. */
    expect(
      await leafContent(targetdef + "test_file leaf { content = declared; }\n" + "default test_file leaf { content = fallback; }\n")
    ).to.equal("declared");
  });
});

describe("unresolved-name diagnostics", () => {
  function modelOf(input: string): ReturnType<typeof toBuildModel> {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);
    return model;
  }

  it("positions a typo'd ${property} at its use and suggests the near name", async () => {
    /* The substitution site carries a dependency stack, so the error is the
     * positioned NameResolutionError, anchored at the referencing value and
     * delivered as a Computable rejection. */
    const input = "FOO = x;\nBAR = ${FOOO};\n";
    const context = modelOf(input).getConfig(Constraints.of({}), execution);
    try {
      await internal(context).getProperty("BAR");
      expect.fail("expected a rejection");
    } catch (e) {
      const err = e as NameResolutionError;
      expect(err.message).to.contain("Unknown property 'FOOO'");
      expect(err.help.join("\n")).to.contain("did you mean 'FOO'?");
      expect(err).to.be.instanceOf(NameResolutionError);
      expect(err.position.offset).to.be.greaterThan(0);
    }
  });

  it("names the kind when a property reference hits a target", () => {
    const input = "targetdef test_file { content = STRING; }\ntest_file thing { content = x; }\n";
    const context = modelOf(input).getConfig(Constraints.of({}), execution);
    expect(() => internal(context).getProperty("thing")).to.throw(/'thing' names a target, not a property/);
  });

  it("suggests a near target name and points at list-targets for a CLI name", () => {
    const input = "targetdef test_file { content = STRING; }\ntest_file mytarget { content = x; }\n";
    const context = modelOf(input).getConfig(Constraints.of({}), execution);
    try {
      internal(context).resolveTarget("mytargt");
      expect.fail("expected a throw");
    } catch (e) {
      const err = e as FabrError;
      expect(err.message).to.contain("Unknown name 'mytargt'");
      expect(err.help.join("\n")).to.contain("did you mean 'mytarget'?");
      expect(err.help.join("\n")).to.contain("fabr list-targets");
    }
  });

  it("reports a name nothing declares the same way for every verb", async () => {
    /* `resolveTarget` looks up a whole name, and `materialize` a possibly
     * projected one (as ls/cat/run do). Both report the one mistake with one
     * wording and one suggestion. */
    const input = "targetdef test_file { content = STRING; }\ntest_file mytarget { content = x; }\n";
    const context = modelOf(input).getConfig(Constraints.of({}), execution);
    const failures: FabrError[] = [];
    try {
      internal(context).resolveTarget("mytargt");
      expect.fail("expected a throw");
    } catch (e) {
      failures.push(e as FabrError);
    }
    try {
      /* A projected name, as ls/cat/run may be given. */
      await context.materialize(writtenOnCommandLine("mytargt:build/x.js"));
      expect.fail("expected a rejection");
    } catch (e) {
      failures.push(e as FabrError);
    }

    expect(failures.map(err => err.message)).to.deep.equal(["Unknown name 'mytargt'", "Unknown name 'mytargt:build/x.js'"]);
    for (const err of failures) {
      expect(err.help.join("\n")).to.contain("did you mean 'mytarget'?");
    }
  });

  it("builds what a name names, as a requirement on it would", async () => {
    const input =
      "targetdef test_file { content = STRING; }\ntest_file mytarget { content = x; }\n" +
      "test_file tools/a { content = x; }\ntest_file tools/sub/b { content = y; }\n" +
      "ALL = mytarget;\nMIXED = mytarget mytarget:nothing/*.zzz;\nN = tools;\nflag myflag { }\nFL = mytarget myflag;\n";
    const context = modelOf(input).getConfig(Constraints.of({}), execution);
    const built = (name: string): Promise<string[] | string> =>
      Promise.resolve(buildOperation(context, [writtenOnCommandLine(name)])).then(
        ([sources]) => sources.flatMap(source => [...(source as FileSet)].map(([file]) => file)).sort(),
        (err: FabrError) => err.message
      );
    for (const name of ["mytarget", "ALL", "N/a", "tools/*", "FL"]) {
      expect(await built(name), name).to.deep.equal(["f.txt"]);
    }
    /* A namespace is built by naming what is in it; one a pattern matches is left out. */
    expect(await built("N/sub")).to.contain("names a namespace");
    expect(await built("N/sub/*")).to.deep.equal(["f.txt"]);
    expect(await built("tools/su*")).to.equal("'tools/su*' matched nothing");
    /* Files, a selection of a target's files among them, are refused before anything is built. */
    expect(await built("mytarget:*")).to.equal("'mytarget:*' selects files of 'mytarget'");
    expect(await built("MIXED")).to.equal("'MIXED' selects files of 'mytarget'");
    /* A flag is no target: left out of what a name names, and a name naming only a flag is refused. */
    expect(await built("myflag")).to.equal("'myflag' names a flag, which is no target");
    expect(await built("tools/zz*")).to.equal("'tools/zz*' matched nothing");
    expect(await built("zz*")).to.equal("'zz*' matched nothing");
  });

  it("resolves a name naming whole targets or packages for a command reading what it requires", async () => {
    const input =
      "targetdef test_file { content = STRING; }\ntest_file mytarget { content = x; }\n" +
      "targetdef test_repo { }\ntest_repo @repo { }\nALL = mytarget;\ntest_file ns/a { content = x; }\ntest_file ns/b { content = y; }\n" +
      "test_file deep/in/c { content = z; }\n";
    const context = modelOf(input).getConfig(Constraints.of({}), execution);
    /* What a namespace holds is named by a pattern over it. */
    const { resolved } = await resolvedName(context, writtenOnCommandLine("ns/*"), "ns/*");
    expect(resolved.denoted.map(node => (node as ResolvedNode).packageName).sort()).to.deep.equal(["ns/a", "ns/b"]);
    const refused = (name: string): Promise<string | undefined> =>
      Promise.resolve(resolvedName(context, writtenOnCommandLine(name), name)).then(
        () => undefined,
        (err: FabrError) => err.message
      );
    expect(await refused("mytarget")).to.equal(undefined);
    expect(await refused("ALL")).to.equal(undefined);
    expect(await refused("ns")).to.contain("names a namespace");
    expect(await refused("deep/*")).to.equal("'deep/*' matched nothing");
    expect(await refused("mytarget:x")).to.equal("'mytarget:x' selects files of 'mytarget'");
    /* A pattern at the top is a path, naming files. */
    expect(await refused("my*")).to.equal("'my*' matched nothing");
  });
});

/* A decl written in a plugin's lib file (`<package>:<path>`) resolves a
 * relative FILES value against that file's own directory within its package,
 * through the package's files, and the result is named by the written path's
 * flattened tail (a leading `../` strips — the general FileSet namespace
 * rule). Also exercises an `@`-prefixed name on an ordinary (non-repository)
 * target decl. */
describe("contributed-lib-relative FILES", () => {
  it("resolves literal and glob references relative to a plugin's lib file, within its package, named by their flattened tails", async () => {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    /* The plugin's files, mounted at its name as the loader reads a plugin's
     * lib files. The entry exercises the literal single-file path; the deps
     * glob exercises the walk, its remainder climbing out of the lib dir. */
    const pkg = new FileSet(
      new Map([
        ["tool/run.sh", MemoryFile.from("#!/bin/sh\necho hi\n")],
        ["tool/helper.js", MemoryFile.from("// helper\n")],
        ["tool/extra.js", MemoryFile.from("// extra\n")],
      ])
    ).mountedAt("@plug/pkg");
    const input =
      "targetdef script { deps = PACKAGES; entry = REQUIRED FILES; args = STRING; }\n" +
      `targetdef host_searchpath { }\nhost_searchpath @host { }\nSHELL = @host:'${toPosix(process.execPath)}';\n` +
      "script @plug/drv { entry = ../tool/run.sh; deps = ../tool/*.js; }\n";
    const model = toBuildModel([parseBuildString(pkg, "@plug/pkg:lib/LIB.fabr", input, logger)], logger, [
      { rules: [scriptRunRule], repositories: [{ type: "host_searchpath", provider: hostSearchPath.provider }] },
    ]);
    expect(errors).to.deep.equal([]);
    const sources = await model
      .getConfig(Constraints.of({ [BUILD_OPERATION]: "run" }), execution)
      .materialize(writtenOnCommandLine("@plug/drv"));
    const runnable = sources.find((source): source is RunnableFileSet => source instanceof RunnableFileSet);
    expect(runnable, "expected a RunnableFileSet").to.not.equal(undefined);
    const names = [...(runnable as RunnableFileSet)].map(([name]) => name).sort();
    expect(names).to.deep.equal(["tool/extra.js", "tool/helper.js", "tool/run.sh"]);
  });

  /*
   * Conditional properties: the decl-position reading of the `<k=v>` facet.
   * Guards FILTER — they never rank — so these assert the combination rules
   * rather than any precedence order: a list-shaped read unions every matching
   * declaration, a scalar read demands exactly one, and the targetdef's declared
   * default supplies a property no guard admitted.
   */
  describe("conditional properties (constraint guards)", () => {
    const GUARD_DEFS =
      "targetdef test_good { deps = PACKAGES; }\n" +
      "targetdef test_file { content = STRING; }\n" +
      "targetdef test_dir { }\n" +
      "default FLAVOR = none;\n";

    /** Build `input` under `constraints` and return the file names its `deps`
     * union delivered — the observable of a FILES read. */
    async function depNames(input: string, constraints: Record<string, string> = {}): Promise<string[]> {
      const errors: string[] = [];
      const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
      const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
      expect(errors).to.deep.equal([]);
      lastDeps = undefined;
      await model.getConfig(Constraints.of(constraints), execution).materialize(writtenOnCommandLine("t"));
      return [...(lastDeps ?? EMPTY_FILESET)].map(([name]) => name).sort();
    }

    it("unions every matching declaration of a FILES property", async () => {
      const input =
        GUARD_DEFS +
        "test_file base { content = A; }\n" +
        "test_dir extra { }\n" +
        "test_good t { deps = base; deps<FLAVOR=lin*> = extra; }\n";
      /* The guarded declaration participates alongside the unguarded one — a
       * guard decides participation, and participants combine as a value list
       * always has. */
      expect(await depNames(input, { FLAVOR: "linux" })).to.deep.equal(["a.expect", "c.txt", "f.txt", "sub/b.expect"]);
      expect(await depNames(input, { FLAVOR: "windows" })).to.deep.equal(["f.txt"]);
    });

    it("unions two matching guarded declarations (guards are not ranked)", async () => {
      const input =
        GUARD_DEFS +
        "test_file base { content = A; }\n" +
        "test_dir extra { }\n" +
        "test_good t { deps<FLAVOR=lin*> = base; deps<FLAVOR=*ux> = extra; }\n";
      /* Both guards admit `linux`, and neither is 'more specific' — there is no
       * such relation over patterns, so both contribute. */
      expect(await depNames(input, { FLAVOR: "linux" })).to.deep.equal(["a.expect", "c.txt", "f.txt", "sub/b.expect"]);
    });

    it("yields nothing for a FILES property no guard admits", async () => {
      const input = GUARD_DEFS + "test_file base { content = A; }\n" + "test_good t { deps<FLAVOR=lin*> = base; }\n";
      expect(await depNames(input, { FLAVOR: "windows" })).to.deep.equal([]);
    });

    it("matches a guard against a conjunction of properties", async () => {
      const input =
        GUARD_DEFS +
        "default BUILD_TYPE = debug;\n" +
        "test_file base { content = A; }\n" +
        "test_good t { deps<FLAVOR=lin*, BUILD_TYPE=release> = base; }\n";
      expect(await depNames(input, { FLAVOR: "linux", BUILD_TYPE: "release" })).to.deep.equal(["f.txt"]);
      /* Every pair must match: a conjunction, as in a rule's constraint set. */
      expect(await depNames(input, { FLAVOR: "linux", BUILD_TYPE: "debug" })).to.deep.equal([]);
      expect(await depNames(input, { FLAVOR: "windows", BUILD_TYPE: "release" })).to.deep.equal([]);
    });

    it("reads a guard through property resolution, so a declared default answers it", async () => {
      /* Nothing is overridden here: `FLAVOR` resolves to its declared default,
       * which is what the guard matches against — the configuration is the
       * properties, not just the constraint set. */
      const input = GUARD_DEFS + "test_file base { content = A; }\n" + "test_good t { deps<FLAVOR=none> = base; }\n";
      expect(await depNames(input)).to.deep.equal(["f.txt"]);
    });

    it("selects among guarded defaults of a global, an ordinary declaration overriding them all", async () => {
      const input =
        "default T = es2022-esm-browser;\n" +
        "default F<T=*-esm*> = esm;\n" +
        "default F<T=*-commonjs-browser> = iife;\n" +
        "default F<T=!(*-*)> = cjs;\n";
      expect(await testGetProperty(input, "F")).to.deep.equal(["esm"]);
      expect(await testGetProperty(input, "F", { T: "es2022-commonjs-browser" })).to.deep.equal(["iife"]);
      expect(await testGetProperty(input, "F", { T: "es2022" })).to.deep.equal(["cjs"]);
      expect(await testGetProperty(input + "F = esm-split;\n", "F", { T: "es2022" })).to.deep.equal(["esm-split"]);
      expect(await testGetProperty(input, "F", { F: "esm-split" })).to.deep.equal(["esm-split"]);
    });

    it("takes the single matching declaration of a STRING property", async () => {
      const input =
        GUARD_DEFS +
        "test_file t { content<FLAVOR=lin*> = linux; content<FLAVOR=win*> = windows; }\n" +
        "test_good unused { deps = t; }\n";
      const errors: string[] = [];
      const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
      const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
      expect(errors).to.deep.equal([]);
      const files = await model.getConfig(Constraints.of({ FLAVOR: "linux" }), execution).materialize(writtenOnCommandLine("t"));
      expect(await (files[0] as FileSet).readFile("f.txt")).to.equal("linux");
    });

    it("rejects two declarations of a STRING property matching at once", async () => {
      const input = GUARD_DEFS + "test_file t { content<FLAVOR=lin*> = one; content<FLAVOR=*ux> = two; }\n";
      const errors: string[] = [];
      const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
      const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
      expect(errors).to.deep.equal([]);
      try {
        await model.getConfig(Constraints.of({ FLAVOR: "linux" }), execution).materialize(writtenOnCommandLine("t"));
        expect.fail("expected target t to fail");
      } catch (err) {
        /* A scalar cannot silently join two contributions the way a list can,
         * and there is no ranking to break the tie — so it is an error naming
         * both guards. */
        expect(err).to.be.instanceOf(DependencyFailedError);
        const message = (err as DependencyFailedError).cause.message;
        expect(message).to.contain("but takes a single value");
        /* Named by the property alone, each declaration by its own guard. */
        expect(message).to.contain("'content' is declared for this configuration by 2 declarations (<FLAVOR=lin*> and <FLAVOR=*ux>)");
      }
    });

    it("names an unguarded declaration as such when it is one of the ambiguous pair", async () => {
      const input = GUARD_DEFS + "test_file t { content = one; content<FLAVOR=lin*> = two; }\n";
      const errors: string[] = [];
      const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
      const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
      expect(errors).to.deep.equal([]);
      try {
        await model.getConfig(Constraints.of({ FLAVOR: "linux" }), execution).materialize(writtenOnCommandLine("t"));
        expect.fail("expected target t to fail");
      } catch (err) {
        expect((err as DependencyFailedError).cause.message).to.contain("(unguarded and <FLAVOR=lin*>)");
      }
    });

    it("falls back to the targetdef's declared default when no guard matches", async () => {
      const input =
        "targetdef test_file { content = STRING default fallback; }\n" +
        "default FLAVOR = none;\n" +
        "test_file t { content<FLAVOR=lin*> = linux; }\n";
      const errors: string[] = [];
      const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
      const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
      expect(errors).to.deep.equal([]);
      /* Guarded out ⇒ the target supplies no value here, which is exactly the
       * case the schema's default exists for — the same path a target that
       * never mentioned the property takes. */
      const windows = await model.getConfig(Constraints.of({ FLAVOR: "windows" }), execution).materialize(writtenOnCommandLine("t"));
      expect(await (windows[0] as FileSet).readFile("f.txt")).to.equal("fallback");
      const linux = await model.getConfig(Constraints.of({ FLAVOR: "linux" }), execution).materialize(writtenOnCommandLine("t"));
      expect(await (linux[0] as FileSet).readFile("f.txt")).to.equal("linux");
    });

    it("guards a global, and takes its `default` declaration when none matches", async () => {
      const input = "default FLAVOR = none;\n" + "default TSC = generic;\n" + "TSC<FLAVOR=lin*> = tsc-linux;\n";
      expect(await testGetProperty(input, "TSC", { FLAVOR: "linux" })).to.deep.equal(["tsc-linux"]);
      /* An ordinary declaration displaces a `default` one only where it
       * applies; guarded out, the default is what supplies the global. */
      expect(await testGetProperty(input, "TSC", { FLAVOR: "windows" })).to.deep.equal(["generic"]);
    });

    it("reports a global that no declaration supplies in this configuration", async () => {
      const input = "default FLAVOR = none;\n" + "TSC<FLAVOR=lin*> = tsc-linux;\n";
      try {
        await testGetProperty(input, "TSC", { FLAVOR: "windows" });
        expect.fail("expected TSC to be unsupplied");
      } catch (err) {
        /* Declared but not here — which is a different mistake from a typo, and
         * the message must not claim the property is unknown. */
        expect(toError(err).message).to.contain("no declaration of it applies to this configuration");
      }
    });

    it("distributes a guard block over the properties it contains", async () => {
      const input =
        GUARD_DEFS +
        "test_file base { content = A; }\n" +
        "test_dir extra { }\n" +
        "test_good t {\n  deps = base;\n  <FLAVOR=lin*> {\n    deps = extra;\n  }\n}\n";
      expect(await depNames(input, { FLAVOR: "linux" })).to.deep.equal(["a.expect", "c.txt", "f.txt", "sub/b.expect"]);
      expect(await depNames(input, { FLAVOR: "windows" })).to.deep.equal(["f.txt"]);
    });

    it("guards a wildcard member (a key the schema never named)", async () => {
      /* A member is enumerated rather than looked up, so its guard decides
       * whether the member exists here — nothing to union or to call ambiguous. */
      const input =
        "default FLAVOR = none;\n" +
        "targetdef test_members { * = FILES; }\n" +
        "test_file base { content = A; }\n" +
        "targetdef test_file { content = STRING; }\n" +
        "test_members m { common = base; linux_only<FLAVOR=lin*> = base; }\n";
      const errors: string[] = [];
      const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
      const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
      expect(errors).to.deep.equal([]);
      const keysUnder = async (flavor: string): Promise<string[]> => {
        lastMemberKeys = undefined;
        await model.getConfig(Constraints.of({ FLAVOR: flavor }), execution).materialize(writtenOnCommandLine("m"));
        return lastMemberKeys ?? [];
      };
      expect(await keysUnder("linux")).to.deep.equal(["common", "linux_only"]);
      expect(await keysUnder("windows")).to.deep.equal(["common"]);
    });

    it("reports a guard naming a property nothing declares", async () => {
      const input = GUARD_DEFS + "test_file base { content = A; }\n" + "test_good t { deps<NOSUCH=x> = base; }\n";
      try {
        await depNames(input);
        expect.fail("expected the guard to fail");
      } catch (err) {
        /* A typo in a guard must not quietly mean "never", or the declaration
         * would vanish from every build. */
        expect(err).to.be.instanceOf(DependencyFailedError);
        expect((err as DependencyFailedError).cause.message).to.contain("Unknown property 'NOSUCH'");
      }
    });
  });
});

describe("an incomplete reference", () => {
  const input =
    "targetdef test_versioned_reader { }\n" + "test_versioned_reader @reg { }\n" + "A = @reg:foo;\n" + "T = @reg:@scope;\n";

  function materialize(name: string): Computable<Array<FileSource | IncompleteRef | NamespaceRef>> {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);
    return model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine(name));
  }

  it("is completed by the rest of the name written after it, with ':'", async () => {
    const [pkg] = await Promise.resolve(materialize("A:1.2.0"));
    expect((pkg as PackageFileSet).packageName).to.equal("foo");
    expect((pkg as PackageFileSet).version).to.equal("1.2.0");
  });

  it("is completed by the rest of the name written after it, with '/'", async () => {
    const [pkg] = await Promise.resolve(materialize("T/foo:1.0.0"));
    expect((pkg as PackageFileSet).packageName).to.equal("@scope/foo");
  });

  it("is refused where it is used as a package before it is complete", async () => {
    const sources = await Promise.resolve(materialize("A"));
    expect(() => refuseNamespaces(sources)).to.throw("'@reg:foo' is not a complete reference, so it names no package or files");
  });

  it("cannot be renamed, whether the repository or a name into it", async () => {
    /* A rename names the package delivered; a repository delivers none, so
     * carrying the rename onward would drop it without a word. */
    for (const [name, message] of [
      ["@reg -> other", "'@reg' names a repository, which cannot be renamed"],
      ["A -> other", "'@reg:foo' is not a complete reference, so it names no package to rename"],
    ]) {
      try {
        await Promise.resolve(materialize(name));
        expect.fail(`expected '${name}' to be refused`);
      } catch (err) {
        expect((err as Error).message, name).to.contain(message);
      }
    }
  });
});

describe("a namespace's fallback property", () => {
  const preamble =
    "targetdef test_ns_repo { }\ntargetdef test_package { }\ntargetdef test_carrier { deps = PACKAGES; }\ntest_ns_repo @root { }\n";

  function load(source: string): { model: ReturnType<typeof toBuildModel>; errors: string[] } {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", preamble + source, logger)], logger, testContributions);
    return { model, errors };
  }

  /** Materialize `name` and report the package's name and whether the
   * fallback's repository answered. */
  async function answer(model: ReturnType<typeof toBuildModel>, name: string): Promise<{ name: string; fallback: boolean }> {
    const [source] = await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine(name));
    const pkg = source as PackageFileSet;
    return { name: pkg.packageName, fallback: (await pkg.get("from-fallback")) !== undefined };
  }

  it("answers an undeclared name under the namespace as a projection into its value", async () => {
    /* The value names the `@ns` scope of the repository, unresolved; the rest of
     * the name goes on from it. */
    const { model, errors } = load("default @ns = @root:@ns;\n");
    expect(errors).to.deep.equal([]);
    expect(await answer(model, "@ns/tool")).to.deep.equal({ name: "@ns/tool", fallback: true });
  });

  it("leaves a declared name to its declaration, whichever is declared first", async () => {
    for (const source of [
      "default @ns = @root:@ns;\ntest_package @ns/tool { }\n",
      "test_package @ns/tool { }\ndefault @ns = @root:@ns;\n",
    ]) {
      const { model, errors } = load(source);
      expect(errors).to.deep.equal([]);
      expect(await answer(model, "@ns/tool")).to.deep.equal({ name: "@ns/tool", fallback: false });
      expect(await answer(model, "@ns/other")).to.deep.equal({ name: "@ns/other", fallback: true });
    }
  });

  it("takes an ordinary declaration over a default one, as any property does", async () => {
    const { model, errors } = load("default @ns = @nowhere;\n@ns = @root:@ns;\ntest_package @ns/tool { }\n");
    expect(errors).to.deep.equal([]);
    expect(await answer(model, "@ns/other")).to.deep.equal({ name: "@ns/other", fallback: true });
  });

  it("materializes the namespace's own name as the namespace, which content refuses", async () => {
    const { model } = load("default @ns = @root:@ns;\ntest_package @ns/tool { }\n");
    const sources = await Promise.resolve(model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("@ns")));
    expect(sources).to.have.lengthOf(1);
    expect(sources[0]).to.be.instanceOf(NamespaceRef);
    expect(() => refuseNamespaces(sources)).to.throw("'@ns' names a namespace, not a package or files");
  });

  it("matches a pattern after it across what it declares and what its fallback holds", async () => {
    const { model, errors } = load("default @ns = @root:@ns;\ntest_package @ns/tool { }\n");
    expect(errors).to.deep.equal([]);
    for (const written of ["@ns/*", "@ns:*"]) {
      const sources = await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine(written));
      expect(
        await Promise.all(
          sources.map(async source => [
            (source as PackageFileSet).packageName,
            (await (source as FileSet).get("from-fallback")) !== undefined,
          ])
        ),
        written
      ).to.deep.equal([
        ["@ns/tool", false],
        ["@ns/other", true],
      ]);
    }
  });

  /** List the children of `@ns` under `operation`, each with whether the fallback's repository answers it. */
  async function childrenOf(model: ReturnType<typeof toBuildModel>, operation: string): Promise<Array<[string, boolean]>> {
    const config = model.getConfig(Constraints.of({ [BUILD_OPERATION]: operation }), execution);
    const [ns] = await config.materialize(writtenOnCommandLine("@ns"));
    const children = await (ns as NamespaceRef).children();
    return [...children].map(([name, ref]) => [name, isNamespace((ref as TargetRef).source)]);
  }

  it("lists the targets it declares, then what its fallback holds that it does not declare", async () => {
    const { model, errors } = load("default @ns = @root:@ns;\ntest_package @ns/tool { }\ntest_carrier @ns/lib { }\n");
    expect(errors).to.deep.equal([]);
    expect(await childrenOf(model, "build")).to.deep.equal([
      ["tool", false],
      ["lib", false],
      ["other", true],
    ]);
  });

  it("is materialized as the children the configuration's operation applies to", async () => {
    const { model } = load("default @ns = @root:@ns;\ntest_package @ns/tool { }\ntest_carrier @ns/lib { }\n");
    /* Under `test`, `lib`'s type has no rule for it, so is no child; the fallback lists its packages under any operation. */
    expect((await childrenOf(model, "test")).map(([name]) => name)).to.deep.equal(["tool", "other"]);
    const config = model.getConfig(Constraints.of({ [BUILD_OPERATION]: "test" }), execution);
    const [ns] = await config.materialize(writtenOnCommandLine("@ns"));
    expect((await config.materializeChildren(ns as NamespaceRef)).map(child => child.name)).to.deep.equal(["tool", "other"]);
  });

  it("has as its children the names that resolve under each operation", async () => {
    const { model } = load(
      "default @ns = @root:@ns;\ntest_package @ns/tool { }\ntest_carrier @ns/lib { }\ntest_ns_repo @ns/repo { }\n"
    );
    const expected = new Map([
      ["build", ["tool", "lib", "repo", "other"]],
      ["files", ["tool", "lib", "repo", "other"]],
      /* `lib`'s type has no rule for `test`; the fallback lists its packages under any operation. */
      ["test", ["tool", "repo", "other"]],
    ]);
    for (const [operation, names] of expected) {
      const config = model.getConfig(Constraints.of({ [BUILD_OPERATION]: operation }), execution);
      const [ns] = await config.materialize(writtenOnCommandLine("@ns"));
      const children = await (ns as NamespaceRef).children();
      expect([...children.keys()], operation).to.deep.equal(names);
      /* Each target among them is what its name resolves to in that configuration; a repository with nothing to build is a namespace. */
      for (const key of names.filter(name => name !== "other" && name !== "repo")) {
        await config.resolve(writtenOnCommandLine(`@ns/${key}`));
      }
    }
  });

  it("has a repository declared in it as a namespace among its children", async () => {
    const { model } = load("default @ns = @root:@ns;\ntest_package @ns/tool { }\ntest_ns_repo @ns/repo { }\n");
    const [ns] = await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("@ns"));
    const children = await (ns as NamespaceRef).children();
    expect(children.get("repo")?.namesNamespace()).to.equal(true);
    expect(children.get("tool")?.namesNamespace()).to.equal(false);
  });

  it("passes on no flag among a target's dependencies", async () => {
    const { model } = load("flag fast { }\ntest_package base { }\ntest_carrier lib { deps = base fast; }\n");
    const resolved = await model
      .getConfig(Constraints.of({ [BUILD_OPERATION]: "build" }), execution)
      .resolve(writtenOnCommandLine("lib"));
    const [{ source: lib }] = resolved.entries.get("")!;
    expect((lib as ResolvedNode).dependencies.map(dep => dep.reference.localName)).to.deep.equal(["base"]);
  });

  it("has no flag declared in it among its children: a flag is no target", async () => {
    const { model } = load("test_package @ns/tool { }\nflag @ns/fast { }\n");
    const [ns] = await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("@ns"));
    expect([...(await (ns as NamespaceRef).children()).keys()]).to.deep.equal(["tool"]);
  });

  it("looks a flag's name up as the flag itself, with the flags it provides", async () => {
    const { model } = load("flag slow { }\nflag fast { provides = slow; }\n");
    const [flag] = await model.getConfig(Constraints.of({}), execution).lookUp(writtenOnCommandLine("fast"));
    expect(flag).to.be.instanceOf(Flag);
    expect((flag as Flag).provides.map(provided => provided.name)).to.deep.equal(["slow"]);
  });

  it("refuses a flag providing anything but flags", async () => {
    const { model } = load("flag fast { provides = base; }\ntest_package base { }\n");
    const err = await Promise.resolve(model.getConfig(Constraints.of({}), execution).lookUp(writtenOnCommandLine("fast"))).then(
      () => undefined,
      (e: Error) => e
    );
    expect(err?.message).to.contain("Flag 'fast' provides something other than flags");
  });

  it("reports flags providing each other as a cycle", async () => {
    const { model } = load("flag a { provides = b; }\nflag b { provides = a; }\n");
    const err = await Promise.resolve(model.getConfig(Constraints.of({}), execution).lookUp(writtenOnCommandLine("a"))).then(
      () => undefined,
      (e: Error) => e
    );
    expect(err).to.not.equal(undefined);
    expect(findCause(err, CycleError)).to.not.equal(undefined);
  });

  it("refuses the flag type as a rule's, a repository's, or a targetdef's base, and a targetdef of its name", () => {
    expect(load("rule flag f = @fabr-build/core:rules/BuildPatched;\n").errors.join("\n")).to.contain("A rule for 'flag'");
    expect(load("repository flag = @fabr-build/core:rules/FetchSource;\n").errors.join("\n")).to.contain("A repository for 'flag'");
    expect(load("targetdef sub extends flag { }\n").errors.join("\n")).to.contain("Targetdef 'sub' extends 'flag'");
    expect(load("targetdef flag { }\n").errors.join("\n")).to.contain("Duplicate declaration of targetdef 'flag'");
  });

  it("gives a rule the flags among a property in its requirements, before anything is resolved", async () => {
    const { model } = load(
      "targetdef test_flagreader { deps = PACKAGES; }\nflag fast { }\ntest_package base { }\ntest_flagreader reader { deps = base fast; }\n"
    );
    flagsRead.clear();
    await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("reader"));
    expect(flagsRead.get("reader")).to.deep.equal(["fast"]);
  });

  it("keeps a repository declared in it that fails to resolve as a child, failing where it is materialized", async () => {
    const { model } = load("targetdef test_broken_repo { }\ntest_package @ns/tool { }\ntest_broken_repo @ns/repo { }\n");
    const config = model.getConfig(Constraints.of({}), execution);
    const [ns] = await config.materialize(writtenOnCommandLine("@ns"));
    const children = await (ns as NamespaceRef).children();
    expect([...children.keys()]).to.deep.equal(["tool", "repo"]);
    const err = await Promise.resolve(config.materialize(writtenOnCommandLine("@ns/repo"))).then(
      () => undefined,
      (e: Error) => e
    );
    expect(err).to.be.instanceOf(DependencyFailedError);
    expect((err as DependencyFailedError).cause?.message).to.equal("the repository is broken");
  });

  it("takes, under the files operation, a namespace it holds as that namespace's children, named under it", async () => {
    const { model } = load("test_package @ns/tool { }\ntest_package @ns/deep/inner { }\n");
    const config = model.getConfig(Constraints.of({ [BUILD_OPERATION]: "files" }), execution);
    const [ns] = await config.materialize(writtenOnCommandLine("@ns"));
    const children = await config.materializeChildren(ns as NamespaceRef);
    expect(children.map(child => child.name).sort()).to.deep.equal(["deep/inner", "tool"]);
  });

  it("takes each element a name names as if it were written alone, and builds only the targets among them", async () => {
    const { model } = load(
      "test_package @ns/tool { }\ntest_package @ns/deep/inner { }\nNS = @ns/*;\nONE = @ns/tool;\nSEL = @ns/tool:index.js;\nD = @ns;\nPAT = ${D}/*;\nSUB = ${D}/tool:index.js;\nG2 = NS;\n"
    );
    const config = (operation: string): BuildContext => model.getConfig(Constraints.of({ [BUILD_OPERATION]: operation }), execution);
    const written = async (name: string): Promise<string[][]> =>
      (await config("files").materializeElements(writtenOnCommandLine(name))).map(({ written: text, sources }) => [
        text.toUnmaskedString(),
        ...sources.map(source => (source instanceof NamespaceRef ? `namespace ${source.name}` : "files")),
      ]);
    const elements = [
      ["@ns/tool", "files"],
      ["@ns/deep", "namespace @ns/deep"],
    ];
    expect(await written("@ns/*")).to.deep.equal(elements);
    /* A global stands for its values, as in a property. */
    expect(await written("NS")).to.deep.equal(elements);
    expect(await written("G2")).to.deep.equal(elements);
    expect(await written("PAT")).to.deep.equal(elements);
    /* A value is written as it is once substituted. */
    expect(await written("SUB")).to.deep.equal([["@ns/tool:index.js", "files"]]);
    expect(await written("ONE")).to.deep.equal([["@ns/tool", "files"]]);
    expect(await written("SEL")).to.deep.equal([["@ns/tool:index.js", "files"]]);
    /* A rename over a pattern renames each match as it renames its path. */
    const renamed = await config("build").materialize(writtenOnCommandLine("@ns/* -> z/*"));
    expect(renamed.map(source => (source as PackageFileSet).packageName)).to.deep.equal(["z/tool"]);
    const built = await config("build").materialize(writtenOnCommandLine("@ns/*"));
    expect(built.flatMap(source => [...(source as FileSet)].map(([file]) => file))).to.deep.equal(["index.js"]);
  });

  it("matches a pattern across its children, and leaves a name it does not declare to the path", async () => {
    const { model } = load("test_package @ns/tool { }\ntest_package @ns/other { }\n");
    const config = model.getConfig(Constraints.of({}), execution);
    const names = async (name: string): Promise<string[]> =>
      (await config.materialize(writtenOnCommandLine(name))).flatMap(source => [...(source as FileSet)].map(([file]) => file)).sort();
    expect(await names("@ns:*")).to.deep.equal(["index.js", "index.js"]);
    expect(await names("@ns/t*/index.js")).to.deep.equal(["@ns/tool/index.js"]);
    /* Not a name it declares, nor a pattern: a path, which here names nothing. */
    const missing = await Promise.resolve(config.materialize(writtenOnCommandLine("@ns/readme.txt"))).then(
      () => undefined,
      (err: unknown) => String(err)
    );
    expect(missing).to.not.contain("names a namespace");
  });

  it("resolves only the children a pattern reaches, so a target may read its siblings by a pattern", async () => {
    const { model, errors } = load(
      "MODE = m;\ntest_package @ns/a1 { }\ntest_package @ns/a2 { }\ntest_carrier @ns/c { deps = @ns/a*; }\n"
    );
    expect(errors).to.deep.equal([]);
    const config = model.getConfig(Constraints.of({ [BUILD_OPERATION]: "build" }), execution);
    const [built] = await config.materialize(writtenOnCommandLine("@ns/c"));
    expect((built as PackageFileSet).packages.map(pkg => pkg.packageName).sort()).to.deep.equal(["@ns/a1", "@ns/a2"]);
  });

  it("matches a `**` across nested namespaces, each laid out under its path", async () => {
    const { model, errors } = load("test_package @ns/a { }\ntest_package @ns/sub/a { }\n");
    expect(errors).to.deep.equal([]);
    const config = model.getConfig(Constraints.of({ [BUILD_OPERATION]: "build" }), execution);
    const names = async (name: string): Promise<string[]> =>
      (await config.materialize(writtenOnCommandLine(name))).flatMap(source => [...(source as FileSet)].map(([file]) => file)).sort();
    expect(await names("@ns:**")).to.deep.equal(["a/index.js", "sub/a/index.js"]);
    expect(await names("@ns:sub/*")).to.deep.equal(["index.js"]);
    /* A pattern matching one file names it as the literal does. */
    expect(await names("@ns:sub/a:index.*")).to.deep.equal(await names("@ns:sub/a:index.js"));
    /* Without `**`, a namespace a pattern matches whole is an element, which building leaves out. */
    expect(await names("@ns:*")).to.deep.equal(["index.js"]);
    /* A `?` ending a name that names nothing is part of the pattern. */
    expect(await names("@ns:?")).to.deep.equal(["index.js"]);
  });

  it("refuses two entries of nested namespaces a pattern renames to one name", async () => {
    const { model, errors } = load("test_package @ns/s1/a { }\ntest_package @ns/s2/a { }\n");
    expect(errors).to.deep.equal([]);
    const config = model.getConfig(Constraints.of({ [BUILD_OPERATION]: "build" }), execution);
    const err = await Promise.resolve(config.materialize(writtenOnCommandLine("@ns:*/a -> x"))).then(
      () => undefined,
      (e: unknown) => String(e)
    );
    expect(err).to.contain("s1/a").and.to.contain("s2/a");
  });

  it("judges a name that reaches several namespaces over all of them", async () => {
    const { model, errors } = load("test_package @a/x { }\ntest_package @b/y { }\nBOTH = @a @b;\n");
    expect(errors).to.deep.equal([]);
    const config = model.getConfig(Constraints.of({ [BUILD_OPERATION]: "build" }), execution);
    const names = (name: string): Promise<string[] | string> =>
      Promise.resolve(config.materialize(writtenOnCommandLine(name))).then(
        sources => sources.flatMap(source => [...(source as FileSet)].map(([file]) => file)).sort(),
        (err: Error) => err.message
      );
    expect(await names("BOTH/y")).to.deep.equal(["index.js"]);
    expect(await names("BOTH/z")).to.contain("declares nothing named 'z'");
  });

  it("names what a namespace answers after a '/' by the path as written, an alias's included", async () => {
    const { model, errors } = load("test_package @ns/a { }\ntest_package @ns/b { }\nN = @ns;\n");
    expect(errors).to.deep.equal([]);
    const config = model.getConfig(Constraints.of({ [BUILD_OPERATION]: "build" }), execution);
    const names = async (name: string): Promise<string[]> =>
      (await config.materialize(writtenOnCommandLine(name))).flatMap(source => [...(source as FileSet)].map(([file]) => file)).sort();
    expect(await names("N/a/index.js")).to.deep.equal(["N/a/index.js"]);
    expect(await names("N/**")).to.deep.equal(["N/a/index.js", "N/b/index.js"]);
    expect(await names("N:a/index.js")).to.deep.equal(["a/index.js"]);
  });

  it("names what an alias of a name a repository completes answers by the path as written", async () => {
    const { model, errors } = load("targetdef test_bucket_repo { }\ntest_bucket_repo @b { }\nB = @b:acme;\n");
    expect(errors).to.deep.equal([]);
    const config = model.getConfig(Constraints.of({ [BUILD_OPERATION]: "build" }), execution);
    const names = async (name: string): Promise<string[]> =>
      (await config.materialize(writtenOnCommandLine(name))).flatMap(source => [...(source as FileSet)].map(([file]) => file)).sort();
    expect(await names("B/v3/model.bin")).to.deep.equal(["B/v3/model.bin"]);
    expect(await names("B:v3/model.bin")).to.deep.equal(["v3/model.bin"]);
    expect(await names("@b:acme/v3/model.bin")).to.deep.equal(["acme/v3/model.bin"]);
  });

  it("looks up only the entries of a nested namespace that a pattern reaches", async () => {
    const { model, errors } = load("MODE = m;\ntest_package @ns/sub/x { }\ntest_carrier @ns/sub/y { deps = @ns/*/x*; }\n");
    expect(errors).to.deep.equal([]);
    const config = model.getConfig(Constraints.of({ [BUILD_OPERATION]: "build" }), execution);
    const [built] = await config.materialize(writtenOnCommandLine("@ns/sub/y"));
    expect((built as PackageFileSet).packages.map(pkg => pkg.packageName)).to.deep.equal(["@ns/sub/x"]);
  });

  it("answers a property of its name whose value is no namespace with that value", async () => {
    const { model, errors } = load("test_package @ns/tool { }\n@ns = @ns/tool;\n");
    expect(errors).to.deep.equal([]);
    expect(await answer(model, "@ns")).to.deep.equal({ name: "@ns/tool", fallback: false });
  });

  it("names a namespace with no property of its name", async () => {
    const { model } = load("test_package @ns/tool { }\n");
    expect(await childrenOf(model, "build")).to.deep.equal([["tool", false]]);
  });

  it("is built as its children, the targets it declares over its fallback's", async () => {
    const { model } = load("default @ns = @root:@ns;\ntest_package @ns/tool { }\n");
    const config = model.getConfig(Constraints.of({ [BUILD_OPERATION]: "build" }), execution);
    const expanded = await expandNamespaces(config, await config.materialize(writtenOnCommandLine("@ns")));
    expect(expanded.failures).to.deep.equal([]);
    expect(childFiles(expanded)).to.deep.equal([
      ["tool", ["index.js"]],
      ["other", ["from-fallback"]],
    ]);
  });

  it("conflicts with a target of the namespace's name", () => {
    expect(load("default @ns = @root:@ns;\ntest_package @ns/tool { }\ntest_package @ns { }\n").errors.join("\n")).to.match(/@ns/);
    expect(load("test_package @ns { }\ntest_package @ns/tool { }\ndefault @ns = @root:@ns;\n").errors.join("\n")).to.match(/@ns/);
  });

  it("allows one declaration of it per tier", () => {
    expect(load("@ns = @root:@ns;\n@ns = @root:@ns;\ntest_package @ns/tool { }\n").errors.join("\n")).to.match(/@ns/);
  });

  it("gives a repository no namespace of its own", () => {
    /* Only a property is a namespace's fallback: a repository declared under the
     * namespace's name is an ordinary target of it, which the namespace
     * conflicts with. */
    expect(load("test_ns_repo @ns { }\ntest_package @ns/tool { }\n").errors.join("\n")).to.match(/conflicts with/);
  });
});

describe("Rule selection", () => {
  /** The rule that last ran, identified by its evaluate function. */
  let lastRan: RuleDefinition["evaluate"] | undefined;
  function recording(): RuleDefinition["evaluate"] {
    const evaluate: RuleDefinition["evaluate"] = () => {
      lastRan = evaluate;
      return Computable.resolve(EMPTY_FILESET);
    };
    return evaluate;
  }

  const wildcardRule = recording();
  const testRule = recording();
  const specificTestRule = recording();
  const defaultRule = recording();
  const overrideRule = recording();

  /**
   * A model over the given build-file text and rules. Each type a rule is
   * registered for, and each of `types`, is declared (unless `input` declares it)
   * and given a target `a_<type>` for {@link selected} to build.
   */
  function modelOf(input: string, rules: RuleDefinition[], types: string[] = []): ReturnType<typeof toBuildModel> {
    const errors: string[] = [];
    const log = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const subjects = [...new Set([...rules.flatMap(rule => (rule.type === undefined ? [] : [rule.type])), ...types])]
      .map(type => `${input.includes(`targetdef ${type} `) ? "" : `targetdef ${type} { }\n`}${type} a_${type} { }\n`)
      .join("");
    const built = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input + subjects, log)], log, [{ rules }]);
    expect(errors).to.deep.equal([]);
    return built;
  }

  /** The evaluate function of the rule selected for a target of `type` under
   * `config`, or undefined if none applies. */
  async function selected(from: ReturnType<typeof toBuildModel>, type: string, config: Record<string, string> = {}): Promise<unknown> {
    lastRan = undefined;
    try {
      await from.getConfig(Constraints.of(config), execution).materialize(writtenOnCommandLine(`a_${type}`));
    } catch (err) {
      if (err instanceof NoRuleFoundError) {
        return undefined;
      }
      throw err instanceof DependencyFailedError ? err.cause : err;
    }
    return lastRan;
  }

  const model = modelOf(
    "",
    [
      { type: "reg_test", properties: {}, evaluate: wildcardRule },
      { type: "reg_test", properties: { BUILD_OPERATION: "test" }, evaluate: testRule },
      /* A type with only operation-specific rules (no {} catch-all), so an
       * operation it doesn't cover falls through to the default rule. */
      { type: "reg_specific", properties: { BUILD_OPERATION: "test" }, evaluate: specificTestRule },
      /* A type-specific rule matching the same operation as the default rule, to
       * prove the type-specific one is preferred. */
      { type: "reg_override", properties: { BUILD_OPERATION: "reg_default" }, evaluate: overrideRule },
      { properties: { BUILD_OPERATION: "reg_default" }, evaluate: defaultRule },
    ],
    ["no_such_type", "some_other_type"]
  );

  it("selects the most specific matching rule", async () => {
    expect(await selected(model, "reg_test")).to.equal(wildcardRule);
    expect(await selected(model, "reg_test", { BUILD_OPERATION: "build" })).to.equal(wildcardRule);
    expect(await selected(model, "reg_test", { BUILD_OPERATION: "test" })).to.equal(testRule);
    /* Unrelated constraints don't disturb selection */
    expect(await selected(model, "reg_test", { BUILD_OPERATION: "test", arch: "armv7" })).to.equal(testRule);
  });

  it("selects nothing when no rule matches", async () => {
    expect(await selected(model, "no_such_type")).to.equal(undefined);
  });

  it("falls back to a default rule for any type when no type-specific rule matches", async () => {
    /* A type with no rules at all: the default rule applies */
    expect(await selected(model, "some_other_type", { BUILD_OPERATION: "reg_default" })).to.equal(defaultRule);
    /* A type that HAS rules, but none matching this operation: still falls back */
    expect(await selected(model, "reg_specific", { BUILD_OPERATION: "reg_default" })).to.equal(defaultRule);
  });

  it("lets a type's own {} wildcard shadow the default rule", async () => {
    /* reg_test's {} rule is type-specific, so it matches every operation and the
     * default is never reached — the type dimension dominates. */
    expect(await selected(model, "reg_test", { BUILD_OPERATION: "reg_default" })).to.equal(wildcardRule);
  });

  it("prefers a type-specific rule over a default rule matching the same operation", async () => {
    expect(await selected(model, "reg_override", { BUILD_OPERATION: "reg_default" })).to.equal(overrideRule);
  });

  it("errors on an ambiguous (equally-specific) rule tie rather than picking first-registered", async () => {
    const tied = modelOf("", [
      { type: "amb", properties: { BUILD_OPERATION: "test" }, evaluate: testRule },
      { type: "amb", properties: { arch: "armv7" }, evaluate: specificTestRule },
    ]);
    /* Both rules have one key and both match, so neither is more specific. */
    await expect(selected(tied, "amb", { BUILD_OPERATION: "test", arch: "armv7" })).to.be.rejectedWith(
      /Ambiguous 'amb' rule selection/
    );
    /* But a config satisfying only one of them selects cleanly. */
    expect(await selected(tied, "amb", { BUILD_OPERATION: "test" })).to.equal(testRule);
  });

  describe("reads the configuration as properties", () => {
    const rules: RuleDefinition[] = [
      { type: "typed", properties: {}, evaluate: wildcardRule },
      { type: "typed", properties: { MODE: "fast" }, evaluate: testRule },
    ];

    it("matches a `default` nothing overrides", async () => {
      expect(await selected(modelOf("default MODE = fast;\n", rules), "typed")).to.equal(testRule);
    });

    it("matches a declared global, over the default", async () => {
      const declared = modelOf("default MODE = slow;\nMODE = fast;\n", rules);
      expect(await selected(declared, "typed")).to.equal(testRule);
    });

    it("matches an override of what is declared", async () => {
      const declared = modelOf("default MODE = fast;\n", rules);
      expect(await selected(declared, "typed", { MODE: "slow" })).to.equal(wildcardRule);
      expect(await selected(modelOf("default MODE = slow;\n", rules), "typed", { MODE: "fast" })).to.equal(testRule);
    });

    it("matches by pattern, as a guard does", async () => {
      const globbed = modelOf("default PLATFORM = x86_64-linux-gnu;\n", [
        { type: "typed", properties: {}, evaluate: wildcardRule },
        { type: "typed", properties: { PLATFORM: "*-linux-*" }, evaluate: testRule },
      ]);
      expect(await selected(globbed, "typed")).to.equal(testRule);
      expect(await selected(globbed, "typed", { PLATFORM: "arm64-darwin" })).to.equal(wildcardRule);
    });

    it("skips a rule keyed on a name nothing declares", async () => {
      expect(await selected(modelOf("", rules), "typed")).to.equal(wildcardRule);
      /* A target of that name is not a property either. */
      expect(await selected(modelOf("targetdef typed { }\ntyped MODE { }\n", rules), "typed")).to.equal(wildcardRule);
    });

    it("skips a rule keyed on a property no declaration supplies here", async () => {
      const guarded = modelOf("default FLAVOUR = plain;\nMODE<FLAVOUR=spicy> = fast;\n", rules);
      expect(await selected(guarded, "typed")).to.equal(wildcardRule);
      expect(await selected(guarded, "typed", { FLAVOUR: "spicy" })).to.equal(testRule);
    });

    it("fails on a key that cannot be read, rather than skipping its rule", async () => {
      const broken = modelOf("MODE = ${UNDECLARED};\n", rules);
      await expect(selected(broken, "typed")).to.be.rejectedWith(/UNDECLARED/);
    });
  });

  it("reports a cycle through a key whose value needs a target selected on it", async () => {
    /* `u` settles asynchronously, so by the time it asks for `t` again, t's own
     * evaluation — waiting on MODE, which is waiting on u — is already cached. */
    const cyclic = modelOf(
      "targetdef typed { }\ntargetdef mid { deps = PACKAGES; }\nMODE = `u`;\nmid u { deps = t; }\ntyped t { }\n",
      [
        { type: "typed", properties: {}, evaluate: wildcardRule },
        { type: "typed", properties: { MODE: "fast" }, evaluate: testRule },
        {
          type: "mid",
          properties: {},
          requirements: context =>
            Computable.from<void>(resolve => setTimeout(resolve, 5)).then(() => ({
              build: { deps: context.getPackageProperty("deps") },
            })),
          evaluate: () => Computable.resolve(EMPTY_FILESET),
        },
      ]
    );
    const outcome = await settledOr(
      Promise.resolve(
        cyclic.getConfig(Constraints.of({ BUILD_OPERATION: "run" }), execution).materialize(writtenOnCommandLine("t"))
      ).then(
        () => "built",
        (err: Error) => {
          let cause = err;
          while (cause instanceof DependencyFailedError || cause instanceof ReferenceFailedError) {
            cause = cause.cause;
          }
          return cause.message;
        }
      ),
      "never settled"
    );
    expect(outcome).to.equal("Circular dependency: 't' depends on itself");
  });

  describe("on the target's own properties", () => {
    let ran: string[] = [];
    const record =
      (name: string): RuleDefinition["evaluate"] =>
      () => {
        ran.push(name);
        return Computable.resolve(EMPTY_FILESET);
      };
    const rules: RuleDefinition[] = [
      { type: "typed", properties: {}, evaluate: record("wildcard") },
      { type: "typed", properties: {}, targetProperties: { flavour: "van*" }, evaluate: record("vanilla") },
      { type: "typed", properties: { MODE: "fast" }, evaluate: record("fast") },
      { type: "typed", properties: { MODE: "fast" }, targetProperties: { flavour: "van*" }, evaluate: record("fast vanilla") },
      /* Builds an anonymous `typed` of the flavour it is given. */
      {
        type: "outer",
        properties: {},
        evaluate: context => context.getString("inner").then(inner => context.subTarget("typed", inner ? { flavour: inner } : {})),
      },
    ];
    const DEFS = "targetdef typed { flavour = STRING; srcs = FILES; }\ntargetdef outer { inner = STRING; }\n";

    async function build(input: string, name: string, config: Record<string, string> = {}): Promise<string[]> {
      ran = [];
      await modelOf(DEFS + input, rules)
        .getConfig(Constraints.of(config), execution)
        .materialize(writtenOnCommandLine(name));
      return ran;
    }

    it("selects the rule whose pattern the target's property matches", async () => {
      expect(await build("typed t { flavour = vanilla; }\n", "t")).to.deep.equal(["vanilla"]);
      expect(await build("typed t { flavour = chocolate; }\n", "t")).to.deep.equal(["wildcard"]);
    });

    it("skips such a rule for a target that does not set the property", async () => {
      expect(await build("typed t { }\n", "t")).to.deep.equal(["wildcard"]);
    });

    it("reads the property as the target resolves it", async () => {
      expect(await build("KIND = vanilla;\ntyped t { flavour = ${KIND}; }\n", "t")).to.deep.equal(["vanilla"]);
      const guarded = "default MODE = slow;\ntyped t { flavour<MODE=fast> = vanilla; }\n";
      expect(await build(guarded, "t")).to.deep.equal(["wildcard"]);
    });

    it("counts both guards' keys when ranking", async () => {
      const input = "default MODE = slow;\ntyped t { flavour = vanilla; }\n";
      expect(await build(input, "t", { MODE: "fast" })).to.deep.equal(["fast vanilla"]);
      expect(await build("default MODE = slow;\ntyped t { }\n", "t", { MODE: "fast" })).to.deep.equal(["fast"]);
    });

    it("judges an anonymous target against the inputs it is given", async () => {
      expect(await build("outer o { inner = vanilla; }\n", "o")).to.deep.equal(["vanilla"]);
      expect(await build("outer o { }\n", "o")).to.deep.equal(["wildcard"]);
    });

    it("reports a property that cannot be read against the target", async () => {
      await expect(build("typed t { flavour = ${UNDECLARED}; }\n", "t")).to.be.rejectedWith(DependencyFailedError);
    });

    it("reports no rule where none applies, with how each rule was judged", async () => {
      const only = modelOf(DEFS + "typed t { flavour = chocolate; }\n", [rules[1]]);
      const failure = (await only
        .getConfig(Constraints.of({}), execution)
        .materialize(writtenOnCommandLine("t"))
        .then(
          () => undefined,
          (err: Error) => err
        )) as NoRuleFoundError;
      expect(failure).to.be.instanceOf(NoRuleFoundError);
      expect(failure.candidates).to.deep.equal([[{ key: "flavour", own: true, pattern: "van*", value: "chocolate", matched: false }]]);
    });

    it("rejects a rule selecting on a property its type does not declare as a STRING", () => {
      const keyed = (key: string): RuleDefinition[] => [
        { type: "typed", properties: {}, targetProperties: { [key]: "x" }, evaluate: wildcardRule },
      ];
      expect(() => modelOf(DEFS, keyed("colour"))).to.throw(
        /selects on its property 'colour', which 'typed' does not declare as a STRING/
      );
      expect(() => modelOf(DEFS, keyed("srcs"))).to.throw(/'srcs'/);
    });
  });

  describe("on a targetdef that extends another", () => {
    /** Make what a rule built: the one file `file`, named by the rule and holding what it read. */
    const made = (file: string, text: string): FileSet => new FileSet(new Map([[file, new MemoryFile(Buffer.from(text))]]));
    const baseRule: RuleDefinition = {
      type: "base",
      properties: {},
      evaluate: context =>
        context.getString("flavour").then(flavour => made("base.txt", `${context.name} ${flavour?.toUnmaskedString() ?? "-"}`)),
    };
    const baseTestRule: RuleDefinition = {
      type: "base",
      properties: { BUILD_OPERATION: "test" },
      evaluate: context => Computable.resolve(made("tested.txt", context.name)),
    };
    /* Builds what the base type's rule builds for it, beside a file of its own. */
    const derivedRule: RuleDefinition = {
      type: "derived",
      properties: { BUILD_OPERATION: "build" },
      evaluate: (context, requirements) =>
        Computable.forAll([baseRule.evaluate(context, requirements), context.getString("extra")], (base, extra) =>
          FileSet.unionAll(base as FileSet, made("derived.txt", extra?.toUnmaskedString() ?? "-"))
        ),
    };
    const DEFS =
      "targetdef base { flavour = STRING default vanilla; srcs = FILES; }\n" +
      "targetdef derived extends base { extra = STRING; flavour = STRING default chocolate; }\n" +
      "targetdef grandchild extends derived { }\n";

    async function build(
      input: string,
      name: string,
      config: Record<string, string> = { BUILD_OPERATION: "build" }
    ): Promise<Map<string, string>> {
      const files = (await modelOf(DEFS + input, [baseRule, baseTestRule, derivedRule], ["grandchild"])
        .getConfig(Constraints.of(config), execution)
        .materialize(writtenOnCommandLine(name))) as FileSet[];
      return new Map(
        await Promise.all(
          [...FileSet.unionAll(...files)].map(async ([file, content]): Promise<[string, string]> => [file, await content.readString()])
        )
      );
    }

    /** @return the errors loading `input` reports. */
    function errorsOf(input: string): string[] {
      const errors: string[] = [];
      const log = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
      try {
        toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, log)], log, [{ rules: [] }]);
      } catch {
        /* Reported through the log. */
      }
      return errors;
    }

    it("has every property of its base, a redeclared one as it declares it", async () => {
      const def = modelOf(DEFS, [])
        .getTargetDefs()
        .find(target => target.name === "derived")!;
      expect([...def.properties.keys()]).to.deep.equal(["flavour", "srcs", "extra"]);
      expect(
        modelOf(DEFS, [])
          .getTargetDefs()
          .find(target => target.name === "grandchild")!
          .properties.has("extra")
      ).to.equal(true);
    });

    it("selects its own rule before its base's, and its base's where none of its own applies", async () => {
      expect(await build("derived d { extra = more; }\n", "d")).to.deep.equal(
        new Map([
          ["base.txt", "d chocolate"],
          ["derived.txt", "more"],
        ])
      );
      expect(await build("derived d { }\n", "d", { BUILD_OPERATION: "test" })).to.deep.equal(new Map([["tested.txt", "d"]]));
    });

    it("selects the rules of the nearest type it extends that has any", async () => {
      /* `grandchild` has no rule: `derived`'s builds it. */
      expect(await build("grandchild g { flavour = mint; }\n", "g")).to.deep.equal(
        new Map([
          ["base.txt", "g mint"],
          ["derived.txt", "-"],
        ])
      );
    });

    it("reports the operations of its own rules and its bases'", () => {
      expect(modelOf(DEFS, [baseRule, baseTestRule, derivedRule], ["grandchild"]).getOperations("grandchild")).to.deep.equal([
        "*",
        "build",
        "test",
      ]);
    });

    it("refuses a base that is not a targetdef, or a chain of bases leading back to it", () => {
      expect(errorsOf("targetdef d extends nothing { }\n").join("\n")).to.match(
        /Targetdef 'd' extends 'nothing', which is not a targetdef/
      );
      expect(errorsOf("targetdef a extends b { }\ntargetdef b extends a { }\n").join("\n")).to.match(/Targetdef 'a' extends itself/);
      expect(errorsOf("targetdef a extends a { }\n").join("\n")).to.match(/Targetdef 'a' extends itself/);
      expect(errorsOf("targetdef a extends { }\n")).to.not.deep.equal([]);
    });

    it("allows a redeclared property its base's type, a new default, and REQUIRED, and nothing else", () => {
      const base = "targetdef base { srcs = FILES; name = REQUIRED STRING; mode = STRING default x; }\n";
      expect(
        errorsOf(base + "targetdef d extends base { srcs = REQUIRED FILES; name = REQUIRED STRING; mode = STRING default y; }\n")
      ).to.deep.equal([]);
      expect(errorsOf(base + "targetdef d extends base { srcs = PACKAGES; }\n").join("\n")).to.match(
        /Targetdef 'd' redeclares the property 'srcs' incompatibly: it declares it PACKAGES, where 'base' declares it FILES/
      );
      expect(errorsOf(base + "targetdef d extends base { name = STRING; }\n").join("\n")).to.match(
        /redeclares the property 'name' incompatibly: it does not declare it REQUIRED, where 'base' does/
      );
    });
  });
});

describe("inspecting a target's collection", () => {
  /** The targets whose rule was evaluated, in order. */
  let proceeded: string[] = [];
  const libRule = (part: string, properties: Record<string, string>): RuleDefinition => ({
    type: "lib",
    properties,
    requirements: context => {
      const deps = context.getPackageProperty("deps", BUILD_OVERRIDE);
      /* The package's own requirements under `build`; under `test`, a
       * requirement of the test run alone. */
      return Computable.resolve({ build: { srcs: context.getFileProperty("srcs"), [part === "deps" ? "dependencies" : part]: deps } });
    },
    evaluate: (context, requirements) =>
      Computable.forAll(
        [requirements.materializeAll(), requirements.packages(part === "deps" ? "dependencies" : part)],
        (_collected, deps) => {
          proceeded.push(context.name);
          return new PackageFileSet([["index.js", new MemoryFile(Buffer.from(context.name))]], context.name, "1.0.0", deps);
        }
      ),
  });
  /* A rule with requirements that delivers files, not a package. */
  const filesRule: RuleDefinition = {
    type: "files",
    properties: {},
    requirements: context => Computable.resolve({ build: { srcs: context.getFileProperty("srcs") } }),
    evaluate: context => {
      proceeded.push(context.name);
      return Computable.resolve(new FileSet(new Map([["out.txt", new MemoryFile(Buffer.from(context.name))]])));
    },
  };
  /* A `run` rule whose one requirement is its own target under `build`. */
  const runRule: RuleDefinition = {
    type: "lib",
    properties: { BUILD_OPERATION: "run" },
    requirements: context =>
      Computable.resolve({
        build: { pkg: context.getPackageSelf(BUILD_OVERRIDE) },
      }),
    evaluate: (context, requirements) =>
      requirements.materializeAll().then(({ pkg }) => {
        proceeded.push(`${context.name}[run]`);
        return Computable.resolve(pkg[0]);
      }),
  };
  const rules: RuleDefinition[] = [
    libRule("deps", {}),
    libRule("test_deps", { BUILD_OPERATION: "test" }),
    runRule,
    filesRule,
    { type: "plain", properties: {}, evaluate: () => Computable.resolve(EMPTY_FILESET) },
  ];
  const DEFS = "targetdef lib { srcs = FILES; deps = PACKAGES; }\ntargetdef files { srcs = FILES; }\ntargetdef plain { }\n";

  function configOf(input: string): BuildContext {
    const errors: string[] = [];
    const log = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const built = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", DEFS + input, log)], log, [{ rules }]);
    expect(errors).to.deep.equal([]);
    return built.getConfig(Constraints.of({}), execution);
  }

  /** Resolve `name` and list each requirement's package ids, by requirement name. */
  async function inspected(config: BuildContext, name: string): Promise<Record<string, string[]>> {
    const parts = requirementsOf(await config.resolve(writtenOnCommandLine(name)));
    return Object.fromEntries([...parts].map(([part, resolved]) => [part, resolved.filter(isPackage).map(pkg => pkg.packageId)]));
  }

  beforeEach(() => {
    proceeded = [];
  });

  it("yields what the rule requires, building nothing", async () => {
    const config = configOf("lib base { }\nlib mid { deps = base; }\nlib app { deps = mid; }");
    expect(await inspected(config, "app")).to.deep.equal({ srcs: [], dependencies: ["mid@*"] });
    expect(proceeded).to.deep.equal([]);
  });

  it("states each package with the packages it requires", async () => {
    const config = configOf("lib base { }\nlib mid { deps = base; }\nlib app { deps = mid; }");
    const [mid] = requirementsOf(await config.resolve(writtenOnCommandLine("app"))).get("dependencies")!;
    expect(mid).to.be.instanceOf(ResolvedNode);
    expect((mid as ResolvedNode).packages.map(pkg => pkg.packageId)).to.deep.equal(["base@*"]);
  });

  it("answers for a target and for one that depends on it", async () => {
    const config = configOf("lib base { }\nlib app { deps = base; }");
    const [base, app] = await Promise.all([inspected(config, "base"), inspected(config, "app")]);
    expect(base).to.deep.equal({ srcs: [], dependencies: [] });
    expect(app).to.deep.equal({ srcs: [], dependencies: ["base@*"] });
  });

  it("reads a projection into a package as no requirement", async () => {
    const config = configOf("lib base { }\nlib mid { deps = base:index.js; }\nlib app { deps = mid base:*.js; }");
    expect(await inspected(config, "app")).to.deep.equal({ srcs: [], dependencies: ["mid@*"] });
    const [mid] = requirementsOf(await config.resolve(writtenOnCommandLine("app"))).get("dependencies")!;
    expect((mid as ResolvedNode).packages).to.deep.equal([]);
    expect(proceeded).to.deep.equal([]);
  });

  it("reads a rule's requirement of its own target without building it", async () => {
    const config = configOf("lib base { }\nlib app { deps = base; }");
    expect(await inspected(config, "app<BUILD_OPERATION=run>")).to.deep.equal({ pkg: ["app@*"] });
    expect(proceeded).to.deep.equal([]);
    /* Materialized, the run rule is given the target's own build. */
    const [built] = await config.materialize(writtenOnCommandLine("app<BUILD_OPERATION=run>"));
    expect((built as PackageFileSet).packageId).to.equal("app@1.0.0");
    expect(proceeded).to.deep.equal(["base", "app", "app[run]"]);
  });

  it("reports a cycle among what is read, building nothing", async () => {
    const failure = await configOf("lib a { deps = b; }\nlib b { deps = a; }")
      .resolve(writtenOnCommandLine("a"))
      .then(
        () => undefined,
        err => err
      );
    expect(circularOf(failure)).to.be.instanceOf(CircularDependencyError);
    expect(proceeded).to.deep.equal([]);
  });

  it("reads a name a constraint overrides as what it is overridden to", async () => {
    const errors: string[] = [];
    const log = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const built = toBuildModel(
      [parseBuildString(EMPTY_FILESET, "TEST.fabr", DEFS + "lib base { }\nlib alt { }\nlib app { deps = base; }", log)],
      log,
      [{ rules }]
    );
    const config = built.getConfig(Constraints.of({ base: "alt" }), execution);
    expect(await inspected(config, "app")).to.deep.equal({ srcs: [], dependencies: ["alt@*"] });
  });

  it("shows a target that builds files as it shows any target, unbuilt", async () => {
    const config = configOf("files gen { }\nlib app { deps = gen; }");
    expect(await inspected(config, "app")).to.deep.equal({ srcs: [], dependencies: ["gen@*"] });
    expect(proceeded).to.deep.equal([]);
  });

  it("asks under the configuration the name requires", async () => {
    const config = configOf("lib base { }\nlib app { deps = base; }");
    expect(await inspected(config, "app<BUILD_OPERATION=test>")).to.deep.equal({ srcs: [], test_deps: ["base@*"] });
  });

  it("yields no parts for a target whose rule has no requirements", async () => {
    expect(await inspected(configOf("plain p { }"), "p")).to.deep.equal({});
  });

  it("resolves a global to the targets it names, each resolved to its node without being built", async () => {
    const config = configOf("lib base { }\nDEPS = base;");
    const [base] = (await config.resolve(writtenOnCommandLine("DEPS"))).denoted;
    expect(ownRequirements(base)).to.not.equal(undefined);
    expect((base as ResolvedNode).packageId).to.equal("base@*");
    expect(proceeded).to.deep.equal([]);
  });

  it("resolves a projection into a target to the projection pending over its node", async () => {
    const [selected] = (await configOf("lib base { }").resolve(writtenOnCommandLine("base:lib/*.js"))).denoted;
    expect(selected).to.be.instanceOf(ProjectedPackage);
    expect(((selected as ProjectedPackage).base as ResolvedNode).packageName).to.equal("base");
  });
});

describe("a reference to a target", () => {
  /** The targets whose rule was evaluated, in order. */
  let evaluated: string[] = [];
  /* A package made from its `deps`, with one file. */
  const libRule: RuleDefinition = {
    type: "lib",
    properties: {},
    requirements: context => Computable.resolve({ build: { dependencies: context.getPackageProperty("deps") } }),
    evaluate: (context, requirements) =>
      Computable.forAll([requirements.materializeAll(), requirements.packages("dependencies")], (_collected, packages) => {
        evaluated.push(context.name);
        return new PackageFileSet([["index.js", new MemoryFile(Buffer.from(context.name))]], context.name, "1.0.0", packages);
      }),
  };
  /* Plain files. */
  const genRule: RuleDefinition = {
    type: "gen",
    properties: {},
    requirements: () => Computable.resolve({ build: {} }),
    evaluate: context => {
      evaluated.push(context.name);
      return Computable.resolve(new FileSet(new Map([["out.txt", new MemoryFile(Buffer.from(context.name))]])));
    },
  };
  /* Plain files: one, named for the target. */
  const noteRule: RuleDefinition = {
    type: "note",
    properties: {},
    evaluate: context =>
      Computable.resolve(new FileSet(new Map([[`${context.name}.txt`, new MemoryFile(Buffer.from(context.name))]]))),
  };
  /* A package that requires nothing, from a rule that states no requirements. */
  const bareLibRule: RuleDefinition = {
    type: "barelib",
    properties: {},
    evaluate: context =>
      Computable.resolve(new PackageFileSet([["index.js", new MemoryFile(Buffer.from(context.name))]], context.name, "1.0.0")),
  };
  /* A package whose build fails. */
  const badLibRule: RuleDefinition = {
    type: "badlib",
    properties: {},
    evaluate: () => Computable.reject(new FabrError("it broke")),
  };
  const brokenRule: RuleDefinition = {
    type: "broken",
    properties: {},
    requirements: () => Computable.resolve({ build: {} }),
    evaluate: () => Computable.reject(new FabrError("it broke")),
  };
  /* Records what each of its `deps` delivered: `package <name>` for a package,
   * and the file names of anything else. */
  const userRule: RuleDefinition = {
    type: "user",
    properties: {},
    requirements: context => Computable.resolve({ build: { deps: context.getPackageProperty("deps") } }),
    evaluate: (context, requirements) =>
      requirements.materializeAll().then(({ deps }) => {
        evaluated.push(context.name);
        const names = deps.flatMap(dep =>
          dep instanceof PackageFileSet ? [`package ${dep.packageName}`] : [...(dep as FileSet)].map(([name]) => name)
        );
        return Computable.resolve(new FileSet(new Map([["names", new MemoryFile(Buffer.from(names.join(",")))]])));
      }),
  };
  /* Reads `extra` in `evaluate`, outside its requirements, and materializes
   * none of it. */
  const readerRule: RuleDefinition = {
    type: "reader",
    properties: {},
    requirements: () => Computable.resolve({ build: {} }),
    evaluate: context => context.getPackageProperty("extra").then(() => EMPTY_FILESET),
  };
  /* A package naming each of its `deps` as a provided requirement. */
  const peerLibRule: RuleDefinition = {
    type: "peerlib",
    properties: {},
    requirements: context => Computable.resolve({ build: { dependencies: context.getPackageProperty("deps") } }),
    evaluate: (context, requirements) =>
      Computable.forAll([requirements.materializeAll(), requirements.packages("dependencies")], (_collected, packages) => {
        return new PackageFileSet(
          [["index.js", new MemoryFile(Buffer.from(context.name))]],
          context.name,
          "1.0.0",
          packages.map(edge => ({ ...edge, provided: "expected" as const }))
        );
      }),
  };
  /* The packages the last `outer` handed its sub-target. */
  let handed: PackageFileSet[] = [];
  /* Hands the packages among its `deps` to an `inner` sub-target as they are. */
  const outerRule: RuleDefinition = {
    type: "outer",
    properties: {},
    requirements: context => Computable.resolve({ build: { deps: context.getPackageProperty("deps") } }),
    evaluate: (context, requirements) =>
      requirements.materializeAll().then(({ deps }) => {
        handed = deps.filter((dep): dep is PackageFileSet => dep instanceof PackageFileSet);
        return context.subTarget("inner", { deps: handed }, { label: "inner" });
      }),
  };
  /* Records, per package among its `deps`, whether it is the very one handed. */
  const innerRule: RuleDefinition = {
    type: "inner",
    properties: {},
    requirements: context => Computable.resolve({ build: { deps: context.getPackageProperty("deps") } }),
    evaluate: (_context, requirements) =>
      requirements.materializeAll().then(({ deps }) => {
        const names = deps.map(dep => (dep instanceof PackageFileSet ? `${dep.packageName}:${handed.includes(dep)}` : "files"));
        return new FileSet(new Map([["names", new MemoryFile(Buffer.from(names.join(",")))]]));
      }),
  };
  const DEFS =
    ["lib", "user", "peerlib", "outer", "inner"].map(type => `targetdef ${type} { deps = PACKAGES; }\n`).join("") +
    "targetdef gen { }\ntargetdef note { }\ntargetdef broken { }\ntargetdef badlib { }\ntargetdef barelib { }\ntargetdef reader { extra = PACKAGES; }\n";

  function configOf(input: string): BuildContext {
    const errors: string[] = [];
    const log = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const built = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", DEFS + input, log)], log, [
      {
        rules: [
          libRule,
          genRule,
          noteRule,
          brokenRule,
          badLibRule,
          bareLibRule,
          userRule,
          readerRule,
          peerLibRule,
          outerRule,
          innerRule,
        ],
      },
    ]);
    expect(errors).to.deep.equal([]);
    return built.getConfig(Constraints.of({}), execution);
  }

  /** Materialize `u` and return what its deps delivered, as its rule saw them. */
  async function delivered(config: BuildContext): Promise<string> {
    const [result] = await config.materialize(writtenOnCommandLine("u"));
    return (await (result as FileSet).getFile("names")!.readString()).toString();
  }

  /** Unwrap `err` from the target boundaries around it. */
  function rootCause(err: unknown): unknown {
    let cause = err;
    while (cause instanceof DependencyFailedError || cause instanceof ReferenceFailedError) {
      cause = cause.cause;
    }
    return cause;
  }

  beforeEach(() => {
    evaluated = [];
  });

  it("builds none of the names it was given when one names nothing", async () => {
    const config = configOf("gen g { }\n");
    const failure = await Promise.resolve(buildOperation(config, [writtenOnCommandLine("g"), writtenOnCommandLine("nosuch")])).then(
      () => undefined,
      (err: FabrError) => err.message
    );
    expect(failure).to.equal("Unknown name 'nosuch'");
    expect(evaluated).to.deep.equal([]);
  });

  it("builds the names it was given beside one naming targets that fail", async () => {
    const config = configOf("gen g { }\nlib c1 { deps = c2; }\nlib c2 { deps = c1; }\nlib b { deps = nosuch; }\nBOTH = b c1;\n");
    const failure = await Promise.resolve(buildOperation(config, [writtenOnCommandLine("g"), writtenOnCommandLine("BOTH")])).then(
      () => undefined,
      (err: FabrError) => err.message
    );
    expect(failure).to.contain("Circular dependency");
    expect(evaluated).to.include("g");
  });

  it("gives each file a target delivers the reference that resolves to it", async () => {
    const config = configOf("gen g { }\nlib l { }\n");
    const sourcePaths = async (name: string): Promise<Array<[string, string | undefined]>> => {
      const [built] = await config.materialize(writtenOnCommandLine(name));
      return [...(built as FileSet)].map(([file]) => [file, (built as FileSet).sourcePathOf(file)]);
    };
    expect(await sourcePaths("g")).to.deep.equal([["out.txt", "g:out.txt"]]);
    expect(await sourcePaths("l")).to.deep.equal([["index.js", "l:index.js"]]);
    /* The same in any configuration: a configuration names no source. */
    expect(await sourcePaths("g<FLAVOR=x>")).to.deep.equal([["out.txt", "g:out.txt"]]);
    /* One prefix names every file, so the set says so whole. */
    const [built] = await config.materialize(writtenOnCommandLine("l"));
    expect((built as FileSet).sourcePathPrefix).to.equal("l:");
  });

  it("gives each file a reader delivers the reference that resolves to it", async () => {
    const log = new LogFormatter(LogLevel.Info, () => undefined);
    const model = toBuildModel(
      [parseBuildString(EMPTY_FILESET, "TEST.fabr", "targetdef test_reader { }\ntest_reader @reg { }\n", log)],
      log,
      testContributions
    );
    const config = model.getConfig(Constraints.of({}), execution);
    const [pkg] = await config.materialize(writtenOnCommandLine("@reg:pkg:1.2.0"));
    expect([...(pkg as FileSet)].map(([file]) => [file, (pkg as FileSet).sourcePathOf(file)])).to.deep.equal([
      ["pkg/data.txt", "@reg:pkg:1.2.0:pkg/data.txt"],
    ]);
    expect((pkg as FileSet).sourcePathPrefix).to.equal("@reg:pkg:1.2.0:");
  });

  it("gives the files of a reader's package read as files the references that resolve to them", async () => {
    const log = new LogFormatter(LogLevel.Info, () => undefined);
    const model = toBuildModel(
      [parseBuildString(EMPTY_FILESET, "TEST.fabr", "targetdef test_reader { }\ntest_reader @reg { }\n", log)],
      log,
      testContributions
    );
    const config = model.getConfig(FILES_OVERRIDE, execution);
    const sources = await config.materialize(writtenOnCommandLine("@reg:pkg:1.2.0"));
    expect(sources.flatMap(set => [...(set as FileSet)].map(([file]) => [file, (set as FileSet).sourcePathOf(file)]))).to.deep.equal([
      ["pkg/data.txt", "@reg:pkg:1.2.0:pkg/data.txt"],
    ]);
  });

  it("resolves a reader's references under sources together, each version with the versions it requires", async () => {
    const log = new LogFormatter(LogLevel.Info, () => undefined);
    const model = toBuildModel(
      [parseBuildString(EMPTY_FILESET, "TEST.fabr", "targetdef test_sources_reader { }\ntest_sources_reader @src { }\n", log)],
      log,
      testContributions
    );
    readerRequirements.set("srcpkg@1.2.0", [{ name: "srcdep", versionConstraint: "^1.0.0" }]);
    const config = model.getConfig(Constraints.of({}), execution);
    const [node] = (await config.resolve(writtenOnCommandLine("@src:srcpkg:1.2.0<BUILD_OPERATION=sources>"))).denoted;
    expect(node).to.be.instanceOf(ResolvedNode);
    expect((node as ResolvedNode).dependencies.map(dep => `${dep.package?.packageName}@${dep.package?.version}`)).to.deep.equal([
      "srcdep@1.0.0",
    ]);
  });

  it("answers a catalog member under sources as its reader answers the version, as a reference to it is", async () => {
    const log = new LogFormatter(LogLevel.Info, () => undefined);
    const model = toBuildModel(
      [
        parseBuildString(
          EMPTY_FILESET,
          "TEST.fabr",
          "targetdef test_reader { }\ntest_reader @reg { }\ntargetdef test_catalog { deps = PACKAGES; }\ntest_catalog @pcat { deps = @reg:pfoo:1.0.0; }\n",
          log
        ),
      ],
      log,
      testContributions
    );
    const config = model.getConfig(Constraints.of({ [BUILD_OPERATION]: "build" }), execution);
    for (const name of ["@reg:pfoo:1.0.0<BUILD_OPERATION=sources>", "@pcat:pfoo<BUILD_OPERATION=sources>"]) {
      const refused = await config.materialize(writtenOnCommandLine(name)).then(
        () => "built",
        (err: unknown) => String(err)
      );
      expect(refused, name).to.match(/publishes nothing for 'sources' beside pfoo/);
    }
  });

  it("reads a catalog member a reader makes a target of as its sources under sources, and builds it as its version builds", async () => {
    const log = new LogFormatter(LogLevel.Info, () => undefined);
    const model = toBuildModel(
      [
        parseBuildString(
          EMPTY_FILESET,
          "TEST.fabr",
          "targetdef test_sources_reader { }\ntest_sources_reader @src { }\ntargetdef test_module { }\n" +
            "targetdef test_catalog { deps = PACKAGES; }\ntest_catalog @modcat { deps = @src:modlib:1.0.0 @src:moddep:1.2.0; }\n",
          log
        ),
      ],
      log,
      testContributions
    );
    readerRequirements.set("modlib@1.0.0", [{ name: "moddep", versionConstraint: "^1.0.0" }]);
    const config = model.getConfig(Constraints.of({ [BUILD_OPERATION]: "build" }), execution);
    const member = writtenOnCommandLine("@modcat:modlib<BUILD_OPERATION=sources>");
    const [node] = (await config.resolve(member)).denoted;
    /* Its requirement bound as the catalog bound it. */
    expect((node as ResolvedNode).dependencies.map(dep => `${dep.package?.packageName}@${dep.package?.version}`)).to.deep.equal([
      "moddep@1.2.0",
    ]);
    const [sources] = await config.materialize(member);
    expect([sources instanceof PackageFileSet, (sources as PackageFileSet).packageName]).to.deep.equal([true, "modlib"]);
    /* Built, it is the version itself, its requirements its own. */
    const built = await config.materialize(writtenOnCommandLine("@modcat:modlib"));
    expect(
      await FileSet.unionAll(...(built as FileSet[]))
        .getFile("built.txt")
        ?.readString()
    ).to.equal("moddep@1.0.0 modlib@1.0.0");
  });

  it("builds a catalog member a reader makes a target of at the version the catalog selected", async () => {
    const log = new LogFormatter(LogLevel.Info, () => undefined);
    const model = toBuildModel(
      [
        parseBuildString(
          EMPTY_FILESET,
          "TEST.fabr",
          "targetdef test_sources_reader { }\ntest_sources_reader @src { }\ntargetdef test_module { }\n" +
            "targetdef test_catalog { deps = PACKAGES; }\ntest_catalog @raisecat { deps = @src:rlib:^1.0.0 @src:rraiser:1.0.0; }\n",
          log
        ),
      ],
      log,
      testContributions
    );
    readerRequirements.set("rraiser@1.0.0", [{ name: "rlib", versionConstraint: "^1.1.0" }]);
    readerRequirements.set("rlib@1.1.0", [{ name: "rdep", versionConstraint: "^1.0.0" }]);
    try {
      const config = model.getConfig(Constraints.of({ [BUILD_OPERATION]: "build" }), execution);
      /* `rlib` is required from 1.0.0, and the catalog selects 1.1.0 for it, so its member is that
       * version, built as it builds alone. */
      const built = await config.materialize(writtenOnCommandLine("@raisecat:rlib"));
      expect(
        await FileSet.unionAll(...(built as FileSet[]))
          .getFile("built.txt")
          ?.readString()
      ).to.equal("rdep@1.0.0 rlib@1.1.0");
    } finally {
      readerRequirements.delete("rraiser@1.0.0");
      readerRequirements.delete("rlib@1.1.0");
    }
  });

  it("answers a reader's reference under doc with what its version publishes, and refuses one it publishes nothing for", async () => {
    const log = new LogFormatter(LogLevel.Info, () => undefined);
    const model = toBuildModel(
      [parseBuildString(EMPTY_FILESET, "TEST.fabr", "targetdef test_reader { }\ntest_reader @reg { }\n", log)],
      log,
      testContributions
    );
    const config = model.getConfig(Constraints.of({}), execution);
    const [doc] = await config.materialize(writtenOnCommandLine("@reg:pkg:1.2.0<BUILD_OPERATION=doc>"));
    expect(doc).not.to.be.instanceOf(PackageFileSet);
    expect([...(doc as FileSet)].map(([name]) => name)).to.deep.equal(["pkg/index.html"]);
    expect(await (doc as FileSet).get("pkg/index.html").then(file => file?.readString())).to.equal("doc of pkg@1.2.0");
    try {
      await config.materialize(writtenOnCommandLine("@reg:pkg:1.2.0<BUILD_OPERATION=sources>"));
      expect.fail("expected the sources of pkg to be refused");
    } catch (err) {
      expect(String(err)).to.match(/publishes nothing for 'sources' beside pkg/);
      /* The refusal is the written reference's. */
      let cause: unknown = err;
      while (cause instanceof Error && !(cause instanceof RequirementResolutionError)) {
        cause = (cause as { cause?: unknown }).cause;
      }
      expect(cause, "a RequirementResolutionError in the cause chain").to.be.instanceOf(RequirementResolutionError);
      expect((cause as RequirementResolutionError).refs.map(ref => ref.toString())).to.deep.equal(["pkg:1.2.0"]);
    }
  });

  it("hands a sub-target the packages it was given as they stand, provided requirements among them or not", async () => {
    expect(await delivered(configOf("lib base { }\nlib x { deps = base; }\nouter u { deps = x base; }"))).to.equal("x:true,base:true");
    expect(await delivered(configOf("lib base { }\npeerlib x { deps = base; }\nouter u { deps = x base; }"))).to.equal(
      "x:true,base:true"
    );
  });

  it("delivers a target and a rename of it as two packages, each for its reference, from one build", async () => {
    expect(await delivered(configOf("lib base { }\nuser u { deps = base base -> other; }"))).to.equal("package base,package other");
    expect(evaluated.filter(name => name === "base")).to.deep.equal(["base"]);
    expect(await delivered(configOf("lib base { }\nuser u { deps = base -> other base; }"))).to.equal("package other,package base");
  });

  it("leaves a sibling's edge to the target where a rename of it is delivered beside", async () => {
    const config = configOf("lib base { }\nlib mid { deps = base; }\nuser u { deps = mid base -> other; }");
    const [mid, other] = requirementsOf(await config.resolve(writtenOnCommandLine("u"))).get("deps")!;
    expect((mid as ResolvedNode).packages.map(pkg => pkg.packageName)).to.deep.equal(["base"]);
    expect((other as ResolvedNode).packageName).to.equal("other");
    expect(await delivered(config)).to.equal("package mid,package other");
  });

  it("is built by the collection point of what names it, not by reading the property", async () => {
    const config = configOf("lib base { }\nuser u { deps = base; }");
    const model = config as unknown as { resolveTarget(name: string): Computable<unknown[]> };
    const [reference] = await model.resolveTarget("base");
    expect(reference).to.be.instanceOf(TargetRef);
    expect(evaluated).to.deep.equal([]);
    expect(await delivered(config)).to.equal("package base");
    expect(evaluated).to.deep.equal(["base", "u"]);
  });

  it("resolves to its node for the reference that asks, renamed as written", async () => {
    const config = configOf("lib base { }");
    const resolved = await config.resolve(writtenOnCommandLine("base"));
    const [{ reference }] = resolved.entries.get("")!;
    expect(reference).to.be.instanceOf(TargetRef);
    expect(reference?.toString()).to.equal("base");
    /* Renamed, the package and the reference that asked for it agree. */
    const renamed = await config.resolve(writtenOnCommandLine("base -> other"));
    expect((renamed.denoted[0] as ResolvedNode).packageName).to.equal("other");
    expect(renamed.entries.get("")![0].reference?.localName).to.equal("other");
  });

  it("is built once, however many name it", async () => {
    const config = configOf("lib base { }\nlib left { deps = base; }\nlib right { deps = base; }\nuser u { deps = left right; }");
    expect(await delivered(config)).to.equal("package left,package right");
    expect(evaluated.filter(name => name === "base")).to.deep.equal(["base"]);
  });

  it("applies a projection when the target is delivered", async () => {
    expect(await delivered(configOf("gen g { }\nuser u { deps = g:out.txt; }"))).to.equal("out.txt");
    expect(await delivered(configOf("gen g { }\nuser u { deps = g:*.txt -> *.md; }"))).to.equal("out.md");
  });

  it("reports a literal projection that matches nothing in the target", async () => {
    const failure = await configOf("gen g { }\nuser u { deps = g:nope.txt; }")
      .materialize(writtenOnCommandLine("u"))
      .then(
        () => undefined,
        err => err
      );
    expect(rootCause(failure)).to.be.instanceOf(NameResolutionError);
    /* A glob that matches nothing is no error. */
    expect(await delivered(configOf("gen g { }\nuser u { deps = g:*.md; }"))).to.equal("");
  });

  it("refuses a literal projection over a target that selects nothing, where the name reached that target alone", async () => {
    const failure = await configOf("gen g { }\nuser u { deps = g:nope.txt; }")
      .materialize(writtenOnCommandLine("u"))
      .then(
        () => undefined,
        err => err
      );
    expect(rootCause(failure)).to.be.instanceOf(NameResolutionError);
  });

  it("holds no target to a literal projection where its name reached several", async () => {
    /* BOTH names two targets: each is projected on its own, and one that has
     * no such file yields none, as a reader reference among them would. */
    expect(await delivered(configOf("gen g { }\nnote n { }\nBOTH = g n;\nuser u { deps = BOTH:n.txt; }"))).to.equal("n.txt");
  });

  it("applies a rename when the target is delivered", async () => {
    expect(await delivered(configOf("lib base { }\nuser u { deps = base -> other; }"))).to.equal("package other");
  });

  it("reaches a target through a property that names it", async () => {
    expect(await delivered(configOf("lib base { }\nALL = base;\nuser u { deps = ALL; }"))).to.equal("package base");
  });

  it("attributes a target's failure to the reference it was delivered for", async () => {
    const failure = await configOf("broken b { }\nuser u { deps = b; }")
      .materialize(writtenOnCommandLine("u"))
      .then(
        () => undefined,
        err => err
      );
    expect(failure).to.be.instanceOf(DependencyFailedError);
    const hop = (failure as DependencyFailedError).cause;
    expect(hop).to.be.instanceOf(ReferenceFailedError);
    expect((rootCause(failure) as Error).message).to.equal("it broke");
  });

  it("takes a package that requires nothing from a rule that states no requirements", async () => {
    expect(await delivered(configOf("barelib b { }\nuser u { deps = b; }"))).to.equal("package b");
  });

  it("takes such a package as the dependency of another package, wherever that one is required", async () => {
    /* `b`'s rule states nothing, which is to say that `b` requires nothing;
     * `mid` states `b` and builds requiring it. */
    const built = await configOf("barelib b { }\nlib mid { deps = b; }\nuser u { deps = mid; }").materialize(
      writtenOnCommandLine("u")
    );
    expect(built).to.have.length(1);
    const [mid] = await configOf("barelib b { }\nlib mid { deps = b; }").materialize(writtenOnCommandLine("mid"));
    expect((mid as PackageFileSet).packages.map(pkg => pkg.packageName)).to.deep.equal(["b"]);
  });

  it("attributes the failure of a package, built for what requires it, to each reference crossed", async () => {
    /* `bad` and `mid` are packages, so each is built through the node its
     * requirer resolved it as, and not by the reference being materialized. */
    const failure = await configOf("badlib bad { }\nlib mid { deps = bad; }\nuser u { deps = mid; }")
      .materialize(writtenOnCommandLine("u"))
      .then(
        () => undefined,
        err => err
      );
    const crossed: string[] = [];
    const causes = new Set<string>();
    const visit = (err: unknown): void => {
      if (err instanceof MultiError) {
        err.errors.forEach(visit);
      } else if (err instanceof ReferenceFailedError) {
        crossed.push(`${err.target === undefined ? "" : declName(err.target)} ${err.value.value.toUnmaskedString()}`);
        visit(err.cause);
      } else if (err instanceof DependencyFailedError) {
        visit(err.cause);
      } else {
        causes.add((err as Error).message);
      }
    };
    visit(failure);
    expect(crossed).to.include("u mid");
    expect(crossed).to.include("mid bad");
    expect([...causes]).to.deep.equal(["it broke"]);
  });

  it("reports a cycle through references", async () => {
    const failure = await configOf("lib a { deps = b; }\nlib b { deps = a; }")
      .materialize(writtenOnCommandLine("a"))
      .then(
        () => undefined,
        err => err
      );
    expect(circularOf(failure)).to.be.instanceOf(CircularDependencyError);
  });

  it("reports a cycle whose members something else names first", async () => {
    const failure = await configOf("lib a { deps = b; }\nlib b { deps = a; }\nuser u { deps = a b; }")
      .materialize(writtenOnCommandLine("u"))
      .then(
        () => undefined,
        err => err
      );
    /* Both members fail with the cycle, and each is reported. */
    const causes = (
      failure instanceof DependencyFailedError && failure.cause instanceof MultiError ? failure.cause.errors : [failure]
    ).map(rootCause);
    expect(causes).to.have.length(2);
    causes.forEach(cause => expect(circularOf(cause)).to.be.instanceOf(CircularDependencyError));
    expect(evaluated).to.deep.equal([]);
  });

  it("does not count a reference that is looked up and never depended on", async () => {
    /* `a`'s build looks `b` up, which neither resolves nor builds it; `b`
     * requires `a`. Nothing depends on itself. */
    const built = await configOf("reader a { extra = b; }\nlib b { deps = a; }").materialize(writtenOnCommandLine("a"));
    expect(built).to.have.length(1);
  });

  it("resolves nothing a target only looks up", async () => {
    /* `a` looks `base` up and does not depend on it, so `base`'s failure to
     * resolve is not `a`'s. */
    const built = await configOf("lib base { deps = nowhere; }\nreader a { extra = base; }").materialize(writtenOnCommandLine("a"));
    expect(built).to.have.length(1);
  });

  it("resolves what a target requires where it is depended on, building none of it", async () => {
    const failure = await configOf("lib base { deps = nowhere; }\nuser u { deps = base; }")
      .resolve(writtenOnCommandLine("u"))
      .then(
        () => undefined,
        err => err
      );
    expect(rootCause(failure)).to.be.instanceOf(NameResolutionError);
    expect(evaluated).to.deep.equal([]);
  });
});

describe("BuildModel repository registration", () => {
  const provider = (): never => {
    throw new Error("unused");
  };
  it("rejects a duplicate repository type across contributions", () => {
    expect(() =>
      toBuildModel([], testLog, [{ repositories: [{ type: "dup", provider }] }, { repositories: [{ type: "dup", provider }] }])
    ).to.throw(/Duplicate repository type 'dup'/);
  });
});

describe("declared rules and repositories", () => {
  /** Make the model of `input`, its declarations' implementations those of
   * `implementations` by reference, each load recorded in `loaded`. */
  function declaredModel(input: string, implementations: Map<string, unknown>, loaded: string[], errors: string[] = []): BuildModel {
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    return toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", input, logger)], logger, testContributions, implementation => {
      const reference = implementation.value.toUnmaskedString();
      loaded.push(reference);
      return implementations.has(reference)
        ? Computable.resolve(implementations.get(reference))
        : Computable.reject(new Error(`no module ${reference}`));
    });
  }

  const content = (text: string): RuleImplementation => ({
    evaluate: () => Computable.resolve(new FileSet(new Map([["out.txt", MemoryFile.from(text)]]))),
  });

  /** @return the content of `out.txt` in what `name` materializes to. */
  async function built(model: BuildModel, name: string, constraints: Record<string, string> = {}): Promise<string> {
    const [files] = await model.getConfig(Constraints.of(constraints), execution).materialize(writtenOnCommandLine(name));
    return (files as FileSet).getFile("out.txt")!.readString();
  }

  it("builds a target with the declared rule its guards select, loading only that rule's implementation", async () => {
    const loaded: string[] = [];
    const model = declaredModel(
      "targetdef dt { kind = STRING; }\n" +
        "rule dt t<t.kind=one> = @p/q:rules/One;\n" +
        "rule dt t<t.kind=two> = @p/q:rules/Two;\n" +
        "dt a { kind = two; }\n",
      new Map([
        ["@p/q:rules/One", content("one")],
        ["@p/q:rules/Two", content("two")],
      ]),
      loaded
    );
    expect(loaded).to.deep.equal([]);
    expect(await built(model, "a")).to.equal("two");
    expect(loaded).to.deep.equal(["@p/q:rules/Two"]);
  });

  it("refuses a rule for a type nothing defines, or guarding on what its type does not declare", () => {
    const errors: string[] = [];
    declaredModel(
      "targetdef dt { srcs = FILES; }\nrule nope n = @p/q:rules/R;\nrule dt t<t.srcs=x> = @p/q:rules/R;\n",
      new Map(),
      [],
      errors
    );
    expect(errors.join("\n")).to.contain("A rule for unknown target type 'nope'");
    expect(errors.join("\n")).to.contain("A rule for 'dt' selects on its property 'srcs', which 'dt' does not declare as a STRING");
  });

  it("fails a target whose rule's implementation cannot be loaded, naming the implementation", async () => {
    const model = declaredModel("targetdef dt { }\nrule dt t = @p/q:rules/Missing;\ndt a { }\n", new Map(), []);
    const failure = await built(model, "a").then(
      () => undefined,
      (err: Error) => err
    );
    expect(failure).to.be.instanceOf(DependencyFailedError);
    expect((failure as DependencyFailedError).cause.message).to.match(
      /The rule implementation '@p\/q:rules\/Missing' could not be loaded: no module/
    );
  });

  it("fails a target whose rule's implementation is not one, naming what is wrong with it", async () => {
    const reasons = await Promise.all(
      [{}, { evaluate: () => undefined, describe: "x" }].map(implementation =>
        built(
          declaredModel("targetdef dt { }\nrule dt t = @p/q:rules/R;\ndt a { }\n", new Map([["@p/q:rules/R", implementation]]), []),
          "a"
        ).then(
          () => "",
          (err: DependencyFailedError) => err.cause.message
        )
      )
    );
    expect(reasons).to.deep.equal([
      "'@p/q:rules/R' is not a rule implementation (no evaluate)",
      "'@p/q:rules/R' is not a rule implementation (its describe is not a function)",
    ]);
  });

  it("makes a declared repository type's instances with its implementation", async () => {
    const loaded: string[] = [];
    const provider: RepositoryProvider = () => Computable.resolve(new TestRepo("r"));
    const model = declaredModel(
      "targetdef dr { }\nrepository dr = @p/q:Repo;\ndr @r { }\n",
      new Map([["@p/q:Repo", { provider }]]),
      loaded
    );
    expect(model.getTargets().map(target => target.name)).to.not.include("@r");
    const [files] = await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("@r:repo"));
    expect(await (files as FileSet).getFile("repo/data.txt")!.readString()).to.equal("repo");
    expect(loaded).to.deep.equal(["@p/q:Repo"]);
  });

  it("hands a declared repository type's implementation the url and credential it is made with", async () => {
    const given: unknown[] = [];
    const provider: RepositoryProvider = (_context, url, credential) => {
      given.push(url?.toUnmaskedString(), credential);
      return Computable.resolve(new TestRepo("r"));
    };
    const model = declaredModel("targetdef dr { }\nrepository dr = @p/q:Repo;\n", new Map([["@p/q:Repo", { provider }]]), []);
    await model
      .getRepositoryImplementation("dr")!
      .then(made => made.provider({} as TargetContext, SecureString.of("https://made.example"), MEMBER_CREDENTIAL, NO_REQUIREMENTS));
    expect(given).to.deep.equal(["https://made.example", MEMBER_CREDENTIAL]);
  });
});

/* A rule reading the global `READ_BY_RULE`, as a test rule reads its runner. */
registerRule("test_global_reader", {}, context =>
  context.getGlobalString("READ_BY_RULE").then(value => new FileSet(new Map([["f.txt", MemoryFile.from(value.toUnmaskedString())]])))
);

describe("rules written in .fabr", () => {
  /* Makes a `lintable` of its own, as a rule's code makes a sub-target. */
  registerRule("test_maker", {}, context => context.subTarget("lintable", { content: "made" }));
  /* A `test_selfbuild` is `f.txt` under `build`; under `run`, its own build,
   * resolved under `build` by its name, as a program's run rule reaches it. */
  registerRule("test_selfbuild", { [BUILD_OPERATION]: "build" }, () =>
    Computable.resolve(new FileSet(new Map([["f.txt", MemoryFile.from("built")]])))
  );
  testRules.push(
    defineRule({
      type: "test_selfbuild",
      properties: { [BUILD_OPERATION]: "run" },
      requirements: context => ({ run: { self: context.getFileSelf(BUILD_OVERRIDE) } }),
      evaluateMaterialized: (_context, { self }) => FileSet.unionAll(...self),
    })
  );

  const DEFS =
    "targetdef lintable { content = STRING; srcs = FILES; defs = MAP; }\n" +
    "targetdef test_file { content = STRING; }\n" +
    "targetdef test_holds { deps = PACKAGES; }\n" +
    "targetdef test_good { deps = PACKAGES; }\n" +
    "targetdef test_package { }\n" +
    "targetdef test_map { defines = MAP; }\n" +
    "targetdef test_maker { }\n" +
    "targetdef test_selfbuild { }\n" +
    "default FLAVOR = plain;\n";

  /** Make the model of `input`, with the targetdefs the tests use, failing on any error it reports. */
  function modelOf(input: string): BuildModel {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", DEFS + input, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);
    return model;
  }

  /** @return what `name` materializes to, as one set of files. */
  async function filesOf(model: BuildModel, name: string, constraints: Record<string, string> = {}): Promise<FileSet> {
    const sources = await model.getConfig(Constraints.of(constraints), execution).materialize(writtenOnCommandLine(name));
    return FileSet.unionAll(...(sources as FileSet[]));
  }

  /** @return the text of `file` in what `name` materializes to. */
  async function textOf(
    model: BuildModel,
    name: string,
    file = "f.txt",
    constraints: Record<string, string> = {}
  ): Promise<string | undefined> {
    return (await filesOf(model, name, constraints)).getFile(file)?.readString();
  }

  /** @return the error materializing `name` fails with. */
  async function failureOf(model: BuildModel, name: string): Promise<Error> {
    return model
      .getConfig(Constraints.of({}), execution)
      .materialize(writtenOnCommandLine(name))
      .then(
        () => expect.fail(`expected ${name} to fail`),
        (err: Error) => err
      );
  }

  it("names what a version a repository states as a target builds by the version", async () => {
    const model = modelOf(
      "targetdef test_reader { }\ntest_reader @reg { }\ntargetdef test_version { }\n" +
        "rule test_version v<BUILD_OPERATION=run, FLAVOR=made> = inner { test_file inner { content = made; } }\n"
    );
    const [made] = await model
      .getConfig(Constraints.of({ [BUILD_OPERATION]: "run", FLAVOR: "made" }), execution)
      .materialize(writtenOnCommandLine("@reg:pkg:1.0.0"));
    expect(describeProvenance((made as FileSet).origin)).to.equal("@reg:pkg:1.0.0");
  });

  it("refuses a rename on a version under run, whose program is no package", async () => {
    const model = modelOf("targetdef test_reader { }\ntest_reader @reg { }\ntargetdef test_version { }\n");
    try {
      await model
        .getConfig(Constraints.of({ [BUILD_OPERATION]: "run" }), execution)
        .materialize(writtenOnCommandLine("@reg:pkg:1.0.0 -> other"));
      expect.fail("expected the rename to be refused");
    } catch (err) {
      expect(String(err)).to.match(/does not deliver a package, so there is no name for '-> ' to rename/);
    }
  });

  it("names a version a repository states as a target by the block's parameter, in another configuration", async () => {
    const model = modelOf(
      "targetdef test_reader { }\ntest_reader @reg { }\ntargetdef test_version { }\n" +
        "rule test_version v<BUILD_OPERATION=run, FLAVOR=block> = v<BUILD_OPERATION=build>:pkg/data.txt { }\n"
    );
    expect(await textOf(model, "@reg:pkg:1.2.0", "pkg/data.txt", { [BUILD_OPERATION]: "run", FLAVOR: "block" })).to.equal("pkg");
  });

  it("resolves a block's target by its name in the block, where its rule reaches it under another operation", async () => {
    /* The block in a file of its own, as a plugin's is, apart from the target it matches. */
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const model = toBuildModel(
      [
        parseBuildString(EMPTY_FILESET, "TEST.fabr", DEFS + "lintable a { }\n", logger),
        parseBuildString(
          EMPTY_FILESET,
          "RULES.fabr",
          "rule lintable pkg<BUILD_OPERATION=run> = inner { test_selfbuild inner { } }\n",
          logger
        ),
      ],
      logger,
      testContributions
    );
    expect(errors).to.deep.equal([]);
    expect(await textOf(model, "a", "f.txt", { [BUILD_OPERATION]: "run" })).to.equal("built");
  });

  it("gives the block's targets its own declaration of a global, in place of the file's", async () => {
    const model = modelOf(
      "targetdef test_global_reader { }\ndefault READ_BY_RULE = outer;\n" +
        "rule lintable pkg = reader { READ_BY_RULE = inner; test_global_reader reader { } }\n" +
        "lintable a { }\ntest_global_reader plain { }\n"
    );
    expect(await textOf(model, "a")).to.equal("inner");
    expect(await textOf(model, "plain")).to.equal("outer");
  });

  it("answers for a target's build action with a target outside the block where that is its result", async () => {
    const model = modelOf(
      "targetdef test_parent { content = STRING; }\n" +
        "test_parent shared { content = outside; }\n" +
        "rule lintable pkg = shared { }\nlintable a { }\n"
    );
    const runs = leafRuns;
    expect((await model.getConfig(Constraints.of({}), execution).getAction(writtenOnCommandLine("a")))?.config.data).to.equal(
      "outside"
    );
    expect(leafRuns).to.equal(runs);
  });

  it("answers for a target's build action with its result's, where the result is one whole target, not performing it", async () => {
    const model = modelOf(
      "targetdef test_parent { content = STRING; }\n" +
        "rule lintable pkg = inner { test_parent inner { content = ${pkg.content}; } }\n" +
        "targetdef test_selection { content = STRING; }\n" +
        "rule test_selection f = inner:out.txt { test_parent inner { content = ${f.content}; } }\n" +
        "lintable a { content = hello; }\ntest_selection b { content = files; }\n"
    );
    const config = model.getConfig(Constraints.of({}), execution);
    const runs = leafRuns;
    expect((await config.getAction(writtenOnCommandLine("a")))?.config.data).to.equal("hello");
    expect(leafRuns).to.equal(runs);
    /* A selection of files from a target is no one target's build. */
    expect(await config.getAction(writtenOnCommandLine("b"))).to.equal(undefined);
    /* Preparing builds what the action reads and performs nothing, and builds
     * outright a target that has no one action. */
    await prepareOperation(config, [writtenOnCommandLine("a")]);
    expect(leafRuns).to.equal(runs);
    await prepareOperation(config, [writtenOnCommandLine("b")]);
    expect(leafRuns).to.equal(runs + 1);
  });

  it("builds a target as the one sub-target of a short-form rule, reading the target's properties through the parameter", async () => {
    const model = modelOf(
      "rule lintable pkg = test_file report { content = ${pkg.content}; }\n" +
        "lintable a { content = hello; }\nlintable b { content = goodbye; }\n"
    );
    expect(await textOf(model, "a")).to.equal("hello");
    expect(await textOf(model, "b")).to.equal("goodbye");
  });

  it("requires what the block's result and the block's targets it reaches require", async () => {
    const defs = "test_file one { content = 1; }\ntest_file extra { content = 2; }\nlintable a { srcs = one; }\n";
    const keysOf = async (rule: string): Promise<string[]> => {
      const resolved = await modelOf(rule + defs)
        .getConfig(Constraints.of({}), execution)
        .resolve(writtenOnCommandLine("a"));
      return [...requirementsOf(resolved).keys()];
    };
    /* A whole result as what the target is made from; each target reached by its requirements. */
    expect(
      await keysOf(
        "rule lintable pkg = held { test_holds held { deps = pkg.srcs extra other; } test_holds other { deps = pkg.srcs extra; } }\n"
      )
    ).to.deep.equal(["extends", "held.deps", "other.deps"]);
    /* A target the result does not reach is not among them. */
    expect(
      await keysOf("rule lintable pkg = held { test_holds held { deps = extra; } test_holds other { deps = pkg.srcs; } }\n")
    ).to.deep.equal(["extends", "held.deps"]);
    /* What a result of files names, as `result`. */
    expect(await keysOf("rule lintable pkg = contents { contents = pkg.srcs extra; }\n")).to.deep.equal(["result"]);
    expect(await keysOf("rule lintable pkg = held:** { libs = pkg.srcs; test_holds held { deps = libs extra; } }\n")).to.deep.equal([
      "result",
      "held.deps",
    ]);
    /* A result outside the block is what the target is made from, and reaches none of the block's targets. */
    expect(
      await keysOf(
        "rule lintable pkg<FLAVOR=plain> = pkg<FLAVOR=lint> { }\nrule lintable pkg<FLAVOR=lint> = held { test_holds held { deps = pkg.srcs; } }\n"
      )
    ).to.deep.equal(["extends"]);
  });

  it("resolves a reader's variant under run as the target of the variant, not of its package", async () => {
    const model = modelOf("targetdef test_reader { }\ntest_reader @reg { }\ntargetdef test_version { }\n");
    const config = model.getConfig(Constraints.of({ [BUILD_OPERATION]: "run" }), execution);
    const [node] = (await config.resolve(writtenOnCommandLine("@reg:pkg/linux:1.0.0"))).denoted;
    expect((node as ResolvedNode).packageName).to.equal("@reg:pkg/linux:1.0.0");
  });

  it("installs a reader package's variant as a package of its own, at the version selected for the package", async () => {
    readerRequirements.set("app@1.0.0", [{ name: "native", versionConstraint: "^1.0.0", variant: "linux" }]);
    try {
      const model = modelOf(
        "targetdef test_reader { }\ntest_reader @reg { }\ntest_holds h { deps = @reg:app:1.0.0 @reg:native/osx:^1.0.0 @reg:native:1.1.0; }\n"
      );
      await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("h"));
      const held = heldDeps.filter((pkg): pkg is PackageFileSet => pkg instanceof PackageFileSet);
      /* Every variant of `native` is of the version selected for it, raised by its own requirement. */
      expect(held.map(pkg => `${pkg.packageName}@${pkg.version}`)).to.deep.equal(["app@1.0.0", "native/osx@1.1.0", "native@1.1.0"]);
      const osx = held[1];
      expect([...osx].map(([name]) => name)).to.deep.equal(["native-osx.txt"]);
      expect(osx.packages.map(pkg => `${pkg.packageName}@${pkg.version}`)).to.deep.equal(["native@1.1.0"]);
      /* A variant a package requires is its edge of its own name. */
      const [edge] = held[0].dependencies;
      expect(dependencyName(edge)).to.equal("native/linux");
      expect(edge.package && `${edge.package.packageName}@${edge.package.version}`).to.equal("native/linux@1.1.0");
    } finally {
      readerRequirements.delete("app@1.0.0");
    }
  });

  it("builds a variant named at the top level as that variant, by itself", async () => {
    const model = modelOf("targetdef test_reader { }\ntest_reader @reg { }\n");
    const [built] = await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("@reg:native/linux:1.0.0"));
    expect([...(built as FileSet)].map(([name]) => name)).to.deep.equal(["native-linux.txt"]);
  });

  it("builds a marked name at the top level as the name, the marker having no collection to apply to", async () => {
    const model = modelOf("targetdef test_reader { }\ntest_reader @reg { }\n");
    const [built] = await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("@reg:app:1.0.0?"));
    expect((built as PackageFileSet).packageName).to.equal("app");
  });

  it("makes a reader's variant a node of a selection of the variant, not a build", async () => {
    readerRequirements.set("app@1.0.0", [{ name: "native", versionConstraint: "^1.0.0", variant: "linux" }]);
    try {
      const model = modelOf("targetdef test_reader { }\ntest_reader @reg { }\ntest_holds h { deps = @reg:app:1.0.0; }\n");
      const [app] = requirementsOf(await model.getConfig(Constraints.of({}), execution).resolve(writtenOnCommandLine("h"))).get(
        "deps"
      )!;
      const [{ package: linux }] = (app as ResolvedNode).dependencies;
      expect(linux).to.be.instanceOf(ResolvedNode);
      const { content } = linux as ResolvedNode;
      expect(content.builds).to.equal(undefined);
      expect(
        content.selection && [content.selection.name, content.selection.variant, content.selection.versionConstraint]
      ).to.deep.equal(["native", "linux", "1.0.0"]);
    } finally {
      readerRequirements.delete("app@1.0.0");
    }
  });

  it("answers what the block's targets require of the target from one resolution, with what each adds beside it", async () => {
    readerRequirements.set("raiser@1.0.0", [{ name: "shared", versionConstraint: "^1.2.0" }]);
    const versionsOf = (deps: FileSet[]): string[] =>
      deps
        .filter(pkg => pkg instanceof PackageFileSet)
        .map(pkg => `${(pkg as PackageFileSet).packageName}@${(pkg as PackageFileSet).version}`)
        .sort();
    const build = async (rule: string): Promise<void> => {
      const model = modelOf(
        "targetdef test_reader { }\ntest_reader @reg { }\n" + rule + "lintable a { srcs = @reg:shared:^1.0.0; }\n"
      );
      await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("a"));
    };
    try {
      /* What the result adds raises what every target takes from the target. */
      await build(
        "rule lintable pkg = other { test_holds held { deps = pkg.srcs; } test_good other { deps = pkg.srcs @reg:raiser held; } }\n"
      );
      expect(versionsOf(heldDeps)).to.deep.equal(["shared@1.2.0"]);
      expect(versionsOf(lastDepSets)).to.deep.equal(["raiser@1.0.0", "shared@1.2.0"]);
      /* What another target adds with what it takes from the target does too. */
      await build(
        "rule lintable pkg = held { test_holds held { deps = pkg.srcs other; } test_good other { deps = pkg.srcs @reg:raiser; } }\n"
      );
      expect(versionsOf(heldDeps)).to.deep.equal(["shared@1.2.0"]);
      expect(versionsOf(lastDepSets)).to.deep.equal(["raiser@1.0.0", "shared@1.2.0"]);
      /* What a target the result reads only for its files adds does too. */
      await build(
        "rule lintable pkg = held { test_holds held { deps = pkg.srcs other:**; } test_good other { deps = pkg.srcs @reg:raiser; } }\n"
      );
      expect(versionsOf(heldDeps)).to.deep.equal(["shared@1.2.0"]);
      /* Whatever the result's configuration is substituted from. */
      await build(
        "F = plain;\nrule lintable pkg = other<FLAVOR=${F}> { test_holds held { deps = pkg.srcs; } test_good other { deps = pkg.srcs @reg:raiser held; } }\n"
      );
      expect(versionsOf(heldDeps)).to.deep.equal(["shared@1.2.0"]);
      /* A target of the block named in another configuration resolves apart. */
      await build(
        "rule lintable pkg = held { test_holds held { deps = pkg.srcs other<FLAVOR=lint>; } test_good other { deps = pkg.srcs @reg:raiser; } }\n"
      );
      expect(versionsOf(heldDeps)).to.deep.equal(["shared@1.0.0"]);
      expect(versionsOf(lastDepSets)).to.deep.equal(["raiser@1.0.0", "shared@1.2.0"]);
      /* What a target the result does not reach requires is its own. */
      await build(
        "rule lintable pkg = held { test_holds held { deps = pkg.srcs; } test_good tool { deps = pkg.srcs @reg:raiser; } }\n"
      );
      expect(versionsOf(heldDeps)).to.deep.equal(["shared@1.0.0"]);
    } finally {
      readerRequirements.delete("raiser@1.0.0");
    }
  });

  it("takes a target of the block whose rule is written in .fabr as the target its own block makes", async () => {
    const model = modelOf(
      "targetdef wrapper { content = STRING; }\nrule wrapper w = test_file f { content = ${w.content}; }\n" +
        "rule lintable pkg = held { test_holds held { deps = pkg.srcs inner; } wrapper inner { content = x; } }\n" +
        "test_file one { content = 1; }\nlintable a { srcs = one; }\n"
    );
    await filesOf(model, "a");
    expect((await Promise.all(heldDeps.map(files => files.getFile("f.txt")!.readString()))).sort()).to.deep.equal(["1", "x"]);
  });

  it("reads two of the block's targets together for files, and as packages only under names of their own", async () => {
    const files = modelOf(
      "rule lintable pkg = res { res = held other; test_holds held { deps = pkg.srcs; } test_holds other { deps = pkg.srcs; } }\ntest_file one { content = 1; }\nlintable a { srcs = one; }\n"
    );
    await filesOf(files, "a");
    const packages = "test_package held { } test_package other { } }\nlintable a { }\n";
    expect(
      messagesOf(await failureOf(modelOf("rule lintable pkg = res { test_holds res { deps = held other; } " + packages), "a")).join(
        "\n"
      )
    ).to.contain("'a' is required here as two different packages");
    await filesOf(modelOf("rule lintable pkg = res { test_holds res { deps = held -> a-api other; } " + packages), "a");
    expect(heldDeps.map(pkg => (pkg as PackageFileSet).packageName).sort()).to.deep.equal(["a", "a-api"]);
  });

  it("looks a global's value up where the file's names are, whatever the block declares", async () => {
    const model = modelOf(
      "LIBS = extra;\nrule lintable pkg = held { test_holds held { deps = LIBS; } test_file extra { content = local; } }\ntest_file extra { content = global; }\nlintable a { }\n"
    );
    await filesOf(model, "a");
    expect(await Promise.all(heldDeps.map(files => files.getFile("f.txt")!.readString()))).to.deep.equal(["global"]);
  });

  it("resolves a target of the block whose rule is written in .fabr, reading the block's targets through its parameter, without a cycle", async () => {
    const model = modelOf(
      "targetdef wrapper { deps = PACKAGES; }\nrule wrapper w = f { test_holds f { deps = w.deps; } }\n" +
        "rule lintable pkg = held { test_holds held { deps = pkg.srcs inner; } wrapper inner { deps = other:**; } test_file other { content = o; } }\n" +
        "test_file one { content = 1; }\nlintable a { srcs = one; }\n"
    );
    await filesOf(model, "a");
    expect(await Promise.all(heldDeps.flatMap(files => files.getFile("f.txt")?.readString() ?? []))).to.deep.equal(["1"]);
  });

  it("reports a result the rule's block cannot look up as the target's failure", async () => {
    const failure = await failureOf(modelOf("rule lintable pkg = nowhere { }\nlintable a { }\n"), "a");
    expect(failure).to.be.instanceOf(DependencyFailedError);
    expect(messagesOf(failure).join("\n")).to.contain("nowhere");
  });

  it("describes a target of the block by its name and those of the block targets it is built for", async () => {
    const defs = "targetdef test_records_names { }\ntargetdef wrapper { }\n";
    await filesOf(modelOf(defs + "rule lintable pkg = held { test_records_names held { } }\nlintable a { }\n"), "a");
    expect(lastSubtargetNames).to.deep.equal(["held"]);
    /* A rule applied to a target another block's target made. */
    await filesOf(
      modelOf(
        defs + "rule lintable pkg = held { test_records_names held { } }\nrule wrapper w = m { test_maker m { } }\nwrapper a { }\n"
      ),
      "a"
    );
    expect(lastSubtargetNames).to.deep.equal(["held", "m"]);
  });

  it("takes what a target of the block made from a package passes on from that package", async () => {
    readerRequirements.set("base@1.0.0", [{ name: "shared", versionConstraint: "^1.0.0" }]);
    readerRequirements.set("raiser@1.0.0", [{ name: "shared", versionConstraint: "^1.2.0" }]);
    try {
      const model = modelOf(
        "targetdef test_reader { }\ntest_reader @reg { }\ntargetdef test_made { srcs = PACKAGES; }\n" +
          "rule lintable pkg = held { test_made base { srcs = @reg:base:1.0.0; } test_good held { deps = pkg.srcs base @reg:raiser; } }\n" +
          "lintable a { srcs = @reg:shared:^1.0.0; }\n"
      );
      await filesOf(model, "a");
      const described = (pkg: PackageFileSet): string => `${pkg.packageName}@${pkg.version ?? "-"}`;
      expect(lastDepSets.map(pkg => described(pkg as PackageFileSet)).sort()).to.deep.equal([
        "a@1.0.0",
        "raiser@1.0.0",
        "shared@1.2.0",
      ]);
      const made = lastDepSets.find(pkg => (pkg as PackageFileSet).packageName === "a") as PackageFileSet;
      expect(made.packages.map(described)).to.deep.equal(["shared@1.2.0"]);
    } finally {
      readerRequirements.delete("base@1.0.0");
      readerRequirements.delete("raiser@1.0.0");
    }
  });

  it("resolves a nested subtarget's packages with the block's", async () => {
    readerRequirements.set("raiser@1.0.0", [{ name: "shared", versionConstraint: "^1.2.0" }]);
    try {
      const model = modelOf(
        "targetdef test_reader { }\ntest_reader @reg { }\ntargetdef wrapper { deps = PACKAGES; }\n" +
          "rule wrapper w = f { test_good f { deps = w.deps @reg:raiser; } }\n" +
          "rule lintable pkg = held { test_holds held { deps = pkg.srcs inner; } wrapper inner { deps = pkg.srcs; } }\n" +
          "lintable a { srcs = @reg:shared:^1.0.0; }\n"
      );
      await filesOf(model, "a");
      const versionsOf = (deps: FileSet[]): string[] =>
        deps
          .filter(pkg => pkg instanceof PackageFileSet && pkg.version !== undefined)
          .map(pkg => `${(pkg as PackageFileSet).packageName}@${(pkg as PackageFileSet).version}`)
          .sort();
      /* What the nested block adds raises the outer block's version, and the
       * nested block builds with it. */
      expect(versionsOf(heldDeps)).to.deep.equal(["shared@1.2.0"]);
      expect(versionsOf(lastDepSets)).to.deep.equal(["raiser@1.0.0", "shared@1.2.0"]);
    } finally {
      readerRequirements.delete("raiser@1.0.0");
    }
  });

  it("finds a cycle among the block's targets as a cycle", async () => {
    const model = modelOf(
      "rule lintable pkg = held { test_holds held { deps = pkg.srcs other; } test_holds other { deps = held; } }\ntest_file one { content = 1; }\nlintable a { srcs = one; }\n"
    );
    expect(circularOf(await failureOf(model, "a"))).to.be.instanceOf(CircularDependencyError);
  });

  it("fails the target where a target of its rule's block cannot say what it requires", async () => {
    const model = modelOf(
      "rule lintable pkg = held { test_holds held { deps = pkg.srcs other; } test_holds other { deps = pkg.srcs nowhere; } }\ntest_file one { content = 1; }\nlintable a { srcs = one; }\n"
    );
    expect(messagesOf(await failureOf(model, "a")).join("\n")).to.contain("nowhere");
  });

  it("refuses a target of the block whose rule collects strictly for versions that conflict among what it uses", async () => {
    readerRequirements.set("cx-raiser@1.0.0", [{ name: "cx", versionConstraint: "^2.0.0" }]);
    try {
      const model = modelOf(
        "targetdef test_reader { }\ntest_reader @reg { }\n" +
          "rule lintable pkg = other { test_holds held { deps = pkg.srcs; } test_good other { deps = pkg.srcs @reg:cx-raiser held; } }\n" +
          "lintable a { srcs = @reg:cx:^1.0.0; }\n"
      );
      expect(messagesOf(await failureOf(model, "a")).join("\n")).to.contain(
        "Resolution requires multiple versions of the same package:"
      );
      /* A target whose rule collects permissively is not refused, nor is one
       * that uses only some of the versions. */
      const loose = modelOf(
        "targetdef test_reader { }\ntest_reader @reg { }\ntargetdef test_loose { deps = PACKAGES; }\n" +
          "rule lintable pkg = other { test_holds held { deps = pkg.srcs; } test_loose other { deps = pkg.srcs @reg:cx-raiser held; } }\n" +
          "lintable a { srcs = @reg:cx:^1.0.0; }\n"
      );
      await filesOf(loose, "a");
    } finally {
      readerRequirements.delete("cx-raiser@1.0.0");
    }
  });

  it("binds what a target of the block passes on in the one collection", async () => {
    readerRequirements.set("raiser@1.0.0", [{ name: "shared", versionConstraint: "^1.2.0" }]);
    try {
      /* `lib` passes its requirement of `shared` on to `other`, which binds it
       * in the one collection, raised by what `other` adds. */
      const model = modelOf(
        "targetdef test_reader { }\ntest_reader @reg { }\ntargetdef test_carrier { deps = PACKAGES; }\nMODE = m;\n" +
          "rule lintable pkg = other { test_carrier lib { deps = pkg.srcs; } test_good other { deps = pkg.srcs lib @reg:raiser; } }\n" +
          "lintable a { srcs = @reg:shared:^1.0.0; }\n"
      );
      await model.getConfig(Constraints.of({ [BUILD_OPERATION]: "build" }), execution).materialize(writtenOnCommandLine("a"));
      const described = (pkg: PackageFileSet): string => `${pkg.packageName}@${pkg.version ?? "-"}`;
      expect(lastDepSets.map(pkg => described(pkg as PackageFileSet)).sort()).to.deep.equal(["a@-", "raiser@1.0.0", "shared@1.2.0"]);
      const lib = lastDepSets.find(pkg => (pkg as PackageFileSet).packageName === "a") as PackageFileSet;
      expect(lib.packages.map(described)).to.deep.equal(["shared@1.2.0"]);
    } finally {
      readerRequirements.delete("raiser@1.0.0");
    }
  });

  it("reads a bare parameter property in a STRING property as that property's values", async () => {
    const model = modelOf("rule lintable pkg = test_file report { content = pkg.content; }\nlintable a { content = hello; }\n");
    expect(await textOf(model, "a")).to.equal("hello");
  });

  it("looks a parameter property's values up as files where the target wrote them, beside the block's own values", async () => {
    const model = modelOf(
      "rule lintable pkg = held { test_holds held { deps = pkg.srcs extra; } }\n" +
        "test_file one { content = 1; }\ntest_file extra { content = 2; }\n" +
        "lintable a { srcs = one; }\n"
    );
    await filesOf(model, "a");
    const texts = await Promise.all(heldDeps.map(files => files.getFile("f.txt")!.readString()));
    expect(texts.sort()).to.deep.equal(["1", "2"]);
  });

  it("looks the block's own names up before the file's, and the target's values in the file's", async () => {
    const defs = "test_file one { content = 1; }\ntest_file extra { content = global; }\nlintable a { srcs = one extra; }\n";
    const local = modelOf(
      "rule lintable pkg = held { test_holds held { deps = extra; } test_file extra { content = local; } }\n" + defs
    );
    await filesOf(local, "a");
    expect(await Promise.all(heldDeps.map(files => files.getFile("f.txt")!.readString()))).to.deep.equal(["local"]);
    const target = modelOf(
      "rule lintable pkg = held { test_holds held { deps = pkg.srcs; } test_file extra { content = local; } }\n" + defs
    );
    await filesOf(target, "a");
    const texts = await Promise.all(heldDeps.map(files => files.getFile("f.txt")!.readString()));
    expect(texts.sort()).to.deep.equal(["1", "global"]);
  });

  it("chases a parameter property naming a map, as a map property naming another", async () => {
    const model = modelOf("rule lintable pkg = m { test_map m { defines = pkg.defs; } }\nlintable a { defs = { x = 1; }; }\n");
    await filesOf(model, "a");
    expect(lastMap).to.deep.equal([["x", ["1"]]]);
  });

  it("reads a map property the target does not set, named through the parameter, as an empty map", async () => {
    const model = modelOf("rule lintable pkg = m { test_map m { defines = pkg.defs; } }\nlintable a { }\n");
    await filesOf(model, "a");
    expect(lastMap).to.deep.equal([]);
  });

  it("makes the target the package its result builds, which is built under the target's name", async () => {
    const model = modelOf("rule lintable pkg = built { test_package built { } }\nlintable a { }\ntest_good c { deps = a; }\n");
    await filesOf(model, "c");
    const delivered = lastDepSets[0] as PackageFileSet;
    expect(delivered).to.be.instanceOf(PackageFileSet);
    expect(delivered.packageName).to.equal("a");
  });

  it("builds the result under the target's name, and another where the result is renamed", async () => {
    const model = modelOf(
      "rule lintable pkg = built -> other { test_package built { } }\nlintable a { }\ntest_good c { deps = a; }\n"
    );
    await filesOf(model, "c");
    expect((lastDepSets[0] as PackageFileSet).packageName).to.equal("other");
    /* Named so when it is resolved, before anything is built. */
    const [node] = (await model.getConfig(Constraints.of({}), execution).resolve(writtenOnCommandLine("a"))).denoted;
    expect((node as ResolvedNode).packageName).to.equal("other");
  });

  it("takes targets declared to build files as files, claiming no name among packages", async () => {
    const model = modelOf(
      "targetdef test_plain { }\nrule lintable pkg = res { test_holds res { deps = one two; } test_plain one { } test_plain two { } }\nlintable a { }\n"
    );
    await filesOf(model, "a");
    expect(heldDeps.map(files => [...files].map(([name]) => name)).flat()).to.deep.equal(["plain.txt", "plain.txt"]);
  });

  it("refuses a build that is not what its rule declares", async () => {
    const model = modelOf("targetdef test_misdeclared { }\ntest_misdeclared m { }\ntest_good c { deps = m; }\n");
    expect(messagesOf(await failureOf(model, "c")).join("\n")).to.contain(
      "'m' builds files, though its rule declares the package 'm'"
    );
  });

  it("substitutes the bare parameter as the target's name, a rename on the result included", async () => {
    const model = modelOf(
      "rule lintable pkg = built -> ${pkg}-api { test_package built { } }\nlintable a { }\ntest_good c { deps = a; }\n"
    );
    await filesOf(model, "c");
    expect((lastDepSets[0] as PackageFileSet).packageName).to.equal("a-api");
  });

  it("substitutes the bare parameter in a property as the target's name", async () => {
    const model = modelOf("rule lintable pkg = test_file report { content = made-for-${pkg}; }\nlintable a { }\n");
    expect(await textOf(model, "a")).to.equal("made-for-a");
  });

  it("makes the target the files its result selects", async () => {
    const model = modelOf("rule lintable pkg = report:f.txt -> out.txt { test_file report { content = x; } }\nlintable a { }\n");
    expect(await textOf(model, "a", "out.txt")).to.equal("x");
  });

  it("names the target itself, in another configuration, through the bare parameter", async () => {
    const model = modelOf(
      "rule lintable pkg<FLAVOR=lint> = held { test_holds held { deps = pkg<FLAVOR=plain>; } }\n" +
        "rule lintable pkg<FLAVOR=plain> = test_file report { content = ${pkg.content}; }\n" +
        "lintable a { content = hello; }\n"
    );
    await filesOf(model, "a", { FLAVOR: "lint" });
    expect(await heldDeps[0].getFile("f.txt")!.readString()).to.equal("hello");
  });

  it("judges the target's guards in its own configuration and a sub-target's reference in the sub-target's", async () => {
    const model = modelOf(
      "rule lintable pkg<FLAVOR=lint> = held { test_holds held { deps = pkg.srcs; } }\n" +
        "test_file one { content = 1; }\ntest_file two { content = 2; }\n" +
        "lintable a { srcs<FLAVOR=lint> = one; srcs<FLAVOR=plain> = two; }\n"
    );
    await filesOf(model, "a", { FLAVOR: "lint" });
    expect(await heldDeps[0].getFile("f.txt")!.readString()).to.equal("1");
  });

  describe("splicing a map into a target's body", () => {
    /* Writes its `content`, which it defaults to `inner`. */
    registerRule("test_defaulted", {}, context =>
      context
        .getRequiredString("content")
        .then(content => new FileSet(new Map([["f.txt", MemoryFile.from(content.toUnmaskedString())]])))
    );
    registerRule("test_needs", {}, context =>
      context
        .getRequiredString("content")
        .then(content => new FileSet(new Map([["f.txt", MemoryFile.from(content.toUnmaskedString())]])))
    );
    const SPLICE_DEFS =
      "targetdef test_defaulted { content = STRING default inner; }\n" +
      "targetdef flavoured { content = STRING default outer; }\n" +
      "targetdef test_needs { content = REQUIRED STRING; }\n";

    /** Make the model of `input`, with the splice tests' targetdefs too. */
    function splicing(input: string): BuildModel {
      return modelOf(SPLICE_DEFS + input);
    }

    /** @return the errors loading `input` reports. */
    function errorsOf(input: string): string[] {
      const errors: string[] = [];
      const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
      try {
        toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", DEFS + SPLICE_DEFS + input, logger)], logger, testContributions);
      } catch {
        /* Reported through the log. */
      }
      return errors;
    }

    it("reads an entry of a map the rule's block declares", async () => {
      const model = splicing(
        "rule lintable pkg = report { RM = { k = from-block; }; test_file report { content = ${RM.k}; } }\nlintable a { }\n"
      );
      expect(await textOf(model, "a")).to.equal("from-block");
    });

    it("takes the matched target's properties through the rule's parameter", async () => {
      const model = splicing("rule lintable pkg = test_file report { pkg; }\nlintable a { content = hello; }\n");
      expect(await textOf(model, "a")).to.equal("hello");
    });

    it("takes a property as the last item of the body supplying it has it", async () => {
      const rules =
        "rule lintable pkg = test_file report { content = mine; pkg; }\nrule flavoured f = test_file report { f; content = mine; }\n";
      const model = splicing(rules + "lintable a { content = hello; }\nlintable b { }\nflavoured c { }\n");
      expect(await textOf(model, "a")).to.equal("hello");
      expect(await textOf(model, "b")).to.equal("mine");
      expect(await textOf(model, "c")).to.equal("mine");
    });

    it("takes what is spliced where no guarded declaration after it applies", async () => {
      const model = splicing(
        "rule lintable pkg = test_file report { pkg; content<FLAVOR=sour> = guarded; }\nlintable a { content = hello; }\n"
      );
      expect(await textOf(model, "a")).to.equal("hello");
      expect(await textOf(model, "a", "f.txt", { FLAVOR: "sour" })).to.equal("guarded");
    });

    it("takes what a map spliced into a target supplies where no guarded declaration after it applies", async () => {
      const model = splicing("COMMON = { content = base; };\ntest_file a { COMMON; content<FLAVOR=sour> = guarded; }\n");
      expect(await textOf(model, "a")).to.equal("base");
      expect(await textOf(model, "a", "f.txt", { FLAVOR: "sour" })).to.equal("guarded");
    });

    it("takes the matched target's default, and the target's own where the matched target has no value", async () => {
      const outer = splicing("rule flavoured f = test_defaulted report { f; }\nflavoured a { }\n");
      expect(await textOf(outer, "a")).to.equal("outer");
      const inner = splicing("rule lintable pkg = test_defaulted report { pkg; }\nlintable a { }\n");
      expect(await textOf(inner, "a")).to.equal("inner");
    });

    it("takes a map property's entries as properties, read as the property's type", async () => {
      const shared = splicing(
        "BASE = { content = base; };\nCOMMON = { BASE; };\ntest_file a { COMMON; }\ntest_file b { COMMON; content = own; }\n"
      );
      expect(await textOf(shared, "a")).to.equal("base");
      expect(await textOf(shared, "b")).to.equal("own");
      const held = splicing("COMMON = { deps = one; };\ntest_file one { content = 1; }\ntest_holds h { COMMON; }\n");
      await filesOf(held, "h");
      expect(await Promise.all(heldDeps.map(files => files.getFile("f.txt")!.readString()))).to.deep.equal(["1"]);
      const param = splicing("rule lintable pkg = test_file report { pkg.defs; }\nlintable a { defs = { content = from-defs; }; }\n");
      expect(await textOf(param, "a")).to.equal("from-defs");
    });

    it("leaves out an entry its type has no property for, and checks one it has", async () => {
      expect(await textOf(splicing("COMMON = { content = kept; nope = dropped; };\ntest_file a { COMMON; }\n"), "a")).to.equal("kept");
      const shaped = splicing("COMMON = { content = { x = y; }; };\ntest_file a { COMMON; }\n");
      expect(messagesOf(await failureOf(shaped, "a")).join("\n")).to.contain("'content', spliced into test_file target 'a'");
    });

    it("requires a required property of the body as spliced", async () => {
      expect(await textOf(splicing("COMMON = { content = given; };\ntest_needs a { COMMON; }\n"), "a")).to.equal("given");
      const missing = splicing("COMMON = { other = x; };\ntest_needs a { COMMON; }\n");
      expect(messagesOf(await failureOf(missing, "a")).join("\n")).to.contain(
        "Missing required property 'content' in test_needs target 'a'"
      );
    });

    it("refuses a splice of what is no map, and a guard on a splice", async () => {
      const target = splicing("test_file one { content = 1; }\ntest_file two { one; }\n");
      expect(messagesOf(await failureOf(target, "two")).join("\n")).to.contain(
        "'one' does not name a map property, so it cannot be spliced"
      );
      expect(errorsOf("rule lintable pkg = test_file r { <FLAVOR=x> { pkg; } }\n").join("\n")).to.match(
        /A splice of a target's properties takes no guard/
      );
      expect(errorsOf("rule lintable pkg = test_file r { pkg<FLAVOR=x>; }\n").join("\n")).to.match(
        /A splice of a target's properties takes no guard/
      );
    });
  });

  it("applies a rule to a target a rule's code made, reading the property it was given", async () => {
    const model = modelOf("rule lintable pkg = test_file report { content = ${pkg.content}; }\ntest_maker m { }\n");
    expect(await textOf(model, "m")).to.equal("made");
  });

  /** @return the messages of `err` and the errors it wraps, outermost first. */
  function messagesOf(err: unknown): string[] {
    const messages: string[] = [];
    for (
      let at = err;
      at instanceof Error;
      at = at instanceof DependencyFailedError || at instanceof ReferenceFailedError ? at.cause : undefined
    ) {
      messages.push(at.message);
    }
    return messages;
  }

  it("refuses a rule applied inside its own application", async () => {
    const model = modelOf("rule lintable pkg = inner { lintable inner { content = ${pkg.content}; } }\nlintable a { content = x; }\n");
    expect(messagesOf(await failureOf(model, "a")).join("\n")).to.contain("'rule lintable pkg' is applied inside its own application");
  });

  it("refuses two rules applied inside each other's application", async () => {
    const model = modelOf(
      "targetdef other { content = STRING; }\n" +
        "rule lintable pkg = inner { other inner { content = ${pkg.content}; } }\n" +
        "rule other o = back { lintable back { content = ${o.content}; } }\n" +
        "lintable a { content = x; }\n"
    );
    expect(messagesOf(await failureOf(model, "a")).join("\n")).to.contain("'rule lintable pkg' is applied inside its own application");
  });

  it("refuses a parameter property the rule's type does not declare, read whole or substituted", () => {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    toBuildModel(
      [parseBuildString(EMPTY_FILESET, "TEST.fabr", DEFS + "rule lintable pkg = test_file r { content = pkg.nope; }\n", logger)],
      logger,
      testContributions
    );
    expect(errors.join("\n")).to.contain("'pkg.nope' reads a property 'lintable' does not declare");
    errors.length = 0;
    toBuildModel(
      [
        parseBuildString(
          EMPTY_FILESET,
          "TEST.fabr",
          DEFS + "rule lintable pkg = test_file r { content = hello-${pkg.whom}; }\n",
          logger
        ),
      ],
      logger,
      testContributions
    );
    expect(errors.join("\n")).to.contain("'pkg.whom' reads a property 'lintable' does not declare");
  });
});

describe("a global MAP property", () => {
  /* Writes out the global TYPES as its rule reads it: each key and its words. */
  registerRule("test_global_map", {}, context =>
    context
      .getGlobalMap("TYPES")
      .then(
        map =>
          new FileSet(
            new Map([
              [
                "out.txt",
                MemoryFile.from(
                  [...map]
                    .map(([key, value]) => `${key}=${(value as SecureString[]).map(word => word.toUnmaskedString()).join(",")}`)
                    .join(" ")
                ),
              ],
            ])
          )
      )
  );

  async function typesOf(input: string): Promise<string> {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const model = toBuildModel(
      [parseBuildString(EMPTY_FILESET, "TEST.fabr", "targetdef test_global_map { }\ntest_global_map t { }\n" + input, logger)],
      logger,
      testContributions
    );
    expect(errors).to.deep.equal([]);
    const [files] = await Promise.resolve(
      model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("t:out.txt"))
    ).catch((err: Error & { cause?: Error }) => {
      throw err.cause ?? err;
    });
    return (files as FileSet).readFile("out.txt");
  }

  it("is read by a rule as its default declares it", async () => {
    expect(await typesOf("default TYPES = { ecr = oci_repository; npm = npm_repository; };\n")).to.equal(
      "ecr=oci_repository npm=npm_repository"
    );
  });

  it("is read as a project's declaration in place of a default", async () => {
    expect(await typesOf("default TYPES = { ecr = oci_repository; };\nTYPES = { npm = mine; };\n")).to.equal("npm=mine");
  });

  it("is refused where nothing declares it", async () => {
    const err = await typesOf("").then(
      () => undefined,
      e => e as Error
    );
    expect(err?.message).to.equal("'TYPES' does not name a map property");
  });
});

describe("a repository a namespace makes", () => {
  const ACCOUNT_INPUT =
    "targetdef test_account { }\n" +
    "targetdef test_account_of_nothing { }\n" +
    "targetdef test_member { flavour = STRING; }\n" +
    "test_account @acct { }\n" +
    "test_account_of_nothing @empty { }\n";

  /** Make the member the namespace `name` makes. */
  async function memberOf(name: string): Promise<Namespace> {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", ACCOUNT_INPUT, logger)], logger, testContributions);
    expect(errors).to.deep.equal([]);
    const [namespace] = await Promise.resolve(model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine(name)));
    return await ((namespace as NamespaceRef).namespace as TestAccountRepo).member;
  }

  it("is made by its type's provider, with the properties, url and credential it is made with, and named under the namespace", async () => {
    madeMembers.length = 0;
    expect(await memberOf("@acct")).to.be.instanceOf(TestRepo);
    expect(madeMembers).to.deep.equal([{ name: "@acct:m", url: "https://m.example", credential: MEMBER_CREDENTIAL, flavour: "blue" }]);
  });

  it("vends the references a name into it makes, named under the namespace", async () => {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", ACCOUNT_INPUT, logger)], logger, testContributions);
    const config = model.getConfig(Constraints.of({}), execution);
    const [files] = await Promise.resolve(config.materialize(writtenOnCommandLine("@acct:m:thing")));
    expect(await (files as FileSet).readFile("thing/data.txt")).to.equal("thing");
    const [namespace] = await Promise.resolve(config.materialize(writtenOnCommandLine("@acct:m")));
    expect((namespace as NamespaceRef).toString()).to.equal("@acct:m");
    expect((namespace as NamespaceRef).namespace).to.be.instanceOf(TestRepo);
    const [account] = await Promise.resolve(config.materialize(writtenOnCommandLine("@acct")));
    expect(account).to.be.instanceOf(NamespaceRef);
    expect(() => refuseNamespaces([account])).to.throw("'@acct' names a namespace, not a package or files");
  });

  it("follows a name through each namespace it names in turn, written with the separators it was written with", async () => {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const model = toBuildModel([parseBuildString(EMPTY_FILESET, "TEST.fabr", ACCOUNT_INPUT, logger)], logger, testContributions);
    const config = model.getConfig(Constraints.of({}), execution);
    const [files] = await Promise.resolve(config.materialize(writtenOnCommandLine("@acct:n:m:deep")));
    expect(await (files as FileSet).readFile("deep/data.txt")).to.equal("deep");
    const [namespace] = await Promise.resolve(config.materialize(writtenOnCommandLine("@acct:n:m")));
    expect((namespace as IncompleteRef).toString()).to.equal("@acct:n:m");
    const [slashed] = await Promise.resolve(config.materialize(writtenOnCommandLine("@acct:n/m")));
    expect((slashed as IncompleteRef).toString()).to.equal("@acct:n/m");
  });

  it("is refused where no plugin in use defines its type", async () => {
    const err = await memberOf("@empty").then(
      () => undefined,
      e => e as Error
    );
    expect(err?.message).to.equal("'@empty:m' is a no_such_type, which no plugin in use defines");
  });
});

describe("private declarations", () => {
  /** Make the model of `files`, by name, expecting no errors. */
  function modelOf(files: Record<string, string>): BuildModel {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    const parsed = Object.entries(files).map(([file, text]) => parseBuildString(EMPTY_FILESET, file, text, logger));
    const model = toBuildModel(parsed, logger, testContributions);
    expect(errors).to.deep.equal([]);
    return model;
  }

  /** @return the errors making the model of `files` reports. */
  function errorsOf(files: Record<string, string>): string[] {
    const errors: string[] = [];
    const logger = new LogFormatter(LogLevel.Info, msg => errors.push(msg));
    toBuildModel(
      Object.entries(files).map(([file, text]) => parseBuildString(EMPTY_FILESET, file, text, logger)),
      logger,
      testContributions
    );
    return errors;
  }

  const read = async (model: BuildModel, name: string, constraints: Record<string, string> = {}): Promise<string[]> =>
    (await internal(model.getConfig(Constraints.of(constraints), execution)).getProperty(name))
      .getValues()
      .map(value => value.toUnmaskedString());

  const TYPES = "targetdef test_file { content = STRING; }\ntargetdef test_good { deps = PACKAGES; }\n";
  const contentOf = async (model: BuildModel, name: string): Promise<string> => {
    await model.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine(name));
    return (await (await lastDeps!.get("f.txt"))!.getBuffer()).toString("utf8");
  };

  it("is read by a substitution written in its file, and the public declaration elsewhere", async () => {
    const model = modelOf({ "A.fabr": "private X = a;\nY = ${X};\n", "B.fabr": "X = b;\nZ = ${X};\n" });
    expect(await read(model, "Y")).to.deep.equal(["a"]);
    expect(await read(model, "Z")).to.deep.equal(["b"]);
    expect(await read(model, "X")).to.deep.equal(["b"]);
  });

  it("is not set by a constraint of its name", async () => {
    const model = modelOf({ "A.fabr": "private X = a;\nY = ${X};\n", "B.fabr": "X = b;\nZ = ${X};\n" });
    expect(await read(model, "Y", { X: "c" })).to.deep.equal(["a"]);
    expect(await read(model, "Z", { X: "c" })).to.deep.equal(["c"]);
  });

  it("decides a guard written in its file", async () => {
    const model = modelOf({ "A.fabr": "private MODE = m;\nG<MODE=m> = yes;\nG<MODE=n> = no;\n", "B.fabr": "MODE = n;\n" });
    expect(await read(model, "G")).to.deep.equal(["yes"]);
  });

  it("answers a reference written in its file, wherever the value holding it is read", async () => {
    const model = modelOf({
      "T.fabr": "targetdef test_file { content = STRING; }\ntargetdef test_good { deps = PACKAGES; }\n",
      "A.fabr": "private test_file lib { content = private; }\nSHARED = lib;\n",
      "B.fabr": "test_file lib { content = public; }\ntest_good viaShared { deps = SHARED; }\ntest_good direct { deps = lib; }\n",
    });
    expect(await contentOf(model, "viaShared")).to.equal("private");
    expect(await contentOf(model, "direct")).to.equal("public");
  });

  it("cannot be named from the command line", async () => {
    const model = modelOf({
      "T.fabr": "targetdef test_file { content = STRING; }\n",
      "A.fabr": "private test_file only { content = x; }\n",
    });
    const err = await model
      .getConfig(Constraints.of({}), execution)
      .materialize(writtenOnCommandLine("only"))
      .then(
        () => undefined,
        e => e as Error
      );
    expect(err?.message).to.equal("Unknown name 'only'");
    expect(helpOf(err!)).to.deep.equal(["'only' is private to A.fabr"]);
    expect(model.getTargets().map(target => target.name)).to.deep.equal([]);
  });

  it("conflicts with a public declaration of its name in the same file", () => {
    expect(errorsOf({ "A.fabr": "X = a;\nprivate X = b;\n" }).join("\n")).to.match(/Duplicate declaration of property 'X'/);
    expect(errorsOf({ "A.fabr": "private X = a;\n", "B.fabr": "X = b;\n" })).to.deep.equal([]);
  });

  it("lets a rule written in .fabr match a public target of a file declaring private names", async () => {
    const model = modelOf({
      "T.fabr": TYPES + "targetdef test_wrapped { }\n",
      "A.fabr":
        "private P = secret;\nrule test_wrapped w = test_file out { content = ${P}; }\ntest_wrapped x { }\ntest_good t { deps = x; }\n",
      "B.fabr": "P = public;\n",
    });
    expect(await contentOf(model, "t")).to.equal("secret");
  });

  it("takes a marker on a private target's name", async () => {
    const model = modelOf({
      "T.fabr": TYPES,
      "A.fabr": "private test_file lib { content = priv; }\ntest_good forced { deps = lib!; }\n",
    });
    expect(await contentOf(model, "forced")).to.equal("priv");
  });

  it("matches a public name under a private one by the longer prefix", async () => {
    const model = modelOf({
      "T.fabr": TYPES,
      "A.fabr": "private test_file lib { content = priv; }\ntest_good t { deps = lib/sub; }\n",
      "B.fabr": "test_file lib/sub { content = pubsub; }\n",
    });
    expect(await contentOf(model, "t")).to.equal("pubsub");
  });

  it("selects a private target's rule from the public names, as a public target's", async () => {
    const model = modelOf({
      "T.fabr": "targetdef test_constrained { }\n",
      "A.fabr": "private FLAVOR = other;\nprivate test_constrained p { }\ntest_constrained q { }\n",
      "B.fabr": "FLAVOR = special;\n",
    });
    const config = model.getConfig(Constraints.of({}), execution);
    await config.materialize(writtenOnCommandLine("q"));
    const viaPrivate = modelOf({
      "T.fabr": "targetdef test_constrained { }\ntargetdef test_good { deps = PACKAGES; }\n",
      "A.fabr": "private FLAVOR = other;\nprivate test_constrained p { }\ntest_good viaP { deps = p; }\n",
      "B.fabr": "FLAVOR = special;\n",
    });
    await viaPrivate.getConfig(Constraints.of({}), execution).materialize(writtenOnCommandLine("viaP"));
  });

  it("is refused for a declaration that is not a target or property", () => {
    for (const text of ["private default X = a;\n", "private include ./x.fabr;\n", "private targetdef t { }\n"]) {
      expect(errorsOf({ "A.fabr": text }).join("\n"), text).to.match(/a property name or target type after 'private'/);
    }
  });
});
