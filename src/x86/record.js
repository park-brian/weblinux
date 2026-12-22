// The CPU record: one task's registers in memory, in the layout translated
// code reads and writes (spec, "Runtime structure"), and the layout of the
// runtime area that holds the records.
//
// The interpreter keeps its own state (BigInts and typed arrays, see cpu.js)
// and copies it to and from a record when control passes between it and
// translated code. A copy costs about a microsecond. Keeping the record as
// the interpreter's live storage instead would need views re-pointed
// whenever a WebAssembly memory grows or a slot changes tenant (2.2).

/** Byte offsets inside a record. */
export const R = {
  GPR: 0,          // rax..r15, 16 x u64, in the encoding's register order
  RIP: 128,        // u64
  FLAGS: 136,      // u64, rflags
  FS_BASE: 144,    // u64
  GS_BASE: 152,    // u64
  STATUS: 160,     // u32, why translated code returned (EXIT below)
  FX: 192,         // 512 bytes in fxsave's layout: x87 state, mxcsr (FX + 24), xmm0..15 (FX + 160)
  XMM: 352,        // = FX + 160
};
export const RECORD_SIZE = 768;

/** Values of the record's STATUS word. */
export const EXIT = {
  NEXT: 0,      // ran to the end of a region; rip is the next instruction
  FALLBACK: 1,  // stopped before an instruction the interpreter must run (a jump out of user space)
  FAULT: 2,     // stopped before an instruction whose memory access may fault; the interpreter runs it
  RUNNING: 3,   // in a region, so the rest of the record is not up to date
};

/**
 * The runtime area at the bottom of each address space (spec, "Layout"),
 * as offsets from `layout.runtimeArea`, never mapped for the guest. The
 * lowest one ends at guest address 2 MB, where lld links executables that
 * are not position independent (Node's, Bun's).
 */
export const RUNTIME = {
  HEADER: 0,                       // 4 KB: magic and version
  RECORDS: 0x1000,                 // task records
  MAX_RECORDS: 64,
  LOOKUP: 0x20000,                 // region lookup cache (milestone 3)
  LOOKUP_SIZE: 0x40000,
  PERMISSIONS: 0x60000,            // 1 byte per 4 KB page of the 4 GB range (checked code, milestone 6)
  SIZE: 0x1f0000,
};

/** Offset of task record `i` from the start of the runtime area. */
export const recordOffset = (i) => RUNTIME.RECORDS + i * RECORD_SIZE;

/** The rip in the record at `off`, read without a BigInt. */
export const recordRip = (dv, off) => dv.getUint32(off + R.RIP, true) + dv.getUint32(off + R.RIP + 4, true) * 2 ** 32;

/** Copy the CPU's general registers, rip, flags, segment bases and XMM registers into the record at `off` of `dv`'s buffer. */
export function writeRegisters(cpu, dv, off) {
  for (let i = 0; i < 16; i++) dv.setBigUint64(off + R.GPR + 8 * i, cpu.r[i], true);
  dv.setBigUint64(off + R.RIP, BigInt(cpu.rip), true);
  dv.setBigUint64(off + R.FLAGS, BigInt(cpu.flags), true);
  dv.setBigUint64(off + R.FS_BASE, cpu.fsBase, true);
  dv.setBigUint64(off + R.GS_BASE, cpu.gsBase, true);
  dv.setUint32(off + R.STATUS, 0, true);
  dv.setUint32(off + R.FX + 24, cpu.mxcsr, true); // read by translated floating point, never written
  new Uint8Array(dv.buffer).set(cpu.xmm, off + R.XMM);
}

/** The reverse of writeRegisters. */
export function readRegisters(cpu, dv, off) {
  for (let i = 0; i < 16; i++) cpu.r[i] = dv.getBigUint64(off + R.GPR + 8 * i, true);
  cpu.rip = recordRip(dv, off);
  cpu.flags = dv.getUint32(off + R.FLAGS, true);
  cpu.fsBase = dv.getBigUint64(off + R.FS_BASE, true);
  cpu.gsBase = dv.getBigUint64(off + R.GS_BASE, true);
  cpu.xmm.set(new Uint8Array(dv.buffer, off + R.XMM, 256));
}

/**
 * Copy the CPU's whole state into a record: registers and the fxsave image.
 * @param {import('./cpu.js').CPU} cpu
 * @param {Uint8Array} u8 the memory holding the record
 * @param {number} off the record's byte offset in it
 */
export function writeRecord(cpu, u8, off) {
  writeRegisters(cpu, new DataView(u8.buffer), u8.byteOffset + off);
  u8.set(cpu.fxImage(), off + R.FX);
}

/** Load the CPU's whole state from a record. */
export function readRecord(cpu, u8, off) {
  readRegisters(cpu, new DataView(u8.buffer), u8.byteOffset + off);
  cpu.loadFxImage(u8.slice(off + R.FX, off + R.FX + 512));
}
