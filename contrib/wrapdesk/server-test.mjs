// Tests for the wrap desk server. Run: node contrib/wrapdesk/server-test.mjs
//
// Starts the REAL server.mjs in a temporary directory, with a fake explorer and
// a fake BSC endpoint on loopback, and talks to it over a socket. Nothing here
// reaches a live service. WRAPDESK_SERVER=<file> runs the same checks against
// another copy, which is how each one was shown to fail on the version before.
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createHmac } from 'node:crypto';
import { connect } from 'node:net';
import { mkdtempSync, copyFileSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER = process.env.WRAPDESK_SERVER || join(HERE, 'server.mjs');
const MARKET = join(HERE, '..', 'market');
let pass = 0, fail = 0;
const lines = new Map();                      // section -> output, printed in order at the end
const section = (title, cases) => { lines.set(title, []); return Promise.all(cases.map((run) => run((name, got, want) => ok(title, name, got, want)))); };
const ok = (title, name, got, want) => {
  const good = JSON.stringify(got) === JSON.stringify(want);
  good ? pass++ : fail++;
  lines.get(title).push(`  ${good ? 'ok  ' : 'FAIL'} ${name}${good ? '' : `\n         got ${JSON.stringify(got)}\n         want ${JSON.stringify(want)}`}`);
};

// ── addresses for the tests (bech32 / bech32m encoder) ─────────────────────
const CS = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
function polymod(v) {
  const G = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3]; let c = 1;
  for (const x of v) { const t = c >>> 25; c = ((c & 0x1ffffff) << 5) ^ x; for (let i = 0; i < 5; i++) if ((t >>> i) & 1) c ^= G[i]; }
  return c >>> 0;
}
function segwit(version, bytes) {
  const five = []; let acc = 0, bits = 0;
  for (const b of bytes) { acc = (acc << 8) | b; bits += 8; while (bits >= 5) { bits -= 5; five.push((acc >>> bits) & 31); acc &= (1 << bits) - 1; } }
  if (bits) five.push((acc << (5 - bits)) & 31);
  const data = [version, ...five], hrp = [3, 3, 0, 16, 3];              // "pc"
  const chk = polymod([...hrp, ...data, 0, 0, 0, 0, 0, 0]) ^ (version ? 0x2bc830a3 : 1);
  return 'pc1' + [...data, ...[0, 1, 2, 3, 4, 5].map((i) => (chk >>> (5 * (5 - i))) & 31)].map((d) => CS[d]).join('');
}
const fill = (n, b) => new Array(n).fill(b);
const V0 = segwit(0, fill(20, 7)), V1 = segwit(1, fill(32, 7)), V2 = segwit(2, fill(32, 7)), V3 = segwit(3, fill(32, 7));

// ── the outside world ──────────────────────────────────────────────────────
// The first path segment says what this explorer knows, e.g. /22181 or /24500-stale
// or /down, so servers that need different answers can run side by side.
const explorer = createServer((req, res) => {
  const [, state, rest] = /^\/([\w-]+)(\/.*)$/.exec(req.url) || [];
  if (!state || state === 'down') { res.writeHead(503); return res.end('{}'); }
  res.writeHead(200, { 'content-type': 'application/json' });
  if (rest.startsWith('/api/status')) return res.end(JSON.stringify({ index: { stale: state.endsWith('-stale'), node_height: parseInt(state, 10) } }));
  return res.end(JSON.stringify({ balance: { confirmed: { onchain_unspent_sat: 0 } }, history: { items: [] }, unconfirmed_history: { items: [] } }));
});
const bsc = createServer((req, res) => { req.resume(); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"jsonrpc":"2.0","id":1,"result":null}'); });
const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));

let nextPort = 20000 + Math.floor(Math.random() * 20000);
const SSO = 'test-only-sso-secret-0123456789';
const session = (email) => {
  const key = createHmac('sha256', SSO).update('wrapdesk-cookie-v2').digest('hex');
  const p = `v2|${email}|1|${Date.now() + 3600_000}`;
  return 'wd=' + encodeURIComponent(`${p}.${createHmac('sha256', key).update(p).digest('hex')}`);
};

async function start(files = {}, chain = '22181') {
  const dir = mkdtempSync(join(tmpdir(), 'wrapdesk-test-'));
  copyFileSync(SERVER, join(dir, 'server.mjs'));
  for (const f of ['qr.mjs', 'address.mjs']) copyFileSync(join(MARKET, f), join(dir, f));
  writeFileSync(join(dir, 'pool.txt'), Array.from({ length: 200 }, (_, i) => `${i}\t${segwit(0, fill(20, i + 1))}`).join('\n'));
  for (const [f, body] of Object.entries(files)) writeFileSync(join(dir, f), body);
  const port = nextPort++;
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot || '',
    WRAPDESK_PORT: String(port), WRAPDESK_POOL: join(dir, 'pool.txt'), WRAPDESK_STATE: join(dir, 'requests.json'),
    WRAPDESK_RETURNS: join(dir, 'returns.json'), WRAPDESK_WATCH_STATE: join(dir, 'watch.json'),
    WRAPDESK_REFUND_NOTES: join(dir, 'notes.json'), WRAP_BLOCKLIST: join(dir, 'blocked.json'),
    WRAP_CLOSED_FILES: join(dir, 'closed'), WRAP_CLAIM_KEY_FILE: join(dir, 'claim-key'),
    WRAP_SSO_SECRET: SSO, WRAP_REQUIRE_ACCOUNT: '1', WRAP_REQUIRE_VERIFIED_EMAIL: '1', WRAP_RECOVER_CMD: '',
    WRAPDESK_EXPLORER: `http://127.0.0.1:${explorer.address().port}/${chain}`, WPCN_RPC: `http://127.0.0.1:${bsc.address().port}` };
  const child = spawn(process.execPath, [join(dir, 'server.mjs')], { env, cwd: dir });
  let log = ''; child.stdout.on('data', (d) => { log += d; }); child.stderr.on('data', (d) => { log += d; });
  for (let i = 0; i < 100 && !/wrapdesk on 127/.test(log) && child.exitCode === null; i++) await new Promise((r) => setTimeout(r, 50));
  const raw = (text) => new Promise((resolve) => {
    let out = ''; const s = connect(port, '127.0.0.1', () => s.write(text));
    s.on('data', (d) => { out += d; }); s.on('close', () => resolve(out)); s.on('error', () => resolve(out));
    setTimeout(() => { s.destroy(); resolve(out); }, 8000).unref();
  });
  const get = async (path, headers = {}) => {
    const r = await raw(`GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n`);
    return { status: Number((/^HTTP\/1\.1 (\d+)/.exec(r) || [])[1] || 0), body: r };
  };
  const post = async (path, body, headers = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', body, headers }).catch(() => null);
    return r ? { status: r.status, body: await r.text() } : { status: 0, body: '' };
  };
  const alive = async () => { await new Promise((r) => setTimeout(r, 120)); return child.exitCode === null && (await get('/faq')).status === 200; };
  return { dir, get, post, alive, log: () => log, read: (f) => existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8') : null,
    stop: async () => { child.kill(); await new Promise((r) => { if (child.exitCode !== null) r(); else child.on('exit', r); setTimeout(r, 1500); }); rmSync(dir, { recursive: true, force: true }); } };
}

await Promise.all([listen(explorer), listen(bsc)]);

const claim = (s, pcoin) => s.post('/return', JSON.stringify({ txhash: '0x' + 'a'.repeat(64), pcoin, from: '0x' + 'b'.repeat(40), signature: '0x' + 'c'.repeat(130) }));
const pageCheck = async (s, addr) => {
  const html = (await s.get('/redeem')).body;
  const vars = /<script>(var (?:PQ_OK|TOKEN)=.*?)<\/script>/.exec(html)[1];
  const js = /<script>\s*(\(function \(\) \{\s*'use strict';\s*var SEL_REDEEM[\s\S]*?)<\/script>/.exec(html)[1];
  const el = new Proxy({}, { get: () => () => {}, set: () => true });
  const ctx = { window: {}, document: { getElementById: () => el, createElement: () => el, createTextNode: () => el }, localStorage: { getItem: () => null }, setTimeout: () => 0, TextEncoder, BigInt, Uint8Array, Promise, crypto: globalThis.crypto, console };
  vm.runInNewContext(vars + ';' + js, ctx);
  return (await ctx.window.__wd.checkAddress(addr)).ok;
};
const form = (n, amount) => new URLSearchParams({ bsc: '0x' + String(n).repeat(40), amount: String(amount) });

await Promise.all([
  section('one malformed request from a stranger must not stop the desk', [
    ['cookie wd=%', '/', { Cookie: 'wd=%' }, 200],
    ['signature of 64 accented letters', '/', { Cookie: 'wd=' + encodeURIComponent('v2|a@b.co|1|9999999999999.' + '\u00e9'.repeat(64)) }, 200],
    ['GET //', '//', {}, 400],
    ['GET http://[', 'http://[', {}, 400],
  ].map(([name, path, headers, want]) => async (ok) => {
    const s = await start();
    const r = await s.get(path, headers);
    ok(`${name}: answered ${want} and still running`, [r.status, await s.alive()], [want, true]);
    await s.stop();
  })),

  section('a ledger that cannot be read is never replaced by an empty one', [
    ...[['cut off in the middle', '{"requests":{"0xabc":{"addr'], ['null', 'null'], ['a list', '[]']].map(([name, body]) => async (ok) => {
      const s = await start({ 'requests.json': body, 'returns.json': body });
      const w = await s.post('/request', form(1, 10), { cookie: session('a@example.com') });
      ok(`requests.json ${name}: refused, file untouched, desk still running`, [w.status, s.read('requests.json') === body, await s.alive()], [500, true, true]);
      await s.stop();
    }),
    async (ok) => {
      const s = await start();
      const w = await s.post('/request', form(1, 10), { cookie: session('a@example.com') });
      const st = JSON.parse(s.read('requests.json') || '{}');
      ok('no file at all is an empty ledger: the first request works', [w.status, Object.keys(st.requests || {}).length, st.nextIndex], [200, 1, 2]);
      await s.stop();
    },
  ]),

  section('limits count what an address can take, not the number typed', [async (ok) => {
    const s = await start();
    const ask = (n, who) => s.post('/request', form(n, 1), { cookie: session(who) });
    const first = await ask(1, 'a@example.com');
    const second = await ask(2, 'a@example.com');
    const other = await ask(3, 'b@example.com');
    const n = Object.keys(JSON.parse(s.read('requests.json')).requests).length;
    ok('asking for 1 PCN again and again gives one address a day, not many', [first.status, second.status, n], [200, 429, 1]);
    ok('another account on the same connection is refused too', other.status, 429);
    await s.stop();
  }]),

  section('a sign-in belongs to the browser that started it', [async (ok) => {
    const s = await start();
    const head = (r, name) => (new RegExp(`^${name}: (.*)$`, 'im').exec(r.body.split('\r\n\r\n')[0]) || [])[1] || '';
    const cookies = (r) => [...r.body.split('\r\n\r\n')[0].matchAll(/^set-cookie: (.*)$/gim)].map((m) => m[1]);
    const wordOf = (r) => (/^__Host-wd_signin=([^;]*)/.exec(cookies(r).find((c) => c.startsWith('__Host-')) || '') || [])[1];
    const token = (email) => { const v = `v2|${email}|1|${Date.now() + 100_000}`;
      return encodeURIComponent(`${v}.${createHmac('sha256', SSO).update(v).digest('hex')}`); };

    const go = await s.get('/signin');
    const word = wordOf(go);
    const to = new URL(head(go, 'location') || 'http://none');
    ok('the desk gives a word and the market is asked to send it back', [go.status, to.origin + to.pathname, to.searchParams.get('return')],
      [302, 'https://market.pc.am/sso/wrapdesk', `https://wrapdesk.pc.am/sso?state=${word}`]);
    ok('the cookie is one no other pc.am site can set', cookies(go), [`__Host-wd_signin=${word}; Path=/; Max-Age=86400; HttpOnly; Secure; SameSite=Lax`]);
    ok('it is never cached, and another browser gets another word', [head(go, 'cache-control'), /^[\w-]{32}$/.test(word), wordOf(await s.get('/signin')) !== word], ['no-store', true, true]);
    ok('a second tab keeps the word', wordOf(await s.get('/signin', { Cookie: `__Host-wd_signin=${word}` })), word);
    ok('a word that is not ours is not carried on', [wordOf(await s.get('/signin', { Cookie: '__Host-wd_signin=%0d%0aX-Bad:%20yes-it-is' }))?.length, wordOf(await s.get('/signin', { Cookie: '__Host-wd_signin=%' }))?.length], [32, 32]);
    const my = await s.get('/my');
    ok('My wraps, signed out: the same way in', [my.status, head(my, 'location')], [302, '/signin?next=/my']);
    ok('and it remembers where to go', /%26next%3D%2Fmy$/.test(head(await s.get('/signin?next=/my'), 'location')), true);
    ok('but only to a page of ours', /evil/.test(head(await s.get('/signin?next=https://evil.test'), 'location')), false);

    const link = `/sso?sso=${token('stranger@example.com')}&state=${word}`;
    for (const [name, path, cookie] of [
      ['a browser that never pressed Sign in', link, ''],
      ['a browser with a word of its own', link, 'another-word-of-another-browser'],
      ['a link without the word', link.replace(/&state=.*/, ''), word],
      ['two empty words', link.replace(/&state=.*/, '&state='), ' '],
      ['a broken cookie', link, '%'],
    ]) {
      const r = await s.get(path, cookie ? { Cookie: `__Host-wd_signin=${cookie.trim()}` } : {});
      ok(`${name}: nobody is signed in`, [r.status, cookies(r).length, /href="\/signin"/.test(r.body)], [400, 0, true]);
    }
    const mine = await s.get(`${link}&next=/my`, { Cookie: `__Host-wd_signin=${word}` });
    ok('the browser that started it is signed in, and the word is taken back', [mine.status, head(mine, 'location'), cookies(mine).map((c) => c.split('=')[0]), wordOf(mine)],
      [302, '/my', ['wd', '__Host-wd_signin'], '']);
    ok('that session is the account of the token', (await s.get('/', { Cookie: (cookies(mine)[0] || '').split(';')[0] })).body.includes('stranger@example.com'), true);
    ok('a forged token with the right word is still refused', (await s.get(`/sso?sso=${token('a@b.co').slice(0, -1)}x&state=${word}`, { Cookie: `__Host-wd_signin=${word}` })).status, 400);
    const pages = (await Promise.all(['/', '/redeem', '/track', '/faq', '/proof'].map((p) => s.get(p)))).map((r) => r.body).join('');
    ok('no page links to the market sign-in directly', /market\.pc\.am\/sso/.test(pages), false);
    await s.stop();
  }]),

  section('pc1z only from block 24,000; unknown height is "not yet"', [
    ['height 22,181', '22181', false],
    ['height 23,999', '23999', false],
    ['height unknown (explorer down)', 'down', false],
    ['stale index', '24500-stale', false],
    ['height 24,000', '24000', true],
  ].map(([name, chain, want]) => async (ok) => {
    const s = await start({}, chain);
    // 400 = the address was refused; 202 = it was accepted and the desk went on to look for the transaction.
    ok(`${name}: pc1z ${want ? 'accepted' : 'refused'} by /return and by the page`, [(await claim(s, V2)).status, await pageCheck(s, V2)], [want ? 202 : 400, want]);
    if (want) {
      ok('pc1q and pc1p are accepted', [(await claim(s, V0)).status, (await claim(s, V1)).status, await pageCheck(s, V0), await pageCheck(s, V1)], [202, 202, true, true]);
      ok('version 3 is refused at any height', [(await claim(s, V3)).status, await pageCheck(s, V3)], [400, false]);
      ok('one wrong character is refused by the server too', (await claim(s, V0.slice(0, -1) + (V0.endsWith('q') ? 'p' : 'q'))).status, 400);
    }
    await s.stop();
  })),
]);

explorer.close(); bsc.close();
for (const [title, out] of lines) console.log(`\n${title}\n${out.join('\n')}`);
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
