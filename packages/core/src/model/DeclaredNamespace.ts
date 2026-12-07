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

import { DeclKind, INamedDecl, IPropertyDecl, IPropertySchema, ITargetDecl, ITargetDefDecl } from "./AST";
import { NAME_COMPONENT_SEPARATOR, Name } from "../core/Name";
import { declaresTarget, isFlagDecl } from "./FlagDecl";
import type { IPrefixMatch } from "../core/Namespace";

/**
 * Every declaration of one property, in the two tiers a read consults: those
 * written ordinarily (`decls`), and those written `default` (`defaults`), read
 * only where no ordinary declaration's guard admits the configuration.
 */
export interface IPropertyEntry {
  kind: DeclKind.Property;
  decls: IPropertyDecl[];
  defaults: IPropertyDecl[];
  /** A `default` target of the same name, which answers wherever none of the
   *  property's declarations applies. */
  fallbackTarget?: ITargetDecl;
}

/** What a name in a namespace holds: a sub-namespace, a target, or the
 * {@link IPropertyEntry} collecting every declaration of one property. */
export type NamespaceEntry = NamespaceNode | ITargetDecl | IPropertyEntry;

/** What one namespace holds: {@link NamespaceBuilder} adds to it, and a {@link DeclaredNamespace} reads it. */
export interface NamespaceNode {
  self?: INamedDecl;
  /** The property of this namespace's own name, which answers names nothing
   * under it declares. */
  fallback?: IPropertyEntry;
  targetDefs: Map<string, ITargetDefDecl>;
  /** Each targetdef read here with the properties it inherits, made as it is
   * first read and cleared when a targetdef is added. */
  inheritedTargetDefs?: Map<string, ITargetDefDecl>;
  content: Map<string, NamespaceEntry>;
  /** The `default` targets, by name: one answers for its name where nothing
   *  in `content` does, and is a property's `fallbackTarget` where a property
   *  holds the name. */
  defaultTargets: Map<string, ITargetDecl>;
  /** The namespace reading this node, made the first time one is asked for. */
  view?: DeclaredNamespace;
}

/** Make a node holding nothing, for the namespace `self` declares, if any. */
export function newNamespaceNode(self?: INamedDecl): NamespaceNode {
  return { self, content: new Map(), defaultTargets: new Map(), targetDefs: new Map() };
}

/** @return true if `entry` is a sub-namespace rather than declarations, otherwise false. */
export function isNamespaceNode(entry: NamespaceEntry): entry is NamespaceNode {
  return !("kind" in entry);
}

/** What a name in a {@link DeclaredNamespace} names. */
type ContentType = DeclaredNamespace | ITargetDecl | IPropertyEntry;

/** The declaration a prefix of a name names, and what is left of the name. */
export interface IDeclaredMatch extends IPrefixMatch {
  /** The matched target, or the property's declarations. */
  decl: ITargetDecl | IPropertyEntry;
  /** Where the name is a namespace, which its fallback answers: that namespace. */
  namespace?: DeclaredNamespace;
}

/**
 * A read-only view of one namespace's declarations: targets, properties,
 * targetdefs and sub-namespaces. A name looked up here answers with the
 * declaration it names, the same in every configuration (what the declaration
 * resolves to is each configuration's). It reads its node live, so it sees
 * what is added later.
 */
export class DeclaredNamespace {
  /** Make the namespace reading `node`; use {@link of}, which keeps one per node. */
  constructor(private readonly node: NamespaceNode) {}

  /** @return the namespace reading `node`. */
  public static of(node: NamespaceNode): DeclaredNamespace {
    return (node.view ??= new DeclaredNamespace(node));
  }

  /** The property of this namespace's own name: it answers the namespace's
   *  name itself, and names under it that nothing declares (the rest of the
   *  name is then a projection into its value). */
  private get fallback(): IPropertyEntry | undefined {
    return this.node.fallback;
  }

  /** @return what `key` names here: what `content` holds, else a `default` target of the name. */
  private entry(key: string): ContentType | undefined {
    const found = this.node.content.get(key) ?? this.node.defaultTargets.get(key);
    return found !== undefined && isNamespaceNode(found) ? DeclaredNamespace.of(found) : found;
  }

  /** @return the targets declared here and the namespaces under this one, each by its name here, in declaration order. */
  public getChildren(): Array<[string, ITargetDecl | DeclaredNamespace]> {
    return this.entries().flatMap(([key, item]): Array<[string, ITargetDecl | DeclaredNamespace]> =>
      item instanceof DeclaredNamespace || declaresTarget(item) ? [[key, item as ITargetDecl | DeclaredNamespace]] : []
    );
  }

  /** @return every name here with what it names, those `content` holds first. */
  private entries(): Array<[string, ContentType]> {
    const keys = [...this.node.content.keys(), ...[...this.node.defaultTargets.keys()].filter(key => !this.node.content.has(key))];
    return keys.map((key): [string, ContentType] => [key, this.entry(key)!]);
  }

  /**
   * Look up the targetdef `name`, with every property of the targetdef it
   * extends: the inherited properties in the base's order, a redeclared one as
   * `name` declares it, then `name`'s own further properties. A base that is not
   * declared, or a chain of bases leading back to `name`, adds nothing (each
   * reported by {@link NamespaceBuilder.validate}).
   */
  public getTargetDef(name: string): ITargetDefDecl | undefined {
    return this.inheritedTargetDef(name, new Set());
  }

  /** Look up `name` as {@link getTargetDef} does; `visiting` holds the
   *  targetdefs whose bases are being read. */
  private inheritedTargetDef(name: string, visiting: Set<string>): ITargetDefDecl | undefined {
    const parts = name.split(NAME_COMPONENT_SEPARATOR);
    const targetName = parts.pop()!; /* Array must contain at least 1 element */
    const node = this.getNamespacePrefix(parts)?.node;
    const own = node?.targetDefs.get(targetName);
    if (own?.extends === undefined || visiting.has(name)) {
      return own;
    }
    const known = node!.inheritedTargetDefs?.get(targetName);
    if (known !== undefined) {
      return known;
    }
    visiting.add(name);
    const base = this.inheritedTargetDef(own.extends.name, visiting);
    visiting.delete(name);
    const inherited: ITargetDefDecl =
      base === undefined || base === own
        ? own
        : {
            ...own,
            properties: new Map([
              ...[...base.properties].map(([key, schema]): [string, IPropertySchema] => {
                const mine = own.properties.get(key);
                return [key, mine === undefined ? schema : { ...mine, docComment: mine.docComment ?? schema.docComment }];
              }),
              ...[...own.properties].filter(([key]) => !base.properties.has(key)),
            ]),
          };
    if (visiting.size === 0) {
      node!.inheritedTargetDefs = (node!.inheritedTargetDefs ?? new Map()).set(targetName, inherited);
    }
    return inherited;
  }

  /** @return the chain of targetdefs `name` extends, nearest first, beginning
   * with `name`'s own; ends where a base is not declared or one repeats. */
  public getTargetDefChain(name: string): ITargetDefDecl[] {
    const chain: ITargetDefDecl[] = [];
    for (let def = this.getTargetDef(name); def !== undefined && !chain.includes(def);) {
      chain.push(def);
      def = def.extends === undefined ? undefined : this.getTargetDef(def.extends.name);
    }
    return chain;
  }

  /** @return this namespace's own targetdefs with what they inherit, in
   *  declaration order; sub-namespaces' are not included. */
  public getTargetDefs(): ITargetDefDecl[] {
    return [...this.node.targetDefs.keys()].map(name => this.getTargetDef(name)!);
  }

  /** @return every target declared in this namespace and, recursively, its
   *  sub-namespaces, each with its qualified name (`ns/target`) under
   *  `prefix`. Repository declarations are included; flags are not. */
  public getTargets(prefix = ""): { name: string; decl: ITargetDecl }[] {
    return this.declarationsWritten(prefix).filter(({ decl }) => !isFlagDecl(decl));
  }

  /** @return every flag declared in this namespace and, recursively, its
   *  sub-namespaces, each with its qualified name under `prefix`. */
  public getFlags(prefix = ""): { name: string; decl: ITargetDecl }[] {
    return this.declarationsWritten(prefix).filter(({ decl }) => isFlagDecl(decl));
  }

  /** @return every declaration written as a target's here and, recursively,
   *  in sub-namespaces (targets and flags), each with its qualified name. */
  private declarationsWritten(prefix: string): { name: string; decl: ITargetDecl }[] {
    const result: { name: string; decl: ITargetDecl }[] = [];
    for (const [key, item] of this.entries()) {
      const qualified = prefix === "" ? key : prefix + NAME_COMPONENT_SEPARATOR + key;
      if (item instanceof DeclaredNamespace) {
        result.push(...item.declarationsWritten(qualified));
      } else if (item.kind === DeclKind.Target) {
        result.push({ name: qualified, decl: item });
      }
    }
    return result;
  }

  /** @return every property declared in this namespace and, recursively, its
   *  sub-namespaces, a namespace's own fallback included, each once with its
   *  qualified name under `prefix`, represented by its first ordinary
   *  declaration, else its first `default`. */
  public getProperties(prefix = ""): { name: string; decl: IPropertyDecl }[] {
    const result: { name: string; decl: IPropertyDecl }[] = [];
    /* One row per name, however many declarations it has. */
    const add = (name: string, entry: IPropertyEntry): void => {
      const first = entry.decls[0] ?? entry.defaults[0];
      if (first) {
        result.push({ name, decl: first });
      }
    };
    for (const [key, item] of this.entries()) {
      const qualified = prefix === "" ? key : prefix + NAME_COMPONENT_SEPARATOR + key;
      if (item instanceof DeclaredNamespace) {
        if (item.fallback !== undefined) {
          add(qualified, item.fallback);
        }
        result.push(...item.getProperties(qualified));
      } else if (item.kind === DeclKind.Property) {
        add(qualified, item);
      }
    }
    return result;
  }

  /**
   * Look up the target or property whose name is a prefix of `name`'s literal
   * prefix, its parts split at `:` and `/`. Where the walk reaches a namespace
   * with nothing declared for the next part, or the name ends at a namespace,
   * that namespace's fallback property answers. Undefined where `name` has no
   * literal prefix or nothing answers.
   */
  public getPrefixMatch(name: Name): IDeclaredMatch | undefined {
    const literalPrefix = name.getLiteralPathPrefix();
    if (literalPrefix === "") {
      return undefined;
    }
    const parts = literalPrefix.split(/[:/]/);
    let node: DeclaredNamespace = this;

    const matchAt = (decl: ITargetDecl | IPropertyEntry, count: number): IDeclaredMatch => {
      const matched = parts.slice(0, count).join(NAME_COMPONENT_SEPARATOR);
      const matchPrefix = literalPrefix.substring(0, matched.length + 1);
      const rest = name.substring(matched.length + 1);
      const colonIdx = matchPrefix.lastIndexOf(":");
      const retainedPrefix = colonIdx === -1 ? matchPrefix : matchPrefix.substring(colonIdx + 1);
      return { decl, name: matched, retainedPrefix, rest };
    };

    for (let idx = 0; idx < parts.length; idx++) {
      const next = node.entry(parts[idx]);
      if (next instanceof DeclaredNamespace) {
        node = next;
      } else if (next?.kind === DeclKind.Target || next?.kind === DeclKind.Property) {
        return matchAt(next, idx + 1);
      } else {
        /* Nothing declared here: the namespace's fallback answers, if any; where the literal ends at the namespace (a pattern follows), as the namespace. */
        if (next !== undefined || node.fallback === undefined) {
          return undefined;
        }
        return parts[idx] === "" ? { ...matchAt(node.fallback, idx), namespace: node } : matchAt(node.fallback, idx);
      }
    }
    /* The name IS a namespace: its fallback is what it names as a target. */
    return node.fallback !== undefined ? { ...matchAt(node.fallback, parts.length), namespace: node } : undefined;
  }

  /** @return the declaration named exactly `name` (a namespace's name giving
   *  its fallback), or undefined. */
  public getDecl(name: string): ITargetDecl | IPropertyEntry | undefined {
    const parts = name.split(NAME_COMPONENT_SEPARATOR);
    const targetName = parts.pop()!; /* Array must contain at least 1 element */
    const item = this.getNamespacePrefix(parts)?.entry(targetName);
    return item instanceof DeclaredNamespace ? item.fallback : item;
  }

  /** @return the namespace declared at `path` (its parts split at `:` and `/`), or undefined. */
  public getNamespace(path: string): DeclaredNamespace | undefined {
    return this.getNamespacePrefix(path.split(/[:/]/));
  }

  /** @return the namespace the path `parts` names, or undefined. */
  private getNamespacePrefix(parts: string[]): DeclaredNamespace | undefined {
    let ns: DeclaredNamespace = this;
    for (let idx = 0; idx < parts.length; ++idx) {
      const next = ns.entry(parts[idx]);
      if (!(next instanceof DeclaredNamespace)) {
        return undefined;
      }
      ns = next;
    }
    return ns;
  }
}
