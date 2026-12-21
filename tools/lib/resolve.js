// Name resolution for the guest from the host's resolver (linux/dns.js's
// `resolve`), for the Node tools' asynchronous runs.

import { promises as dns } from 'node:dns';

export async function hostResolve(name, type) {
  try {
    return await (type === 'A' ? dns.resolve4(name) : dns.resolve6(name));
  } catch (e) {
    if (e.code === 'ENOTFOUND') return null;
    if (e.code === 'ENODATA') return [];
    throw e;
  }
}
