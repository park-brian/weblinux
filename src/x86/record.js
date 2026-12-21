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
  FAULT_ADDR: 168, // u64, the address an exit with EXIT.FAULT tried to access
  FX: 192,         // 512 bytes in fxsave's layout: x87 state, mxcsr (FX + 24), xmm0..15 (FX + 160)
};
export const RECORD_SIZE = 768;

/** Values of the record's STATUS word. */
export const EXIT = {
  NEXT: 0,      // ran to the end of a region; rip is the next instruction
  FALLBACK: 1,  // stopped before an instruction translated code does not handle
  FAULT: 2,     // stopped before an instruction whose memory access would fault
};

/**
 * The runtime area at the bottom of each address space (spec, "Layout"),
 * as offsets from `layout.runtimeArea`. 2 MB, never mapped for the guest.
 */
export const RUNTIME = {
  HEADER: 0,                       // 4 KB: magic and version
  RECORDS: 0x1000,                 // task records
  MAX_RECORDS: 64,
  LOOKUP: 0x20000,                 // region lookup cache (milestone 3)
  LOOKUP_SIZE: 0x40000,
  PERMISSIONS: 0x100000,           // 1 byte per 4 KB page of the 4 GB range (checked code, milestone 6)
  SIZE: 2 << 20,
};

/** Offset of task record `i` from the start of the runtime area. */
export const recordOffset = (i) => RUNTIME.RECORDS + i * RECORD_SIZE;

/**
 * Copy the CPU's state into a record.
 * @param {import('./cpu.js').CPU} cpu
 * @param {Uint8Array} u8 the memory holding the record
 * @param {number} off the record's byte offset in it
 */
export function writeRecord(cpu, u8, off) {
  const dv = new DataView(u8.buffer, u8.byteOffset + off, RECORD_SIZE);
  for (let i = 0; i < 16; i++) dv.setBigUint64(R.GPR + 8 * i, cpu.r[i], true);
  dv.setBigUint64(R.RIP, BigInt(cpu.rip), true);
  dv.setBigUint64(R.FLAGS, BigInt(cpu.flags), true);
  dv.setBigUint64(R.FS_BASE, cpu.fsBase, true);
  dv.setBigUint64(R.GS_BASE, cpu.gsBase, true);
  dv.setUint32(R.STATUS, 0, true);
  dv.setBigUint64(R.FAULT_ADDR, 0n, true);
  u8.set(cpu.fxImage(), off + R.FX);
}

/** Load the CPU's state from a record written by writeRecord or by translated code. */
export function readRecord(cpu, u8, off) {
  const dv = new DataView(u8.buffer, u8.byteOffset + off, RECORD_SIZE);
  for (let i = 0; i < 16; i++) cpu.r[i] = dv.getBigUint64(R.GPR + 8 * i, true);
  cpu.rip = Number(dv.getBigUint64(R.RIP, true));
  cpu.flags = Number(dv.getBigUint64(R.FLAGS, true));
  cpu.fsBase = dv.getBigUint64(R.FS_BASE, true);
  cpu.gsBase = dv.getBigUint64(R.GS_BASE, true);
  cpu.loadFxImage(u8.slice(off + R.FX, off + R.FX + 512));
}
