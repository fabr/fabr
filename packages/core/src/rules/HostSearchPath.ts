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
 * `host_searchpath`: the programs of the machine fabr runs on, used where they
 * lie. A reference names a program as a shell would run it: a command
 * searched for on PATH (`@host:clang`), or an absolute path. It resolves to
 * that program as a runnable whose one file is a {@link HostLink}: a key holds
 * the program's content hash, never its path.
 *
 * Only the program named is identified. What it runs in turn — a compiler's
 * assembler and linker, the headers and libraries it reads — is not, so a
 * change there alone is not seen.
 */

import * as path from "node:path";
import { Computable } from "../core/Computable";
import { FabrError, toError } from "../core/Errors";
import { EMPTY_FILESET, FileSet, FileSource, IFile } from "../core/FileSet";
import { Name } from "../core/Name";
import { IProvenanceStep, registerProvenanceDescriber, registerProvenanceRenderer } from "../core/Provenance";
import { Namespace } from "../core/Namespace";
import { ResolvedNode } from "../core/PackageFileSet";
import { TargetRef, TargetSource } from "../core/TargetRef";
import { RunnableFileSet } from "../core/RunnableFileSet";
import { HostLink } from "../core/SymlinkFile";
import { findExecutable } from "../support/Execute";
import type { TargetContext } from "../context/index";
import { RepositoryImplementation, RepositoryRegistration } from "./Types";

const HOST_PROGRAM_PROVENANCE = "host-program";

/** A program of the host, and where it was found. */
interface IHostProgramOrigin extends IProvenanceStep {
  kind: typeof HOST_PROGRAM_PROVENANCE;
  location: string;
}

registerProvenanceRenderer<IHostProgramOrigin>(HOST_PROGRAM_PROVENANCE, step => [
  { message: `found on this host, at ${step.location}` },
]);
registerProvenanceDescriber<IHostProgramOrigin>(HOST_PROGRAM_PROVENANCE, step => step.location);

/** The repository a `host_searchpath` declaration is. Each program is a
 * target of it, whose node is the program under `run`, and under any other
 * operation its one file: the link to it, named as the command. */
export class HostSearchPathRepository implements Namespace, TargetSource {
  constructor(
    private readonly context: TargetContext,
    /** The host's files by absolute path (the run's {@link ExecutionContext.hostFileSource}). */
    private readonly files: FileSource
  ) {}

  /** Vend the reference to the program `name` names: a command name, or an absolute path. */
  public lookup(name: Name): TargetRef {
    const command = name.toBaseString();
    if (name.getMarker() !== undefined) {
      throw new FabrError(
        `'${name.toDisplayString()}' names a program of this host, so an override marker means nothing on it`
      ).withHelp("write the reference without the marker");
    }
    /* On Windows a drive's `:` is part of an absolute path, and `\` separates its parts; any other `:` names no program. */
    const windows = process.platform === "win32";
    const drive = windows && /^[A-Za-z]:[\\/]/.test(command) ? 2 : 0;
    const isPath = command.includes("/") || (windows && command.includes("\\"));
    if (name.hasGlob() || command.length === 0 || command.includes(":", drive) || (isPath && !path.isAbsolute(command))) {
      throw new FabrError(`'${name.toDisplayString()}' is not the name of a program`).withHelp(
        "name a program as a shell runs it, as in '@host:clang', or by its absolute path"
      );
    }
    const ref = new TargetRef(this, command);
    const renameTo = name.getRenameTo()?.toUnmaskedString();
    return renameTo === undefined ? ref : ref.withRenameTo(renameTo);
  }

  /** Get the node of the program the target `name` is, found on the host the
   *  first time it is asked for ({@link underOperation}). Its build rejects
   *  where the program is not found. */
  public resolvedTarget(name: string): Computable<ResolvedNode> {
    return this.context.resolvedTarget(`${this.context.name}:${name}`, () =>
      this.link(name).then(files => {
        const key = `host ${commandOf(name)} ${files.getFile(commandOf(name))!.hash}`;
        const link = new ResolvedNode({ key, plain: true, files: () => Computable.resolve(files) }, name, undefined, [], files.origin);
        return this.underOperation(link);
      })
    );
  }

  /** Resolve what the link `node` is under this instance's operation: under
   *  `run`, the program, a runnable whose entry is the link and whose install
   *  is empty, as a program of the host is run where it lies; under any other,
   *  `node` itself. */
  private underOperation(node: ResolvedNode): Computable<ResolvedNode> {
    if (this.context.operation !== "run") {
      return Computable.resolve(node);
    }
    const program = (): Computable<RunnableFileSet> =>
      node.content
        .files()
        .then(
          link =>
            new RunnableFileSet(EMPTY_FILESET, [], undefined, "", link as FileSet, EMPTY_FILESET, "caller", undefined, node.origin)
        );
    return Computable.resolve(
      new ResolvedNode(
        { key: `${node.content.key} program`, plain: true, files: program },
        node.packageName,
        undefined,
        [],
        node.origin
      )
    );
  }

  /** Find the program `name` names: its one file, the link to it, named as the command. */
  private link(name: string): Computable<FileSet> {
    try {
      /* A name with a `/` is a path, used as it is; any other is searched for on PATH. */
      const found = findExecutable(name);
      return this.files.get(found).then(file => {
        if (file === undefined) {
          throw new FabrError(`'${name}' was found at ${found}, which is no longer there`);
        }
        const origin: IHostProgramOrigin = { kind: HOST_PROGRAM_PROVENANCE, location: found };
        return new FileSet(new Map<string, IFile>([[commandOf(name), new HostLink(file.hash, path.resolve(found))]]), origin);
      });
    } catch (err) {
      return Computable.reject(toError(err));
    }
  }
}

/** @return the command a program named `name` is run as: its name, or the last part of its path. */
function commandOf(name: string): string {
  return path.basename(name);
}

/** @return the registration of the `host_searchpath` repository type. */
function hostSearchPathRegistration(): RepositoryRegistration {
  return {
    type: "host_searchpath",
    provider: (context: TargetContext) => Computable.resolve(new HostSearchPathRepository(context, context.execution.hostFileSource)),
  };
}

/** The implementation STD.fabr's `repository` declaration names. */
export default { provider: hostSearchPathRegistration().provider } satisfies RepositoryImplementation;
