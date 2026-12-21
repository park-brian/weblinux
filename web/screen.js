// A terminal screen model: the VT100 and xterm control sequences that
// BusyBox's shell, line editor, vi, top and less use, applied to a grid of
// cells. No DOM: terminal.js draws it, and test/screen.test.js runs it in
// Node.
//
// A cell is [character, attribute]. An attribute packs the foreground and
// background colours (0 to 255, or 256 for the default) and the bold,
// underline and inverse bits, so a run of cells with one attribute draws as
// one span.

export const DEFAULT = 256;
export const BOLD = 1 << 18, UNDERLINE = 1 << 19, INVERSE = 1 << 20;
const FG = 0x1ff, BG_SHIFT = 9;
const PLAIN = DEFAULT | (DEFAULT << BG_SHIFT);
export const fgOf = (a) => a & FG;
export const bgOf = (a) => (a >> BG_SHIFT) & FG;

const blank = (attr) => [' ', attr & ~(BOLD | UNDERLINE | INVERSE) | 0];

export class Screen {
  /**
   * @param {number} rows
   * @param {number} cols
   * @param {object} [opts]
   * @param {(s: string) => void} [opts.reply] answers to queries (cursor position, device attributes)
   * @param {number} [opts.scrollback] lines kept above the screen
   */
  constructor(rows = 24, cols = 80, { reply = () => {}, scrollback = 1000 } = {}) {
    this.rows = rows;
    this.cols = cols;
    this.reply = reply;
    this.maxScrollback = scrollback;
    this.scrollback = [];
    this.decoder = new TextDecoder();
    this.reset();
  }

  reset() {
    this.attr = PLAIN;
    this.grid = Array.from({ length: this.rows }, () => this.line());
    this.row = 0;
    this.col = 0;
    this.wrapNext = false; // the cursor sits past the last column until the next character
    this.top = 0;
    this.bottom = this.rows - 1;
    this.saved = { row: 0, col: 0, attr: PLAIN };
    this.cursorVisible = true;
    this.alt = null; // the main screen while the alternate one is shown
    this.state = 'text';
    this.params = '';
    this.dirty = new Set(this.grid.keys());
  }

  line(attr = PLAIN) { return Array.from({ length: this.cols }, () => blank(attr)); }

  /** The screen's text, one string per row, without trailing spaces. */
  text() { return this.grid.map((l) => l.map((c) => c[0]).join('').trimEnd()); }

  /** @param {Uint8Array|string} data */
  write(data) {
    const s = typeof data === 'string' ? data : this.decoder.decode(data, { stream: true });
    for (const ch of s) this.feed(ch);
  }

  resize(rows, cols) {
    if (rows === this.rows && cols === this.cols) return;
    for (const l of this.grid) {
      if (l.length > cols) l.length = cols;
      while (l.length < cols) l.push(blank(PLAIN));
    }
    this.cols = cols;
    // Shrinking pushes the top rows into the scrollback, so the cursor's row stays in view.
    while (this.grid.length > rows) {
      if (this.row > 0) { this.pushScrollback(this.grid.shift()); this.row--; } else this.grid.pop();
    }
    while (this.grid.length < rows) this.grid.push(this.line());
    this.rows = rows;
    this.top = 0;
    this.bottom = rows - 1;
    this.row = Math.min(this.row, rows - 1);
    this.col = Math.min(this.col, cols - 1);
    this.wrapNext = false;
    this.dirty = new Set(this.grid.keys());
  }

  // ---- the parser ----

  feed(ch) {
    const c = ch.codePointAt(0);
    switch (this.state) {
      case 'text':
        if (c === 0x1b) { this.state = 'esc'; return; }
        if (c < 0x20 || c === 0x7f) return this.control(c);
        return this.print(ch);
      case 'esc':
        this.state = 'text';
        if (ch === '[') { this.state = 'csi'; this.params = ''; }
        else if (ch === ']') { this.state = 'osc'; }
        else if (ch === '(' || ch === ')') { this.state = 'charset'; }
        else if (ch === '7') this.saveCursor();
        else if (ch === '8') this.restoreCursor();
        else if (ch === 'D') this.index();
        else if (ch === 'E') { this.col = 0; this.index(); }
        else if (ch === 'M') this.reverseIndex();
        else if (ch === 'c') this.reset();
        return;
      case 'charset': this.state = 'text'; return; // only one character set
      case 'osc': // a window title: ignored up to BEL or ST
        if (c === 7) this.state = 'text';
        else if (c === 0x1b) this.state = 'esc';
        return;
      case 'csi':
        if (c >= 0x40 && c <= 0x7e) { this.state = 'text'; this.csi(ch, this.params); }
        else if (c < 0x20) this.control(c);
        else this.params += ch;
        return;
    }
  }

  control(c) {
    switch (c) {
      case 7: return; // bell
      case 8: if (this.col > 0) this.col--; this.wrapNext = false; return;
      case 9: this.col = Math.min(this.cols - 1, (this.col >> 3) * 8 + 8); this.wrapNext = false; return;
      case 10: case 11: case 12: this.index(); return;
      case 13: this.col = 0; this.wrapNext = false; return;
    }
  }

  print(ch) {
    if (this.wrapNext) { this.col = 0; this.index(); }
    this.grid[this.row][this.col] = [ch, this.attr];
    this.dirty.add(this.row);
    if (this.col === this.cols - 1) this.wrapNext = true;
    else this.col++;
  }

  csi(final, params) {
    const priv = params.startsWith('?');
    const p = (priv ? params.slice(1) : params).split(';').map((x) => parseInt(x, 10));
    const n = (i, def = 1) => (Number.isNaN(p[i]) || p[i] === undefined || p[i] === 0 ? def : p[i]);
    const at = (row, col) => {
      this.row = Math.max(0, Math.min(this.rows - 1, row));
      this.col = Math.max(0, Math.min(this.cols - 1, col));
      this.wrapNext = false;
    };
    switch (final) {
      case 'A': return at(Math.max(this.row - n(0), this.row >= this.top ? this.top : 0), this.col);
      case 'B': return at(Math.min(this.row + n(0), this.row <= this.bottom ? this.bottom : this.rows - 1), this.col);
      case 'C': return at(this.row, this.col + n(0));
      case 'D': return at(this.row, this.col - n(0));
      case 'E': return at(this.row + n(0), 0);
      case 'F': return at(this.row - n(0), 0);
      case 'G': case '`': return at(this.row, n(0) - 1);
      case 'd': return at(n(0) - 1, this.col);
      case 'H': case 'f': return at(n(0) - 1, n(1) - 1);
      case 'J': return this.eraseDisplay(p[0] || 0);
      case 'K': return this.eraseLine(p[0] || 0);
      case 'X': return this.fill(this.row, this.col, Math.min(this.cols, this.col + n(0)));
      case '@': return this.insertChars(n(0));
      case 'P': return this.deleteChars(n(0));
      case 'L': return this.insertLines(n(0));
      case 'M': return this.deleteLines(n(0));
      case 'S': for (let i = 0; i < n(0); i++) this.scrollUp(this.top, this.bottom); return;
      case 'T': for (let i = 0; i < n(0); i++) this.scrollDown(this.top, this.bottom); return;
      case 'm': return this.sgr(params === '' ? [0] : p.map((x) => (Number.isNaN(x) ? 0 : x)));
      case 'r':
        this.top = n(0) - 1;
        this.bottom = Math.min(this.rows, n(1, this.rows)) - 1;
        if (this.top >= this.bottom) { this.top = 0; this.bottom = this.rows - 1; }
        return at(0, 0);
      case 's': return this.saveCursor();
      case 'u': return this.restoreCursor();
      case 'n':
        if (p[0] === 6) this.reply(`\x1b[${this.row + 1};${this.col + 1}R`);
        else if (p[0] === 5) this.reply('\x1b[0n');
        return;
      case 'c': if (!priv && !params.startsWith('>')) this.reply('\x1b[?1;2c'); return;
      case 'h': case 'l': {
        const on = final === 'h';
        if (!priv) return;
        for (const mode of p) {
          if (mode === 25) this.cursorVisible = on;
          else if (mode === 1049 || mode === 47 || mode === 1047) this.altScreen(on);
        }
        return;
      }
    }
  }

  sgr(codes) {
    let a = this.attr;
    for (let i = 0; i < codes.length; i++) {
      const c = codes[i];
      if (c === 0) a = PLAIN;
      else if (c === 1) a |= BOLD;
      else if (c === 4) a |= UNDERLINE;
      else if (c === 7) a |= INVERSE;
      else if (c === 22) a &= ~BOLD;
      else if (c === 24) a &= ~UNDERLINE;
      else if (c === 27) a &= ~INVERSE;
      else if (c >= 30 && c <= 37) a = (a & ~FG) | (c - 30);
      else if (c >= 90 && c <= 97) a = (a & ~FG) | (c - 90 + 8);
      else if (c === 39) a = (a & ~FG) | DEFAULT;
      else if (c >= 40 && c <= 47) a = (a & ~(FG << BG_SHIFT)) | ((c - 40) << BG_SHIFT);
      else if (c >= 100 && c <= 107) a = (a & ~(FG << BG_SHIFT)) | ((c - 100 + 8) << BG_SHIFT);
      else if (c === 49) a = (a & ~(FG << BG_SHIFT)) | (DEFAULT << BG_SHIFT);
      else if ((c === 38 || c === 48) && codes[i + 1] === 5) {
        const v = codes[i + 2] & 0xff;
        a = c === 38 ? (a & ~FG) | v : (a & ~(FG << BG_SHIFT)) | (v << BG_SHIFT);
        i += 2;
      } else if ((c === 38 || c === 48) && codes[i + 1] === 2) i += 4; // 24-bit colour: not kept
    }
    this.attr = a;
  }

  // ---- editing ----

  fill(row, from, to) {
    const l = this.grid[row];
    for (let c = from; c < to; c++) l[c] = blank(this.attr);
    this.dirty.add(row);
  }

  eraseDisplay(mode) {
    if (mode === 0) { this.eraseLine(0); for (let r = this.row + 1; r < this.rows; r++) this.fill(r, 0, this.cols); }
    else if (mode === 1) { this.eraseLine(1); for (let r = 0; r < this.row; r++) this.fill(r, 0, this.cols); }
    else if (mode === 2 || mode === 3) for (let r = 0; r < this.rows; r++) this.fill(r, 0, this.cols);
    if (mode === 3) this.scrollback = [];
  }

  eraseLine(mode) {
    if (mode === 0) this.fill(this.row, this.col, this.cols);
    else if (mode === 1) this.fill(this.row, 0, this.col + 1);
    else this.fill(this.row, 0, this.cols);
  }

  insertChars(n) {
    const l = this.grid[this.row];
    l.splice(this.col, 0, ...Array.from({ length: n }, () => blank(this.attr)));
    l.length = this.cols;
    this.dirty.add(this.row);
  }

  deleteChars(n) {
    const l = this.grid[this.row];
    l.splice(this.col, Math.min(n, this.cols - this.col));
    while (l.length < this.cols) l.push(blank(this.attr));
    this.dirty.add(this.row);
  }

  insertLines(n) {
    if (this.row < this.top || this.row > this.bottom) return;
    for (let i = 0; i < n; i++) this.scrollDown(this.row, this.bottom);
  }

  deleteLines(n) {
    if (this.row < this.top || this.row > this.bottom) return;
    for (let i = 0; i < n; i++) this.scrollUp(this.row, this.bottom);
  }

  scrollUp(top, bottom) {
    const gone = this.grid.splice(top, 1)[0];
    this.grid.splice(bottom, 0, this.line(this.attr));
    if (top === 0 && !this.alt) this.pushScrollback(gone);
    for (let r = top; r <= bottom; r++) this.dirty.add(r);
  }

  scrollDown(top, bottom) {
    this.grid.splice(bottom, 1);
    this.grid.splice(top, 0, this.line(this.attr));
    for (let r = top; r <= bottom; r++) this.dirty.add(r);
  }

  pushScrollback(line) {
    this.scrollback.push(line);
    if (this.scrollback.length > this.maxScrollback) this.scrollback.shift();
  }

  /** Line feed: down a row, scrolling the region at its bottom. */
  index() {
    this.wrapNext = false;
    if (this.row === this.bottom) this.scrollUp(this.top, this.bottom);
    else if (this.row < this.rows - 1) this.row++;
  }

  reverseIndex() {
    this.wrapNext = false;
    if (this.row === this.top) this.scrollDown(this.top, this.bottom);
    else if (this.row > 0) this.row--;
  }

  saveCursor() { this.saved = { row: this.row, col: this.col, attr: this.attr }; }
  restoreCursor() { ({ row: this.row, col: this.col, attr: this.attr } = this.saved); this.wrapNext = false; }

  altScreen(on) {
    if (on && !this.alt) {
      this.alt = { grid: this.grid, row: this.row, col: this.col };
      this.grid = Array.from({ length: this.rows }, () => this.line());
    } else if (!on && this.alt) {
      ({ grid: this.grid, row: this.row, col: this.col } = this.alt);
      this.alt = null;
    } else return;
    this.dirty = new Set(this.grid.keys());
  }
}
