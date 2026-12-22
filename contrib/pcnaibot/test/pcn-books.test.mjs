// The rule that saves an address's totals (lib/pcn-history.mjs) and the check that audits them
// (lib/pcn-books.mjs), 2026-12-22. The same things end to end: test/watch-tick.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';

import { recordHistory } from '../lib/pcn-history.mjs';
import { comparePcnBooks, nextPcnBooks, pcnBooksView, PCN_BOOKS_CONFIRM_SEC, PCN_BOOKS_UNKNOWN_SEC } from '../lib/pcn-books.mjs';
import { freshDb } from './fixtures.mjs';

const A = `pc1q${'a'.repeat(38)}`;
const B = `pc1q${'b'.repeat(38)}`;
const tx = (n) => String(n).padStart(64, '0');
const NOW = 1_800_000_000;

function dbWith(...addresses) {
  const db = freshDb();
  addresses.forEach((a, i) => db.prepare('INSERT INTO pcn_addresses (derivation_index, address, chat_id, assigned_at) VALUES (?,?,?,1)').run(1000 + i, a, 7 + i));
  return db;
}
const saved = (db, a) => db.prepare('SELECT last_tx_count n, last_received_sat sat FROM pcn_addresses WHERE address = ?').get(a);
const count = (db) => db.prepare('SELECT COUNT(*) n FROM pcn_deposits').get().n;
const item = (n, sat, over = {}) => ({ txid: tx(n), height: 5000 + n, block_hash: tx(n), received_sat: sat, ...over });
const history = (items, over = {}) => ({ unconfirmed: { known: true, items: [] }, confirmed: { items, total: items.length, ...over } });
const put = (db, n, address, status, sat, height = null) => db.prepare(
  'INSERT INTO pcn_deposits (txid, address, chat_id, status, amount_sat, block_height, first_seen_at) VALUES (?,?,7,?,?,?,1)'
).run(tx(n), address, status, sat, height);

// ---- the totals are saved with the rows, or not at all ------------------------------------------

test('the rows and the totals are one transaction: if the totals cannot be saved, neither are the rows', () => {
  const db = dbWith(A);
  db.exec("CREATE TRIGGER stop BEFORE UPDATE OF last_tx_count ON pcn_addresses BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  assert.throws(() => recordHistory(db, { address: A, chatId: 7, totals: { txCount: 1, received: 500 }, txs: history([item(1, 500)]) }), /disk full/);
  assert.equal(count(db), 0);
  db.exec('DROP TRIGGER stop');
  const r = recordHistory(db, { address: A, chatId: 7, totals: { txCount: 1, received: 500 }, txs: history([item(1, 500)]) });
  assert.equal(r.settled, true);
  assert.deepEqual(saved(db, A), { n: 1, sat: 500 });
});

test('the totals are saved only when the rows account for every satoshi received', () => {
  const db = dbWith(A);
  // Two payments received, one of them unreadable: the good one is recorded, the totals wait.
  let r = recordHistory(db, { address: A, chatId: 7, totals: { txCount: 2, received: 800 }, txs: history([item(1, 500), item(2, null)]) });
  assert.deepEqual(r.confirming, [500]);
  assert.equal(r.settled, false);
  assert.match(r.why, /account for 500 of 800/);
  assert.deepEqual(saved(db, A), { n: null, sat: null });

  r = recordHistory(db, { address: A, chatId: 7, totals: { txCount: 2, received: 800 }, txs: history([item(1, 500), item(2, 300)]) });
  assert.deepEqual(r.confirming, [300], 'the first is not recorded or announced twice');
  assert.equal(r.settled, true);

  // A transaction that only spends from the address moves the count and brings no row.
  r = recordHistory(db, { address: A, chatId: 7, totals: { txCount: 3, received: 800 }, txs: history([item(1, 500), item(2, 300), item(3, 0)]) });
  assert.equal(r.settled, true);
  assert.equal(count(db), 2);
  assert.deepEqual(saved(db, A), { n: 3, sat: 800 });
});

test('a payment first seen in the mempool counts once it is in the history, whatever its row says', () => {
  const db = dbWith(A);
  let r = recordHistory(db, { address: A, chatId: 7, totals: { txCount: 0, received: 0 }, txs: { unconfirmed: { known: true, items: [item(1, 500)] }, confirmed: { items: [], total: 0 } } });
  assert.deepEqual(r.seen, [500]);
  assert.equal(r.settled, true);
  r = recordHistory(db, { address: A, chatId: 7, totals: { txCount: 1, received: 500 }, txs: history([item(1, 500)]) });
  assert.deepEqual([r.seen, r.confirming], [[], []]);
  assert.equal(r.open.length, 1, 'handed back to be re-driven');
  assert.equal(r.settled, true);
});

test('an unreadable mempool records nothing from it, and says nothing about the totals', () => {
  const db = dbWith(A);
  const r = recordHistory(db, { address: A, chatId: 7, totals: { txCount: 0, received: 0 }, txs: { unconfirmed: { known: false, items: [item(1, 500)] }, confirmed: { items: [], total: 0 } } });
  assert.deepEqual(r.seen, []);
  assert.equal(count(db), 0);
});

// ---- the check --------------------------------------------------------------------------------

const watched = [{ derivation_index: 1000, address: A }, { derivation_index: 1001, address: B }];
const received = (a, b) => new Map([[A, { received: a }], [B, { received: b }]].filter(([, v]) => v.received !== null));

test('the check compares what is in blocks, in both directions', () => {
  const db = dbWith(A, B);
  put(db, 1, A, 'credited', 500, 5001);
  put(db, 2, A, 'rejected', 20, 2000);
  put(db, 3, A, 'held', 30, 5003);
  put(db, 4, B, 'confirming', 70, 5004);
  assert.equal(comparePcnBooks(db, { watched, totals: received(550, 70) }).diffs.size, 0);
  const short = comparePcnBooks(db, { watched, totals: received(950, 70) }).diffs;
  assert.deepEqual([...short.keys()], [1000]);
  assert.equal(short.get(1000).diff, 400);
  // More recorded than the chain shows: a credited payment has left the chain.
  assert.equal(comparePcnBooks(db, { watched, totals: received(550, 0) }).diffs.get(1001).diff, -70);
});

test('a payment waiting for its confirmation explains its own amount, and no more', () => {
  const db = dbWith(A, B);
  put(db, 1, A, 'seen', 500);
  assert.equal(comparePcnBooks(db, { watched, totals: received(500, 0) }).diffs.size, 0, 'it has just been mined and has a row');
  assert.equal(comparePcnBooks(db, { watched, totals: received(900, 0) }).diffs.get(1000).diff, 900);
});

test('an address that could not be read is unknown: it neither passes nor clears what was known', () => {
  const db = dbWith(A, B);
  const at = (now, totals, prev, unread) => nextPcnBooks(prev, comparePcnBooks(db, { watched, totals, unread }), now);
  let s = at(NOW, received(500, 0), null);
  assert.equal(s.completed_at, NOW);
  assert.equal(s.open[1000].since, NOW);

  // A's totals are not readable an hour later: its difference stands, and the check is not complete.
  s = at(NOW + PCN_BOOKS_CONFIRM_SEC, received(null, 0), s);
  assert.equal(s.unknown, 1);
  assert.equal(s.completed_at, NOW);
  assert.equal(s.open[1000].since, NOW);
  assert.equal(pcnBooksView(s, NOW + PCN_BOOKS_CONFIRM_SEC).state, 'mismatch');

  // Its history could not be read either: the same.
  s = at(NOW + 4000, received(500, 0), s, new Set([A]));
  assert.equal(s.unknown, 1);
  assert.ok(s.open[1000]);

  // Read, and explained: gone.
  put(db, 1, A, 'confirming', 500, 5001);
  s = at(NOW + 4060, received(500, 0), s);
  assert.deepEqual(s.open, {});
  assert.equal(pcnBooksView(s, NOW + 4060).state, 'ok');
});

test('a difference is reported after it has stood for an hour, and a new amount starts its own hour', () => {
  const db = dbWith(A, B);
  const at = (now, totals, prev) => nextPcnBooks(prev, comparePcnBooks(db, { watched, totals }), now);
  let s = at(NOW, received(500, 0), null);
  assert.equal(pcnBooksView(s, NOW + 60).state, 'ok');
  s = at(NOW + 3000, received(800, 0), s);
  assert.equal(pcnBooksView(s, NOW + PCN_BOOKS_CONFIRM_SEC).state, 'ok', 'the amount changed: not the same difference');
  const v = pcnBooksView(s, NOW + 3000 + PCN_BOOKS_CONFIRM_SEC);
  assert.equal(v.state, 'mismatch');

  // Another payment to the same address, recorded as it should be: the same problem, the same key.
  put(db, 9, A, 'confirming', 200, 5009);
  s = at(NOW + 8000, received(1000, 0), s);
  assert.equal(pcnBooksView(s, NOW + 8000).state, 'mismatch');
  assert.equal(pcnBooksView(s, NOW + 8000).problems[0].key, v.problems[0].key);
});

test('a check that has not completed for a day is unknown, also when it never completed at all', () => {
  const db = dbWith(A, B);
  let s = nextPcnBooks(null, comparePcnBooks(db, { watched, totals: new Map() }), NOW);
  assert.equal(pcnBooksView(s, NOW).state, 'pending');
  assert.equal(pcnBooksView(s, NOW + PCN_BOOKS_UNKNOWN_SEC).state, 'unknown');
  s = nextPcnBooks(s, comparePcnBooks(db, { watched, totals: received(0, 0) }), NOW + 60);
  assert.equal(pcnBooksView(s, NOW + 60).state, 'ok');
  s = nextPcnBooks(s, comparePcnBooks(db, { watched, totals: received(0, null) }), NOW + 60 + PCN_BOOKS_UNKNOWN_SEC);
  assert.equal(pcnBooksView(s, NOW + 60 + PCN_BOOKS_UNKNOWN_SEC).state, 'unknown', 'one address nobody could read is enough');
});
