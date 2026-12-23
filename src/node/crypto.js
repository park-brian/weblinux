// node's `crypto` binding: digests, MACs, key derivation and random bytes.
// Ciphers and key pairs are still to come, and say so when used.

import { crypto as webCrypto } from './browser.js';
import { fromShape } from './core.js';
import { AsyncWrap } from './wrap.js';
import { complete, ref, unref } from './loop.js';
import { Digest, Hmac, digestNames, isDigest, pbkdf2, hkdf, scrypt } from './hash.js';
import { decodeBytes, encodeString, toBuffer } from './buffer.js';

const hostRandom = webCrypto.getRandomValues.bind(webCrypto);
const bytesOf = (x) => (typeof x === 'string' ? encodeString(x, 'utf8') : x instanceof ArrayBuffer || x instanceof SharedArrayBuffer ? new Uint8Array(x) : new Uint8Array(x.buffer, x.byteOffset, x.byteLength));
const out = (b, encoding) => (encoding && encoding !== 'buffer' ? decodeBytes(b, encoding) : toBuffer(b));
const opensslError = (message, code) => Object.assign(new Error(message), { code });
const digestOf = (name) => { if (!isDigest(name)) throw opensslError('Digest method not supported', 'ERR_OSSL_EVP_UNSUPPORTED'); return new Digest(name); };

export function cryptoBinding({ facts, fipsNames = digestNames }) {
  const F = facts.b_crypto, ASYNC = F.kCryptoJobAsync;
  // Whatever is not done below exists, so that node's modules load, and fails when used.
  const b = fromShape('crypto', F);

  class Hash {
    constructor(algorithm, length) { this.h = algorithm instanceof Hash ? algorithm.h.copy() : digestOf(algorithm); Object.defineProperty(this, 'h', { enumerable: false }); if (length !== undefined && length !== this.h.size) throw opensslError('Unsupported state or unable to authenticate', 'ERR_OSSL_EVP_NOT_XOF_OR_INVALID_LENGTH'); }
    update(data, encoding) { this.h.update(typeof data === 'string' ? encodeString(data, encoding ?? 'utf8') : bytesOf(data)); return true; }
    digest(encoding) { this.done ??= this.h.digest(); return out(this.done, encoding); }
  }
  class HmacHandle {
    init(name, key) { if (!isDigest(name)) throw opensslError(`Invalid digest: ${name}`, 'ERR_CRYPTO_INVALID_DIGEST'); this.h = new Hmac(name, key instanceof KeyObjectHandle ? key.data : bytesOf(key)); }
    update(data, encoding) { this.h.update(typeof data === 'string' ? encodeString(data, encoding ?? 'utf8') : bytesOf(data)); return true; }
    digest(encoding) { const d = this.h ? this.h.digest() : new Uint8Array(0); this.h = null; return out(d, encoding); }
  }
  class KeyObjectHandle {
    init(type, data) { if (type !== F.kKeyTypeSecret) throw Object.assign(new Error('Asymmetric keys are not supported yet by this node'), { code: 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM' }); this.data = bytesOf(data).slice(); }
    getSymmetricKeySize() { return this.data.length; } export() { return toBuffer(this.data.slice()); }
    exportJwk(o) { return Object.assign(o, { kty: 'oct', k: decodeBytes(this.data, 'base64url') }); }
    equals(o) { return this.data.length === o.data.length && this.data.every((x, i) => x === o.data[i]); }
  }
  /** Work done in one go: `run()` returns [error, result], or calls `ondone` with them later. */
  const job = (work) => class extends AsyncWrap {
    static provider = 'DERIVEBITSREQUEST';
    constructor(mode, ...args) { super(); Object.defineProperty(this, 'work', { value: () => { try { return [undefined, work(...args)]; } catch (e) { return [e, undefined]; } } }); Object.defineProperty(this, 'later', { value: mode === ASYNC }); }
    run() { const r = this.work(); if (!this.later) return r; ref(); complete(() => { unref(); this.emit('ondone', ...r); }); return undefined; }
  };
  const fill = (buffer, offset, size) => { const u = ArrayBuffer.isView(buffer) ? new Uint8Array(buffer.buffer, buffer.byteOffset + offset, size) : new Uint8Array(buffer, offset, size); for (let i = 0; i < u.length; i += 65536) { const part = new Uint8Array(Math.min(65536, u.length - i)); hostRandom(part); u.set(part, i); } };
  const key = (k) => (k instanceof KeyObjectHandle ? k.data : bytesOf(k));
  const cipherInfo = { 'aes-128-cbc': 1, 'aes-192-cbc': 1, 'aes-256-cbc': 1, 'aes-128-gcm': 1, 'aes-256-gcm': 1, 'aes-128-ctr': 1, 'aes-256-ctr': 1 };
  return Object.assign(b, {
    Hash, Hmac: HmacHandle, KeyObjectHandle,
    getHashes: () => ['RSA-MD5', 'RSA-SHA1', 'RSA-SHA224', 'RSA-SHA256', 'RSA-SHA384', 'RSA-SHA512', ...fipsNames], getCachedAliases: () => ({}), getCiphers: () => Object.keys(cipherInfo), getSSLCiphers: () => ['tls_aes_256_gcm_sha384', 'tls_aes_128_gcm_sha256'], getCurves: () => [], getCipherInfo: () => undefined,
    oneShotDigest: (name, id, cache, input, encoding) => out(digestOf(name).update(bytesOf(input)).digest(), encoding),
    RandomBytesJob: job((buffer, offset, size) => { fill(buffer, offset, size); }),
    PBKDF2Job: job((password, salt, rounds, length, name) => { digestOf(name); return pbkdf2(name, key(password), bytesOf(salt), rounds, length).buffer; }),
    HKDFJob: job((name, k, salt, info, length) => { digestOf(name); return hkdf(name, key(k), bytesOf(salt), bytesOf(info), length).buffer; }),
    ScryptJob: job((password, salt, N, r, p, maxmem, length) => { if (128 * N * r > maxmem) throw opensslError('Invalid scrypt params: memory limit exceeded', 'ERR_CRYPTO_INVALID_SCRYPT_PARAMS'); return scrypt(key(password), bytesOf(salt), N, r, p, length).buffer; }),
    HashJob: job((name, data) => digestOf(name).update(bytesOf(data)).digest().buffer),
    HmacJob: job((mode, name, k, data, signature) => { const d = new Hmac(name, key(k)).update(bytesOf(data)).digest(); if (mode === F.kSignJobModeSign) return d.buffer; const s = bytesOf(signature); return s.length === d.length && d.every((x, i) => x === s[i]); }),
    SecretKeyGenerateJob: job((bits) => { const h = new KeyObjectHandle(), u = new Uint8Array(bits >> 3); fill(u, 0, u.length); h.init(F.kKeyTypeSecret, u); return h; }),
    timingSafeEqual(x, y) {
      const p = bytesOf(x), q = bytesOf(y);
      if (p.length !== q.length) throw Object.assign(new RangeError('Input buffers must have the same byte length'), { code: 'ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH' });
      let d = 0;
      for (let i = 0; i < p.length; i++) d |= p[i] ^ q[i];
      return d === 0;
    },
    createNativeKeyObjectClass: (make) => make(class NativeKeyObject { constructor(handle) { this.handle = handle; Object.defineProperty(this, 'handle', { enumerable: false }); } }),
    SecureContext: secureContext(),
    getBundledRootCertificates: () => [], getSystemCACertificates: () => [], getExtraCACertificates: () => [], getUserRootCertificates: () => [], startLoadingCertificatesOffThread() {}, resetRootCertStore() {},
    getFipsCrypto: () => 0, setFipsCrypto() {}, testFipsCrypto: () => false, setEngine: () => true, getOpenSSLSecLevelCrypto: () => 1,
    secureHeapUsed: () => undefined, secureBuffer: (n) => new ArrayBuffer(n),
  });
}

/** Settings for TLS, which the browser decides (web.js). */
function secureContext() {
  class SecureContext { getMinProto() { return 0; } getMaxProto() { return 0; } getCertificate() { return undefined; } getIssuer() { return undefined; } getTicketKeys() { return toBuffer(new Uint8Array(48)); } setDHParam() { return undefined; } }
  for (const k of ['init', 'setKey', 'setCert', 'addCACert', 'addCRL', 'addRootCerts', 'setAllowPartialTrustChain', 'setCipherSuites', 'setCiphers', 'setSigalgs', 'setECDHCurve', 'setMaxProto', 'setMinProto', 'setOptions', 'setSessionIdContext', 'setSessionTimeout', 'close', 'loadPKCS12', 'setTicketKeys', 'enableTicketKeyCallback', 'useOwnCA', 'setEngineKey', 'setClientCertEngine']) SecureContext.prototype[k] ??= function () {};
  return SecureContext;
}
