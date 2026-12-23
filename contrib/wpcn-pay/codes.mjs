// Whose wPCN payment is it? The last five digits of its amount say.
//
// Every service is paid at one shared address and the customer pastes the transaction hash. But a
// payment is public on BscScan the moment it is made, so knowing a hash proves nothing: the first
// account that pasted it, at ANY of the services, got the credit, whoever had paid. Naming the sender
// proves nothing either, it stands next to the hash. The one thing only the payer chooses is the
// amount. wPCN has 8 decimals, so every customer gets five digits of their own and sends an amount
// that ends in them: 50.00004217 for code 04217. That costs them less than 0.001 wPCN.
//
// The codes are given out HERE and not by each service, because the address is shared: a code that is
// only unique inside one service leaves its payments open to the customers of all the others.
//
// A code need not be secret. Whoever reads it off an old payment gains nothing by it: a payment that
// ends in it is credited to its owner and to nobody else.

import { createHash, randomInt } from 'node:crypto';
import { mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createOnce, readRecord } from './records.mjs';

const SPACE = 100_000;
// Multiples of 100 are never given out: people type amounts with a few decimals (12.5, 0.1234), those
// end in 00, and an ordinary amount must not be anybody's by accident.
const usable = (n) => n > 0 && n < SPACE && n % 100 !== 0;
export const CODES_TOTAL = 99_000;

const text = (n) => String(n).padStart(5, '0');
/** `raw` is the amount in 1e-8 units, a BigInt from the chain to here: a double drops exactly these digits. */
export const codeOfAmount = (raw) => text(raw % BigInt(SPACE));
export const exampleAmount = (code) => `50.000${code}`;
export const isCode = (v) => typeof v === 'string' && /^\d{5}$/.test(v) && usable(Number(v));

export class Codes {
  // Two small files a code: codes/<code>.json says whose it is, users/<hash>.json finds it again.
  constructor(dir) {
    this.byCode = join(dir, 'codes');
    this.byUser = join(dir, 'users');
    mkdirSync(this.byCode, { recursive: true });
    mkdirSync(this.byUser, { recursive: true });
  }

  #codeFile(code) { return join(this.byCode, `${code}.json`); }
  #userFile(project, userRef) {
    // JSON and not a separator: "a|b" + "c" and "a" + "b|c" are two different customers.
    return join(this.byUser, createHash('sha256').update(JSON.stringify([project, userRef])).digest('hex') + '.json');
  }

  /** { project, user_ref } or null. */
  owner(code) { return readRecord(this.#codeFile(code)); }

  /** This customer's code, or null when they have none yet. */
  of(project, userRef) { return readRecord(this.#userFile(project, userRef))?.code ?? null; }

  /** This customer's code, given out the first time and the same for ever after; null when none is left. */
  allot(project, userRef, prefer = null) {
    const has = this.of(project, userRef);
    if (has) return has;
    const mine = (n) => {
      const code = text(n);
      const rec = { code, project, user_ref: userRef, at: Math.floor(Date.now() / 1000) };
      if (!createOnce(this.#codeFile(code), rec)) return null;
      // Only a second process could have been faster; then its code is the one the customer was shown.
      return createOnce(this.#userFile(project, userRef), rec) ? code : this.of(project, userRef);
    };
    if (prefer !== null && usable(Number(prefer))) {
      const code = mine(Number(prefer));
      if (code) return code;
    }
    for (let i = 0; i < 40; i++) {
      const n = randomInt(1, SPACE);
      const code = usable(n) ? mine(n) : null;
      if (code) return code;
    }
    // Nearly full: draw among what is really left.
    const taken = new Set(readdirSync(this.byCode).map((f) => Number(f.slice(0, 5))));
    const free = [];
    for (let n = 1; n < SPACE; n++) if (usable(n) && !taken.has(n)) free.push(n);
    return free.length ? mine(free[randomInt(free.length)]) : null;
  }

  used() { return readdirSync(this.byCode).filter((f) => f.endsWith('.json')).length; }
}
