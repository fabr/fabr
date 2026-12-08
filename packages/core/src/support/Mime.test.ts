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

import { expect } from "chai";
import {
  isArchiveMime,
  isNativeCodeMime,
  MIME_EXECUTABLE,
  MIME_GZIP,
  MIME_JAVA_CLASS,
  MIME_SHAREDLIB,
  MIME_TAR,
  MIME_UNKNOWN,
  MIME_XZ,
  MIME_ZIP,
  SNIFF_LENGTH,
  sniffMime,
} from "./Mime";

/** @return a 64-bit little-endian ELF header of `type`, with program headers of `phdrTypes` right after it. */
function elfHead(type: number, phdrTypes: number[] = []): Buffer {
  const head = Buffer.alloc(64 + 56 * phdrTypes.length);
  head.writeUInt32BE(0x7f454c46, 0);
  head[4] = 2;
  head[5] = 1;
  head.writeUInt16LE(type, 16);
  head.writeUInt32LE(64, 32);
  head.writeUInt16LE(56, 54);
  head.writeUInt16LE(phdrTypes.length, 56);
  phdrTypes.forEach((phdrType, i) => head.writeUInt32LE(phdrType, 64 + 56 * i));
  return head;
}

/** @return a 32-bit big-endian ELF header of `type`, with program headers of `phdrTypes` right after it. */
function elf32BigEndianHead(type: number, phdrTypes: number[] = []): Buffer {
  const head = Buffer.alloc(52 + 32 * phdrTypes.length);
  head.writeUInt32BE(0x7f454c46, 0);
  head[4] = 1;
  head[5] = 2;
  head.writeUInt16BE(type, 16);
  head.writeUInt32BE(52, 28);
  head.writeUInt16BE(32, 42);
  head.writeUInt16BE(phdrTypes.length, 44);
  phdrTypes.forEach((phdrType, i) => head.writeUInt32BE(phdrType, 52 + 32 * i));
  return head;
}

/** @return a PE image's leading bytes: the DOS header pointing at `pe`, and a COFF header with `characteristics`. */
function peHead(pe: number, characteristics: number): Buffer {
  const head = Buffer.alloc(pe + 24);
  head.write("MZ", 0, "ascii");
  head.writeUInt32LE(pe, 0x3c);
  head.write("PE\0\0", pe, "latin1");
  head.writeUInt16LE(characteristics, pe + 22);
  return head;
}

/** @return a 64-bit little-endian Mach-O header of `fileType`. */
function machoHead(fileType: number): Buffer {
  const head = Buffer.alloc(32);
  head.writeUInt32LE(0xfeedfacf, 0);
  head.writeUInt32LE(fileType, 12);
  return head;
}

/** @return a file beginning `cafebabe` then `next`, a class file's versions or a universal binary's slice count. */
function cafebabe(next: number): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(0xcafebabe, 0);
  head.writeUInt32BE(next, 4);
  return head;
}

describe("sniffMime", () => {
  it("classifies the archive magics", () => {
    expect(sniffMime(Buffer.from([0x1f, 0x8b, 0x08, 0x00]))).to.equal(MIME_GZIP);
    expect(sniffMime(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00]))).to.equal(MIME_ZIP);
    expect(sniffMime(Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]))).to.equal(MIME_XZ);
    const tarHead = Buffer.alloc(SNIFF_LENGTH);
    tarHead.write("ustar", 257, "ascii");
    expect(sniffMime(tarHead)).to.equal(MIME_TAR);
  });

  it("classifies everything else — including short and empty heads — as unknown", () => {
    expect(sniffMime(Buffer.from("plain text, nothing magic"))).to.equal(MIME_UNKNOWN);
    expect(sniffMime(Buffer.from([0x1f]))).to.equal(MIME_UNKNOWN);
    /* An xz magic is six bytes: a truncated one must not classify. */
    expect(sniffMime(Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a]))).to.equal(MIME_UNKNOWN);
    expect(sniffMime(Buffer.alloc(0))).to.equal(MIME_UNKNOWN);
  });

  it("classifies ELF programs and shared libraries", () => {
    expect(sniffMime(elfHead(2))).to.equal(MIME_EXECUTABLE);
    /* ET_DYN: a program where it names an interpreter, else a library. */
    expect(sniffMime(elfHead(3, [6, 3, 1]))).to.equal(MIME_EXECUTABLE);
    expect(sniffMime(elfHead(3, [6, 1]))).to.equal(MIME_SHAREDLIB);
    expect(sniffMime(elf32BigEndianHead(3, [3]))).to.equal(MIME_EXECUTABLE);
    expect(sniffMime(elf32BigEndianHead(3, [1]))).to.equal(MIME_SHAREDLIB);
    /* A relocatable object, and program headers beyond the head. */
    expect(sniffMime(elfHead(1))).to.equal(MIME_UNKNOWN);
    expect(sniffMime(elfHead(3, [1]).subarray(0, 100))).to.equal(MIME_UNKNOWN);
    /* Program headers past the first SNIFF_LENGTH bytes are not read, however much content is given. */
    expect(sniffMime(elfHead(3, new Array<number>(18).fill(1).concat([3])))).to.equal(MIME_UNKNOWN);
    /* A program header entry too small to hold its type is malformed, not read. */
    const malformed = elfHead(3);
    malformed.writeUInt32LE(60, 32);
    malformed.writeUInt16LE(0, 54);
    malformed.writeUInt16LE(1, 56);
    expect(sniffMime(malformed)).to.equal(MIME_UNKNOWN);
  });

  it("classifies PE images by their DLL flag, where the PE header lies within the head", () => {
    expect(sniffMime(peHead(0x80, 0x0022))).to.equal(MIME_EXECUTABLE);
    expect(sniffMime(peHead(0x118, 0x2022))).to.equal(MIME_SHAREDLIB);
    /* Not an executable image, a DOS program with no PE signature, and a header beyond the head. */
    expect(sniffMime(peHead(0x80, 0x2000))).to.equal(MIME_UNKNOWN);
    const dos = peHead(0x80, 0x0022);
    dos.write("NE", 0x80, "latin1");
    expect(sniffMime(dos)).to.equal(MIME_UNKNOWN);
    expect(sniffMime(peHead(SNIFF_LENGTH, 0x0022).subarray(0, SNIFF_LENGTH))).to.equal(MIME_UNKNOWN);
  });

  it("classifies Mach-O programs and libraries, in either byte order", () => {
    expect(sniffMime(machoHead(2))).to.equal(MIME_EXECUTABLE);
    expect(sniffMime(machoHead(6))).to.equal(MIME_SHAREDLIB);
    expect(sniffMime(machoHead(8))).to.equal(MIME_SHAREDLIB);
    expect(sniffMime(machoHead(1))).to.equal(MIME_UNKNOWN);
    const bigEndian = Buffer.alloc(32);
    bigEndian.writeUInt32BE(0xfeedface, 0);
    bigEndian.writeUInt32BE(2, 12);
    expect(sniffMime(bigEndian)).to.equal(MIME_EXECUTABLE);
  });

  it("tells a Java class file from a universal Mach-O file by what follows cafebabe", () => {
    expect(sniffMime(cafebabe(45))).to.equal(MIME_JAVA_CLASS);
    expect(sniffMime(cafebabe(65))).to.equal(MIME_JAVA_CLASS);
    expect(sniffMime(cafebabe(2))).to.equal(MIME_UNKNOWN);
  });

  it("isNativeCodeMime admits programs and shared libraries alone", () => {
    expect(isNativeCodeMime(MIME_EXECUTABLE)).to.equal(true);
    expect(isNativeCodeMime(MIME_SHAREDLIB)).to.equal(true);
    expect(isNativeCodeMime(MIME_JAVA_CLASS)).to.equal(false);
    expect(isNativeCodeMime(MIME_UNKNOWN)).to.equal(false);
  });

  it("isArchiveMime admits exactly the expandable types", () => {
    expect(isArchiveMime(MIME_GZIP)).to.equal(true);
    expect(isArchiveMime(MIME_TAR)).to.equal(true);
    expect(isArchiveMime(MIME_ZIP)).to.equal(true);
    expect(isArchiveMime(MIME_XZ)).to.equal(true);
    expect(isArchiveMime(MIME_UNKNOWN)).to.equal(false);
    expect(isArchiveMime("inode/symlink")).to.equal(false);
  });
});
