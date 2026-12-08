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
import { MemoryFile } from "../core/MemoryFS";
import { getNativeCodeTriple } from "./NativeDetect";

/** A segment of an ELF program, its content placed after the program headers. */
interface ISegment {
  type: number;
  content: Buffer;
}

/**
 * Make a 64-bit little-endian ELF program for `machine`, its header's OS field
 * `osabi`, with `segments` (their contents placed `gap` bytes past the program
 * headers, so a test can put them beyond the leading bytes).
 */
function elf(machine: number, segments: ISegment[] = [], osabi = 0, gap = 0): Buffer {
  const header = Buffer.alloc(64 + 56 * segments.length);
  header.writeUInt32BE(0x7f454c46, 0);
  header[4] = 2;
  header[5] = 1;
  header[7] = osabi;
  header.writeUInt16LE(2, 16);
  header.writeUInt16LE(machine, 18);
  header.writeUInt32LE(64, 32);
  header.writeUInt16LE(56, 54);
  header.writeUInt16LE(segments.length, 56);
  let offset = header.length + gap;
  segments.forEach((segment, i) => {
    const at = 64 + 56 * i;
    header.writeUInt32LE(segment.type, at);
    header.writeUInt32LE(offset, at + 8);
    header.writeUInt32LE(segment.content.length, at + 32);
    offset += segment.content.length;
  });
  return Buffer.concat([header, Buffer.alloc(gap), ...segments.map(segment => segment.content)]);
}

const interpreter = (path: string): ISegment => ({ type: 3, content: Buffer.from(`${path}\0`, "latin1") });

/** @return a note segment holding one note named `name`. */
function note(name: string): ISegment {
  const named = Buffer.alloc((name.length + 1 + 3) & ~3);
  named.write(name, "latin1");
  const head = Buffer.alloc(12);
  head.writeUInt32LE(name.length + 1, 0);
  head.writeUInt32LE(4, 4);
  head.writeUInt32LE(1, 8);
  return { type: 4, content: Buffer.concat([head, named, Buffer.alloc(4)]) };
}

/**
 * Make a 64-bit little-endian ELF file needing `needed`: one loaded segment
 * over the whole file, at an address of its own, a dynamic section naming the
 * libraries through a string table it names by address, and, where given, the
 * interpreter it names (a program; else a shared library).
 */
function dynamicElf(needed: string[], interpreter?: string): Buffer {
  const headers = interpreter === undefined ? 2 : 3;
  const header = 64 + 56 * headers;
  const strings = Buffer.from(`\0${needed.join("\0")}\0`, "latin1");
  const loader = Buffer.from(`${interpreter ?? ""}\0`, "latin1");
  const loaderAt = header + strings.length;
  const end = loaderAt + loader.length;
  const dynamicAt = end + ((8 - (end % 8)) % 8);
  const entries: Array<[number, number]> = [];
  let name = 1;
  for (const library of needed) {
    entries.push([1, name]);
    name += library.length + 1;
  }
  const base = 0x10000;
  entries.push([5, base + header], [10, strings.length], [0, 0]);
  const file = Buffer.alloc(dynamicAt + 16 * entries.length);
  file.writeUInt32BE(0x7f454c46, 0);
  file[4] = 2;
  file[5] = 1;
  file.writeUInt16LE(3, 16);
  file.writeUInt16LE(62, 18);
  file.writeUInt32LE(64, 32);
  file.writeUInt16LE(56, 54);
  file.writeUInt16LE(headers, 56);
  const segment = (index: number, type: number, offset: number, address: number, size: number): void => {
    const at = 64 + 56 * index;
    file.writeUInt32LE(type, at);
    file.writeUInt32LE(offset, at + 8);
    file.writeUInt32LE(address, at + 16);
    file.writeUInt32LE(size, at + 32);
  };
  segment(0, 1, 0, base, file.length);
  segment(1, 2, dynamicAt, 0, 16 * entries.length);
  if (interpreter !== undefined) {
    segment(2, 3, loaderAt, 0, loader.length);
  }
  strings.copy(file, header);
  loader.copy(file, loaderAt);
  entries.forEach(([tag, value], i) => {
    file.writeUInt32LE(tag, dynamicAt + 16 * i);
    file.writeUInt32LE(value, dynamicAt + 16 * i + 8);
  });
  return file;
}

const tripleOf = async (content: Buffer): Promise<string | undefined> => getNativeCodeTriple(new MemoryFile(content, 0o755));

describe("getNativeCodeTriple", () => {
  it("reads an ELF program's arch, and a static one as Linux naming no libc", async () => {
    expect(await tripleOf(elf(62))).to.equal("x86_64-unknown-linux");
    expect(await tripleOf(elf(183))).to.equal("aarch64-unknown-linux");
  });

  it("reads the arch from the machine, and the file's width and byte order only where the machine has several", async () => {
    /* The x32 ABI: an x86_64 machine in a 32-bit file. */
    const x32 = elf(62);
    x32[4] = 1;
    expect(await tripleOf(x32)).to.equal("x86_64-unknown-linux");
    expect(await tripleOf(elf(22))).to.equal("s390x-unknown-linux");
    expect(await tripleOf(elf(8))).to.equal("mips64el-unknown-linux");
    expect(await tripleOf(elf(21))).to.equal("powerpc64le-unknown-linux");
    const bigEndianArm = elf(183);
    bigEndianArm[5] = 2;
    bigEndianArm.writeUInt16BE(2, 16);
    bigEndianArm.writeUInt16BE(183, 18);
    bigEndianArm.writeUInt16BE(0, 56);
    expect(await tripleOf(bigEndianArm)).to.equal("aarch64_be-unknown-linux");
  });

  it("reads the libc a Linux program's interpreter names, wherever the interpreter lies", async () => {
    expect(await tripleOf(elf(62, [interpreter("/lib64/ld-linux-x86-64.so.2")]))).to.equal("x86_64-unknown-linux-gnu");
    expect(await tripleOf(elf(62, [interpreter("/lib/ld-musl-x86_64.so.1")], 0, 4096))).to.equal("x86_64-unknown-linux-musl");
  });

  it("reads the libc a Linux library needs, by the name glibc or musl gives it", async () => {
    expect(await tripleOf(dynamicElf(["libgcc_s.so.1", "libc.so.6"]))).to.equal("x86_64-unknown-linux-gnu");
    expect(await tripleOf(dynamicElf(["libc.so"]))).to.equal("x86_64-unknown-linux-musl");
    expect(await tripleOf(dynamicElf(["libc.musl-x86_64.so.1"]))).to.equal("x86_64-unknown-linux-musl");
    expect(await tripleOf(dynamicElf(["libm.so.6"]))).to.equal("x86_64-unknown-linux");
  });

  it("reads the libc a program needs where its loader's name says none", async () => {
    /* powerpc64le's glibc loader, whose name has no `ld-linux`. */
    expect(await tripleOf(dynamicElf(["libc.so.6"], "/lib64/ld64.so.2"))).to.equal("x86_64-unknown-linux-gnu");
    expect(await tripleOf(dynamicElf([], "/lib/ld-musl-x86_64.so.1"))).to.equal("x86_64-unknown-linux-musl");
  });

  it("reads no libc from a string table at an offset no file reaches", async () => {
    const library = dynamicElf(["libc.so.6"]);
    /* DT_STRSZ, then the first DT_NEEDED, far past any file. */
    const dynamicAt = library.readUInt32LE(64 + 56 + 8);
    library.writeBigUInt64LE(BigInt(2) ** BigInt(62), dynamicAt + 16 * 2 + 8);
    library.writeBigUInt64LE(BigInt(2) ** BigInt(60), dynamicAt + 8);
    expect(await tripleOf(library)).to.equal("x86_64-unknown-linux");
  });

  it("reads the OS from the header's OS field, a note, or Android's interpreter", async () => {
    expect(await tripleOf(elf(62, [], 9))).to.equal("x86_64-unknown-freebsd");
    expect(await tripleOf(elf(62, [note("OpenBSD")]))).to.equal("x86_64-unknown-openbsd");
    expect(await tripleOf(elf(62, [note("NetBSD")]))).to.equal("x86_64-unknown-netbsd");
    expect(await tripleOf(elf(183, [interpreter("/system/bin/linker64")]))).to.equal("aarch64-unknown-linux-android");
  });

  it("reads a PE image's and a Mach-O program's arch", async () => {
    const pe = Buffer.alloc(0x80 + 24);
    pe.write("MZ", 0, "latin1");
    pe.writeUInt32LE(0x80, 0x3c);
    pe.write("PE\0\0", 0x80, "latin1");
    pe.writeUInt16LE(0xaa64, 0x84);
    pe.writeUInt16LE(0x0022, 0x80 + 22);
    expect(await tripleOf(pe)).to.equal("aarch64-pc-windows");
    const macho = Buffer.alloc(32);
    macho.writeUInt32LE(0xfeedfacf, 0);
    macho.writeUInt32LE(0x01000007, 4);
    macho.writeUInt32LE(2, 12);
    expect(await tripleOf(macho)).to.equal("x86_64-apple-macosx");
    /* arm64e: the arm64 CPU, its subtype 2 under capability flags. */
    macho.writeUInt32LE(0x0100000c, 4);
    macho.writeUInt32LE(0x80000002, 8);
    expect(await tripleOf(macho)).to.equal("arm64e-apple-macosx");
  });

  it("reads a malformed header as far as it is sound, without failing", async () => {
    /* A note whose sizes wrap a 32-bit sum, and one reaching past its segment. */
    const wrapping = note("OpenBSD");
    wrapping.content.writeUInt32LE(0xfffffff1, 0);
    expect(await tripleOf(elf(62, [wrapping]))).to.equal("x86_64-unknown-openbsd");
    /* A program header table at an offset no file reaches, and one far larger than any program has. */
    const farTable = elf(62, [interpreter("/lib/ld-musl-x86_64.so.1")]);
    farTable.writeBigUInt64LE(BigInt("0xffffffffffffffff"), 32);
    expect(await tripleOf(farTable)).to.equal("x86_64-unknown-linux");
    const hugeTable = elf(62);
    hugeTable.writeUInt16LE(0xffff, 54);
    hugeTable.writeUInt16LE(0xffff, 56);
    expect(await tripleOf(hugeTable)).to.equal("x86_64-unknown-linux");
    /* A segment at an offset no file reaches. */
    const farSegment = elf(62, [interpreter("/lib/ld-musl-x86_64.so.1")]);
    farSegment.writeBigUInt64LE(BigInt("0xffffffffffffffff"), 64 + 8);
    expect(await tripleOf(farSegment)).to.equal("x86_64-unknown-linux");
  });

  it("reads nothing of a file that is no native code, or of an arch fabr has no name for", async () => {
    expect(await tripleOf(Buffer.from("#!/bin/sh\n"))).to.equal(undefined);
    expect(await tripleOf(elf(0x9999))).to.equal(undefined);
  });
});
