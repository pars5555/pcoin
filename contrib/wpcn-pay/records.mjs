// Records that are written once and never changed: the claims and the payment codes, one JSON file each.
//
// Two things have to hold. When two requests aim at one name, exactly one makes the file. And a file
// that exists is COMPLETE: until 2026-12-23 it was created empty and then filled, so a server that
// died in between left a claim nobody could read, and that payment was refused to everybody for ever,
// its payer included. So the text goes into a file of its own first, and link() gives it its name:
// link() either does that or fails with EEXIST, and there is no state in between.

import { closeSync, fsyncSync, linkSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { basename, dirname, join } from 'node:path';

/** Writes the record. False when that name is taken already; nothing is ever overwritten. */
export function createOnce(path, record) {
  const dir = dirname(path);
  const tmp = join(dir, `.new-${randomBytes(8).toString('hex')}`);   // no .json: nobody lists it as a record
  try {
    const fd = openSync(tmp, 'wx', 0o640);
    try {
      writeFileSync(fd, JSON.stringify(record, null, 2) + '\n');
      // On the disk before anybody is told: a credit that is lost with the power is one the customer
      // can claim twice.
      fsyncSync(fd);
    } finally { closeSync(fd); }
    try { linkSync(tmp, path); } catch (e) { if (e.code === 'EEXIST') return false; throw e; }
  } finally {
    try { unlinkSync(tmp); } catch { /* never made */ }
  }
  syncDir(dir);
  return true;
}

// The new NAME has to reach the disk too, not only the text. (Windows cannot open a directory; the
// service runs on Linux, only the tests run there.)
function syncDir(dir) {
  if (process.platform === 'win32') return;
  const fd = openSync(dir, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** The record, or null when there is none. A file that is there and cannot be read THROWS: it is not "no record". */
export function readRecord(path) {
  let text;
  try { text = readFileSync(path, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw new Error(`the record ${basename(path)} cannot be read (${e.code})`);
  }
  let r = null;
  try { r = JSON.parse(text); } catch { /* below */ }
  if (r === null || typeof r !== 'object') throw new Error(`the record ${basename(path)} is damaged`);
  return r;
}
