// One address's history, written down BEFORE its new totals are (2026-12-22).
//
// THE BUG THIS REPLACES. The tick saved an address's new lifetime totals as soon as the batch reply
// arrived, and only then asked for its history. When that second read failed -- a timeout, a 429, the
// request budget running out, a block landing between the two calls -- no deposit row was written, and
// the next tick compared the totals, found them unchanged and skipped the address. Every retry and
// every stuck-check on this rail works from ROWS, and there was none: the money was on chain, and
// nothing could see it unless the same customer happened to pay again.
//
// THE RULE NOW. The saved totals are a promise: "every satoshi up to here has a row". So they move in
// the SAME transaction as the rows, and only when the rows really account for what the explorer says
// the address received. Anything less leaves the old totals where they were, and the next tick finds
// the address changed and reads it again.

import { immediate } from './db.mjs';
import { nowSec } from './time.mjs';

// A row whose payment is known to be in a block. 'seen' and 'dropped' were only ever in the mempool;
// 'held' can be either, and its block_height says which. Shared with lib/pcn-books.mjs, so the rule
// that saves the totals and the check that audits them cannot drift apart.
export const IN_BLOCK_SQL = "(status IN ('confirming','credited','rejected') OR (status = 'held' AND block_height IS NOT NULL))";

const TXID = /^[0-9a-f]{64}$/i;

// A history item that pays us, or null: a malformed one, or one that only spends from the address.
// Null is not "nothing arrived" -- a malformed item leaves the rows short of the total, below.
function payment(item) {
  const txid = String(item?.txid ?? '');
  const sat = item?.received_sat;
  if (!TXID.test(txid) || !Number.isInteger(sat) || sat <= 0) return null;
  return { txid, sat };
}

// `totals` is { txCount, received } as the batch read them THIS tick, or null if it could not.
// Returns { seen, confirming, open, settled, why }:
//   seen, confirming   amounts (sat) of the rows inserted now -- for the user's notice
//   open               rows already there and not final yet -- for the caller to re-drive
//   settled            the totals were saved; otherwise `why` they were not
export function recordHistory(db, { address, chatId = null, totals = null, txs, now = nowSec() }) {
  const unconf = txs?.unconfirmed;
  // An unreadable mempool (`known` not true) says nothing about what is in it.
  const mempool = unconf?.known === true && Array.isArray(unconf.items) ? unconf.items : [];
  const confirmed = Array.isArray(txs?.confirmed?.items) ? txs.confirmed.items : null;

  return immediate(db, () => {
    const out = { seen: [], confirming: [], open: [], settled: false, why: null };
    // ON CONFLICT DO NOTHING, on UNIQUE(txid,address): the mempool pass and the confirmed pass of
    // one tick can both name a payment, and a throw here would abort the tick.
    const insert = db.prepare(
      `INSERT INTO pcn_deposits (txid, address, chat_id, status, amount_sat, block_height, block_hash, first_seen_at)
       VALUES (?,?,?,?,?,?,?,?)
       ON CONFLICT(txid, address) DO NOTHING`
    );

    for (const item of mempool) {
      const p = payment(item);
      if (p && insert.run(p.txid, address, chatId, 'seen', p.sat, null, null, now).changes === 1) out.seen.push(p.sat);
    }

    const inPage = new Set();
    for (const item of confirmed ?? []) {
      const p = payment(item);
      if (!p) continue;
      inPage.add(p.txid);
      const existing = db.prepare('SELECT * FROM pcn_deposits WHERE txid=? AND address=?').get(p.txid, address);
      if (!existing) {
        // A missing or non-numeric height is stored as NULL, never as 0: 0 is below the consensus
        // floor, and `rejected` is terminal -- one malformed item would then permanently keep a
        // customer's money. The height that decides anything comes from /api/tx.
        insert.run(p.txid, address, chatId, 'confirming', p.sat,
                   Number.isInteger(item.height) ? item.height : null,
                   typeof item.block_hash === 'string' ? item.block_hash : null, now);
        out.confirming.push(p.sat);
      } else if (existing.status !== 'credited' && existing.status !== 'rejected') {
        out.open.push(existing);
      }
    }

    // May the totals be saved?
    const total = txs?.confirmed?.total;
    if (!totals) {
      out.why = 'the totals were not readable this tick';
    } else if (!confirmed) {
      out.why = 'the history carried no list of transactions';
    } else if (Number.isInteger(total) && total < totals.txCount) {
      out.why = `the history is older than the totals (${total} of ${totals.txCount} transactions)`;
    } else {
      const recorded = db.prepare(`SELECT txid, amount_sat, ${IN_BLOCK_SQL} AS in_block FROM pcn_deposits WHERE address = ?`)
        .all(address)
        .filter((r) => r.in_block || inPage.has(r.txid))
        .reduce((sum, r) => sum + r.amount_sat, 0);
      if (recorded < totals.received) {
        out.why = `the rows account for ${recorded} of ${totals.received} sat received`;
      } else {
        db.prepare('UPDATE pcn_addresses SET last_tx_count=?, last_received_sat=?, last_observed_at=? WHERE address=?')
          .run(totals.txCount, totals.received, now, address);
        out.settled = true;
      }
    }
    return out;
  });
}
