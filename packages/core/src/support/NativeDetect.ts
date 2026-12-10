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

/*
 * Reading the platform a native program or library was built for from its
 * headers: ELF, Mach-O and PE.
 */

import { Computable } from "../core/Computable";
import type { IFile } from "../core/FileSet";
import { isNativeCodeMime, SNIFF_LENGTH } from "./Mime";

/** The most a program header's segment is read of: an interpreter path or the notes. */
const MAX_SEGMENT_READ = 4096;
/** The most of the program header table that is read: far more than any program has. */
const MAX_TABLE_READ = 64 * 1024;

/**
 * Get the platform triple `file` was built for, from its headers: its arch,
 * its OS, and on Linux its libc (`gnu` or `musl`) from the interpreter a
 * program names or, for a library, the libc it needs (a static program names
 * neither, and runs on either). A Mach-O file is
 * `<arch>-apple-macosx`, a PE file `<arch>-pc-windows`, and an ELF file
 * `<arch>-unknown-<os>[-<environment>]`, its OS read from the header's OS
 * field, its notes and its interpreter, else `linux`.
 * @return the triple, or undefined where `file` is no native code
 * ({@link isNativeCodeMime}) or its arch is not one fabr names.
 */
export function getNativeCodeTriple(file: IFile): Computable<string | undefined> {
  if (!isNativeCodeMime(file.mime)) {
    return Computable.resolve(undefined);
  }
  return file.getBuffer(0, SNIFF_LENGTH).then(head => {
    if (head.readUInt32BE(0) === 0x7f454c46) {
      return elfTriple(file, head);
    } else if (head[0] === 0x4d && head[1] === 0x5a) {
      return Computable.resolve(peTriple(head));
    }
    return Computable.resolve(machoTriple(head));
  });
}

/**
 * Each ELF `e_machine` of a machine LLVM builds programs for, with its arch
 * as LLVM spells it in a triple: as a 32-bit file of the machine's usual byte
 * order has it, where the machine has several.
 */
const ELF_MACHINES = new Map([
  [2, "sparc"],
  [3, "i686"],
  [4, "m68k"],
  [8, "mips"],
  [18, "sparc"],
  [20, "powerpc"],
  [21, "powerpc64"],
  [22, "s390"],
  [40, "arm"],
  [43, "sparcv9"],
  [62, "x86_64"],
  [83, "avr"],
  [94, "xtensa"],
  [105, "msp430"],
  [164, "hexagon"],
  [183, "aarch64"],
  [195, "arc"],
  [203, "xcore"],
  [243, "riscv32"],
  [244, "lanai"],
  [247, "bpfel"],
  [251, "ve"],
  [252, "csky"],
  [258, "loongarch32"],
]);

/** The arch of each machine whose 64-bit files are of another. */
const ELF_WIDE_ARCHES = new Map([
  ["mips", "mips64"],
  ["s390", "s390x"],
  ["riscv32", "riscv64"],
  ["loongarch32", "loongarch64"],
]);

/** The arch of each machine whose files of the other byte order are of another. */
const ELF_LITTLE_ARCHES = new Map([
  ["mips", "mipsel"],
  ["mips64", "mips64el"],
  ["powerpc", "powerpcle"],
  ["powerpc64", "powerpc64le"],
  ["sparc", "sparcel"],
]);
const ELF_BIG_ARCHES = new Map([
  ["arm", "armeb"],
  ["aarch64", "aarch64_be"],
  ["bpfel", "bpfeb"],
]);

/** The OS each ELF `EI_OSABI` value fabr reads names. */
const ELF_OSABIS = new Map([
  [2, "netbsd"],
  [3, "linux"],
  [9, "freebsd"],
  [12, "openbsd"],
]);

/** The OS each note name fabr reads names. */
const NOTE_OSES = new Map([
  ["Android", "android"],
  ["FreeBSD", "freebsd"],
  ["NetBSD", "netbsd"],
  ["OpenBSD", "openbsd"],
]);

const PT_LOAD = 1;
const PT_DYNAMIC = 2;
const PT_INTERP = 3;
const PT_NOTE = 4;

/** Read an ELF file's triple, reading its program headers, interpreter and notes as they lie. */
function elfTriple(file: IFile, head: Buffer): Computable<string | undefined> {
  const wide = head[4] === 2;
  const little = head[5] === 1;
  if (head.length < (wide ? 64 : 52)) {
    return Computable.resolve(undefined);
  }
  const reader = fieldReader(little);
  const machine = ELF_MACHINES.get(reader.u16(head, 18));
  if (machine === undefined) {
    return Computable.resolve(undefined);
  }
  const sized = (wide ? ELF_WIDE_ARCHES.get(machine) : undefined) ?? machine;
  const arch = (little ? ELF_LITTLE_ARCHES : ELF_BIG_ARCHES).get(sized) ?? sized;
  const phoff = wide ? reader.u64(head, 32) : reader.u32(head, 28);
  const phentsize = reader.u16(head, wide ? 54 : 42);
  const phnum = reader.u16(head, wide ? 56 : 44);
  /* A header naming an entry too small to read, or a table no file holds, is read no further. */
  if (phentsize < (wide ? 56 : 32) || phentsize * phnum > MAX_TABLE_READ || !Number.isSafeInteger(phoff)) {
    return Computable.resolve(tripleOf(arch, ELF_OSABIS.get(head[7]) ?? "linux"));
  }
  return file.getBuffer(phoff, phentsize * phnum).then(table => {
    const segments: ISegment[] = [];
    for (let at = 0; at + phentsize <= table.length; at += phentsize) {
      const type = reader.u32(table, at);
      if (type === PT_LOAD || type === PT_DYNAMIC || type === PT_INTERP || type === PT_NOTE) {
        const offset = wide ? reader.u64(table, at + 8) : reader.u32(table, at + 4);
        const address = wide ? reader.u64(table, at + 16) : reader.u32(table, at + 8);
        const size = wide ? reader.u64(table, at + 32) : reader.u32(table, at + 16);
        if (Number.isSafeInteger(offset) && Number.isSafeInteger(address) && Number.isSafeInteger(size)) {
          segments.push({ type, offset, address, size });
        }
      }
    }
    const read = segments.filter(segment => segment.type !== PT_LOAD);
    return Computable.forAll(
      read.map(segment => file.getBuffer(segment.offset, Math.min(segment.size, MAX_SEGMENT_READ))),
      (...contents: Buffer[]) => {
        const of = (type: number): Buffer[] => read.flatMap((segment, i) => (segment.type === type ? [contents[i]] : []));
        const interpreter = of(PT_INTERP).map(content => stringAt(content, 0))[0];
        const noted = of(PT_NOTE).flatMap(content => noteOses(content, reader))[0];
        const os = ELF_OSABIS.get(head[7]) ?? noted ?? (interpreter?.startsWith("/system/bin/linker") ? "android" : "linux");
        if (os === "android") {
          /* As LLVM names Android: Linux, its environment Android's. */
          return Computable.resolve(tripleOf(arch, "linux", "android"));
        } else if (os !== "linux") {
          return Computable.resolve(tripleOf(arch, os));
        }
        /* The loader a program names says its libc where it is one fabr knows; else the libc it needs does. */
        const loader = interpreter?.includes("ld-musl") ? "musl" : interpreter?.includes("ld-linux") ? "gnu" : undefined;
        if (loader !== undefined) {
          return Computable.resolve(tripleOf(arch, os, loader));
        }
        const [dynamic] = of(PT_DYNAMIC);
        const loads = segments.filter(segment => segment.type === PT_LOAD);
        return (dynamic === undefined ? Computable.resolve(undefined) : neededLibc(file, dynamic, loads, wide, reader)).then(
          environment => tripleOf(arch, os, environment)
        );
      }
    );
  });
}

/** A program header fabr reads: its type, where its content lies in the file, where it is loaded, and its size in the file. */
interface ISegment {
  readonly type: number;
  readonly offset: number;
  readonly address: number;
  readonly size: number;
}

const DT_NULL = 0;
const DT_NEEDED = 1;
const DT_STRTAB = 5;
const DT_STRSZ = 10;
/** The most of a needed library's name that is read. */
const MAX_NAME_READ = 256;

/**
 * Get the libc the libraries a Linux file's dynamic section names as needed
 * are of: `gnu` where one is glibc's `libc.so.6`, `musl` where one is musl's
 * `libc.so` (or `libc.musl-<arch>.so.1`, as Alpine names it; Android's is
 * `libc.so` too, but an Android file is told by its note before this is read).
 * Their names lie in the string table the section
 * names by address, found in the file through the loaded segment holding it.
 * @return the libc's triple field, or undefined where none of them names one.
 */
function neededLibc(
  file: IFile,
  dynamic: Buffer,
  loads: ReadonlyArray<ISegment>,
  wide: boolean,
  reader: FieldReader
): Computable<string | undefined> {
  const entry = wide ? 16 : 8;
  const needed: number[] = [];
  let strings: number | undefined;
  let stringsSize: number | undefined;
  for (let at = 0; at + entry <= dynamic.length; at += entry) {
    const tag = wide ? reader.u64(dynamic, at) : reader.u32(dynamic, at);
    const value = wide ? reader.u64(dynamic, at + 8) : reader.u32(dynamic, at + 4);
    if (tag === DT_NULL) {
      break;
    } else if (tag === DT_NEEDED) {
      needed.push(value);
    } else if (tag === DT_STRTAB) {
      strings = value;
    } else if (tag === DT_STRSZ) {
      stringsSize = value;
    }
  }
  const table = strings;
  const load =
    table === undefined || !Number.isSafeInteger(table)
      ? undefined
      : loads.find(segment => table >= segment.address && table < segment.address + segment.size);
  if (table === undefined || load === undefined || stringsSize === undefined) {
    return Computable.resolve(undefined);
  }
  /* The table as far as both it and the segment holding it reach. */
  const start = load.offset + (table - load.address);
  const size = Math.min(stringsSize, load.address + load.size - table);
  const names = needed
    .filter(at => at < size && Number.isSafeInteger(start + at))
    .map(at => file.getBuffer(start + at, Math.min(MAX_NAME_READ, size - at)).then(name => stringAt(name, 0)));
  return Computable.forAll(names, (...found: string[]) =>
    found.includes("libc.so.6")
      ? "gnu"
      : found.some(name => name === "libc.so" || /^libc\.musl-.+\.so\.1$/.test(name))
        ? "musl"
        : undefined
  );
}

/** @return the NUL-terminated string at `at` in `buffer`, to its end where no NUL ends it. */
function stringAt(buffer: Buffer, at: number): string {
  const end = buffer.indexOf(0, at);
  return buffer.toString("latin1", at, end < 0 ? buffer.length : end);
}

/** @return the OSes the notes in `notes` name ({@link NOTE_OSES}), in order. */
function noteOses(notes: Buffer, reader: FieldReader): string[] {
  const found: string[] = [];
  const padded = (size: number): number => Math.ceil(size / 4) * 4;
  for (let at = 0; at + 12 <= notes.length;) {
    const nameSize = reader.u32(notes, at);
    const descSize = reader.u32(notes, at + 4);
    const name = stringAt(notes.subarray(0, Math.min(notes.length, at + 12 + nameSize)), at + 12);
    const os = NOTE_OSES.get(name);
    if (os !== undefined) {
      found.push(os);
    }
    /* A note whose sizes reach past the segment ends it. */
    at += 12 + padded(nameSize) + padded(descSize);
  }
  return found;
}

/** Each PE `Machine` fabr names, with its arch as LLVM spells it in a triple. */
const PE_MACHINES = new Map([
  [0x014c, "i686"],
  [0x01c0, "arm"],
  [0x01c4, "armv7"],
  [0x01f0, "powerpcle"],
  [0x5032, "riscv32"],
  [0x5064, "riscv64"],
  [0x6232, "loongarch32"],
  [0x6264, "loongarch64"],
  [0x8664, "x86_64"],
  [0xa641, "arm64ec"],
  [0xaa64, "aarch64"],
]);

/** Read a PE file's triple from the machine its COFF header names. */
function peTriple(head: Buffer): string | undefined {
  const pe = head.readUInt32LE(0x3c);
  const arch = pe + 6 <= head.length ? PE_MACHINES.get(head.readUInt16LE(pe + 4)) : undefined;
  return arch === undefined ? undefined : `${arch}-pc-windows`;
}

/**
 * Each Mach-O `cputype` fabr names, with its arch as LLVM spells it in a
 * triple, and the arch of each `cpusubtype` that names another.
 */
const MACHO_CPUS = new Map<number, readonly [string, ReadonlyMap<number, string>?]>([
  [7, ["i686"]],
  [
    12,
    [
      "arm",
      new Map([
        [6, "armv6"],
        [9, "armv7"],
        [11, "armv7s"],
        [12, "armv7k"],
      ]),
    ],
  ],
  [18, ["powerpc"]],
  [0x01000007, ["x86_64", new Map([[8, "x86_64h"]])]],
  [0x0100000c, ["aarch64", new Map([[2, "arm64e"]])]],
  [0x01000012, ["powerpc64"]],
  [0x0200000c, ["arm64_32"]],
]);

/** Read a single-architecture Mach-O file's triple from the CPU its header names. */
function machoTriple(head: Buffer): string | undefined {
  const bigEndian = head[0] === 0xfe;
  const field = (at: number): number => (bigEndian ? head.readUInt32BE(at) : head.readUInt32LE(at));
  const cpu = MACHO_CPUS.get(field(4));
  /* The subtype's high byte holds capability flags (arm64e's pointer authentication version). */
  const arch = cpu === undefined ? undefined : (cpu[1]?.get(field(8) & 0xff) ?? cpu[0]);
  return arch === undefined ? undefined : `${arch}-apple-macosx`;
}

/** @return the triple of `arch`, `os` and `environment`, its vendor unknown. */
function tripleOf(arch: string, os: string, environment?: string): string {
  return [arch, "unknown", os, ...(environment === undefined ? [] : [environment])].join("-");
}

/** Reads of a file's fixed-size fields in its byte order. */
interface FieldReader {
  u16(buffer: Buffer, at: number): number;
  u32(buffer: Buffer, at: number): number;
  /** A 64-bit field, as a number: beyond 2^53 it is out of any file's range anyway. */
  u64(buffer: Buffer, at: number): number;
}

/** Make the {@link FieldReader} of a file's byte order. */
function fieldReader(little: boolean): FieldReader {
  return little
    ? {
        u16: (buffer, at) => buffer.readUInt16LE(at),
        u32: (buffer, at) => buffer.readUInt32LE(at),
        u64: (buffer, at) => Number(buffer.readBigUInt64LE(at)),
      }
    : {
        u16: (buffer, at) => buffer.readUInt16BE(at),
        u32: (buffer, at) => buffer.readUInt32BE(at),
        u64: (buffer, at) => Number(buffer.readBigUInt64BE(at)),
      };
}
