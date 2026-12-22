// A WebAssembly module encoder: types, imports, functions, tables, memories,
// globals, exports, element and data segments, and a code emitter with the
// instructions the translator needs (integer, float and v128 arithmetic,
// memory access, control flow, calls including tail calls).
//
//   const m = new Module();
//   const t = m.type(['i32'], ['i32']);
//   const f = m.func(t, [], (c) => c.localGet(0).i32Const(1).op(OP.i32_add));
//   m.export('inc', 'func', f);
//   const { instance } = await WebAssembly.instantiate(m.bytes());

export const T = { i32: 0x7f, i64: 0x7e, f32: 0x7d, f64: 0x7c, v128: 0x7b, funcref: 0x70, externref: 0x6f };
const KIND = { func: 0, table: 1, memory: 2, global: 3 };

/** Opcodes without immediates, and the prefixed ones by name. */
export const OP = {
  unreachable: 0x00, nop: 0x01, else: 0x05, end: 0x0b, return: 0x0f, drop: 0x1a, select: 0x1b,
  i32_eqz: 0x45, i32_eq: 0x46, i32_ne: 0x47, i32_lt_s: 0x48, i32_lt_u: 0x49, i32_gt_s: 0x4a, i32_gt_u: 0x4b,
  i32_le_s: 0x4c, i32_le_u: 0x4d, i32_ge_s: 0x4e, i32_ge_u: 0x4f,
  i64_eqz: 0x50, i64_eq: 0x51, i64_ne: 0x52, i64_lt_s: 0x53, i64_lt_u: 0x54, i64_gt_s: 0x55, i64_gt_u: 0x56,
  i64_le_s: 0x57, i64_le_u: 0x58, i64_ge_s: 0x59, i64_ge_u: 0x5a,
  f32_eq: 0x5b, f32_ne: 0x5c, f32_lt: 0x5d, f32_gt: 0x5e, f32_le: 0x5f, f32_ge: 0x60,
  f64_eq: 0x61, f64_ne: 0x62, f64_lt: 0x63, f64_gt: 0x64, f64_le: 0x65, f64_ge: 0x66,
  i32_clz: 0x67, i32_ctz: 0x68, i32_popcnt: 0x69, i32_add: 0x6a, i32_sub: 0x6b, i32_mul: 0x6c, i32_div_s: 0x6d,
  i32_div_u: 0x6e, i32_rem_s: 0x6f, i32_rem_u: 0x70, i32_and: 0x71, i32_or: 0x72, i32_xor: 0x73, i32_shl: 0x74,
  i32_shr_s: 0x75, i32_shr_u: 0x76, i32_rotl: 0x77, i32_rotr: 0x78,
  i64_clz: 0x79, i64_ctz: 0x7a, i64_popcnt: 0x7b, i64_add: 0x7c, i64_sub: 0x7d, i64_mul: 0x7e, i64_div_s: 0x7f,
  i64_div_u: 0x80, i64_rem_s: 0x81, i64_rem_u: 0x82, i64_and: 0x83, i64_or: 0x84, i64_xor: 0x85, i64_shl: 0x86,
  i64_shr_s: 0x87, i64_shr_u: 0x88, i64_rotl: 0x89, i64_rotr: 0x8a,
  f32_abs: 0x8b, f32_neg: 0x8c, f32_sqrt: 0x91, f32_add: 0x92, f32_sub: 0x93, f32_mul: 0x94, f32_div: 0x95,
  f32_min: 0x96, f32_max: 0x97,
  f64_abs: 0x99, f64_neg: 0x9a, f64_nearest: 0x9e, f64_sqrt: 0x9f, f64_add: 0xa0, f64_sub: 0xa1, f64_mul: 0xa2, f64_div: 0xa3,
  f64_min: 0xa4, f64_max: 0xa5,
  i32_wrap_i64: 0xa7, i32_trunc_f64_s: 0xaa, i64_extend_i32_s: 0xac, i64_extend_i32_u: 0xad, i64_trunc_f64_s: 0xb0,
  f32_convert_i32_s: 0xb2, f32_convert_i64_s: 0xb4, f32_demote_f64: 0xb6, f64_convert_i32_s: 0xb7, f64_convert_i64_s: 0xb9, f64_promote_f32: 0xbb,
  i32_reinterpret_f32: 0xbc, i64_reinterpret_f64: 0xbd, f32_reinterpret_i32: 0xbe, f64_reinterpret_i64: 0xbf,
  i32_extend8_s: 0xc0, i32_extend16_s: 0xc1, i64_extend8_s: 0xc2, i64_extend16_s: 0xc3, i64_extend32_s: 0xc4,
};

// Memory instructions: opcode and natural alignment (log2).
const MEM_OPS = {
  i32_load: [0x28, 2], i64_load: [0x29, 3], f32_load: [0x2a, 2], f64_load: [0x2b, 3],
  i32_load8_s: [0x2c, 0], i32_load8_u: [0x2d, 0], i32_load16_s: [0x2e, 1], i32_load16_u: [0x2f, 1],
  i64_load8_s: [0x30, 0], i64_load8_u: [0x31, 0], i64_load16_s: [0x32, 1], i64_load16_u: [0x33, 1],
  i64_load32_s: [0x34, 2], i64_load32_u: [0x35, 2],
  i32_store: [0x36, 2], i64_store: [0x37, 3], f32_store: [0x38, 2], f64_store: [0x39, 3],
  i32_store8: [0x3a, 0], i32_store16: [0x3b, 1], i64_store8: [0x3c, 0], i64_store16: [0x3d, 1], i64_store32: [0x3e, 2],
};

// 0xfd-prefixed SIMD instructions used so far (opcode numbers from the spec).
export const SIMD = {
  v128_load: 0x00, v128_store: 0x0b, v128_const: 0x0c, i8x16_shuffle: 0x0d, i8x16_swizzle: 0x0e,
  i8x16_splat: 0x0f, i16x8_splat: 0x10, i32x4_splat: 0x11, i64x2_splat: 0x12, f32x4_splat: 0x13, f64x2_splat: 0x14,
  i32x4_extract_lane: 0x1b, i32x4_replace_lane: 0x1c, i64x2_extract_lane: 0x1d, i64x2_replace_lane: 0x1e,
  f64x2_extract_lane: 0x21, f64x2_replace_lane: 0x22,
  i8x16_eq: 0x23, i8x16_gt_s: 0x27, i16x8_eq: 0x2d, i16x8_gt_s: 0x31, i32x4_eq: 0x37, i32x4_gt_s: 0x3b,
  v128_not: 0x4d, v128_and: 0x4e, v128_andnot: 0x4f, v128_or: 0x50, v128_xor: 0x51,
  v128_any_true: 0x53, v128_load32_zero: 0x5c, v128_load64_zero: 0x5d, i8x16_bitmask: 0x64,
  i8x16_abs: 0x60, i8x16_min_s: 0x76, i8x16_min_u: 0x77, i8x16_max_s: 0x78, i8x16_max_u: 0x79, i8x16_add: 0x6e, i8x16_sub: 0x71,
  i16x8_abs: 0x80, i16x8_extend_low_i8x16_s: 0x87, i16x8_extend_low_i8x16_u: 0x89, i16x8_add: 0x8e, i16x8_sub: 0x91,
  i16x8_shl: 0x8b, i16x8_shr_s: 0x8c, i16x8_shr_u: 0x8d, i16x8_min_u: 0x97, i16x8_max_u: 0x99,
  i32x4_abs: 0xa0, i32x4_extend_low_i16x8_s: 0xa7, i32x4_extend_low_i16x8_u: 0xa9,
  i32x4_shl: 0xab, i32x4_shr_s: 0xac, i32x4_shr_u: 0xad, i32x4_add: 0xae, i32x4_sub: 0xb1, i32x4_mul: 0xb5, i32x4_min_s: 0xb6, i32x4_min_u: 0xb7, i32x4_max_s: 0xb8, i32x4_max_u: 0xb9,
  i64x2_extend_low_i32x4_s: 0xc7, i64x2_extend_low_i32x4_u: 0xc9,
  i64x2_shl: 0xcb, i64x2_shr_u: 0xcd, i64x2_add: 0xce, i64x2_sub: 0xd1, i64x2_mul: 0xd5, i64x2_eq: 0xd6, i64x2_gt_s: 0xd9,
  f32x4_add: 0xe4, f32x4_sub: 0xe5, f32x4_mul: 0xe6, f32x4_div: 0xe7,
  f64x2_add: 0xf0, f64x2_sub: 0xf1, f64x2_mul: 0xf2, f64x2_div: 0xf3,
};

// Numbers in the 32-bit range take a fast path; larger values go through BigInt.
export function uleb(n, out = []) {
  if (typeof n === 'number' && n >= 0 && n <= 0xffffffff) {
    do { const b = n & 0x7f; n >>>= 7; out.push(n ? b | 0x80 : b); } while (n);
    return out;
  }
  let v = BigInt(n);
  if (v < 0n) throw new RangeError(`uleb of negative ${n}`);
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v) b |= 0x80;
    out.push(b);
  } while (v);
  return out;
}

export function sleb(n, out = []) {
  if (typeof n === 'number' && (n | 0) === n) {
    for (;;) {
      const b = n & 0x7f;
      n >>= 7;
      if ((n === 0 && !(b & 0x40)) || (n === -1 && b & 0x40)) { out.push(b); return out; }
      out.push(b | 0x80);
    }
  }
  let v = BigInt(n);
  for (;;) {
    const b = Number(v & 0x7fn);
    v >>= 7n;
    if ((v === 0n && !(b & 0x40)) || (v === -1n && b & 0x40)) { out.push(b); return out; }
    out.push(b | 0x80);
  }
}

const encoder = new TextEncoder();
const utf8 = (s) => Array.from(encoder.encode(s));
/** Append bytes to an array, without spreading them as arguments. */
export const push = (out, bytes) => { for (let i = 0; i < bytes.length; i++) out.push(bytes[i]); return out; };
const vec = (items, enc) => {
  const out = uleb(items.length);
  for (const item of items) push(out, enc(item));
  return out;
};
const name = (s) => { const b = utf8(s); return [...uleb(b.length), ...b]; };
const valtype = (t) => (typeof t === 'number' ? t : T[t]);
const limits = ({ min, max, shared = false, i64 = false }) => {
  const flag = (max !== undefined ? 1 : 0) | (shared ? 2 : 0) | (i64 ? 4 : 0);
  return [flag, ...uleb(min), ...(max !== undefined ? uleb(max) : [])];
};
// Block types: 'void', a value type, or a type index.
const blocktype = (bt) => (bt === undefined || bt === 'void' ? [0x40] : typeof bt === 'string' ? [T[bt]] : sleb(bt));

/** Builds one function body. Every method returns `this`, so calls chain. */
export class Code {
  constructor() { this.b = []; this.parts = []; }
  /** Put `bytes` (another body's code) next, without copying them here. */
  splice(bytes) { this.parts.push(this.b, bytes); this.b = []; return this; }
  op(...bytes) { this.b.push(...bytes); return this; }
  i32Const(v) { this.b.push(0x41); sleb(typeof v === 'number' ? v | 0 : BigInt.asIntN(32, BigInt(v)), this.b); return this; }
  i64Const(v) { this.b.push(0x42); sleb(typeof v === 'number' && (v | 0) === v ? v : BigInt.asIntN(64, BigInt(v)), this.b); return this; }
  f64Const(v) { const b = new Uint8Array(8); new DataView(b.buffer).setFloat64(0, v, true); this.b.push(0x44, ...b); return this; }
  localGet(i) { this.b.push(0x20); uleb(i, this.b); return this; }
  localSet(i) { this.b.push(0x21); uleb(i, this.b); return this; }
  localTee(i) { this.b.push(0x22); uleb(i, this.b); return this; }
  globalGet(i) { this.b.push(0x23); uleb(i, this.b); return this; }
  globalSet(i) { this.b.push(0x24); uleb(i, this.b); return this; }
  block(bt) { this.b.push(0x02, ...blocktype(bt)); return this; }
  loop(bt) { this.b.push(0x03, ...blocktype(bt)); return this; }
  if(bt) { this.b.push(0x04, ...blocktype(bt)); return this; }
  else() { this.b.push(0x05); return this; }
  end() { this.b.push(0x0b); return this; }
  br(depth) { this.b.push(0x0c); uleb(depth, this.b); return this; }
  brIf(depth) { this.b.push(0x0d); uleb(depth, this.b); return this; }
  brTable(depths, dflt) { this.b.push(0x0e, ...vec(depths, (d) => uleb(d)), ...uleb(dflt)); return this; }
  return() { this.b.push(0x0f); return this; }
  call(f) { this.b.push(0x10); uleb(f, this.b); return this; }
  callIndirect(type, table = 0) { this.b.push(0x11); uleb(type, this.b); uleb(table, this.b); return this; }
  returnCall(f) { this.b.push(0x12); uleb(f, this.b); return this; }
  returnCallIndirect(type, table = 0) { this.b.push(0x13); uleb(type, this.b); uleb(table, this.b); return this; }
  /** A load or store by name (`i64_load`, `i32_store8`, ...), with an offset and an optional memory index. */
  mem(opName, offset = 0, memory = 0, align) {
    const [code, natural] = MEM_OPS[opName];
    const a = align ?? natural;
    this.b.push(code);
    if (memory) { uleb(a | 0x40, this.b); uleb(memory, this.b); } else uleb(a, this.b);
    uleb(offset, this.b);
    return this;
  }
  memorySize(memory = 0) { this.b.push(0x3f); uleb(memory, this.b); return this; }
  memoryGrow(memory = 0) { this.b.push(0x40); uleb(memory, this.b); return this; }
  /** Bulk memory: memory.copy and memory.fill. */
  memoryCopy(dst = 0, src = 0) { this.b.push(0xfc, 10); uleb(dst, this.b); uleb(src, this.b); return this; }
  memoryFill(memory = 0) { this.b.push(0xfc, 11); uleb(memory, this.b); return this; }
  tableGet(t = 0) { this.b.push(0x25); uleb(t, this.b); return this; }
  tableSet(t = 0) { this.b.push(0x26); uleb(t, this.b); return this; }
  refFunc(f) { this.b.push(0xd2); uleb(f, this.b); return this; }
  refNull(t = 'funcref') { this.b.push(0xd0, valtype(t)); return this; }
  /** A 0xfd-prefixed SIMD instruction; loads and stores take a memarg (offset, align), lane ops a lane index. */
  simd(opName, ...imm) {
    const code = SIMD[opName];
    this.b.push(0xfd);
    uleb(code, this.b);
    if (/^v128_(load|store)/.test(opName)) {
      const natural = opName.endsWith('32_zero') ? 2 : opName.endsWith('64_zero') ? 3 : 4;
      uleb(imm[1] ?? natural, this.b); uleb(imm[0] ?? 0, this.b);
    }
    else if (opName === 'v128_const' || opName === 'i8x16_shuffle') this.b.push(...imm[0]);
    else if (opName.includes('_lane')) this.b.push(imm[0]);
    return this;
  }
}

export class Module {
  constructor() {
    this.types = [];
    this.typeKeys = new Map();
    this.imports = [];
    this.funcs = [];      // { type, locals, code }
    this.tables = [];
    this.memories = [];
    this.globals = [];
    this.exports = [];
    this.elems = [];
    this.datas = [];
    this.start = null;
    this.names = []; // [function index, name], for profiles
    this.counts = { func: 0, table: 0, memory: 0, global: 0 };
  }

  /** A function type index, shared by identical signatures. */
  type(params, results) {
    const enc = [0x60, ...vec(params, (t) => [valtype(t)]), ...vec(results, (t) => [valtype(t)])];
    const key = enc.join(',');
    if (!this.typeKeys.has(key)) { this.typeKeys.set(key, this.types.length); this.types.push(enc); }
    return this.typeKeys.get(key);
  }

  /** Imports must come before definitions of the same kind, since they take the first indexes. */
  importFunc(module, field, type) { return this.addImport(module, field, 'func', uleb(type)); }
  importTable(module, field, { elem = 'funcref', ...lim }) { return this.addImport(module, field, 'table', [valtype(elem), ...limits(lim)]); }
  importMemory(module, field, lim) { return this.addImport(module, field, 'memory', limits(lim)); }
  importGlobal(module, field, type, mutable = false) { return this.addImport(module, field, 'global', [valtype(type), mutable ? 1 : 0]); }

  addImport(module, field, kind, desc) {
    if (this.counts[kind] > this.imports.filter((i) => i.kind === kind).length) throw new Error(`import ${kind} after a definition`);
    this.imports.push({ kind, bytes: [...name(module), ...name(field), KIND[kind], ...desc] });
    return this.counts[kind]++;
  }

  /**
   * Define a function. `locals` lists extra local types; `body` is a Code or a
   * function that fills one. The final `end` is added here.
   */
  func(type, locals, body) {
    const code = body instanceof Code ? body : new Code();
    if (typeof body === 'function') body(code);
    this.funcs.push({ type, locals: locals.map(valtype), code });
    return this.counts.func++;
  }

  table({ elem = 'funcref', ...lim }) { this.tables.push([valtype(elem), ...limits(lim)]); return this.counts.table++; }
  memory(lim) { this.memories.push(limits(lim)); return this.counts.memory++; }

  /** A global with a constant initial value. */
  global(type, mutable, init) {
    const c = new Code();
    if (type === 'i64') c.i64Const(init); else if (type === 'f64') c.f64Const(init); else c.i32Const(init);
    this.globals.push([valtype(type), mutable ? 1 : 0, ...c.b, 0x0b]);
    return this.counts.global++;
  }

  /** Name function `index` in the name section, as profilers show it. */
  funcName(index, s) { this.names.push([index, s]); return this; }

  export(field, kind, index) { this.exports.push([...name(field), KIND[kind], ...uleb(index)]); return this; }

  /** An active element segment at a constant offset of table `table`, or passive / declarative with `mode`. */
  elem(funcIndexes, { offset = 0, table = 0, mode = 'active' } = {}) {
    const fns = vec(funcIndexes, (f) => uleb(f));
    if (mode === 'passive') this.elems.push([1, 0x00, ...fns]);
    else if (mode === 'declarative') this.elems.push([3, 0x00, ...fns]);
    else if (table === 0) this.elems.push([0, ...new Code().i32Const(offset).b, 0x0b, ...fns]);
    else this.elems.push([2, ...uleb(table), ...new Code().i32Const(offset).b, 0x0b, 0x00, ...fns]);
    return this.elems.length - 1;
  }

  /** An active data segment in memory 0 at a constant offset, or a passive one. */
  data(bytes, { offset = 0, passive = false } = {}) {
    this.datas.push(passive ? [1, ...vec([...bytes], (b) => [b])] : [0, ...new Code().i32Const(offset).b, 0x0b, ...vec([...bytes], (b) => [b])]);
    return this.datas.length - 1;
  }

  bytes() {
    // Sections are lists of byte arrays, put together once at the end: a
    // translated region's code is most of a module, and copying it a byte at
    // a time cost more than lifting it.
    const out = [[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]];
    const size = (parts) => parts.reduce((n, p) => n + p.length, 0);
    const section = (id, items, enc = (x) => [x]) => {
      if (!items.length) return;
      const body = [uleb(items.length), ...items.flatMap(enc)];
      out.push([id], uleb(size(body)), ...body);
    };
    section(1, this.types);
    section(2, this.imports, (i) => [i.bytes]);
    section(3, this.funcs, (f) => [uleb(f.type)]);
    section(4, this.tables);
    section(5, this.memories);
    section(6, this.globals);
    section(7, this.exports);
    if (this.start !== null) { const b = uleb(this.start); out.push([8, ...uleb(b.length), ...b]); }
    section(9, this.elems);
    if (this.datas.some((d) => d[0] === 1)) { const b = uleb(this.datas.length); out.push([12, ...uleb(b.length), ...b]); }
    section(10, this.funcs, (f) => {
      // Locals are run-length encoded by type.
      const groups = [];
      for (const t of f.locals) {
        const last = groups[groups.length - 1];
        if (last && last[1] === t) last[0]++; else groups.push([1, t]);
      }
      const body = [vec(groups, ([n, t]) => uleb(n).concat(t)), ...f.code.parts, f.code.b, [0x0b]];
      return [uleb(size(body)), ...body];
    });
    section(11, this.datas);
    if (this.names.length) {
      const sub = vec(this.names, ([i, s]) => [...uleb(i), ...name(s)]);
      const body = [...name('name'), 1, ...uleb(sub.length), ...sub];
      out.push([0, ...uleb(body.length), ...body]);
    }
    const bytes = new Uint8Array(size(out));
    let at = 0;
    for (const p of out) { bytes.set(p, at); at += p.length; }
    return bytes;
  }
}
