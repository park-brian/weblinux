// node's `url` binding: the browser's URL parser, with the positions of an
// URL's parts in its text, as ada gives them.

const HostURL = URL;
const TYPES = { 'http:': 0, 'https:': 2, 'ws:': 3, 'ftp:': 4, 'wss:': 5, 'file:': 6 };
const NONE = 0xffffffff;

export function urlBinding() {
  const urlComponents = new Uint32Array(9);
  const put = (u) => {
    const href = u.href, c = urlComponents;
    const protocolEnd = u.protocol.length;
    const authority = href.startsWith('//', protocolEnd);
    let at = protocolEnd + (authority ? 2 : 0);
    c[0] = protocolEnd;
    c[1] = c[2] = at;
    if (authority) {
      if (u.username || u.password) {
        c[1] = at += u.username.length;
        if (u.password) at += 1 + u.password.length;
        c[2] = at; // at the '@'
        at++;
      }
      at += u.hostname.length;
    }
    c[3] = at;
    c[4] = u.port === '' ? NONE : +u.port;
    if (authority && u.port !== '') at += 1 + u.port.length;
    if (!authority && href.startsWith('/.//', at)) at += 2;
    c[5] = at;
    // An empty query or fragment ("?" alone) is in the text, though not in the parts.
    const hash = href.indexOf('#', at), q = href.indexOf('?', at);
    c[7] = hash < 0 ? NONE : hash;
    c[6] = q < 0 || (hash >= 0 && q > hash) ? NONE : q;
    c[8] = TYPES[u.protocol] ?? 1;
    return href;
  };
  const invalid = (input, base) => {
    const e = new TypeError('Invalid URL');
    e.code = 'ERR_INVALID_URL';
    e.input = input;
    if (base !== undefined) e.base = base;
    return e;
  };
  const make = (input, base) => { try { return base === undefined ? new HostURL(input) : new HostURL(input, base); } catch { return null; } };
  const ACTIONS = ['protocol', 'host', 'hostname', 'port', 'username', 'password', 'pathname', 'search', 'hash', 'href'];
  const binding = {
    urlComponents,
    parse(input, base, raise) {
      const u = make(input, base);
      if (u) return put(u);
      if (raise) throw invalid(input, base);
      return undefined;
    },
    canParse: (input, base) => make(input, base) !== null,
    getOrigin: (href) => new HostURL(href).origin,
    pathToFileURL(path, windows, base) {
      const p = path.replace(/%/g, '%25').replace(/\\/g, '%5C').replace(/\n/g, '%0A').replace(/\r/g, '%0D').replace(/\t/g, '%09').replace(/\?/g, '%3F').replace(/#/g, '%23');
      return put(new HostURL(`file://${p}`));
    },
    update(href, action, value) {
      const u = new HostURL(href), name = ACTIONS[action];
      if (name === 'href') { const n = make(value); return n ? put(n) : false; }
      u[name] = value;
      return put(u);
    },
    domainToASCII: (s) => { const u = make(`ws://${s}`); return u ? u.hostname : ''; },
    domainToUnicode: (s) => { const u = make(`ws://${s}`); return u ? u.hostname : ''; },
    format(href, hash, unicode, search, auth) {
      const u = new HostURL(href);
      if (!hash) u.hash = '';
      if (!search) u.search = '';
      if (!auth) { u.username = ''; u.password = ''; }
      return u.href;
    },
  };
  return binding;
}
