// Draws a Screen (screen.js) into an element and turns keys, pastes and
// resizes into what a terminal sends.

import { Screen, BOLD, UNDERLINE, INVERSE, DEFAULT, fgOf, bgOf } from './screen.js';

const PALETTE = ['#000000', '#cd3131', '#0dbc79', '#e5e510', '#2472c8', '#bc3fbc', '#11a8cd', '#e5e5e5',
  '#666666', '#f14c4c', '#23d18b', '#f5f543', '#3b8eea', '#d670d6', '#29b8db', '#ffffff'];
for (let i = 16; i < 232; i++) { const v = i - 16, c = (x) => (x ? x * 40 + 55 : 0); PALETTE.push(`rgb(${c(Math.floor(v / 36))},${c(Math.floor(v / 6) % 6)},${c(v % 6)})`); }
for (let i = 232; i < 256; i++) { const g = (i - 232) * 10 + 8; PALETTE.push(`rgb(${g},${g},${g})`); }

const KEYS = {
  Enter: '\r', Backspace: '\x7f', Tab: '\t', Escape: '\x1b',
  ArrowUp: '\x1b[A', ArrowDown: '\x1b[B', ArrowRight: '\x1b[C', ArrowLeft: '\x1b[D',
  Home: '\x1b[H', End: '\x1b[F', Insert: '\x1b[2~', Delete: '\x1b[3~', PageUp: '\x1b[5~', PageDown: '\x1b[6~',
  F1: '\x1bOP', F2: '\x1bOQ', F3: '\x1bOR', F4: '\x1bOS',
};

/** What a key press sends, or null for keys that send nothing. */
export function keyBytes(e) {
  if (e.ctrlKey && !e.altKey && e.key.length === 1) {
    const k = e.key.toUpperCase().charCodeAt(0);
    if (k >= 0x40 && k <= 0x5f) return String.fromCharCode(k & 0x1f); // ^A to ^Z, ^[, ^\, ^], ^^, ^_
    if (e.key === ' ' || e.key === '2') return '\0';
    return null;
  }
  const s = KEYS[e.key] ?? (e.key.length === 1 || [...e.key].length === 1 ? e.key : null);
  if (s === null) return null;
  return e.altKey ? '\x1b' + s : s;
}

export class Terminal {
  /**
   * @param {HTMLElement} el an empty element to fill; its size sets the terminal's
   * @param {object} opts
   * @param {(s: string) => void} opts.send keys, pastes and replies to queries
   * @param {(rows: number, cols: number) => void} [opts.onResize]
   */
  constructor(el, { send, onResize = () => {} }) {
    this.el = el;
    this.send = send;
    this.onResize = onResize;
    el.tabIndex = 0;
    el.classList.add('term');
    this.measure = document.createElement('span');
    this.measure.textContent = 'W'.repeat(10);
    this.measure.className = 'measure';
    el.append(this.measure);
    this.rowsEl = document.createElement('div');
    el.append(this.rowsEl);
    const { rows, cols } = this.fit();
    this.screen = new Screen(rows, cols, { reply: send });
    this.rowEls = [];
    this.layout();
    el.addEventListener('keydown', (e) => {
      const s = keyBytes(e);
      if (s === null || (e.metaKey && !e.ctrlKey)) return; // leave the browser's own shortcuts
      if (e.ctrlKey && e.shiftKey && (e.key === 'V' || e.key === 'C')) return; // paste and copy
      e.preventDefault();
      this.send(s);
    });
    el.addEventListener('paste', (e) => {
      e.preventDefault();
      this.send(e.clipboardData.getData('text').replace(/\r?\n/g, '\r'));
    });
    new ResizeObserver(() => this.resize()).observe(el);
    this.scheduled = false;
  }

  /** Rows and columns that fit the element. */
  fit() {
    const box = this.measure.getBoundingClientRect();
    this.cellW = box.width / 10 || 8;
    this.cellH = box.height || 16;
    return {
      rows: Math.max(4, Math.floor(this.el.clientHeight / this.cellH)),
      cols: Math.max(20, Math.floor(this.el.clientWidth / this.cellW)),
    };
  }

  resize() {
    const { rows, cols } = this.fit();
    if (rows === this.screen.rows && cols === this.screen.cols) return;
    this.screen.resize(rows, cols);
    this.layout();
    this.onResize(rows, cols);
  }

  layout() {
    while (this.rowEls.length < this.screen.rows) { const d = document.createElement('div'); this.rowsEl.append(d); this.rowEls.push(d); }
    while (this.rowEls.length > this.screen.rows) this.rowEls.pop().remove();
    this.screen.dirty = new Set(this.screen.grid.keys());
    this.draw();
  }

  /** Output from the guest. */
  write(bytes) {
    this.screen.write(bytes);
    if (!this.scheduled) { this.scheduled = true; requestAnimationFrame(() => { this.scheduled = false; this.draw(); }); }
  }

  draw() {
    const s = this.screen;
    if (this.cursorRow !== undefined) s.dirty.add(this.cursorRow);
    s.dirty.add(s.row);
    for (const r of s.dirty) {
      if (r >= s.rows) continue;
      const line = s.grid[r];
      const div = this.rowEls[r];
      div.textContent = '';
      let run = '', attr = -1, cursor = false;
      const flush = () => {
        if (!run) return;
        const span = document.createElement('span');
        span.textContent = run;
        let fg = fgOf(attr), bg = bgOf(attr);
        if (attr & BOLD && fg < 8) fg += 8;
        let fgc = fg === DEFAULT ? null : PALETTE[fg], bgc = bg === DEFAULT ? null : PALETTE[bg];
        if (attr & INVERSE) [fgc, bgc] = [bgc ?? 'var(--bg)', fgc ?? 'var(--fg)'];
        if (fgc) span.style.color = fgc;
        if (bgc) span.style.background = bgc;
        if (attr & BOLD) span.style.fontWeight = 'bold';
        if (attr & UNDERLINE) span.style.textDecoration = 'underline';
        if (cursor) span.className = 'cursor';
        div.append(span);
        run = '';
      };
      for (let c = 0; c < s.cols; c++) {
        const isCursor = s.cursorVisible && r === s.row && c === Math.min(s.col, s.cols - 1);
        if (line[c][1] !== attr || isCursor || cursor) { flush(); attr = line[c][1]; cursor = isCursor; }
        run += line[c][0];
      }
      flush();
    }
    s.dirty.clear();
    this.cursorRow = s.row;
  }
}
