// A paid picture or video that never reaches its owner (lib/jobs.mjs, "WHEN A PAID RESULT IS GIVEN
// UP ON"; migration 018).
//
// Pinned (found 2026-12-22): the charge is settled before the result is sent, and an item whose
// service gave no file and no address, or no expiry, or whose four sends failed, was never looked at
// again -- charged, "delivered" in the log, no refund, nobody told. Now it is refunded exactly once
// when it definitely did not arrive, and left to a person when it may have.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

import { openDb, pendingMigrations, applyMigration, nowSec } from '../lib/db.mjs';
import { reconcile } from '../lib/deposits.mjs';
import { recentItems } from '../lib/studio.mjs';
import {
  quoteSpec, createProposal, beginJob, runImageJob, startVideoJob, pollVideos, deliverItem, redeliverSweep, sendOriginal, item,
} from '../lib/jobs.mjs';
import { MARGIN_E6, OFFER, freshDb, user, fakeTg, fakeMedia, IMAGE_OK, imageSpec, videoSpec } from './fixtures.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const START = 10_000_000;                 // what freshDb puts on the balance here
const PICTURE = 270_000;                  // 90 credits x 3
const NO_FILE = { data: [], usage: { images: 1, input_images: 0, credits: 90 } };
const NO_EXPIRY = { data: [{ url: 'https://x.example/a.png' }], usage: { images: 1, input_images: 0, credits: 90 } };

// One bot: its database, its Telegram, its provider, and what it told the owner. `alertWorks` false
// is a Telegram that takes no message for the owner.
function bot({ db = freshDb({ balanceMicro: START }), tg = fakeTg(), media = fakeMedia({ image: IMAGE_OK(90) }), alertWorks = true } = {}) {
  const alerts = [];
  const b = { db, tg, media, alerts, alertWorks };
  b.deps = { db, tg, media, marginE6: MARGIN_E6, note: () => undefined, alert: async (html) => { alerts.push(html); return b.alertWorks; } };
  return b;
}
function begin(db, spec) {
  const p = createProposal(db, 7, spec, quoteSpec(OFFER[spec.model], spec, MARGIN_E6)).proposal;
  const begun = beginJob(db, { chatId: 7, proposalId: p.id, offer: OFFER, marginE6: MARGIN_E6 });
  assert.equal(begun.ok, true, JSON.stringify(begun));
  return begun;
}
// ✅ on a picture card, and the item it made.
async function picture(b) {
  await runImageJob(b.deps, begin(b.db, imageSpec()));
  return b.db.prepare('SELECT * FROM items ORDER BY id DESC LIMIT 1').get();
}
// Time passes: every moment written on the items moves back, so all the code sees one real clock.
function pass(db, secs) {
  const has = new Set(db.pragma('table_info(items)').map((c) => c.name));
  const set = ['created_at', 'last_attempt_at', 'result_expires_at', 'closed_at'].filter((c) => has.has(c)).map((c) => `${c} = ${c} - ${secs}`);
  db.exec(`UPDATE items SET ${set.join(', ')}`);
}
// The re-send sweep as the timer runs it: each time more than five minutes after the last try.
// Several bots: they sweep the same database at the same moment.
async function sweep(b, times = 1, { others = [], after = 301 } = {}) {
  for (let i = 0; i < times; i++) {
    pass(b.db, after);
    await Promise.all([b, ...others].map((x) => redeliverSweep(x.deps)));
  }
}
const refunds = (db) => db.prepare("SELECT idem_key k, delta_micro_usd d FROM ledger WHERE idem_key LIKE 'undelivered:%' ORDER BY id").all();
const texts = (tg) => tg.sent.filter((m) => m.kind === 'message' && !m.refused).map((m) => m.text);
const states = (db) => ({
  job: db.prepare('SELECT state FROM media_jobs ORDER BY id DESC LIMIT 1').get().state,
  card: db.prepare('SELECT state FROM proposals ORDER BY id DESC LIMIT 1').get().state,
});
// Everything the bot writes to its log while fn runs; written through, so the test runner's own
// output is not swallowed.
async function logOf(t, fn) {
  const lines = [];
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write.bind(stream);
    t.mock.method(stream, 'write', (chunk, ...rest) => { lines.push(String(chunk)); return write(chunk, ...rest); });
  }
  await fn();
  t.mock.restoreAll();
  return lines.join('');
}

test('no file and no address: the price goes back, once, and everybody is told the truth', async (t) => {
  const b = bot({ media: fakeMedia({ image: NO_FILE }) });
  let it;
  const out = await logOf(t, async () => { it = await picture(b); });
  assert.deepEqual(user(b.db), { b: START, r: 0 }, 'charged and refunded');
  assert.deepEqual(refunds(b.db), [{ k: `undelivered:${it.id}`, d: PICTURE }]);
  assert.deepEqual(states(b.db), { job: 'failed', card: 'failed' }, 'the job says what happened');
  assert.doesNotMatch(out, /picture delivered/, 'the log must not call it delivered');
  assert.match(out, /A PAID RESULT WAS NOT DELIVERED/);
  const told = texts(b.tg);
  assert.equal(told.length, 1, `one short message: ${JSON.stringify(told)}`);
  assert.match(told[0], new RegExp(`#${it.id} .*\\$0\\.27 is back on your balance`));
  assert.equal(b.alerts.length, 1, 'and one alert to the owner');
  assert.match(b.alerts[0], new RegExp(`#${it.id}.*The refund is done`));

  await sweep(b, 5);
  assert.equal(refunds(b.db).length, 1, 'later sweeps change nothing');
  assert.equal(texts(b.tg).length, 1);
  assert.equal(b.alerts.length, 1);
  assert.equal(reconcile(b.db).ok, true);
});

test('an address without an expiry is not "expired": it is sent again', async () => {
  const fail = ['photo', 'document'];
  const b = bot({ tg: fakeTg({ fail }), media: fakeMedia({ image: NO_EXPIRY }) });
  const it = await picture(b);
  assert.equal(item(b.db, it.id).delivered_at, null);
  fail.length = 0;
  await sweep(b, 1);
  assert.ok(item(b.db, it.id).delivered_at, 'the sweep must pick it up');
  assert.equal(user(b.db).b, START - PICTURE, 'delivered, so paid for');
  assert.deepEqual(refunds(b.db), []);
  assert.equal(b.alerts.length, 0);
});

test('four tries that Telegram definitely refused: refunded once, by whichever worker is first', async () => {
  const b = bot({ tg: fakeTg({ fail: ['photo', 'document'] }) });
  const it = await picture(b);
  await sweep(b, 2);
  assert.equal(item(b.db, it.id).delivery_attempts, 3);
  assert.equal(user(b.db).b, START - PICTURE, 'still being tried: nothing goes back yet');
  // The last try, by two processes on the same database at the same moment.
  const other = bot({ db: openDb(b.db.name), tg: fakeTg({ fail: ['photo', 'document'] }) });
  await sweep(b, 3, { others: [other] });
  assert.deepEqual(refunds(b.db), [{ k: `undelivered:${it.id}`, d: PICTURE }]);
  assert.deepEqual(user(b.db), { b: START, r: 0 });
  assert.equal(texts(b.tg).length + texts(other.tg).length, 1, 'told once');
  assert.equal(b.alerts.length + other.alerts.length, 1);
  assert.deepEqual(states(b.db), { job: 'failed', card: 'failed' });
  assert.equal(reconcile(b.db).ok, true);
});

test('its address runs out between two tries: refunded, not forgotten', async () => {
  const b = bot({ tg: fakeTg({ fail: ['photo', 'document'] }) });
  const it = await picture(b);
  await sweep(b, 1, { after: 25 * 3600 });
  assert.deepEqual(refunds(b.db), [{ k: `undelivered:${it.id}`, d: PICTURE }]);
  assert.equal(texts(b.tg).length, 1);
});

test('a send that got no answer may have arrived: never refunded by itself, a person decides', async () => {
  const b = bot({ tg: fakeTg({ unknown: ['photo'] }) });
  const it = await picture(b);
  await sweep(b, 6);
  assert.equal(b.tg.sent.filter((m) => m.kind === 'photo').length, 4, 'tried four times (a duplicate is harmless)');
  assert.deepEqual(refunds(b.db), [], 'a timeout is not evidence of a loss');
  assert.equal(user(b.db).b, START - PICTURE);
  assert.equal(states(b.db).job, 'unknown');
  const told = texts(b.tg);
  assert.equal(told.length, 1);
  assert.match(told[0], new RegExp(`could not confirm that your picture #${it.id} reached you.*SUPPORT`));
  assert.equal(b.alerts.length, 1);
  assert.match(b.alerts[0], /not known whether it arrived.*credit \$0\.27/);
  assert.equal(reconcile(b.db).ok, true);
});

test('one try without an answer is enough to leave the refund to a person', async () => {
  const fail = [];
  const unknown = ['photo'];
  const b = bot({ tg: fakeTg({ fail, unknown }) });
  await picture(b);
  unknown.length = 0;
  fail.push('photo', 'document');
  await sweep(b, 4);
  assert.deepEqual(refunds(b.db), [], 'three refusals after a timeout do not undo the timeout');
  assert.equal(b.alerts.length, 1);
  assert.match(texts(b.tg)[0], /SUPPORT/);
});

test("Telegram's own server errors say nothing about the message: no refund on them", async () => {
  const b = bot();
  const down = async () => ({ ok: false, unknown: false, errorCode: 502, description: 'Bad Gateway' });
  b.tg.sendPhoto = down;
  b.tg.sendDocument = down;
  await picture(b);
  await sweep(b, 5);
  assert.deepEqual(refunds(b.db), []);
  assert.equal(b.alerts.length, 1);
});

test('a process that dies in the middle of a send: the send may have arrived', async () => {
  const b = bot();
  b.tg.sendPhoto = () => new Promise(() => {}); // the answer never comes; the process is gone
  const run = runImageJob(b.deps, begin(b.db, imageSpec()));
  await Promise.race([run, new Promise((r) => setTimeout(r, 50))]);
  const after = bot({ db: b.db, tg: fakeTg({ fail: ['photo', 'document'] }) });
  await sweep(after, 5);
  assert.deepEqual(refunds(b.db), [], 'every later try was refused, but the first is not known');
  assert.equal(after.alerts.length, 1);
});

// Our own Qwen answers with the picture itself and no address (2026-12-23). Kept in a folder it is sent
// again like any other; with nowhere to keep it, the one send from memory was the only try there is.
test('a picture that came as bytes and could not be kept: one refused send, and the price goes back once', async () => {
  const image = { data: [{ b64_json: Buffer.from('iVBORw0KGgo=', 'base64').toString('base64') }], usage: { credits: 90 } };
  const b = bot({ tg: fakeTg({ fail: ['photo', 'document'] }), media: fakeMedia({ image }) });
  const it = await picture(b);
  assert.equal(it.result_url, null);
  assert.deepEqual(refunds(b.db), [{ k: `undelivered:${it.id}`, d: PICTURE }]);
  await sweep(b, 3);
  assert.equal(refunds(b.db).length, 1);
  assert.deepEqual(user(b.db), { b: START, r: 0 });

  // The same, but the send got no answer: it may have arrived.
  const u = bot({ tg: fakeTg({ unknown: ['photo'] }), media: fakeMedia({ image }) });
  await picture(u);
  assert.deepEqual(refunds(u.db), []);
  assert.equal(u.alerts.length, 1);
  assert.equal(reconcile(u.db).ok, true);
});

test('a clip whose answer has no address is asked for again; if it never has one, it is refunded', async () => {
  const done = { status: 'completed', credits: 840, duration: 5, resolution: '720P' };
  for (const [name, views, delivered] of [
    ['the address comes with a later answer', [done, done, { ...done, url: 'https://x.example/v.mp4' }], true],
    ['it never comes', [done], false],
  ]) {
    let n = 0;
    const b = bot({ media: fakeMedia({ video: { id: 'job-1' }, videoView: () => views[Math.min(n++, views.length - 1)] }) });
    await startVideoJob(b.deps, begin(b.db, videoSpec()));
    await pollVideos(b.deps);
    await sweep(b, 5);
    const it = b.db.prepare("SELECT * FROM items WHERE kind = 'video'").get();
    const charged = -b.db.prepare("SELECT delta_micro_usd d FROM ledger WHERE kind = 'ai_turn'").get().d;
    assert.ok(charged > 0);
    assert.equal(!!it.delivered_at, delivered, name);
    assert.deepEqual(refunds(b.db), delivered ? [] : [{ k: `undelivered:${it.id}`, d: charged }], name);
    assert.equal(user(b.db).b, START - (delivered ? charged : 0), name);
    assert.equal(reconcile(b.db).ok, true);
  }
});

test('refunds the bot makes by itself are limited per day: blocking the bot is not a free generation', async () => {
  const b = bot({ media: fakeMedia({ image: NO_FILE }) });
  for (let i = 0; i < 5; i++) await picture(b);
  assert.equal(refunds(b.db).length, 3);
  assert.equal(user(b.db).b, START - 2 * PICTURE);
  assert.match(b.alerts[4], /already 3 refunds in 24 h/);
  pass(b.db, 25 * 3600);
  await picture(b);
  assert.equal(refunds(b.db).length, 4, 'the next day it works again');
});

test('a result that cost nothing has nothing to give back', async () => {
  const b = bot({ media: fakeMedia({ image: { data: [], usage: { credits: 0 } } }) });
  await picture(b);
  assert.deepEqual(refunds(b.db), []);
  assert.deepEqual(user(b.db), { b: START, r: 0 });
  assert.match(texts(b.tg)[0], /Nothing has been charged/);
  assert.equal(reconcile(b.db).ok, true);
});

test('a customer or an owner who could not be told just then is told later, once', async () => {
  const b = bot({ media: fakeMedia({ image: NO_FILE }), alertWorks: false });
  const send = b.tg.sendMessage;
  b.tg.sendMessage = async () => ({ ok: false, unknown: false, errorCode: 429, rateLimited: true, retryAfter: 5 });
  await picture(b);
  assert.equal(refunds(b.db).length, 1, 'the refund does not wait for the message');
  assert.equal(texts(b.tg).length, 0);
  assert.equal(b.alerts.length, 1);
  b.tg.sendMessage = send;
  b.alertWorks = true;
  await sweep(b, 3);
  assert.equal(texts(b.tg).length, 1);
  assert.match(texts(b.tg)[0], /back on your balance/);
  assert.equal(b.alerts.length, 2, 'the second one got through, and there is no third');
  assert.equal(refunds(b.db).length, 1);
});

test('a refunded result is over: not sent again, not offered to the agent, no original', async () => {
  const b = bot({ tg: fakeTg({ fail: ['photo', 'document'] }) });
  const it = await picture(b);
  await sweep(b, 4);
  assert.equal(refunds(b.db).length, 1);
  const again = bot({ db: b.db });
  assert.equal((await deliverItem(again.deps, it.id)).ok, false);
  assert.match(await sendOriginal(again.deps, { chatId: 7, itemId: it.id }), /not available/);
  assert.equal(again.tg.sent.length, 0, 'nothing of it is sent any more');
  assert.deepEqual(recentItems(b.db, 7), []);
});

test('what arrives is charged and nothing else happens', async (t) => {
  const b = bot();
  const out = await logOf(t, () => picture(b));
  await sweep(b, 5);
  assert.match(out, /picture delivered/);
  assert.equal(user(b.db).b, START - PICTURE);
  assert.deepEqual(refunds(b.db), []);
  assert.equal(b.alerts.length, 0);
  assert.equal(b.tg.sent.filter((m) => m.kind === 'photo').length, 1);
  assert.deepEqual(states(b.db), { job: 'done', card: 'done' });
});

// ---- the migration, on a database the old code made -------------------------------------------

test('migration 018 on a database from before: old losses are marked, never refunded or announced', async () => {
  // A database as the code before 018 left it: its migrations, and one item of every kind.
  const dir = mkdtempSync(join(tmpdir(), 'pcnaibot-018-'));
  const path = join(dir, 'old.db');
  const old = openDb(path);
  for (const m of pendingMigrations(old).filter((x) => x.version < 18)) applyMigration(old, m);
  const now = nowSec();
  old.prepare("INSERT INTO users (chat_id, model, created_at, balance_micro_usd) VALUES (7, 'studio', ?, 5000)").run(now);
  old.prepare("INSERT INTO ledger (chat_id, delta_micro_usd, kind, idem_key, note, created_at) VALUES (7, 5000, 'adjust', 'seed:7', 'seed', ?)").run(now);
  const add = (o) => Number(old.prepare(
    `INSERT INTO items (chat_id, kind, summary, prompt, result_url, result_expires_at, delivery_attempts, last_attempt_at, delivered_at, created_at)
     VALUES (7, @kind, 's', 'p', @url, @expires, @tries, @last, @delivered, @created)`
  ).run({ kind: 'image', url: 'https://x.example/a.png', expires: now + 3600, tries: 1, last: now - 1000, delivered: null, created: now - 2000, ...o }).lastInsertRowid);
  const ids = {
    delivered: add({ delivered: now - 1500 }),
    upload: add({ kind: 'upload', url: null, expires: null, tries: 0, last: null }),
    trying: add({}),
    noExpiry: add({ expires: null }),
    noFile: add({ url: null, expires: null }),
    fourTries: add({ tries: 4 }),
    expired: add({ kind: 'video', expires: now - 10 }),
    longGone: add({ expires: null, created: now - 90 * 86400 }),
  };
  old.close();

  const migrate = () => spawnSync(process.execPath, [join(ROOT, 'migrate.mjs'), '--db', path], { encoding: 'utf8' });
  const first = migrate();
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /applying 018_undelivered_results\.sql \.\.\. ok/);
  const read = () => {
    const db = new Database(path, { readonly: true });
    const rows = db.prepare('SELECT * FROM items ORDER BY id').all();
    db.close();
    return rows;
  };
  const rows = read();
  const is = (name) => rows.find((r) => r.id === ids[name]);
  for (const name of ['noFile', 'fourTries', 'expired', 'longGone']) assert.equal(is(name).outcome, 'legacy', name);
  for (const name of ['delivered', 'upload', 'trying', 'noExpiry']) assert.equal(is(name).outcome, null, name);
  assert.equal(is('trying').maybe_sent, 1, 'the old code did not say whether its try may have arrived');
  assert.equal(is('noExpiry').result_expires_at, is('noExpiry').created_at + 86400);
  assert.equal(is('upload').maybe_sent, 0);

  const second = migrate();
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /no pending migrations/);
  assert.deepEqual(read(), rows, 'running it again changes nothing');

  // The bot on that database: what can still be sent is sent, what was already lost stays quiet.
  const b = bot({ db: openDb(path) });
  await sweep(b, 3);
  assert.deepEqual(b.tg.sent.filter((m) => m.kind === 'photo').map((m) => m.caption.match(/#(\d+)/)[1]).sort(),
    [String(ids.trying), String(ids.noExpiry)].sort());
  assert.deepEqual(refunds(b.db), []);
  assert.deepEqual(texts(b.tg), []);
  assert.equal(b.alerts.length, 0);
  assert.equal(reconcile(b.db).ok, true);
});
