// Errors as libuv names them.

let map;
export function setErrorMap(entries) { map = new Map(entries); }
export const errorMap = () => map;
export const uvName = (errno) => map.get(errno)?.[0] ?? `Unknown system error ${errno}`;

/** What node::UVException makes. */
export function uvError(errno, syscall, message, path, dest) {
  const code = uvName(errno);
  let s = `${code}: ${message ?? map.get(errno)?.[1] ?? 'unknown error'}, ${syscall}`;
  if (path !== undefined) s += ` '${path}'`;
  if (dest !== undefined) s += ` -> '${dest}'`;
  const e = new Error(s);
  e.errno = errno;
  e.code = code;
  e.syscall = syscall;
  if (path !== undefined) e.path = path;
  if (dest !== undefined) e.dest = dest;
  return e;
}
