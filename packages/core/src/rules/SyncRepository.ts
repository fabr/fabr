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

import { Computable } from "../core/Computable";
import { FabrError, NoEntryError, cacheDamageIn, helpOf, toError } from "../core/Errors";
import { FileSet } from "../core/FileSet";
import { Name, NAME_COMPONENT_SEPARATOR } from "../core/Name";
import type { Namespace } from "../core/Namespace";
import { DefaultNamespace } from "../core/DefaultNamespace";
import { SourceRef } from "../core/Namespace";
import { childPath, refuseNamespaces } from "../core/NamespaceRef";
import { PackageFileSet, ResolvedNode } from "../core/PackageFileSet";
import { PublishableFileSet } from "../core/PublishableFileSet";
import {
  PackagePublishRef,
  PublishedVariantSet,
  PublishStatus,
  RepositoryPublishRef,
  RepositoryWriter,
} from "../core/RepositoryWriter";
import { Reference } from "../core/Reference";
import { refuseSecrets } from "../core/SecretFile";
import { soleWholeTarget, TargetRef, TargetSource } from "../core/TargetRef";
import { RequiredSources, TargetContext, Unmaterialized } from "../context/index";
import { SyncSources } from "../context/Collection";
import { getConfigurationKey } from "../context/ResolvedTarget";
import { BUILD_OPERATION, BUILD_OVERRIDE, Constraints, DOC_OPERATION, FILES_OPERATION, SOURCES_OPERATION } from "../model/Constraints";
import { declPosn, IPropertyDecl } from "../model/AST";
import { DependencyFailedError, NameResolutionError } from "../model/Errors";
import { ITaskReport } from "../support/Execute";
import { compareText } from "../support/Functional";
import { RepositoryImplementation } from "./Types";
import { VariantSet, variantSetOf } from "./VariantsRepository";

/**
 * The `sync` repository type: a release, each member a `coordinate = content`
 * property publishing its content at a destination. The release is a
 * namespace whose targets are its members ({@link SyncRepository}).
 */
export default {
  /* Each member's content is a requirement keyed by {@link Member.content},
   * built under `build` whatever the sync is resolved under (an attachment's
   * under its own operation), read for publishing (SyncSources: a package keeps
   * the requirements its build bound, nothing is resolved here), and
   * materialized only for the members that are built. */
  requirements(context: TargetContext) {
    return members(context).then(table => ({
      build: new Map(
        [...table.values()].map((member): [string, Computable<SyncSources>] => [
          member.content,
          member.variant !== undefined
            ? Computable.resolve(new SyncSources([member.variant.set.variantRef(member.variant.name)]))
            : context
                .getFileProperty(
                  contentKey(member.decl),
                  member.operation === undefined ? BUILD_OVERRIDE : Constraints.of({ [BUILD_OPERATION]: member.operation })
                )
                .then(sources => new SyncSources(sources)),
        ])
      ),
    }));
  },
  provider(
    context: TargetContext,
    _url: unknown,
    _credential: unknown,
    requirements: Unmaterialized<Record<string, RequiredSources>>
  ): Computable<Namespace> {
    return members(context).then(table => new SyncRepository(context, table, requirements));
  },
  build(repository: Namespace): Computable<PublishableFileSet[]> {
    return (repository as SyncRepository).packagedMembers();
  },
} satisfies RepositoryImplementation;

/** One member of a release. */
interface Member {
  /** The publish reference the member's coordinate vends: its destination and validated name. */
  readonly assigned: RepositoryPublishRef;
  /** The member's property decl, which declares its content: an attachment's
   *  is the declared member's it is published beside. */
  readonly decl: IPropertyDecl;
  /** The key of the requirement its content is read as. */
  readonly content: string;
  /** The operation an attachment's content is built under; undefined for a declared member, built under `build`. */
  readonly operation?: string;
  /** The target the member's content names, where its content is a reference to one whole target and no more; a variant's, the variant as its set names it (`<set>:<variant>`). */
  readonly target?: string;
  /** The variant set and the variant of it the member publishes, where its declared content is a variant set. */
  readonly variant?: { readonly set: VariantSet; readonly name: string };
}

/**
 * Order a release's carriers so each comes after every carrier that provides a
 * token it depends on (`provides`/`dependsOn`, tokens the destination chooses:
 * npm's are package names), across all destinations, so a consumer installing
 * mid-release finds every dependency published. A dependant follows every
 * carrier providing its token (a package at two major versions, or at two
 * repositories). A dependency cycle is broken where the walk meets it, not
 * reported. Carriers otherwise keep their order.
 */
export function publishOrder(carriers: ReadonlyArray<PublishableFileSet>): PublishableFileSet[] {
  const byToken = new Map<string, PublishableFileSet[]>();
  for (const carrier of carriers) {
    if (carrier.provides !== undefined) {
      byToken.set(carrier.provides, [...(byToken.get(carrier.provides) ?? []), carrier]);
    }
  }
  const ordered: PublishableFileSet[] = [];
  const done = new Set<PublishableFileSet>();
  const active = new Set<PublishableFileSet>();
  const visit = (carrier: PublishableFileSet): void => {
    if (done.has(carrier) || active.has(carrier)) {
      return;
    }
    active.add(carrier);
    for (const dep of carrier.dependsOn) {
      for (const depCarrier of byToken.get(dep) ?? []) {
        visit(depCarrier);
      }
    }
    active.delete(carrier);
    done.add(carrier);
    ordered.push(carrier);
  };
  carriers.forEach(visit);
  return ordered;
}

/**
 * Group a release's carriers, in {@link publishOrder}, into the batches they
 * are uploaded in: one for each destination that uploads a whole release at
 * once ({@link RepositoryWriter.publishBatch}), holding its carriers in their
 * order, and one for each other carrier. Batches are ordered so each comes
 * after every batch providing a token one of its carriers depends on, a cycle
 * broken where the walk meets it; they otherwise keep the order of their
 * first carriers.
 */
export function publishBatches(carriers: ReadonlyArray<PublishableFileSet>): PublishableFileSet[][] {
  const byWriter = new Map<RepositoryWriter, PublishableFileSet[]>();
  const batches: PublishableFileSet[][] = [];
  for (const carrier of publishOrder(carriers)) {
    const writer = carrier.destination.source;
    let batch = writer.publishBatch === undefined ? undefined : byWriter.get(writer);
    if (batch === undefined) {
      batch = [];
      batches.push(batch);
      if (writer.publishBatch !== undefined) {
        byWriter.set(writer, batch);
      }
    }
    batch.push(carrier);
  }
  const providers = new Map<string, PublishableFileSet[][]>();
  for (const batch of batches) {
    for (const carrier of batch) {
      if (carrier.provides !== undefined) {
        providers.set(carrier.provides, [...(providers.get(carrier.provides) ?? []), batch]);
      }
    }
  }
  const ordered: PublishableFileSet[][] = [];
  const done = new Set<PublishableFileSet[]>();
  const active = new Set<PublishableFileSet[]>();
  const visit = (batch: PublishableFileSet[]): void => {
    if (done.has(batch) || active.has(batch)) {
      return;
    }
    active.add(batch);
    for (const dep of batch.flatMap(carrier => carrier.dependsOn)) {
      for (const provider of providers.get(dep) ?? []) {
        if (provider !== batch) {
          visit(provider);
        }
      }
    }
    active.delete(batch);
    done.add(batch);
    ordered.push(batch);
  };
  batches.forEach(visit);
  return ordered;
}

/**
 * @return the name a batch is shown under: its last carrier's destination, and
 * how many more coordinates it holds. Carriers at one coordinate (a Maven
 * artifact and the jars published beside it) count as one.
 */
export function batchName(batch: readonly PublishableFileSet[]): string {
  const last = batch[batch.length - 1].destination;
  const coordinates = new Set(
    batch.map(({ destination }) =>
      destination instanceof PackagePublishRef ? `${destination.name}:${destination.version}` : destination.name
    )
  );
  return coordinates.size === 1 ? last.toString() : `${last.toString()} and ${coordinates.size - 1} more`;
}

/**
 * Upload one of {@link publishBatches}' batches through its destination: with
 * `publishBatch` where the destination has it, else its one carrier with
 * `publish`. Returns each carrier's status, parallel to `batch`.
 */
export function publishBatchTo(batch: readonly PublishableFileSet[], report: ITaskReport): Computable<PublishStatus[]> {
  const writer = batch[0].destination.source;
  return writer.publishBatch !== undefined
    ? writer.publishBatch(batch, report)
    : writer.publish(batch[0], report).then(status => [status]);
}

/** The operations a release has members under: packaged under `build`, and read for their files. */
const SYNC_OPERATIONS = new Set(["build", FILES_OPERATION, DOC_OPERATION, SOURCES_OPERATION]);

/**
 * A release as a namespace: its targets are its members, each named by its
 * coordinate as written (`@npm:x:1.0.0`, `@aws:s3:site:v3/`), whose build is
 * the member's carrier, the artifact as uploaded (a {@link
 * PublishableFileSet}). A member is packaged when it is built, by its
 * destination alone, given every coordinate of the release.
 */
export class SyncRepository extends DefaultNamespace implements TargetSource {
  constructor(
    private readonly context: TargetContext,
    /** Each member, by coordinate, in declaration order. */
    private readonly table: Map<string, Member>,
    /** The members' content by {@link Member.content}, each materialized when first asked for. */
    private readonly content: Unmaterialized<Record<string, RequiredSources>>
  ) {
    super();
    /* The declaration, which packages every member, under `build` alone. */
    this.rootTarget = context.operation === "build" ? new TargetRef(context.ownConfiguration, context.name) : undefined;
  }

  public readonly rootTarget: TargetRef | undefined;

  /**
   * Look up the member whose coordinate is `name` (a directory's coordinate
   * with or without its `/`, its levels written with `:` or `/`), or
   * undefined where none is. A release's members are packaged under `build`
   * and read for their files (`files`, `doc`, `sources`); under any other
   * operation it has none: no entry in this configuration.
   */
  protected lookup(name: string): TargetRef | undefined {
    if (!SYNC_OPERATIONS.has(this.context.operation)) {
      throw new NoEntryError(new FabrError(`${this.context.name} has no members under '${this.context.operation}'`));
    }
    const path = childPath(name);
    const coordinate = [...this.table.keys()].find(key => childPath(key) === path);
    return coordinate === undefined ? undefined : this.memberRef(coordinate);
  }

  /** Get the release's members' coordinates, in declaration order; none under an operation it has no members under. */
  protected override getNames(): string[] {
    return SYNC_OPERATIONS.has(this.context.operation) ? [...this.table.keys()] : [];
  }

  /** Make the error for a name that reaches no member, listing the members. */
  protected override unknownName(name: Name): Error {
    const declared = [...this.table.keys()].sort();
    return new FabrError(`${this.context.name} has no member matching '${name.toDisplayString()}'`).withHelp(
      declared.length > 0 ? `it declares: ${declared.join(", ")}` : "it declares no members"
    );
  }

  /** Get the node of the member at `coordinate`, made once: its build is the member's carrier. */
  public resolvedTarget(coordinate: string): Computable<ResolvedNode> {
    return this.context.resolvedTarget(`${this.context.name}:${coordinate}`, () => {
      const member = this.table.get(coordinate);
      if (member === undefined) {
        return Computable.reject(new FabrError(`internal: ${this.context.name} has no member '${coordinate}'`));
      }
      let carrier: Computable<PublishableFileSet> | undefined;
      const configuration = getConfigurationKey(this.context);
      return Computable.resolve(
        new ResolvedNode(
          {
            key: `sync ${this.context.name}:${coordinate} ${configuration}`,
            plain: true,
            files: () => (carrier ??= this.packaged(coordinate)),
            /* What the member is made of, as the release resolved it: what a walk of a name reading the member follows. */
            requirements: this.content.resolved.only(member.content),
          },
          coordinate
        )
      );
    });
  }

  /** Package every member for publishing, each built as its node builds it, in coordinate order. */
  public packagedMembers(): Computable<PublishableFileSet[]> {
    return Computable.forAll(
      [...this.table.keys()]
        .sort(compareText)
        .map(coordinate => this.resolvedTarget(coordinate).then(node => node.content.files() as Computable<PublishableFileSet>)),
      (...each: PublishableFileSet[]) => each
    );
  }

  /** @return the reference to the member at `coordinate`. */
  private memberRef(coordinate: string): TargetRef {
    return new TargetRef(this, coordinate, undefined, this.context.name);
  }

  /**
   * Materialize the content of the member at `coordinate`, and package it by
   * its destination ({@link RepositoryWriter.package}), given every
   * coordinate of the whole release and the targets it publishes. Rejects
   * where its content is a namespace or holds a secret.
   */
  private packaged(coordinate: string): Computable<PublishableFileSet> {
    const member = this.table.get(coordinate)!;
    const release = [...this.table.values()].map(each => each.assigned);
    const content = this.content.materialize(member.content).then(sources => {
      const files = refuseNamespaces(sources);
      files.forEach(set => refuseSecrets(set, `published (sync member '${coordinate}')`));
      return files.length === 1 ? files[0] : FileSet.unionAll(...files);
    });
    return content.then(files => {
      const variantSets = requiredVariantSets(member, files);
      return member.assigned.source.package(
        {
          destination: member.assigned,
          content: files,
          ...(member.variant === undefined ? {} : { variant: member.variant.set.variants.get(member.variant.name)! }),
          ...(variantSets.length === 0 ? {} : { variantSets }),
        },
        release,
        this.publishedTargets()
      );
    });
  }

  /** @return the targets the whole release publishes: for each declared member that names one, or variant ({@link Member.target}), that target's name with the member's coordinate. */
  private publishedTargets(): Map<string, RepositoryPublishRef[]> {
    const targets = new Map<string, RepositoryPublishRef[]>();
    for (const { operation, target, assigned } of this.table.values()) {
      if (operation === undefined && target !== undefined) {
        targets.set(target, [...(targets.get(target) ?? []), assigned]);
      }
    }
    return targets;
  }
}

/**
 * Read the sync's members by coordinate, validating each
 * coordinate: those it declares, then the attachments their repositories
 * publish beside them ({@link attachmentsOf}).
 */
function members(context: TargetContext): Computable<Map<string, Member>> {
  return declaredMembers(context)
    .then(declared => attachmentsOf(context, declared))
    .then(table => {
      rejectShadowedMembers(context.name, table);
      return table;
    });
}

/**
 * Make the variant sets `member`, whose content is `content`, is given to
 * select among ({@link PublishMember.variantSets}): each its package's
 * dependencies name whole ({@link variantSetOf}), where its destination
 * publishes variant sets.
 */
function requiredVariantSets(member: Member, content: FileSet): PublishedVariantSet[] {
  if (member.assigned.source.variantRef === undefined || !(content instanceof PackageFileSet)) {
    return [];
  }
  return content.dependencies.flatMap(dependency => {
    const set = variantSetOf(dependency.reference);
    return set === undefined
      ? []
      : [
          {
            name: set.name,
            dependency,
            variants: [...set.variants].map(([name, variant]) => ({ ...variant, name })),
          },
        ];
  });
}

/** @return the variant set `sources` name whole, where they name one and nothing else. */
function soleVariantSet(sources: ReadonlyArray<SourceRef>): VariantSet | undefined {
  const [only, ...others] = sources;
  return others.length === 0 && only instanceof Reference ? variantSetOf(only) : undefined;
}

/**
 * Make the members `member`, whose content is the variant set `set`, publishes:
 * one per variant, at the coordinate its destination gives it
 * ({@link RepositoryWriter.variantRef}), each naming the variant as its target.
 * Throws where the destination publishes no variant set, or refuses the
 * coordinate or a variant's name.
 */
function variantMembers(member: Member, set: VariantSet): Array<[string, Member]> {
  const { assigned, decl } = member;
  const writer = assigned.source;
  if (writer.variantRef === undefined) {
    throw new NameResolutionError(decl.name, declPosn(decl), undefined, `'${assigned.toString()}' cannot publish a variant set`);
  }
  return [...set.variants.keys()].map((name): [string, Member] => {
    let variantAssigned: RepositoryPublishRef;
    try {
      variantAssigned = writer.variantRef!(assigned, set.name, name);
    } catch (err) {
      const error = toError(err);
      throw new NameResolutionError(decl.name, declPosn(decl), undefined, error.message).withHelp(helpOf(error));
    }
    return [
      variantAssigned.toString(),
      { assigned: variantAssigned, decl, content: `${member.content} ${name}`, target: `${set.name}:${name}`, variant: { set, name } },
    ];
  });
}

/**
 * Record on each of `declared` the target its content names ({@link
 * Member.target}), and add the attachments each member's repository publishes
 * beside it ({@link RepositoryWriter.attachments}): each where the member names
 * a target whose type has a rule for the attachment's operation, and no member
 * is laid out at its coordinate's path.
 */
function attachmentsOf(context: TargetContext, declared: Map<string, Member>): Computable<Map<string, Member>> {
  const entries = [...declared];
  return Computable.forAll(
    entries.map(([, member]) => context.getFileProperty(contentKey(member.decl), BUILD_OVERRIDE)),
    (...contents: SourceRef[][]) => {
      const table = new Map<string, Member>();
      entries.forEach(([coordinate, member], index) => {
        const set = soleVariantSet(contents[index]);
        const made: Array<[string, Member]> =
          set === undefined
            ? [[coordinate, { ...member, target: soleWholeTarget(contents[index])?.name }]]
            : variantMembers(member, set);
        for (const [key, each] of made) {
          /* A coordinate made earlier, by this entry or another, or one another entry declares. */
          const declaredThere = declared.get(key);
          const clash = table.get(key) ?? (set !== undefined && declaredThere !== member ? declaredThere : undefined);
          if (clash !== undefined) {
            throw new NameResolutionError(
              each.decl.name,
              declPosn(each.decl),
              undefined,
              `'${key}' is already published by this sync (declared as '${clash.decl.name.toDisplayString()}')`
            );
          }
          table.set(key, each);
        }
      });
      /* Each attachment a member's destination adds, with whether a rule builds the
       * member's target under the attachment's operation. An attachment's content is
       * read from its member's declaration, which for a variant is its set's, so
       * nothing is attached beside a variant. */
      const candidates = [...table.values()].flatMap(member =>
        member.target === undefined || member.variant !== undefined
          ? []
          : (member.assigned.source.attachments?.(member.assigned) ?? []).map(({ destination, operation }) => ({
              member,
              destination,
              operation,
              built: context.hasTargetRule(member.target!, operation),
            }))
      );
      return Computable.forAll(
        candidates.map(({ built }) => built),
        (...built: boolean[]) => {
          /* A member is laid out at its coordinate's path, so a declared member at the attachment's path is the attachment's place. */
          const paths = new Set([...table.keys()].map(childPath));
          candidates.forEach(({ member, destination, operation }, index) => {
            const coordinate = destination.toString();
            if (built[index] && !paths.has(childPath(coordinate))) {
              paths.add(childPath(coordinate));
              table.set(coordinate, {
                assigned: destination,
                decl: member.decl,
                content: `${member.content} ${operation}`,
                operation,
                target: member.target,
              });
            }
          });
          return table;
        }
      );
    }
  );
}

/** Read the members the sync declares by coordinate, validating each coordinate. */
function declaredMembers(context: TargetContext): Computable<Map<string, Member>> {
  return context.getWildcardProperties().then(props =>
    Computable.forAll(
      props.map(prop => validateMember(context, prop)),
      (...declared: Member[]) => declared
    ).then(declared => {
      const table = new Map<string, Member>();
      /* Each member by where its coordinate is laid out: a file and a directory at one path clash. */
      const laidOut = new Map<string, Member>();
      for (const member of declared) {
        const coordinate = member.assigned.toString();
        const clash = laidOut.get(childPath(coordinate));
        if (clash) {
          throw new NameResolutionError(
            member.decl.name,
            declPosn(member.decl),
            undefined,
            `'${member.assigned.toString()}' is already published by this sync (declared as '${clash.decl.name.toDisplayString()}')`
          );
        }
        table.set(coordinate, member);
        laidOut.set(childPath(coordinate), member);
      }
      return table;
    })
  );
}

/**
 * Throw where a member's coordinate is a prefix of another's by levels: with
 * both `@npm:x:1.0.0` and `@npm:x:1.0.0:extra` declared,
 * `release:@npm:x:1.0.0:extra` could name the deeper member or a projection
 * into the shorter one. A `fetch` table applies the same rule.
 */
function rejectShadowedMembers(declaredName: string, table: ReadonlyMap<string, Member>): void {
  const byPath = [...table.keys()]
    .map(coordinate => ({ coordinate, path: childPath(coordinate) }))
    .sort((a, b) => compareText(a.path, b.path));
  for (let i = 1; i < byPath.length; i++) {
    if (byPath[i].path.startsWith(byPath[i - 1].path + NAME_COMPONENT_SEPARATOR)) {
      const member = table.get(byPath[i].coordinate)!;
      throw new NameResolutionError(
        member.decl.name,
        declPosn(member.decl),
        undefined,
        `'${byPath[i].coordinate}' in ${declaredName} is nested under member '${byPath[i - 1].coordinate}': a reference to it would be ` +
          `ambiguous with a projection into the shorter coordinate`
      );
    }
  }
}

/**
 * Look up one member's coordinate as a publish reference: the repository is
 * looked up, and vends the reference, validating the address, or refuses.
 * Rejects with a {@link NameResolutionError} at the written coordinate where
 * the coordinate fails (no such repository, not a publish destination, a
 * malformed address); a repository's own failure (a DependencyFailedError) is
 * passed through as it is.
 */
function validateMember(context: TargetContext, prop: { key: Name; decl: IPropertyDecl }): Computable<Member> {
  return context
    .lookupPublishRef(prop.key)
    .then((assigned): Member => ({ assigned, decl: prop.decl, content: contentKey(prop.decl) }))
    .catch(err => {
      if (err instanceof DependencyFailedError || cacheDamageIn(err).length > 0) {
        throw err;
      }
      const error = toError(err);
      throw new NameResolutionError(prop.key, declPosn(prop.decl), undefined, error.message).withHelp(helpOf(error));
    });
}

/** @return the key of a member's content requirement: its coordinate as written, the property its content is read from. */
function contentKey(decl: IPropertyDecl): string {
  return decl.name.toBaseString();
}
