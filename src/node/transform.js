// ES modules as functions.
//
// The browser's own `import` cannot be used for the guest's files: it knows
// only URLs, never waits for node's resolution, and cannot be run from
// load(). So a module's text becomes a function: its imports become
// variables that the modules imported set, its exports calls that pass values
// on, and the rest stays as it was, on the same lines, so that it runs as fast
// as any code and errors point at the right place.
//
//   import a, { b as c } from 'x'; export let n = 1; n++;      becomes
//   let a, c; ... let n = 1; $wl_e('n', n); $wl_w(n++, 'n', n);
//
// It is a generator that first exports the functions and `var`s it declares,
// which exist before the module runs, then waits at `yield` to be run: modules that
// import each other rely on that order.

/** Every binding name in a pattern. */
function names(p, out = []) {
  switch (p?.type) {
    case 'Identifier': out.push(p.name); break;
    case 'ObjectPattern': for (const q of p.properties) names(q.type === 'RestElement' ? q.argument : q.value, out); break;
    case 'ArrayPattern': for (const q of p.elements) names(q, out); break;
    case 'AssignmentPattern': names(p.left, out); break;
    case 'RestElement': names(p.argument, out); break;
  }
  return out;
}
/** The names a pattern assigns to, member expressions left out. */
const assigned = names;

const isFunction = (n) => n.type === 'FunctionDeclaration' || n.type === 'FunctionExpression' || n.type === 'ArrowFunctionExpression';

/** The names a function or block declares, for shadowing. */
function declared(node, out = new Set()) {
  const visit = (n, top) => {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) { for (const x of n) visit(x, false); return; }
    if (typeof n.type !== 'string') return;
    if (n.type === 'VariableDeclaration') for (const d of n.declarations) names(d.id).forEach((x) => out.add(x));
    if ((n.type === 'FunctionDeclaration' || n.type === 'ClassDeclaration') && n.id && !top) out.add(n.id.name);
    if (!top && (isFunction(n) || n.type === 'ClassDeclaration')) return;
    for (const k in n) if (k !== 'type' && k !== 'start' && k !== 'end') { const v = n[k]; if (v && typeof v === 'object') visit(v, false); }
  };
  if (isFunction(node)) { for (const p of node.params) names(p).forEach((x) => out.add(x)); if (node.id && node.type === 'FunctionExpression') out.add(node.id.name); visit(node.body, true); } else visit(node, true);
  return out;
}

/** Text edits, applied in one go. */
class Edits {
  constructor(source) { this.source = source; this.list = []; }
  put(at, text, end = at) { this.list.push({ at, end, text, order: end > at ? Infinity : this.list.length }); }
  /** What closes something, after all it was put around: the innermost comes first. */
  close(at, text) { this.list.push({ at, end: at, text, order: -this.list.length - 1 }); }
  toString() {
    this.list.sort((a, b) => a.at - b.at || (a.order === b.order ? 0 : a.order - b.order));
    let out = '', at = 0;
    for (const e of this.list) { if (e.at < at) continue; out += this.source.slice(at, e.at) + e.text; at = e.end; }
    return out + this.source.slice(at);
  }
}
/** The line breaks in a piece of text that goes, so later lines keep their numbers. */
const breaks = (s) => s.replace(/[^\n]+/g, '');

const q = JSON.stringify;
const NEEDS_WALK = /\bimport\s*(?:\(|\.\s*meta|\/\*)/;

/** import() and import.meta anywhere in `ast`, and what `assign` names being assigned to become. */
function walkInner(ast, edits, assign, meta) {
  const scopes = [];
  const free = (name) => !scopes.some((s) => s.has(name));
  const wrap = (n, target) => {
    const hit = [...new Set(target)].filter((x) => assign.has(x) && free(x));
    if (!hit.length) return;
    edits.put(n.start, '$wl_w(');
    edits.close(n.end, `${hit.map((x) => assign.get(x).map((as) => `, ${q(as)}, ${x}`).join('')).join('')})`);
  };
  const visit = (n, parent) => {
    if (Array.isArray(n)) { for (const x of n) if (x) visit(x, parent); return; }
    if (!n || typeof n.type !== 'string') return;
    let scoped = false;
    if (assign?.size && isFunction(n)) { scopes.push(declared(n)); scoped = true; }
    switch (n.type) {
      case 'ImportExpression': edits.put(n.start, '$wl_import', n.start + 6); break;
      case 'MetaProperty': if (meta && n.meta.name === 'import') edits.put(n.start, '$wl_meta', n.end); break;
      case 'AssignmentExpression': if (assign?.size) wrap(n, assigned(n.left)); break;
      case 'ForOfStatement': case 'ForInStatement': {
        const hit = assign?.size && n.left.type !== 'VariableDeclaration' ? assigned(n.left).filter((x) => assign.has(x) && free(x)) : [];
        if (hit.length) { edits.put(n.body.start, `{ ${hit.map((x) => assign.get(x).map((as) => `$wl_e(${q(as)}, ${x}); `).join('')).join('')}`); edits.close(n.body.end, ' }'); }
        break;
      }
      case 'UpdateExpression': if (assign?.size) wrap(n, assigned(n.argument)); break;
    }
    for (const k in n) if (k !== 'type' && k !== 'start' && k !== 'end') { const v = n[k]; if (v && typeof v === 'object') visit(v, n); }
    if (scoped) scopes.pop();
  };
  visit(ast, null);
}

/** Whether a module's own code (not its functions') awaits. */
function awaits(ast) {
  let found = false;
  const visit = (n) => {
    if (found || !n || typeof n !== 'object') return;
    if (Array.isArray(n)) { n.forEach(visit); return; }
    if (n.type === 'AwaitExpression' || (n.type === 'ForOfStatement' && n.await)) { found = true; return; }
    if (isFunction(n)) return;
    for (const k in n) { const v = n[k]; if (v && typeof v === 'object') visit(v); }
  };
  visit(ast);
  return found;
}

const strip = (s) => (s.startsWith('#!') ? `//${s.slice(2)}` : s); // the same length

/**
 * @param {object} acorn
 * @param {string} source
 * @returns {{code: string, requests: {specifier: string, attributes: object}[], imports: object[], exports: string[], reexports: object[], stars: number[], async: boolean}}
 *   `code` is a generator function expression (async if it awaits) of ($wl_e, $wl_w, $wl_meta, $wl_import, $wl_set): `$wl_set[i](v)` sets import i
 */
export function transformModule(acorn, source) {
  source = strip(source);
  const ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true });
  const edits = new Edits(source);
  const requests = [], byKey = new Map(), imports = [], exports = [], reexports = [], stars = [];
  const request = (n) => {
    const attributes = { __proto__: null };
    for (const a of n.attributes ?? []) attributes[a.key.name ?? a.key.value] = a.value.value;
    const key = `${n.source.value}\0${q(attributes)}`;
    if (!byKey.has(key)) { byKey.set(key, requests.length); requests.push({ specifier: n.source.value, attributes, phase: 2 }); }
    return byKey.get(key);
  };
  const local = new Map();   // local name -> names it is exported as
  const hoisted = [];        // [exported as, local], for functions
  const functions = new Set();
  const add = (name, as) => { exports.push(as); if (local.has(name)) local.get(name).push(as); else local.set(name, [as]); };
  const drop = (n) => edits.put(n.start, breaks(source.slice(n.start, n.end)), n.end);
  const label = (x) => x.name ?? x.value;

  // What is declared, and what is exported under which names.
  const vars = [];
  for (const n of ast.body) {
    const d = n.type === 'ExportNamedDeclaration' ? n.declaration : n;
    if (n.type === 'ImportDeclaration') {
      const from = request(n);
      for (const s of n.specifiers) imports.push({ from, name: s.type === 'ImportDefaultSpecifier' ? 'default' : s.type === 'ImportNamespaceSpecifier' ? '*' : label(s.imported), local: s.local.name });
      drop(n);
    } else if (n.type === 'ExportAllDeclaration') {
      const from = request(n);
      if (n.exported) { exports.push(label(n.exported)); reexports.push({ from, name: '*', as: label(n.exported) }); } else stars.push(from);
      drop(n);
    } else if (n.type === 'ExportNamedDeclaration') {
      if (n.source) {
        const from = request(n);
        for (const s of n.specifiers) { exports.push(label(s.exported)); reexports.push({ from, name: label(s.local), as: label(s.exported) }); }
        drop(n);
      } else if (d) {
        edits.put(n.start, '', d.start);
        if (d.type === 'VariableDeclaration') d.declarations.forEach((x) => names(x.id).forEach((y) => add(y, y)));
        else add(d.id.name, d.id.name);
      } else { for (const s of n.specifiers) add(label(s.local), label(s.exported)); drop(n); }
    }
    if (d?.type === 'FunctionDeclaration' && d.id) functions.add(d.id.name);
    if (d?.type === 'VariableDeclaration' || d?.type === 'ClassDeclaration') vars.push(d);
  }
  const importNames = new Set(imports.map((i) => i.local));
  for (const [name, as] of [...local]) {
    if (importNames.has(name)) { // an import exported again
      const i = imports.find((x) => x.local === name);
      for (const a of as) reexports.push({ from: i.from, name: i.name, as: a });
      local.delete(name);
    } else if (functions.has(name)) for (const a of as) hoisted.push([a, name]);
  }
  // A `var` is there from the start, undefined.
  for (const d of vars) if (d.kind === 'var') for (const x of d.declarations.flatMap((y) => names(y.id))) for (const a of local.get(x) ?? []) hoisted.push([a, x]);
  const say = (name) => local.get(name).map((as) => `$wl_e(${q(as)}, ${name});`).join('');
  // Values are passed on after the declaration that makes them.
  for (const d of vars) {
    const mine = (d.type === 'ClassDeclaration' ? [d.id.name] : d.declarations.flatMap((x) => names(x.id))).filter((x) => local.has(x));
    if (mine.length) edits.put(d.end, `;${mine.map(say).join('')}`);
  }
  for (const n of ast.body) if (n.type === 'ExportDefaultDeclaration') {
    exports.push('default');
    const d = n.declaration;
    if (d.type === 'FunctionDeclaration') {
      if (d.id) { edits.put(n.start, '', d.start); hoisted.push(['default', d.id.name]); (local.get(d.id.name) ?? local.set(d.id.name, []).get(d.id.name)).push('default'); } else {
        const open = source.indexOf('(', d.start);
        edits.put(n.start, '', d.start);
        edits.put(open, ' $wl_default');
        hoisted.push(['default', '$wl_name($wl_default)']);
      }
    } else if (d.type === 'ClassDeclaration' && d.id) { edits.put(n.start, '', d.start); edits.put(d.end, `;$wl_e("default", ${d.id.name});`); (local.get(d.id.name) ?? local.set(d.id.name, []).get(d.id.name)).push('default'); } else {
      edits.put(n.start, '$wl_e("default", {default: ', d.start);
      edits.put(d.end, '}.default);', n.end);
    }
  }
  // Exported variables that are assigned to again.
  const mutable = new Map([...local]);
  if (mutable.size || NEEDS_WALK.test(source)) {
    const again = new Map([...mutable].filter(([name]) => new RegExp(`(?:^|[^\\w$.])${name.replace(/\$/g, '\\$')}\\s*(?:[-+*/%&|^]|\\*\\*|<<|>>>?|&&|\\|\\||\\?\\?)?=(?!=)|(?:\\+\\+|--)\\s*${name.replace(/\$/g, '\\$')}|${name.replace(/\$/g, '\\$')}\\s*(?:\\+\\+|--)|[\\[{,]\\s*${name.replace(/\$/g, '\\$')}\\s*[,}\\]=]`).test(source)));
    if (again.size || NEEDS_WALK.test(source)) walkInner(ast, edits, again, true);
  }
  const isAsync = /\bawait\b/.test(source) && awaits(ast);
  const head = `${imports.length ? `let ${imports.map((i) => i.local).join(', ')}; ` : ''}$wl_set.push(${imports.map((i) => `($wl_v) => { ${i.local} = $wl_v; }`).join(', ')}); ${hoisted.map(([as, name]) => `$wl_e(${q(as)}, ${name}); `).join('')}yield; `;
  return { code: `(${isAsync ? 'async ' : ''}function* ($wl_e, $wl_w, $wl_name, $wl_meta, $wl_import, $wl_set) {"use strict"; ${head}${edits}\n})`, requests, imports, exports: [...new Set(exports)], reexports, stars, async: isAsync };
}

/** A script with its import() calls turned into `$wl_import`'s. */
export function transformScript(acorn, source, options = {}) {
  if (!NEEDS_WALK.test(source)) return source;
  let ast;
  try { ast = acorn().parse(source, { ecmaVersion: 'latest', sourceType: 'script', allowReturnOutsideFunction: true, allowHashBang: true, allowAwaitOutsideFunction: false, ...options }); } catch { return source; }
  const edits = new Edits(source);
  walkInner(ast, edits, null, false);
  return edits.toString();
}
