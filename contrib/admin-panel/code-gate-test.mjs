// node contrib/admin-panel/code-gate-test.mjs
//
// What stands between a stolen sign-in and the owner's money: authenticator codes that
// work once and cannot be guessed at leisure, buttons that only this panel's own pages
// can press, and reporting hosts that can only report for themselves. First the gate on
// its own with a clock, then the real server.mjs on a free port.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer, request } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const TMP = mkdtempSync(join(tmpdir(), 'codegate-'));
process.env.ADMIN_SESSION_FILE = join(TMP, 'unit-sessions.json');
const { hashPassword, makeCodeGate, newTotpSecret, totpAt } = await import('./auth.mjs');

let n = 0, bad = 0;
const check = async (name, fn) => {
  try { await fn(); n += 1; console.log('  ok  ', name); } catch (e) { bad += 1; console.log('  FAIL', name, '\n      ', String(e.message).split('\n').slice(0, 6).join('\n       ')); }
};
const SECRET = newTotpSecret();
const T0 = 1_800_000_000_000, MIN = 60_000, STEP = Math.floor(T0 / 30000);
const at = (d, t = T0) => totpAt(SECRET, Math.floor(t / 30000) + d);
/** A code that is right for none of the steps around `t`. */
const wrongAt = (t) => { const near = [-3, -2, -1, 0, 1, 2, 3].map((d) => at(d, t)); for (let i = 0; ; i++) { const c = String(i * 111111 % 1e6).padStart(6, '0'); if (!near.includes(c)) return c; } };

await check('no authenticator set up: nothing passes', () => {
  assert.equal(makeCodeGate()('123456', null, T0).state, 'off');
});
await check('a code works once; an older one is spent with it; the next one works', () => {
  const g = makeCodeGate();
  assert.equal(g(at(0), SECRET, T0).ok, true);
  assert.equal(g(at(0), SECRET, T0).state, 'used');
  assert.equal(g(at(-1), SECRET, T0).state, 'used');
  assert.equal(g(at(1), SECRET, T0).ok, true);
});
await check('five wrong codes in 15 minutes: the right one is refused too, for 15 minutes', () => {
  const g = makeCodeGate();
  for (let i = 0; i < 4; i++) assert.equal(g(wrongAt(T0), SECRET, T0 + i * MIN).state, 'wrong');
  const fifth = g(wrongAt(T0), SECRET, T0 + 5 * MIN);
  assert.equal(fifth.state, 'locked'); assert.equal(fifth.justLocked, true);
  const t = T0 + 19 * MIN;
  const r = g(at(0, t), SECRET, t);
  assert.equal(r.state, 'locked'); assert.equal(r.justLocked, undefined, 'one alert per lock, not one per try');
  assert.equal(g(at(0, T0 + 21 * MIN), SECRET, T0 + 21 * MIN).ok, true);
});
await check('a right code clears the count; wrong ones further apart than 15 minutes do not add up', () => {
  const g = makeCodeGate();
  for (let i = 0; i < 4; i++) g(wrongAt(T0), SECRET, T0);
  assert.equal(g(at(0), SECRET, T0).ok, true);
  for (let i = 0; i < 4; i++) assert.equal(g(wrongAt(T0), SECRET, T0).state, 'wrong');
  const h = makeCodeGate();
  for (let i = 0; i < 20; i++) assert.equal(h(wrongAt(T0 + i * 4 * MIN), SECRET, T0 + i * 4 * MIN).state, 'wrong');
});
await check('an empty or half-typed code is refused and not counted', () => {
  const g = makeCodeGate();
  for (const c of ['', undefined, '12345', '1234567', 'abcdef', '12 34', ...Array(20).fill('')]) assert.equal(g(c, SECRET, T0).state, 'missing');
  assert.equal(g(` ${at(0).slice(0, 3)} ${at(0).slice(3)} `, SECRET, T0).ok, true, 'spaces are how some apps show it');
  assert.equal(STEP > 0, true);
});

// ---- the real server --------------------------------------------------------
mkdirSync(join(TMP, 'data'));
const IP = '203.0.113.7', GATE = '178.105.178.27', OTHER = '35.239.156.16';
const tok = (h) => `token-of-${h}-padded-to-a-real-length`;
writeFileSync(join(TMP, 'allowed-ips.json'), JSON.stringify({ ips: [{ ip: IP, label: 'home' }] }));
writeFileSync(join(TMP, 'ingest.json'), JSON.stringify({ tokens: Object.fromEntries([GATE, OTHER, 'group-bot'].map((h) => [h, tok(h)])) }));
writeFileSync(join(TMP, 'credential.json'), JSON.stringify({ username: 'admin', ...hashPassword('pw-test'), totp: SECRET, totpEnabled: true }));
const seen = [];
const bot = createServer((q, a) => {
  let b = ''; q.on('data', (c) => { b += c; }); q.on('end', () => {
    if (q.method === 'POST') seen.push(q.url);
    a.setHeader('content-type', 'application/json');
    a.end(JSON.stringify({ '/admin/settings': { settings: { starsPackages: [{ usd: 5, stars: 250 }] }, stats: {} }, '/admin/users': { users: [{ chat_id: 1, name: 'a' }] },
      '/admin/referrals': { referrals: [], names: {} }, '/admin/stars': { telegram: { ok: false, error: 'none' }, totals: { n: 1, stars: 250, micro: 5e6, refunded_stars: 0 },
        payments: [{ id: 1, created_at: 1, chat_id: 1, stars: 250, micro_usd: 5e6 }] } }[q.url.split('?')[0]] || {}));
  });
});
await new Promise((r) => bot.listen(0, '127.0.0.1', r));
writeFileSync(join(TMP, 'upstream.json'), JSON.stringify({ pcnaibot: { url: `http://127.0.0.1:${bot.address().port}`, token: 't' } }));
const port = await new Promise((r) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
let log = '', srv;
async function start() {
  log = '';
  srv = spawn(process.execPath, [join(HERE, 'server.mjs')], { cwd: HERE, stdio: ['ignore', 'pipe', 'pipe'], env: {
    ...process.env, ADMIN_PORT: String(port), ADMIN_ROOT: '1', ADMIN_PREFIX: '', ADMIN_DATA: join(TMP, 'data'),
    ADMIN_CRED: join(TMP, 'credential.json'), ADMIN_SESSION_FILE: join(TMP, 'sessions.json'), ADMIN_ALLOW_FILE: join(TMP, 'allowed-ips.json'),
    ADMIN_INGEST: join(TMP, 'ingest.json'), PCOIN_NOTIFY: 'no-such-notifier', KEEPER_EFFECTIVE: join(TMP, 'eff.json'), KEEPER_TUNING: join(TMP, 'tuning.json'),
    ADMIN_UPSTREAM: join(TMP, 'upstream.json'), SOLVENCY_PLANS: join(TMP, 'plans.json'), SOLVENCY_STATE: join(TMP, 'solvency.json') } });
  srv.stdout.on('data', (d) => { log += d; }); srv.stderr.on('data', (d) => { log += d; });
  for (let i = 0; i < 80 && !/pcoin-admin on/.test(log); i++) await new Promise((r) => setTimeout(r, 100));
  assert.match(log, /pcoin-admin on/);
}
const ask = (method, path, { form, json, cookie, headers = {}, from = IP } = {}) => new Promise((resolve, reject) => {
  const body = json !== undefined ? JSON.stringify(json) : form ? new URLSearchParams(form).toString() : '';
  const req = request({ host: '127.0.0.1', port, path, method, headers: { ...(from ? { 'x-forwarded-for': from } : {}),
    'content-type': json !== undefined ? 'application/json' : 'application/x-www-form-urlencoded', 'content-length': Buffer.byteLength(body),
    ...(cookie ? { cookie } : {}), ...headers } }, (res) => {
    let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => resolve({ code: res.statusCode, body: b, headers: res.headers }));
  });
  req.on('error', reject); req.end(body);
});
const post = (path, form, cookie, headers) => ask('POST', path, { form, cookie, headers });
// The codes belong to the 30-second step the clock is in now. When it ends in the middle of the test, a used code
// is too old and only "wrong" any more: with little time left, begin with the next step.
const left = 30000 - Date.now() % 30000;
if (left < 10000) await new Promise((r) => setTimeout(r, left + 50));
let step = Math.floor(Date.now() / 30000) - 2;
const next = () => totpAt(SECRET, ++step);
const wrong = () => wrongAt(Date.now());
async function signIn(code) {
  const r1 = await post('/login', { username: 'admin', password: 'pw-test' });
  const ticket = (r1.body.match(/name="ticket" value="([^"]+)"/) || [])[1];
  const r2 = await post('/login/2fa', { ticket, code });
  return { cookie: String((r2.headers['set-cookie'] || [])[0] || '').split(';')[0], setCookie: String((r2.headers['set-cookie'] || [])[0] || ''), body: r2.body };
}
const inside = async (cookie) => !/name="password"/.test((await ask('GET', '/', { cookie })).body);

try {
  await start();
  let me = await signIn(next());
  await check('signed in, for 24 hours', async () => {
    assert.match(me.cookie, /^pcadm=./); assert.match(me.setCookie, /HttpOnly; Secure; SameSite=Strict/); assert.match(me.setCookie, /Max-Age=86400/);
    assert.equal(await inside(me.cookie), true); assert.equal(await inside('pcadm=nonsense'), false);
  });
  await check('the code that signed in cannot also change the keeper; the next one can', async () => {
    writeFileSync(join(TMP, 'eff.json'), JSON.stringify({ values: { daily_usdt_cap: 25 }, bounds: { daily_usdt_cap: [0, 500] }, docs: {}, sources: {}, env_var: {}, at: 1 }));
    const r1 = await post('/keeper', { daily_usdt_cap: '400', code: totpAt(SECRET, step) }, me.cookie);
    assert.match(r1.body, /already used.*Nothing was changed/s); assert.equal(existsSync(join(TMP, 'tuning.json')), false);
    const r2 = await post('/keeper', { daily_usdt_cap: '400' }, me.cookie);
    assert.match(r2.body, /Enter the 6-digit.*Nothing was changed/s); assert.equal(existsSync(join(TMP, 'tuning.json')), false);
    const r3 = await post('/keeper', { daily_usdt_cap: '30', code: next() }, me.cookie);
    assert.match(r3.body, /Saved\. The keeper/); assert.match(readFileSync(join(TMP, 'tuning.json'), 'utf8'), /30/);
    for (let i = 0; i < 20 && !/alert not delivered/.test(log); i++) await new Promise((r) => setTimeout(r, 100));
    assert.match(log, /alert not delivered: .*Keeper settings changed/, 'the owner is told');
  });
  await check('no money form works without a code, and each one has a field for it', async () => {
    const forms = async (path) => [...(await ask('GET', path, { cookie: me.cookie })).body.matchAll(/<form[^>]*method="post"[\s\S]*?<\/form>/gi)].map((m) => m[0]);
    const field = (list, mark, what) => {
      const own = list.filter((f) => f.includes(mark));
      assert.ok(own.length, `${what}: the form is not on the page`);
      for (const f of own) assert.match(f, /name="code"/, `${what}: no field for the code`);
    };
    field(await forms('/keeper'), 'daily_usdt_cap', 'Keeper settings');
    field(await forms('/reserve-moves'), 'value="add"', 'Reserve moves');
    field(await forms('/pcnaibot'), 'value="credit"', 'Credit a balance');
    field(await forms('/pcnaibot/gifts'), 'value="gifts"', 'Gifts');
    field(await forms('/pcnaibot/payments'), 'value="payments"', 'Payment settings');
    field(await forms('/pcnaibot/payments'), 'value="refund"', 'Stars refund');
    for (const [path, form] of [['/pcnaibot', { form: 'credit', chat_id: '1', usd: '5', note: 'x' }], ['/pcnaibot/gifts', { form: 'gifts' }],
      ['/pcnaibot/payments', { form: 'payments' }], ['/pcnaibot/payments', { form: 'refund', payment_id: '1' }]]) {
      assert.match((await post(path, form, me.cookie)).body, /Enter the 6-digit/, `${path} ${form.form}`);
    }
    await post('/reserve-moves', { step: 'add', pcn: '1', hours: '24', note: 'x' }, me.cookie);
    assert.deepEqual(seen, [], 'nothing reached the bot'); assert.equal(existsSync(join(TMP, 'plans.json')), false);
    assert.match((await post('/pcnaibot/gifts', { form: 'gifts' }, me.cookie)).body, /Nothing was changed/);
  });
  await check('a button pressed from another site does nothing, another pc.am page included', async () => {
    for (const h of [{ 'sec-fetch-site': 'same-site' }, { 'sec-fetch-site': 'cross-site' }, { origin: 'https://docs.pc.am' }, { origin: 'not a url' }]) {
      const r = await post('/tasks', { action: 'add', text: 'planted' }, me.cookie, h);
      assert.equal(r.code, 403, JSON.stringify(h));
    }
    assert.equal(existsSync(join(TMP, 'data', 'tasks.json')), false);
    for (const h of [{ 'sec-fetch-site': 'same-origin', origin: 'null' }, { origin: 'null' }, {}]) {
      assert.notEqual((await post('/tasks', { action: 'none' }, me.cookie, h)).code, 403, JSON.stringify(h));
    }
  });
  await check('a reporting host writes its own entry and nothing else', async () => {
    const say = (host, kind, json) => ask('POST', `/ingest/${kind}`, { json, from: '198.51.100.9', headers: { authorization: `Bearer ${tok(host)}` } });
    assert.equal((await say(OTHER, 'jobs', { host: OTHER, timers: [] })).code, 200);
    assert.equal((await say(OTHER, 'jobs', { host: GATE, timers: [] })).code, 403, 'another host\'s jobs');
    assert.equal((await say(OTHER, 'jobs', { timers: [] })).code, 403, 'no host at all');
    for (const kind of ['controls', 'approvals', 'reports', 'constructor', 'nothing-like-it']) assert.equal((await say(OTHER, kind, { host: OTHER })).code, 403, kind);
    assert.equal((await say(GATE, 'controls', { host: GATE })).code, 200);
    assert.equal((await say(GATE, 'approvals', { host: GATE, items: [] })).code, 200);
    assert.equal((await say('group-bot', 'reports', { reports: [] })).code, 200);
    assert.equal((await say('group-bot', 'controls', {})).code, 403);
    for (const json of [null, [], 'x']) assert.equal((await say(GATE, 'controls', json)).code, 400);
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(TMP, 'data', 'jobs.json'), 'utf8'))), [OTHER]);
  });
  await check('reading an /ingest/ address from outside shows nothing', async () => {
    const r = await ask('GET', '/ingest/jobs', { from: '198.51.100.9' });
    assert.equal(r.code, 404); assert.equal(r.body, 'not found\n');
  });
  await check('a restart keeps the owner signed in', async () => {
    srv.kill(); await new Promise((r) => srv.on('exit', r)); await start();
    assert.equal(await inside(me.cookie), true);
    assert.doesNotMatch(log, /sessions cannot be saved/);
  });
  await check('five wrong codes on one page lock all of them, and ops is told once', async () => {
    for (const [path, form] of [['/keeper', {}], ['/wrapdesk', { action: 'send', key: 'x' }], ['/wrapdesk', { action: 'refund', key: 'x' }], ['/reserve-moves', { step: 'add', pcn: '1', hours: '24', note: 'x' }], ['/pcnaibot/gifts', { form: 'gifts' }]]) {
      await post(path, { ...form, code: wrong() }, me.cookie);
    }
    const good = totpAt(SECRET, Math.floor(Date.now() / 30000) + 1);
    assert.match((await post('/keeper', { daily_usdt_cap: '99', code: good }, me.cookie)).body, /Too many wrong codes/);
    assert.match((await post('/wrapdesk', { action: 'send', key: 'x', code: good }, me.cookie)).body, /NOT sent: Too many wrong codes/);
    assert.match((await signIn(good)).body, /Too many wrong codes/);
    assert.doesNotMatch(readFileSync(join(TMP, 'tuning.json'), 'utf8'), /99/);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal((log.match(/alert not delivered: .*5 wrong authenticator codes/g) || []).length, 1, log.slice(-600));
  });
  await check('"Sign out everywhere" signs this browser out too', async () => {
    await post('/security', { action: 'logout-all' }, me.cookie);
    assert.equal(await inside(me.cookie), false);
    assert.equal(readFileSync(join(TMP, 'sessions.json'), 'utf8'), '{}');
  });
} finally { if (srv) srv.kill(); bot.close(); }
console.log(bad ? `${bad} FAILED, ${n} passed` : `ALL ${n} CHECKS PASSED`);
process.exit(bad ? 1 : 0);
