// What the watcher tells a user about a PCN payment, and when: watch.mjs as its own process, one tick at a time,
// against an explorer, a price service and a Telegram on 127.0.0.1 (2026-12-24).
//
// Pinned:
//   * "Payment is in a block" names the number of confirmations that applies. Freshly mined coins need 100, and were
//     told 3. While nobody knows whether they were mined, it is not sent;
//   * it comes ONCE for every payment, also for one first seen outside a block, which used to hear nothing more;
//   * a payment that is credited in the same tick gets only the credit message;
//   * Telegram being slow holds up no credit, and a notice it does not take is not sent again.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { openDb, pendingMigrations, applyMigration, nowSec } from '../lib/db.mjs';
import { t as text } from '../lib/i18n.mjs';

const WATCH = join(dirname(fileURLToPath(import.meta.url)), '..', 'watch.mjs');
const TIP = 9000;
const A = `pc1q${'a'.repeat(38)}`;   // chat 7
const B = `pc1q${'b'.repeat(38)}`;   // chat 8
const PCN = 100_000_000;
const tx = (n) => String(n).padStart(64, '0');

// The three messages, in full.
const spotted = (pcn) => text('en', 'dep.seen', { pcn: `${pcn}.00000000`, conf: 3 });
const inBlock = (pcn, conf) => text('en', 'dep.confirming', { pcn: `${pcn}.00000000`, conf });
const credited = (pcn) => {
  const usd = (pcn * 0.03).toFixed(4);
  return `${text('en', 'dep.credited', { pcn: `${pcn}.00000000`, usd, rate: '0.03' })}\n${text('en', 'dep.balance', { balance: `$${usd}` })}`;
};

// Loaded before watch.mjs: what it sends to Telegram comes here. (And Windows refuses fsync on a handle opened for
// reading; there, only that error is let go.)
const PRELOAD = `data:text/javascript,${encodeURIComponent(`
  import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
  const send = globalThis.fetch;
  globalThis.fetch = (to, init) => send(String(to).replace('https://api.telegram.org', process.env.FAKE_TELEGRAM), init);
  if (process.platform === 'win32') {
    const real = fs.fsyncSync;
    fs.fsyncSync = (fd) => { try { real(fd); } catch (e) { if (e.code !== 'EPERM') throw e; } };
    syncBuiltinESMExports();
  }`)}`;

// `w.telegram(chat)` may answer a message itself: an answer { status, body }, or 'hangup'.
async function world(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pcnaibot-notices-'));
  const db = openDb(join(dir, 'w.db'));
  for (const m of pendingMigrations(db)) applyMigration(db, m);
  [[7, A], [8, B]].forEach(([chat, address], i) => {
    db.prepare('INSERT INTO users (chat_id, model, created_at) VALUES (?,?,?)').run(chat, 'studio', nowSec());
    db.prepare('INSERT INTO pcn_addresses (derivation_index, address, chat_id, assigned_at) VALUES (?,?,?,?)').run(1000 + i, address, chat, nowSec());
  });
  const w = { tip: TIP, price: 0.03, pays: [], said: [], telegram: null, history: (items) => items, asked: null };

  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', async () => {
      const send = (body, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
      const path = req.url.split('?')[0];
      if (path.endsWith('/sendMessage')) {
        const m = JSON.parse(raw);
        w.said.push([m.chat_id, m.text]);
        const answer = await w.telegram?.(m.chat_id);
        if (answer === 'hangup') return req.socket.destroy();
        return send(answer?.body ?? { ok: true, result: { message_id: w.said.length } }, answer?.status);
      }
      if (path === '/price') return w.price === null ? send({}, 503) : send({ creditRateUsd: w.price, sellPriceUsd: 0.031, floorUsd: 0, state: 'live', stale: false, ageSeconds: 5 });

      const index = { stale: false, node_reachable: true, blocks_behind: 0, indexed_height: w.tip, node_height: w.tip, reorg_count: 1, blocks_unwound: 1 };
      const paid = (address, inABlock) => w.pays.filter((p) => p.address === address && (p.height !== null) === inABlock);
      if (path === '/api/status') return send({ index });
      if (path === '/api/addresses') {
        return send({ index, addresses: JSON.parse(raw).addresses.map((address) => {
          const all = paid(address, true);
          return { address, used: true, balance: { unconfirmed: { known: true, tx_count: paid(address, false).length },
            lifetime: { tx_count: all.length, received_sat: all.reduce((sum, p) => sum + p.sat, 0) } } };
        }) });
      }
      const address = /^\/api\/address\/([^/]+)\/txs$/.exec(path)?.[1];
      if (address) {
        const items = (inABlock) => w.history(paid(address, inABlock).map((p) => ({ txid: p.txid, height: p.height, received_sat: p.sat })));
        return send({ index, unconfirmed: { known: true, items: items(false) }, confirmed: { items: items(true), total: items(true).length } });
      }
      const p = w.pays.find((x) => path === `/api/tx/${x.txid}`);
      if (!p || p.unreadable) return send({}, 503);
      send({ index, tx: p.height === null ? { status: 'unconfirmed', height: null, confirmations: 0, block_hash: null }
        : { status: 'confirmed', height: p.height, confirmations: w.tip - p.height + 1, block_hash: tx(p.height), is_coinbase: p.mined } });
      w.asked?.();
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const conf = join(dir, 'pcnaibot.conf');
  const heartbeat = join(dir, 'heartbeat.json');
  writeFileSync(conf, Object.entries({
    DB_PATH: join(dir, 'w.db'), HEARTBEAT_FILE: heartbeat, WATCHER_LOG: join(dir, 'watcher.log'),
    EXPLORER_URL: base, PRICE_URL: `${base}/price`, TELEGRAM_TOKEN: '1:test',
  }).map(([k, v]) => `${k}=${v}`).join('\n'));

  // Height null: outside a block. `mined` undefined: the explorer does not say.
  w.pay = (to, n, pcn, height = null, mined = false) => {
    const p = { address: to, txid: tx(n), sat: pcn * PCN, height, mined };
    w.pays.push(p);
    return p;
  };
  // One tick; returns the messages that went out, as [chat, text]. Not by the exit code: on Windows node 24 can break
  // off in process.exit(), with all the work done.
  w.tick = () => new Promise((resolve, reject) => {
    const from = w.said.length;
    rmSync(heartbeat, { force: true });
    execFile(process.execPath, ['--import', PRELOAD, WATCH], { env: { ...process.env, PCNAIBOT_CONF: conf, FAKE_TELEGRAM: base } }, (_err, _out, stderr) => {
      try {
        assert.equal(JSON.parse(readFileSync(heartbeat, 'utf8')).ok, true, stderr);
        resolve(w.said.slice(from));
      } catch (e) { reject(e); }
    });
  });
  w.balance = (chat) => db.prepare('SELECT balance_micro_usd b FROM users WHERE chat_id = ?').get(chat).b;
  w.status = (p) => db.prepare('SELECT status s FROM pcn_deposits WHERE txid = ?').get(p.txid).s;
  t.after(() => { server.close(); db.close(); });
  return w;
}

// Every tick is a process of its own, so the tests run side by side.
describe('what the watcher tells about a payment', { concurrency: 4 }, () => {
  it('freshly mined coins are told 100 confirmations, once', async (t) => {
    const w = await world(t);
    w.pay(A, 1, 50, TIP, true);
    assert.deepEqual(await w.tick(), [[7, inBlock(50, 100)]]);
    for (const confirmations of [3, 99]) {
      w.tip = TIP - 1 + confirmations;
      assert.deepEqual(await w.tick(), [], `${confirmations} confirmations`);
    }
    assert.equal(w.balance(7), 0);
    w.tip = TIP + 99;
    assert.deepEqual(await w.tick(), [[7, credited(50)]]);
    assert.deepEqual(await w.tick(), []);
  });

  it('a payment first seen outside a block is told again when it is in one, once', async (t) => {
    const w = await world(t);
    // Not the first time that the watcher looks at this address.
    assert.deepEqual(await w.tick(), []);
    const p = w.pay(A, 1, 10);
    assert.deepEqual(await w.tick(), [[7, spotted(10)]]);
    assert.deepEqual(await w.tick(), []);
    p.height = TIP;
    assert.deepEqual(await w.tick(), [[7, inBlock(10, 3)]]);
    assert.deepEqual(await w.tick(), [], 'a minute later');
    w.tip = TIP + 1;
    assert.deepEqual(await w.tick(), [], 'the second confirmation');
    w.tip = TIP + 2;
    assert.deepEqual(await w.tick(), [[7, credited(10)]]);
    assert.deepEqual(await w.tick(), []);
  });

  it('not twice either when the explorer lists it twice, or a reorganisation moves it', async (t) => {
    const w = await world(t);
    const p = w.pay(A, 1, 10);
    assert.deepEqual(await w.tick(), [[7, spotted(10)]]);
    p.height = TIP;
    w.history = (items) => [...items, ...items];
    assert.deepEqual(await w.tick(), [[7, inBlock(10, 3)]]);
    p.height = null;
    assert.deepEqual(await w.tick(), [], 'its block is gone');
    p.height = w.tip = TIP + 1;
    assert.deepEqual(await w.tick(), [], 'it is in another one');
    assert.deepEqual(await w.tick(), []);
    w.tip = TIP + 3;
    assert.deepEqual(await w.tick(), [[7, credited(10)]]);
  });

  it('credited in the same tick: only the credit message', async (t) => {
    const w = await world(t);
    w.pay(A, 1, 10, TIP - 10);
    const p = w.pay(B, 2, 20);
    assert.deepEqual(await w.tick(), [[8, spotted(20)], [7, credited(10)]]);
    // A tick asks about it twice, and the block with its third confirmation comes in between.
    p.height = TIP - 1;
    w.asked = () => { w.tip = TIP + 1; };
    assert.deepEqual(await w.tick(), [[8, credited(20)]]);
  });

  it('nobody knows yet whether the coins were mined: no number is named', async (t) => {
    const w = await world(t);
    const p = Object.assign(w.pay(A, 1, 50, TIP), { mined: undefined });
    assert.deepEqual(await w.tick(), [], 'the explorer does not say');
    p.unreadable = true;
    assert.deepEqual(await w.tick(), [], 'the explorer does not answer');
    Object.assign(p, { unreadable: false, mined: true });
    assert.deepEqual(await w.tick(), [[7, inBlock(50, 100)]]);
    assert.deepEqual(await w.tick(), []);
  });

  it('it has its confirmations and cannot be credited yet: told once, like any other', async (t) => {
    const w = await world(t);
    w.price = null;
    const p = w.pay(A, 1, 10);
    assert.deepEqual(await w.tick(), [[7, spotted(10)]]);
    p.height = TIP - 2;
    assert.deepEqual(await w.tick(), [[7, inBlock(10, 3)]], 'no rate');
    assert.deepEqual(await w.tick(), []);
    w.price = 0.03;
    const large = w.pay(B, 2, 10_000, TIP - 2);
    assert.deepEqual(await w.tick(), [[7, credited(10)], [8, inBlock(10_000, 3)]]);
    assert.equal(w.status(large), 'held', 'a person has to look at this one');
    assert.deepEqual(await w.tick(), []);
  });

  it('Telegram being slow holds up no credit', async (t) => {
    const w = await world(t);
    w.pay(A, 1, 10);
    w.pay(A, 2, 10, TIP);
    w.pay(B, 3, 20, TIP - 10);
    // It answers when the other user has their money, or after five seconds.
    const then = [];
    w.telegram = async () => {
      for (let i = 0; i < 100 && !w.balance(8); i++) await new Promise((r) => setTimeout(r, 50));
      then.push(w.balance(8));
    };
    assert.deepEqual(await w.tick(), [[7, spotted(10)], [8, credited(20)], [7, inBlock(10, 3)]]);
    assert.deepEqual(then, [600_000, 600_000, 600_000]);
  });

  it('a notice that Telegram does not take is not sent again, and the money still arrives', async (t) => {
    const w = await world(t);
    const both = [w.pay(A, 1, 10), w.pay(B, 2, 20)];
    assert.equal((await w.tick()).length, 2);
    for (const p of both) p.height = TIP;
    w.telegram = (chat) => (chat === 7 ? { status: 403, body: { ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' } } : 'hangup');
    assert.deepEqual(await w.tick(), [[7, inBlock(10, 3)], [8, inBlock(20, 3)]]);
    assert.deepEqual(await w.tick(), []);
    w.tip = TIP + 2;
    await w.tick();
    assert.deepEqual([w.balance(7), w.balance(8)], [300_000, 600_000]);
  });
});
