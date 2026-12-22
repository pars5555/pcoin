// End-to-end test of the Send PCN page -- `node contrib/admin-panel/send-test.mjs`.
// The panel's sendAction() calls a LOCAL stand-in market server that runs the
// real contrib/market/ops-send.mjs against a fake wallet. Nothing touches a node.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sendAction, parseSend, newKey, readLog, sendPage } from './send.mjs';
import { opsSendPcn } from '../market/ops-send.mjs';

const TOKEN = 'panel-test-send-token';
const TO = 'pc1qclkpmsdklwehq54fztw5qw8ssnuwmee3szaz2e';
const sent = [];
const fakeWallet = {
  async wallet(method, params) {
    if (method === 'listtransactions') return sent;
    if (method === 'sendtoaddress') {
      const txid = 'e'.repeat(62) + String(sent.length).padStart(2, '0');
      sent.push({ category: 'send', comment: params[2], txid, amount: -params[1], time: Math.floor(Date.now() / 1000), confirmations: 0 });
      return txid;
    }
    throw new Error('unexpected ' + method);
  },
};
// The market's config, per test: none of its caps are set by default (owner, 2026-09-24).
let marketCfg = { sendToken: TOKEN };
let before = null, after = null;      // what stands between: answer instead of the market, or after it acted
const srv = createServer((req, res) => {
  let b = ''; req.on('data', (c) => { b += c; });
  req.on('end', async () => {
    const page = ([code, html]) => { res.writeHead(code, { 'content-type': 'text/html' }); res.end(html); };
    if (before) return page(before);
    const r = await opsSendPcn({ auth: req.headers.authorization, raw: b, cfg: marketCfg, node: fakeWallet });
    if (after) return page(after);
    res.writeHead(r.code, { 'content-type': 'application/json' }); res.end(JSON.stringify(r.obj));
  });
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const creds = { market: { sendToken: TOKEN, sendUrl: `http://127.0.0.1:${srv.address().port}/api/ops/send-pcn` } };
const logPath = join(mkdtempSync(join(tmpdir(), 'sendlog-')), 'sends.json');
const form = (o) => new URLSearchParams(o);
let codeCounter = 100000;
const nextCode = () => String(codeCounter++);
const goodCode = () => ({ ok: true, state: 'ok', why: '' });     // the real gate is tested in code-gate-test.mjs
let n = 0;
const check = async (name, fn) => { await fn(); n += 1; console.log('  ok  ', name); };
const acheck = async (name, fn) => { await fn(); n += 1; console.log('  ok  ', name); };

await check('parseSend refuses a stale form, a non-PCoin address and a bad amount', () => {
  const key = newKey();
  assert.equal(parseSend(form({ key: 'send:x', to: TO, pcn: '1' })).ok, false);
  assert.equal(parseSend(form({ key, to: 'bc1qsomebitcoin', pcn: '1' })).ok, false);
  assert.equal(parseSend(form({ key, to: TO, pcn: '1.123456789' })).ok, false, 'more than 8 decimals');
  assert.equal(parseSend(form({ key, to: TO, pcn: '0' })).ok, false);
  const ok = parseSend(form({ key, to: ' ' + TO.toUpperCase() + ' ', pcn: '500', note: 'AionCore bounty' }));
  assert.equal(ok.ok, true); assert.equal(ok.to, TO); assert.equal(ok.pcn, 500);
});

await check('step one only PREVIEWS: nothing is sent and no code is asked', async () => {
  const r = await sendAction(form({ step: 'preview', key: newKey(), to: TO, pcn: '500' }), { verifyCode: goodCode, creds, logPath });
  assert.equal(r.view, 'confirm');
  assert.equal(sent.length, 0);
  const html = sendPage({ base: '/x', result: r, hotPcn: 11320.85 });
  assert.ok(html.includes(TO), 'the confirm page shows the WHOLE address');
  assert.ok(html.includes('name="code"'));
});

await check('a refused code sends nothing, says why, and keeps the page', async () => {
  const r = await sendAction(form({ step: 'send', key: newKey(), to: TO, pcn: '500', code: '123456' }),
    { verifyCode: (c) => ({ ok: false, state: 'used', why: `asked with ${c}.` }), creds, logPath });
  assert.equal(r.bad, true); assert.equal(sent.length, 0);
  assert.equal(r.view, 'confirm'); assert.equal(r.flash, 'asked with 123456. Nothing was sent.');
});

await acheck('step two with a good code SENDS once, logs it, and a double submit pays nothing more', async () => {
  const key = newKey();
  const f = { step: 'send', key, to: TO, pcn: '500', note: 'AionCore bounty' };
  const r1 = await sendAction(form({ ...f, code: nextCode() }), { verifyCode: goodCode, creds, logPath });
  assert.equal(r1.bad, undefined, r1.flash);
  assert.match(r1.flash, /^SENT\. 500 PCN to pc1qclkp/);
  assert.equal(sent.length, 1);
  const r2 = await sendAction(form({ ...f, code: nextCode() }), { verifyCode: goodCode, creds, logPath });
  assert.match(r2.flash, /Already sent earlier/);
  assert.equal(sent.length, 1, 'the same form cannot pay twice');
  const log = readLog(logPath);
  assert.equal(log.length, 2); assert.equal(log[1].result, 'sent'); assert.equal(log[0].result, 'already');
});

await acheck('a per-send cap, IF the market config sets one, is refused there and shown as NOT sent', async () => {
  marketCfg = { sendToken: TOKEN, sendMaxPcn: 1000 };
  try {
    const r = await sendAction(form({ step: 'send', key: newKey(), to: TO, pcn: '1500', code: nextCode() }), { verifyCode: goodCode, creds, logPath });
    assert.match(r.flash, /^NOT sent: amount must be at most 1000 PCN per send/);
    assert.equal(sent.length, 1);
  } finally { marketCfg = { sendToken: TOKEN }; }
});

await acheck('no send token configured: switched off, nothing sent', async () => {
  const r = await sendAction(form({ step: 'send', key: newKey(), to: TO, pcn: '5', code: nextCode() }), { verifyCode: goodCode, creds: { market: {} }, logPath });
  assert.match(r.flash, /switched off/);
  assert.equal(sent.length, 1);
});

await acheck('an unreachable market host is UNKNOWN, not failed, and keeps the confirm page with the same key', async () => {
  const key = newKey();
  const r = await sendAction(form({ step: 'send', key, to: TO, pcn: '5', code: nextCode() }),
    { verifyCode: goodCode, creds: { market: { sendToken: TOKEN, sendUrl: 'http://127.0.0.1:9/api/ops/send-pcn' } }, logPath });
  assert.match(r.flash, /^UNKNOWN: /);
  assert.equal(r.view, 'confirm'); assert.equal(r.s.key, key);
});

await acheck('Cloudflare gave up waiting although the coins left: UNKNOWN, same key, and the next press pays nothing', async () => {
  const key = newKey(), had = sent.length;
  const f = { step: 'send', key, to: TO, pcn: '7' };
  after = [524, '<html>a timeout occurred</html>'];
  const r1 = await sendAction(form({ ...f, code: nextCode() }), { verifyCode: goodCode, creds, logPath });
  after = null;
  assert.match(r1.flash, /^UNKNOWN: /); assert.equal(r1.view, 'confirm'); assert.equal(r1.s.key, key);
  assert.equal(sent.length, had + 1);
  // The host is now refusing everybody: true for the new try, and no news about the first one.
  marketCfg = {};
  const r2 = await sendAction(form({ ...f, code: nextCode() }), { verifyCode: goodCode, creds, logPath });
  marketCfg = { sendToken: TOKEN };
  assert.match(r2.flash, /^UNKNOWN: .*earlier one is still not known/); assert.equal(r2.view, 'confirm');
  const r3 = await sendAction(form({ ...f, pcn: '9', code: nextCode() }), { verifyCode: goodCode, creds, logPath });
  assert.match(r3.flash, /^Already sent earlier.* 7 PCN to /, 'it names what went out, not what was typed');
  assert.equal(sent.length, had + 1);
});

await acheck('an error page although nothing left: UNKNOWN, then a real refusal clears it', async () => {
  const key = newKey(), had = sent.length;
  before = [502, '<html>bad gateway</html>'];
  const r1 = await sendAction(form({ step: 'send', key, to: TO, pcn: '7', code: nextCode() }), { verifyCode: goodCode, creds, logPath });
  before = null;
  assert.match(r1.flash, /^UNKNOWN: /);
  marketCfg = { sendToken: TOKEN, sendMaxPcn: 1 };
  const r2 = await sendAction(form({ step: 'send', key, to: TO, pcn: '7', code: nextCode() }), { verifyCode: goodCode, creds, logPath });
  marketCfg = { sendToken: TOKEN };
  assert.match(r2.flash, /^NOT sent: amount must be at most 1 PCN/); assert.equal(r2.view, 'form');
  assert.equal(sent.length, had);
});

await acheck('with no cap configured, 1,500 PCN in one manual send goes out', async () => {
  const before = sent.length;
  const r = await sendAction(form({ step: 'send', key: newKey(), to: TO, pcn: '1500', code: nextCode() }), { verifyCode: goodCode, creds, logPath });
  assert.match(r.flash, /^SENT\. 1500 PCN/);
  assert.equal(sent.length, before + 1);
});

srv.close();
console.log(`ALL ${n} CHECKS PASSED`);
