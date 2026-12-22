// What the chain says our addresses received, against what our rows say (2026-12-22).
//
// The safety net under lib/pcn-history.mjs. Everything else that watches this rail -- the re-drive,
// the monitor's stuck check -- works from rows in pcn_deposits, so a payment with NO row is invisible
// to all of it. This compares, for every address ever issued, the explorer's lifetime received_sat
// with the sum of the recorded rows.
//
// IT REPORTS; IT NEVER CREDITS, never writes a deposit and never touches the saved totals. A person
// decides (README, "Monitoring"). The answer rides in the watcher's heartbeat as `pcn_books`, and
// heartbeat-check.sh (on the host, as root) alerts the PRIVATE ops channel when it changes.
//
// It runs every tick because it costs nothing: the tick has already read every address's total to
// see which moved. Three things keep it honest:
//   * AN ADDRESS THAT COULD NOT BE READ IS UNKNOWN, not a match. A tick with one unknown address has
//     not completed the check, and no completed check for a day is its own alert.
//   * An unknown address keeps what was known about it: a failed read never clears a difference.
//   * A difference is reported only once it has stood for an hour. The two sides are read moments
//     apart, and a reorg can take a payment out of one block and into the next.

import { kvGetJson, kvSetJson } from './db.mjs';
import { nowSec } from './time.mjs';
import { addrTag } from './log.mjs';
import { satsToPcnString } from './money.mjs';
import { IN_BLOCK_SQL } from './pcn-history.mjs';

export const PCN_BOOKS_CONFIRM_SEC = 3600;        // how long a difference must stand
export const PCN_BOOKS_UNKNOWN_SEC = 24 * 3600;   // without one complete comparison
const KV = 'watch:pcn_books';

// `watched` as issuedAddresses() returns it; `totals` address -> { received } read this tick;
// `unread` the addresses whose history was wanted this tick and not read.
export function comparePcnBooks(db, { watched, totals, unread = new Set() }) {
  const sums = new Map(db.prepare(
    `SELECT address,
            SUM(CASE WHEN ${IN_BLOCK_SQL} THEN amount_sat ELSE 0 END) AS in_block,
            SUM(CASE WHEN ${IN_BLOCK_SQL} THEN 0 ELSE amount_sat END) AS waiting
       FROM pcn_deposits GROUP BY address`
  ).all().map((r) => [r.address, r]));

  const diffs = new Map();
  const unknown = [];
  for (const w of watched) {
    const received = totals.get(w.address)?.received;
    if (!Number.isInteger(received) || unread.has(w.address)) { unknown.push(w.derivation_index); continue; }
    const row = sums.get(w.address);
    const diff = received - (row?.in_block ?? 0);
    // A payment that has a row and has just gone into a block explains a surplus on the chain's side
    // until the re-drive reaches it. If it never does, the monitor's stuck check sees the ROW.
    if (diff === 0 || (diff > 0 && diff <= (row?.waiting ?? 0))) continue;
    diffs.set(w.derivation_index, { addr: addrTag(w.address), received, recorded: row?.in_block ?? 0, diff });
  }
  return { compared: watched.length - unknown.length, unknown, diffs };
}

// The running state: { first_at, completed_at, compared, unknown, open }, where `open` holds every
// unexplained difference by derivation index and since when it has been exactly that much.
export function nextPcnBooks(prev, { compared, unknown, diffs }, now = nowSec()) {
  const open = {};
  for (const i of unknown) if (prev?.open?.[i]) open[i] = prev.open[i];
  for (const [i, d] of diffs) {
    const was = prev?.open?.[i];
    open[i] = { ...d, since: was?.diff === d.diff ? was.since : now };
  }
  return {
    first_at: prev?.first_at ?? now,
    completed_at: unknown.length === 0 ? now : prev?.completed_at ?? null,
    compared,
    unknown: unknown.length,
    open,
  };
}

// What the heartbeat says: { state: 'ok' | 'mismatch' | 'unknown' | 'pending', completed_at, compared,
// unknown, problems }. 'pending' is "no complete comparison yet, and it has not been a day".
// `key` is the address and the difference: it stays the same while the address goes on receiving, so
// the alert is sent once. Addresses are named by derivation index and a shortened form, never beside
// a Telegram id.
export function pcnBooksView(s, now = nowSec()) {
  const problems = Object.entries(s.open)
    .filter(([, d]) => now - d.since >= PCN_BOOKS_CONFIRM_SEC)
    .map(([i, d]) => ({
      key: `${i}:${d.diff}`,
      text: `address #${i} (${d.addr}): `
        + (d.diff > 0 ? `${satsToPcnString(d.diff)} PCN received on the chain has no record here`
          : `${satsToPcnString(-d.diff)} PCN recorded here is not on the chain`)
        + ` (chain ${satsToPcnString(d.received)}, records ${satsToPcnString(d.recorded)})`,
    }));
  let state = s.completed_at === null ? 'pending' : 'ok';
  if (now - (s.completed_at ?? s.first_at) >= PCN_BOOKS_UNKNOWN_SEC) state = 'unknown';
  if (problems.length) state = 'mismatch';
  return { state, completed_at: s.completed_at, compared: s.compared, unknown: s.unknown, problems: problems.slice(0, 20) };
}

// ---- the watcher's two calls ---------------------------------------------------------------------

// Compare and remember. `tickData` null means nothing could be compared this tick; that still starts
// the clock, so an explorer that has never answered becomes 'unknown' and not silence.
export function checkPcnBooks(db, tickData, now = nowSec()) {
  const prev = kvGetJson(db, KV);
  if (!tickData && prev) return prev;
  const next = tickData
    ? nextPcnBooks(prev, comparePcnBooks(db, tickData), now)
    : { first_at: now, completed_at: null, compared: 0, unknown: 0, open: {} };
  kvSetJson(db, KV, next);
  return next;
}

// For writeHeartbeat, on every path a tick can end by. A state we cannot read is unknown too.
export function pcnBooksNow(db, now = nowSec()) {
  try {
    const s = kvGetJson(db, KV);
    if (s) return pcnBooksView(s, now);
  } catch { /* unreadable: say so, below */ }
  return { state: 'unknown', completed_at: null, compared: 0, unknown: 0, problems: [] };
}
