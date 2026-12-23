// The guest's side of native addons (addon.js): a program that has every
// function of Node-API, for the addon to be linked with, and does what it is
// told. It is written here byte by byte, as nothing that runs this has an
// assembler: each function loads its number and goes to `common`, which asks
// the hosted process, by one system call, what to do.

const IMPORTS = ['__libc_start_main', 'dlopen', 'dlsym', 'dlerror', 'malloc', 'free'];
/** The order the program's first question gives the addresses in. */
export const GUEST = Object.fromEntries(IMPORTS.map((n, i) => [n, i]));
export const NR_ADDON = 6000;

/** Functions any thread may call, which the kernel answers itself (host.js). */
export const TSFN_CALL = 0, TSFN_ACQUIRE = 1, TSFN_RELEASE = 2, TSFN_CONTEXT = 3;
export const FUNCTIONS = [
  'napi_call_threadsafe_function', 'napi_acquire_threadsafe_function', 'napi_release_threadsafe_function', 'napi_get_threadsafe_function_context',
  ...`acquire add_async_cleanup_hook add_env_cleanup_hook add_finalizer adjust_external_memory async_destroy async_init call_function cancel_async_work
check_object_type_tag close_callback_scope close_escapable_handle_scope close_handle_scope coerce_to_bool coerce_to_number coerce_to_object coerce_to_string
create_array create_array_with_length create_arraybuffer create_async_work create_bigint_int64 create_bigint_uint64 create_bigint_words create_buffer create_buffer_copy
create_dataview create_date create_double create_error create_external create_external_arraybuffer create_external_buffer create_function create_int32 create_int64
create_object create_promise create_range_error create_reference create_string_latin1 create_string_utf16 create_string_utf8 create_symbol create_threadsafe_function
create_type_error create_typedarray create_uint32 define_class define_properties delete_async_work delete_element delete_property delete_reference detach_arraybuffer
escape_handle fatal_error fatal_exception get_all_property_names get_and_clear_last_exception get_array_length get_arraybuffer_info get_boolean get_buffer_info
get_cb_info get_dataview_info get_date_value get_element get_global get_instance_data get_last_error_info get_named_property get_new_target get_node_version get_null
get_property get_property_names get_prototype get_reference_value get_typedarray_info get_undefined get_uv_event_loop get_value_bigint_int64
get_value_bigint_uint64 get_value_bigint_words get_value_bool get_value_double get_value_external get_value_int32 get_value_int64 get_value_string_latin1
get_value_string_utf16 get_value_string_utf8 get_value_uint32 get_version has_element has_named_property has_own_property has_property instanceof is_array
is_arraybuffer is_buffer is_dataview is_date is_detached_arraybuffer is_error is_exception_pending is_promise is_typedarray make_callback module_register
new_instance object_freeze object_seal open_callback_scope open_escapable_handle_scope open_handle_scope queue_async_work ref_threadsafe_function reference_ref
reference_unref reject_deferred remove_async_cleanup_hook remove_env_cleanup_hook remove_wrap resolve_deferred run_script set_element set_instance_data
set_named_property set_property strict_equals throw throw_error throw_range_error throw_type_error type_tag_object typeof unref_threadsafe_function unwrap wrap`.split(/\s+/).slice(1).map((n) => `napi_${n}`),
  ...`create_buffer_from_arraybuffer create_external_sharedarraybuffer create_external_string_latin1 create_external_string_utf16 create_property_key_latin1
create_property_key_utf16 create_property_key_utf8 create_sharedarraybuffer create_syntax_error get_module_file_name is_sharedarraybuffer post_finalizer symbol_for throw_syntax_error`.split(/\s+/).map((n) => `node_api_${n}`),
];

const hex = (s) => Uint8Array.from(s.replace(/\s+/g, '').match(/../g), (x) => parseInt(x, 16));

// common(eax: the function's number): keep its arguments in a block on the
// stack, and ask. The answer is a result to return, in the block, or a
// function to call, whose result is the next question (-2).
const COMMON = hex(`
55 4889e5 4883ec40                push rbp; mov rbp, rsp; sub rsp, 64
48893c24 4889742408 4889542410    mov [rsp], rdi; [rsp+8], rsi; [rsp+16], rdx
48894c2418 4c89442420 4c894c2428  mov [rsp+24], rcx; [rsp+32], r8; [rsp+40], r9
f20f11442430                      movsd [rsp+48], xmm0
488d4d10 48894c2438               lea rcx, [rbp+16]; mov [rsp+56], rcx    (arguments on the stack)
89c7                              mov edi, eax
4889e6 b870170000 0f05            again: mov rsi, rsp; mov eax, 6000; syscall
85c0 742c                         test eax, eax; jz done
488b7c2408 488b742410 488b542418  mov rdi, [rsp+8]; rsi, [rsp+16]; rdx, [rsp+24]
488b4c2420 4c8b442428 4c8b4c2430  mov rcx, [rsp+32]; r8, [rsp+40]; r9, [rsp+48]
ff1424 48890424                   call [rsp]; mov [rsp], rax
bffeffffff ebc6                   mov edi, -2; jmp again
488b0424 c9 c3                    done: mov rax, [rsp]; leave; ret
`.replace(/ {2,}.*$/gm, ''));
const START = hex(`
4883ec08                          main: sub rsp, 8
488d3d00000000 b8ffffffff         lea rdi, [rip+imports]; mov eax, -1
e800000000                        call common                              (never returns)
31c0 4883c408 c3                  xor eax, eax; add rsp, 8; ret
31ed 4989d1 5e 4889e2 4883e4f0    start: xor ebp, ebp; mov r9, rdx; pop rsi; mov rdx, rsp; and rsp, -16
50 54 4531c0 31c9                 push rax; push rsp; xor r8d, r8d; xor ecx, ecx
488d3dc9ffffff ff1500000000 f4    lea rdi, [rip+main]; call [rip+__libc_start_main]; hlt
`.replace(/ {2,}.*$/gm, ''));
const LEA = 4 + 3, CALL = 4 + 7 + 5 + 1, ENTRY = 28, LIBC = START.length - 5; // offsets in START

/** The program, for a loader and the libraries `needed` that have the imports. */
export function buildStub({ interpreter, needed }) {
  const enc = new TextEncoder();
  let strings = '\0';
  const str = (s) => { const at = strings.length; strings += `${s}\0`; return at; };
  const symbols = [...IMPORTS, ...FUNCTIONS], names = symbols.map(str), libraries = needed.map(str);
  const HEAD = 64 + 6 * 56, count = symbols.length + 1;
  // Read and written: tables. On pages of their own: code.
  let at = HEAD;
  const place = (size, align = 8) => { const p = Math.ceil(at / align) * align; at = p + size; return p; };
  const interp = place(interpreter.length + 1), hash = place(4 * (2 + 1 + count)), symtab = place(24 * count), strtab = place(strings.length);
  const rela = place(24 * IMPORTS.length), dynamic = place(16 * (9 + needed.length)), got = place(8 * IMPORTS.length), dataEnd = at;
  const code = place(0, 4096), start = code + COMMON.length, stubs = start + START.length, size = stubs + 10 * FUNCTIONS.length;
  const u8 = new Uint8Array(size), dv = new DataView(u8.buffer);
  const w16 = (p, v) => dv.setUint16(p, v, true), w32 = (p, v) => dv.setUint32(p, v, true), w64 = (p, v) => dv.setBigUint64(p, BigInt(v), true);

  u8.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]); w16(16, 3); w16(18, 62); w32(20, 1); w64(24, start + ENTRY); w64(32, 64); w16(52, 64); w16(54, 56); w16(56, 6); w16(58, 64);
  // The first, of these headers themselves, tells glibc where the program is.
  [[6, 4, 64, 6 * 56, 8], [3, 4, interp, interpreter.length + 1, 1], [1, 6, 0, dataEnd, 4096], [1, 5, code, size - code, 4096], [2, 6, dynamic, 16 * (9 + needed.length), 8], [0x6474e551, 6, 0, 0, 16]]
    .forEach(([type, flags, offset, length, align], i) => { const p = 64 + 56 * i; w32(p, type); w32(p + 4, flags); for (const q of [8, 16, 24]) w64(p + q, offset); w64(p + 32, length); w64(p + 40, length); w64(p + 48, align); });
  u8.set(enc.encode(interpreter), interp);
  u8.set(enc.encode(strings), strtab);
  // One bucket: every symbol is on its chain.
  w32(hash, 1); w32(hash + 4, count); w32(hash + 8, 1);
  for (let i = 1; i < count; i++) w32(hash + 12 + 4 * i, i + 1 < count ? i + 1 : 0);
  symbols.forEach((_, i) => {
    const p = symtab + 24 * (i + 1), mine = i - IMPORTS.length;
    w32(p, names[i]); u8[p + 4] = 0x12; // a global function
    if (mine >= 0) { w16(p + 6, 1); w64(p + 8, stubs + 10 * mine); w64(p + 16, 10); }
  });
  IMPORTS.forEach((_, i) => { const p = rela + 24 * i; w64(p, got + 8 * i); w64(p + 8, (BigInt(i + 1) << 32n) | 6n /* R_X86_64_GLOB_DAT */); });
  [...libraries.map((s) => [1, s]), [4, hash], [5, strtab], [6, symtab], [7, rela], [8, 24 * IMPORTS.length], [9, 24], [10, strings.length], [11, 24], [0, 0]]
    .forEach(([tag, v], i) => { w64(dynamic + 16 * i, tag); w64(dynamic + 16 * i + 8, v); });
  u8.set(COMMON, code);
  u8.set(START, start);
  const relative = (p, target) => dv.setInt32(p, target - (p + 4), true);
  relative(start + LEA, got); relative(start + CALL, code); relative(start + LIBC, got);
  FUNCTIONS.forEach((_, i) => { const p = stubs + 10 * i; u8[p] = 0xb8; w32(p + 1, i); u8[p + 5] = 0xe9; relative(p + 6, code); });
  return u8;
}

/** The loader and the C library a dynamic program of the image uses. */
export function librariesOf(elf) {
  const dv = new DataView(elf.buffer, elf.byteOffset, elf.byteLength), num = (p) => Number(dv.getBigUint64(p, true));
  const text = (p) => { let s = ''; while (elf[p]) s += String.fromCharCode(elf[p++]); return s; };
  const segments = Array.from({ length: dv.getUint16(56, true) }, (_, i) => { const p = num(32) + i * dv.getUint16(54, true); return { type: dv.getUint32(p, true), offset: num(p + 8), vaddr: num(p + 16), size: num(p + 32) }; });
  const offsetOf = (v) => { const s = segments.find((x) => x.type === 1 && v >= x.vaddr && v < x.vaddr + x.size); return v - s.vaddr + s.offset; };
  const dynamic = segments.find((s) => s.type === 2), entries = [];
  for (let p = dynamic.offset; num(p); p += 16) entries.push([num(p), num(p + 8)]);
  const strings = offsetOf(entries.find(([t]) => t === 5)[1]);
  const all = entries.filter(([t]) => t === 1).map(([, s]) => text(strings + s));
  return { interpreter: text(segments.find((s) => s.type === 3).offset), needed: all.filter((n) => /^lib(c|dl)\./.test(n)) };
}
