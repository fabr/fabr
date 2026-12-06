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

import {
  compareText,
  Computable,
  Credential,
  FabrError,
  INamespaceMatch,
  IncompleteRef,
  IProvenanceStep,
  ISigstoreInstance,
  ITaskReport,
  matchAt,
  MemoryCache,
  Name,
  Namespace,
  onlyTo,
  packageCoordinateOf,
  PackagePublishRef,
  Property,
  PUBLIC_SIGSTORE,
  PublishableFileSet,
  PublishMember,
  PublishStatus,
  Reference,
  registerProvenanceDescriber,
  registerProvenanceRenderer,
  RepositoryImplementation,
  RepositoryPublishRef,
  RepositoryWriter,
  ResolvedNode,
  RunnableFileSet,
  secure,
  SecureString,
  shownUrl,
  TargetContext,
  TargetRef,
  TargetSource,
  urlRoot,
} from "@fabr-build/core";
import { ImageFileSet, ILayerRecord } from "./ImageFileSet";
import { imageRunnable } from "./ImageRunnable";
import { isDigest, splitImageReference } from "./ImageReference";
import { signImageProvenance } from "./ImageAttestation";
import { packageImage, pushImage } from "./ImagePublish";
import { authFileSignIn } from "./RegistrySignIn";
import {
  IDigested,
  IImageManifest,
  imageManifestOf,
  IOciPlatform,
  indexPlatforms,
  platformMatches,
  platformText,
  Registry,
  selectManifest,
} from "./OciProtocol";

/** Provenance kind for an image fetched from a registry. */
export const OCI_IMAGE_PROVENANCE = "oci-image";

interface IImageOrigin extends IProvenanceStep {
  readonly kind: typeof OCI_IMAGE_PROVENANCE;
  /** The image as written, under the repository's declared name (`@docker:node:22`). */
  readonly image: string;
  /** The manifest's digest, which a tag resolved to. */
  readonly digest: string;
  readonly platform: string;
}

registerProvenanceRenderer<IImageOrigin>(OCI_IMAGE_PROVENANCE, origin => {
  return [{ message: `image ${origin.image} (${origin.digest}, ${origin.platform})` }];
});
registerProvenanceDescriber<IImageOrigin>(OCI_IMAGE_PROVENANCE, step => `${step.image}@${step.digest}`);

/** The configuration property naming the platform images are built for and looked up at. */
export const OCI_TARGET = "OCI_TARGET";

/** Each CPU of a target triple, as OCI names its architecture and variant. */
const ARCHITECTURES: ReadonlyArray<[RegExp, Pick<IOciPlatform, "architecture" | "variant">]> = [
  [/^x86_64$/, { architecture: "amd64" }],
  [/^(aarch64|arm64)$/, { architecture: "arm64" }],
  [/^armv7/, { architecture: "arm", variant: "v7" }],
  [/^armv6/, { architecture: "arm", variant: "v6" }],
  [/^i[3-6]86$/, { architecture: "386" }],
  [/^riscv64/, { architecture: "riscv64" }],
  [/^s390x$/, { architecture: "s390x" }],
  [/^(powerpc64le|ppc64le)$/, { architecture: "ppc64le" }],
];

/**
 * Read a target triple as OCI's platform: its CPU as an architecture (and an
 * arm variant), and its OS, which must be `linux`.
 */
export function ociPlatformOf(triple: string): IOciPlatform {
  const [cpu, , os] = triple.split("-");
  if (os !== "linux") {
    throw new FabrError(`'${triple}' is not a Linux platform, which is all an image can be built for`).withHelp(
      `set ${OCI_TARGET} to a Linux triple, as in 'x86_64-unknown-linux'`
    );
  }
  const found = ARCHITECTURES.find(([pattern]) => pattern.test(cpu ?? ""));
  if (found === undefined) {
    throw new FabrError(`'${cpu}' in '${triple}' is no CPU an image is built for`);
  }
  return { os, ...found[1] };
}

/** What a reference asks the registry for. */
interface IImageRequest {
  /** The repository at the registry (`library/node`). */
  readonly repository: string;
  /** The reference as written, under the repository's declared name. */
  readonly written: string;
  /** The platform the image is for: `OCI_TARGET`'s. */
  readonly wanted: IOciPlatform;
}

/**
 * A registry speaking the OCI distribution API (`@docker`). A name in it is an
 * image's name and its tag or digest (`node:22-bookworm-slim`,
 * `node:sha256:<hex>`), and what follows selects among the image's files
 * (`node:22:usr/local/bin/node`). An image's name alone is a namespace. Each
 * reference is looked up on its own, nothing selected among versions: the
 * image for `OCI_TARGET`'s platform, its layers fetched only when its files
 * are wanted.
 */
export class OciRepository implements Namespace, TargetSource, RepositoryWriter {
  /** Each image fetched this run, by registry, repository and digest. */
  private readonly images = new MemoryCache<string, ImageFileSet>();

  constructor(
    private readonly context: TargetContext,
    private readonly registry: Registry,
    /** The namespace a single-segment name is in (`library` on Docker Hub), where the registry has one. */
    private readonly defaultNamespace?: string,
    /** The name the registry's login is stored under, where it is not the host of its URL (`login_url`). */
    private readonly loginUrl?: string,
    /** Whether a push from CI attaches a signed provenance statement where it applies. */
    private readonly provenance = true,
    /** The Sigstore instance provenance statements are signed with. */
    private readonly sigstore: ISigstoreInstance = PUBLIC_SIGSTORE
  ) {}

  public getPrefixMatches(name: Name): INamespaceMatch[] {
    const written = name.toDisplayString();
    const base = name.withoutMarker();
    const literal = base.getLiteralPrefix();
    if (literal === "" && base.isSimpleName()) {
      return [matchAt(name, 0, new IncompleteRef(this, ""), "an image")];
    }
    const { name: image, version, rest } = splitImageReference(literal, written);
    if (version === undefined) {
      if (!base.isSimpleName()) {
        throw new FabrError(`'${written}' does not name its image literally`).withHelp(
          "an image is named as it is, without a pattern"
        );
      }
      return [matchAt(name, literal.length, new IncompleteRef(this, image), "an image")];
    }
    return [matchAt(name, rest === undefined ? literal.length : rest.at - 1, this.imageRef(image, version), "an image")];
  }

  /** @return the reference to the image `image` at the tag or digest `version`, named `<image>:<version>`. */
  private imageRef(image: string, version: string): TargetRef {
    return new TargetRef(this, `${image}:${version}`);
  }

  /** Refuse to take children: an image's tags are named one at a time ({@link list} lists them), and the registry lists no images. */
  public children(within: string): Computable<Map<string, Reference>> {
    return this.list(within).then(() => {
      throw new FabrError(`'${this.context.name}:${within}' names no tag`).withHelp(
        `name one tag, as in '${this.context.name}:${within}:<tag>'; 'fabr ls ${this.context.name}:${within}' lists them`
      );
    });
  }

  /** List the tags of the image `within` names; the registry's every image cannot be listed. */
  public list(within: string): Computable<string[]> {
    if (within === "") {
      return Computable.reject(
        new FabrError(`${this.context.name} cannot list every image it holds`).withHelp(
          `name an image to list its tags, as in '${this.context.name}:node'`
        )
      );
    }
    return this.registry.tags(this.repositoryOf(within)).then(tags => {
      if (tags === undefined) {
        throw new FabrError(`${shownUrl(this.registry.url)} has no image ${within}`);
      }
      return [...tags].sort(compareText);
    });
  }

  /** Vend the publish coordinate `name` names: an image's name and the tag it is published under. */
  public getPublishRef(name: Name): RepositoryPublishRef {
    const written = name.toDisplayString();
    const { name: image, version, rest } = splitImageReference(name.getLiteralPrefix(), written);
    if (!name.isSimpleName() || version === undefined || isDigest(version) || rest !== undefined) {
      throw new FabrError(`'${written}' is no image and tag to publish to`).withHelp(
        "name the image and the tag it is published under, as in 'myorg/app:1.4'"
      );
    }
    return new PackagePublishRef(this, { name: image, version });
  }

  /** Package a member's image for this registry, named as it is published here (see {@link packageImage}). */
  public package(member: PublishMember): Computable<PublishableFileSet> {
    const { name, version } = packageCoordinateOf(member.destination);
    return packageImage(this.context, member, `${this.publishedName(name)}:${version}`);
  }

  /**
   * Push a packaged image under its tag (see {@link pushImage}), with a signed
   * provenance statement where this repository's `provenance` is not `off` and
   * one applies (see {@link signImageProvenance}). Where the image is pushed
   * with one, the task's end is annotated `provenance`.
   */
  public publish(artifact: PublishableFileSet, report: ITaskReport): Computable<PublishStatus> {
    const name = artifact.destination.name;
    let attested = false;
    return pushImage(this.context, this.registry, artifact, this.repositoryOf(name), manifest =>
      this.provenance
        ? signImageProvenance(this.context, this.publishedName(name), manifest, this.sigstore).then(attestation => {
            attested = attestation !== undefined;
            return attestation;
          })
        : Computable.resolve(undefined)
    ).then(status => {
      if (attested && status === "published") {
        report.annotate("provenance");
      }
      return status;
    });
  }

  /** Get the node of the image the target `name` (`<image>:<version>`) names, made the first time it is asked for. */
  public resolvedTarget(name: string): Computable<ResolvedNode> {
    return this.context.resolvedTarget(`${this.context.name}:${name}`, () => {
      const { name: image, version } = splitImageReference(name, name);
      return this.image(image, version!);
    });
  }

  /**
   * Make the node of the image `image` at `version` for `OCI_TARGET`'s
   * platform: a package named as written, at the digest of the platform's
   * manifest, which its tag resolves to here. Its config and layers are
   * fetched only when its files are wanted, once a run. Under `run` it is
   * the image as a program ({@link underOperation}).
   */
  private image(image: string, version: string): Computable<ResolvedNode> {
    return this.context.getGlobalString(OCI_TARGET).then(triple => {
      const request: IImageRequest = {
        repository: this.repositoryOf(image),
        written: `${this.context.name}:${image}:${version}`,
        wanted: ociPlatformOf(triple.toUnmaskedString()),
      };
      return this.manifestFor(request, version).then(manifest => {
        const origin: IImageOrigin = {
          kind: OCI_IMAGE_PROVENANCE,
          image: request.written,
          digest: manifest.digest,
          platform: platformText(request.wanted),
        };
        const key = secure`${this.registry.url} ${request.repository}@${manifest.digest}`.toUnmaskedString();
        const pull = (): Computable<ImageFileSet> => this.images.getOrCreate(key, () => this.pulled(request, manifest, image, origin));
        return this.underOperation(new ResolvedNode({ key, files: pull }, image, manifest.digest, [], origin));
      });
    });
  }

  /** Resolve what the image `node` is under this instance's operation: under `run`, a
   *  program the container engine runs (see {@link imageRunnable}); under any
   *  other, itself. */
  private underOperation(node: ResolvedNode): Computable<ResolvedNode> {
    if (this.context.operation !== "run") {
      return Computable.resolve(node);
    }
    const program = (): Computable<RunnableFileSet> => node.content.files().then(pulled => this.makeRunnable(pulled as ImageFileSet));
    return Computable.resolve(
      new ResolvedNode({ key: `runnable ${node.content.key}`, files: program }, node.packageName, node.version, [], node.origin)
    );
  }

  /** Make an image this repository pulled a program the container engine runs (see {@link imageRunnable}). */
  private makeRunnable(pkg: ImageFileSet): Computable<RunnableFileSet> {
    return this.context
      .getGlobalRunnable("CONTAINER_ENGINE")
      .then(engine => imageRunnable(pkg, pkg.packageName, engine, this.context));
  }

  /** Find the manifest of the image `request` asks for: the one `version` names, or, where that is an index, the one in it for the platform. */
  private manifestFor({ repository, written, wanted }: IImageRequest, version: string): Computable<IDigested<IImageManifest>> {
    return this.registry.manifest(repository, version).then(served => {
      if (served === undefined) {
        throw new FabrError(`${shownUrl(this.registry.url)} has no image ${written}`);
      }
      const { document } = served;
      if (document.kind === "manifest") {
        return { ...served, document };
      }
      const entry = selectManifest(document.manifests, wanted);
      if (entry === undefined) {
        const has = indexPlatforms(document.manifests).join(", ");
        throw new FabrError(`${written} has no image for ${platformText(wanted)}`).withHelp(
          has === "" ? "the image names no platform" : `it has images for ${has}; set ${OCI_TARGET} to one of them`
        );
      }
      return this.registry.manifest(repository, entry.digest).then(chosen => {
        const found = chosen === undefined ? undefined : imageManifestOf(chosen);
        if (found === undefined) {
          throw new FabrError(`${shownUrl(this.registry.url)} has no image manifest ${entry.digest} for ${written}`);
        }
        return found;
      });
    });
  }

  /** Fetch the config and layers of the image `manifest` is, as `request` asked for it. */
  private pulled(
    { repository, written, wanted }: IImageRequest,
    { document: manifest, digest }: IDigested<IImageManifest>,
    name: string,
    origin: IImageOrigin
  ): Computable<ImageFileSet> {
    return this.registry.config(repository, manifest.config).then(config => {
      if (!platformMatches(config.platform, wanted)) {
        throw new FabrError(`${written} is an image for ${platformText(config.platform)}, not ${platformText(wanted)}`).withHelp(
          `set ${OCI_TARGET} to its platform, or name an image for ${platformText(wanted)}`
        );
      }
      if (config.diffIds.length !== manifest.layers.length) {
        throw new FabrError(`${written}'s config names ${config.diffIds.length} layers, its manifest ${manifest.layers.length}`);
      }
      return Computable.forAll(
        manifest.layers.map((layer, index) =>
          this.registry.layer(repository, layer, config.diffIds[index]).then((stored): ILayerRecord => ({
            ...stored,
            published: {
              digest: layer.digest,
              mediaType: layer.mediaType,
              size: layer.size,
              registry: this.registry.url.toUnmaskedString(),
              repository,
              ...(this.loginUrl === undefined ? {} : { loginUrl: this.loginUrl }),
            },
          }))
        ),
        (...layers: ILayerRecord[]) => ImageFileSet.of(config, layers, name, digest, origin)
      );
    });
  }

  /** @return the name an image is published as here, `host/repository`. */
  private publishedName(image: string): string {
    const host = new URL(this.registry.url.toUnmaskedString()).host;
    return `${host}/${this.repositoryOf(image)}`;
  }

  /** @return the repository an image's name is in at the registry: a single-segment name's in the default namespace. */
  private repositoryOf(image: string): string {
    return this.defaultNamespace !== undefined && !image.includes("/") ? `${this.defaultNamespace}/${image}` : image;
  }
}

/**
 * Make the repository an `oci_repository` declaration declares, or a namespace
 * makes with `url` and `credential`: the declaration's `url` over the one
 * given, and a `credential` in place of signing in with the auth files' (see
 * {@link authFileSignIn}). Throws where `provenance` is neither `on` nor `off`.
 */
function createRepository(context: TargetContext, url?: SecureString, credential?: Credential): Computable<Namespace> {
  return Computable.forAll(
    [
      context.getProperty("url"),
      context.getProperty("default_namespace"),
      context.getProperty("login_url"),
      context.getString("provenance"),
    ],
    (
      declared: Property | undefined,
      defaultNamespace: Property | undefined,
      loginUrl: Property | undefined,
      provenanceSetting: SecureString | undefined
    ) => {
      const provenance = provenanceSetting?.toUnmaskedString();
      const written = declared?.toString() ?? url;
      if (written === undefined) {
        throw new FabrError("Missing required property url");
      }
      if (provenance !== undefined && provenance !== "on" && provenance !== "off") {
        throw new FabrError(`invalid provenance value '${provenance}' (expected "on" or "off")`);
      }
      const base = urlRoot(written);
      const login = loginUrl?.toString().toUnmaskedString();
      const signIn = registrySignIn(context, base, login, credential);
      return new OciRepository(
        context,
        new Registry(context, base, signIn),
        defaultNamespace?.toString().toUnmaskedString(),
        credential === undefined ? login : undefined,
        provenance !== "off"
      );
    }
  );
}

/**
 * Make what signs in the requests to the registry at `base`: `credential`, or
 * the auth files' login for `loginUrl`, applied to the registry's own origin
 * only; a request to any other origin (a blob or upload elsewhere) is sent
 * without it.
 */
export function registrySignIn(context: TargetContext, base: SecureString, loginUrl?: string, credential?: Credential): Credential {
  return onlyTo(new URL(base.toUnmaskedString()).origin, credential ?? authFileSignIn(context, base, loginUrl));
}

/** The implementation CONTAINER.fabr's `repository` declaration names. */
export default { provider: createRepository } satisfies RepositoryImplementation;
