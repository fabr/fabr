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

import { Computable } from "./Computable";
import { toError } from "./Errors";
import { FileSet } from "./FileSet";
import type { FileSetRef } from "./FileSetRef";
import { ProjectedPackage, ResolvedNode } from "./PackageFileSet";
import { chainSteps, IProvenanceStep, referenceStep } from "./Provenance";
import { NO_REFERENCE_FIELDS, Reference, ReferenceFields } from "./Reference";
import { isNamespace, SourceRef } from "./Namespace";
import { renamedAndProjected, renamedAs, ResolvableRef } from "./ResolvableRef";
import type { ResolutionContext } from "../resolver/Types";

/**
 * What a target is before it is built, as a source: its node, or a projection
 * pending over it.
 */
export type Unbuilt = ResolvedNode | ProjectedPackage;

/** What a {@link TargetRef} resolves against: a configuration, which keeps
 * each of its targets resolved by name, or a repository answering with
 * targets, which makes and keeps their nodes. */
export interface TargetSource {
  /** Get the node of the target `name`, resolved. */
  resolvedTarget(name: string): Computable<ResolvedNode>;
}

/** @return true if `source` is a {@link TargetSource}, otherwise false. */
export function isTargetSource(source: unknown): source is TargetSource {
  return typeof (source as Partial<TargetSource>).resolvedTarget === "function";
}

/**
 * A reference to a target, by its name in its {@link TargetSource}: the
 * configuration that resolves it, or the repository that answered with it.
 * It is data until asked for the target's node ({@link nodes}) or its build
 * ({@link materialize}), each with what was written on the reference applied.
 */
export class TargetRef extends Reference {
  private materialized?: Computable<Array<SourceRef | FileSetRef>>;
  private asNodes?: Computable<Unbuilt[]>;

  constructor(
    /** What resolves the target: the configuration, or the repository that answered with it. */
    public readonly source: TargetSource,
    /** The target's name in its source: a declared target's, or its name within the repository. */
    public readonly name: string,
    fields: ReferenceFields = NO_REFERENCE_FIELDS,
    /** The written name of the repository it was reached through, for display only. */
    public readonly repositoryName?: string
  ) {
    super(fields);
  }

  /** Resolve the target, with nothing written on this reference applied. */
  public resolveTarget(): Computable<ResolvedNode> {
    return this.answering(this.source.resolvedTarget(this.name));
  }

  /** Get the target as its node, with what was written on this reference
   * applied: resolved, not built. A failure to resolve it is this
   * reference's. */
  public nodes(): Computable<Unbuilt[]> {
    return (this.asNodes ??= Computable.detached(() =>
      answeredBy(this.resolveTarget(), this.steps).then(target => [this.applyToNode(target)])
    ));
  }

  /** Build the target and return its result, with what was written on this
   * reference applied, its projections by `context`'s `project`. Built on
   * first demand, once. A failure to resolve or build it is this
   * reference's. */
  public materialize(context: Pick<ResolutionContext, "project">): Computable<Array<SourceRef | FileSetRef>> {
    return (this.materialized ??= Computable.detached(() =>
      answeredBy(
        this.resolveTarget().then(target => {
          const named = target.materialize().then(sources => sources.map(source => this.applyToBuilt(source)));
          const projected = this.projections.reduce(
            (result, projection) =>
              result.then(sources => context.project(sources, projection, projection.miss) as Array<SourceRef | FileSetRef>),
            named
          );
          return this.answering(projected, target);
        }),
        this.steps
      )
    ));
  }

  /** @return `result` (the target's node, or, given the node as `node`, what
   * it builds or its files), with a failure attributed to this reference
   * where the target is a repository's: its source is a namespace and, where
   * `node` is given, the node is not built in the project (`content.builds`
   * unset). A target built in the project reports its own failures. */
  private answering<T>(result: Computable<T>, node?: ResolvedNode): Computable<T> {
    return isNamespace(this.source) && node?.content.builds === undefined
      ? result.catch((err: Error): never => {
          throw this.attributed(err);
        })
      : result;
  }

  protected withFields(fields: ReferenceFields): this {
    return new TargetRef(this.source, this.name, fields, this.repositoryName) as this;
  }

  /** @return a copy carrying the written repository name `repositoryName`, or
   * this reference itself where it has one already and `replacing` is false,
   * or where its source is a configuration rather than a namespace. */
  public override withRepositoryName(repositoryName: string, replacing = true): this {
    return (!replacing && this.repositoryName !== undefined) || !isNamespace(this.source)
      ? this
      : (new TargetRef(this.source, this.name, this.fields, repositoryName) as this);
  }

  /** @return the reference as a message names it. */
  public toString(): string {
    const named = this.repositoryName === undefined ? this.name : `${this.repositoryName}:${this.name}`;
    return this.renameTo === undefined ? named : `${named} -> ${this.renameTo}`;
  }

  /** Stamp the reference's steps on one source of what the target built, and
   * apply its rename. */
  private applyToBuilt(source: SourceRef | FileSetRef): SourceRef | FileSetRef {
    const { renameTo, steps } = this;
    const stepped =
      source instanceof FileSet || source instanceof ResolvableRef || source instanceof TargetRef
        ? steps.reduce<SourceRef | FileSetRef>(
            (stepped, step) => (stepped as FileSet | ResolvableRef | TargetRef).withStep(step),
            source
          )
        : source;
    return renameTo === undefined ? stepped : renamedAs(stepped, renameTo, this.toString());
  }

  /** Apply what was written to the target's node. */
  private applyToNode(node: ResolvedNode): Unbuilt {
    const { steps } = this;
    const origin = chainSteps(steps, node.origin);
    const stamped = origin === undefined ? node : node.withOrigin(origin);
    const answered =
      steps.length === 0 && (!isNamespace(this.source) || stamped.content.builds !== undefined)
        ? stamped
        : stamped.withContent({
            ...stamped.content,
            files: () => answeredBy(this.answering(stamped.content.files(), stamped), steps),
          });
    const miss = this.projections[this.projections.length - 1]?.miss;
    return renamedAndProjected(answered, { renameTo: this.renameTo, projections: this.projections, miss }, this.toString()) as Unbuilt;
  }
}

/**
 * Report a failure of `result` as the failure of each reference `steps`
 * record, innermost first, and label each for a cycle through it.
 */
function answeredBy<T>(result: Computable<T>, steps: ReadonlyArray<IProvenanceStep>): Computable<T> {
  return steps.reduce((answered, step) => {
    const handling = referenceStep(step);
    return handling === undefined
      ? answered
      : answered
          .catch((err: Error): never => {
            throw handling.failure(step, err);
          })
          .labelled(handling.label(step));
  }, result);
}

/** Replace each target reference among `sources` with what `open` gives for
 * it, and each target reference in that with what `open` gives in turn. */
function opened(
  sources: ReadonlyArray<SourceRef | FileSetRef>,
  open: (ref: TargetRef) => Computable<Array<SourceRef | FileSetRef>>
): Computable<Array<SourceRef | FileSetRef>> {
  if (!sources.some(source => source instanceof TargetRef)) {
    return Computable.resolve([...sources]);
  }
  return Computable.forAll(
    sources.map(source =>
      source instanceof TargetRef ? open(source).then(inner => opened(inner, open)) : Computable.resolve([source])
    ),
    (...lists: Array<SourceRef | FileSetRef>[]) => lists.flat()
  );
}

/** @return the reference where `sources` is exactly one reference to a whole
 * target, otherwise undefined. */
export function soleWholeTarget(sources: ReadonlyArray<SourceRef>): TargetRef | undefined {
  const [only, ...others] = sources;
  return others.length === 0 && only instanceof TargetRef && only.whole ? only : undefined;
}

/** Build every target reference among `sources` and replace it with the
 * target's result, each projected by `context`'s `project`. */
export function materializeTargets(
  context: Pick<ResolutionContext, "project">,
  sources: ReadonlyArray<SourceRef | FileSetRef>
): Computable<Array<SourceRef | FileSetRef>> {
  return opened(sources, ref => ref.materialize(context));
}

/** Build every target reference among `sources` as {@link materializeTargets}
 * does, except that a target failing to build is left out: return what the
 * others built, with the error of each that failed. */
export function materializeEachTarget(
  context: Pick<ResolutionContext, "project">,
  sources: ReadonlyArray<SourceRef | FileSetRef>
): Computable<{ sources: Array<SourceRef | FileSetRef>; failures: Error[] }> {
  if (!sources.some(source => source instanceof TargetRef)) {
    return Computable.resolve({ sources: [...sources], failures: [] });
  }
  return Computable.forAll(
    sources.map(source =>
      source instanceof TargetRef
        ? source.materialize(context).then(
            inner => materializeEachTarget(context, inner),
            err => ({ sources: [], failures: [toError(err)] })
          )
        : Computable.resolve({ sources: [source], failures: [] })
    ),
    (...parts: { sources: Array<SourceRef | FileSetRef>; failures: Error[] }[]) => ({
      sources: parts.flatMap(part => part.sources),
      failures: parts.flatMap(part => part.failures),
    })
  );
}

/**
 * TEST SUPPORT. Make the member a stand-in for a target context needs to keep
 * each target's node by name, made once, as a configuration does
 * (`TargetContext.resolvedTarget`).
 */
export function holdsNodes(): { resolvedTarget(name: string, make: () => Computable<ResolvedNode>): Computable<ResolvedNode> } {
  const held = new Map<string, Computable<ResolvedNode>>();
  return {
    resolvedTarget: (name, make) => {
      let node = held.get(name);
      if (node === undefined) {
        node = Computable.resolve(undefined).then(() => make());
        held.set(name, node);
      }
      return node;
    },
  };
}
