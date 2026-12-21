// A process's credentials: real, effective and saved user and group ids,
// and supplementary groups, with Linux's rules for changing them. Effective
// user id 0 may set any of them; any other only to ids it already holds, so
// a program that drops root (such as apt's download methods, as _apt) cannot
// take it back, and checks that it cannot. Files are not checked against
// them: every process may still read and write every file, and files are
// made by root. Set-user-id programs run as whoever started them.

import * as E from './errno.js';
import { errno } from './files.js';

const KEEP = -1; // an argument that leaves its id as it is

export class Creds {
  constructor() {
    this.uid = [0, 0, 0]; // real, effective, saved
    this.gid = [0, 0, 0];
    this.groups = [];
  }

  copy() {
    const c = new Creds();
    c.uid = [...this.uid];
    c.gid = [...this.gid];
    c.groups = [...this.groups];
    return c;
  }

  get privileged() { return this.uid[1] === 0; }

  /** setuid and setgid: all three ids when privileged, else the effective one to the real or saved. */
  set(kind, id) {
    const ids = this[kind];
    if (this.privileged) this[kind] = [id >>> 0, id >>> 0, id >>> 0];
    else if (ids[0] === id >>> 0 || ids[2] === id >>> 0) ids[1] = id >>> 0;
    else throw errno(E.EPERM);
  }

  /** setreuid and setregid. The saved id follows the effective one when the real one is set or the effective one leaves it. */
  setReal(kind, r, e) {
    const [r0, e0, s0] = this[kind];
    if (!this.privileged && ((r !== KEEP && r >>> 0 !== r0 && r >>> 0 !== e0) || (e !== KEEP && ![r0, e0, s0].includes(e >>> 0)))) throw errno(E.EPERM);
    const nr = r === KEEP ? r0 : r >>> 0, ne = e === KEEP ? e0 : e >>> 0;
    this[kind] = [nr, ne, r !== KEEP || (e !== KEEP && ne !== r0) ? ne : s0];
  }

  /** setresuid and setresgid: unprivileged, each to one of the three ids held. */
  setAll(kind, r, e, s) {
    const ids = this[kind];
    const want = [r, e, s];
    if (!this.privileged && want.some((v) => v !== KEEP && !ids.includes(v >>> 0))) throw errno(E.EPERM);
    this[kind] = want.map((v, i) => (v === KEEP ? ids[i] : v >>> 0));
  }

  setGroups(list) {
    if (!this.privileged) throw errno(E.EPERM);
    this.groups = list;
  }
}
