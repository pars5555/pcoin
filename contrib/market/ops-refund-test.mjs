// node contrib/market/ops-refund-test.mjs -- the wrap refund, the login guard and the
// wallet lookup, against a fake wallet. Nothing here touches a node or a network.
import assert from 'node:assert/strict';
import { opsRefundPcn } from './ops-refund.mjs';
import { opsSendPcn } from './ops-send.mjs';
import { walletHistory } from './wallet-history.mjs';
import { makeLoginGuard, shortEmail } from './login-guard.mjs';
import { totpStep, base32Encode } from './admin.mjs';
import { makeDelivery } from './delivery.mjs';

const TO = 'pc1qclkpmsdklwehq54fztw5qw8ssnuwmee3szaz2e';
const DEP = 'ab'.repeat(32), KEY = `${DEP}:pc1qtestdepositaddress`;
const cfg = { refundToken: 'refund-token-1', sendToken: 'send-token-1' };
let n = 0;
const check = async (name, fn) => { await fn(); n += 1; console.log('  ok  ', name); };

/** history: newest LAST, as listtransactions returns it; pages count from the newest. */
function wallet(history = [], { list = null, send = null, hold = null } = {}) {
  const all = [...history], sent = [];
  return { sent, reads: 0, async wallet(method, params) {
    if (method === 'listtransactions') {
      this.reads += 1;
      if (list) throw list;
      const [, count, skip] = params;
      return all.slice(Math.max(0, all.length - skip - count), Math.max(0, all.length - skip));
    }
    if (method === 'getbalances') return { mine: { trusted: 1e6 } };
    if (method === 'sendtoaddress') {
      if (hold) await hold;
      if (send) throw send;
      const t = { category: 'send', comment: params[2], txid: 'f'.repeat(62) + String(sent.length).padStart(2, '0'),
        address: params[0], amount: -params[1], time: 1, confirmations: 0 };
      sent.push(t); all.push(t);
      return t.txid;
    }
    throw new Error('unexpected ' + method);
  } };
}
const told = [];
const go = (node, over = {}, o = {}) => opsRefundPcn({ auth: 'Bearer refund-token-1',
  raw: JSON.stringify({ key: KEY, to: TO, pcn: 250, ...over }), cfg, node, notify: (...a) => told.push(a), ...o });
const rpcError = (m, code) => Object.assign(new Error(m), { rpcCode: code });

await check('no token configured: OFF; a wrong or longer token: refused', async () => {
  assert.equal((await go(wallet(), {}, { cfg: {} })).code, 503);
  for (const auth of ['', 'Bearer x', 'Bearer refund-token-1x', 'Bearer send-token-1', 'Bearer ' + 'é'.repeat(14)]) {
    assert.equal((await go(wallet(), {}, { auth })).code, 401, auth);
  }
});
await check('bad key, address, amount or body: 400 and nothing is sent', async () => {
  const w = wallet();
  for (const bad of [{ key: 'x' }, { key: 'a b c d e' }, { to: 'bc1qnotours' }, { to: '' }, { pcn: 0 }, { pcn: -1 }, { pcn: 600.01 }, { pcn: 'all' }, { pcn: null }]) {
    assert.equal((await go(w, bad)).code, 400, JSON.stringify(bad));
  }
  for (const raw of ['', 'null', '[]', '7', '{']) assert.equal((await go(w, {}, { raw })).code, 400, raw);
  assert.equal(w.sent.length, 0);
});
await check('a refund goes out once, with the wrap key as its comment, and the ops message says how much and where', async () => {
  told.length = 0;
  const w = wallet();
  const r = await go(w);
  assert.equal(r.code, 200, JSON.stringify(r.obj));
  assert.deepEqual([r.obj.already, r.obj.pcn, r.obj.to, w.sent.length, w.sent[0].comment], [false, 250, TO, 1, KEY]);
  assert.equal(told.length, 1);
  assert.equal(told[0].length, 1, 'notify takes ONE text; a second argument is dropped in silence');
  assert.match(told[0][0], /250 PCN refunded/); assert.ok(told[0][0].includes(TO) && told[0][0].includes(r.obj.txid));
  const again = await go(w);
  assert.deepEqual([again.code, again.obj.already, again.obj.txid, again.obj.to, again.obj.pcn, w.sent.length], [200, true, r.obj.txid, TO, 250, 1]);
});
await check('two requests at the same moment pay once', async () => {
  let open; const hold = new Promise((ok) => { open = ok; });
  const w = wallet([], { hold });
  const a = go(w), b = go(w);
  await new Promise((ok) => setTimeout(ok, 20)); open();
  const codes = (await Promise.all([a, b])).map((r) => r.code).sort();
  assert.deepEqual(codes, [200, 409]); assert.equal(w.sent.length, 1);
  assert.equal((await go(w)).obj.already, true, 'and the key is free again afterwards');
});
await check('an old refund is found however far back it is', async () => {
  const old = { category: 'send', comment: KEY, txid: 'c'.repeat(64), address: TO, amount: -250, confirmations: 9000 };
  const w = wallet([old, ...Array.from({ length: 2500 }, (_, i) => ({ category: 'receive', txid: 't' + i, confirmations: 5 }))]);
  const r = await go(w);
  assert.deepEqual([r.obj.already, r.obj.txid, w.sent.length], [true, 'c'.repeat(64), 0]);
  assert.equal((await walletHistory(w)).length, 2501);
});
await check('a payment that never stood does not count as one', async () => {
  const dead = [{ category: 'send', comment: KEY, txid: 'd'.repeat(64), abandoned: true, confirmations: 0 },
    { category: 'send', comment: KEY, txid: 'e'.repeat(64), confirmations: -3 }];
  const w = wallet(dead);
  assert.equal((await go(w)).obj.already, false); assert.equal(w.sent.length, 1);
});
await check('history unreadable: 503, nothing sent -- also when the answer is not a list', async () => {
  const w = wallet([], { list: new Error('timeout') });
  assert.equal((await go(w)).code, 503); assert.equal(w.sent.length, 0);
  assert.equal((await go({ wallet: async () => null })).code, 503);
});
await check('the node says no: 400, plainly nothing sent. The answer is lost: 502, check first', async () => {
  const no = await go(wallet([], { send: rpcError('Insufficient funds', -6) }));
  assert.equal(no.code, 400); assert.match(no.obj.error, /Nothing was sent/);
  const lost = await go(wallet([], { send: new Error('socket hang up') }));
  assert.equal(lost.code, 502); assert.match(lost.obj.error, /BEFORE trying again/);
});
await check('a deposit that market-hot itself paid is not refunded to ourselves, unless the address was typed', async () => {
  const w = wallet([{ category: 'send', comment: 'send:withdrawal-9', txid: DEP, address: 'pc1qtestdepositaddress', amount: -250, confirmations: 200 }]);
  const r = await go(w);
  assert.equal(r.code, 400); assert.match(r.obj.error, /Type the address/); assert.equal(w.sent.length, 0);
  assert.equal((await go(w, { typed: 'yes' })).code, 400, 'only a real true counts');
  assert.equal((await go(w, { typed: true })).code, 200); assert.equal(w.sent.length, 1);
});
await check('Send PCN: the ops message carries the amount and the address, escaped; a refusal is a refusal', async () => {
  told.length = 0;
  const w = wallet();
  const send = (over = {}, node = w) => opsSendPcn({ auth: 'Bearer send-token-1', cfg, node, notify: (...a) => told.push(a),
    raw: JSON.stringify({ key: 'send:abc123def', to: TO, pcn: 5, note: 'a <b> & c', ...over }) });
  assert.equal((await send()).code, 200);
  assert.equal(told[0].length, 1); assert.ok(told[0][0].includes('5 PCN') && told[0][0].includes(TO) && told[0][0].includes('a &lt;b&gt; &amp; c'));
  assert.equal((await send({ key: 'send:other00' }, wallet([], { send: rpcError('Insufficient funds', -6) }))).code, 400);
  let open; const hold = new Promise((ok) => { open = ok; });
  const w2 = wallet([], { hold }); const two = [send({}, w2), send({}, w2)];
  await new Promise((ok) => setTimeout(ok, 20)); open();
  assert.deepEqual((await Promise.all(two)).map((r) => r.code).sort(), [200, 409]); assert.equal(w2.sent.length, 1);
});
await check('delivery finds an order however far back it was paid', async () => {
  const w = wallet([{ category: 'send', comment: 'order-1', txid: '9'.repeat(64), confirmations: 9000 },
    ...Array.from({ length: 1500 }, (_, i) => ({ category: 'receive', txid: 't' + i, confirmations: 5 }))]);
  const D = makeDelivery({ pool: {}, node: w, notify: async () => {} });
  assert.equal(await D.findSentTx('order-1'), '9'.repeat(64)); assert.equal(await D.findSentTx('order-2'), null);
  assert.deepEqual(await makeDelivery({ pool: {}, node: { wallet: async () => null }, notify: async () => {} }).alreadySent('order-1')
    .then((r) => r.known), false, 'an answer that is not a list is unknown, not "never paid"');
});

// ── wrong passwords ──────────────────────────────────────────────────────────
let clock = 1e12; const MIN = 60_000;
const guard = () => { told.length = 0; return makeLoginGuard({ notify: (...a) => told.push(a), now: () => clock }); };
const miss = (g, k, email, ip) => { for (let i = 0; i < k; i++) g.failed(email, ip); };
await check('six wrong passwords from one connection: that connection waits, the customer elsewhere does not', async () => {
  const g = guard();
  miss(g, 5, 'v@x.io', '1.1.1.1'); assert.equal(g.blocked('v@x.io', '1.1.1.1'), null);
  miss(g, 1, 'v@x.io', '1.1.1.1'); assert.match(g.blocked('v@x.io', '1.1.1.1'), /15 minutes/);
  assert.equal(g.blocked('v@x.io', '2.2.2.2'), null); assert.equal(g.blocked('w@x.io', '1.1.1.1'), null);
  clock += 15 * MIN; assert.equal(g.blocked('v@x.io', '1.1.1.1'), null);
});
await check('the right password clears the earlier mistakes', async () => {
  const g = guard();
  miss(g, 5, 'v@x.io', '1.1.1.1'); g.passed('v@x.io', '1.1.1.1'); miss(g, 5, 'v@x.io', '1.1.1.1');
  assert.equal(g.blocked('v@x.io', '1.1.1.1'), null);
});
await check('one connection against many accounts: refused after 30, and ops is told once', async () => {
  const g = guard();
  for (let i = 0; i < 40; i++) g.failed(`u${i}@x.io`, '1.1.1.1');
  assert.match(g.blocked('fresh@x.io', '1.1.1.1'), /15 minutes/); assert.equal(g.blocked('fresh@x.io', '3.3.3.3'), null);
  assert.equal(told.length, 1); assert.match(told[0][0], /One connection/);
});
await check('one account from everywhere: paused for an hour, told once, the address shortened', async () => {
  const g = guard();
  for (let i = 0; i < 60; i++) g.failed('victim@x.io', `10.0.0.${i}`);
  assert.match(g.blocked('victim@x.io', '9.9.9.9'), /Forgot password/); assert.equal(g.blocked('other@x.io', '9.9.9.9'), null);
  assert.equal(told.length, 1); assert.equal(told[0].length, 1); assert.ok(told[0][0].includes('vi…@x.io') && !told[0][0].includes('victim'));
  clock += 60 * MIN; assert.equal(g.blocked('victim@x.io', '9.9.9.9'), null);
  assert.equal(shortEmail('a@b.co'), 'a…@b.co');
});
await check('an IPv6 block is one connection; a failing notifier stops nothing', async () => {
  const g = makeLoginGuard({ notify: () => { throw new Error('down'); }, now: () => clock });
  for (let i = 0; i < 40; i++) g.failed(`u${i}@x.io`, `2001:db8:1:2:${i}::1`);
  assert.match(g.blocked('fresh@x.io', '2001:db8:1:2:ffff::9'), /15 minutes/); assert.equal(g.blocked('fresh@x.io', '2001:db8:1:3::9'), null);
});
await check('the market panel can tell which 30-second step a code belongs to', async () => {
  const secret = base32Encode(Buffer.from('12345678901234567890'));       // RFC 6238 test key
  assert.equal(totpStep(secret, '287082', 59_000), 1); assert.equal(totpStep(secret, '287082', 89_000), 1);
  assert.equal(totpStep(secret, '287082', 150_000), null); assert.equal(totpStep(secret, '28708', 59_000), null);
});
console.log(`ALL ${n} CHECKS PASSED`);
