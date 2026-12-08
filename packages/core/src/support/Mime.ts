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
 * Classifying content by its leading bytes: the values of {@link IFile.mime}.
 * Keep this module free of imports: file hashing and the cache store use it.
 */

/** The number of leading bytes classification reads: tar's magic is at bytes
 * 257 to 261, and a PE file's header lies wherever its DOS header points. */
export const SNIFF_LENGTH = 1024;

/* The MIME types {@link sniffMime} assigns. They are written into cache
 * manifests: add to them, never change one. */
export const MIME_GZIP = "application/gzip";
export const MIME_TAR = "application/x-tar";
export const MIME_ZIP = "application/zip";
export const MIME_XZ = "application/x-xz";
/** A native program: an ELF, Mach-O or PE executable. */
export const MIME_EXECUTABLE = "application/x-executable";
/** A native shared library: an ELF shared object, a Mach-O dylib or bundle, or a PE DLL. */
export const MIME_SHAREDLIB = "application/x-sharedlib";
/** A Java class file. */
export const MIME_JAVA_CLASS = "application/java-vm";
/** The MIME type of a file of no type fabr recognizes. */
export const MIME_UNKNOWN = "application/octet-stream";

/**
 * Classify content by its leading bytes: the first {@link SNIFF_LENGTH} of
 * `content`, whether it holds those or the whole content (fewer classify as far
 * as they reach).
 * @return a gzip, tar, zip or xz MIME type, {@link MIME_EXECUTABLE},
 * {@link MIME_SHAREDLIB} or {@link MIME_JAVA_CLASS}, else {@link MIME_UNKNOWN}.
 */
export function sniffMime(content: Buffer): string {
  const head = content.length > SNIFF_LENGTH ? content.subarray(0, SNIFF_LENGTH) : content;
  if (head[0] === 0x1f && head[1] === 0x8b && head[2] === 0x08) {
    return MIME_GZIP;
  } else if (head[257] === 0x75 && head[258] === 0x73 && head[259] === 0x74 && head[260] === 0x61 && head[261] === 0x72) {
    return MIME_TAR;
  } else if (head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04) {
    return MIME_ZIP;
  } else if (head[0] === 0xfd && head[1] === 0x37 && head[2] === 0x7a && head[3] === 0x58 && head[4] === 0x5a && head[5] === 0x00) {
    return MIME_XZ;
  } else if (head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46) {
    return elfMime(head);
  } else if (head[0] === 0x4d && head[1] === 0x5a) {
    return peMime(head);
  } else if (head.length >= 8) {
    const magic = head.readUInt32BE(0);
    if (MACHO_MAGICS.has(magic)) {
      return machoMime(head, magic === MH_MAGIC || magic === MH_MAGIC_64);
    } else if (magic === CAFEBABE && head.readUInt32BE(4) >= JAVA_FIRST_VERSION) {
      /* The same magic begins a universal Mach-O file, whose slice count
       * follows it; a class file's minor and major version follow it instead,
       * and the major is never below Java 1.1's. */
      return MIME_JAVA_CLASS;
    }
  }
  return MIME_UNKNOWN;
}

/** @return true if `mime` is of an archive fabr can unpack, otherwise false. */
export function isArchiveMime(mime: string): boolean {
  return mime === MIME_GZIP || mime === MIME_TAR || mime === MIME_ZIP || mime === MIME_XZ;
}

/** @return true if `mime` is of native code (a program or a shared library), otherwise false. */
export function isNativeCodeMime(mime: string): boolean {
  return mime === MIME_EXECUTABLE || mime === MIME_SHAREDLIB;
}

const ET_EXEC = 2;
const ET_DYN = 3;
const PT_INTERP = 3;

/**
 * Classify an ELF file: `ET_EXEC` is a program, and `ET_DYN` is a program
 * where its program headers name an interpreter, else a shared library.
 * @return {@link MIME_UNKNOWN} for any other file type, or where the program
 * headers lie beyond `head`.
 */
function elfMime(head: Buffer): string {
  const wide = head[4] === 2;
  const little = head[5] === 1;
  if ((head[4] !== 1 && !wide) || (head[5] !== 2 && !little) || head.length < (wide ? 64 : 52)) {
    return MIME_UNKNOWN;
  }
  const u16 = (at: number): number => (little ? head.readUInt16LE(at) : head.readUInt16BE(at));
  const u32 = (at: number): number => (little ? head.readUInt32LE(at) : head.readUInt32BE(at));
  const type = u16(16);
  if (type === ET_EXEC) {
    return MIME_EXECUTABLE;
  } else if (type !== ET_DYN) {
    return MIME_UNKNOWN;
  }
  /* A 64-bit offset past 4 GiB is beyond the head however it is read. */
  const phoff = wide ? (u32(little ? 36 : 32) === 0 ? u32(little ? 32 : 36) : Infinity) : u32(28);
  const phentsize = u16(wide ? 54 : 42);
  const phnum = u16(wide ? 56 : 44);
  if (phentsize < 4 || phoff + phentsize * phnum > head.length) {
    return MIME_UNKNOWN;
  }
  for (let i = 0; i < phnum; i++) {
    if (u32(phoff + i * phentsize) === PT_INTERP) {
      return MIME_EXECUTABLE;
    }
  }
  return MIME_SHAREDLIB;
}

const PE_POINTER = 0x3c;
const IMAGE_FILE_EXECUTABLE_IMAGE = 0x0002;
const IMAGE_FILE_DLL = 0x2000;

/**
 * Classify a file beginning `MZ`: a PE image where the offset at `0x3c` leads
 * to the `PE\0\0` signature, a DLL where its COFF header says so, else a
 * program.
 * @return {@link MIME_UNKNOWN} where the signature lies beyond `head` or is not
 * there (a DOS program), or the image is not executable.
 */
function peMime(head: Buffer): string {
  if (head.length < PE_POINTER + 4) {
    return MIME_UNKNOWN;
  }
  const pe = head.readUInt32LE(PE_POINTER);
  if (pe + 24 > head.length || head.readUInt32BE(pe) !== 0x50450000) {
    return MIME_UNKNOWN;
  }
  const characteristics = head.readUInt16LE(pe + 22);
  if ((characteristics & IMAGE_FILE_EXECUTABLE_IMAGE) === 0) {
    return MIME_UNKNOWN;
  }
  return (characteristics & IMAGE_FILE_DLL) !== 0 ? MIME_SHAREDLIB : MIME_EXECUTABLE;
}

const MH_MAGIC = 0xfeedface;
const MH_MAGIC_64 = 0xfeedfacf;
/* The single-architecture magics, read big-endian, in both byte orders. */
const MACHO_MAGICS = new Set([MH_MAGIC, MH_MAGIC_64, 0xcefaedfe, 0xcffaedfe]);
const CAFEBABE = 0xcafebabe;
/** Java 1.1's class-file major version, read with the minor version (0) before it. */
const JAVA_FIRST_VERSION = 45;
const MH_EXECUTE = 2;
const MH_DYLIB = 6;
const MH_BUNDLE = 8;

/**
 * Classify a single-architecture Mach-O file by its header's file type.
 * @return {@link MIME_UNKNOWN} for any file type but a program, a dylib or a bundle.
 */
function machoMime(head: Buffer, bigEndian: boolean): string {
  if (head.length < 16) {
    return MIME_UNKNOWN;
  }
  const type = bigEndian ? head.readUInt32BE(12) : head.readUInt32LE(12);
  return type === MH_EXECUTE ? MIME_EXECUTABLE : type === MH_DYLIB || type === MH_BUNDLE ? MIME_SHAREDLIB : MIME_UNKNOWN;
}
