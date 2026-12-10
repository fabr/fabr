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
 * Gradle Module Metadata: the `.module` file Gradle publishes beside a POM,
 * which describes a version as variants, each with its own attributes,
 * dependencies and files. A package whose POM carries Gradle's marker is read
 * from its `.module`: the variant a Java consumer asks for is selected
 * ({@link javaVariant}), and its dependencies and files are the package's.
 * One is written for a library published with platform variants
 * ({@link gradleModuleText}).
 */

import * as crypto from "node:crypto";
import { FabrError, parseJson, Requirement, toJsonObject } from "@fabr-build/core";
import { mavenName } from "./MavenProtocol";
import type { PomDependency } from "./Pom";
import { constraintOfVersion, parseMavenConstraint, rangeExcluding } from "./MavenVersion";

/** The comment Gradle writes in a POM it publishes with a `.module` beside it. */
export const GRADLE_METADATA_MARKER = "do_not_remove: published-with-gradle-metadata";

/** A version's variants, as its `.module` describes them. */
export interface GradleModule {
  /** The module the document describes, `<group>:<module>`, where it says. */
  readonly component?: string;
  readonly variants: readonly GradleVariant[];
}

/** One way of using a version: its attributes, and what it requires and holds. */
export interface GradleVariant {
  readonly name: string;
  readonly attributes: ReadonlyMap<string, string>;
  /** The module that holds this variant instead, where another does. */
  readonly availableAt?: { readonly group: string; readonly module: string; readonly version: string };
  readonly dependencies: readonly GradleDependency[];
  readonly dependencyConstraints: readonly GradleDependency[];
  readonly files: readonly GradleFile[];
  /** The capabilities it provides, `<group>:<name>`; none stated is the module's own. */
  readonly capabilities: readonly string[];
}

/** A dependency, or a dependency constraint, of a variant. */
export interface GradleDependency {
  readonly group: string;
  readonly module: string;
  readonly requires?: string;
  readonly strictly?: string;
  readonly prefers?: string;
  /** The versions it rejects: each a version, or a range. */
  readonly rejects: readonly string[];
  readonly attributes: ReadonlyMap<string, string>;
  /** The file of the module it names, by classifier and extension, where it names one beside its artifact. */
  readonly artifactSelector?: { readonly classifier?: string; readonly extension?: string };
  /** Whether it asks for a capability of the module other than its own, such as its test fixtures. */
  readonly requestsCapabilities: boolean;
  /** The modules it excludes from what it brings in, as `<group>/<module>`, either part `*` for any. */
  readonly excludes: readonly string[];
}

/** A file of a variant: its name, and where it is relative to the `.module`. */
export interface GradleFile {
  readonly name: string;
  readonly url: string;
}

/** Read a `.module` document, `text`, published at `what`. */
export function parseGradleModule(text: string, what: string): GradleModule {
  return parseJson(text, what, toGradleModule);
}

/** Convert a `.module` document to its variants. */
export function toGradleModule(json: unknown): GradleModule {
  const document = toJsonObject(json);
  if (typeof document.formatVersion !== "string" || !document.formatVersion.startsWith("1.")) {
    throw new FabrError(`its formatVersion is ${JSON.stringify(document.formatVersion)}, where fabr reads 1.x`);
  }
  const component = document.component === undefined ? undefined : toJsonObject(document.component);
  return {
    ...(component === undefined
      ? {}
      : {
          component: `${stringOf(component.group, "its component's group")}:${stringOf(component.module, "its component's module")}`,
        }),
    variants: arrayOf(document.variants, "variants").map(toVariant),
  };
}

function toVariant(json: unknown): GradleVariant {
  const variant = toJsonObject(json);
  const name = stringOf(variant.name, "a variant's name");
  const availableAt = variant["available-at"];
  return {
    name,
    attributes: attributesOf(variant.attributes),
    ...(availableAt === undefined
      ? {}
      : {
          availableAt: {
            group: stringOf(toJsonObject(availableAt).group, `${name}'s available-at group`),
            module: stringOf(toJsonObject(availableAt).module, `${name}'s available-at module`),
            version: stringOf(toJsonObject(availableAt).version, `${name}'s available-at version`),
          },
        }),
    dependencies: arrayOf(variant.dependencies, `${name}'s dependencies`).map(toDependency),
    dependencyConstraints: arrayOf(variant.dependencyConstraints, `${name}'s dependencyConstraints`).map(toDependency),
    files: arrayOf(variant.files, `${name}'s files`).map(toFile),
    capabilities: arrayOf(variant.capabilities, `${name}'s capabilities`).map(capability => {
      const fields = toJsonObject(capability);
      return `${stringOf(fields.group, `${name}'s capability's group`)}:${stringOf(fields.name, `${name}'s capability's name`)}`;
    }),
  };
}

function toDependency(json: unknown): GradleDependency {
  const dependency = toJsonObject(json);
  const group = stringOf(dependency.group, "a dependency's group");
  const module = stringOf(dependency.module, "a dependency's module");
  const version = dependency.version === undefined ? {} : toJsonObject(dependency.version);
  const selector = toJsonObject(dependency.thirdPartyCompatibility ?? {}).artifactSelector;
  const optional = (value: unknown, what: string): string | undefined => (value === undefined ? undefined : stringOf(value, what));
  const requires = optional(version.requires, `${group}:${module}'s requires`);
  const strictly = optional(version.strictly, `${group}:${module}'s strictly`);
  const prefers = optional(version.prefers, `${group}:${module}'s prefers`);
  const rejects = arrayOf(version.rejects, `${group}:${module}'s rejects`).map(reject =>
    stringOf(reject, `${group}:${module}'s rejects`)
  );
  const classifier =
    selector === undefined ? undefined : optional(toJsonObject(selector).classifier, `${group}:${module}'s classifier`);
  const extension = selector === undefined ? undefined : optional(toJsonObject(selector).extension, `${group}:${module}'s extension`);
  return {
    group,
    module,
    ...(requires === undefined ? {} : { requires }),
    ...(strictly === undefined ? {} : { strictly }),
    ...(prefers === undefined ? {} : { prefers }),
    rejects,
    attributes: attributesOf(dependency.attributes),
    ...(selector === undefined
      ? {}
      : {
          artifactSelector: { ...(classifier === undefined ? {} : { classifier }), ...(extension === undefined ? {} : { extension }) },
        }),
    requestsCapabilities: arrayOf(dependency.requestedCapabilities, `${group}:${module}'s requestedCapabilities`).length > 0,
    excludes: arrayOf(dependency.excludes, `${group}:${module}'s excludes`).map(exclude => {
      const fields = toJsonObject(exclude);
      return `${stringOf(fields.group, `${group}:${module}'s excluded group`)}/${stringOf(fields.module, `${group}:${module}'s excluded module`)}`;
    }),
  };
}

function toFile(json: unknown): GradleFile {
  const file = toJsonObject(json);
  const name = stringOf(file.name, "a file's name");
  return { name, url: stringOf(file.url, `${name}'s url`) };
}

/** Read a variant's or a dependency's attributes, each value as text. */
function attributesOf(json: unknown): ReadonlyMap<string, string> {
  if (json === undefined) {
    return new Map();
  }
  return new Map(Object.entries(toJsonObject(json)).map(([key, value]) => [key, String(value)]));
}

function arrayOf(json: unknown, what: string): unknown[] {
  if (json === undefined) {
    return [];
  }
  if (!Array.isArray(json)) {
    throw new FabrError(`${what} is not a list`);
  }
  return json;
}

function stringOf(json: unknown, what: string): string {
  if (typeof json !== "string") {
    throw new FabrError(`${what} is not a string`);
  }
  return json;
}

/** The usages a Java consumer asks of a library's variant (`org.gradle.usage`): to compile against it, or to run it. */
export type JavaUsage = "java-api" | "java-runtime";

/** Each {@link JavaUsage}, as a published library's variants are ordered. */
export const JAVA_USAGES: readonly JavaUsage[] = ["java-api", "java-runtime"];

/** The attributes a Java consumer asks of a library's variant, beside its usage and the JVM release it runs on. */
const JVM_ATTRIBUTES = new Map([
  ["org.gradle.libraryelements", "jar"],
  ["org.gradle.dependency.bundling", "external"],
  ["org.gradle.jvm.environment", "standard-jvm"],
  ["org.jetbrains.kotlin.platform.type", "jvm"],
]);

/** @return the usage a variant states, its pre-5.6 Gradle spelling read as the usage it is; undefined where it states none. */
function usageOf(variant: GradleVariant): string | undefined {
  const usage = variant.attributes.get("org.gradle.usage");
  return usage === "java-api-jars" ? "java-api" : usage === "java-runtime-jars" ? "java-runtime" : usage;
}

/**
 * Select the variant of `module` a Java consumer on Java `release` asks for
 * `usage`, as Gradle matches a classpath's attributes. A variant is a
 * candidate where it:
 * - provides the module's own capability, not another such as its test
 *   fixtures;
 * - is of `usage`, or states none, or for `java-api` is of `java-runtime`
 *   (taken only where no candidate is of `java-api` or states none);
 * - states the other attributes a Java consumer asks for, where it states
 *   them; and
 * - runs on a JVM no later than `release`.
 *
 * A `library` candidate (one stating no category is one) is chosen over a
 * `platform` one, and of either, the one for the highest JVM version, one
 * lacking an attribute a Java consumer does not ask for preferred among those
 * ({@link withoutExtraAttributes}); a
 * candidate of any other category is never chosen. Throws, naming the module by `what`, where
 * several tie or none is a candidate.
 */
export function javaVariant(module: GradleModule, release: number, usage: JavaUsage, what: string): GradleVariant {
  const compatible = module.variants.filter(variant => {
    const runsOn = variant.attributes.get("org.gradle.jvm.version");
    const own = variant.capabilities.length === 0 || module.component === undefined || variant.capabilities.includes(module.component);
    const stated = usageOf(variant);
    return (
      own &&
      (stated === undefined || stated === usage || (usage === "java-api" && stated === "java-runtime")) &&
      [...JVM_ATTRIBUTES].every(([key, value]) => (variant.attributes.get(key) ?? value) === value) &&
      (runsOn === undefined || Number(runsOn) <= release)
    );
  });
  const exact = compatible.filter(variant => (usageOf(variant) ?? usage) === usage);
  const preferred = exact.length > 0 ? exact : compatible;
  for (const category of ["library", "platform"]) {
    const of = preferred.filter(variant => (variant.attributes.get("org.gradle.category") ?? "library") === category);
    const highest = Math.max(...of.map(variant => Number(variant.attributes.get("org.gradle.jvm.version") ?? 0)));
    const best = withoutExtraAttributes(
      of.filter(variant => Number(variant.attributes.get("org.gradle.jvm.version") ?? 0) === highest)
    );
    if (best.length === 1) {
      return best[0];
    }
    if (best.length > 1) {
      throw new FabrError(
        `${what} has several ${usage} variants for Java ${release}: ${best.map(variant => variant.name).join(", ")}`
      );
    }
  }
  throw new FabrError(`${what} has no ${usage} variant for Java ${release}`).withHelp(
    `its variants are ${module.variants.map(variant => variant.name).join(", ")}; its .module may need a later JVM_TARGET`
  );
}

/** The attributes a Java consumer asks for, which {@link withoutExtraAttributes} leaves to the rest of {@link javaVariant}. */
const ASKED_ATTRIBUTES = new Set(["org.gradle.usage", "org.gradle.category", "org.gradle.jvm.version", ...JVM_ATTRIBUTES.keys()]);

/**
 * @return `candidates` less those carrying an attribute a Java consumer does
 * not ask for where another candidate lacks it, as Gradle prefers a candidate
 * that lacks an extra attribute: a library's variant over its platform
 * variants (`org.gradle.native.operatingSystem`).
 */
function withoutExtraAttributes(candidates: readonly GradleVariant[]): GradleVariant[] {
  const extra = [...new Set(candidates.flatMap(variant => [...variant.attributes.keys()]))]
    .filter(key => !ASKED_ATTRIBUTES.has(key))
    .sort();
  return extra.reduce<GradleVariant[]>(
    (left, key) => {
      const lacking = left.filter(variant => !variant.attributes.has(key));
      return lacking.length > 0 && lacking.length < left.length ? lacking : left;
    },
    [...candidates]
  );
}

/**
 * @return the requirements `variant` states: each dependency, with its
 * variant and excludes, except one that asks for another capability (its
 * test fixtures); and each dependency constraint as a BOM requirement
 * (`bom: true`), a lower bound that applies only to a package something else
 * requires. Each version is as {@link versionOf} reads it. A variant another
 * module holds requires only that module, at the version it names.
 */
export function variantRequirements(variant: GradleVariant): Requirement[] {
  if (variant.availableAt !== undefined) {
    const { group, module, version } = variant.availableAt;
    return [{ name: mavenName(group, module), versionConstraint: version }];
  }
  return [
    ...variant.dependencies
      .filter(dependency => !dependency.requestsCapabilities)
      .map((dependency): Requirement => {
        const selector = dependency.artifactSelector;
        const extension = selector?.extension === undefined || selector.extension === "jar" ? "" : `@${selector.extension}`;
        const variantText = `${selector?.classifier ?? ""}${extension}`;
        return {
          name: mavenName(dependency.group, dependency.module),
          versionConstraint: versionOf(dependency),
          ...(variantText === "" ? {} : { variant: variantText }),
          ...(dependency.excludes.length === 0 ? {} : { excludes: dependency.excludes }),
        };
      }),
    ...variant.dependencyConstraints.map((constraint): Requirement => ({
      name: mavenName(constraint.group, constraint.module),
      versionConstraint: versionOf(constraint),
      bom: true,
    })),
  ];
}

/**
 * @return the Maven version constraint a dependency's version states:
 * `strictly` as a range, an exact one as `[v]`; else `requires`, else
 * `prefers`; with the versions it `rejects` cut out of it. Throws where it
 * rejects every version it allows.
 */
function versionOf(dependency: GradleDependency): string | undefined {
  const { strictly } = dependency;
  const strict = constraintOfVersion(strictly);
  const stated =
    strict !== undefined
      ? /^[[(]/.test(strict)
        ? strict
        : `[${strict}]`
      : constraintOfVersion(dependency.requires ?? dependency.prefers);
  if (dependency.rejects.length === 0) {
    return stated;
  }
  const allowed = rangeExcluding(parseMavenConstraint(stated ?? "(,)"), dependency.rejects.map(parseMavenConstraint));
  if (allowed === undefined) {
    throw new FabrError(`${dependency.group}:${dependency.module} rejects every version it requires`);
  }
  return allowed;
}

/** @return true if a POM's text, `text`, says Gradle published a `.module` beside it, otherwise false. */
export function hasGradleMetadata(text: string): boolean {
  return text.includes(GRADLE_METADATA_MARKER);
}

/** A file of a published variant: its name beside the `.module`, and its bytes where they are in hand, for its size and digests. */
export interface PublishedGradleFile {
  readonly name: string;
  readonly bytes?: Buffer;
}

/** A platform variant of a published `.module`: its usage, OS and architecture, and what it holds or requires beyond the library's own. */
export interface PublishedPlatformVariant {
  /** The platform's name, which the variant's name starts with. */
  readonly name: string;
  readonly usage: JavaUsage;
  readonly os: string;
  readonly arch: string;
  /** The files published beside the library's for the platform. */
  readonly files: readonly PublishedGradleFile[];
  /** The coordinates that hold the rest of it. */
  readonly dependencies: readonly PomDependency[];
}

/** What a published `.module` describes ({@link gradleModuleText}). */
export interface PublishedGradleModule {
  readonly groupId: string;
  readonly artifactId: string;
  readonly version: string;
  /** The library's own file. */
  readonly file: PublishedGradleFile;
  /** Its POM's dependencies. */
  readonly dependencies: readonly PomDependency[];
  /** Those of `dependencies` passed on to what compiles against the library alone, which its runtime variants leave out. */
  readonly compileOnly: ReadonlySet<PomDependency>;
  /** The BOMs its POM imports, each a platform the library's variants require. */
  readonly boms: readonly PomDependency[];
  readonly platforms: readonly PublishedPlatformVariant[];
  /** The documentation published beside it, by `org.gradle.docstype` (`sources`, `javadoc`), each its file. */
  readonly documentation: ReadonlyArray<readonly [docstype: string, file: PublishedGradleFile]>;
}

/** The attributes of a Java library's variant of `usage`, as Gradle's java-library plugin publishes them. */
function libraryAttributes(usage: JavaUsage): Record<string, string> {
  return {
    "org.gradle.category": "library",
    "org.gradle.dependency.bundling": "external",
    "org.gradle.libraryelements": "jar",
    "org.gradle.usage": usage,
  };
}

/** @return the `.module` entry of `file`: its name and URL, and where its bytes are in hand, its size and digests. */
function fileEntry(file: PublishedGradleFile): Record<string, unknown> {
  const { bytes } = file;
  return {
    name: file.name,
    url: file.name,
    ...(bytes === undefined
      ? {}
      : {
          size: bytes.length,
          ...Object.fromEntries(
            ["sha512", "sha256", "sha1", "md5"].map(algorithm => [algorithm, crypto.createHash(algorithm).update(bytes).digest("hex")])
          ),
        }),
  };
}

/**
 * @return the `.module` entry of `dependency`, a POM dependency or, where
 * `platform`, a BOM it imports: an exact version (`[1.2]`) as `strictly`, any
 * other as `requires`; a classifier or type other than a jar as an artifact
 * selector.
 */
function dependencyEntry(dependency: PomDependency, platform = false): Record<string, unknown> {
  const { version } = dependency;
  const exact = version === undefined ? undefined : /^\[([^,\]]+)\]$/.exec(version)?.[1];
  const extension = dependency.type ?? "jar";
  return {
    group: dependency.groupId,
    module: dependency.artifactId,
    ...(version === undefined ? {} : { version: exact === undefined ? { requires: version } : { strictly: exact, requires: exact } }),
    ...(dependency.exclusions === undefined || dependency.exclusions.length === 0
      ? {}
      : {
          excludes: dependency.exclusions.map(exclusion => {
            const [group, module] = exclusion.split("/");
            return { group, module };
          }),
        }),
    ...(platform ? { attributes: { "org.gradle.category": "platform" } } : {}),
    ...(platform || (dependency.classifier === undefined && extension === "jar")
      ? {}
      : {
          thirdPartyCompatibility: {
            artifactSelector: {
              name: dependency.artifactId,
              type: extension,
              extension,
              ...(dependency.classifier === undefined ? {} : { classifier: dependency.classifier }),
            },
          },
        }),
  };
}

/** @return true if a consumer of `usage` inherits `dependency`, a POM dependency: not where it is optional, provided, a test's or the system's, nor a runtime one where compiling. */
export function inherited(dependency: PomDependency, usage: JavaUsage): boolean {
  const scope = dependency.scope ?? "compile";
  return !dependency.optional && (scope === "compile" || (scope === "runtime" && usage === "java-runtime"));
}

/**
 * Write the `.module` of a Java library as Gradle's java-library plugin
 * publishes one: its `java-api` and `java-runtime` variants, holding its file
 * and requiring its dependencies of each usage and its BOMs as platforms; a
 * variant of a usage per platform, carrying
 * `org.gradle.native.operatingSystem` and `org.gradle.native.architecture`,
 * holding its files beside the library's and requiring the coordinates that
 * hold the rest; and a variant per documentation jar.
 */
export function gradleModuleText(module: PublishedGradleModule): string {
  const ofUsage = (usage: JavaUsage): Record<string, unknown>[] => [
    ...module.dependencies
      .filter(dependency => inherited(dependency, usage) && !(usage === "java-runtime" && module.compileOnly.has(dependency)))
      .map(dependency => dependencyEntry(dependency)),
    ...module.boms.map(bom => dependencyEntry(bom, true)),
  ];
  const variant = (
    name: string,
    attributes: Record<string, string>,
    files: readonly PublishedGradleFile[],
    dependencies: Record<string, unknown>[]
  ): Record<string, unknown> => ({
    name,
    attributes,
    ...(dependencies.length === 0 ? {} : { dependencies }),
    files: files.map(fileEntry),
  });
  const document = {
    formatVersion: "1.1",
    component: {
      group: module.groupId,
      module: module.artifactId,
      version: module.version,
      attributes: { "org.gradle.status": "release" },
    },
    variants: [
      variant("apiElements", libraryAttributes("java-api"), [module.file], ofUsage("java-api")),
      variant("runtimeElements", libraryAttributes("java-runtime"), [module.file], ofUsage("java-runtime")),
      ...module.platforms.map(platform =>
        variant(
          `${platform.name}${platform.usage === "java-api" ? "Api" : "Runtime"}Elements`,
          {
            ...libraryAttributes(platform.usage),
            "org.gradle.native.architecture": platform.arch,
            "org.gradle.native.operatingSystem": platform.os,
          },
          [module.file, ...platform.files],
          [...ofUsage(platform.usage), ...platform.dependencies.map(dependency => dependencyEntry(dependency))]
        )
      ),
      ...module.documentation.map(([docstype, file]) =>
        variant(
          `${docstype}Elements`,
          {
            "org.gradle.category": "documentation",
            "org.gradle.dependency.bundling": "external",
            "org.gradle.docstype": docstype,
            "org.gradle.usage": "java-runtime",
          },
          [file],
          []
        )
      ),
    ],
  };
  return `${JSON.stringify(document, undefined, 2)}\n`;
}
