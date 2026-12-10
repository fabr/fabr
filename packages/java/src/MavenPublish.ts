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
 * Publishing to a Maven repository, as `mvn deploy` does to a repository
 * manager: each member is its artifact (the one jar, war or ear among its
 * files) and a POM generated from the dependencies its package carries, laid
 * out at their paths in the repository with `.md5` and `.sha1` checksums
 * beside each (and, where the repository signs, an `.asc` signature), and the
 * package's `maven-metadata.xml` brought up to date when it is uploaded.
 */

import XMLBuilder from "fast-xml-builder";
import * as crypto from "node:crypto";
import {
  compareText,
  Computable,
  declaredRequirement,
  Dependency,
  FabrError,
  FileSet,
  IFile,
  isRepositoryReader,
  isSelection,
  MemoryFile,
  MetadataMap,
  MetadataValue,
  PackageFileSet,
  PublishableFileSet,
  PublishedVariantSet,
  PublishMember,
  helpOf,
  packToZip,
  PackagePublishRef,
  packageCoordinateOf,
  packageCoordinates,
  RepositoryPublishRef,
  ResolvableRef,
  RepositoryWriter,
  TargetRef,
  toError,
} from "@fabr-build/core";
import { GRADLE_METADATA_MARKER, gradleModuleText, inherited, JAVA_USAGES, JavaUsage, PublishedPlatformVariant } from "./GradleModule";
import { MAVEN_FORMAT, mavenName, mavenVariantOf, splitMavenName } from "./MavenProtocol";
import { JvmPlatform, OsActivation, platformKey, variantPlatforms } from "./MavenPlatform";
import { MAVEN_VERSIONS, MavenVersion } from "./MavenVersion";
import { Signer } from "./MavenSigning";
import { PomDependency } from "./Pom";
import { parseXml, xmlChild, xmlChildren } from "./Xml";

/** The artifact files a member can publish, by extension, and the packaging its POM names for each. */
const ARTIFACT_PACKAGING = new Map([
  ["jar", "jar"],
  ["war", "war"],
  ["ear", "ear"],
]);

/** The checksum files written beside each published file, by extension and algorithm. */
const CHECKSUMS: ReadonlyArray<[string, string]> = [
  ["md5", "md5"],
  ["sha1", "sha1"],
];

/** POM elements the generator writes itself, which `metadata` cannot give. */
const GENERATED_ELEMENTS = new Set([
  "modelVersion",
  "groupId",
  "artifactId",
  "version",
  "packaging",
  "dependencies",
  "dependencyManagement",
]);

/** POM elements that only mean something to a build, which a published POM does not carry. */
const BUILD_ELEMENTS = new Set([
  "parent",
  "modules",
  "properties",
  "build",
  "reporting",
  "profiles",
  "repositories",
  "pluginRepositories",
  "distributionManagement",
]);

/** POM elements that hold a list, with the name of each element in it. */
const LIST_ELEMENTS = new Map([
  ["licenses", "license"],
  ["developers", "developer"],
  ["contributors", "contributor"],
  ["mailingLists", "mailingList"],
  ["otherArchives", "otherArchive"],
  ["roles", "role"],
]);

/** What a POM records about a package. */
export interface Pom {
  readonly groupId: string;
  readonly artifactId: string;
  readonly version: string;
  readonly packaging: string;
  /** Further elements: the package's `metadata`. */
  readonly metadata: MetadataMap;
  readonly dependencies: readonly PomDependency[];
  /** The BOMs the package's dependencies are managed by, each imported (`type` pom, `scope` import). */
  readonly dependencyManagement: readonly PomDependency[];
  /** Profiles activated by the platform Maven runs on, each adding dependencies. */
  readonly profiles?: readonly PomProfile[];
  /** True where a `.module` is published beside it, which Gradle then reads in its place. */
  readonly gradleMetadata?: boolean;
}

/** A POM profile activated by the platform Maven runs on (`<activation><os>`), adding dependencies. */
export interface PomProfile {
  readonly id: string;
  readonly os: OsActivation;
  readonly dependencies: readonly PomDependency[];
}

/** @return the path of `file` in a Maven repository, within the version's directory of `groupId:artifactId:version`. */
export function repositoryPath(groupId: string, artifactId: string, version: string, file: string): string {
  return `${groupId.replace(/\./g, "/")}/${artifactId}/${version}/${file}`;
}

/** @return the path of a package's `maven-metadata.xml` in a Maven repository. */
export function metadataPath(groupId: string, artifactId: string): string {
  return `${groupId.replace(/\./g, "/")}/${artifactId}/maven-metadata.xml`;
}

const builder = new XMLBuilder({ ignoreAttributes: false, attributeNamePrefix: "@_", format: true, indentBy: "  " });

/** @return the XML document whose root element is `root`'s one entry: an element's children by name, a repeated one as a list, its attributes prefixed `@_`. */
function xmlDocument(root: Record<string, unknown>): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n${builder.build(root)}`;
}

/** @return the `<dependency>` element of `dependency`, leaving out the default type (`jar`) and scope (`compile`). */
function dependencyElement({
  groupId,
  artifactId,
  version,
  type,
  classifier,
  scope,
  optional,
}: PomDependency): Record<string, unknown> {
  return {
    groupId,
    artifactId,
    ...(version === undefined ? {} : { version }),
    ...(type === undefined || type === "jar" ? {} : { type }),
    ...(classifier === undefined ? {} : { classifier }),
    ...(scope === undefined || scope === "compile" ? {} : { scope }),
    ...(optional ? { optional: "true" } : {}),
  };
}

/**
 * Check a package's `metadata` can be written into its POM: no element the
 * generator writes, none only a build reads, and names XML takes. `failure`
 * makes the error for a problem under one of its entries, by that entry's key.
 */
export function checkPomMetadata(
  name: string,
  metadata: MetadataMap,
  failure: (key: string, message: string) => Error = (_key, message) => new FabrError(message)
): void {
  const check = (entry: string, map: MetadataMap): void => {
    for (const [key, value] of map) {
      if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(key)) {
        throw failure(entry, `${name}'s metadata key '${key}' is not a POM element name`);
      }
      if (isMapList(value)) {
        if (!LIST_ELEMENTS.has(key)) {
          throw failure(
            entry,
            `${name}'s metadata gives <${key}> several blocks, and only a list element (${[...LIST_ELEMENTS.keys()].join(", ")}) takes them`
          );
        }
        value.forEach(item => check(entry, item));
      } else if (!isStrings(value)) {
        check(entry, value);
      }
    }
  };
  for (const [key, value] of metadata) {
    if (GENERATED_ELEMENTS.has(key)) {
      throw failure(key, `${name}'s metadata cannot set <${key}>: fabr writes it into the POM`);
    }
    if (BUILD_ELEMENTS.has(key)) {
      throw failure(key, `${name}'s metadata cannot set <${key}>: a published POM does not carry it`);
    }
    check(key, new Map([[key, value]]));
  }
}

function isStrings(value: MetadataValue): value is readonly string[] {
  return Array.isArray(value) && value.every(entry => typeof entry === "string");
}

function isMapList(value: MetadataValue): value is readonly MetadataMap[] {
  return Array.isArray(value) && !isStrings(value);
}

/** @return the content of the POM element one `metadata` entry under `key` writes. */
function metadataElement(key: string, value: MetadataValue): unknown {
  const child = LIST_ELEMENTS.get(key);
  if (child !== undefined) {
    return { [child]: isStrings(value) ? [...value] : (isMapList(value) ? value : [value as MetadataMap]).map(mapElement) };
  }
  return isStrings(value) ? value.join(" ") : mapElement(value as MetadataMap);
}

function mapElement(map: MetadataMap): Record<string, unknown> {
  return Object.fromEntries([...map].map(([key, value]) => [key, metadataElement(key, value)]));
}

/** Write `pom` as a `pom.xml`. */
export function pomText(pom: Pom): string {
  const text = xmlDocument({
    project: {
      "@_xmlns": "http://maven.apache.org/POM/4.0.0",
      "@_xmlns:xsi": "http://www.w3.org/2001/XMLSchema-instance",
      "@_xsi:schemaLocation": "http://maven.apache.org/POM/4.0.0 https://maven.apache.org/xsd/maven-4.0.0.xsd",
      modelVersion: "4.0.0",
      groupId: pom.groupId,
      artifactId: pom.artifactId,
      version: pom.version,
      ...(pom.packaging === "jar" ? {} : { packaging: pom.packaging }),
      ...mapElement(pom.metadata),
      ...(pom.dependencyManagement.length === 0
        ? {}
        : { dependencyManagement: { dependencies: { dependency: pom.dependencyManagement.map(dependencyElement) } } }),
      ...(pom.dependencies.length === 0 ? {} : { dependencies: { dependency: pom.dependencies.map(dependencyElement) } }),
      ...(pom.profiles === undefined || pom.profiles.length === 0
        ? {}
        : {
            profiles: {
              profile: pom.profiles.map(profile => ({
                id: profile.id,
                activation: {
                  os: {
                    ...(profile.os.name === undefined ? {} : { name: profile.os.name }),
                    ...(profile.os.family === undefined ? {} : { family: profile.os.family }),
                    arch: profile.os.arch,
                  },
                },
                dependencies: { dependency: profile.dependencies.map(dependencyElement) },
              })),
            },
          }),
    },
  });
  /* Gradle reads the `.module` in place of a POM holding its marker comment. */
  return pom.gradleMetadata === true ? text.replace(/(<project[^>]*>\n)/, `$1  <!-- ${GRADLE_METADATA_MARKER} -->\n`) : text;
}

/** The extension of the signature published beside a file. */
const SIGNATURE = "asc";

/**
 * Make the files published beside `bytes` at `path`: its checksums, each
 * named `<path>.<algorithm>`, and where `sign` is given, its signature,
 * `<path>.asc`.
 */
function besideFile(path: string, bytes: Buffer, sign: Signer | undefined): Computable<Array<[string, IFile]>> {
  const checksums = checksumFiles(path, bytes);
  return sign === undefined
    ? Computable.resolve(checksums)
    : sign(bytes).then(signature => [...checksums, [`${path}.${SIGNATURE}`, MemoryFile.from(signature)] as [string, IFile]]);
}

/** Make the checksum files of `bytes` published at `path`, each named `<path>.<algorithm>`. */
export function checksumFiles(path: string, bytes: Buffer): Array<[string, IFile]> {
  return CHECKSUMS.map(([extension, algorithm]) => [
    `${path}.${extension}`,
    MemoryFile.from(crypto.createHash(algorithm).update(bytes).digest("hex")),
  ]);
}

/**
 * Split a member's files for upload around `marker`, the file that marks the
 * member published: `before`, every file but the marker, its checksums and its
 * signature, and `last`, those then the marker itself, each in code-unit
 * order. Whatever else a publish uploads (the package's `maven-metadata.xml`)
 * goes between the two, so the marker is present only once all of it is.
 */
export function uploadOrder(paths: Iterable<string>, marker: string): { before: string[]; last: string[] } {
  const all = [...paths].sort(compareText);
  const ofMarker = (path: string): boolean =>
    path === marker || [...CHECKSUMS.map(([extension]) => extension), SIGNATURE].some(extension => path === `${marker}.${extension}`);
  return {
    before: all.filter(path => !ofMarker(path)),
    last: [...all.filter(path => ofMarker(path) && path !== marker), ...all.filter(path => path === marker)],
  };
}

/** @return `text` parsed as a Maven version, or undefined where it is none. */
function parsedVersion(text: string): MavenVersion | undefined {
  try {
    return MAVEN_VERSIONS.parseVersion(text);
  } catch {
    return undefined;
  }
}

/**
 * Bring a package's `maven-metadata.xml` up to date with `version`: the
 * versions `existing` lists with `version` among them, in Maven's order, the
 * highest of them its latest and release, updated at `now`. A listed entry
 * that is no Maven version is kept where it is, the versions sorted around it.
 */
export function mergedMetadata(existing: string | undefined, groupId: string, artifactId: string, version: string, now: Date): string {
  const listed =
    existing === undefined
      ? []
      : xmlChildren(xmlChild(xmlChild(parseXml(existing, "maven-metadata.xml"), "versioning"), "versions"), "version").map(
          each => each.text
        );
  const entries = [...new Set([...listed, version])].map(text => ({ text, parsed: parsedVersion(text) }));
  const sorted = entries.flatMap(({ parsed }) => (parsed === undefined ? [] : [parsed])).sort((a, b) => MAVEN_VERSIONS.compare(a, b));
  let next = 0;
  const versions = entries.map(({ text, parsed }) => (parsed === undefined ? text : sorted[next++].text));
  const highest = sorted[sorted.length - 1].text;
  const lastUpdated = now.toISOString().replace(/[-:T]/g, "").substring(0, 14);
  return xmlDocument({
    metadata: {
      groupId,
      artifactId,
      versioning: { latest: highest, release: highest, versions: { version: versions }, lastUpdated },
    },
  });
}

/**
 * Get the one coordinate the release publishes target `name` at, among
 * `targets`, for the member at `destination` to record: a version's artifact
 * where the release publishes it at one, else a classified file (a variant of
 * a set classified beside a library). The same coordinate at two repositories
 * is one. Throws where it publishes the target nowhere, or at more than one
 * coordinate.
 */
function targetCoordinate(
  destination: RepositoryPublishRef,
  targets: ReadonlyMap<string, readonly RepositoryPublishRef[]>,
  name: string
): PackagePublishRef {
  const found = packageCoordinates(targets.get(name) ?? []).filter(
    each => isRepositoryReader(each.source) && each.source.format === MAVEN_FORMAT
  );
  const artifacts = found.filter(each => variantOf(each) === undefined);
  const distinct = [
    ...new Map(
      (artifacts.length > 0 ? artifacts : found).map(each => [`${each.name}:${each.version}:${variantOf(each) ?? ""}`, each])
    ).values(),
  ];
  if (distinct.length !== 1) {
    throw new FabrError(
      `cannot publish ${destination.toString()}: no version to record for '${name}', which is built in this project`
    ).withHelp(`publish '${name}' in the same sync`);
  }
  return distinct[0];
}

/** @return the artifacts among a member's files: each jar, war or ear at its root. */
function heldArtifacts(content: FileSet): Array<[string, IFile]> {
  return [...content].filter(([name]) => !name.includes("/") && ARTIFACT_PACKAGING.has(name.substring(name.lastIndexOf(".") + 1)));
}

/** Find the one artifact among a member's files: its jar, war or ear. */
function artifactOf(destination: RepositoryPublishRef, content: FileSet): { file: IFile; extension: string } {
  const artifacts = heldArtifacts(content);
  if (artifacts.length !== 1) {
    throw new FabrError(
      `cannot publish ${destination.toString()}: its content must hold one jar, war or ear at its root, and holds ${
        artifacts.length === 0 ? "none" : artifacts.map(([name]) => name).join(", ")
      }`
    );
  }
  const [[name, file]] = artifacts;
  return { file, extension: name.substring(name.lastIndexOf(".") + 1) };
}

/**
 * @return the scope a POM records `dep`, one of a package's dependencies,
 * with, and whether it is optional: an expected provided requirement is
 * `provided`-scoped, an optional one `optional`; one passed on to a consumer's
 * run collection alone is `runtime`-scoped; one passed on to its compile alone
 * is compile-scoped (Maven's default, no scope written), as Gradle writes
 * `compileOnlyApi`, Maven having no scope for it.
 */
function pomScopeOf(dep: Dependency): { scope?: string; optional: boolean } {
  return {
    ...(dep.provided === "expected" ? { scope: "provided" } : dep.usage === "run" ? { scope: "runtime" } : {}),
    optional: dep.provided === "optional",
  };
}

/** @return the POM dependency on `coordinate`, which the release publishes, as the package requires it by `dep` ({@link pomScopeOf}). */
function coordinateDependency(coordinate: PackagePublishRef, dep: Dependency): PomDependency {
  const { scope, optional } = pomScopeOf(dep);
  return {
    ...splitMavenName(coordinate.name),
    version: coordinate.version,
    ...variantFields(variantOf(coordinate)),
    ...(scope === undefined ? {} : { scope }),
    optional,
  };
}

/**
 * Make the POM entry for one of the member package's dependencies, `dep`:
 * - for a repository's reference or a catalog's member, the version
 *   {@link declaredRequirement} records (a member's as the catalog wrote
 *   it), as a `<dependency>`, or where the bound package has no files (a
 *   BOM), as a `bom` entry to import in `<dependencyManagement>`;
 * - for a target of the project, the coordinate the release publishes that
 *   target at.
 *
 * Nothing where nothing is declared for it, or it is on a variant set. Throws
 * where a reference records no version, or the release publishes the target
 * at no one coordinate ({@link targetCoordinate}).
 */
function pomDependencyOf(
  destination: RepositoryPublishRef,
  dep: Dependency,
  targets: ReadonlyMap<string, readonly RepositoryPublishRef[]>,
  /** The member's dependencies on variant sets ({@link PublishMember.variantSets}), which its profiles state. */
  onSets: ReadonlySet<Dependency>
): Computable<{ dependency?: PomDependency; bom?: PomDependency }> {
  if (onSets.has(dep)) {
    return Computable.resolve({});
  }
  const { reference } = dep;
  /* A repository's reference, or a target that is a version a resolution chose. */
  const chosen =
    reference instanceof TargetRef
      ? reference.source.resolvedTarget(reference.name).then(isSelection)
      : Computable.resolve(reference instanceof ResolvableRef);
  return Computable.forAll([declaredRequirement(dep), chosen] as const, (declared, published) => {
    if (declared === undefined) {
      return {};
    }
    const { scope, optional } = pomScopeOf(dep);
    if (published) {
      if (declared.versionConstraint === undefined) {
        throw new FabrError(`cannot publish ${destination.toString()}: no version to record for '${reference.toString()}'`);
      }
      const { groupId, artifactId } = splitMavenName(declared.name);
      const bound = dep.package;
      return bound instanceof PackageFileSet && bound.isEmpty()
        ? { bom: { groupId, artifactId, version: declared.versionConstraint, type: "pom", scope: "import", optional: false } }
        : {
            dependency: {
              groupId,
              artifactId,
              version: declared.versionConstraint,
              ...variantFields(declared.variant),
              ...(scope === undefined ? {} : { scope }),
              optional,
            },
          };
    }
    return { dependency: coordinateDependency(targetCoordinate(destination, targets, declared.name), dep) };
  });
}

/**
 * Package one member for a Maven repository: its artifact and a POM generated
 * from what its package requires (see {@link pomDependencyOf}), with its
 * package's `metadata`, at their repository paths, each with its checksums,
 * and signed with `sign` where it is given. Content that is no package (a
 * war's files) has a POM with no dependencies.
 *
 * Where its package requires variant sets ({@link PublishMember.variantSets}),
 * its POM has a profile per variant and platform, activated by that platform,
 * requiring the variant as the package requires the set, and a `.module` is
 * published beside it with a variant per platform ({@link gradleModuleText}).
 *
 * `targets` holds each target's publish coordinates in the release, by
 * target name (a variant's by `<set>:<variant>`); `coMembers` the names of the
 * packages this destination publishes in the same sync; `release` every
 * coordinate the release publishes. The result is uploaded after the members
 * among `coMembers` it depends on and after the files `release` publishes
 * beside it. Throws where the content holds no one artifact, its `metadata`
 * cannot be written into a POM, or its variants cannot be told apart by
 * platform or are published at no one coordinate of the release.
 */
export function packageMavenMember(
  member: PublishMember,
  targets: ReadonlyMap<string, readonly RepositoryPublishRef[]>,
  coMembers: ReadonlySet<string>,
  release: readonly RepositoryPublishRef[],
  sign?: Signer
): Computable<PublishableFileSet> {
  const { content } = member;
  const destination = packageCoordinateOf(member.destination);
  const { groupId, artifactId } = splitMavenName(destination.name);
  const { version } = destination;
  const beside = besideIn(destination, release);
  const sets = member.variantSets ?? [];
  const onSets = new Set(sets.map(set => set.dependency));
  const edges = content instanceof PackageFileSet ? content.dependencies : [];
  return Computable.forAll(
    [
      Computable.resolve(undefined).then(() => ({
        ...artifactOf(destination, content),
        variants: selectedVariants(destination, sets, targets),
      })),
      Computable.forAll(
        edges.map(dep => pomDependencyOf(destination, dep, targets, onSets)),
        (...recorded: Array<{ dependency?: PomDependency; bom?: PomDependency }>) => recorded
      ),
    ] as const,
    ({ file, extension, variants }, recorded) =>
      file.getBuffer().then(bytes => {
        const dependencies = recorded.flatMap(each => (each.dependency === undefined ? [] : [each.dependency]));
        /* Those passed on to what compiles against the package alone, which Gradle's runtime variants leave out. */
        const compileOnly = new Set(
          recorded.flatMap((each, index) => (each.dependency !== undefined && edges[index].usage === "build" ? [each.dependency] : []))
        );
        const dependencyManagement = recorded.flatMap(each => (each.bom === undefined ? [] : [each.bom]));
        const metadata = content instanceof PackageFileSet ? content.metadata : new Map<string, MetadataValue>();
        checkPomMetadata(destination.toString(), metadata);
        const fileName = (classifier: string | undefined, fileExtension: string): string =>
          versionFileName(artifactId, version, classifier, fileExtension);
        const pom = Buffer.from(
          pomText({
            groupId,
            artifactId,
            version,
            packaging: ARTIFACT_PACKAGING.get(extension)!,
            metadata,
            dependencies,
            dependencyManagement,
            profiles: variants.flatMap(variant =>
              variant.platforms.map(platform => ({
                id: `${variant.set}:${variant.name}:${platform.os}-${platform.arch}`,
                os: platform.activation,
                dependencies: [variant.dependency],
              }))
            ),
            gradleMetadata: variants.length > 0,
          })
        );
        const at = (name: string): string => repositoryPath(groupId, artifactId, version, name);
        const files: Array<[string, Buffer, IFile]> = [
          [at(fileName(undefined, extension)), bytes, file],
          [at(fileName(undefined, "pom")), pom, new MemoryFile(pom)],
        ];
        if (variants.length > 0) {
          const module = Buffer.from(
            gradleModuleText({
              groupId,
              artifactId,
              version,
              file: { name: fileName(undefined, extension), bytes },
              dependencies,
              compileOnly,
              boms: dependencyManagement,
              platforms: platformVariants(variants, destination),
              documentation: beside.flatMap(each => {
                const { classifier } = mavenVariantOf(variantOf(each)!);
                return classifier === "sources" || classifier === "javadoc"
                  ? [[classifier, { name: fileName(classifier, "jar") }] as const]
                  : [];
              }),
            })
          );
          files.push([at(fileName(undefined, "module")), module, new MemoryFile(module)]);
        }
        const dependsOn = [
          ...[...dependencies, ...variants.map(variant => variant.dependency)]
            .map(dep => mavenName(dep.groupId, dep.artifactId))
            .filter(name => name !== mavenName(groupId, artifactId) && coMembers.has(name)),
          ...beside.map(each => variantToken(each)),
        ];
        return Computable.forAll(
          files.map(([path, each]) => besideFile(path, each, sign)),
          (...checks: Array<Array<[string, IFile]>>) =>
            new PublishableFileSet(
              files.flatMap(([path, , each], index): Array<[string, IFile]> => [[path, each], ...checks[index]]),
              destination,
              destination.name,
              dependsOn
            )
        );
      })
  );
}

/**
 * Make the `.module` platform variants of `variants`: for each platform any of
 * them a consumer inherits runs on, one per usage, each holding the variants
 * for it that consumers of its usage inherit and that are files classified
 * beside `destination`'s artifact, of its version, and requiring the rest.
 */
function platformVariants(variants: readonly SelectedVariant[], destination: PackagePublishRef): PublishedPlatformVariant[] {
  const platforms = new Map(
    variants
      .filter(each => each.usages.length > 0)
      .flatMap(each => each.platforms.map((platform): [string, JvmPlatform] => [platformKey(platform), platform]))
  );
  const besideArtifact = ({ groupId, artifactId, version, classifier }: PomDependency): boolean =>
    mavenName(groupId, artifactId) === destination.name && version === destination.version && classifier !== undefined;
  return [...platforms].flatMap(([key, { os, arch }]) =>
    JAVA_USAGES.map((usage): PublishedPlatformVariant => {
      const inheriting = variants
        .filter(each => each.usages.includes(usage) && each.platforms.some(platform => platformKey(platform) === key))
        .map(each => each.dependency);
      return {
        name: `${os}-${arch}`,
        usage,
        os,
        arch,
        files: inheriting.filter(besideArtifact).map(dependency => ({
          name: versionFileName(dependency.artifactId, destination.version, dependency.classifier, dependency.type ?? "jar"),
        })),
        dependencies: inheriting.filter(dependency => !besideArtifact(dependency)),
      };
    })
  );
}

/**
 * Throw where `member` is a variant of a set whose platforms a POM profile and
 * a `.module` cannot state ({@link variantPlatforms}).
 */
export function checkVariantMember(member: PublishMember): void {
  if (member.variant === undefined) {
    return;
  }
  try {
    variantPlatforms(member.variant);
  } catch (err) {
    const error = toError(err);
    throw new FabrError(`cannot publish ${member.destination.toString()}: ${error.message}`).withHelp(helpOf(error));
  }
}

/** A variant a member's package requires: the platforms it is selected on, and the POM dependency on it. */
interface SelectedVariant {
  /** The name of its set. */
  readonly set: string;
  readonly name: string;
  readonly platforms: readonly JvmPlatform[];
  /** The dependency on it, as the package's dependency on its set is recorded: its classified file, or its own coordinate. */
  readonly dependency: PomDependency;
  /** The usages whose consumers inherit it: none where the set is provided or optional, and `java-api` alone where it is for compiling against alone. */
  readonly usages: readonly JavaUsage[];
}

/**
 * Get the variants of `sets` the member at `destination` requires, each with
 * the platforms it is selected on ({@link variantPlatforms}) and the
 * dependency on the coordinate the release publishes it at, among `targets` by
 * `<set>:<variant>` ({@link targetCoordinate}), in the scope the package
 * requires its set with ({@link pomScopeOf}). Throws where a variant's
 * platforms cannot be stated, two variants of a set run on one platform, or
 * the release publishes a variant at no one coordinate.
 */
function selectedVariants(
  destination: PackagePublishRef,
  sets: readonly PublishedVariantSet[],
  targets: ReadonlyMap<string, readonly RepositoryPublishRef[]>
): SelectedVariant[] {
  const refused = (message: string, help: string | string[] = []): never => {
    throw new FabrError(`cannot publish ${destination.toString()}: ${message}`).withHelp(help);
  };
  return sets.flatMap(set => {
    const running = new Map<string, string>();
    return set.variants.map((variant): SelectedVariant => {
      let platforms: JvmPlatform[] = [];
      try {
        platforms = variantPlatforms(variant);
      } catch (err) {
        const error = toError(err);
        refused(`variant '${variant.name}' of ${set.name}: ${error.message}`, helpOf(error));
      }
      for (const platform of platforms) {
        const other = running.get(platformKey(platform));
        if (other !== undefined) {
          refused(
            `variants '${other}' and '${variant.name}' of ${set.name} both run on ${platform.os} ${platform.arch}, which Maven and Gradle cannot tell apart`,
            "Maven and Gradle select a variant by operating system and architecture alone, not libc: publish one of them"
          );
        }
        running.set(platformKey(platform), variant.name);
      }
      const dependency = coordinateDependency(targetCoordinate(destination, targets, `${set.name}:${variant.name}`), set.dependency);
      return {
        set: set.name,
        name: variant.name,
        platforms,
        dependency,
        usages: JAVA_USAGES.filter(usage =>
          usage === "java-runtime" ? set.dependency.usage !== "build" && inherited(dependency, usage) : inherited(dependency, usage)
        ),
      };
    });
  });
}

/**
 * Get `content` as one file of `extension`, published at `destination`: the
 * one file of that extension it holds alone at its root, else its files
 * packed into a jar or zip. Rejects where it must be packed into anything
 * else.
 */
function archiveOf(content: FileSet, extension: string, destination: PackagePublishRef): Computable<IFile> {
  const files = [...content];
  if (files.length === 1 && !files[0][0].includes("/") && files[0][0].endsWith(`.${extension}`)) {
    return Computable.resolve(files[0][1]);
  }
  if (extension !== "jar" && extension !== "zip") {
    return Computable.reject(
      new FabrError(
        `cannot publish ${destination.toString()}: its content must be one .${extension} file, which fabr cannot pack it into`
      )
    );
  }
  return packToZip(content).then(zip => new MemoryFile(zip) as IFile);
}

/** @return the `<classifier>` and `<type>` a POM dependency on `variant` states. */
function variantFields(variant: string | undefined): { classifier?: string; type?: string } {
  if (variant === undefined) {
    return {};
  }
  const { classifier, extension } = mavenVariantOf(variant);
  return { ...(classifier === undefined ? {} : { classifier }), ...(extension === "jar" ? {} : { type: extension }) };
}

/**
 * A Maven publish coordinate: a version of a package, or, with a variant, a
 * file published beside the version's artifact (`-sources.jar`, `-bin.zip`).
 */
export class MavenPublishRef extends PackagePublishRef {
  /** The variant of a file published beside the artifact (`sources`, `bin@zip`), or undefined for the artifact itself. */
  public readonly variant?: string;

  constructor(
    source: RepositoryWriter,
    coordinate: { readonly name: string; readonly version: string; readonly variant?: string },
    repositoryName?: string
  ) {
    super(source, coordinate, repositoryName);
    this.variant = coordinate.variant;
  }

  public override withRepositoryName(repositoryName: string): MavenPublishRef {
    return new MavenPublishRef(this.source, this, repositoryName);
  }

  protected override coordinate(): string {
    return this.variant === undefined ? super.coordinate() : `${this.name}/${this.variant}:${this.version}`;
  }
}

/**
 * @return the name a Publisher Portal deployment of `artifacts` is given, in
 * Maven coordinates: `group:artifact:version` of the last version's artifact
 * among them, and `and N more` where they hold N more versions. A file
 * published beside an artifact is counted with it.
 */
export function deploymentName(artifacts: readonly PublishableFileSet[]): string {
  const coordinates = artifacts.map(({ destination }) => packageCoordinateOf(destination));
  const versions = new Set(coordinates.map(({ name, version }) => `${name}:${version}`));
  const named = coordinates.filter(destination => variantOf(destination) === undefined).at(-1) ?? coordinates[coordinates.length - 1];
  const { groupId, artifactId } = splitMavenName(named.name);
  const coordinate = `${groupId}:${artifactId}:${named.version}`;
  return versions.size === 1 ? coordinate : `${coordinate} and ${versions.size - 1} more`;
}

/** @return the variant `destination` publishes a file as, or undefined for a version's artifact. */
export function variantOf(destination: RepositoryPublishRef): string | undefined {
  return destination instanceof MavenPublishRef ? destination.variant : undefined;
}

/** @return the name a variant's member is ordered by: its version's artifact is uploaded after it. */
function variantToken(destination: RepositoryPublishRef): string {
  return `${destination.name}:${variantOf(destination)}`;
}

/** @return the name of the file `artifactId`'s `version` publishes with `extension`, classified by `classifier` where it has one. */
function versionFileName(artifactId: string, version: string, classifier: string | undefined, extension: string): string {
  return `${artifactId}-${version}${classifier === undefined ? "" : `-${classifier}`}.${extension}`;
}

/** @return the coordinates of the files `release` publishes beside `destination`'s artifact: its sources, javadoc and other classified files. */
function besideIn(destination: PackagePublishRef, release: readonly RepositoryPublishRef[]): MavenPublishRef[] {
  return packageCoordinates(release).filter(
    (each): each is MavenPublishRef =>
      each.name === destination.name && each.version === destination.version && variantOf(each) !== undefined
  );
}

/** @return the path of the file a variant's member `destination` publishes, or of a version's artifact with `extension`. */
export function publishedFilePath(destination: PackagePublishRef, extension = "jar"): string {
  const { groupId, artifactId } = splitMavenName(destination.name);
  const variant = variantOf(destination);
  const { classifier, extension: published } = variant === undefined ? { classifier: undefined, extension } : mavenVariantOf(variant);
  const { version } = destination;
  return repositoryPath(groupId, artifactId, version, versionFileName(artifactId, version, classifier, published));
}

/**
 * Package a variant's member for a Maven repository: its content as the file
 * published beside its version's artifact ({@link archiveOf}), with its
 * checksums, signed with `sign` where it is given. Its version's artifact
 * must be published by the same release, which uploads it after this.
 */
export function packageClassifiedMember(
  member: PublishMember,
  release: readonly RepositoryPublishRef[],
  sign?: Signer
): Computable<PublishableFileSet> {
  const { content } = member;
  const destination = packageCoordinateOf(member.destination);
  if (
    !packageCoordinates(release).some(
      each => each.name === destination.name && each.version === destination.version && variantOf(each) === undefined
    )
  ) {
    const { groupId, artifactId } = splitMavenName(destination.name);
    return Computable.reject(
      new FabrError(
        `cannot publish ${destination.toString()}: the release publishes no ${groupId}:${artifactId}:${destination.version} for it to be beside`
      ).withHelp(`publish ${groupId}:${artifactId}:${destination.version} in the same sync`)
    );
  }
  const { extension } = mavenVariantOf(variantOf(destination)!);
  return archiveOf(content, extension, destination).then(file =>
    file.getBuffer().then(bytes => {
      const path = publishedFilePath(destination);
      return besideFile(path, bytes, sign).then(
        beside => new PublishableFileSet([[path, file], ...beside], destination, variantToken(destination))
      );
    })
  );
}
