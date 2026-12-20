import { test } from 'node:test';
import assert from 'node:assert/strict';
import { X87, unpack } from '../src/x86/x87.js';

const f = () => new X87({ flags: 0 });
const ext = (x) => f().fromNumber(x);
const num = (fpu, raw) => fpu.toNumber(raw);

test('exact extended results, rounded once', () => {
  const fpu = f();
  // 1/3 in extended precision is 0x3ffd aaaa...aaab with round-to-nearest.
  assert.equal(fpu.div(fpu.fromInt(1n), fpu.fromInt(3n)), (0x3ffdn << 64n) | 0xaaaaaaaaaaaaaaabn);
  fpu.cw = (fpu.cw & ~0xc00) | 0x400; // round down
  assert.equal(fpu.div(fpu.fromInt(1n), fpu.fromInt(3n)), (0x3ffdn << 64n) | 0xaaaaaaaaaaaaaaaan);
});

test('precision control rounds to double', () => {
  const fpu = f();
  fpu.cw = (fpu.cw & ~0x300) | 0x200;
  const third = fpu.div(fpu.fromInt(1n), fpu.fromInt(3n));
  assert.equal(num(fpu, third), 1 / 3);
  assert.equal(third & 0x7ffn, 0n); // low 11 bits are zero at 53-bit precision
});

test('double and float conversions round trip', () => {
  const fpu = f();
  for (const x of [0, -0, 1, -2.5, Math.PI, 1e308, 5e-324, Infinity, -Infinity]) assert.ok(Object.is(num(fpu, ext(x)), x), String(x));
  assert.equal(fpu.toFloat(ext(0.1)), 0x3dcccccd);
  assert.ok(Number.isNaN(num(fpu, ext(NaN))));
});

test('invalid operations give the indefinite NaN', () => {
  const fpu = f();
  const inf = ext(Infinity);
  const r = fpu.add(inf, ext(-Infinity));
  assert.equal(r, (1n << 79n) | (0x7fffn << 64n) | (3n << 62n));
  assert.ok(fpu.sw & 1);
});

test('sqrt and integer conversion', () => {
  const fpu = f();
  assert.equal(num(fpu, fpu.sqrt(fpu.fromInt(2n))), Math.SQRT2);
  assert.equal(fpu.toInt(ext(2.5), 32), 2n);       // nearest even
  assert.equal(fpu.toInt(ext(-2.5), 32, 3), -2n);  // truncate
  assert.equal(fpu.toInt(ext(1e10), 32), null);    // out of range
});

test('constants load correctly rounded', () => {
  const fpu = f();
  fpu.push(0n);
  fpu.d9(0x2b, () => assert.fail()); // fldpi
  assert.equal(fpu.st(0), (0x4000n << 64n) | 0xc90fdaa22168c235n);
  assert.equal(unpack(fpu.st(1)).k, 'zero');
});
