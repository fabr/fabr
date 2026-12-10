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
import { FabrError } from "../core/Errors";
import { DefaultNamespace } from "../core/DefaultNamespace";
import { Name } from "../core/Name";
import type { Namespace } from "../core/Namespace";
import { NamespaceRef } from "../core/NamespaceRef";
import type { Reference } from "../core/Reference";
import { ResolvedNode } from "../core/PackageFileSet";
import type { VariantSelection } from "../core/RepositoryWriter";
import { soleWholeTarget, TargetRef, TargetSource } from "../core/TargetRef";
import { TargetContext } from "../context/index";
import { declPosn, INameValue, IPropertyDecl, isNameValue } from "../model/AST";
import { Constraints, TARGET } from "../model/Constraints";
import { NameResolutionError } from "../model/Errors";
import { compareText } from "../support/Functional";
import { tripleAdmits } from "../support/Platform";
import { RepositoryImplementation } from "./Types";

/**
 * The `variants` repository type: a set of variants of one package, each a
 * `name = reference;` property naming the build it is in a configuration of
 * its own (`mytool-linux-x64 = mytool-bin<TARGET=x86_64-unknown-linux-gnu>;`).
 * The set is a namespace whose targets are its variants ({@link VariantSet}).
 */
export default {
  provider(context: TargetContext): Computable<Namespace> {
    return context
      .getWildcardProperties(undefined, true)
      .then(props => variantsOf(context, props))
      .then(variants => new VariantSet(context, variants));
  },
} satisfies RepositoryImplementation;

/** One variant of a set: its declaration, and what selects it ({@link VariantSelection}), each value and pattern substituted. */
export interface Variant extends VariantSelection {
  readonly decl: IPropertyDecl;
}

/**
 * Read each variant a set declares, by name, each value its reference sets
 * substituted as the reference's configuration is made. Rejects where a
 * variant's value is not one reference.
 */
function variantsOf(
  context: TargetContext,
  props: ReadonlyArray<{ key: Name; decl: IPropertyDecl }>
): Computable<Map<string, Variant>> {
  const written: Array<{ name: string; decl: IPropertyDecl; value: INameValue }> = [];
  for (const { key, decl } of props) {
    const name = key.toBaseString();
    const [value, ...others] = decl.values;
    if (value === undefined || others.length > 0 || !isNameValue(value)) {
      throw new NameResolutionError(key, declPosn(decl), undefined, `variant '${name}' of ${context.name} must be one reference`);
    }
    if (name === context.name) {
      throw new NameResolutionError(key, declPosn(decl), undefined, `a variant of ${context.name} cannot be named as the set is`);
    }
    if (written.some(other => other.name === name)) {
      throw new NameResolutionError(key, declPosn(decl), undefined, `${context.name} declares the variant '${name}' twice`).withHelp(
        "a guard selects among variants: give each declaration a name of its own"
      );
    }
    written.push({ name, decl, value });
  }
  /* Each `<k=v>` of `name`, substituted as the declaration's file reads it:
   * a value as its text, a pattern as the glob a guard is matched with. */
  const substituted = (value: INameValue, name: Name, pattern: boolean): Computable<Array<readonly [string, string]>> =>
    Computable.forAll(
      name.getConstraints().map(([key, set]) =>
        context.ownConfiguration
          .inFile(value.source.file)
          .substituteName({ ...value, value: set })
          .then(text => [key, pattern ? text.toGlobString() : text.toBaseString()] as const)
      ),
      (...pairs: Array<readonly [string, string]>) => pairs
    );
  return Computable.forAll(
    written.map(({ decl, value }) =>
      Computable.forAll(
        [substituted(value, value.value, false), substituted(value, decl.name, true)] as const,
        (configuration, guard) => ({
          configuration,
          guard,
        })
      )
    ),
    (...read: Array<{ configuration: Array<readonly [string, string]>; guard: Array<readonly [string, string]> }>) =>
      new Map(
        written
          .map(({ name, decl }, index): [string, Variant] => [
            name,
            { decl, configuration: read[index].configuration, ...(read[index].guard.length > 0 ? { guard: read[index].guard } : {}) },
          ])
          .sort(([a], [b]) => compareText(a, b))
      )
  );
}

/**
 * A variant set as a namespace: its targets are its variants, each the node of
 * the build its reference names, named as the variant is
 * (`mytool-native:mytool-linux-x64`). The set's name alone is the variant
 * whose configuration matches the one the set is looked up in
 * ({@link rootTarget}).
 */
export class VariantSet extends DefaultNamespace implements TargetSource {
  public readonly rootTarget: TargetRef;

  constructor(
    /** The set's declaration's context, in the configuration this instance was made in. */
    private readonly context: TargetContext,
    /** Each variant, by name, in code-unit order. */
    public readonly variants: ReadonlyMap<string, Variant>
  ) {
    super();
    this.rootTarget = new TargetRef(this, context.name);
  }

  /** The set's name, as its declaration names it. */
  public get name(): string {
    return this.context.name;
  }

  /** Look up the variant `name`, or undefined where the set has none. */
  protected lookup(name: string): TargetRef | undefined {
    return this.variants.has(name) ? this.variantRef(name) : undefined;
  }

  /** Get the variants' names, in code-unit order. */
  protected override getNames(): string[] {
    return [...this.variants.keys()];
  }

  /** Make the error for a name that is no variant, listing the variants. */
  protected override unknownName(name: Name): Error {
    return new FabrError(`${this.context.name} has no variant '${name.toDisplayString()}'`).withHelp(
      `its variants are ${this.getNames().join(", ")}`
    );
  }

  /** @return the reference to the variant `name`. */
  public variantRef(name: string): TargetRef {
    return new TargetRef(this, name, undefined, this.context.name);
  }

  /**
   * Get the node of the variant `name`: the node of the build its reference
   * names, named as the variant is; or, for the set's own name, the variant
   * matching this configuration ({@link matching}). Made once per name.
   * Rejects where `name` is neither, its reference names no one whole target,
   * or no one variant matches.
   */
  public resolvedTarget(name: string): Computable<ResolvedNode> {
    if (name === this.context.name) {
      return this.matching().then(variant => this.resolvedTarget(variant));
    }
    return this.context.resolvedTarget(`${this.context.name}:${name}`, () => {
      const variant = this.variants.get(name);
      if (variant === undefined) {
        return Computable.reject(this.unknownName(Name.fromLiteral(name)));
      }
      /* Read from its own declaration: the property's reader would judge the
       * guard on its name, which is a selection, not whether it exists. */
      const sources = this.context.ownConfiguration
        .inFile(variant.decl.source.file)
        .lookupFileProperty(variant.decl, this.context.getDeclaredContext().target);
      return Computable.forAll([this.checkGuard(name, variant), sources] as const, (_checked, sources) => {
        const target = soleWholeTarget(sources);
        if (target === undefined) {
          throw new NameResolutionError(
            variant.decl.name,
            declPosn(variant.decl),
            undefined,
            `variant '${name}' of ${this.context.name} must name one whole target`
          );
        }
        return target
          .withRenameTo(name)
          .nodes()
          .then(nodes => {
            const [node, ...others] = nodes;
            if (!(node instanceof ResolvedNode) || others.length > 0) {
              throw new FabrError(`internal: variant '${name}' of ${this.context.name} resolved to no one node`);
            }
            return node;
          });
      });
    });
  }

  /**
   * Get the name of the variant this configuration selects: the one whose
   * guard admits it, as a declaration's guard is judged; or, for a variant
   * with no guard, whose reference sets, for every property it sets, the
   * value this configuration has, or for `TARGET` a platform a build for it
   * runs on ({@link tripleAdmits}). Rejects where none or several are selected.
   */
  private matching(): Computable<string> {
    const variants = [...this.variants];
    const keys = [...new Set(variants.flatMap(([, variant]) => (variant.guard ?? variant.configuration).map(([key]) => key)))].sort(
      compareText
    );
    return Computable.forAll(
      [
        Computable.forAll(
          keys.map(key => this.context.getGlobalString(key)),
          (...values) => new Map(keys.map((key, index) => [key, values[index].toUnmaskedString()]))
        ),
        Computable.forAll(
          variants.map(([, variant]) =>
            variant.guard === undefined
              ? Computable.resolve<boolean | undefined>(undefined)
              : this.context.ownConfiguration.inFile(variant.decl.source.file).guardAdmits(variant.decl.name.getConstraints())
          ),
          (...guarded: Array<boolean | undefined>) => guarded
        ),
      ] as const,
      (here, guarded) => {
        const admits = (key: string, value: string): boolean => {
          const mine = here.get(key)!;
          return key === TARGET ? tripleAdmits(value, mine) : value === mine;
        };
        const matched = variants
          .filter(([, variant], index) => guarded[index] ?? variant.configuration.every(([key, value]) => admits(key, value)))
          .map(([name]) => name);
        const shown = keys.map(key => `${key}=${here.get(key)}`).join(", ");
        if (matched.length === 1) {
          return matched[0];
        } else if (matched.length === 0) {
          throw new FabrError(`${this.context.name} has no variant for ${shown}`).withHelp(
            `its variants are ${this.getNames().join(", ")}`
          );
        }
        throw new FabrError(
          `${this.context.name} has several variants for ${shown}: ${matched.sort(compareText).join(", ")}`
        ).withHelp("give each variant a guard no other's overlaps");
      }
    );
  }

  /**
   * Check that the guard on `variant` admits the configuration its reference
   * builds it in: a variant no dependent of its own build's configuration could
   * select is refused. Rejects naming the guard where it does not.
   */
  private checkGuard(name: string, variant: Variant): Computable<void> {
    if (variant.guard === undefined) {
      return Computable.resolve(undefined);
    }
    return this.context.ownConfiguration
      .getContextWithOverrides(Constraints.of(Object.fromEntries(variant.configuration)))
      .inFile(variant.decl.source.file)
      .guardAdmits(variant.decl.name.getConstraints())
      .then(admitted => {
        if (!admitted) {
          const guard = variant.guard!.map(([key, pattern]) => `${key}=${pattern}`).join(", ");
          throw new NameResolutionError(
            variant.decl.name,
            declPosn(variant.decl),
            undefined,
            `variant '${name}' of ${this.context.name} is guarded by <${guard}>, which does not admit the configuration it is built in`
          );
        }
      });
  }
}

/**
 * @return the variant set `reference` names whole: its root target or the
 * namespace itself, selecting none of its files; undefined where it names
 * anything else, one variant of a set included.
 */
export function variantSetOf(reference: Reference | undefined): VariantSet | undefined {
  if (reference === undefined || !reference.whole) {
    return undefined;
  }
  return reference instanceof TargetRef && reference.source instanceof VariantSet && reference.name === reference.source.name
    ? reference.source
    : reference instanceof NamespaceRef && reference.namespace instanceof VariantSet
      ? reference.namespace
      : undefined;
}

/**
 * Get the names of the variants of the set `reference` names whole
 * ({@link variantSetOf}), in code-unit order; or undefined where it names none.
 */
export function variantsNamedBy(reference: Reference | undefined): string[] | undefined {
  const set = variantSetOf(reference);
  return set === undefined ? undefined : [...set.variants.keys()];
}
