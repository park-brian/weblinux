// ELF64 little-endian reader for x86-64 executables and shared objects.
// Works on a Uint8Array and has no platform dependencies.

export const ET_EXEC = 2;
export const ET_DYN = 3;
export const EM_X86_64 = 62;

export const PT_LOAD = 1;
export const PT_DYNAMIC = 2;
export const PT_INTERP = 3;
export const PT_NOTE = 4;
export const PT_PHDR = 6;
export const PT_TLS = 7;
export const PT_GNU_STACK = 0x6474e551;

export const PF_X = 1;
export const PF_W = 2;
export const PF_R = 4;

export const SHF_EXECINSTR = 4;
export const SHT_SYMTAB = 2;
export const SHT_DYNSYM = 11;

/** Quick check without parsing everything. */
export function isElf64X86(bytes) {
  return bytes.length >= 64 &&
    bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46 &&
    bytes[4] === 2 && bytes[5] === 1 &&
    (bytes[18] | (bytes[19] << 8)) === EM_X86_64;
}

/**
 * Parse an ELF64 x86-64 file.
 * @param {Uint8Array} bytes
 */
export function parseElf(bytes) {
  if (!isElf64X86(bytes)) throw new Error('not an ELF64 x86-64 file');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (o) => dv.getUint16(o, true);
  const u32 = (o) => dv.getUint32(o, true);
  const u64 = (o) => dv.getBigUint64(o, true);
  const num = (o) => Number(dv.getBigUint64(o, true));

  const header = {
    type: u16(16),
    machine: u16(18),
    entry: u64(24),
    phoff: num(32),
    shoff: num(40),
    flags: u32(48),
    phentsize: u16(54),
    phnum: u16(56),
    shentsize: u16(58),
    shnum: u16(60),
    shstrndx: u16(62),
  };

  const segments = [];
  for (let i = 0; i < header.phnum; i++) {
    const o = header.phoff + i * header.phentsize;
    if (o + 56 > bytes.length) break;
    segments.push({
      type: u32(o),
      flags: u32(o + 4),
      offset: num(o + 8),
      vaddr: u64(o + 16),
      paddr: u64(o + 24),
      filesz: num(o + 32),
      memsz: num(o + 40),
      align: num(o + 48),
    });
  }

  const sections = [];
  if (header.shoff && header.shnum && header.shoff + header.shnum * header.shentsize <= bytes.length) {
    for (let i = 0; i < header.shnum; i++) {
      const o = header.shoff + i * header.shentsize;
      sections.push({
        nameOffset: u32(o),
        name: '',
        type: u32(o + 4),
        flags: num(o + 8),
        addr: u64(o + 16),
        offset: num(o + 24),
        size: num(o + 32),
        link: u32(o + 40),
        info: u32(o + 44),
        addralign: num(o + 48),
        entsize: num(o + 56),
      });
    }
    const strtab = sections[header.shstrndx];
    if (strtab) for (const s of sections) s.name = cstr(bytes, strtab.offset + s.nameOffset);
  }

  let interp = null;
  const pi = segments.find((s) => s.type === PT_INTERP);
  if (pi) interp = cstr(bytes, pi.offset);

  return {
    header,
    segments,
    sections,
    interp,
    bytes,
    /** Sections holding executable code, as objdump -d chooses them. */
    codeSections() {
      return sections.filter((s) => (s.flags & SHF_EXECINSTR) && s.type !== 8 /* NOBITS */ && s.size > 0);
    },
    /** Symbols from .symtab and .dynsym. */
    symbols() {
      const out = [];
      for (const s of sections) {
        if (s.type !== SHT_SYMTAB && s.type !== SHT_DYNSYM) continue;
        const str = sections[s.link];
        for (let o = s.offset; o + 24 <= s.offset + s.size; o += 24) {
          out.push({
            name: cstr(bytes, str.offset + u32(o)),
            info: bytes[o + 4],
            shndx: u16(o + 6),
            value: u64(o + 8),
            size: num(o + 16),
          });
        }
      }
      return out;
    },
  };
}

function cstr(bytes, off) {
  let end = off;
  while (end < bytes.length && bytes[end] !== 0) end++;
  let s = '';
  for (let i = off; i < end; i++) s += String.fromCharCode(bytes[i]);
  return s;
}
