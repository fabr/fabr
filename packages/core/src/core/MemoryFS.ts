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

import { Computable } from "./Computable";
import { hashString } from "./FSWrapper";
import { DEFAULT_FILE_MODE, IFile } from "./FileSet";
import { sniffMime } from "../support/Mime";
import type { IOutputHandle } from "../support/Execute";
import { Writable } from "stream";

/** A file whose content is held in memory. */
export class MemoryFile implements IFile {
  private content: Buffer;
  public hash: string;
  public readonly mime: string;

  /** Make a file of `buffer`'s bytes, with permission bits `mode` (a
   * non-executable regular file unless given). */
  constructor(
    buffer: Buffer,
    public mode: number = DEFAULT_FILE_MODE
  ) {
    this.content = buffer;
    this.hash = hashString(buffer);
    this.mime = sniffMime(buffer);
  }

  public static from(content: string, encoding: BufferEncoding = "utf8"): MemoryFile {
    return new MemoryFile(Buffer.from(content, encoding));
  }

  public readString(encoding: BufferEncoding = "utf8"): Computable<string> {
    return Computable.resolve(this.content.toString(encoding));
  }
  public getDisplayName(): string {
    /* Conflict diagnostics name a file by this where it has no provenance. */
    return "<generated file>";
  }
  public isSameFile(file: IFile): boolean {
    return file instanceof MemoryFile && file.content === this.content;
  }

  public getAbsPath(): undefined {
    return undefined;
  }

  public getBuffer(start = 0, length?: number): Computable<Buffer> {
    return Computable.resolve(this.content.subarray(start, length === undefined ? undefined : start + length));
  }
}

/** An in-memory output for an archive being unpacked (see `unpackStream`): entries land as MemoryFiles. */
export class MemoryOutput implements IOutputHandle {
  private readonly chunks: Buffer[] = [];

  public readonly stream = new Writable({
    write: (chunk: Buffer, _encoding: BufferEncoding, done: () => void): void => {
      this.chunks.push(Buffer.from(chunk));
      done();
    },
  });

  public finalize(_name: string, mode?: number): Computable<IFile> {
    return Computable.resolve(new MemoryFile(Buffer.concat(this.chunks), mode));
  }

  public discard(): Computable<void> {
    this.chunks.length = 0;
    return Computable.resolve(undefined);
  }
}
