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

import SPDX_LICENSE_IDS from "spdx-license-ids/index.json";
import SPDX_DEPRECATED_IDS from "spdx-license-ids/deprecated.json";
import { Computable } from "./core/Computable";
import { hasOwnRequirements, Package, ResolvedNode, isBuild } from "./core/PackageFileSet";
import { ILicense, IVersionMetadata } from "./core/RepositoryReader";
import { ResolvedRequirements } from "./context/index";
import {
  ChosenVersion,
  chosenVersionOf,
  getFixes,
  nameEdges,
  namedPackages,
  ResolvedName,
  walkedEdges,
  WalkedEdge,
  walkReadingFiles,
} from "./Fabr";
import { compareText } from "./support/Functional";
import { ExpectedDigest } from "./support/Integrity";

/*
 * The software bill of materials behind `fabr sbom`, as CycloneDX
 * (https://cyclonedx.org, version 1.6), without its rendering: a driver
 * resolves the name and passes it to {@link sbom}. Nothing is built, and
 * nothing fetched but each reader's version metadata.
 */

/** A CycloneDX licence entry: one licence, or an SPDX licence expression. */
export interface ICycloneDxLicense {
  license?: { id?: string; name?: string; url?: string };
  expression?: string;
}

export interface ICycloneDxHash {
  alg: string;
  /** The digest, in hex. */
  content: string;
}

export interface ICycloneDxComponent {
  type: "application" | "library";
  "bom-ref": string;
  /** The namespace the name is in, as the ecosystem spells it: a Maven group, an npm scope. */
  group?: string;
  name: string;
  version?: string;
  purl?: string;
  licenses?: ICycloneDxLicense[];
  hashes?: ICycloneDxHash[];
  /** What the component is made from: the package it changes, and the change. */
  pedigree?: { ancestors: Array<Omit<ICycloneDxComponent, "bom-ref">>; patches: ICycloneDxPatch[] };
}

/** A change to an ancestor, with the issues it resolves: here, the advisories
 * a target declares its build fixes. */
export interface ICycloneDxPatch {
  type: "unofficial";
  resolves?: Array<{ type: "security"; id: string }>;
}

export interface ICycloneDxDependency {
  ref: string;
  dependsOn: string[];
}

export interface ICycloneDxBom {
  bomFormat: "CycloneDX";
  specVersion: "1.6";
  version: 1;
  metadata: {
    tools: { components: ICycloneDxComponent[] };
    /** What the document describes; none where it covers several names. */
    component?: ICycloneDxComponent;
  };
  components: ICycloneDxComponent[];
  dependencies: ICycloneDxDependency[];
}

/** The licence ids of the SPDX licence list, which CycloneDX validates a licence's `id` against. */
const SPDX_IDS = new Set([...SPDX_LICENSE_IDS, ...SPDX_DEPRECATED_IDS]);
const SPDX_OPERATOR = /\s(AND|OR|WITH)\s|[()]/;

/** Convert a licence as a package declares it to CycloneDX's: an expression
 * where it combines several, an SPDX id where it is one of the SPDX licence
 * list's, a name otherwise. */
export function cycloneDxLicense({ text, url }: ILicense): ICycloneDxLicense {
  if (SPDX_OPERATOR.test(text)) {
    return { expression: text };
  }
  return { license: { ...(SPDX_IDS.has(text) ? { id: text } : { name: text }), ...(url === undefined ? {} : { url }) } };
}

/** The names CycloneDX gives the digest algorithms repositories publish. */
const HASH_ALGORITHMS = new Map([
  ["sha1", "SHA-1"],
  ["sha256", "SHA-256"],
  ["sha384", "SHA-384"],
  ["sha512", "SHA-512"],
]);

/** Convert a digest to CycloneDX's, in hex; none for an algorithm it does not name. */
export function cycloneDxHash(digest: ExpectedDigest): ICycloneDxHash | undefined {
  const alg = HASH_ALGORITHMS.get(digest.algorithm.toLowerCase());
  if (alg === undefined) {
    return undefined;
  }
  return {
    alg,
    content: digest.encoding === "hex" ? digest.value.toLowerCase() : Buffer.from(digest.value, "base64").toString("hex"),
  };
}

/**
 * Split a purl into the group and name CycloneDX gives a component: its
 * namespace, decoded, and its name, decoded. A purl with no namespace gives
 * the name alone.
 */
export function cycloneDxNaming(purl: string): { group?: string; name: string } {
  const path = purl.substring("pkg:".length, purl.lastIndexOf("@"));
  const parts = path.split("/").slice(1).map(decodeURIComponent);
  const name = parts[parts.length - 1];
  return parts.length > 1 ? { group: parts.slice(0, -1).join("/"), name } : { name };
}

/** @return the bom-ref of `pkg` in the document: its purl where it is a
 * version a resolution chose and not a build, else its name and version, a
 * build's with its configuration where that is not the ambient one. */
function referenceOf(pkg: Package): string {
  const built = isBuild(pkg);
  const purl = built ? undefined : chosenVersionOf(pkg)?.purl;
  if (purl !== undefined) {
    return purl;
  }
  const configuration = isBuild(pkg) && pkg.content.configuration ? `<${pkg.content.configuration}>` : "";
  return `${pkg.packageName}${configuration}${pkg.version === undefined ? "" : `@${pkg.version}`}`;
}

/** Make the pedigree of a component built from the chosen version `from` by
 * a change that fixes the advisories `fixes`. */
function pedigreeOf(from: ChosenVersion, fixes: ReadonlyArray<string>): NonNullable<ICycloneDxComponent["pedigree"]> {
  /* Give the ancestor no bom-ref: the package may be a component of the
   * document too, and a bom-ref must be unique. */
  const ancestor: Omit<ICycloneDxComponent, "bom-ref"> = {
    type: "library",
    ...cycloneDxNaming(from.purl),
    version: from.version,
    purl: from.purl,
  };
  const patch: ICycloneDxPatch = {
    type: "unofficial",
    ...(fixes.length === 0 ? {} : { resolves: fixes.map(id => ({ type: "security" as const, id })) }),
  };
  return { ancestors: [ancestor], patches: [patch] };
}

/**
 * Make the CycloneDX bill of materials of what `names` resolve to.
 *
 * Where there is one name resolving to one thing, the component described
 * (`metadata.component`) is one of:
 * - one target, an `application`, whose dependencies are the packages among
 *   everything its rule requires;
 * - a declaration's requirements (a catalog's), described by the name as
 *   written, whose dependencies are the packages among them;
 * - one package, a `library`, whose dependencies are its own.
 *
 * Otherwise no component is described: each target or package the names
 * resolve to is one of `components` (a target an `application`) with those
 * dependencies, and a declaration's requirements are components with nothing
 * in the document depending on them.
 *
 * Every other package reached is listed once in `components`, sorted by its
 * `bom-ref`: its purl where it is a version a reader chose, otherwise its
 * name, a build's configuration where it is not the ambient one, and its
 * version (`app<BUILD_TYPE=release>@1.0.0`).
 * Each is walked through what it passes on, and a target read for its files
 * (a program a `container_image` holds) through everything it requires.
 * A version a reader chose carries the licences and digests its reader's
 * version metadata gives, and a target built from a version a resolution chose
 * ({@link chosenVersionOf}) a `pedigree` naming that version and the
 * advisories its build fixes. `dependencies` gives each component's direct
 * dependencies.
 * The document has no timestamp or serial number; `tool.version` is the
 * version of fabr that wrote it.
 *
 * Throws a FabrError where a name resolves to nothing or to something that is
 * not a package; rejects where a reader fails to give its version metadata.
 */
export function sbom(names: ReadonlyArray<ResolvedName>, tool: { version: string }): Computable<ICycloneDxBom> {
  const named = names.flatMap(({ title, resolved }): Array<{ title: string; resolved: ResolvedRequirements; pkg?: Package }> => {
    const pkgs = namedPackages({ title, resolved });
    return pkgs === undefined ? [{ title, resolved }] : pkgs.map(pkg => ({ title, resolved, pkg }));
  });
  /* Where the names resolve to one thing, it is the component described. */
  const [single] = named.length === 1 ? named : [];
  const singleRef = single === undefined ? undefined : single.pkg === undefined ? single.title : referenceOf(single.pkg);
  const bill = walkReadingFiles(readFor => {
    /* Every package reached, by its bom-ref, with the bom-refs of the packages it depends on. */
    const reached = new Map<string, { pkg: Package; dependsOn: Set<string> }>();
    const walk = (edges: ReadonlyArray<WalkedEdge>): string[] =>
      edges.flatMap(({ edge: { package: pkg }, whole }) => {
        if (pkg === undefined) {
          return [];
        }
        const ref = referenceOf(pkg);
        if (!reached.has(ref) && ref !== singleRef) {
          const entry = { pkg, dependsOn: new Set<string>() };
          reached.set(ref, entry);
          walk(walkedEdges(pkg, whole, readFor)).forEach(dep => entry.dependsOn.add(dep));
        }
        return [ref];
      });
    /* Each package named is put in place before any is walked, so that it is
     * walked as named, through everything a target requires, however another
     * reaches it. */
    for (const { pkg } of named) {
      if (pkg !== undefined && single === undefined && !reached.has(referenceOf(pkg))) {
        reached.set(referenceOf(pkg), { pkg, dependsOn: new Set() });
      }
    }
    const dependsOn = named.map(({ resolved, pkg }) =>
      walk(pkg === undefined ? nameEdges(resolved, readFor) : walkedEdges(pkg, hasOwnRequirements(pkg), readFor))
    );
    if (single === undefined) {
      named.forEach(({ pkg }, at) => {
        if (pkg !== undefined) {
          dependsOn[at].forEach(dep => reached.get(referenceOf(pkg))!.dependsOn.add(dep));
        }
      });
    }
    return { reached, rootDependsOn: new Set(dependsOn[0]) };
  });
  const document = (
    reached: ReadonlyMap<string, { pkg: Package; dependsOn: Set<string> }>,
    rootDependsOn: ReadonlySet<string>
  ): Computable<ICycloneDxBom> => {
    const entries = [...reached].sort(([a], [b]) => compareText(a, b));
    const applications = new Set(named.flatMap(({ pkg }) => (hasOwnRequirements(pkg) ? [referenceOf(pkg)] : [])));
    /* The version metadata of the reader that chose `pkg`'s selection; none
     * for a variant (whose metadata is its package's) or for a package built
     * from the version. */
    const metadata = (pkg: Package | undefined): Computable<IVersionMetadata | undefined> => {
      const selection = pkg instanceof ResolvedNode && pkg.content.builds === undefined ? pkg.content.selection : undefined;
      if (selection === undefined || selection.variant !== undefined || pkg?.version === undefined) {
        return Computable.resolve(undefined);
      }
      const reader = selection.source;
      return reader.getVersionMetadata?.(selection.name, reader.format.parseVersion(pkg.version)) ?? Computable.resolve(undefined);
    };
    return Computable.forAll(
      [metadata(single?.pkg), ...entries.map(([, { pkg }]) => metadata(pkg))],
      (...published: Array<IVersionMetadata | undefined>) => {
        const component = (
          ref: string,
          pkg: Package,
          meta: IVersionMetadata | undefined,
          type: "application" | "library"
        ): ICycloneDxComponent => {
          const hashes = (meta?.hashes ?? []).flatMap(digest => {
            const hash = cycloneDxHash(digest);
            return hash === undefined ? [] : [hash];
          });
          const built = isBuild(pkg);
          const made = built ? chosenVersionOf(pkg) : undefined;
          return {
            type,
            "bom-ref": ref,
            ...(ref.startsWith("pkg:") ? cycloneDxNaming(ref) : { name: pkg.packageName }),
            ...(pkg.version === undefined ? {} : { version: pkg.version }),
            ...(ref.startsWith("pkg:") ? { purl: ref } : {}),
            ...(meta === undefined || meta.licenses.length === 0 ? {} : { licenses: meta.licenses.map(cycloneDxLicense) }),
            ...(hashes.length === 0 ? {} : { hashes }),
            ...(made === undefined ? {} : { pedigree: pedigreeOf(made, getFixes(pkg)) }),
          };
        };
        const [singleMeta, ...rest] = published;
        const described =
          single === undefined || singleRef === undefined
            ? undefined
            : single.pkg === undefined
              ? { type: "application" as const, "bom-ref": singleRef, name: single.title }
              : component(singleRef, single.pkg, singleMeta, hasOwnRequirements(single.pkg) ? "application" : "library");
        return {
          bomFormat: "CycloneDX",
          specVersion: "1.6",
          version: 1,
          metadata: {
            tools: { components: [{ type: "application", "bom-ref": "fabr", name: "fabr", version: tool.version }] },
            ...(described === undefined ? {} : { component: described }),
          },
          components: entries.map(([ref, { pkg }], at) =>
            component(ref, pkg, rest[at], applications.has(ref) ? "application" : "library")
          ),
          dependencies: [
            ...(singleRef === undefined ? [] : [{ ref: singleRef, dependsOn: [...rootDependsOn].sort(compareText) }]),
            ...entries.map(([ref, { dependsOn }]) => ({ ref, dependsOn: [...dependsOn].sort(compareText) })),
          ],
        };
      }
    );
  };
  return bill.then(({ reached, rootDependsOn }) => document(reached, rootDependsOn));
}
