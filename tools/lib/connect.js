// Connections that leave the guest, made by the host (Kernel's connect,
// step 7.3): plain TCP for the Node tools, and the relay's side of the
// WebSocket relay (tools/serve.js).

import net from 'node:net';

const ERRNO = { ECONNREFUSED: 111, ETIMEDOUT: 110, ENETUNREACH: 101, EHOSTUNREACH: 113, ECONNRESET: 104, ENOTFOUND: 113, EAI_AGAIN: 113 };

/** A TCP connection to `address` ({ ip, port }); rejects with an errno. */
export function hostConnect({ ip, port }, events) {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host: ip, port });
    s.once('connect', () => resolve({ write: (b) => s.write(b), end: () => s.end(), close: () => s.destroy() }));
    s.on('data', (b) => events.data(new Uint8Array(b)));
    s.on('end', () => events.end());
    s.on('close', () => events.close());
    s.once('error', (e) => reject(ERRNO[e.code] ?? 111));
  });
}

export { ERRNO };
