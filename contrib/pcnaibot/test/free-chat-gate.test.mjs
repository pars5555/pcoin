// The free chat's limits against the gateway's rate-limit header, and who the daily budget is for.
//
// Since 2026-12-23 a user may also choose a paid model; its answers are not ours to limit (last test).
//
// Pinned (found 2026-12-22): the client read the header as Number(headers.get(...)), and
// Number(null) is 0 -- so ONE reply without it (a proxy's error page while the gateway restarts)
// read as "no calls left", below the floor of 30. Every chat was then refused, a refused chat makes
// no call, and so nothing refreshed the reading until the daily model check: the free chat was off
// for everybody for up to 24 hours, with nothing in the log.

import test from 'node:test';
import assert from 'node:assert/strict';

import { OonaCodeClient, UpstreamError } from '../lib/oonacode.mjs';
import { chatGate } from '../lib/studio.mjs';
import { openAccount, usdToMicro } from '../lib/rewards.mjs';
import { freshDb } from './fixtures.mjs';
import { nowSec } from '../lib/db.mjs';

const FLOOR = 30;
const ANSWER = { stop_reason: 'end_turn', content: [{ type: 'text', text: 'hi' }], usage: { input_tokens: 1, output_tokens: 1 } };
const okReply = (headers = {}) => new Response(JSON.stringify(ANSWER), { status: 200, headers: { 'content-type': 'application/json', ...headers } });
const proxyPage = () => new Response('<html>502 Bad Gateway</html>', { status: 502, headers: { 'content-type': 'text/html' } });

// A client whose gateway answers from a list, on a clock the test moves.
function client(replies) {
  let ms = 1_790_000_000_000;
  const c = new OonaCodeClient('https://gateway.example', 'k', {
    fetchImpl: async () => replies.shift(),
    clock: () => ms,
  });
  return { c, ask: () => c.messages({ model: 'm', messages: [] }), tick: (s) => { ms += s * 1000; } };
}
const gate = (db, c, chatId = 7) => chatGate(db, chatId, {
  perHour: 99, dailyBudget: 999, balanceMicro: 0, rateRemaining: c.rateLimitRemaining, rlFloor: FLOOR,
});

// First in this file: the gate keeps one log per process, and a later test's refusal would already
// have used up this minute's line.
test('refusals are in the log: one line per reason per minute, not one per message', async (t) => {
  const db = freshDb({ chats: [7, 8] });
  const lines = [];
  const keep = (chunk) => { lines.push(String(chunk)); return true; };
  t.mock.method(process.stderr, 'write', keep);
  t.mock.method(process.stdout, 'write', keep);
  for (let i = 0; i < 40; i++) chatGate(db, 7, { perHour: 99, dailyBudget: 999, balanceMicro: 0, rateRemaining: 2, rlFloor: FLOOR });
  for (let i = 0; i < 40; i++) chatGate(db, 8, { perHour: 99, dailyBudget: 0, balanceMicro: 0 });
  t.mock.restoreAll();
  const refused = lines.filter((l) => /free chat refused/.test(l));
  assert.equal(refused.length, 2, `80 refusals for two reasons are two lines, not ${refused.length}`);
  assert.match(refused[0], /why=busy .*remaining=2 floor=30/);
  assert.match(refused[1], /why=resting .*today=0 budget=0/);
});

test('a reply with no rate-limit header is "unknown", not "none left": the chat stays open', async () => {
  const db = freshDb();
  const { c, ask } = client([proxyPage()]);
  await assert.rejects(ask(), UpstreamError);
  assert.equal(c.rateLimitRemaining, null, 'nothing was said about the limit');
  assert.equal(gate(db, c).ok, true, 'one proxy error page must not switch the chat off');
});

test('an empty header, or one that is not a number, is unknown too', async () => {
  const db = freshDb();
  for (const value of ['', ' ', 'n/a', '599, 598', '1e2']) {
    const { c, ask } = client([okReply({ 'x-ratelimit-remaining': value })]);
    await ask();
    assert.equal(c.rateLimitRemaining, null, JSON.stringify(value));
    assert.equal(gate(db, c).ok, true, JSON.stringify(value));
  }
});

test('a reply without the header leaves the last real reading standing', async () => {
  const { c, ask } = client([okReply({ 'x-ratelimit-remaining': '512', 'x-ratelimit-reset': '40' }), proxyPage()]);
  await ask();
  assert.equal(c.rateLimitRemaining, 512);
  await assert.rejects(ask(), UpstreamError);
  assert.equal(c.rateLimitRemaining, 512);
  assert.equal(c.rateLimitReset, 40);
});

test('a real low reading refuses the chat -- for a minute, not until somebody happens to call', async () => {
  const db = freshDb();
  const { c, ask, tick } = client([okReply({ 'x-ratelimit-remaining': '3' }), okReply({ 'x-ratelimit-remaining': '590' })]);
  await ask();
  assert.match(gate(db, c).refuse, /busy/, 'the floor still protects the gateway');
  tick(30);
  assert.match(gate(db, c).refuse, /busy/, 'and still does half a minute later');
  tick(31);
  assert.equal(c.rateLimitRemaining, null, 'the window it described is over');
  assert.equal(gate(db, c).ok, true, 'so a chat gets through ...');
  await ask();
  assert.equal(c.rateLimitRemaining, 590, '... and brings a new reading back');
});

test('the next line says how many refusals it stands for', async (t) => {
  // refusalLog is new, so it is loaded here: the other tests of this file must run without it.
  const { refusalLog } = await import('../lib/studio.mjs');
  const lines = [];
  let ms = 0;
  const say = refusalLog({ clock: () => ms });
  t.mock.method(process.stderr, 'write', (chunk) => { lines.push(String(chunk)); return true; });
  for (let i = 0; i < 5; i++) say('busy', 7);
  ms = 60_000;
  say('busy', 7);
  t.mock.restoreAll();
  assert.equal(lines.length, 2);
  assert.match(lines[0], /refused=1/);
  assert.match(lines[1], /refused=5/, 'the four that were held back, and this one');
});

// ---- who the daily budget is for ----------------------------------------------------------------

const credit = (db, chatId, kind, micro, key) => {
  db.prepare('INSERT INTO ledger (chat_id, delta_micro_usd, kind, idem_key, note, created_at) VALUES (?,?,?,?,?,?)').run(chatId, micro, kind, key, 'test', nowSec());
  db.prepare('UPDATE users SET balance_micro_usd = balance_micro_usd + ? WHERE chat_id = ?').run(micro, chatId);
};
const spent = { perHour: 99, dailyBudget: 0 }; // the bot's free chats for today are used up
const talk = (db, chatId) => chatGate(db, chatId, {
  ...spent, balanceMicro: db.prepare('SELECT balance_micro_usd b FROM users WHERE chat_id = ?').get(chatId).b,
});

test('a balance that is only the welcome gift does not get past the daily budget', () => {
  const db = freshDb({ chats: [] });
  openAccount(db, { chatId: 100, model: 'studio', giftMicro: usdToMicro(3) });
  assert.match(talk(db, 100).refuse ?? 'let through', /resting for today/, 'new accounts are free to make, and each brings $3');

  // Spending part of the gift, or getting it back for a picture that could not be sent, is still
  // only the gift.
  credit(db, 100, 'ai_turn', -270_000, 'turn:api:proposal:1');
  credit(db, 100, 'adjust', 270_000, 'undelivered:1');
  assert.match(talk(db, 100).refuse ?? 'let through', /resting for today/);
});

test('anything else ever credited does: a top-up, a hand credit, an invite reward', () => {
  for (const [kind, key] of [['deposit_pcn', 'pcn:t:a'], ['deposit_wpcn', 'wpcn:0x1:0'], ['deposit_stars', 'stars:c'], ['adjust', 'admin:r1'], ['referral', 'referral:9']]) {
    const db = freshDb({ chats: [] });
    openAccount(db, { chatId: 100, model: 'studio', giftMicro: usdToMicro(3) });
    credit(db, 100, kind, 1_000_000, key);
    assert.equal(talk(db, 100).ok, true, kind);
  }
});

test('within the budget a gift-only account chats like everybody else', () => {
  const db = freshDb({ chats: [] });
  openAccount(db, { chatId: 100, model: 'studio', giftMicro: usdToMicro(3) });
  assert.equal(chatGate(db, 100, { perHour: 99, dailyBudget: 5, balanceMicro: 3_000_000 }).ok, true);
});

test('an answer the user pays for is not limited and not counted -- only the gateway\'s own limit stops it', () => {
  const db = freshDb({ chats: [7, 8] });
  const paid = (over = {}) => chatGate(db, 7, { perHour: 2, dailyBudget: 1, balanceMicro: 1, rateRemaining: 500, rlFloor: FLOOR, paid: true, ...over });
  for (let i = 0; i < 5; i++) assert.deepEqual(paid(), { ok: true });
  assert.match(paid({ rateRemaining: 3 }).refuse, /busy/);

  // Those five used up nothing: both free messages of this hour and the one of the day are still there.
  const free = (chatId) => chatGate(db, chatId, { perHour: 2, dailyBudget: 1, balanceMicro: 0 });
  assert.equal(free(7).ok, true);
  assert.equal(free(8).why, 'resting');
  assert.deepEqual(paid(), { ok: true }, 'and a paid model still answers when the free one rests');
});
