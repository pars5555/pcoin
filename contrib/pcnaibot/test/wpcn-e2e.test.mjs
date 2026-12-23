// The wPCN top-up against the REAL verifier (contrib/wpcn-pay/server.mjs), with two fake BNB Smart
// Chain nodes and a fake price feed on localhost. wpcn-tags.test.mjs covers the rules one by one; this
// pins what the bot assumes about the verifier: that it gives out the codes, that looking claims
// nothing, that asking for a credit claims, and what its answers and records look like.
//
// Skipped where the verifier's source is not beside this folder (WPCN_PAY_SERVER names it elsewhere).

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { adminCredit } from '../lib/admin-api.mjs';
import { reconcile } from '../lib/deposits.mjs';
import { parseScaled, rateToE12, satsToNanoUsd } from '../lib/money.mjs';
import { WpcnService, STATE } from '../lib/wpcn.mjs';
import { saveTag, tagOfChat, tagText } from '../lib/wpcn-tags.mjs';
import { settleReviews } from '../lib/wpcn-review.mjs';
import { freshDb, user } from './fixtures.mjs';

const SERVER = process.env.WPCN_PAY_SERVER ?? join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'wpcn-pay', 'server.mjs');
const TOKEN = '0x290a5779a419cb9cb22fa087cdd1cd16da2d95f1';
const PAY_TO = `0x${'aa'.repeat(20)}`;
const SENDER = `0x${'bb'.repeat(20)}`;
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const RATE = '0.029712345678901';
const HEAD = 1000;
const START = 1_000_000;
const sat = (wpcn) => parseScaled(wpcn, 8);
const worth = (...amounts) => Number(amounts.reduce((a, x) => a + satsToNanoUsd(sat(x), rateToE12(RATE)), 0n) / 1000n);
const hex = (n) => `0x${BigInt(n).toString(16)}`;
const word = (v) => `0x${BigInt(v).toString(16).padStart(64, '0')}`;

const listen = (t, handler) => new Promise((done) => {
  const s = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(handler(body && JSON.parse(body)))); });
  });
  t.after(() => { s.closeAllConnections(); s.close(); });
  s.listen(0, '127.0.0.1', () => done(`http://127.0.0.1:${s.address().port}`));
});

// The verifier syncs each claim to disk through a read-only handle, which Windows refuses (EPERM).
const WINDOWS_FSYNC = `data:text/javascript,${encodeURIComponent(`
  import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
  const real = fs.fsyncSync;
  fs.fsyncSync = (fd) => { try { real(fd); } catch (e) { if (e.code !== 'EPERM') throw e; } };
  syncBuiltinESMExports();`)}`;

test('the real verifier: a payment goes to the code in its amount, whoever pastes it first', { skip: existsSync(SERVER) ? false : 'contrib/wpcn-pay is not here' }, async (t) => {
  const txs = new Map();
  const pay = (n, blocksAgo, ...amounts) => {
    const hash = word(n);
    txs.set(hash, {
      transactionHash: hash, status: '0x1', blockNumber: hex(HEAD - blocksAgo), blockHash: word(500 - blocksAgo),
      logs: amounts.map((a, i) => ({ address: TOKEN, topics: [TRANSFER, word(SENDER), word(PAY_TO)], data: word(sat(a)), logIndex: hex(4 + i) })),
    });
    return hash;
  };
  // Two nodes: the verifier believes nothing that only one of them says.
  const alone = new Set();                              // what only the first of them has
  const node = (first) => ({ method, params }) => ({
    jsonrpc: '2.0', id: 1,
    result: method === 'eth_getTransactionReceipt' ? (first || !alone.has(params[0]) ? txs.get(params[0]) ?? null : null)
      : method === 'eth_blockNumber' ? hex(HEAD)
        : method === 'eth_getBlockByNumber' ? { hash: word(500 - (HEAD - Number(params[0]))) } : '0x38',
  });
  const rpcUrls = [await listen(t, node(true)), await listen(t, node(false))];
  const price = await listen(t, () => ({ creditRateUsd: Number(RATE), stale: false, ageSeconds: 1 }));
  const dir = mkdtempSync(join(tmpdir(), 'pcnaibot-e2e-'));
  const claims = join(dir, 'claims');
  mkdirSync(claims);
  const claimed = () => readdirSync(claims).filter((f) => f.startsWith('0x')).length;
  const port = await new Promise((done) => { const s = createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => done(p)); }); });
  writeFileSync(join(dir, 'verifier.json'), JSON.stringify({
    token: TOKEN, payTo: PAY_TO, decimals: 8, minConfirmations: 3, bonusPercent: 0, rpcUrls, priceUrl: price,
    dbDir: claims, port, clients: { 'token-of-this-bot': 'pcnaibot', 'token-of-another': 'another-service' },
  }));
  const verifier = spawn(process.execPath, [...(process.platform === 'win32' ? ['--import', WINDOWS_FSYNC] : []), SERVER],
    { env: { ...process.env, WPCN_PAY_CONFIG: join(dir, 'verifier.json') }, stdio: 'ignore' });
  t.after(() => verifier.kill());
  const endpoint = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i++) {
    if (await fetch(`${endpoint}/health`).then((r) => r.ok, () => false)) break;
    assert.ok(i < 100, 'the verifier did not start');
    await new Promise((r) => setTimeout(r, 100));
  }

  const db = freshDb({ balanceMicro: START, chats: [7, 8] });
  const bot = new WpcnService(db, { token: 'token-of-this-bot', endpoint, enabled: true });
  const other = new WpcnService(freshDb({ chats: [1] }), { token: 'token-of-another', endpoint, enabled: true }).client;
  const got = (chat) => user(db, chat).b - START;
  const settle = () => settleReviews(db, bot.client);

  // The codes. Chat 7 was shown one before the verifier gave them out: it gets the same one.
  saveTag(db, 7, 1234);
  assert.deepEqual([await bot.tagOf(7), await bot.tagOf(7)], [1234, 1234]);
  const eight = tagText(await bot.tagOf(8));
  assert.ok(/^\d{5}$/.test(eight) && eight !== '01234' && tagOfChat(db, 8) === Number(eight));

  // A stranger is first with the hash of chat 7's payment.
  const first = pay(1, 10, '50.00001234');
  assert.equal((await bot.verifyAndCredit(8, first)).state, 'needs_person');
  assert.equal(got(8), 0);
  assert.equal(claimed(), 0, 'the verifier has claimed nothing');
  assert.equal((await bot.verifyAndCredit(7, first)).state, STATE.CREDITED);
  assert.equal(got(7), worth('50.00001234'));
  assert.equal(claimed(), 1);

  // Too fresh: the verifier's own confirmation count still decides.
  const fresh = pay(2, 0, '1.00001234');
  const waiting = await bot.verifyAndCredit(7, fresh);
  assert.deepEqual([waiting.state, waiting.confirmations, waiting.required], [STATE.CONFIRMING, 1, 3]);
  assert.equal((await bot.verifyAndCredit(7, word(3))).state, STATE.PENDING, 'a hash the chain does not know');

  // One transaction for two customers, and a transfer for nobody.
  const shared = pay(4, 10, '10.00001234', `20.000${eight}`, '5');
  const mine = await bot.verifyAndCredit(7, shared);
  assert.deepEqual([mine.state, mine.review.logs.map((l) => l.raw)], [STATE.CREDITED, [sat('5')]]);
  assert.equal((await bot.verifyAndCredit(8, shared)).state, STATE.CREDITED);
  assert.equal(got(7), worth('50.00001234', '10.00001234'));      // fractions of a millionth carry over
  assert.equal(got(8), worth(`20.000${eight}`));

  // An answer that never arrived: the claim is in the verifier, the credit is not here.
  const lost = pay(5, 10, '0.00001234');                // under a millionth in dollars: "e-7" on the wire
  await bot.client.verify(lost, '7');
  assert.deepEqual(await bot.verifyAndCredit(7, lost).then((r) => [r.state, r.healed]), [STATE.CREDITED, true]);

  // No code: left alone, until the owner credits it by hand. Then no other service takes it either.
  const plain = pay(6, 10, '50');
  assert.equal((await bot.verifyAndCredit(7, plain)).state, 'needs_person');
  const before = claimed();
  adminCredit(db, { chatId: 7, microUsd: 1_480_000n, note: `wPCN ${plain}`, requestId: 'req-00001' });
  assert.deepEqual(await settle(), [{ chatId: 7, micro: 1_480_000, txhash: plain, taken: null }]);
  assert.equal(claimed(), before + 1);
  assert.equal((await other.verify(plain, 'x')).state, STATE.ALREADY_CLAIMED);
  assert.equal((await bot.verifyAndCredit(7, plain)).yours, true);

  // Credited by hand although it carries the code of another customer: the owner is told, and when that
  // customer pastes it, a person decides. It is not credited a second time on its own.
  const odd = pay(8, 10, `30.000${eight}`);
  assert.equal((await bot.verifyAndCredit(7, odd)).state, 'needs_person');
  adminCredit(db, { chatId: 7, microUsd: 890_000n, note: odd, requestId: 'req-00002' });
  assert.deepEqual((await settle()).map((p) => p.taken), ['code']);
  assert.equal((await bot.verifyAndCredit(8, odd)).review.why, 'by_hand');

  // Another PCoin service asks for a payment that carries this bot's code: refused, with and without
  // asking for a code of its own, and it is still there for the customer.
  const aimed = pay(7, 10, '30.00001234');
  assert.equal((await other.verify(aimed, 'x')).state, STATE.ALREADY_CLAIMED);
  assert.equal((await other.verify(aimed, 'x', { requireCode: true })).state, STATE.WRONG_CODE);
  assert.equal((await bot.verifyAndCredit(7, aimed)).state, STATE.CREDITED);

  // One node alone is not believed: nothing is credited, nothing is claimed, and it is asked again.
  alone.add(pay(9, 10, '40.00001234'));
  const count = claimed();
  assert.ok([STATE.UNREADABLE, STATE.PENDING].includes((await bot.verifyAndCredit(7, word(9))).state));
  assert.equal(claimed(), count);
  alone.clear();
  assert.equal((await bot.verifyAndCredit(7, word(9))).state, STATE.CREDITED);
  assert.equal(reconcile(db).ok, true);
});
