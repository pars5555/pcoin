#!/usr/bin/env node
// Signing in for exchange.pc.am, END TO END: a copy of the real server.mjs and
// index.html, started as a process against a THROWAWAY database.
//
//   PCOIN_IPN_TEST_HOST=127.0.0.1 PCOIN_IPN_TEST_PORT=3306 PCOIN_IPN_TEST_USER=root \
//   PCOIN_IPN_TEST_PASS= node sso-test.mjs
//
// What it pins:
//   1. the exchange's `state` word survives the whole way: into the sign-in form,
//      through the page's own check of ?next=, and back out beside the token;
//   2. a hand-off without a word works as it always did (the exchange can be the
//      older one of the two);
//   3. a form posted by ANOTHER WEBSITE never signs anybody in. It would put the
//      visitor into an account of the attacker's choosing, and the exchange takes
//      that for a fresh sign-in;
//   4. /ipn and /api/ops/*, which machines call, are not caught by that rule.
//
// Set up like ipn-e2e-test.mjs: the copy runs from a temporary directory beside
// node_modules, every path in it points there, alerts go to stdout. It creates and
// drops the database pcm_sso_test. PCOIN_SSO_SRC=<dir> runs another copy of the
// market files (how a reverted fix is shown to fail this test).

import { spawn } from 'node:child_process';
import { request } from 'node:http';
import { createHmac, randomBytes, scryptSync } from 'node:crypto';
import { readFileSync, writeFileSync, mkdtempSync, readdirSync, copyFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import mysql from 'mysql2/promise';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = process.env.PCOIN_SSO_SRC || HERE;
const DBN = 'pcm_sso_test';
const DB = {
  host: process.env.PCOIN_IPN_TEST_HOST || '127.0.0.1',
  port: Number(process.env.PCOIN_IPN_TEST_PORT || 3306),
  user: process.env.PCOIN_IPN_TEST_USER || 'root',
  password: process.env.PCOIN_IPN_TEST_PASS || '',
};
const PORT = Number(process.env.PCOIN_SSO_TEST_PORT || 38889);
const EXCHANGE_SECRET = 'test-only-exchange-secret-0123456789';

const mysqlMain = createRequire(import.meta.url).resolve('mysql2');
const NODE_MODULES = mysqlMain.slice(0, mysqlMain.lastIndexOf('node_modules') + 'node_modules'.length);
const APP = mkdtempSync(join(dirname(NODE_MODULES), '.pcm-sso-'));
const APPP = APP.replace(/\\/g, '/') + '/';
for (const f of readdirSync(SRC)) if (/\.(mjs|css|html|sql)$/.test(f)) copyFileSync(join(SRC, f), join(APP, f));

function patch(file, pairs) {
  let s = readFileSync(join(APP, file), 'utf8');
  for (const [from, to, want] of pairs) {
    const n = s.split(from).length - 1;
    if (want === undefined ? n < 1 : n !== want) {
      throw new Error(`REFUSING: ${file} has ${n} of ${JSON.stringify(from)}, expected ${want ?? 'at least 1'}`);
    }
    s = s.split(from).join(to);
  }
  writeFileSync(join(APP, file), s);
}
patch('server.mjs', [
  ['/opt/pcoin-market/', APPP],
  ['const PORT  = 8789;', `const PORT  = ${PORT};`, 1],
  ["readNotifyConfig('/etc/pcoin/alert.conf')", `readNotifyConfig('${APPP}no-such-alert.conf')`, 1],
]);
patch('delivery.mjs', [["'/var/lib/pcoin-market/announce-spool'", `'${APPP}no-such-announce-spool'`, 1]]);
writeFileSync(join(APP, 'config.json'), JSON.stringify({
  publicUrl: 'http://127.0.0.1', nowpaymentsApiKey: 'not-a-key', ipnSecret: 'test-only-ipn',
  sessionSecret: 'test-only-session-secret', ssoExchangeSecret: EXCHANGE_SECRET, ssoV2: true,
  db: { ...DB, database: DBN },
  nodeRpcUrl: 'http://127.0.0.1:9', rpcAuth: 'x:x', hotWallet: 'market-hot',
  explorerUrl: 'http://127.0.0.1:9', ownerAddress: 'pc1qowner',
}));

const root = await mysql.createConnection({ ...DB, multipleStatements: true });
await root.query(`DROP DATABASE IF EXISTS \`${DBN}\`; CREATE DATABASE \`${DBN}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci; USE \`${DBN}\`;`);
// production's accounts table (SHOW CREATE TABLE, 2026-12-23)
await root.query(`CREATE TABLE users (
  email varchar(190) NOT NULL, salt char(32) NOT NULL, hash char(128) NOT NULL,
  created_at timestamp NOT NULL DEFAULT current_timestamp(), signup_ip varchar(64) DEFAULT NULL,
  last_ip varchar(64) DEFAULT NULL, last_login timestamp NULL DEFAULT NULL,
  sessions_valid_after bigint(20) DEFAULT NULL, email_verified_at bigint(20) DEFAULT NULL,
  verify_required tinyint(4) NOT NULL DEFAULT 0, PRIMARY KEY (email)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
const EMAIL = 'miner@example.com', PASS = 'a long enough password';
const salt = randomBytes(16).toString('hex');
const scrypt = /const SCRYPT = (\{[^}]*\})/.exec(readFileSync(join(APP, 'server.mjs'), 'utf8'));
if (!scrypt) throw new Error('REFUSING: the password settings are not where this test reads them');
await root.query('INSERT INTO users (email, salt, hash, email_verified_at) VALUES (?,?,?,?)',
  [EMAIL, salt, scryptSync(PASS, salt, 64, Function(`return ${scrypt[1]}`)()).toString('hex'), Date.now()]);

function http(method, path, { headers = {}, body = null } = {}) {
  return new Promise((resolve) => {
    const r = request({ host: '127.0.0.1', port: PORT, path, method, headers }, (res) => {
      let t = '';
      res.on('data', (c) => { t += c; });
      res.on('end', () => resolve({ status: res.statusCode, location: res.headers.location || '',
        cookies: res.headers['set-cookie'] || [], text: t }));
    });
    r.on('error', (e) => resolve({ status: 0, location: '', cookies: [], text: String(e.message) }));
    r.end(body);
  });
}
const get = (path, cookie) => http('GET', path, { headers: cookie ? { cookie } : {} });
const login = (headers, body = JSON.stringify({ email: EMAIL, password: PASS })) => http('POST', '/api/login', { headers, body });
const jar = (r) => r.cookies.map((c) => c.split(';')[0]).join('; ');

let log = '';
const child = spawn(process.execPath, ['server.mjs'], { cwd: APP });
child.stdout.on('data', (c) => { log += c; });
child.stderr.on('data', (c) => { log += c; });
let pass = 0, fail = 0;
const ok = (n, c, d = '') => { if (c) { pass++; console.log(`  ok   ${n}`); } else { fail++; console.log(`  FAIL ${n}${d ? `\n         ${d}` : ''}`); } };

try {
  for (let i = 0; i < 150 && !log.includes(`pcoin-market on 127.0.0.1:${PORT}`); i++) await new Promise((r) => setTimeout(r, 100));
  ok('the server starts', log.includes(`pcoin-market on 127.0.0.1:${PORT}`), log.slice(-600));

  const RET = 'https://exchange.pc.am/sso';
  const start = `/sso/exchange?return=${encodeURIComponent(RET)}`;
  const WORD = randomBytes(24).toString('base64url');
  const nextOf = (r) => new URL(r.location, 'http://x').searchParams.get('next');

  console.log('# the word on its way in');
  const out = await get(`${start}&state=${WORD}`);
  ok('signed out: to the sign-in form, which is told where to go on', out.status === 302 && out.location.startsWith('/?next='), JSON.stringify(out));
  ok('with the word still in it', nextOf(out) === `${start}&state=${WORD}`, nextOf(out));
  // The page decides by itself whether ?next= may be followed. Run ITS rule.
  const page = (await get('/')).text;
  const rule = /const FOR_EXCHANGE = (\/.+\/);/.exec(page);
  ok('the page has a rule for the exchange', !!rule);
  const allowed = rule ? Function(`return ${rule[1]}`)() : { test: () => false };
  ok('the page follows it, with the word and without', allowed.test(nextOf(out)) && allowed.test(start));
  for (const bad of [`${start}x`, `${start}&state=`, `${start}&state=${WORD}&return=https://evil.test`, `${start}&state=a b`,
    `/sso/exchange?return=${encodeURIComponent('https://exchange.pc.am.evil.test/sso')}`, `https://evil.test${start}`, '//evil.test', `${start}\n`]) {
    ok(`the page does not follow ${JSON.stringify(bad).slice(0, 74)}`, !allowed.test(bad));
  }

  console.log('# and back out');
  const good = { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' };
  const signed = await login(good);
  ok('the password signs in', signed.status === 200 && signed.cookies.some((c) => c.startsWith('mkt_fresh=')), JSON.stringify(signed));
  const back = await get(`${start}&state=${WORD}`, jar(signed));
  const to = back.location ? new URL(back.location) : new URL('http://none');
  ok('to the exchange, with a token and the same word', back.status === 302 && to.origin + to.pathname === RET
    && to.searchParams.get('state') === WORD && [...to.searchParams.keys()].join() === 'sso,state', back.location);
  const tok = to.searchParams.get('sso') || '';
  const cut = tok.lastIndexOf('.');
  ok('the token names the person who signed in, for the exchange', tok.slice(cut + 1)
    === createHmac('sha256', EXCHANGE_SECRET).update(tok.slice(0, cut)).digest('hex')
    && /^v2\|miner@example\.com\|exchange\|[01]\|\d+$/.test(tok.slice(0, cut)), tok);
  ok('the fresh sign-in is used up', back.cookies.some((c) => /^mkt_fresh=;.*Max-Age=0/.test(c)));
  const plain = await get(start, jar(await login(good)));
  ok('without a word: as before, and none is made up', plain.location.startsWith(`${RET}?sso=`) && !/state/.test(plain.location), plain.location);
  ok('signed out without a word: as before', nextOf(await get(start)) === start);
  for (const bad of ['short', 'x'.repeat(65), 'has%20a%20space%20in%20it%20x', '%0d%0aSet-Cookie%3a%20a%3db%20padding', '%3Cscript%3Ealert(1)%3C/script%3E']) {
    const r = await get(`${start}&state=${bad}`);
    ok(`a word that is not ours is refused: ${bad.slice(0, 30)}`, r.status === 400 && !r.location, JSON.stringify(r).slice(0, 160));
  }
  for (const bad of ['https://exchange.pc.am/sso?x=1', 'https://exchange.pc.am.evil.test/sso', 'https://evil.test/', '']) {
    const r = await get(`/sso/exchange?return=${encodeURIComponent(bad)}&state=${WORD}`, jar(signed));
    ok(`no other address gets a token: ${bad || '(none)'}`, r.status === 400 && !r.location);
  }

  console.log('# a form on another website');
  // What a form can really send: text/plain with JSON in it, or a url-encoded body.
  for (const [what, headers] of [
    ['text/plain', { 'content-type': 'text/plain', 'sec-fetch-site': 'cross-site' }],
    ['text/plain, from a browser that does not say where it came from', { 'content-type': 'text/plain' }],
    ['a form', { 'content-type': 'application/x-www-form-urlencoded' }],
    ['no type at all', {}],
    ['a type that only mentions JSON', { 'content-type': 'text/plain; application/json' }],
    ['JSON from another website', { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' }],
    ['JSON from another pc.am site', { 'content-type': 'application/json', 'sec-fetch-site': 'same-site' }],
  ]) {
    const r = await login(headers);
    ok(`signs nobody in: ${what}`, r.status === 403 && r.cookies.length === 0, `${r.status} ${r.cookies.length} cookies`);
  }
  for (const path of ['/api/register', '/api/password/forgot', '/api/password/reset', '/api/email/verify', '/api/email/resend',
    '/api/email/pending', '/api/buy', '/api/sell', '/api/order/X/cancel']) {
    const r = await http('POST', path, { headers: { 'content-type': 'text/plain' }, body: '{}' });
    ok(`the same for ${path}`, r.status === 403 && /page on this site/.test(r.text), `${r.status} ${r.text.slice(0, 80)}`);
  }
  ok('the page itself still signs in, also in a browser too old to say where it came from',
    (await login({ 'content-type': 'application/json' })).status === 200
    && (await login({ 'content-type': 'application/json; charset=utf-8', 'sec-fetch-site': 'same-origin' })).status === 200);

  console.log('# machines are not customers');
  for (const path of ['/ipn', '/api/ops/send-pcn', '/api/ops/refund-pcn']) {
    const r = await http('POST', path, { headers: { 'content-type': 'text/plain' }, body: '{}' });
    ok(`${path} answers for itself`, r.status !== 200 && !/page on this site/.test(r.text), `${r.status} ${r.text.slice(0, 80)}`);
  }
} finally {
  const gone = new Promise((r) => child.once('exit', r));
  if (child.exitCode === null) { child.kill(); await gone; }
  await root.query(`DROP DATABASE IF EXISTS \`${DBN}\``);
  await root.end();
  try { rmSync(APP, { recursive: true, force: true }); } catch { /* a temp dir */ }
}
console.log(`\n${pass} passed, ${fail} failed (the real server.mjs from ${SRC})`);
if (fail) console.log('--- server log tail ---\n' + log.slice(-1500));
process.exit(fail ? 1 : 0);
