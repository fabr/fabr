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
 * The `maven_repository` repository: a Maven repository laid out as Maven
 * Central is (`<group path>/<artifact>/<version>/<artifact>-<version>.pom`).
 * A package's requirements are the dependencies its effective POM passes on
 * (see {@link passedOnDependencies}), and its files are its artifact as
 * published (`slf4j-api-1.7.36.jar`), checked against the repository's
 * `.sha1`; a `pom`-packaged artifact has no files. Under `doc` and `sources`
 * a package is answered with the contents of its `-javadoc` or `-sources` jar.
 */

import {
  Computable,
  Credential,
  DefaultRepository,
  DOC_OPERATION,
  EXPAND_TAG,
  expandOnce,
  FabrError,
  fetchDocument,
  fetchFile,
  FileSet,
  HttpRequest,
  HttpResponse,
  IFile,
  ITaskReport,
  IVersionMetadata,
  MemoryCache,
  MemoryFile,
  Name,
  Namespace,
  onlyTo,
  packageCoordinateOf,
  publishesNothingFor,
  PackageFileSet,
  Property,
  PublishableFileSet,
  PublishAttachment,
  PublishMember,
  PublishStatus,
  RepositoryImplementation,
  RepositoryPublishRef,
  RepositoryWriter,
  Requirement,
  ResolvedNode,
  SecureString,
  sendRequest,
  shownUrl,
  SOURCES_OPERATION,
  SyntheticTarget,
  TargetContext,
  urlJoin,
  urlRoot,
  UsedFor,
  versionNames,
  VersionNotFoundError,
} from "@fabr-build/core";
import {
  isMavenClassifier,
  MAVEN_FORMAT,
  mavenName,
  mavenVariantOf,
  parseMavenPublishCoordinate,
  splitMavenName,
} from "./MavenProtocol";
import { javaPluginContext, MavenAuth } from "./MavenAuth";
import { loadSigner, Signer } from "./MavenSigning";
import { checkPortalToken, DEFAULT_PORTAL_URL, portalCredential, publishToPortal } from "./CentralPortal";
import {
  checksumFiles,
  deploymentName,
  variantOf,
  MavenPublishRef,
  mergedMetadata,
  metadataPath,
  checkVariantMember,
  packageClassifiedMember,
  packageMavenMember,
  publishedFilePath,
  repositoryPath,
  uploadOrder,
} from "./MavenPublish";
import { constraintOfVersion, MavenConstraint, MavenVersion, MAVEN_VERSIONS, parseMavenVersion } from "./MavenVersion";
import { coordinateText, EffectivePom, effectivePom, parsePom, passedOnDependencies, PomCoordinate, RawPom } from "./Pom";
import { GradleModule, GradleVariant, javaVariant, JavaUsage, parseGradleModule, variantRequirements } from "./GradleModule";
import { javaRelease } from "./JarPackage";
import { parseXml, xmlChild, xmlChildren } from "./Xml";

const METADATA_FILE = "maven-metadata.xml";
/** The name a published `.sha1`'s text is kept under in the build cache. */
const SHA1_FILE = "sha1";

/** The classifier of the jar a version publishes for each operation it answers with one. */
const CLASSIFIERS = new Map([
  [DOC_OPERATION, "javadoc"],
  [SOURCES_OPERATION, "sources"],
]);

/** The operation that answers with each classifier's jar. */
const OPERATIONS = new Map([...CLASSIFIERS].map(([operation, classifier]) => [classifier, operation]));

/** @return the classifiers `value`, a repository's `auto_attach`, lists, refusing any that is not a jar an operation answers with. */
function autoAttachOf(repository: string, value: Property | undefined): string[] {
  const classifiers = (value?.getValues() ?? []).map(word => word.toUnmaskedString()).filter(word => word !== "");
  const unknown = classifiers.find(classifier => !OPERATIONS.has(classifier));
  if (unknown !== undefined) {
    throw new FabrError(`${repository}'s auto_attach names '${unknown}', which is not ${[...OPERATIONS.keys()].join(" or ")}`);
  }
  return [...new Set(classifiers)];
}

/** @return true if `value`, a repository's `property`, is `on`, otherwise false, refusing a value that is neither `on` nor `off`. */
function switchOf(repository: string, property: string, value: Property | undefined): boolean {
  const text = value?.toString();
  if (text === undefined || text.equals("off")) {
    return false;
  }
  if (!text.equals("on")) {
    throw new FabrError(`${repository}'s ${property} is '${text.toDisplayString()}', which is not on or off`);
  }
  return true;
}

/** How a `maven_repository` uploads: as `mvn deploy` does, or to Maven Central's Publisher Portal. */
export type PublishType = "deploy" | "portal";

/** @return `value`, a repository's `publish_type`, `deploy` where it is unset, refusing any other value. */
function publishTypeOf(repository: string, value: Property | undefined): PublishType {
  const text = value?.toString();
  if (text === undefined || text.equals("deploy")) {
    return "deploy";
  }
  if (!text.equals("portal")) {
    throw new FabrError(`${repository}'s publish_type is '${text.toDisplayString()}', which is not deploy or portal`);
  }
  return "portal";
}

/** How a `maven_repository` publishes what a sync publishes there. */
export interface MavenPublishing {
  /** How uploads are made. */
  readonly type: PublishType;
  /** Where uploads go. */
  readonly url: SecureString;
  /** The id of the `settings.xml` server whose credentials uploads use. */
  readonly serverId: string;
  /** What signs uploads in, sent to `url`'s origin alone. */
  readonly credential: Credential;
  /** True where each file is published with its OpenPGP signature. */
  readonly sign: boolean;
  /** True where an upload is held by the Portal until someone publishes it there; only with `portal`. */
  readonly staging: boolean;
}

/** @return the path of the file that marks `artifact` published: its version's POM, or a classified file itself. */
function markerOf(artifact: PublishableFileSet): string {
  const destination = packageCoordinateOf(artifact.destination);
  return variantOf(destination) !== undefined ? publishedFilePath(destination) : versionPomOf(artifact);
}

/** @return the path of the POM of the version `artifact` belongs to. */
function versionPomOf(artifact: PublishableFileSet): string {
  const destination = packageCoordinateOf(artifact.destination);
  const { groupId, artifactId } = splitMavenName(destination.name);
  return repositoryPath(groupId, artifactId, destination.version, `${artifactId}-${destination.version}.pom`);
}

/** The manifest of a classified jar, which belongs to the jar rather than to its contents. */
const CLASSIFIED_MANIFEST = "META-INF/MANIFEST.MF";

/**
 * @return the BOM dependencies of a `pom`-packaged package: each unclassified
 * jar its effective `dependencyManagement` gives a version, the first entry
 * for each package. A package of any other packaging has none: its
 * `dependencyManagement` applies to its own build only.
 */
function bomDependencies(pom: EffectivePom): Requirement[] {
  if (pom.packaging !== "pom") {
    return [];
  }
  const managed = new Map<string, Requirement>();
  for (const dependency of pom.dependencyManagement) {
    const name = mavenName(dependency.groupId, dependency.artifactId);
    if (
      dependency.version === undefined ||
      dependency.classifier !== undefined ||
      (dependency.type ?? "jar") !== "jar" ||
      managed.has(name)
    ) {
      continue;
    }
    managed.set(name, { name, versionConstraint: constraintOfVersion(dependency.version), bom: true });
  }
  return [...managed.values()];
}

/** The file extension an artifact of each packaging is published with, where it is not `jar`. */
const PACKAGING_EXTENSIONS = new Map([
  ["war", "war"],
  ["ear", "ear"],
  ["rar", "rar"],
  ["aar", "aar"],
]);

/** Convert a `maven-metadata.xml` to the versions it lists. */
function toMetadataVersions(text: string, what: string): string[] {
  const metadata = parseXml(text, what);
  if (metadata.name !== "metadata") {
    throw new FabrError(`${what} is not Maven metadata: its root element is <${metadata.name}>`);
  }
  return xmlChildren(xmlChild(xmlChild(metadata, "versioning"), "versions"), "version").map(version => version.text);
}

/** Convert a `.sha1` file to the digest it states (the first word, as some name the file after it). */
function toSha1(text: string, what: string): string {
  const match = /^\s*([0-9a-fA-F]{40})\b/.exec(text);
  if (!match) {
    throw new FabrError(`${what} states no SHA-1 digest`);
  }
  return match[1].toLowerCase();
}

/** @return the lowest of `versions` satisfying `constraint`, preferring a stable one. */
function lowestSatisfying(versions: readonly MavenVersion[], constraint: MavenConstraint): MavenVersion | undefined {
  const satisfying = versions.filter(version => MAVEN_VERSIONS.satisfies(version, constraint)).sort(MAVEN_VERSIONS.compare);
  return satisfying.find(version => MAVEN_VERSIONS.isStable?.(version) !== false) ?? satisfying[0];
}

/** A `maven_repository`: reads packages from, and publishes them to, the Maven repository at `url`. */
export class MavenRepository extends DefaultRepository<MavenVersion, MavenConstraint> implements RepositoryWriter {
  public readonly format = MAVEN_FORMAT;
  private readonly versions = new MemoryCache<string, MavenVersion[] | undefined>();
  private readonly revalidatedVersions = new MemoryCache<string, MavenVersion[] | undefined>();
  private readonly poms = new MemoryCache<string, RawPom | undefined>();
  private readonly effectivePoms = new MemoryCache<string, EffectivePom>();
  private readonly modules = new MemoryCache<string, GradleModule | undefined>();

  constructor(
    private readonly context: TargetContext,
    private readonly url: SecureString,
    /** The id of the `settings.xml` server whose credentials it uses. */
    private readonly serverId: string,
    /** The classifiers of the jars published beside each artifact a sync publishes here: `sources`, `javadoc`. */
    private readonly autoAttach: readonly string[] = [],
    /** What signs the repository's reads in, sent to `url`'s origin alone. */
    credential: Credential,
    private readonly publishing: MavenPublishing
  ) {
    super();
    this.credential = onlyTo(new URL(url.toUnmaskedString()).origin, credential);
    this.publishUrl = publishing.url;
    this.publishServer = publishing.serverId;
    this.publishCredential = publishing.credential;
    if (publishing.type === "portal") {
      this.publishBatch = (artifacts, report) => this.publishToPortal(artifacts, report);
    }
  }

  private readonly credential: Credential;
  /** Where uploads go, the `settings.xml` server they sign in as, and what signs them in. */
  private readonly publishUrl: SecureString;
  private readonly publishServer: string;
  private readonly publishCredential: Credential;

  /** Upload a whole release at once (RepositoryWriter implementation), where `publish_type` is `portal`. */
  public readonly publishBatch?: (artifacts: readonly PublishableFileSet[], report: ITaskReport) => Computable<PublishStatus[]>;

  /** The signer of what a sync publishes here, read when first used. */
  private signerMemo?: Computable<Signer>;

  /** @return the signer of what a sync publishes here, or undefined where the repository does not sign. */
  private signer(): Computable<Signer | undefined> {
    if (!this.publishing.sign) {
      return Computable.resolve(undefined);
    }
    /* A key that could not be read is read again when next asked for. */
    this.signerMemo ??= loadSigner(this.context).catch(err => {
      this.signerMemo = undefined;
      throw err;
    });
    return this.signerMemo;
  }

  public get identity(): string {
    return this.url.toUnmaskedString();
  }

  public get name(): string {
    return this.context.name;
  }

  public get operation(): string {
    return this.context.operation;
  }

  /** Get the target the version `name` is under `run`: a `maven_package`
   * with no properties of its own, whose `run` rule makes a program of the
   * version. Under any other operation it is none. */
  public getTarget(name: string): SyntheticTarget | undefined {
    return this.operation === "run" ? { type: "maven_package", name: `${this.context.name}:${name}`, properties: {} } : undefined;
  }

  /** List a package's published versions. A group, or the whole repository, cannot be listed. */
  public list(within: string): Computable<string[]> {
    if (!within.includes("/")) {
      return Computable.reject(
        new FabrError(
          `the repository at ${shownUrl(this.url)} cannot list ${within === "" ? "every package it holds" : `the packages in ${within}`}`
        ).withHelp(`name a package to list its versions, as in '${this.name}:${within === "" ? "<group>" : within}:<artifact>'`)
      );
    }
    return versionNames(this.format, within, this.publishedVersions(within, true));
  }

  /**
   * Vend the publish coordinate `name` names: `<group>:<artifact>:<version>`,
   * the version exact, or with a variant, `<group>:<artifact>/<classifier>:<version>`
   * (see {@link parseMavenPublishCoordinate}).
   */
  public getPublishRef(name: Name): RepositoryPublishRef {
    return new MavenPublishRef(this, parseMavenPublishCoordinate(name));
  }

  /**
   * @return the jars published beside an artifact published at `destination`
   * (RepositoryWriter implementation): one for each of `auto_attach`'s
   * classifiers, built under the operation that answers with it.
   */
  public attachments(destination: RepositoryPublishRef): PublishAttachment[] {
    if (variantOf(destination) !== undefined) {
      return [];
    }
    return this.autoAttach.map(classifier => ({
      destination: new MavenPublishRef(
        this,
        { name: destination.name, version: packageCoordinateOf(destination).version, variant: classifier },
        destination.repositoryName
      ),
      operation: OPERATIONS.get(classifier)!,
    }));
  }

  /**
   * Get the coordinate the variant `variant` of the set `set` published at
   * `destination` is published at (RepositoryWriter implementation): with the
   * set's name, where `destination` names it, replaced by the variant's. A
   * classifier naming the set (`<group>:<artifact>/<set>:<version>`, with an
   * `@extension` where it is no jar) makes each variant a file of the artifact
   * classified by its name; an artifact naming
   * it (`<group>:<set>:<version>`), a coordinate of the variant's name. Throws
   * where `destination` names the set in neither, or the variant's name is no
   * classifier, or no artifact ID, there.
   */
  public variantRef(destination: RepositoryPublishRef, set: string, variant: string): RepositoryPublishRef {
    const { name, version } = packageCoordinateOf(destination);
    const { groupId, artifactId } = splitMavenName(name);
    const written = variantOf(destination);
    const { classifier, extension } = mavenVariantOf(written ?? "");
    const replaced =
      written !== undefined && classifier === set
        ? `${groupId}:${artifactId}/${variant}${extension === "jar" ? "" : `@${extension}`}`
        : written === undefined && artifactId === set
          ? `${groupId}:${variant}`
          : undefined;
    if (replaced === undefined) {
      throw new FabrError(`'${destination.toString()}' publishes the variant set ${set}, so must name it`).withHelp(
        `write ${groupId}:${set}:${version} for a coordinate per variant, or ${groupId}:<artifact>/${set}:${version} for each variant as a classified file of <artifact>`
      );
    }
    /* A classifier and an artifact ID take the same characters. */
    if (!isMavenClassifier(variant)) {
      throw new FabrError(
        `variant '${variant}' of ${set} is no ${written !== undefined ? "classifier" : "artifact ID"} Maven can publish`
      );
    }
    return new MavenPublishRef(
      this,
      parseMavenPublishCoordinate(Name.fromLiteral(`${replaced}:${version}`)),
      destination.repositoryName
    );
  }

  /**
   * Package a member of this destination (RepositoryWriter implementation): its
   * artifact and a POM generated from what its package requires, with
   * checksums, and signatures where the repository signs, at their paths in
   * the repository. A dependency on a target of the project records the
   * coordinate the release publishes it at. Rejects where the member is a
   * variant of a set whose platforms it cannot state ({@link checkVariantMember}).
   */
  public package(
    member: PublishMember,
    release: readonly RepositoryPublishRef[],
    targets: ReadonlyMap<string, readonly RepositoryPublishRef[]>
  ): Computable<PublishableFileSet> {
    /* The packages the release publishes at this repository, each a member
     * another may be uploaded after. */
    const coMembers = new Set(
      release
        .filter(coordinate => coordinate.source === this && variantOf(coordinate) === undefined)
        .map(coordinate => coordinate.name)
    );
    return Computable.resolve(undefined)
      .then(() => checkVariantMember(member))
      .then(() => this.signer())
      .then(sign =>
        variantOf(member.destination) === undefined
          ? packageMavenMember(member, targets, coMembers, release, sign)
          : packageClassifiedMember(member, release, sign)
      );
  }

  /**
   * Upload a packaged member (RepositoryWriter implementation): to the Portal
   * as a deployment of its own where `publish_type` is `portal`, else as
   * {@link deploy} does.
   */
  public publish(artifact: PublishableFileSet, report: ITaskReport): Computable<PublishStatus> {
    return this.publishBatch !== undefined ? this.publishBatch([artifact], report).then(([status]) => status) : this.deploy(artifact);
  }

  /**
   * Upload a packaged member as `mvn deploy` does: each file `PUT` at its
   * path, then the package's `maven-metadata.xml`, read, merged and `PUT`,
   * then the member's marker (its version's POM, or a classified jar) after
   * its checksums. A member whose marker is already there is already synced.
   */
  private deploy(artifact: PublishableFileSet): Computable<PublishStatus> {
    const destination = packageCoordinateOf(artifact.destination);
    const { name, version } = destination;
    const { groupId, artifactId } = splitMavenName(name);
    const classified = variantOf(destination) !== undefined;
    const marker = markerOf(artifact);
    return this.request(marker, { method: "GET" }).then(existing => {
      if (existing.statusCode === 200) {
        return Computable.resolve<PublishStatus>("already-synced");
      }
      if (existing.statusCode !== 404) {
        throw this.failure("reading", marker, existing);
      }
      /* The marker goes up last, after its checksums and the package's
       * metadata, so a member is published only once all of it is there. */
      const files = new Map<string, IFile>(artifact);
      const { before, last } = uploadOrder(files.keys(), marker);
      const upload = (paths: string[]): Computable<void> =>
        paths.reduce<Computable<void>>(
          (previous, path) =>
            previous.then(() =>
              files
                .get(path)!
                .getBuffer()
                .then(bytes => this.put(path, bytes))
            ),
          Computable.resolve(undefined)
        );
      return upload(before)
        .then(() => (classified ? undefined : this.updateMetadata(groupId, artifactId, version)))
        .then(() => upload(last))
        .then((): PublishStatus => "published");
    });
  }

  /** Bring a package's `maven-metadata.xml` up to date with a version just uploaded. */
  private updateMetadata(groupId: string, artifactId: string, version: string): Computable<void> {
    const path = metadataPath(groupId, artifactId);
    return this.request(path, { method: "GET" }).then(response => {
      if (response.statusCode !== 200 && response.statusCode !== 404) {
        throw this.failure("reading", path, response);
      }
      const existing = response.statusCode === 200 ? response.body.toString("utf8") : undefined;
      const merged = Buffer.from(mergedMetadata(existing, groupId, artifactId, version, new Date()));
      return [[path, MemoryFile.from(merged.toString("utf8"))] as [string, IFile], ...checksumFiles(path, merged)].reduce<
        Computable<void>
      >(
        (previous, [each, file]) => previous.then(() => file.getBuffer().then(bytes => this.put(each, bytes))),
        Computable.resolve(undefined)
      );
    });
  }

  /** `PUT` `bytes` at `path` in the repository. */
  private put(path: string, bytes: Buffer): Computable<void> {
    return this.request(path, { method: "PUT", headers: { "content-type": "application/octet-stream" }, body: bytes }).then(
      response => {
        if (response.statusCode < 200 || response.statusCode >= 300) {
          throw this.failure("uploading", path, response);
        }
      }
    );
  }

  /** @return true if the repository serves the file at `path`, otherwise false. Rejects where it answers anything but 200 or 404. */
  private serves(path: string): Computable<boolean> {
    const url = urlJoin(this.url, path);
    return sendRequest(url, { method: "HEAD", credential: this.credential }).then(response => {
      if (response.statusCode !== 200 && response.statusCode !== 404) {
        throw new FabrError(`reading ${shownUrl(url)} failed (${response.statusCode})`);
      }
      return response.statusCode === 200;
    });
  }

  /**
   * Upload the members of a release that are not yet published to the
   * Publisher Portal as one deployment, and wait until it is validated, under
   * staging, or on its way to Central. The Portal is first asked whether it
   * takes the token. A member whose marker the repository already serves is
   * already synced, and is left out. Rejects where a classified member's
   * version is already published without it, as a published version cannot
   * gain files.
   */
  private publishToPortal(artifacts: readonly PublishableFileSet[], report: ITaskReport): Computable<PublishStatus[]> {
    const paths = [...new Set(artifacts.flatMap(artifact => [markerOf(artifact), versionPomOf(artifact)]))];
    return checkPortalToken(this.publishUrl, this.publishCredential, this.publishServer)
      .then(() =>
        Computable.forAll(
          paths.map(path => this.serves(path)),
          (...served: boolean[]) => new Map(paths.map((path, index) => [path, served[index]]))
        )
      )
      .then(served => {
        const published = artifacts.map(artifact => served.get(markerOf(artifact))!);
        const late = artifacts.find((artifact, index) => !published[index] && served.get(versionPomOf(artifact)));
        if (late !== undefined) {
          throw new FabrError(
            `cannot publish ${late.destination.toString()}: its version is already published on ${shownUrl(this.url)}, ` +
              `and a published version cannot gain files`
          ).withHelp("publish it with a new version");
        }
        const uploaded = artifacts.filter((_artifact, index) => !published[index]);
        const statuses = published.map((done): PublishStatus =>
          done ? "already-synced" : this.publishing.staging ? "staged" : "published"
        );
        if (uploaded.length === 0) {
          return Computable.resolve(statuses);
        }
        return publishToPortal(
          this.publishUrl,
          this.publishCredential,
          FileSet.unionAll(...uploaded),
          deploymentName(uploaded),
          this.publishing.staging,
          report
        ).then(() => statuses);
      });
  }

  /** Make a request to `path` where uploads go, signed in. */
  private request(path: string, request: HttpRequest): Computable<HttpResponse> {
    return sendRequest(urlJoin(this.publishUrl, path), { ...request, credential: this.publishCredential });
  }

  /** Make the error for a failed request to `path` where uploads go, with the response's body as its detail. */
  private failure(doing: string, path: string, response: HttpResponse): FabrError {
    const detail = response.body.toString("utf8").trim();
    return new FabrError(
      `${doing} ${shownUrl(urlJoin(this.publishUrl, path))} failed (${response.statusCode})${detail === "" ? "" : `: ${detail}`}`
    );
  }

  /** Get the environment a resolution for `usage` depends on: the Java
   * release and the usage, by which a package's requirements are selected. */
  public environmentKey(usage: UsedFor): Computable<string> {
    return this.release().then(release => `java${release} ${javaUsage(usage)}`);
  }

  /** Get the Java release programs run on, which `JVM_TARGET` names. */
  private release(): Computable<number> {
    return this.context.getGlobalString("JVM_TARGET").then(target => javaRelease(target.toUnmaskedString(), []));
  }

  /**
   * Get the variant of a package version's `.module` a Java consumer asks for
   * `usage`, where its POM says Gradle published one beside it, or undefined
   * where the POM describes it.
   */
  private variantOf(name: string, version: string, usage: JavaUsage): Computable<GradleVariant | undefined> {
    const coordinate = this.coordinateOf(name, version);
    return this.requiredPom(coordinate).then(raw => {
      if (!raw.gradleMetadata) {
        return undefined;
      }
      const url = urlJoin(this.versionUrl(coordinate), `${coordinate.artifactId}-${coordinate.version}.module`);
      const module = this.modules.getOrCreate(url.toUnmaskedString(), () =>
        fetchDocument(this.context, {
          url,
          file: "module.json",
          tag: "maven:module:1",
          report: { resource: "module metadata", role: "index" },
          convert: text => parseGradleModule(text, shownUrl(url)),
          credential: this.credential,
        })
      );
      return Computable.forAll([module, this.release()], (found, release) =>
        found === undefined ? undefined : javaVariant(found, release, usage, coordinateText(coordinate))
      );
    });
  }

  /**
   * Get the requirements of a package for `usage`: what the variant of its
   * `.module` of that usage states, or what its effective POM passes on for
   * it; and, for a BOM (a `pom`-packaged package), the jars its
   * `dependencyManagement` manages, as its BOM dependencies. With no usage,
   * what it requires for either, each marked with the usage it is for.
   */
  public getRequirements(name: string, version: MavenVersion, usage?: UsedFor): Computable<Requirement[]> {
    if (usage !== undefined) {
      return this.requirementsFor(name, version, javaUsage(usage));
    }
    return Computable.forAll(
      [this.requirementsFor(name, version, "java-api"), this.requirementsFor(name, version, "java-runtime")],
      markedRequirements
    );
  }

  /** Get what a package requires for the Java usage `usage` (see {@link getRequirements}). */
  private requirementsFor(name: string, version: MavenVersion, usage: JavaUsage): Computable<Requirement[]> {
    return this.variantOf(name, version.text, usage).then(variant =>
      variant === undefined ? this.pomRequirements(name, version, usage) : variantRequirements(variant)
    );
  }

  /** Get the requirements a package's effective POM states for `usage` (see {@link getRequirements}). */
  private pomRequirements(name: string, version: MavenVersion, usage: JavaUsage): Computable<Requirement[]> {
    return this.effectivePomOf(name, version.text).then(pom => [
      ...passedOnDependencies(pom, usage).map(dependency => ({
        name: mavenName(dependency.groupId, dependency.artifactId),
        versionConstraint: constraintOfVersion(dependency.version),
        ...(dependency.classifier === undefined ? {} : { variant: dependency.classifier }),
        ...(dependency.exclusions === undefined ? {} : { excludes: dependency.exclusions }),
      })),
      ...bomDependencies(pom),
    ]);
  }

  /**
   * Get the lowest published version satisfying `constraint`, preferring a
   * stable one, reading the version list again where the one held has none.
   * Undefined for a malformed constraint, or a package the repository lacks.
   */
  public lowestAvailable(name: string, constraint: string): Computable<MavenVersion | undefined> {
    let parsed: MavenConstraint;
    try {
      parsed = MAVEN_VERSIONS.parseConstraint(constraint);
    } catch {
      return Computable.resolve(undefined);
    }
    const pick = (versions: MavenVersion[] | undefined): MavenVersion | undefined => versions && lowestSatisfying(versions, parsed);
    return this.publishedVersions(name, false).then(versions => {
      const found = pick(versions);
      return found || versions === undefined
        ? Computable.resolve<MavenVersion | undefined>(found)
        : this.publishedVersions(name, true).then(pick);
    });
  }

  /** List a package's published versions, or undefined where the repository lacks it. */
  public availableVersions(name: string): Computable<MavenVersion[] | undefined> {
    return this.publishedVersions(name, false);
  }

  /**
   * Resolve what `selection` is under this instance's operation: under `doc`
   * or `sources`, the contents of the version's `-javadoc` or `-sources` jar,
   * less the jar's own manifest, fetched when its files are first asked for
   * (rejecting where the version publishes no such jar); under `run`, its
   * program; under any other, itself. Rejects under `doc` or `sources` for a
   * variant, which publishes no such jar of its own.
   */
  public resolve(selection: ResolvedNode): Computable<ResolvedNode> {
    const { operation } = this;
    const classifier = CLASSIFIERS.get(operation);
    if (classifier === undefined) {
      return this.context.resolveVersionTarget(this, selection);
    }
    const exact = selection.content.selection;
    const name = exact?.name ?? selection.packageName;
    const version = selection.version!;
    if (exact?.variant !== undefined) {
      return Computable.reject(
        publishesNothingFor(
          this,
          `the variant ${selection.packageName}`,
          operation,
          `name the variant of ${name} that holds what you want instead: a variant's '${operation}' is published, where it is, as a variant of its own`
        )
      );
    }
    let fetched: Computable<FileSet> | undefined;
    return Computable.resolve(
      new ResolvedNode(
        {
          key: `${this.identity} ${name}@${version} ${classifier}`,
          plain: true,
          files: () => (fetched ??= this.classified(name, version, classifier)),
        },
        selection.packageName,
        version,
        [],
        selection.origin
      )
    );
  }

  /**
   * Fetch a package's files: where its POM says a `.module` describes it, the
   * files of its `java-runtime` variant; otherwise its artifact, checked
   * against its `.sha1`. A `pom`-packaged package has an artifact only where a
   * jar is published beside its POM, which a Maven dependency on it fetches
   * whatever the packaging says; otherwise (a BOM, an aggregator) it has no
   * files.
   */
  public fetch(name: string, version: MavenVersion): Computable<PackageFileSet> {
    return this.variantOf(name, version.text, "java-runtime").then(variant =>
      variant !== undefined ? this.fetchVariantFiles(name, version, variant) : this.fetchPomArtifact(name, version)
    );
  }

  /**
   * Fetch the files of a package's variant, each where its `.module` places it,
   * checked against the `.sha1` the repository publishes beside it. Do not
   * check against the hashes the `.module` states: they are not always the
   * published files' (Jackson's are stale). A variant another module holds has
   * no files of its own.
   */
  private fetchVariantFiles(name: string, version: MavenVersion, variant: GradleVariant): Computable<PackageFileSet> {
    const coordinate = this.coordinateOf(name, version.text);
    const files = variant.availableAt === undefined ? variant.files : [];
    return Computable.forAll(
      files.map(file => {
        const url = urlJoin(this.versionUrl(coordinate), file.url);
        return fetchFile(this.context, {
          key: `${this.identity} ${coordinateText(coordinate)} ${file.name}`,
          tag: "maven:module-file:2",
          report: { resource: file.name, role: "content" },
          name: file.name,
          source: () =>
            this.sha1Of(url).then(sha1 => ({
              url,
              expected: sha1 === undefined ? undefined : { algorithm: "sha1", encoding: "hex" as const, value: sha1 },
              credential: this.credential,
            })),
        });
      }),
      (...fetched: FileSet[]) => new PackageFileSet(FileSet.unionAll(...fetched), name, version.text)
    );
  }

  /**
   * Get what the repository publishes about one exact version besides its
   * files (RepositoryReader implementation): the licences its effective POM
   * declares, and the checksum published beside the artifact its packaging
   * names.
   */
  public getVersionMetadata(name: string, version: MavenVersion): Computable<IVersionMetadata> {
    const coordinate = this.coordinateOf(name, version.text);
    return this.effectivePomOf(name, version.text).then(pom =>
      this.publishedSha1Of(coordinate, this.artifactFileOf(coordinate, pom)).then(sha1 => ({
        licenses: pom.licenses.flatMap(({ name: text, url }) =>
          text === undefined ? [] : [{ text, ...(url === undefined ? {} : { url }) }]
        ),
        hashes: sha1 === undefined ? [] : [{ algorithm: "sha1", encoding: "hex" as const, value: sha1 }],
      }))
    );
  }

  /** @return the file name of `coordinate`'s artifact as `pom`'s packaging names it. */
  private artifactFileOf(coordinate: PomCoordinate, pom: EffectivePom): string {
    return `${coordinate.artifactId}-${coordinate.version}.${PACKAGING_EXTENSIONS.get(pom.packaging) ?? "jar"}`;
  }

  /** Fetch a package's artifact as its POM's packaging names it (see {@link fetch}). */
  private fetchPomArtifact(name: string, version: MavenVersion): Computable<PackageFileSet> {
    const coordinate = this.coordinateOf(name, version.text);
    return this.effectivePomOf(name, version.text).then(pom => {
      const file = this.artifactFileOf(coordinate, pom);
      const artifactUrl = urlJoin(this.versionUrl(coordinate), file);
      const fetchArtifact = (sha1: () => Computable<string | undefined>): Computable<PackageFileSet> =>
        fetchFile(this.context, {
          key: `${this.identity} ${coordinateText(coordinate)}`,
          tag: "maven:artifact:1",
          report: { resource: "artifact", role: "content" },
          name: file,
          source: () =>
            sha1().then(expected => ({
              url: artifactUrl,
              expected: expected === undefined ? undefined : { algorithm: "sha1", encoding: "hex" as const, value: expected },
              credential: this.credential,
            })),
        }).then(files => new PackageFileSet(files, name, version.text));
      if (pom.packaging !== "pom") {
        return fetchArtifact(() => this.sha1Of(artifactUrl));
      }
      return this.publishedSha1Of(coordinate, file).then(sha1 =>
        sha1 === undefined ? new PackageFileSet([], name, version.text) : fetchArtifact(() => Computable.resolve(sha1))
      );
    });
  }

  /**
   * Fetch the contents of the `classifier` jar (`javadoc`, `sources`) of
   * `name` at `version`: the jar its variant of that classifier is
   * ({@link fetchVariant}), expanded once through the build cache, less its
   * own manifest.
   */
  private classified(name: string, version: string, classifier: string): Computable<FileSet> {
    return this.fetchVariant(name, parseMavenVersion(version), classifier).then(variant => {
      const [[, jar]] = [...variant];
      return this.context
        .memoize(EXPAND_TAG, jar.hash, () => expandOnce(jar))
        .then(files => files.remap(entry => (entry === CLASSIFIED_MANIFEST ? undefined : entry)));
    });
  }

  /**
   * Fetch the file a version publishes as its variant `variant`
   * (RepositoryReader implementation): the jar of a classifier, or a file of
   * another extension, checked against its `.sha1`.
   */
  public fetchVariant(name: string, version: MavenVersion, variant: string): Computable<FileSet> {
    const coordinate = this.coordinateOf(name, version.text);
    const { classifier, extension } = mavenVariantOf(variant);
    const file = `${coordinate.artifactId}-${coordinate.version}${classifier === undefined ? "" : `-${classifier}`}.${extension}`;
    const url = urlJoin(this.versionUrl(coordinate), file);
    return this.sha1Of(url).then(sha1 => {
      if (sha1 === undefined) {
        throw new FabrError(
          `${coordinateText(coordinate)} publishes no ${classifier === undefined ? "" : `${classifier} `}${extension}`
        ).withHelp(`${shownUrl(this.url)} has no ${file}; require a version of ${name} that publishes one`);
      }
      return fetchFile(this.context, {
        key: `${this.identity} ${coordinateText(coordinate)} ${variant}`,
        tag: "maven:variant:1",
        report: { resource: file, role: "content" },
        name: file,
        source: () =>
          Computable.resolve({
            url,
            expected: { algorithm: "sha1", encoding: "hex" as const, value: sha1 },
            credential: this.credential,
          }),
      });
    });
  }

  private coordinateOf(name: string, version: string): PomCoordinate {
    return { ...splitMavenName(name), version };
  }

  private artifactUrl({ groupId, artifactId }: { groupId: string; artifactId: string }): SecureString {
    return urlJoin(this.url, `${groupId.replace(/\./g, "/")}/${artifactId}`);
  }

  private versionUrl(coordinate: PomCoordinate): SecureString {
    return urlJoin(this.artifactUrl(coordinate), coordinate.version);
  }

  /** Build the effective POM of a package; a version with no POM is not published. */
  private effectivePomOf(name: string, version: string): Computable<EffectivePom> {
    const coordinate = this.coordinateOf(name, version);
    return this.effectivePoms.getOrCreate(coordinateText(coordinate), () =>
      this.requiredPom(coordinate).then(raw => effectivePom(raw, parent => this.requiredPom(parent), coordinateText(coordinate)))
    );
  }

  private requiredPom(coordinate: PomCoordinate): Computable<RawPom> {
    return this.pom(coordinate).then(raw => {
      if (raw === undefined) {
        throw new VersionNotFoundError(
          mavenName(coordinate.groupId, coordinate.artifactId),
          coordinate.version,
          `${coordinateText(coordinate)} is not published at ${shownUrl(this.url)}`
        );
      }
      return raw;
    });
  }

  /** Read the POM published at a coordinate, or undefined where there is none. */
  private pom(coordinate: PomCoordinate): Computable<RawPom | undefined> {
    try {
      parseMavenVersion(coordinate.version);
    } catch {
      /* What is no Maven version (the lowest version of `(1.0,…`, written `(1.0`) is published nowhere. */
      return Computable.resolve(undefined);
    }
    const url = urlJoin(this.versionUrl(coordinate), `${coordinate.artifactId}-${coordinate.version}.pom`);
    return this.poms.getOrCreate(url.toUnmaskedString(), () =>
      fetchDocument(this.context, {
        url,
        file: "pom.xml",
        tag: "maven:pom:1",
        report: { resource: "POM", role: "index" },
        convert: text => parsePom(text, shownUrl(url)),
        credential: this.credential,
      })
    );
  }

  /**
   * Read the `.sha1` the repository publishes beside `file`, a file of the
   * published version `coordinate`, or undefined where it publishes none. The
   * answer, absence included, is kept in the build cache and never re-read.
   */
  private publishedSha1Of(coordinate: PomCoordinate, file: string): Computable<string | undefined> {
    return this.context
      .memoize("maven:published-sha1:1", `${this.identity} ${coordinateText(coordinate)} ${file}`, () =>
        this.sha1Of(urlJoin(this.versionUrl(coordinate), file)).then(
          sha1 => new FileSet(sha1 === undefined ? new Map() : new Map([[SHA1_FILE, MemoryFile.from(sha1)]]))
        )
      )
      .then((kept): Computable<string | undefined> => (kept.isEmpty() ? Computable.resolve(undefined) : kept.readFile(SHA1_FILE)));
  }

  /** Read the SHA-1 published beside an artifact, or undefined where there is none. */
  private sha1Of(artifactUrl: SecureString): Computable<string | undefined> {
    const url = artifactUrl.concat(".sha1");
    return fetchDocument(this.context, {
      url,
      file: "sha1",
      tag: "maven:sha1:1",
      report: { resource: "checksum", role: "index" },
      convert: text => toSha1(text, shownUrl(url)),
      credential: this.credential,
    });
  }

  /** List a package's published versions, from its `maven-metadata.xml`, or
   *  undefined where the repository has no such package. `forceRevalidate`
   *  re-reads a held list, for a caller asking about a version it may lack.
   *  Read once per run either way. */
  private publishedVersions(name: string, forceRevalidate: boolean): Computable<MavenVersion[] | undefined> {
    const url = urlJoin(this.artifactUrl(splitMavenName(name)), METADATA_FILE);
    return (forceRevalidate ? this.revalidatedVersions : this.versions).getOrCreate(url.toUnmaskedString(), () =>
      fetchDocument(this.context, {
        url,
        file: METADATA_FILE,
        tag: "maven:metadata:1",
        report: { resource: "version list", role: "index" },
        convert: text => toMetadataVersions(text, shownUrl(url)),
        credential: this.credential,
        options: { immutable: false, forceRevalidate },
      }).then(listed =>
        listed?.flatMap((text: string) => {
          try {
            return [MAVEN_VERSIONS.parseVersion(text)];
          } catch {
            return [];
          }
        })
      )
    );
  }
}

/** Make the repository a `maven_repository` declaration declares, or a namespace makes with `url` and `credential`: its own `url` first, and a `credential` in place of `settings.xml`'s. */
function createRepository(context: TargetContext, url?: SecureString, credential?: Credential): Computable<Namespace> {
  return Computable.forAll(
    [
      context.getProperty("url"),
      context.getProperty("id"),
      context.getProperty("auto_attach"),
      context.getProperty("sign"),
      context.getProperty("publish_type"),
      context.getProperty("publish_url"),
      context.getProperty("publish_id"),
      context.getProperty("staging"),
    ],
    (
      declared: Property | undefined,
      id: Property | undefined,
      autoAttach: Property | undefined,
      sign: Property | undefined,
      publishType: Property | undefined,
      publishUrl: Property | undefined,
      publishId: Property | undefined,
      staging: Property | undefined
    ) => {
      const at = declared?.toString() ?? url;
      if (at === undefined) {
        throw new FabrError("Missing required property url");
      }
      const serverId = id?.toString().toUnmaskedString() ?? context.name;
      const own = credential ?? MavenAuth.credential(() => javaPluginContext(context.execution).mavenAuth(), serverId);
      return new MavenRepository(
        context,
        urlRoot(at),
        serverId,
        autoAttachOf(context.name, autoAttach),
        own,
        publishingOf(context, urlRoot(at), serverId, own, { type: publishType, url: publishUrl, id: publishId, sign, staging })
      );
    }
  );
}

/**
 * @return how the repository `context` declares publishes, from its
 * `publish_type`, `publish_url`, `publish_id`, `sign` and `staging`: uploads
 * go to `publish_url`, by default the Portal's URL for `portal` and the
 * repository's `url` for `deploy`, signed in as the `settings.xml` server
 * `publish_id` names, by default with the repository's own `credential` (that
 * of server `serverId`). Throws where a value is not one the property takes,
 * or `staging` is on and `publish_type` is not `portal`.
 */
export function publishingOf(
  context: TargetContext,
  url: SecureString,
  serverId: string,
  credential: Credential,
  declared: { type?: Property; url?: Property; id?: Property; sign?: Property; staging?: Property }
): MavenPublishing {
  const repository = context.name;
  const type = publishTypeOf(repository, declared.type);
  const staging = switchOf(repository, "staging", declared.staging);
  if (staging && type !== "portal") {
    throw new FabrError(`${repository} cannot stage what it publishes: only publish_type = portal holds an upload`).withHelp(
      `set staging = off, or publish_type = portal to publish to Maven Central's Publisher Portal`
    );
  }
  const publishUrl =
    declared.url !== undefined ? urlRoot(declared.url.toString()) : type === "portal" ? SecureString.of(DEFAULT_PORTAL_URL) : url;
  const publishServer = declared.id?.toString().toUnmaskedString() ?? serverId;
  const auth = (): Computable<MavenAuth> => javaPluginContext(context.execution).mavenAuth();
  const signIn =
    type === "portal"
      ? portalCredential(() => auth().then(found => found.tokenFor(publishServer)))
      : declared.id === undefined
        ? credential
        : MavenAuth.credential(auth, publishServer);
  return {
    type,
    url: publishUrl,
    serverId: publishServer,
    credential: onlyTo(new URL(publishUrl.toUnmaskedString()).origin, signIn),
    sign: switchOf(repository, "sign", declared.sign),
    staging,
  };
}

/** The implementation JAVA.fabr's `repository` declaration names. */
export default { provider: createRepository } satisfies RepositoryImplementation;

/** @return the Java usage a collection of `usage` asks of a package: its API
 * to compile against for `build`, its runtime for `run`. */
function javaUsage(usage: UsedFor): JavaUsage {
  return usage === "build" ? "java-api" : "java-runtime";
}

/** @return the requirements of `api` and `runtime` together, one for each
 * package (and variant): one that only one of the two names is marked with its
 * usage, `build` for the API's and `run` for the runtime's. */
export function markedRequirements(api: Requirement[], runtime: Requirement[]): Requirement[] {
  const key = (requirement: Requirement): string =>
    `${requirement.name}/${requirement.variant ?? ""}/${requirement.bom === true ? "bom" : ""}`;
  const inApi = new Set(api.map(key));
  const inRuntime = new Set(runtime.map(key));
  return [
    ...runtime.map((requirement): Requirement => (inApi.has(key(requirement)) ? requirement : { ...requirement, usage: "run" })),
    ...api
      .filter(requirement => !inRuntime.has(key(requirement)))
      .map((requirement): Requirement => ({ ...requirement, usage: "build" })),
  ];
}
