// The watcher, run for real: watch.mjs as its own process, one tick at a time, against an explorer
// and a price oracle on 127.0.0.1 that can be told to fail (2026-12-22).
//
// Pinned:
//   * a payment whose address history could not be read is recorded by the next tick that can read it
//     -- whatever the failure was. The totals used to be saved first, so the next tick saw "nothing
//     changed" and the payment had no row anywhere, for good;
//   * one deposit that cannot be processed does not cost the other addresses their turn;
//   * the chain-against-rows check says 'mismatch' for a payment with no row and 'unknown' when it
//     could not look, and never credits anything itself;
//   * a payment that a reorganisation put into another block is credited from there, once;
//   * rows that can only wait do not take the requests of a deposit made today.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { openDb, pendingMigrations, applyMigration, nowSec, kvGetJson, kvSetJson } from '../lib/db.mjs';
import { openDeposits } from '../lib/deposits.mjs';

const WATCH = join(dirname(fileURLToPath(import.meta.url)), '..', 'watch.mjs');
const TIP = 9000;
const A = `pc1q${'a'.repeat(38)}`;
const B = `pc1q${'b'.repeat(38)}`;
const PCN = 100_000_000;
const tx = (n) => String(n).padStart(64, '0');

// Windows refuses fsync on a handle opened for reading, which is how the heartbeat is made durable
// on Linux. Only there, and only that error.
const WIN_FSYNC = `data:text/javascript,${encodeURIComponent(`
  import fs from 'node:fs';
  import { syncBuiltinESMExports } from 'node:module';
  if (process.platform === 'win32') {
    const real = fs.fsyncSync;
    fs.fsyncSync = (fd) => { try { real(fd); } catch (e) { if (e.code !== 'EPERM') throw e; } };
    syncBuiltinESMExports();
  }`)}`;

// A chain, an explorer in front of it, and the watcher's own files. `w.history` may replace the
// answer of one history read: it gets (address, page) and returns { status, type, body } or null.
async function world(t, { conf = {}, chats = [[7, A], [8, B]] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pcnaibot-watch-'));
  const db = openDb(join(dir, 'w.db'));
  for (const m of pendingMigrations(db)) applyMigration(db, m);
  chats.forEach(([chat, address], i) => {
    db.prepare('INSERT INTO users (chat_id, model, created_at) VALUES (?,?,?)').run(chat, 'studio', nowSec());
    db.prepare('INSERT INTO pcn_addresses (derivation_index, address, chat_id, assigned_at) VALUES (?,?,?,?)').run(1000 + i, address, chat, nowSec());
  });
  const w = { db, dir, chain: new Map(), history: null, status: null, batch: null, asked: [] };
  const index = { stale: false, node_reachable: true, blocks_behind: 0, indexed_height: TIP, node_height: TIP, reorg_count: 1, blocks_unwound: 1 };
  const of = (a) => w.chain.get(a) ?? [];
  const page = (a) => ({
    index,
    unconfirmed: { known: true, items: [], count: 0 },
    confirmed: { items: of(a).map((p) => ({ txid: p.txid, height: p.height, block_hash: tx(p.height), received_sat: p.sat, sent_sat: 0 })), total: of(a).length, has_more: false },
  });
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const send = ({ status = 200, type = 'application/json', body }) => {
        res.writeHead(status, { 'content-type': type });
        res.end(typeof body === 'string' ? body : JSON.stringify(body));
      };
      const path = req.url.split('?')[0];
      w.asked.push(path);
      if (path === '/price') return send({ body: { creditRateUsd: 0.03, sellPriceUsd: 0.031, floorUsd: 0, state: 'live', stale: false, ageSeconds: 5 } });
      if (path === '/api/status') return send(w.status ?? { body: { index } });
      if (path === '/api/addresses') {
        const addresses = JSON.parse(raw).addresses.map((a) => ({
          address: a, used: of(a).length > 0,
          balance: { lifetime: { tx_count: of(a).length, received_sat: of(a).reduce((s, p) => s + p.sat, 0) } },
        }));
        return send({ body: { index, addresses: w.batch ? w.batch(addresses) : addresses } });
      }
      const h = /^\/api\/address\/([^/]+)\/txs$/.exec(path);
      if (h) {
        const p = page(h[1]);
        const answer = w.history?.(h[1], p);
        if (answer === 'hangup') return req.socket.destroy();
        return send(answer ?? { body: p });
      }
      const one = /^\/api\/tx\/([0-9a-f]{64})$/.exec(path);
      const found = one && [...w.chain.values()].flat().find((p) => p.txid === one[1]);
      if (found) return send({ body: { index, tx: { status: 'confirmed', height: found.height, confirmations: TIP - found.height + 1, is_coinbase: false, block_hash: tx(found.height) } } });
      return send({ status: 404, body: { error: { code: 'not_found' } } });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const file = join(dir, 'pcnaibot.conf');
  // No TELEGRAM_TOKEN: the watcher then notifies nobody.
  writeFileSync(file, Object.entries({
    DB_PATH: join(dir, 'w.db'), HEARTBEAT_FILE: join(dir, 'heartbeat.json'), WATCHER_LOG: join(dir, 'watcher.log'),
    EXPLORER_URL: base, PRICE_URL: `${base}/price`, ...conf,
  }).map(([k, v]) => `${k}=${v}`).join('\n'));

  w.pay = (address, n, pcn, height = TIP - 10) => w.chain.set(address, [...of(address), { txid: tx(n), sat: pcn * PCN, height }]);
  w.tick = () => new Promise((resolve) => {
    w.asked = [];
    execFile(process.execPath, ['--import', WIN_FSYNC, WATCH], { env: { ...process.env, PCNAIBOT_CONF: file } }, (err, stdout, stderr) => {
      resolve({ code: err ? err.code : 0, stdout, stderr, hb: JSON.parse(readFileSync(join(dir, 'heartbeat.json'), 'utf8')) });
    });
  });
  w.rows = (address) => db.prepare('SELECT txid, status, amount_sat FROM pcn_deposits WHERE address = ? ORDER BY txid').all(address);
  w.balance = (chat) => db.prepare('SELECT balance_micro_usd b FROM users WHERE chat_id = ?').get(chat).b;
  t.after(() => { server.close(); db.close(); });
  return w;
}

// Every tick is a process of its own, so the tests run side by side.
describe('watch.mjs, one tick at a time', { concurrency: 6 }, () => {
  it('a payment is recorded, then credited, with nothing failing', async (t) => {
    const w = await world(t);
    w.pay(A, 1, 10);
    const r = await w.tick();
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(w.rows(A).map((x) => x.status), ['credited']);
    assert.equal(w.balance(7), 300_000, '10 PCN at $0.03');
    assert.equal(r.hb.ok, true);
    await w.tick();
    assert.equal(w.asked.filter((p) => p.endsWith('/txs')).length, 0, 'the settled address is not read again');
  });

  // Each way the second read can fail. `first` answers the first history read; the second is healthy.
  const FAILURES = {
    'an HTTP 500': () => ({ status: 500, body: 'boom' }),
    'a 429': () => ({ status: 429, body: { error: { limit_scope: 'client' } } }),
    'a dropped connection': () => 'hangup',
    'an HTML error page': () => ({ type: 'text/html', body: '<html>502</html>' }),
    'an index that has just fallen behind': (page) => ({ body: { ...page, index: { ...page.index, blocks_behind: 1 } } }),
    'a history from before the payment': (page) => ({ body: { ...page, confirmed: { ...page.confirmed, items: [], total: 0 } } }),
    'an amount it cannot read': (page) => ({ body: { ...page, confirmed: { ...page.confirmed, items: page.confirmed.items.map((i) => ({ ...i, received_sat: String(i.received_sat) })) } } }),
    'no list of transactions': (page) => ({ body: { ...page, confirmed: {} } }),
  };
  for (const [name, first] of Object.entries(FAILURES)) {
    it(`a payment is not lost to ${name}: the next tick records and credits it`, async (t) => {
      const w = await world(t);
      w.pay(A, 1, 10);
      w.history = (_a, page) => first(page);
      await w.tick();
      assert.deepEqual(w.rows(A), [], 'nothing could be recorded yet');
      assert.equal(w.balance(7), 0);

      w.history = null;
      await w.tick();
      assert.equal(w.rows(A).length, 1, 'the address was read again and the payment has its row');
      assert.equal(w.balance(7), 300_000);
      await w.tick();
      assert.equal(w.balance(7), 300_000, 'and it is credited once');
    });
  }

  it('a payment is not lost when the request budget runs out before its address is read', async (t) => {
    // status + batch + one history: the second address is never reached this tick.
    const w = await world(t, { conf: { EXPLORER_REQ_BUDGET: 3 } });
    w.pay(A, 1, 10);
    w.pay(B, 2, 20);
    const r = await w.tick();
    assert.ok(r.hb.summary.skipped.includes('request_budget'));
    assert.deepEqual(w.rows(B), []);
    await w.tick();
    await w.tick();
    assert.equal(w.rows(B).length, 1, 'the address that was cut off is read by a later tick');
  });

  it('an address the batch reply leaves out is checked, not taken as unchanged', async (t) => {
    const w = await world(t);
    w.pay(B, 2, 20);
    w.batch = (entries) => entries.filter((e) => e.address !== B);
    await w.tick();
    assert.equal(w.rows(B).length, 1);
  });

  it('a deposit that cannot be processed is held, and the next address still gets its turn', async (t) => {
    const w = await world(t);
    // Chat 7's account row is gone, so crediting its deposit throws.
    w.pay(A, 1, 10);
    w.db.prepare("INSERT INTO pcn_deposits (txid, address, chat_id, status, amount_sat, block_height, first_seen_at) VALUES (?,?,7,'confirming',?,?,?)")
      .run(tx(1), A, 10 * PCN, TIP - 10, nowSec());
    w.db.prepare('DELETE FROM users WHERE chat_id = 7').run();
    w.pay(B, 2, 20);
    const r = await w.tick();
    assert.equal(r.hb.ok, true, r.hb.last_error ?? '');
    assert.deepEqual(w.rows(A).map((x) => x.status), ['held']);
    assert.equal(w.rows(B).length, 1, 'the other address was read in the same tick');
  });

  it('a payment that a reorganisation moved to another block is credited from there, once', async (t) => {
    const w = await world(t);
    w.pay(A, 1, 10, TIP);
    await w.tick();
    assert.deepEqual(w.rows(A).map((x) => x.status), ['confirming'], 'one confirmation is not enough');
    w.chain.get(A)[0].height = TIP - 10;
    await w.tick();
    assert.equal(w.balance(7), 0, 'one reading of the new block is not two');
    await w.tick();
    assert.deepEqual(w.rows(A).map((x) => x.status), ['credited']);
    assert.equal(w.db.prepare('SELECT block_height h FROM pcn_deposits').get().h, TIP - 10);
    await w.tick();
    assert.equal(w.balance(7), 300_000, 'credited once');
  });

  it('a payment that is moved again and again is never credited before it has its confirmations', async (t) => {
    const w = await world(t);
    w.pay(A, 1, 10, TIP);
    for (const height of [TIP - 1, TIP, TIP - 1, TIP]) {
      await w.tick();
      w.chain.get(A)[0].height = height;
    }
    await w.tick();
    assert.equal(w.balance(7), 0);
    assert.deepEqual(w.rows(A).map((x) => x.status), ['confirming']);
  });

  it('old rows that can only wait do not hold up a new deposit, and each still gets its turn', async (t) => {
    const w = await world(t);
    const old = w.db.prepare("INSERT INTO pcn_deposits (txid, address, chat_id, status, amount_sat, first_seen_at) VALUES (?,?,7,?,?,?)");
    for (let i = 0; i < 60; i++) old.run(tx(100 + i), A, i % 2 ? 'held' : 'dropped', PCN, 1000 + i);
    w.pay(B, 2, 20);
    const asked = new Set();
    await w.tick();
    assert.equal(w.balance(8), 600_000, '20 PCN at $0.03, in the first tick');
    for (let i = 0; i < 6; i++) {
      for (const p of w.asked) if (p.startsWith('/api/tx/')) asked.add(p.slice(8));
      if (i < 5) await w.tick();
    }
    asked.delete(tx(2));
    assert.equal(asked.size, 60, 'six ticks ask about all sixty, ten at a time');
  });

  it('many small payments to one address do not hold up another address', async (t) => {
    const w = await world(t);
    const open = w.db.prepare("INSERT INTO pcn_deposits (txid, address, chat_id, status, amount_sat, first_seen_at) VALUES (?,?,?,?,?,?)");
    for (let i = 0; i < 120; i++) open.run(tx(100 + i), A, 7, 'confirming', PCN, 1000 + i);
    open.run(tx(900), B, 8, 'seen', PCN, 5000);
    open.run(tx(901), B, 8, 'confirming', PCN, 5001);
    const { moving } = openDeposits(w.db);
    assert.equal(moving.length, 50);
    assert.deepEqual(moving.slice(0, 2).map((d) => d.txid), [tx(100), tx(901)], 'one of each address first, the one in a block before the one that is not');
    assert.ok(moving.slice(0, 4).some((d) => d.txid === tx(900)));
  });

  it('a payment with no row is reported as a mismatch after an hour, and never credited by the check', async (t) => {
    const w = await world(t);
    w.pay(A, 1, 10);
    // What the old code left behind: the totals saved, no row.
    w.db.prepare('UPDATE pcn_addresses SET last_tx_count = 1, last_received_sat = ? WHERE address = ?').run(10 * PCN, A);
    let r = await w.tick();
    assert.equal(r.hb.pcn_books.state, 'ok', 'a difference is not reported the moment it is first seen');

    const s = kvGetJson(w.db, 'watch:pcn_books');
    assert.equal(s.open['1000'].diff, 10 * PCN);
    s.open['1000'].since -= 3600;
    kvSetJson(w.db, 'watch:pcn_books', s);
    r = await w.tick();
    assert.equal(r.hb.pcn_books.state, 'mismatch');
    assert.equal(r.hb.ok, true, 'the run itself did not fail');
    const [problem] = r.hb.pcn_books.problems;
    assert.match(problem.text, /^address #1000 \(.*\): 10\.00000000 PCN received on the chain has no record here/);
    assert.ok(!problem.text.includes(A), 'the full address is not in the alert');
    assert.deepEqual(w.rows(A), [], 'the check wrote no deposit');
    assert.equal(w.balance(7), 0, 'and credited nothing');

    // The documented repair: forget the totals, and the next tick reads the history again.
    w.db.prepare('UPDATE pcn_addresses SET last_tx_count = NULL, last_received_sat = NULL WHERE derivation_index = 1000').run();
    r = await w.tick();
    assert.equal(w.balance(7), 300_000);
    assert.equal(r.hb.pcn_books.state, 'ok');
  });

  it('a missed payment that a person already credited by hand is closed without a second credit', async (t) => {
    const w = await world(t);
    w.pay(A, 1, 10);
    w.db.prepare('UPDATE pcn_addresses SET last_tx_count = 1, last_received_sat = ? WHERE address = ?').run(10 * PCN, A);
    await w.tick();
    assert.equal(kvGetJson(w.db, 'watch:pcn_books').open['1000'].diff, 10 * PCN);
    // The other documented repair (README, "Monitoring").
    w.db.prepare(`INSERT INTO pcn_deposits (txid, address, chat_id, status, amount_sat, block_height, flagged_reason, first_seen_at)
      SELECT '${tx(1)}', address, chat_id, 'rejected', ${10 * PCN}, ${TIP - 10}, 'credited by hand', CAST(strftime('%s', 'now') AS INTEGER)
        FROM pcn_addresses WHERE derivation_index = 1000`).run();
    await w.tick();
    assert.deepEqual(kvGetJson(w.db, 'watch:pcn_books').open, {});
    // A later payment has the address read again: it alone is credited.
    w.pay(A, 2, 1);
    await w.tick();
    await w.tick();
    assert.equal(w.balance(7), 30_000);
  });

  it('an explorer that cannot be read is unknown to the check, never a match', async (t) => {
    const w = await world(t);
    await w.tick();
    const s = kvGetJson(w.db, 'watch:pcn_books');
    assert.ok(s.completed_at > 0);
    w.status = { status: 503, body: 'down' };
    let r = await w.tick();
    assert.equal(r.hb.pcn_books.state, 'ok', 'one bad tick keeps the last answer');
    assert.equal(r.hb.pcn_books.completed_at, s.completed_at, 'and does not refresh it');

    kvSetJson(w.db, 'watch:pcn_books', { ...s, completed_at: nowSec() - 25 * 3600 });
    r = await w.tick();
    assert.equal(r.hb.pcn_books.state, 'unknown');
  });
});
