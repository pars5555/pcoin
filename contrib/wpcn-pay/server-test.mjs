#!/usr/bin/env node
// The real payment checker, started for real, against invented BNB nodes and an invented price.
//
//   node server-test.mjs                              (nothing leaves this machine)
//   WPCN_PAY_SRC=/some/other/copy node server-test.mjs   the same questions to another version
//
// What it is about: a payment is credited to the person who made it and to nobody else, once, and only
// when two nodes agree that it is there.

import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = process.env.WPCN_PAY_SRC || HERE;
const TOKEN = '0x290a5779a419cb9cb22fa087cdd1cd16da2d95f1';
const PAY_TO = '0x' + 'aa'.repeat(20);
const ALICE = '0x' + '11'.repeat(20);       // wallets
const MALLORY = '0x' + '66'.repeat(20);
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const RATE = 0.02;
const HEAD = 1_000_000;

let failed = 0;
let passed = 0;
function ok(cond, what, detail = '') {
  if (cond) passed++; else failed++;
  if (!cond || process.env.VERBOSE) console.log(`  ${cond ? 'ok  ' : 'FAIL'} ${what}${cond ? '' : `   ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`);
}

// ---- the invented chain ----------------------------------------------------------------------------
const topic = (addr) => '0x' + addr.slice(2).padStart(64, '0');
const hex = (n) => '0x' + n.toString(16);
const hash = () => '0x' + randomBytes(32).toString('hex');
const sat = (wpcn) => { const [a, b = ''] = String(wpcn).split('.'); return BigInt(a + b.padEnd(8, '0')); };
const receipts = new Map();
const blockHash = (n) => '0x' + n.toString(16).padStart(64, 'b');

// One transaction: `out` is a list of { to, from, wpcn, token }.
function tx(out, { depth = 100, status = '0x1' } = {}) {
  const h = hash();
  const number = HEAD - depth + 1;
  receipts.set(h, {
    transactionHash: h, status, blockNumber: hex(number), blockHash: blockHash(number),
    logs: status === '0x1' ? out.map((o, i) => ({
      address: o.token ?? TOKEN, topics: [TRANSFER, topic(o.from ?? ALICE), topic(o.to ?? PAY_TO)],
      data: '0x' + sat(o.wpcn).toString(16).padStart(64, '0'), logIndex: hex(7 + i), removed: false,
    })) : [],
  });
  return h;
}

// Four nodes. `say` changes what one of them answers: (method, params, honest answer) -> answer,
// 'dead' (no HTTP answer that can be used), 'refuse' (an RPC error) or 'hang' (nothing, ever).
const honest = (method, [arg]) => {
  if (method === 'eth_chainId') return '0x38';
  if (method === 'eth_blockNumber') return hex(HEAD);
  if (method === 'eth_getTransactionReceipt') return receipts.get(arg) ?? null;
  if (method === 'eth_getBlockByNumber') return { number: arg, hash: blockHash(Number(arg)) };
  return undefined;
};
const nodes = [0, 1, 2, 3].map(() => ({ say: null, asked: 0 }));
const listen = (handler) => new Promise((done) => { const s = createServer(handler); s.listen(0, '127.0.0.1', () => done(s)); });
const servers = await Promise.all(nodes.map((n) => listen((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    n.asked++;
    const { method, params } = JSON.parse(body);
    const truth = honest(method, params);
    const answer = n.say ? n.say(method, params, truth) : truth;
    if (answer === 'hang') return;
    if (answer === 'dead') { res.writeHead(502); return res.end('<html>bad gateway</html>'); }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(answer === 'refuse' ? { jsonrpc: '2.0', id: 1, error: { code: -32005, message: 'limit exceeded' } } : { jsonrpc: '2.0', id: 1, result: answer }));
  });
})));
const say = (...what) => nodes.forEach((n, i) => { n.say = what[i] ?? null; });
const dead = () => 'dead';
const refuse = () => 'refuse';
const unknown = (method, params, truth) => (method === 'eth_getTransactionReceipt' ? null : truth);

// The price service: an answer, or a number of answers and then none.
let price = { left: Infinity };
const priceServer = await listen((req, res) => {
  if (price.left-- <= 0) { res.writeHead(503); return res.end('{}'); }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ creditRateUsd: RATE, sellPriceUsd: 0.03, state: 'live', seq: 1, stale: false, ageSeconds: 5, at: new Date().toISOString() }));
});

// ---- the real server -------------------------------------------------------------------------------
const dir = mkdtempSync(join(tmpdir(), 'wpcn-pay-'));
const DB = join(dir, 'claims');
const port = await listen(() => {}).then((s) => { const p = s.address().port; return new Promise((d) => s.close(() => d(p))); });
const url = (s) => `http://127.0.0.1:${s.address().port}/`;
writeFileSync(join(dir, 'c.json'), JSON.stringify({
  token: TOKEN, payTo: PAY_TO, decimals: 8, minConfirmations: 15, bonusPercent: 0, rpcUrls: servers.map(url),
  priceUrl: url(priceServer), dbDir: DB, port, bind: '127.0.0.1', readToken: 'reading', nodeTimeoutMs: 1500,
  clients: { 'token-of-shop': 'shop', 'token-of-game': 'game' },
}));
const child = spawn(process.execPath, [join(SRC, 'server.mjs')], { env: { ...process.env, WPCN_PAY_CONFIG: join(dir, 'c.json') }, stdio: ['ignore', 'pipe', 'pipe'] });
let output = '';
child.stdout.on('data', (d) => { output += d; });
child.stderr.on('data', (d) => { output += d; });
const base = `http://127.0.0.1:${port}`;

async function call(path, body, { token = 'token-of-shop', method = body === undefined ? 'GET' : 'POST' } = {}) {
  const res = await fetch(base + path, {
    method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let j = null;
  try { j = JSON.parse(text); } catch { /* shown as text */ }
  return { http: res.status, ...(j ?? { text }) };
}
// Not spawnSync: this process is also the invented chain, and it has to go on answering.
const runPhp = (code) => new Promise((done) => {
  const p = spawn('php', ['-r', code]);
  let out = '';
  p.stdout.on('data', (d) => { out += d; });
  p.stderr.on('data', (d) => { out += d; });
  p.on('error', () => done(null));
  p.on('close', () => { try { done(JSON.parse(out)); } catch { done({ out }); } });
});
const verify = (txhash, user_ref, more = {}, opt) => call('/verify', { txhash, user_ref, ...more }, opt);
const look = (txhash, user_ref, opt) => call('/look', { txhash, user_ref }, opt);
const codeOf = async (user_ref, more = {}, opt) => (await call('/code', { user_ref, ...more }, opt)).code;
const claims = () => (existsSync(DB) ? readdirSync(DB).filter((f) => f.endsWith('.json')) : []);
const game = { token: 'token-of-game' };

for (let i = 0; i < 100; i++) {
  try { if ((await fetch(base + '/health')).ok) break; } catch { /* not up yet */ }
  await new Promise((r) => setTimeout(r, 50));
}

try {
  // ---- as before -----------------------------------------------------------------------------------
  let h = tx([{ wpcn: '12.5' }]);
  let r = await verify(h, 'ann');
  ok(r.http === 200 && r.state === 'credited' && r.usd_total === 0.25 && r.wpcn_total === 12.5, 'a payment without a code, from a service that knows no codes, is credited', r);
  ok(r.transfers?.[0]?.rate_usd === RATE && r.transfers?.[0]?.logIndex === 7 && r.transfers?.[0]?.wpcn_raw === '1250000000', 'with the rate, the log and the exact amount on the row', r);
  r = await verify(h, 'ann');
  ok(r.state === 'already_claimed' && r.usd_total === 0 && r.transfers[0].yours === true && r.transfers[0].usd === 0.25, 'the same hash again: once only, and it is hers', r);
  r = await verify(h, 'bob');
  ok(r.state === 'already_claimed' && r.transfers[0].yours === false && !('user_ref' in r.transfers[0]) && !('usd' in r.transfers[0]), 'the same hash from somebody else: refused, nothing told', r);
  r = await verify(h, 'ann', {}, game);
  ok(r.state === 'already_claimed' && r.transfers[0].yours === false && !JSON.stringify(r).includes('shop'), 'and from the other service, under the same name: refused, nothing told', r);
  const c = await call('/claims?user_ref=ann');
  ok(c.claims?.length === 1 && c.claims[0].usd === 0.25 && c.claims[0].log_index === 7 && c.claims[0].logIndex === 7, 'her claims can be read back, in both spellings', c);
  r = await verify(tx([{ wpcn: '3', from: ALICE }]), 'ann', { expected_payer: MALLORY });
  ok(r.state === 'wrong_payer', 'expected_payer still leaves another wallet alone', r);

  // ---- a code of one's own -------------------------------------------------------------------------
  const first = await call('/code', { user_ref: 'ann' });
  const ann = first.code ?? '04217';                  // a version without codes still has to be asked the rest
  ok(/^\d{5}$/.test(first.code ?? '') && ann.slice(3) !== '00' && first.example === `50.000${ann}` && first.payTo === PAY_TO && first.minConfirmations === 15, 'a customer gets five digits, an example and the address', first);
  ok(await codeOf('ann') === ann, 'the same ones every time');
  const bob = await codeOf('bob') ?? '31337';
  const annInGame = await codeOf('ann', {}, game);
  ok(new Set([ann, bob, annInGame]).size === 3 && annInGame, 'another customer, and the same name at another service, get others', [ann, bob, annInGame]);
  const free = ['12345', '54321', '33333'].find((x) => ![ann, bob, annInGame].includes(x));
  ok(await codeOf('carl', { prefer: free }) === free, 'a service that gave out codes before keeps them', free);
  const dora = await codeOf('dora', { prefer: free });
  ok(dora && dora !== free, 'unless it is somebody else\'s: then another one comes back', dora);
  ok(await codeOf('carl', { prefer: '99999' }) === free, 'who has one keeps it, whatever is preferred');
  for (const prefer of ['12300', '00000', '1234', '123456', 'abcde', '../../x']) ok((await call('/code', { user_ref: 'eve', prefer })).http === 400, `a code that cannot exist is refused: ${prefer}`);

  // ---- a payment with a code belongs to its owner --------------------------------------------------
  const paid = tx([{ wpcn: `50.000${ann}` }]);
  let before = claims().length;
  r = await verify(paid, 'mallory');
  ok(r.state === 'already_claimed' && r.transfers[0].yours === false && r.usd_total === 0, 'another customer pastes it first, at a service that does not ask for codes: refused', r);
  r = await verify(paid, 'mallory', {}, game);
  ok(r.state === 'already_claimed' && r.usd_total === 0, 'the same through the other service: refused', r);
  r = await verify(paid, 'ann', {}, game);
  ok(r.state === 'already_claimed' && r.usd_total === 0, 'even from a customer who has her name there', r);
  r = await verify(paid, 'mallory', { require_code: true });
  ok(r.state === 'wrong_code' && r.usd_total === 0 && r.transfers[0].wpcn_raw === String(sat(`50.000${ann}`)) && r.transfers[0].payer === ALICE, 'and at one that asks for codes: refused, with what a person needs to know', r);
  r = await verify(paid, 'mallory', { require_code: true, expected_payer: ALICE });
  ok(r.state === 'wrong_code', 'naming the payer does not help', r);
  ok(claims().length === before, 'nothing was claimed by any of that', claims().length - before);
  r = await verify(paid, 'ann', { require_code: true });
  ok(r.state === 'credited' && r.wpcn_total === Number(`50.000${ann}`), 'its owner pastes it: credited', r);
  r = await verify(paid, 'ann', { require_code: true });
  ok(r.state === 'already_claimed' && r.transfers[0].yours === true, 'a second time: hers already', r);
  r = await verify(tx([{ wpcn: `1.000${ann}` }]), 'ann');
  ok(r.state === 'credited', 'the owner is credited too when the service does not mention codes', r);

  const plain = tx([{ wpcn: '20' }]);
  r = await verify(plain, 'ann', { require_code: true });
  ok(r.state === 'wrong_code' && /not end in/.test(r.message ?? ''), 'no code in the amount, code required: left alone', r);
  r = await verify(plain, 'ann');
  ok(r.state === 'credited' && r.wpcn_total === 20, 'and still there for a person who decides to credit it', r);
  r = await verify(tx([{ wpcn: '20.00012345' }]), 'nobody-asked-for-a-code', { require_code: true });
  ok(r.state === 'wrong_code', 'a customer who was never given a code gets nothing with one', r);

  const two = tx([{ wpcn: `5.000${ann}` }, { wpcn: `6.000${bob}` }, { wpcn: '7', to: MALLORY }]);
  r = await verify(two, 'ann', { require_code: true });
  ok(r.state === 'credited' && r.wpcn_total === Number(`5.000${ann}`) && r.transfers.length === 2, 'two payments in one transaction: each to its own', r);
  r = await verify(two, 'bob', { require_code: true });
  ok(r.state === 'credited' && r.wpcn_total === Number(`6.000${bob}`), 'the second one was not touched by the first', r);

  // ---- looking claims nothing ----------------------------------------------------------------------
  const seen = tx([{ wpcn: `9.000${bob}` }, { wpcn: '4' }]);
  before = claims().length;
  r = await look(seen, 'ann');
  ok(r.http === 200 && r.state === 'found' && r.transfers?.length === 2 && r.transfers[0].code_owner === 'someone_else' && r.transfers[0].code === bob && r.transfers[1].code_owner === 'nobody', 'look: the amounts and whose code they carry', r);
  ok(!JSON.stringify(r).includes('user_ref') && !JSON.stringify(r).includes('shop'), 'without a word about who that is', r);
  r = await look(seen, 'bob');
  ok(r.transfers?.[0]?.code_owner === 'you' && r.transfers[0].claimed === false && claims().length === before, 'look: his, and still unclaimed', r);
  await verify(seen, 'bob', { require_code: true });
  r = await look(seen, 'bob');
  ok(r.transfers?.[0]?.claimed === true && r.transfers[0].yours === true && r.transfers[1].claimed === false, 'after the claim it says so', r);
  r = await look(seen, 'ann');
  ok(r.transfers?.[0]?.claimed === true && r.transfers[0].yours === false, 'and to her: taken, not by her', r);
  r = await look(tx([{ wpcn: '4' }], { depth: 3 }), 'ann');
  ok(r.state === 'confirming' && r.confirmations === 3 && r.required === 15 && r.transfers?.length === 1, 'a payment three blocks deep can be looked at already', r);
  ok((await look(hash(), 'ann')).state === 'pending' && (await look('0x12', 'ann')).http === 400, 'an unknown hash is pending, a malformed one an error');

  // ---- the answers that are not a payment ----------------------------------------------------------
  const shallow = tx([{ wpcn: '4' }], { depth: 14 });
  r = await verify(shallow, 'ann');
  ok(r.state === 'confirming' && r.confirmations === 14 && r.required === 15, 'fourteen blocks deep: wait', r);
  ok((await verify(tx([{ wpcn: '4' }], { depth: 15 }), 'ann')).state === 'credited', 'fifteen: credited');
  ok((await verify(tx([{ wpcn: '4' }], { status: '0x0' }), 'ann')).state === 'reverted', 'a failed transaction');
  ok((await verify(tx([{ wpcn: '4', to: MALLORY }]), 'ann')).state === 'no_payment', 'paid to somebody else');
  ok((await verify(tx([{ wpcn: '4', token: '0x' + '99'.repeat(20) }]), 'ann')).state === 'no_payment', 'another token');
  ok((await verify(tx([{ wpcn: '0' }]), 'ann')).state === 'no_payment', 'a transfer of nothing is no payment');
  ok((await verify(hash(), 'ann')).state === 'pending', 'a hash nobody knows is pending, not "no payment"');
  const moved = tx([{ wpcn: '4' }]);
  const old = receipts.get(moved);
  receipts.set(moved, { ...old, blockHash: '0x' + 'ee'.repeat(32) });
  ok((await verify(moved, 'ann')).state === 'reorged', 'a block that is not in the chain any more');

  // ---- no node is believed alone -------------------------------------------------------------------
  h = tx([{ wpcn: '30' }]);
  say(unknown);
  r = await verify(h, 'ann');
  ok(r.state === 'credited', 'the first node has thrown the transaction away, the others have it: credited', r);
  h = tx([{ wpcn: '30' }]);
  say(dead, refuse);
  ok((await verify(h, 'ann')).state === 'credited', 'two nodes are down, the other two agree: credited');
  h = tx([{ wpcn: '30' }]);
  say(dead, () => 'hang', refuse);
  const t0 = Date.now();
  r = await verify(h, 'ann');
  ok(r.http === 503 && r.state === 'unreadable', 'only one node can be read: held, not credited', r);
  ok(Date.now() - t0 < 8000, 'and a node that never answers does not hold it up for long', `${Date.now() - t0} ms`);
  say(dead, refuse, dead, dead);
  r = await verify(h, 'ann');
  ok(r.http === 503 && r.state === 'unreadable', 'none can be read: "we could not look", never "no payment"', r);
  say();
  ok((await verify(h, 'ann')).state === 'credited', 'and once they are back it is credited');

  // One node invents a payment of a million to us.
  const lie = hash();
  const invented = { ...receipts.get(tx([{ wpcn: '1000000', from: MALLORY }])), transactionHash: lie };
  before = claims().length;
  for (const at of [0, 1, 3]) {
    say(...[0, 1, 2, 3].map((i) => (i === at ? (m, p, truth) => (m === 'eth_getTransactionReceipt' && p[0] === lie ? invented : truth) : null)));
    r = await verify(lie, 'mallory');
    ok(r.state === 'pending' && r.ok === false, `a payment that only node ${at + 1} has seen is not credited`, r);
  }
  say((m, p, truth) => (m === 'eth_getTransactionReceipt' && p[0] === lie ? invented : truth), dead, dead, dead);
  r = await verify(lie, 'mallory');
  ok(r.http === 503 && claims().length === before, 'nor when it is the only one that answers', r);
  // One node changes the amount of a real one.
  h = tx([{ wpcn: '2' }]);
  const more = structuredClone(receipts.get(h));
  more.logs[0].data = '0x' + sat('20000').toString(16).padStart(64, '0');
  say((m, p, truth) => (m === 'eth_getTransactionReceipt' && p[0] === h ? more : truth));
  r = await verify(h, 'ann');
  ok(r.state === 'credited' && r.wpcn_total === 2, 'one node tells another amount: the amount two of them agree on counts', r);
  h = tx([{ wpcn: '2' }]);
  const other = structuredClone(receipts.get(h));
  other.logs[0].data = '0x' + sat('20000').toString(16).padStart(64, '0');
  say((m, p, truth) => (m === 'eth_getTransactionReceipt' && p[0] === h ? other : truth), null, dead, dead);
  r = await verify(h, 'ann');
  ok(r.http === 503 && /do not agree/.test(r.message ?? ''), 'two nodes, two stories: held', r);
  // One node pretends that the block is deep.
  h = tx([{ wpcn: '2' }], { depth: 2 });
  say((m, p, truth) => (m === 'eth_blockNumber' ? hex(HEAD + 5000) : truth));
  r = await verify(h, 'ann');
  ok(r.state === 'confirming' && r.confirmations === 2, 'the slower node counts the confirmations', r);
  say(null, (m, p, truth) => (m === 'eth_getBlockByNumber' ? { hash: '0x' + 'cd'.repeat(32) } : truth));
  h = tx([{ wpcn: '2' }]);
  ok((await verify(h, 'ann')).state === 'reorged', 'one of the two has another block there: not credited');
  // The receipt of another transaction.
  const real = receipts.get(h);
  h = hash();
  say(...[0, 1, 2, 3].map(() => (m, p, truth) => (m === 'eth_getTransactionReceipt' && p[0] === h ? real : truth)));
  r = await verify(h, 'mallory');
  ok(r.http === 503, 'a receipt that belongs to another transaction is no answer', r);
  say();

  // ---- the price -----------------------------------------------------------------------------------
  h = tx([{ wpcn: '10' }, { wpcn: '11' }]);
  before = claims().length;
  price = { left: 0 };
  r = await verify(h, 'ann');
  ok(r.http === 503 && claims().length === before, 'no price: held, nothing banked', r);
  for (const left of [1, 2]) {
    h = tx([{ wpcn: '10' }, { wpcn: '11' }]);
    price = { left };
    r = await verify(h, 'ann');
    price = { left: Infinity };
    const again = await verify(h, 'ann');
    ok(Math.abs((r.usd_total ?? 0) + (again.usd_total ?? 0) - 0.42) < 1e-9, `two payments in one transaction and the price fails after ${left}: she is told of BOTH`, [r, again]);
  }

  // ---- the files -----------------------------------------------------------------------------------
  h = tx([{ wpcn: '8' }]);
  writeFileSync(join(DB, `${h}-7.json`), '');
  r = await verify(h, 'ann');
  ok(r.http === 503 && r.state === 'unreadable' && /damaged/.test(r.message), 'a claim file that is damaged is not "already credited": held for a person', r);
  rmSync(join(DB, `${h}-7.json`));
  ok((await verify(h, 'ann')).state === 'credited', 'and without it the payment can be credited');
  h = tx([{ wpcn: '8' }]);
  const all = await Promise.all(Array.from({ length: 12 }, (_, i) => verify(h, i % 2 ? 'ann' : 'bob', {}, i % 3 ? undefined : game)));
  ok(all.filter((x) => x.state === 'credited').length === 1 && all.filter((x) => x.state === 'already_claimed').length === 11, 'twelve at once: one credit', all.map((x) => x.state));
  ok(readdirSync(DB).every((f) => /^0x[0-9a-f]{64}-\d+\.json$/.test(f)) && claims().every((f) => JSON.parse(readFileSync(join(DB, f), 'utf8')).usd_credited > 0), 'no half-written files are left behind', readdirSync(DB).filter((f) => !f.endsWith('.json')));
  writeFileSync(join(DB, '.new-leftover'), '{"proj');
  const stats = await call('/stats', undefined, { token: 'reading' });
  ok(stats.http === 200 && stats.unreadable_records === 0 && stats.claims === claims().length && stats.codes_given_out === 5, 'and one from a crash is not counted as a claim', stats);

  // ---- who may ask ---------------------------------------------------------------------------------
  for (const token of [null, 'wrong', 'constructor', '__proto__', 'reading']) {
    for (const path of ['/verify', '/look', '/code']) ok((await call(path, { txhash: h, user_ref: 'x' }, { token })).http === 401, `${path} with the token ${token}: refused`);
  }
  ok((await call('/stats')).http === 401, 'a service cannot read the totals');
  for (const [body, why] of [['{', 'no JSON'], ['null', 'null'], ['"text"', 'a text'], [{ txhash: h }, 'no user_ref'], [{ user_ref: 'x' }, 'no hash'],
    [{ txhash: h, user_ref: 'x'.repeat(201) }, 'an endless user_ref'], [{ txhash: h, user_ref: 'x', require_code: 'yes' }, 'require_code: "yes"'], [{ txhash: h, user_ref: 'x', require_code: 1 }, 'require_code: 1']]) {
    ok((await call('/verify', body)).http === 400, `bad request: ${why}`);
  }
  ok((await call('/code', {})).http === 400 && (await call('/look', { user_ref: 'x' })).http === 400, 'and so for the other two');
  ok((await call('/verify', undefined)).http === 404, 'GET /verify is no question');

  // ---- the service about itself --------------------------------------------------------------------
  const health = await call('/health', undefined, { token: null });
  ok(health.ok === true && health.nodes?.answer === 4 && health.nodes.of === 4 && health.nodes.needed === 2, 'health says how many nodes can be used', health);
  ok(!JSON.stringify(health).includes('127.0.0.1'), 'and not which');

  // ---- the ready-made client -----------------------------------------------------------------------
  const { WpcnPay, STATE, isCredit, humanMessage } = await import(pathToFileURL(join(SRC, 'clients', 'wpcn-pay.mjs')));
  const wpcn = new WpcnPay('token-of-shop', { endpoint: base });
  if (typeof wpcn.code !== 'function') ok(false, 'the client can ask for a code');
  else {
    const mine = await wpcn.code('fay');
    ok(mine.ok === true && mine.code === await codeOf('fay') && mine.payTo === PAY_TO, 'client: code()', mine);
    h = tx([{ wpcn: `2.500${mine.code}` }]);
    r = await wpcn.verify(h, 'mallory', { requireCode: true });
    ok(r.state === STATE.WRONG_CODE && !isCredit(r) && /payment code/.test(humanMessage(r)), 'client: a stranger is refused and told why', r);
    ok((await wpcn.look(h, 'fay')).transfers?.[0]?.code_owner === 'you', 'client: look()');
    r = await wpcn.verify(h, 'fay', { requireCode: true });
    ok(isCredit(r), 'client: the payer is credited', r);
    ok((await wpcn.claims('fay')).claims?.length === 1, 'client: claims()');
    const wrong = new WpcnPay('nobody', { endpoint: base });
    ok((await wrong.code('fay')).state === STATE.UNREADABLE && (await wrong.verify(h, 'fay')).state === STATE.UNREADABLE, 'client: a wrong token is "unreadable", not an answer');
    const page = new WpcnPay('token-of-shop', { endpoint: url(priceServer).slice(0, -1) });
    ok((await page.code('fay')).state === STATE.UNREADABLE, 'client: a page that is not the checker gives no code');

    // The PHP one has to say the same, where there is a PHP to run it.
    h = tx([{ wpcn: `3.500${mine.code}` }]);
    const php = await runPhp(`
      require ${JSON.stringify(join(SRC, 'clients', 'WpcnPay.php')).replaceAll('$', '\\$')};
      $w = new WpcnPay('token-of-shop', '${base}');
      $bad = new WpcnPay('nobody', '${base}');
      $page = new WpcnPay('token-of-shop', '${url(priceServer).slice(0, -1)}');
      $no = $w->verify('${h}', 'mallory', requireCode: true);
      echo json_encode(['code' => $w->code('fay'), 'no' => $no, 'why' => WpcnPay::humanMessage($no), 'look' => $w->look('${h}', 'fay'),
        'free' => $w->code('gus', '${['77777', '88888'].find((x) => x !== mine.code)}')['code'],
        'yes' => $yes = $w->verify('${h}', 'fay', requireCode: true), 'credit' => WpcnPay::isCredit($yes), 'none' => WpcnPay::isCredit($no),
        'claims' => count($w->claims('fay')['claims']), 'bad' => $bad->code('fay'), 'page' => $page->code('fay')]);`);
    if (php === null) console.log('  (no PHP here: its client was not tried)');
    else {
      ok(php.code?.code === mine.code && ['77777', '88888'].includes(php.free), 'PHP client: code(), and one that is preferred', php);
      ok(php.no?.state === 'wrong_code' && php.none === false && /payment code/.test(php.why ?? ''), 'PHP client: a stranger is refused and told why', php);
      ok(php.look?.transfers?.[0]?.code_owner === 'you' && php.look.transfers[0].claimed === false, 'PHP client: look()', php);
      ok(php.yes?.state === 'credited' && php.credit === true && php.claims === 2, 'PHP client: the payer is credited, claims() shows it', php);
      ok(php.bad?.state === 'unreadable' && php.page?.state === 'unreadable', 'PHP client: a wrong token and a wrong page are "unreadable"', php);
    }
  }
} catch (e) {
  ok(false, 'the test itself broke', e.stack);
} finally {
  child.kill();
  for (const s of [...servers, priceServer]) { s.closeAllConnections(); s.close(); }
  await new Promise((r) => (child.exitCode !== null || child.signalCode ? r() : child.once('exit', r)));
  rmSync(dir, { recursive: true, force: true });
}
if (failed) console.log('\n--- what the server printed ---\n' + output.split('\n').slice(-25).join('\n'));
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
