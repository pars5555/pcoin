// node contrib/admin-panel/wrap-refund-test.mjs          (Linux: it stands in for systemctl)
//
// The Refund button, end to end: the panel's own code, the REAL wrap watcher on a
// throwaway ledger, and the REAL market refund endpoint on a pretend wallet. What it
// must prove: one deposit is paid back once, whatever happens to the answer; while it
// is not known whether the PCN left, no wPCN can be sent for the same deposit; and the
// page shows everything the Telegram alert tells the owner to look for.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const TREASURY = readFileSync(join(HERE, 'wrapdesk.mjs'), 'utf8').match(/const TREASURY = [^;]*'(pc1[0-9a-z]+)'/)[1];
const RESERVE = 'pc1q7hhzmdkkx0zjtzj6qkwmuvhlgwfqjrc6j2dk52';
const BACK = 'pc1qclkpmsdklwehq54fztw5qw8ssnuwmee3szaz2e';
const OTHER = 'pc1q4hkgs4lsmjn4205tkds3956uwauwwsps5g2j4c';
const TOKEN = 'refund-token-of-this-test';

// ---- the pretend outside world, in its own process: the panel's calls block this one ----
if (process.argv[2] === 'world') {
  const { opsRefundPcn } = await import('../market/ops-refund.mjs');
  const w = { mode: 'ok', max: 600, addr: {}, tx: {}, wallet: [], seen: [] };
  const node = {
    async wallet(method, a) {
      if (method === 'listtransactions') {
        if (w.mode === 'blind') throw new Error('timeout');
        return w.wallet.slice(a[2], a[2] + a[1]);
      }
      if (w.mode === 'refuse') throw Object.assign(new Error('Insufficient funds'), { rpcCode: -6 });
      if (w.mode === 'down') throw new Error('connection reset');
      const txid = (w.wallet.length + 1).toString(16).padStart(64, 'e');
      w.wallet.push({ txid, category: 'send', address: a[0], amount: -a[1], comment: a[2], confirmations: 0 });
      return txid;
    },
  };
  createServer((req, res) => {
    let b = ''; req.on('data', (c) => { b += c; });
    req.on('end', async () => {
      const json = (code, o) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (req.url === '/world') { Object.assign(w, b ? JSON.parse(b) : {}); return json(200, w); }
      let m = req.url.match(/^\/api\/address\/([0-9a-z]+)/);
      if (m) return json(200, { history: { items: w.addr[m[1]] || [] }, unconfirmed_history: { items: [] } });
      m = req.url.match(/^\/api\/tx\/([0-9a-f]+)/);
      if (m) return json(200, { tx: w.tx[m[1]] || null });
      w.seen.push(b);
      if (w.mode === 'off') return json(503, { error: 'refunds are switched off here' });
      const r = await opsRefundPcn({ auth: req.headers.authorization, raw: b, cfg: { refundToken: TOKEN, refundMaxPcn: w.max }, node });
      if (w.mode === 'lost') return req.socket.destroy();       // it was sent; nobody will hear of it
      return json(r.code, r.obj);
    });
  }).listen(0, '127.0.0.1', function up() { console.log(this.address().port); });
} else {
  if (process.platform === 'win32') { console.log('SKIPPED: run this on Linux'); process.exit(0); }
  const TMP = mkdtempSync(join(tmpdir(), 'wraprefund-'));
  const world = spawn(process.execPath, [fileURLToPath(import.meta.url), 'world'], { stdio: ['ignore', 'pipe', 'inherit'] });
  const port = await new Promise((r) => world.stdout.once('data', (d) => r(String(d).trim())));
  const BASE = `http://127.0.0.1:${port}`;
  const set = async (o) => (await fetch(`${BASE}/world`, { method: 'POST', body: JSON.stringify(o) })).json();

  // Three customers' deposits: before the desk closed, after it, and one that we sent ourselves.
  const dep = (n, sender, height, confirmations = 500) => ({
    txid: String(n).repeat(64), address: `pc1qdepositaddressnumber${n}`, sender, height, confirmations });
  const D = { late: dep(1, BACK, 400), late2: dep(2, BACK, 401), ours: dep(3, TREASURY, 402), mined: dep(4, null, 403),
    owed: dep(5, BACK, 200), fleet: dep(6, OTHER, 404) };
  const addr = { [RESERVE]: [] }, tx = {};
  for (const d of Object.values(D)) {
    addr[d.address] = [{ txid: d.txid, confirmations: d.confirmations, received_pcn: '250.0', received_sat: 250e8, sent_sat: 0, height: d.height }];
    tx[d.txid] = { inputs: [d.sender ? { address: d.sender } : { coinbase: true }], outputs: [{ address: d.address, value_sat: 250e8 }, { address: 'pc1qchange', value_sat: 7 }] };
  }
  await set({ addr, tx });
  const key = (d) => `${d.txid}:${d.address}`;

  // The unit, as systemctl would show it.
  mkdirSync(join(TMP, 'bin'));
  const LEDGER = join(TMP, 'state.json');
  const REQ = join(TMP, 'requests.json');
  writeFileSync(REQ, JSON.stringify({ requests: Object.fromEntries(Object.values(D).map((d, i) =>
    [i, { index: i + 1, address: d.address, bsc: '0x5525B6DC7ed19eC5311A65dd95A9cd0d7a978f50', account: 'customer' }])) }));
  writeFileSync(join(TMP, 'fleet.json'), JSON.stringify({ fleet: { [OTHER]: { label: 'market-hot' } } }));
  const python = process.env.TEST_PYTHON || '/usr/bin/python3';
  const watcher = process.env.TEST_WATCHER || join(HERE, '../seed-monitoring/pcoin-wrapdesk-watch');
  const unitEnv = `WRAPDESK_STATE=${LEDGER} WRAPDESK_REQUESTS=${REQ} WRAP_OPENED_AT_HEIGHT=100 WRAP_CLOSED_AT_HEIGHT=300`
    + ` WRAP_TOTAL_ALLOC=15000 PCOIN_EXPLORER=${BASE} KEEPER_CONF=/nonexistent WPCN_DIR=/nonexistent KEEPER_KEY_LOCK=${TMP}/key.lock`;
  writeFileSync(join(TMP, 'bin/systemctl'), `#!/bin/sh\ncase "$*" in *ExecStart*) echo "ExecStart={ path=${python} ; argv[]=${python} ${watcher} ; ignore_errors=no ; }";;\n`
    + `*) echo "Environment=${unitEnv}";; esac\n`);
  chmodSync(join(TMP, 'bin/systemctl'), 0o755);
  delete process.env.PCOIN_TREASURY;
  Object.assign(process.env, { PATH: `${TMP}/bin:${process.env.PATH}`, PCOIN_EXPLORER: BASE, WRAPDESK_REQUESTS: REQ, OPS_CONFIG: join(TMP, 'fleet.json') });
  const { refundWrap, sendWrap, wrapdeskWork, wrapdeskPage, wrapReqNoFn } = await import('./wrapdesk.mjs');
  const { needsYou } = await import('./needs-you.mjs');
  const creds = { market: { refundToken: TOKEN, refundUrl: `${BASE}/api/ops/refund-pcn` } };
  const refund = (d, to = '', pcn = '') => refundWrap(key(d), pcn, to, { creds });
  const led = (d) => (JSON.parse(readFileSync(LEDGER, 'utf8')).seen || {})[`wrap:${key(d)}`] || {};
  // What the hourly run does. Its exit code says "something is waiting"; that is no error.
  const hourly = () => { try { execFileSync(python, [watcher], { env: { ...process.env, ...Object.fromEntries(unitEnv.split(' ').map((p) => p.split(/=(.*)/s))), PCOIN_NOTIFY: '/bin/true' }, stdio: 'pipe' }); } catch { /* */ } };
  const item = (d) => wrapdeskWork().items.find((i) => i.key === key(d));
  const page = () => wrapdeskPage({ open: false, stuck: [] }, null, wrapdeskWork());

  let n = 0, bad = 0;
  const check = async (name, fn) => {
    try { await fn(); n += 1; console.log('  ok  ', name); } catch (e) { bad += 1; console.log('  FAIL', name, '\n      ', String(e.message).split('\n').slice(0, 6).join('\n       ')); }
  };
  try {
    hourly();
    await check('a deposit that arrived after the desk closed is on the page, with a refund button', () => {
      const i = item(D.late);
      assert.ok(i, 'not listed: ' + JSON.stringify(wrapdeskWork()).slice(0, 400));
      assert.equal(i.kind, 'withheld'); assert.equal(i.why, 'closed');
      const html = page();
      assert.doesNotMatch(html, /Nothing is waiting to be sent/);
      assert.match(html, /Refund request #1: 250 PCN to pc1qclkpms/);
      assert.match(html, /name="code"/);
    });
    await check('"Needs you" says it is a refund, and names the requests', () => {
      const got = needsYou({ svcs: [], work: wrapdeskWork(), reqNos: wrapReqNoFn(), wrap: { open: false } }).find((i) => /to refund/.test(i.title));
      assert.ok(got, 'no such item'); assert.equal(got.sev, 'action'); assert.match(got.title, /^5 wrap deposits to refund \(#1/);
    });
    await check('refund: the whole deposit goes to its sender, whatever the form said, once', async () => {
      const r = await refund(D.late, '', '9999');
      assert.equal(r.ok, true, r.out);
      const w = await set({});
      assert.deepEqual(w.wallet.map((t) => [t.address, t.amount, t.comment]), [[BACK, -250, key(D.late)]]);
      assert.equal(led(D.late).refund_txid, w.wallet[0].txid); assert.equal(led(D.late).refund_pcn, 250);
      assert.equal(led(D.late).refunding, undefined);
      const again = await refund(D.late);
      assert.equal(again.ok, false); assert.match(again.out, /not waiting for anything/);
      assert.equal((await set({})).wallet.length, 1);
    });
    await check('the answer is lost: not called a failure, and the wrap is locked', async () => {
      await set({ mode: 'lost' });
      const r = await refund(D.late2);
      assert.equal(r.ok, false); assert.equal(r.unknown, true, r.out);
      assert.equal((await set({})).wallet.length, 2, 'the pretend market did send it');
      assert.equal(led(D.late2).refunding.to, BACK); assert.equal(led(D.late2).refunded, undefined);
      assert.equal(item(D.late2).why, 'refunding'); assert.deepEqual(item(D.late2).refunding, { pcn: 250, to: BACK });
      assert.match(page(), /Finish: Refund request #2: 250 PCN/);
    });
    await check('a second try that is refused before the market looked does not unlock it', async () => {
      for (const mode of ['off', 'blind']) {
        await set({ mode });
        const r = await refund(D.late2);
        assert.equal(r.ok, false); assert.equal(r.unknown, true, `${mode}: ${r.out}`);
        assert.ok(led(D.late2).refunding, `${mode}: the note is gone, and this deposit HAS been paid back`);
      }
    });
    await check('pressing again finds the payment, records it, and pays nothing more', async () => {
      await set({ mode: 'ok' });
      const r = await refund(D.late2, OTHER, '1');           // an open refund cannot be pointed elsewhere
      assert.equal(r.ok, true, r.out); assert.match(r.out, /Already refunded earlier/);
      const w = await set({});
      assert.equal(w.wallet.length, 2); assert.equal(led(D.late2).refund_txid, w.wallet[1].txid);
    });
    await check('a deposit that came from one of our own addresses is not refunded to ourselves', async () => {
      for (const d of [D.ours, D.fleet]) {
        const r = await refund(d);
        assert.equal(r.ok, false); assert.match(r.out, /which is ours/); assert.deepEqual(led(d), {});
      }
      assert.match(page(), /came from <b>market-hot<\/b>, which is ours/);
      assert.equal((await set({})).wallet.length, 2);
      const r = await refund(D.fleet, BACK);
      assert.equal(r.ok, true, r.out); assert.equal((await set({})).wallet[2].address, BACK);
      assert.equal(JSON.parse((await set({})).seen.at(-1)).typed, true);
    });
    await check('mined coins have no sender: an address must be typed', async () => {
      const r = await refund(D.mined);
      assert.equal(r.ok, false); assert.match(r.out, /sender of this deposit is not known/); assert.deepEqual(led(D.mined), {});
      assert.match(page(), /The sender of this deposit is not known/);
    });
    await check('a refused refund leaves nothing locked, and can be done again', async () => {
      await set({ mode: 'refuse' });
      let r = await refund(D.mined, BACK);
      assert.equal(r.ok, false); assert.equal(r.unknown, undefined, r.out); assert.match(r.out, /Insufficient funds/);
      assert.deepEqual(led(D.mined), {});
      r = await refund(D.mined, 'pc1qnotanaddress');
      assert.equal(r.ok, false); assert.deepEqual(led(D.mined), {});
    });
    await check('nothing was sent and nothing was heard: locked until the market says so, then free again', async () => {
      let r;
      for (const no of [{ mode: 'refuse' }, { mode: 'ok', max: 100 }]) {       // the node refuses; the market's own limit does
        await set({ mode: 'down', max: 600 });
        r = await refund(D.mined, BACK);
        assert.equal(r.unknown, true, r.out); assert.ok(led(D.mined).refunding);
        await set(no);
        r = await refund(D.mined);
        assert.equal(r.ok, false); assert.equal(r.unknown, undefined, r.out); assert.deepEqual(led(D.mined), {});
      }
      await set({ mode: 'ok', max: 600 });
      r = await refund(D.mined, BACK);
      assert.equal(r.ok, true, r.out); assert.equal((await set({})).wallet.length, 4);
    });
    await check('a wPCN payment that may still go through: the market is not even asked', async () => {
      const whole = JSON.parse(readFileSync(LEDGER, 'utf8'));
      writeFileSync(LEDGER, JSON.stringify({ ...whole, sends: { [`wrap:${key(D.owed)}`]: { broadcast: '0x' + '7'.repeat(64) } } }));
      const asked = (await set({})).seen.length;
      const r = await refund(D.owed);
      assert.equal(r.ok, false); assert.match(r.out, /may still go through/);
      assert.equal((await set({})).seen.length, asked); assert.equal(led(D.owed).refunding, undefined);
      writeFileSync(LEDGER, JSON.stringify(whole));
    });
    await check('a wrap that is still owed wPCN can be refunded instead, and is not payable from the first press on', async () => {
      assert.equal(item(D.owed).kind, 'send', JSON.stringify(item(D.owed)));
      const paid = (await set({ mode: 'lost' })).wallet.length;
      let r = await refund(D.owed);
      assert.equal(r.unknown, true, r.out);
      let s = sendWrap(key(D.owed));                          // the PCN did leave, and nobody was told
      assert.equal(s.ok, false); assert.match(s.out, /REFUSED: a refund of 250.0 PCN/);
      await set({ mode: 'ok' });
      r = await refund(D.owed);
      assert.equal(r.ok, true, r.out); assert.equal((await set({})).wallet.length, paid + 1);
      s = sendWrap(key(D.owed));
      assert.equal(s.ok, false, s.out);
      assert.equal(item(D.owed), undefined);
    });
    await check('no token, an unknown key, a wrong key: nothing is sent', async () => {
      const before = (await set({})).wallet.length;
      assert.match((await refundWrap(key(D.ours), '', BACK, { creds: {} })).out, /switched off/);
      assert.equal((await refundWrap(`${'9'.repeat(64)}:pc1qnobody`, '5', BACK, { creds })).ok, false);
      assert.equal((await refundWrap('rubbish', '5', BACK, { creds })).ok, false);
      assert.equal((await set({})).wallet.length, before);
    });
  } finally { world.kill(); }
  console.log(bad ? `${bad} FAILED, ${n} passed` : `ALL ${n} CHECKS PASSED`);
  process.exit(bad ? 1 : 0);
}
