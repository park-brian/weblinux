// The terminal screen model of the browser page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Screen, BOLD, INVERSE, fgOf, bgOf, DEFAULT } from '../web/screen.js';

test('text wraps at the last column and scrolls into the scrollback', () => {
  const s = new Screen(3, 5);
  s.write('abcdefg\r\nh\r\ni\r\nj');
  assert.deepEqual(s.text(), ['h', 'i', 'j']);
  assert.deepEqual(s.scrollback.map((l) => l.map((c) => c[0]).join('').trimEnd()), ['abcde', 'fg']);
  s.write('\x1b[2J\x1b[H12345');
  assert.deepEqual([s.row, s.col, s.wrapNext], [0, 4, true]); // the next character wraps, not this one
  s.write('\r\b');
  assert.deepEqual([s.row, s.col], [0, 0]);
});

test('cursor movement, erasing, and the line editor\'s insert and delete', () => {
  const s = new Screen(4, 20);
  s.write('hello world\x1b[5D\x1b[K');
  assert.equal(s.text()[0], 'hello');
  s.write('\x1b[1;3H\x1b[2@XY');
  assert.equal(s.text()[0], 'heXYllo');
  s.write('\x1b[1;1H\x1b[3P');
  assert.equal(s.text()[0], 'Yllo');
  s.write('\x1b[3;5Hx\x1b[1J');
  assert.deepEqual(s.text(), ['', '', '', '']);
  s.write('\x1b[2;2Hab\x1b[1;1H\x1b[0J');
  assert.deepEqual(s.text(), ['', '', '', '']);
});

test('colours and attributes, including 256-colour codes', () => {
  const s = new Screen(2, 10);
  s.write('\x1b[1;31mR\x1b[0;44mB\x1b[7m\x1b[38;5;200mI\x1b[mN');
  const [r, b, i, n] = s.grid[0];
  assert.equal(fgOf(r[1]), 1); assert.ok(r[1] & BOLD);
  assert.equal(bgOf(b[1]), 4); assert.equal(fgOf(b[1]), DEFAULT);
  assert.equal(fgOf(i[1]), 200); assert.ok(i[1] & INVERSE);
  assert.equal(n[1], DEFAULT | (DEFAULT << 9));
});

test('queries get replies: cursor position and device attributes', () => {
  const replies = [];
  const s = new Screen(5, 20, { reply: (x) => replies.push(x) });
  s.write('ab\r\ncde\x1b[6n\x1b[c');
  assert.deepEqual(replies, ['\x1b[2;4R', '\x1b[?1;2c']);
});

test('a scroll region with inserted and deleted lines, as vi and less use', () => {
  const s = new Screen(5, 10);
  s.write('1\r\n2\r\n3\r\n4\r\n5');
  s.write('\x1b[2;4r\x1b[2;1H\x1b[L');
  assert.deepEqual(s.text(), ['1', '', '2', '3', '5']);
  s.write('\x1b[M\x1b[M');
  assert.deepEqual(s.text(), ['1', '3', '', '', '5']);
  s.write('\x1b[4;1Ha\nb'); // a line feed at the region's bottom scrolls only the region
  assert.deepEqual(s.text(), ['1', '', 'a', ' b', '5']);
  assert.equal(s.scrollback.length, 0);
  s.write('\x1b[r\x1b[1;1H\x1bM');
  assert.equal(s.text()[0], '');
});

test('the alternate screen keeps the main one', () => {
  const s = new Screen(2, 10);
  s.write('main');
  s.write('\x1b[?1049h\x1b[Hfull');
  assert.equal(s.text()[0], 'full');
  s.write('\x1b[?1049l');
  assert.equal(s.text()[0], 'main');
  assert.deepEqual([s.row, s.col], [0, 4]);
  s.write('\x1b[?25l');
  assert.equal(s.cursorVisible, false);
});

test('UTF-8 split across writes, titles ignored, and resizing', () => {
  const s = new Screen(3, 10);
  const bytes = new TextEncoder().encode('\x1b]0;title\x07é→');
  s.write(bytes.subarray(0, 11));
  s.write(bytes.subarray(11));
  assert.equal(s.text()[0], 'é→');
  s.write('\r\nline2\r\nline3');
  s.resize(2, 4);
  assert.deepEqual(s.text(), ['line', 'line']);
  assert.equal(s.row, 1);
  s.resize(4, 12);
  assert.deepEqual(s.text(), ['line', 'line', '', '']);
});
