// Tests for ops-send.mjs -- run with `node contrib/market/ops-send-test.mjs`.
// A fake wallet stands in for market-hot; nothing here touches a node.
// Every guard is shown REFUSING, because a guard only ever seen passing is untested.
import assert from 'node:assert/strict';
import { opsSendPcn } from './ops-send.mjs';

const TOKEN = 'test-send-token';
const TO = 'pc1qclkpmsdklwehq54fztw5qw8ssnuwmee3szaz2e';
const NOW = Date.UTC(2026, 8, 24, 12, 0, 0);
const cfg = { sendToken: TOKEN, sendMaxPcn: 1000, sendDayMaxPcn: 2000 };

function wallet(history = [], { failList = false, failSend = false, trusted = null } = {}) {
  const sent = [];
  return {
    sent,
    async wallet(method, params) {
      if (method === 'getbalances') {
        if (trusted === null) throw new Error('balance not modelled');
        return { mine: { trusted } };
      }
      if (method === 'listtransactions') {
        if (failList) throw new Error('rpc timeout');
        return [...history, ...sent];
      }
      if (method === 'sendtoaddress') {
        if (failSend) throw new Error('socket hang up');
        const txid = 'f'.repeat(63) + String(sent.length);
        sent.push({ category: 'send', comment: params[2], txid, amount: -params[1], time: Math.floor(NOW / 1000), confirmations: 0 });
        return txid;
      }
      throw new Error('unexpected ' + method);
    },
  };
}
const req = (o) => JSON.stringify({ key: 'send:abc123def', to: TO, pcn: 500, note: 'AionCore bounty', ...o });
let n = 0;
const check = async (name, fn) => { await fn(); n += 1; console.log('  ok  ', name); };

await check('no token configured: OFF, not open', async () => {
  const r = await opsSendPcn({ auth: 'Bearer x', raw: req(), cfg: {}, node: wallet(), now: NOW });
  assert.equal(r.code, 503);
});
await check('wrong token is refused', async () => {
  const r = await opsSendPcn({ auth: 'Bearer nope', raw: req(), cfg, node: wallet(), now: NOW });
  assert.equal(r.code, 401);
});
await check('bad key, bad address, zero and over-cap amounts are refused and nothing is sent', async () => {
  const w = wallet();
  for (const bad of [{ key: 'abc' }, { to: 'bc1qnotours' }, { pcn: 0 }, { pcn: -5 }, { pcn: 1000.01 }, { pcn: 'lots' }]) {
    const r = await opsSendPcn({ auth: 'Bearer ' + TOKEN, raw: req(bad), cfg, node: w, now: NOW });
    assert.equal(r.code, 400, JSON.stringify(bad));
  }
  assert.equal(w.sent.length, 0);
});
await check('a good send goes out once, with the key as the comment', async () => {
  const w = wallet();
  const r = await opsSendPcn({ auth: 'Bearer ' + TOKEN, raw: req(), cfg, node: w, now: NOW });
  assert.equal(r.code, 200);
  assert.equal(r.obj.ok, true);
  assert.equal(r.obj.already, false);
  assert.equal(w.sent.length, 1);
  assert.equal(w.sent[0].comment, 'send:abc123def');
});
await check('the same key again returns the first txid and sends NOTHING new', async () => {
  const w = wallet();
  const a = await opsSendPcn({ auth: 'Bearer ' + TOKEN, raw: req(), cfg, node: w, now: NOW });
  const b = await opsSendPcn({ auth: 'Bearer ' + TOKEN, raw: req(), cfg, node: w, now: NOW });
  assert.equal(b.obj.already, true);
  assert.equal(b.obj.txid, a.obj.txid);
  assert.equal(w.sent.length, 1);
});
await check('the daily cap counts earlier sends and refuses the one that would cross it', async () => {
  const earlier = [
    { category: 'send', comment: 'send:earlier1', txid: 'a', amount: -900, time: Math.floor(NOW / 1000) - 3600, confirmations: 3 },
    { category: 'send', comment: 'send:earlier2', txid: 'b', amount: -900, time: Math.floor(NOW / 1000) - 7200, confirmations: 3 },
    // outside the window, and not a panel send: neither counts
    { category: 'send', comment: 'send:old', txid: 'c', amount: -900, time: Math.floor(NOW / 1000) - 90000, confirmations: 99 },
    { category: 'send', comment: 'wrap:refund', txid: 'd', amount: -250, time: Math.floor(NOW / 1000) - 60, confirmations: 1 },
  ];
  const w = wallet(earlier);
  const over = await opsSendPcn({ auth: 'Bearer ' + TOKEN, raw: req({ pcn: 250 }), cfg, node: w, now: NOW });
  assert.equal(over.code, 400);
  assert.match(over.obj.error, /daily limit/);
  const fits = await opsSendPcn({ auth: 'Bearer ' + TOKEN, raw: req({ key: 'send:fits0001', pcn: 200 }), cfg, node: w, now: NOW });
  assert.equal(fits.code, 200);
  assert.equal(fits.obj.sentToday, 2000);
});
await check('a history that cannot be read sends NOTHING', async () => {
  const w = wallet([], { failList: true });
  const r = await opsSendPcn({ auth: 'Bearer ' + TOKEN, raw: req(), cfg, node: w, now: NOW });
  assert.equal(r.code, 503);
  assert.equal(w.sent.length, 0);
});
await check('a send whose answer is lost says "check before retrying", not "failed"', async () => {
  const r = await opsSendPcn({ auth: 'Bearer ' + TOKEN, raw: req(), cfg, node: wallet([], { failSend: true }), now: NOW });
  assert.equal(r.code, 502);
  assert.match(r.obj.error, /BEFORE trying again/);
});
await check('NO cap when none is configured (owner 2026-09-24): two 5,000 PCN sends in a row both go out', async () => {
  const w = wallet([], { trusted: 20000 });
  const open = { sendToken: TOKEN };
  const a = await opsSendPcn({ auth: 'Bearer ' + TOKEN, raw: req({ key: 'send:big00001', pcn: 5000 }), cfg: open, node: w, now: NOW });
  assert.equal(a.code, 200, JSON.stringify(a.obj));
  const b = await opsSendPcn({ auth: 'Bearer ' + TOKEN, raw: req({ key: 'send:big00002', pcn: 5000 }), cfg: open, node: w, now: NOW });
  assert.equal(b.code, 200, JSON.stringify(b.obj));
  assert.equal(w.sent.length, 2);
});
await check('a cap of 0 means no cap too', async () => {
  const w = wallet([], { trusted: 20000 });
  const r = await opsSendPcn({ auth: 'Bearer ' + TOKEN, raw: req({ pcn: 1224 }), cfg: { sendToken: TOKEN, sendMaxPcn: 0, sendDayMaxPcn: 0 }, node: w, now: NOW });
  assert.equal(r.code, 200, JSON.stringify(r.obj));
});
await check('more than market-hot holds is a plain refusal, and nothing is sent', async () => {
  const w = wallet([], { trusted: 100 });
  const r = await opsSendPcn({ auth: 'Bearer ' + TOKEN, raw: req({ pcn: 500 }), cfg: { sendToken: TOKEN }, node: w, now: NOW });
  assert.equal(r.code, 400);
  assert.match(r.obj.error, /holds 100\.00000000 PCN spendable/);
  assert.equal(w.sent.length, 0);
});
await check('pc1z is refused before block 24,000 and when height is unknown, accepted at 24,000+', async () => {
  const PC1Z = 'pc1zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3q3j0k5m';
  // Compute a real 32-byte v2 bech32m address inline so this test exercises full checksum + program length.
  const C = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
  const G = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  const pm = (v) => { let c = 1; for (const x of v) { const b = c >> 25; c = ((c & 0x1ffffff) << 5) ^ x; for (let i = 0; i < 5; i++) if ((b >> i) & 1) c ^= G[i]; } return c >>> 0; };
  const hrp = [3, 3, 0, 16, 3];
  const data5 = [2, ...Array(52).fill(4)]; // 52 * 5 = 260 bits -> 32 bytes (4 zero pad bits? 4=0b00100 -> last 4 bits 0100 non-zero; use 0!)
  data5[data5.length - 1] = 0;
  const mod = pm([...hrp, ...data5, 0, 0, 0, 0, 0, 0]) ^ 0x2bc830a3;
  const chk = Array.from({ length: 6 }, (_, i) => (mod >>> (5 * (5 - i))) & 31);
  const validPc1z = 'pc1' + [...data5, ...chk].map((d) => C[d]).join('');
  assert.ok(validPc1z.startsWith('pc1z') && validPc1z !== PC1Z);

  const wPre = wallet();
  const rUnk = await opsSendPcn({ auth: 'Bearer ' + TOKEN, raw: req({ key: 'send:pq000001', to: validPc1z }), cfg, node: wPre, now: NOW });
  assert.equal(rUnk.code, 400);
  assert.match(rUnk.obj.error, /24,000/);

  const rPre = await opsSendPcn({ auth: 'Bearer ' + TOKEN, raw: req({ key: 'send:pq000002', to: validPc1z }), cfg, node: wPre, now: NOW, chainHeight: 23999 });
  assert.equal(rPre.code, 400);
  assert.match(rPre.obj.error, /24,000/);
  assert.equal(wPre.sent.length, 0);

  const rPost = await opsSendPcn({ auth: 'Bearer ' + TOKEN, raw: req({ key: 'send:pq000003', to: validPc1z }), cfg, node: wPre, now: NOW, chainHeight: 24000 });
  assert.equal(rPost.code, 200, JSON.stringify(rPost.obj));
  assert.equal(rPost.obj.to, validPc1z);
  assert.equal(wPre.sent.length, 1);

  // Lazy RPC fallback: when chainHeight is omitted, node.rpc('getblockcount') is consulted.
  const wRpcPre = { ...wallet(), async rpc(m) { assert.equal(m, 'getblockcount'); return 19700; } };
  const rRpcPre = await opsSendPcn({ auth: 'Bearer ' + TOKEN, raw: req({ key: 'send:pq000004', to: validPc1z }), cfg, node: wRpcPre, now: NOW });
  assert.equal(rRpcPre.code, 400);
  assert.equal(wRpcPre.sent.length, 0);

  const wRpcPost = { ...wallet(), async rpc(m) { assert.equal(m, 'getblockcount'); return 24000; } };
  const rRpcPost = await opsSendPcn({ auth: 'Bearer ' + TOKEN, raw: req({ key: 'send:pq000005', to: validPc1z }), cfg, node: wRpcPost, now: NOW });
  assert.equal(rRpcPost.code, 200, JSON.stringify(rRpcPost.obj));
  assert.equal(wRpcPost.sent.length, 1);
});
console.log(`ALL ${n} CHECKS PASSED`);
