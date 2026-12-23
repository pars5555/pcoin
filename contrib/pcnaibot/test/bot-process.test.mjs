// The Telegram process itself: bot.mjs as its own process, with a made-up config and EVERY outgoing
// request sent to a fake world on 127.0.0.1. The rules are tested one by one elsewhere; this pins that
// bot.mjs is wired to them -- what a customer reads, and what reaches the owner (2026-12-22).

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseScaled } from '../lib/money.mjs';
import { reconcile } from '../lib/deposits.mjs';
import { freshDb, paidVideo, user } from './fixtures.mjs';

const BOT = join(dirname(fileURLToPath(import.meta.url)), '..', 'bot.mjs');
const PAY_TO = `0x${'aa'.repeat(20)}`;
const SENDER = `0x${'bb'.repeat(20)}`;
const RATE = 0.0297;
const START = 1_000_000;
const OWNER = 99;
const word = (v) => `0x${BigInt(v).toString(16).padStart(64, '0')}`;

// Loaded before bot.mjs: no request leaves this machine. (And Windows refuses fsync on a handle
// opened for reading; there, only that error is let go.)
const PRELOAD = `data:text/javascript,${encodeURIComponent(`
  import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
  const send = globalThis.fetch;
  globalThis.fetch = (to, init) => { const u = new URL(String(to?.url ?? to)); return send(process.env.FAKE_WORLD + '/' + u.host + u.pathname + u.search, init); };
  if (process.platform === 'win32') {
    const real = fs.fsyncSync;
    fs.fsyncSync = (fd) => { try { real(fd); } catch (e) { if (e.code !== 'EPERM') throw e; } };
    syncBuiltinESMExports();
  }`)}`;

const freePort = () => new Promise((done) => { const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => done(port)); }); });

test('bot.mjs: the wPCN code from the screen to the credit, and a refund it owes from before', { skip: existsSync(BOT) ? false : 'bot.mjs is not here' }, async (t) => {
  const db = freshDb({ balanceMicro: START, chats: [7, 8, OWNER] });
  // A paid clip that four tries could not send, left behind by the process before this one.
  const clip = paidVideo(db, { chatId: 8, micro: 252_000 });
  db.prepare('UPDATE items SET delivered_at = NULL, delivery_attempts = 4, last_attempt_at = 1 WHERE id = ?').run(clip);

  const txs = new Map();
  const claimed = new Map();
  const codes = new Map();                                // as the verifier gives them out: user -> code
  let noCodes = false;
  const pay = (n, amount) => { txs.set(word(n), parseScaled(amount, 8)); return word(n); };
  const updates = [];
  const said = [];                                        // every message, as { chat, text }
  const world = (host, path, query, body) => {
    if (host === 'api.telegram.org') {
      const method = path.split('/').pop();
      if (method === 'getMe') return { ok: true, result: { id: 1, username: 'TestBot', can_read_all_group_messages: false } };
      if (method === 'getUpdates') return { ok: true, result: updates.filter((u) => u.update_id >= (body.offset ?? 0)) };
      if (method === 'sendMessage' || method === 'editMessageText') said.push({ chat: body.chat_id, text: body.text });
      return { ok: true, result: { message_id: 1000 + said.length } };
    }
    if (host === 'wpcnpay.pc.am') {
      if (path === '/health') return { ok: true, payTo: PAY_TO, bonusPercent: 0, minConfirmations: 3 };
      if (path === '/code') {
        if (noCodes) return null;
        if (!codes.has(body.user_ref)) codes.set(body.user_ref, String(60001 + codes.size));
        const code = codes.get(body.user_ref);
        return { ok: true, code, example: `50.000${code}`, payTo: PAY_TO, minConfirmations: 3 };
      }
      const rows = [...claimed.values()];
      if (path === '/claims') return { ok: true, claims: rows.filter((c) => c.ref === query.get('user_ref')) };
      const raw = txs.get(body.txhash);
      if (raw === undefined) return { ok: false, state: 'pending' };
      const had = claimed.get(body.txhash);
      const wpcn = Number(raw) / 1e8;
      const codeOf = String(raw % 100_000n).padStart(5, '0');
      const owner = [...codes].find(([, c]) => c === codeOf)?.[0];
      if (path === '/look') {
        return { ok: true, state: 'found', confirmations: 20, transfers: [{ logIndex: 4, payer: SENDER, wpcn, wpcn_raw: String(raw),
          code_owner: owner === body.user_ref ? 'you' : owner ? 'someone_else' : 'nobody', claimed: !!had, yours: had?.ref === body.user_ref }] };
      }
      if (had) return { ok: true, state: 'already_claimed', transfers: [{ state: 'already_claimed', logIndex: 4, yours: had.ref === body.user_ref }] };
      if (owner !== body.user_ref && (owner || body.require_code)) {
        const state = body.require_code ? 'wrong_code' : 'already_claimed';
        return { ok: false, state, transfers: [{ state, logIndex: 4, yours: false, ...(owner ? { reserved: true } : {}) }] };
      }
      claimed.set(body.txhash, { ref: body.user_ref, txhash: body.txhash, log_index: 4, wpcn, usd_credited: wpcn * RATE, credited_rate_usd: RATE });
      return { ok: true, state: 'credited', usd_total: wpcn * RATE, transfers: [{ state: 'credited', logIndex: 4, wpcn, usd: wpcn * RATE, rate_usd: RATE, bonus_pct: 0 }] };
    }
    if (host === 'price.pc.am') return { creditRateUsd: RATE, sellPriceUsd: RATE, floorUsd: 0, state: 'live', stale: false, ageSeconds: 5 };
    return null;                                          // the AI gateway: not needed here
  };
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', async () => {
      const u = new URL(req.url, 'http://x');
      const [, host, ...rest] = u.pathname.split('/');
      let body = null;
      try { body = JSON.parse(raw); } catch { /* a GET, or a file */ }
      const answer = world(host, `/${rest.join('/')}`, u.searchParams, body);
      if (answer?.result?.length === 0) await new Promise((r) => setTimeout(r, 50)); // no updates yet
      res.writeHead(answer ? 200 : 503, { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer ?? { error: { message: 'not in this world' } }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));

  const dir = mkdtempSync(join(tmpdir(), 'pcnaibot-bot-'));
  const adminPort = await freePort();
  const adminToken = 'a'.repeat(40);
  writeFileSync(join(dir, 'bot.conf'), Object.entries({
    TELEGRAM_TOKEN: '1:test', OONACODE_KEY: 'test', WPCN_PAY_TOKEN: 'test', WPCN_ENABLED: 1, OPEN_TO_ALL: 1, ADMIN_CHAT_IDS: OWNER,
    DB_PATH: db.name, BOT_HEARTBEAT_FILE: join(dir, 'bot-heartbeat.json'), ADMIN_API_TOKEN: adminToken, ADMIN_API_PORT: adminPort,
  }).map(([k, v]) => `${k}=${v}`).join('\n'));
  let log = '';
  const bot = spawn(process.execPath, ['--import', PRELOAD, BOT], {
    env: { ...process.env, PCNAIBOT_CONF: join(dir, 'bot.conf'), FAKE_WORLD: `http://127.0.0.1:${server.address().port}` },
  });
  for (const s of [bot.stdout, bot.stderr]) s.on('data', (c) => { log += c; });
  t.after(() => { bot.kill('SIGKILL'); server.closeAllConnections(); server.close(); db.close(); });

  // The first message to `chat` that contains `text`, from message number `from` on.
  const hears = async (chat, text, from = 0) => {
    for (let i = 0; i < 200; i++) {
      const hit = said.slice(from).find((m) => m.chat === chat && m.text.includes(text));
      if (hit) return hit.text;
      assert.equal(bot.exitCode, null, `the bot ended:\n${log}`);
      await new Promise((r) => setTimeout(r, 50));
    }
    return assert.fail(`chat ${chat} never heard "${text}". It heard: ${JSON.stringify(said.slice(from).filter((m) => m.chat === chat))}\n${log.slice(-3000)}`);
  };
  const write = (chat, text) => {
    const from = said.length;
    updates.push({ update_id: updates.length + 1, message: { message_id: updates.length + 1, date: 1, chat: { id: chat, type: 'private' }, from: { id: chat, language_code: 'en' }, text } });
    return from;
  };

  // At start: the refund it owes, to the customer and to the owner -- and whether the verifier answers.
  await hears(8, `video #${clip} was made, but it could not be sent to you. <b>$0.252 is back on your balance.</b>`);
  await hears(OWNER, 'The refund is done; nothing to do.');
  assert.equal(user(db, 8).b, START);
  assert.match(log, /wpcn: the verifier answers/);

  // No code to be had: no address either, because a payment without a code waits for a person.
  noCodes = true;
  const refused = await hears(7, 'wPCN', write(7, '/wpcn'));
  assert.ok(!refused.includes(PAY_TO) && !refused.includes('your personal code'), refused);
  noCodes = false;

  // The screen shows each customer a code of their own.
  const codeOf = async (chat) => /ends in …(\d{5})<\/b> — for example <code>50\.000(\d{5})<\/code>/.exec(await hears(chat, 'your personal code', write(chat, '/wpcn')));
  const [, seven, sevenToo] = await codeOf(7);
  const [, eight] = await codeOf(8);
  assert.equal(seven, sevenToo);
  assert.deepEqual([codes.get('7'), codes.get('8')], [seven, eight], 'as the verifier gave them out');

  // Chat 7 pays; chat 8 has seen it on BscScan and is faster.
  const hash = pay(1, `50.000${seven}`);
  let from = write(8, hash);
  assert.match(await hears(8, 'Nothing is lost', from), new RegExp(`I found 50\\.000${seven} wPCN .* does not end in your code …${eight}`));
  const alert = await hears(OWNER, hash, from);
  assert.match(alert, new RegExp(`Pasted by chat <code>8</code>, whose code is ${eight}`));
  assert.match(alert, /\(about \$1\.48\).*the code of <b>another user<\/b>, chat <code>7<\/code>/);
  assert.equal(claimed.size, 0);
  await hears(7, '✅ <b>Payment credited</b>\n\n💵 +$1.48', write(7, hash));
  assert.deepEqual([user(db, 7).b, user(db, 8).b], [START + Number(parseScaled(`50.000${seven}`, 8) * 297n / 1_000_000n), START]);

  // No code at all. The owner credits it on admin.pc.am with the hash in the note; the next look at
  // the waiting payments (here: when another one arrives) tells the customer and uses the hash up.
  const plain = pay(2, '10');
  from = write(7, plain);
  await hears(7, 'Nothing is lost', from);
  await hears(OWNER, plain, from);
  // One, not two: what chat 8 pasted went to its owner after all, so nobody has to decide about it.
  await hears(OWNER, 'waiting for a person: 1', write(OWNER, '/stats'));
  const credit = await fetch(`http://127.0.0.1:${adminPort}/admin/credit`, {
    method: 'POST', headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: 7, micro_usd: 297_000, note: `wPCN ${plain}`, request_id: 'req-00001' }),
  });
  assert.equal(credit.status, 200);
  from = write(8, pay(3, '20'));
  await hears(7, '+$0.297', from);
  assert.equal(claimed.get(plain).ref, 'by-hand');
  await hears(OWNER, word(3), from);
  await hears(OWNER, 'waiting for a person: 1', write(OWNER, '/stats'));
  assert.equal(reconcile(db).ok, true);
});
