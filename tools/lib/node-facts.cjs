// Run by the guest's own node (tools/build-node-lib.js, with --expose-internals):
// writes its JavaScript library, and what its native bindings hold, for
// src/node to give that library the same bindings in a browser.

const { internalBinding } = require('internal/test/binding');
const fs = require('node:fs');

const BINDINGS = ['async_wrap', 'cares_wrap', 'contextify', 'tcp_wrap', 'pipe_wrap', 'udp_wrap', 'performance', 'http_parser', 'http2', 'module_wrap', 'worker', 'zlib', 'buffer', 'util',
  'errors', 'task_queue', 'v8', 'string_decoder', 'mksnapshot', 'report', 'inspector', 'crypto', 'serdes', 'block_list'];

const plain = (v) => (typeof v === 'bigint' ? `big${v}` : typeof v === 'symbol' ? String(v) : v);

/** A value as JSON can hold it; a class as `fn:` and the names of its methods. */
function describe(v) {
  if (typeof v === 'function') return `fn${v.prototype ? `:${Object.getOwnPropertyNames(v.prototype)}` : ''}`;
  if (ArrayBuffer.isView(v)) return `${v.constructor.name}(${v.length})`;
  if (v && typeof v === 'object' && !Array.isArray(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]));
  return plain(v);
}

function shape(name) {
  const binding = internalBinding(name), out = {};
  for (const k of Object.getOwnPropertyNames(binding)) {
    try { out[k] = describe(binding[k]); } catch { /* a getter that needs an instance */ }
  }
  return out;
}

const options = internalBinding('options'), uv = internalBinding('uv'), util = internalBinding('util'), builtins = internalBinding('builtins');
const info = options.getCLIOptionsInfo(), values = options.getCLIOptionsValues();
const opts = values instanceof Map ? Object.fromEntries(values) : { ...values };
opts['--expose-internals'] = false; opts['--no-expose-internals'] = true;

const facts = {
  // Packages tell musl from glibc by the report's header.
  report: { header: Object.fromEntries(Object.entries(process.report.getReport().header).filter(([k]) => /^(glibc|nodejsVersion|wordSize|arch|platform|componentVersions|release)/.test(k))) },
  versions: process.versions, release: process.release,
  constants: internalBinding('constants'), config: internalBinding('config'),
  natives: builtins.builtinIds, builtinsConfig: builtins.config,
  uv: [...uv.getErrorMap()], uvc: Object.fromEntries(Object.entries(uv).filter(([, v]) => typeof v === 'number')),
  util: util.constants, priv: Object.keys(util.privateSymbols), sym: Object.keys(internalBinding('symbols')),
  opts, info: { options: [...info.options], aliases: [...info.aliases] },
  envSettings: options.envSettings, types: options.types, embed: options.getEmbedderOptions(),
};
for (const name of BINDINGS) facts[`b_${name}`] = shape(name);

fs.writeFileSync(process.argv[2], JSON.stringify({ facts, sources: process.binding('natives') }, (k, v) => (typeof v === 'bigint' ? `big${v}` : v)));
