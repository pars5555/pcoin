// Cards, ✅ and the builder's jobs (lib/jobs.mjs) -- the money in every ending.
//
// Pinned: only ✅ moves money, and never more than the button said; two taps charge once; a
// refusal is released in full; a call that may have run is HELD; a restart never loses a paid job
// nor frees one still being made; a paid result that could not be sent is sent again.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { nowSec } from '../lib/db.mjs';
import { Bucket } from '../lib/oonacode.mjs';
import { MediaError } from '../lib/media.mjs';
import { hold, reserve, settle, ageOutReservations } from '../lib/billing.mjs';
import { reconcile } from '../lib/deposits.mjs';
import {
  quoteSpec, createProposal, sendCard, beginJob, refusalText, runImageJob, startVideoJob, pollVideos,
  redeliverSweep, sendOriginal, recoverAfterRestart, runningReservationIds, againSpec, cancelProposal,
  expireCards, settleCapped, sourceImages, sweepResults, cardText, cardKeyboard, item, VIDEO_GIVE_UP_SEC,
} from '../lib/jobs.mjs';
import {
  MARGIN_E6, OFFER, LIVE_OFFER, LISTING, SETTINGS, PICTURE, VIDEO, VIDEO_EDIT, PNG, JPEG, mp4, freshDb, user, fakeTg, fakeMedia,
  IMAGE_OK, imageSpec, videoSpec, changeSpec, addItem,
} from './fixtures.mjs';
import { mediaOffer, maxInputs, videoDurations, PriceUnavailable } from '../lib/media.mjs';
import { t, LANG_CODES } from '../lib/i18n.mjs';
import { CAPTION_LIMIT, telegramLength } from '../lib/telegram.mjs';

const card = (db, spec, chatId = 7) => createProposal(db, chatId, spec, quoteSpec(OFFER[spec.model], spec, MARGIN_E6)).proposal;
// At the prices OonaCode really has; those above are round ones, made up.
const liveCard = (db, spec) => createProposal(db, 7, spec, quoteSpec(LIVE_OFFER[spec.model], spec, MARGIN_E6)).proposal;
const deps = (db, tg, media, notes = []) => ({ db, tg, media, marginE6: MARGIN_E6, note: (c, t) => notes.push({ c, t }) });
// Everything happened `secs` earlier: the real clock, so old and new code see the same time.
const backdate = (db, secs) => {
  db.prepare('UPDATE reservations SET created_at = created_at - ?').run(secs);
  db.prepare('UPDATE media_jobs SET created_at = created_at - ?').run(secs);
};
const reservations = (db) => db.prepare('SELECT state, micro_usd, req_key FROM reservations ORDER BY id').all();

test('reconcile passes while a reservation is HELD (it used to read as drift)', () => {
  const db = freshDb({ balanceMicro: 1_000_000 });
  const r = reserve(db, { chatId: 7, reqKey: 'proposal:1', model: 'm', microUsd: 270000n });
  hold(db, r.reservationId, 'may have run');
  assert.equal(reconcile(db).ok, true, JSON.stringify(reconcile(db).drifts));
});

test('the card price is exactly what is reserved: inputs, photo-to-video, seconds', () => {
  const db = freshDb();
  const src = addItem(db, { kind: 'upload' });
  assert.equal(card(db, imageSpec()).price_micro, 270000);
  assert.equal(card(db, imageSpec({ model: 'qwen-image-3.0-pro', sources: [src, src] })).price_micro, Number(3n * (48000n + 2n * 3600n)));
  const v = card(db, videoSpec({ sources: [src], startItemId: src, seconds: 3, resolution: '480P' }));
  assert.equal(v.api_model, VIDEO);
  assert.equal(v.price_micro, 792000, '3 s at $0.084, and the first frame at $0.012, x3');
  const b = beginJob(db, { chatId: 7, proposalId: v.id, offer: OFFER, marginE6: MARGIN_E6 });
  assert.equal(b.ok, true);
  assert.deepEqual(reservations(db), [{ state: 'open', micro_usd: 792000, req_key: `proposal:${v.id}` }]);
});

test('a new card replaces the open one', () => {
  const db = freshDb();
  const a = card(db, imageSpec());
  const b = card(db, imageSpec({ summary: 'another' }));
  assert.equal(db.prepare('SELECT state FROM proposals WHERE id = ?').get(a.id).state, 'replaced');
  assert.equal(db.prepare('SELECT state FROM proposals WHERE id = ?').get(b.id).state, 'open');
  assert.equal(beginJob(db, { chatId: 7, proposalId: a.id, offer: OFFER, marginE6: MARGIN_E6 }).refused, 'replaced');
  assert.equal(reservations(db).length, 0);
});

test('a card Telegram does not take is not on the screen; one that may have arrived is', async () => {
  const send = async (over) => {
    const db = freshDb();
    const created = createProposal(db, 7, imageSpec(), quoteSpec(OFFER[PICTURE], imageSpec(), MARGIN_E6));
    const sent = await sendCard(deps(db, fakeTg(over)), created);
    return { sent, db, card: db.prepare('SELECT state, message_id FROM proposals').get() };
  };
  const shown = await send();
  assert.deepEqual([shown.sent.ok, shown.card.state, shown.card.message_id > 0], [true, 'open', true]);
  const refused = await send({ fail: ['message'] });
  assert.deepEqual([refused.sent.ok, refused.card.state], [false, 'failed'], 'nobody can press its button');
  const unclear = await send({ unknown: ['message'] });
  assert.deepEqual([unclear.sent.unknown, unclear.card.state], [true, 'open'], 'the button may be there');
});

test('two taps on ✅ make one reservation and one job', () => {
  const db = freshDb();
  const p = card(db, imageSpec());
  const first = beginJob(db, { chatId: 7, proposalId: p.id, offer: OFFER, marginE6: MARGIN_E6 });
  const second = beginJob(db, { chatId: 7, proposalId: p.id, offer: OFFER, marginE6: MARGIN_E6 });
  assert.equal(first.ok, true);
  assert.equal(second.refused, 'started');
  assert.equal(refusalText(second), null, 'a second tap is not an error to the user');
  assert.equal(reservations(db).length, 1);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM media_jobs').get().n, 1);
  assert.deepEqual(user(db), { b: 1_000_000 - 270000, r: 270000 });
});

test('✅ on a foreign, expired or cancelled card, or with the price list gone, reserves nothing', () => {
  const db = freshDb({ chats: [7, 8] });
  const p = card(db, imageSpec());
  assert.equal(beginJob(db, { chatId: 8, proposalId: p.id, offer: OFFER, marginE6: MARGIN_E6 }).refused, 'gone');
  assert.equal(beginJob(db, { chatId: 7, proposalId: p.id, offer: {}, marginE6: MARGIN_E6 }).refused, 'unavailable');
  assert.equal(beginJob(db, { chatId: 7, proposalId: p.id, offer: OFFER, marginE6: MARGIN_E6, now: nowSec() + 90000 }).refused, 'expired');
  const q = card(db, imageSpec());
  assert.equal(cancelProposal(db, 7, q.id), true);
  assert.equal(beginJob(db, { chatId: 7, proposalId: q.id, offer: OFFER, marginE6: MARGIN_E6 }).refused, 'cancelled');
  const s = card(db, imageSpec());
  assert.equal(expireCards(db, nowSec() + 90000), 1);
  assert.equal(beginJob(db, { chatId: 7, proposalId: s.id, offer: OFFER, marginE6: MARGIN_E6 }).refused, 'expired');
  assert.equal(reservations(db).length, 0);
});

test('a source that is not this chat\'s any more refuses the card', () => {
  const db = freshDb({ chats: [7, 8] });
  const src = addItem(db, { kind: 'upload' });
  const p = card(db, imageSpec({ sources: [src] }));
  db.prepare('UPDATE items SET chat_id = 8 WHERE id = ?').run(src);
  assert.equal(beginJob(db, { chatId: 7, proposalId: p.id, offer: OFFER, marginE6: MARGIN_E6 }).refused, 'sources');
  assert.equal(reservations(db).length, 0);
});

test('not enough balance: nothing moves, the card stays open, and ✅ after a top-up works', () => {
  const db = freshDb({ balanceMicro: 100_000 });
  const p = card(db, imageSpec());
  const b = beginJob(db, { chatId: 7, proposalId: p.id, offer: OFFER, marginE6: MARGIN_E6 });
  assert.deepEqual(b.short, { needMicro: 270000n, haveMicro: 100000n });
  assert.match(refusalText(b), /costs <b>\$0\.27<\/b> and your balance is <b>\$0\.10<\/b>/);
  assert.deepEqual(user(db), { b: 100_000, r: 0 });
  assert.equal(db.prepare('SELECT state FROM proposals WHERE id = ?').get(p.id).state, 'open');
  db.prepare('UPDATE users SET balance_micro_usd = 500000 WHERE chat_id = 7').run();
  assert.equal(beginJob(db, { chatId: 7, proposalId: p.id, offer: OFFER, marginE6: MARGIN_E6 }).ok, true);
});

test('✅ while a paid answer is being written: the card waits for the money set aside, it is not "too little"', () => {
  const db = freshDb({ balanceMicro: 300_000 });
  const p = card(db, imageSpec());
  const press = () => beginJob(db, { chatId: 7, proposalId: p.id, offer: OFFER, marginE6: MARGIN_E6 });
  const answer = reserve(db, { chatId: 7, updateId: 501, model: 'claude-opus-5-6', microUsd: 60_000n });
  const waits = press();
  assert.equal(waits.refused, 'writing');
  assert.match(refusalText(waits), /still writing an answer.*Press ✅ again when the answer is here/);
  assert.equal(db.prepare('SELECT state FROM proposals WHERE id = ?').get(p.id).state, 'open');
  settle(db, answer.reservationId, 8_712n);
  assert.equal(press().ok, true, '$0.29 is left, and the picture costs $0.27');

  // Without the answer it would be too little as well: then that is what is said.
  const poor = freshDb({ balanceMicro: 300_000 });
  const q = card(poor, videoSpec());
  reserve(poor, { chatId: 7, updateId: 502, model: 'claude-opus-5-6', microUsd: 60_000n });
  assert.deepEqual(beginJob(poor, { chatId: 7, proposalId: q.id, offer: OFFER, marginE6: MARGIN_E6 }).short, { needMicro: 2_520_000n, haveMicro: 240_000n });
});

test('a card from a model that this bot has no more has expired: "try again" would never help', () => {
  const db = freshDb();
  const p = card(db, imageSpec());
  db.prepare("UPDATE proposals SET model = 'seedream-9', api_model = 'seedream-9' WHERE id = ?").run(p.id);
  const press = () => beginJob(db, { chatId: 7, proposalId: p.id, offer: OFFER, marginE6: MARGIN_E6 });
  assert.equal(press().refused, 'expired');
  assert.equal(db.prepare('SELECT state FROM proposals WHERE id = ?').get(p.id).state, 'expired');
  assert.match(refusalText(press()), /has expired — ask for it again/);
  assert.equal(reservations(db).length, 0);
});

test('nobody pays more than the button says, at the real prices: it is rounded up, by less than a hundredth of a cent', () => {
  const db = freshDb({ balanceMicro: 100_000_000 });
  const photo = addItem(db, { kind: 'upload' });
  const clip = addItem(db, { kind: 'video', seconds: 5 });
  const specs = [];
  for (const model of [PICTURE, 'qwen-image-3.0-pro', 'oonacode-qwen']) {
    for (let n = 0; n <= maxInputs(LIVE_OFFER[model]); n++) specs.push(imageSpec({ model, sources: Array(n).fill(photo) }));
  }
  const { min, max } = videoDurations(LIVE_OFFER[VIDEO]);
  for (const resolution of ['480P', '720P', '1080P']) {
    for (let seconds = min; seconds <= max; seconds++) specs.push(videoSpec({ seconds, resolution }), videoSpec({ seconds, resolution, sources: [photo], startItemId: photo }));
  }
  for (const sourceSeconds of [1, 2.3, 5.04, 8]) specs.push(changeSpec(clip, { sourceSeconds }), changeSpec(clip, { sourceSeconds, mode: 'extend', seconds: 6 }));
  for (const spec of specs) {
    const p = liveCard(db, spec);
    const shown = Math.round(Number(/ · \$([\d.]+)$/.exec(cardKeyboard(p).inline_keyboard[0][0].text)[1]) * 1e6);
    assert.ok(shown >= p.price_micro && shown - p.price_micro < 100, `${shown} on the button, ${p.price_micro} charged: ${JSON.stringify(spec)}`);
  }
  assert.ok(specs.length > 100);
});

test('a price rise re-prices the card and charges nothing', () => {
  const db = freshDb();
  const p = card(db, imageSpec());
  const dearer = mediaOffer(LISTING.map((m) => (m.id === PICTURE ? { ...m, pricing: { ...m.pricing, tiers: { '1.5k-medium': 0.12 } } } : m)));
  const b = beginJob(db, { chatId: 7, proposalId: p.id, offer: dearer, marginE6: MARGIN_E6 });
  assert.equal(b.repriced, 360000n);
  assert.equal(db.prepare('SELECT price_micro, state FROM proposals WHERE id = ?').get(p.id).price_micro, 360000);
  assert.equal(reservations(db).length, 0);
  assert.equal(beginJob(db, { chatId: 7, proposalId: p.id, offer: dearer, marginE6: MARGIN_E6 }).ok, true, 'the second ✅ is at the price shown');
});

test('a settle above the button is capped at the button; no credits reported is the button', () => {
  const db = freshDb();
  const a = reserve(db, { chatId: 7, reqKey: 'proposal:a', model: 'm', microUsd: 270000n });
  assert.equal(settleCapped(db, a.reservationId, { credits: 120, marginE6: MARGIN_E6, capMicro: 270000, note: 'x' }), 270000n);
  const b = reserve(db, { chatId: 7, reqKey: 'proposal:b', model: 'm', microUsd: 270000n });
  assert.equal(settleCapped(db, b.reservationId, { credits: 48, marginE6: MARGIN_E6, capMicro: 270000, note: 'y' }), 144000n);
  const c = reserve(db, { chatId: 7, reqKey: 'proposal:c', model: 'm', microUsd: 270000n });
  assert.equal(settleCapped(db, c.reservationId, { credits: undefined, marginE6: MARGIN_E6, capMicro: 270000, note: 'z' }), 270000n);
  assert.deepEqual(user(db), { b: 1_000_000 - 270000 - 144000 - 270000, r: 0 });
  assert.equal(reconcile(db).ok, true);
});

test('a picture: charged exactly, made into #N, delivered with its buttons, recorded for the agent', async () => {
  const db = freshDb();
  const tg = fakeTg();
  const media = fakeMedia({ image: IMAGE_OK(90) });
  const notes = [];
  const p = card(db, imageSpec({ shape: 'wide' }));
  const b = beginJob(db, { chatId: 7, proposalId: p.id, offer: OFFER, marginE6: MARGIN_E6 });
  assert.equal(await runImageJob(deps(db, tg, media, notes), b), null);

  assert.deepEqual(media.calls[0].req, { model: PICTURE, prompt: 'a red fox in snow', images: [],
    params: { size: '1.5k', quality: 'medium', aspect_ratio: '16:9' } });
  assert.deepEqual(user(db), { b: 1_000_000 - 270000, r: 0 });
  const led = db.prepare("SELECT * FROM ledger WHERE chat_id = 7 AND kind = 'ai_turn'").get();
  assert.equal(led.delta_micro_usd, -270000);
  assert.equal(led.idem_key, `turn:api:proposal:${p.id}`, 'one charge per card, whatever happens');
  assert.match(led.note, new RegExp(`^media grok-imagine-image-2\\.0 P${p.id} credits=90`));
  const it = db.prepare('SELECT * FROM items').get();
  assert.equal(it.kind, 'image');
  assert.equal(it.summary, 'A red fox in the snow');
  assert.ok(it.delivered_at);
  assert.equal(it.tg_file_id, `PHOTO-${it.tg_message_id}`, 'the largest photo size is kept for editing later');
  const photo = tg.sent.find((s) => s.kind === 'photo');
  assert.match(photo.caption, new RegExp(`^<b>#${it.id}</b>`));
  assert.deepEqual(photo.keyboard.inline_keyboard[0].map((k) => k.callback_data), [`ag:${it.id}`, `of:${it.id}`]);
  assert.equal(db.prepare('SELECT state FROM proposals WHERE id = ?').get(p.id).state, 'done');
  assert.equal(db.prepare('SELECT state, item_id FROM media_jobs').get().item_id, it.id);
  assert.ok(notes.some((n) => n.t.includes(`Picture #${it.id} was made`)));
  assert.equal(reconcile(db).ok, true);
});

test('a refused picture (a content filter) is released in full and says why', async () => {
  const db = freshDb();
  const tg = fakeTg();
  const p = card(db, imageSpec());
  const b = beginJob(db, { chatId: 7, proposalId: p.id, offer: OFFER, marginE6: MARGIN_E6 });
  const text = await runImageJob(deps(db, tg, fakeMedia({ image: new MediaError(Bucket.PERMANENT, 'DataInspectionFailed: input', { status: 400 }) })), b);
  assert.match(text, /refused this request\. <b>Nothing has been charged\.<\/b>/);
  assert.deepEqual(user(db), { b: 1_000_000, r: 0 });
  assert.equal(reservations(db)[0].state, 'released');
  assert.equal(db.prepare('SELECT state FROM media_jobs').get().state, 'failed');
  assert.equal(db.prepare('SELECT state FROM proposals').get().state, 'failed');
});

test('a lost connection is HELD: the picture may have been made and charged', async () => {
  const db = freshDb();
  const p = card(db, imageSpec());
  const b = beginJob(db, { chatId: 7, proposalId: p.id, offer: OFFER, marginE6: MARGIN_E6 });
  const text = await runImageJob(deps(db, fakeTg(), fakeMedia({ image: new MediaError(Bucket.UNKNOWN, 'no answer within 300 s') })), b);
  assert.match(text, /held and comes back/);
  assert.deepEqual(user(db), { b: 1_000_000 - 270000, r: 270000 });
  assert.equal(reservations(db)[0].state, 'held');
  assert.equal(db.prepare('SELECT state FROM media_jobs').get().state, 'unknown');
  assert.equal(reconcile(db).ok, true);
});

test('a source that cannot be fetched releases in full, before the provider is called', async () => {
  const db = freshDb();
  const src = addItem(db, { kind: 'upload' });
  const p = card(db, imageSpec({ sources: [src] }));
  const b = beginJob(db, { chatId: 7, proposalId: p.id, offer: OFFER, marginE6: MARGIN_E6 });
  const media = fakeMedia({ image: IMAGE_OK() });
  await runImageJob(deps(db, fakeTg({ download: null }), media), b);
  assert.equal(media.calls.filter((c) => c.op === 'image').length, 0);
  assert.deepEqual(user(db), { b: 1_000_000, r: 0 });
});

test('sources: the original while it is small, else Telegram\'s copy; never a non-picture', async () => {
  const db = freshDb();
  const withUrl = addItem(db, { kind: 'image', url: 'https://x.example/o.png' });
  const tgOnly = addItem(db, { kind: 'upload' });
  const tg = fakeTg({ download: JPEG });
  const { uris } = await sourceImages({ db, tg, media: fakeMedia({ bytes: PNG }) }, [withUrl, tgOnly]);
  assert.match(uris[0], /^data:image\/png;base64,/);
  assert.match(uris[1], /^data:image\/jpeg;base64,/);
  const big = Buffer.concat([PNG, Buffer.alloc(5 * 1024 * 1024)]);
  const viaTg = await sourceImages({ db, tg, media: fakeMedia({ bytes: big }) }, [withUrl]);
  assert.match(viaTg.uris[0], /^data:image\/jpeg;base64,/, 'too big an original goes via the Telegram copy');
  const vid = addItem(db, { kind: 'video' });
  await assert.rejects(sourceImages({ db, tg, media: fakeMedia() }, [vid]), /not a picture/);
  await assert.rejects(sourceImages({ db, tg: fakeTg({ download: Buffer.from('nope') }), media: fakeMedia() }, [tgOnly]), /not a PNG/);
});

test('a video: started with the job written down, finished by the poller, charged, delivered', async () => {
  const db = freshDb({ balanceMicro: 5_000_000 });
  const tg = fakeTg();
  const src = addItem(db, { kind: 'upload' });
  const p = card(db, videoSpec({ sources: [src], startItemId: src }));
  const b = beginJob(db, { chatId: 7, proposalId: p.id, offer: OFFER, marginE6: MARGIN_E6 });
  assert.ok(runningReservationIds(db).has(b.reservationId), 'a restart must not release it');
  const media = fakeMedia({ video: { id: 'vid_1', status: 'queued' } });
  assert.equal(await startVideoJob(deps(db, tg, media), b), null);
  const req = media.calls.find((c) => c.op === 'video').req;
  assert.equal(req.model, VIDEO);
  assert.equal(req.ratio, null, 'a first frame decides its own shape');
  assert.match(req.image, /^data:image\/jpeg;base64,/);
  assert.equal(db.prepare('SELECT remote_id FROM media_jobs').get().remote_id, 'vid_1');

  media.getVideo = async () => ({ id: 'vid_1', status: 'completed', credits: 840, duration: 5, resolution: '720P', url: 'https://x.example/v.mp4', expires_at: new Date(Date.now() + 86400e3).toISOString() });
  const c = await pollVideos(deps(db, tg, media));
  assert.equal(c.done, 1);
  // 840 credits; the button said $2.556, with the first frame. The user pays what it cost.
  assert.deepEqual(user(db), { b: 5_000_000 - 2_520_000, r: 0 });
  const it = db.prepare("SELECT * FROM items WHERE kind = 'video'").get();
  assert.equal(it.start_item_id, src);
  assert.ok(it.delivered_at);
  assert.ok(tg.sent.some((s) => s.kind === 'video'));
  assert.equal((await pollVideos(deps(db, tg, media))).checked, 0, 'a job leaves running once');
  assert.equal(reconcile(db).ok, true);
});

// Review, 2026-09-27: "a slow video can be free". A clip still running after the 60-minute age-out
// had its hold released, and the finished clip settled at $0.
test('a slow video is charged: the age-out leaves a running clip\'s hold alone', async () => {
  const db = freshDb({ balanceMicro: 5_000_000 });
  const tg = fakeTg();
  const p = card(db, videoSpec());
  const b = beginJob(db, { chatId: 7, proposalId: p.id, offer: OFFER, marginE6: MARGIN_E6 });
  const media = fakeMedia({ video: { id: 'vid_slow', status: 'queued' }, videoView: { id: 'vid_slow', status: 'in_progress' } });
  await startVideoJob(deps(db, tg, media), b);

  backdate(db, 70 * 60);
  assert.deepEqual(ageOutReservations(db), [], 'still being made: not released');
  assert.deepEqual(user(db), { b: 5_000_000 - 2_520_000, r: 2_520_000 });
  await pollVideos(deps(db, tg, media));
  assert.equal(db.prepare('SELECT state FROM media_jobs').get().state, 'running', 'an hour is slow, not lost');

  media.getVideo = async () => ({ id: 'vid_slow', status: 'completed', credits: 840, duration: 5, resolution: '720P', url: 'https://x.example/v.mp4', expires_at: new Date(Date.now() + 86400e3).toISOString() });
  assert.equal((await pollVideos(deps(db, tg, media))).done, 1);
  assert.deepEqual(user(db), { b: 5_000_000 - 2_520_000, r: 0 }, 'charged its price, not $0');
  assert.equal(reservations(db)[0].state, 'settled');
  assert.equal(reconcile(db).ok, true);
});

test('a result that arrives after its hold aged out is billed late, not free', () => {
  const db = freshDb({ balanceMicro: 5_000_000 });
  const r = reserve(db, { chatId: 7, reqKey: 'proposal:late', model: 'm', microUsd: 2_520_000n });
  backdate(db, 70 * 60);
  assert.equal(ageOutReservations(db).length, 1, 'no job holds it');
  assert.deepEqual(user(db), { b: 5_000_000, r: 0 });
  const s = settle(db, r.reservationId, 2_520_000n, { note: 'late clip' });
  assert.equal(s.late, true);
  assert.deepEqual(user(db), { b: 2_480_000, r: 0 });
  assert.equal(db.prepare("SELECT COUNT(*) n FROM ledger WHERE idem_key = 'turn:api:proposal:late'").get().n, 1);
  assert.equal(settle(db, r.reservationId, 2_520_000n).alreadyClosed, true, 'and only once');
  assert.equal(reconcile(db).ok, true);
});

// Review, 2026-09-27, item F1: a read error kept the old 45-minute bound while a clip in progress
// got 3 hours, so one network error on a 50-minute clip abandoned a video the provider finished.
test('a read error on a 50-minute clip keeps it running; only past three hours is it given up on', async () => {
  const db = freshDb({ balanceMicro: 5_000_000 });
  const tg = fakeTg();
  const p = card(db, videoSpec());
  const b = beginJob(db, { chatId: 7, proposalId: p.id, offer: OFFER, marginE6: MARGIN_E6 });
  const media = fakeMedia({ video: { id: 'vid_flaky', status: 'queued' }, videoView: new Error('ECONNRESET') });
  await startVideoJob(deps(db, tg, media), b);
  backdate(db, 50 * 60);
  await pollVideos(deps(db, tg, media));
  assert.equal(db.prepare('SELECT state FROM media_jobs').get().state, 'running', 'one read error at 50 minutes is not an ending');
  assert.equal(reservations(db)[0].state, 'open');

  media.getVideo = async () => ({ id: 'vid_flaky', status: 'completed', credits: 840, duration: 5, resolution: '720P', url: 'https://x.example/v.mp4', expires_at: new Date(Date.now() + 86400e3).toISOString() });
  assert.equal((await pollVideos(deps(db, tg, media))).done, 1, 'so it is delivered and billed when it finishes');
  assert.deepEqual(user(db), { b: 5_000_000 - 2_520_000, r: 0 });

  const db2 = freshDb({ balanceMicro: 5_000_000 });
  const p2 = card(db2, videoSpec());
  const b2 = beginJob(db2, { chatId: 7, proposalId: p2.id, offer: OFFER, marginE6: MARGIN_E6 });
  db2.prepare('UPDATE proposals SET message_id = 55').run();
  await startVideoJob(deps(db2, tg, media), b2);
  backdate(db2, VIDEO_GIVE_UP_SEC + 60);
  media.getVideo = async () => { throw new Error('ECONNRESET'); };
  tg.sent.length = 0;
  await pollVideos(deps(db2, tg, media));
  assert.match(tg.sent.filter((s) => s.kind === 'editMessageText').at(-1)?.text ?? '', new RegExp(t('en', 'card.st.held')), 'the card says what became of the money');
  assert.equal(db2.prepare('SELECT state FROM media_jobs').get().state, 'unknown', 'past three hours an unreadable clip is given up on');
  assert.equal(reservations(db2)[0].state, 'held', 'its money held, not released');
});

test('a clip still unfinished after three hours is given up on; its hold then comes back', async () => {
  const db = freshDb({ balanceMicro: 5_000_000 });
  const tg = fakeTg();
  const p = card(db, videoSpec());
  const b = beginJob(db, { chatId: 7, proposalId: p.id, offer: OFFER, marginE6: MARGIN_E6 });
  const media = fakeMedia({ video: { id: 'vid_stuck', status: 'queued' }, videoView: { id: 'vid_stuck', status: 'in_progress' } });
  db.prepare('UPDATE proposals SET message_id = 55').run();
  await startVideoJob(deps(db, tg, media), b);
  backdate(db, VIDEO_GIVE_UP_SEC + 60);
  tg.sent.length = 0;
  assert.equal((await pollVideos(deps(db, tg, media))).failed, 1);
  assert.match(tg.sent.filter((s) => s.kind === 'editMessageText').at(-1)?.text ?? '', new RegExp(t('en', 'card.st.held')), 'not "nothing charged"');
  assert.equal(db.prepare('SELECT state FROM media_jobs').get().state, 'unknown');
  assert.equal(reservations(db)[0].state, 'held', 'it may yet have been made: held, not released');
  assert.ok(tg.sent.some((s) => s.kind === 'message' && /far longer/.test(s.text)));
  assert.equal(ageOutReservations(db).length, 1, 'no longer running: the age-out returns it');
  assert.deepEqual(user(db), { b: 5_000_000, r: 0 });
  assert.equal(reconcile(db).ok, true);
});

test('text-to-video asks for the shape\'s ratio; a failed clip costs nothing', async () => {
  const db = freshDb({ balanceMicro: 5_000_000 });
  const tg = fakeTg();
  const p = card(db, videoSpec({ shape: 'tall' }));
  const b = beginJob(db, { chatId: 7, proposalId: p.id, offer: OFFER, marginE6: MARGIN_E6 });
  const media = fakeMedia({ video: { id: 'vid_2', status: 'queued' }, videoView: { id: 'vid_2', status: 'failed', error: { message: 'content filter' } } });
  await startVideoJob(deps(db, tg, media), b);
  assert.equal(media.calls.find((c) => c.op === 'video').req.ratio, '9:16');
  await pollVideos(deps(db, tg, media));
  assert.deepEqual(user(db), { b: 5_000_000, r: 0 });
  assert.ok(tg.sent.some((s) => s.kind === 'message' && /Nothing has been charged/.test(s.text)));
});

test('one video at a time: ✅ on a second video card waits', () => {
  const db = freshDb({ balanceMicro: 9_000_000 });
  const p = card(db, videoSpec());
  assert.equal(beginJob(db, { chatId: 7, proposalId: p.id, offer: OFFER, marginE6: MARGIN_E6 }).ok, true);
  const q = card(db, videoSpec({ summary: 'another' }));
  const b = beginJob(db, { chatId: 7, proposalId: q.id, offer: OFFER, marginE6: MARGIN_E6 });
  assert.equal(b.refused, 'busy_video');
  assert.equal(db.prepare('SELECT state FROM proposals WHERE id = ?').get(q.id).state, 'open', 'it can be pressed again later');
  assert.equal(reservations(db).length, 1);
});

test('restart: a picture being drawn is HELD and its owner told; a video with a job id keeps going', () => {
  const db = freshDb({ balanceMicro: 9_000_000 });
  const pic = beginJob(db, { chatId: 7, proposalId: card(db, imageSpec()).id, offer: OFFER, marginE6: MARGIN_E6 });
  const vid = beginJob(db, { chatId: 7, proposalId: card(db, videoSpec()).id, offer: OFFER, marginE6: MARGIN_E6 });
  db.prepare("UPDATE media_jobs SET remote_id = 'vid_9' WHERE id = ?").run(vid.jobId);
  // A stranded one: started, with no job (cannot normally happen).
  const stray = card(db, imageSpec({ summary: 'stray' }));
  db.prepare("UPDATE proposals SET state = 'started' WHERE id = ?").run(stray.id);

  const msgs = recoverAfterRestart({ db, note: () => {} });
  assert.equal(msgs.length, 1);
  assert.match(msgs[0].text, /restarted while your picture was being drawn/);
  assert.equal(db.prepare('SELECT state FROM reservations WHERE id = ?').get(pic.reservationId).state, 'held');
  assert.equal(db.prepare('SELECT state FROM media_jobs WHERE id = ?').get(pic.jobId).state, 'unknown');
  assert.equal(db.prepare('SELECT state FROM media_jobs WHERE id = ?').get(vid.jobId).state, 'running');
  assert.ok(runningReservationIds(db).has(vid.reservationId));
  assert.equal(db.prepare('SELECT state FROM proposals WHERE id = ?').get(stray.id).state, 'failed');
  assert.equal(reconcile(db).ok, true);
});

test('restart: a video whose job id was never recorded is held, and never polled', async () => {
  const db = freshDb({ balanceMicro: 9_000_000 });
  const vid = beginJob(db, { chatId: 7, proposalId: card(db, videoSpec()).id, offer: OFFER, marginE6: MARGIN_E6 });
  const media = fakeMedia();
  assert.equal((await pollVideos(deps(db, fakeTg(), media))).checked, 0, 'no remote id: nothing to poll');
  recoverAfterRestart({ db, note: () => {} });
  assert.equal(db.prepare('SELECT state FROM reservations WHERE id = ?').get(vid.reservationId).state, 'held');
});

test('a send that timed out is not lost: the sweep sends it again; a refused photo goes as a file', async () => {
  const db = freshDb();
  const p = card(db, imageSpec());
  const b = beginJob(db, { chatId: 7, proposalId: p.id, offer: OFFER, marginE6: MARGIN_E6 });
  await runImageJob(deps(db, fakeTg({ unknown: ['photo'] }), fakeMedia({ image: IMAGE_OK() })), b);
  const it = db.prepare('SELECT * FROM items').get();
  assert.equal(it.delivered_at, null, 'paid but not known to have arrived');
  assert.equal((await redeliverSweep(deps(db, fakeTg(), fakeMedia()))).tried, 0, 'not while the first attempt is fresh');
  const later = await redeliverSweep(deps(db, fakeTg(), fakeMedia()), { now: nowSec() + 600 });
  assert.deepEqual(later, { tried: 1, sent: 1 });
  assert.ok(db.prepare('SELECT delivered_at FROM items').get().delivered_at);

  const db2 = freshDb();
  const b2 = beginJob(db2, { chatId: 7, proposalId: card(db2, imageSpec()).id, offer: OFFER, marginE6: MARGIN_E6 });
  const tg2 = fakeTg({ fail: ['photo'] });
  await runImageJob(deps(db2, tg2, fakeMedia({ image: IMAGE_OK() })), b2);
  const it2 = db2.prepare('SELECT * FROM items').get();
  assert.ok(it2.delivered_at);
  assert.equal(it2.tg_file_id, `DOC-${it2.tg_message_id}`);
});

test('"Original file" is free, only for your own results, and refuses an expired one', async () => {
  const db = freshDb({ chats: [7, 8] });
  const tg = fakeTg();
  const id = addItem(db, { kind: 'image', url: 'https://x.example/o.png' });
  const before = user(db).b;
  assert.equal(await sendOriginal({ db, tg, media: fakeMedia() }, { chatId: 7, itemId: id }), null);
  assert.equal(user(db).b, before);
  assert.ok(tg.sent.some((s) => s.kind === 'document'));
  assert.match(await sendOriginal({ db, tg, media: fakeMedia() }, { chatId: 8, itemId: id }), /not available/);
  db.prepare('UPDATE items SET result_expires_at = ? WHERE id = ?').run(nowSec() - 1, id);
  assert.match(await sendOriginal({ db, tg, media: fakeMedia() }, { chatId: 7, itemId: id }), /expired/);
});

// ---- the card's words ---------------------------------------------------------------------------

test('every kind of card says what it will make', () => {
  const db = freshDb();
  const photo = addItem(db, { kind: 'upload' });
  const clip = addItem(db, { kind: 'video', seconds: 5.04 });
  const text = (spec) => cardText(card(db, spec), { balanceMicro: 1_000_000 });

  assert.match(text(imageSpec()), /^🎨 <b>1 picture<\/b> · square · Grok Imagine\nA red fox in the snow\n\nPrice: <b>\$0\.27<\/b> · your balance \$1\.00$/);
  const change = text(imageSpec({ sources: [photo], shape: 'same' }));
  assert.match(change, /· same shape · Grok Imagine/);
  assert.match(change, new RegExp(`Changes #${photo}\\.`));
  const own = text(imageSpec({ model: 'oonacode-qwen' }));
  assert.match(own, /Qwen Image \(our own\)[\s\S]*2–4 minutes/);
  assert.doesNotMatch(change, /2–4 minutes/, 'only the slow model says so');

  assert.match(text(videoSpec()), /^🎬 <b>Video<\/b> · wide · 5 s · 720P/);
  assert.match(text(videoSpec({ sources: [photo], startItemId: photo, shape: 'same' })), new RegExp(`same shape[\\s\\S]*Starts from #${photo}\\.`));

  const edit = text(changeSpec(clip, { sourceSeconds: 5.04 }));
  assert.match(edit, /^🎞 <b>Changed video<\/b> · 5 s\n/, 'as long as the clip it changes, in whole seconds');
  assert.match(edit, new RegExp(`Changes #${clip}\\.`));
  assert.doesNotMatch(edit, /Starts from/);
  const longer = text(changeSpec(clip, { mode: 'extend', seconds: 4 }));
  assert.match(longer, /^⏩ <b>Longer video<\/b> · \+4 s\n/);
  assert.match(longer, new RegExp(`Continues #${clip}\\.`));
  assert.doesNotMatch(longer, /Starts from|Changes/);

  // What the answer it came with cost, when that had no words of its own; under a status, if there is one.
  assert.match(cardText(card(db, imageSpec()), { foot: '<i>Claude Opus 5.6 · $0.0088</i>' }), /Price: <b>\$0\.27<\/b>\n\n<i>Claude Opus 5\.6 · \$0\.0088<\/i>$/);

  // Rows of before, and anything the model could have invented: never printed as HTML.
  assert.match(cardText({ ...card(db, imageSpec()), shape: '<b>', model: '<i>x' }), /· &lt;b&gt; · &lt;i&gt;x\n/);
});

// ---- changing a clip itself -----------------------------------------------------------------------

const doneView = (id, over = {}) => ({ id, status: 'completed', credits: 48, duration: 1, resolution: '720P', url: 'https://x.example/new.mp4',
  expires_at: new Date(Date.now() + 86400e3).toISOString(), ...over });

test('a changed clip is priced by its own length, and priced again from the row at ✅', () => {
  const db = freshDb();
  const clip = addItem(db, { kind: 'video', seconds: 5.04 });
  const edit = liveCard(db, changeSpec(clip, { sourceSeconds: 5.04, seconds: 9 }));
  assert.equal(edit.price_micro, 144_000, '(5 x $0.0084 + 5 x $0.0012) x 3');
  assert.equal(edit.api_model, VIDEO_EDIT);
  assert.deepEqual([edit.mode, edit.source_seconds, edit.seconds, edit.resolution, edit.shape], ['edit', 5.04, null, '720P', 'same']);
  const longer = liveCard(db, changeSpec(clip, { mode: 'extend', seconds: 4, sourceSeconds: 5.04 }));
  assert.equal(longer.price_micro, 118_800, '(4 new x $0.0084 + 5 read x $0.0012) x 3');
  assert.deepEqual([longer.mode, longer.source_seconds, longer.seconds], ['extend', 5.04, 4]);

  const moved = beginJob(db, { chatId: 7, proposalId: longer.id, offer: OFFER, marginE6: MARGIN_E6 });
  assert.equal(moved.repriced, 2_700_000n, 'the price list moved: the new number is shown first');
  assert.equal(reservations(db).length, 0);

  const again = liveCard(db, changeSpec(clip, { mode: 'extend', seconds: 4, sourceSeconds: 5.04 }));
  assert.equal(beginJob(db, { chatId: 7, proposalId: again.id, offer: LIVE_OFFER, marginE6: MARGIN_E6 }).ok, true);
  assert.equal(reservations(db)[0].micro_usd, 118_800);
});

test('a new clip has no mode, and a changed one of unknown length has no price', () => {
  const db = freshDb();
  const p = card(db, videoSpec());
  assert.deepEqual([p.mode, p.source_seconds, p.seconds], [null, null, 5]);
  assert.throws(() => quoteSpec(OFFER[VIDEO_EDIT], changeSpec(1, { sourceSeconds: null }), MARGIN_E6), /length of the clip is not known/);
});

// ✅ on a change to a clip of `bytes` bytes, and what the service was called with.
async function change({ spec = {}, itemOver = {}, download = null, bytes = PNG, clipLinks = null, tgFile = 'F1', video = { id: 'c1', status: 'queued' } } = {}) {
  const db = freshDb();
  const clip = addItem(db, { kind: 'video', seconds: 5, fileId: tgFile, ...itemOver });
  const p = liveCard(db, changeSpec(clip, spec));
  const b = beginJob(db, { chatId: 7, proposalId: p.id, offer: LIVE_OFFER, marginE6: MARGIN_E6 });
  assert.equal(b.ok, true);
  const tg = fakeTg({ download });
  const media = fakeMedia({ change: video, bytes });
  const d = { ...deps(db, tg, media), clipLinks };
  const text = await startVideoJob(d, b);
  return { db, clip, tg, media, d, text, job: b.jobId, req: media.calls.find((c) => c.op === 'change')?.req };
}
const fakeLinks = (link = 'https://clips.example/x.mp4') => {
  const calls = [];
  return { calls, put: (buf, jobId) => { calls.push(['put', buf.length, jobId]); return link; }, done: (jobId) => calls.push(['done', jobId]) };
};

test('the clip is handed over: the service\'s own address while it lasts', async () => {
  const r = await change({ itemOver: { url: 'https://x.example/v.mp4' }, spec: { seconds: 3 } });
  assert.equal(r.text, null);
  assert.deepEqual(r.req, { model: VIDEO_EDIT, mode: 'edit', prompt: 'make it snow', video: 'https://x.example/v.mp4', duration: null });
  assert.equal(r.tg.downloads, 0);
  assert.equal(r.media.calls.some((c) => c.op === 'video' || c.op === 'download'), false, 'not a new clip, and nothing fetched');
});

test('the clip is handed over: as it is while it is small', async () => {
  const small = mp4(5, 1_400_000);
  const r = await change({ download: small, spec: { mode: 'extend', seconds: 4 } });
  assert.equal(r.req.video, `data:video/mp4;base64,${small.toString('base64')}`);
  assert.deepEqual([r.req.mode, r.req.duration], ['extend', 4]);
});

test('the clip is handed over: by a link of ours when it is bigger, which ends with the job', async () => {
  const links = fakeLinks();
  const r = await change({ download: mp4(5, 1_400_001), clipLinks: links });
  assert.equal(r.req.video, 'https://clips.example/x.mp4');
  assert.deepEqual(links.calls, [['put', 1_400_001, r.job]], 'the link stands while the service works');
  r.media.getVideo = async () => ({ id: 'c1', status: 'in_progress' });
  await pollVideos(r.d);
  assert.equal(links.calls.length, 1);
  r.media.getVideo = async () => doneView('c1');
  await pollVideos(r.d);
  assert.deepEqual(links.calls[1], ['done', r.job]);

  // An address about to run out is read by us, not handed on.
  const soon = fakeLinks();
  const q = freshDb();
  const clip = addItem(q, { kind: 'video', seconds: 5, url: 'https://x.example/v.mp4' });
  q.prepare('UPDATE items SET result_expires_at = ?').run(nowSec() + 300);
  const b = beginJob(q, { chatId: 7, proposalId: liveCard(q, changeSpec(clip)).id, offer: LIVE_OFFER, marginE6: MARGIN_E6 });
  const media = fakeMedia({ change: { id: 'c2' }, bytes: mp4(5, 2_000_000) });
  await startVideoJob({ ...deps(q, fakeTg(), media), clipLinks: soon }, b);
  assert.equal(media.calls.find((c) => c.op === 'change').req.video, 'https://clips.example/x.mp4');
});

test('a clip that cannot be handed over costs nothing, and the service is never called', async () => {
  for (const [name, o] of [
    ['it cannot be fetched', { download: null }],
    ['it is big and links are off', { download: mp4(5, 2_000_000) }],
    ['it is big and there is no room for a link', { download: mp4(5, 2_000_000), clipLinks: fakeLinks(null) }],
  ]) {
    const r = await change(o);
    assert.equal(r.req, undefined, name);
    assert.match(r.text, /could not be passed on[\s\S]*Nothing has been charged/, name);
    assert.deepEqual(user(r.db), { b: 1_000_000, r: 0 }, name);
    assert.equal(reservations(r.db)[0].state, 'released', name);
    assert.equal(r.db.prepare('SELECT state FROM media_jobs').get().state, 'failed', name);
    assert.equal(reconcile(r.db).ok, true, name);
  }
});

test('a change that is refused is released, one that may have started is held, and the link ends either way', async () => {
  for (const [bucket, state, left] of [[Bucket.PERMANENT, 'released', { b: 1_000_000, r: 0 }], [Bucket.UNKNOWN, 'held', { b: 1_000_000 - 144_000, r: 144_000 }]]) {
    const links = fakeLinks();
    const r = await change({ download: mp4(5, 2_000_000), clipLinks: links, video: new MediaError(bucket, 'x') });
    assert.equal(reservations(r.db)[0].state, state);
    assert.deepEqual(user(r.db), left);
    assert.deepEqual(links.calls.at(-1), ['done', r.job]);
  }
  const links = fakeLinks();
  const r = await change({ download: mp4(5, 2_000_000), clipLinks: links });
  r.media.getVideo = async () => ({ id: 'c1', status: 'failed', error: { message: 'content filter' } });
  await pollVideos(r.d);
  assert.deepEqual(user(r.db), { b: 1_000_000, r: 0 });
  assert.deepEqual(links.calls.at(-1), ['done', r.job]);
});

test('the changed clip: charged, delivered, not "started from" a clip, its exact length recorded', async () => {
  for (const [spec, real, asked, price, credits] of [
    [{}, 5.04, 5, 144_000, 48],
    [{ mode: 'extend', seconds: 4 }, 9.04, 9, 118_800, 39.6],
  ]) {
    const r = await change({ itemOver: { url: 'https://x.example/v.mp4' }, spec, bytes: mp4(real) });
    r.media.getVideo = async () => doneView('c1', { credits });
    assert.equal((await pollVideos(r.d)).done, 1);
    const it = r.db.prepare('SELECT * FROM items ORDER BY id DESC LIMIT 1').get();
    assert.ok(it.delivered_at);
    assert.equal(it.seconds, real, 'from the clip itself; the answer said 1 s');
    assert.equal(it.start_item_id, null);
    assert.deepEqual(user(r.db), { b: 1_000_000 - price, r: 0 });
    assert.match(r.db.prepare("SELECT note FROM ledger WHERE kind = 'ai_turn'").get().note, new RegExp(`seconds=${asked} `));

    // A clip that does not say how long it is: what was asked for stands.
    const u = await change({ itemOver: { url: 'https://x.example/v.mp4' }, spec, bytes: Buffer.from('not a clip') });
    u.media.getVideo = async () => doneView('c1', { credits });
    await pollVideos(u.d);
    assert.equal(u.db.prepare('SELECT seconds FROM items ORDER BY id DESC LIMIT 1').get().seconds, asked);
  }
});

// ---- a picture that comes as bytes, without an address ---------------------------------------------

const OWN = { data: [{ b64_json: PNG.toString('base64') }], usage: { images: 1, input_images: 0, credits: 150 } };
const folder = () => mkdtempSync(join(tmpdir(), 'pcnaibot-results-'));
async function ownPicture({ dir = folder(), tg = fakeTg(), image = OWN } = {}) {
  const db = freshDb();
  const media = fakeMedia({ image, bytes: JPEG });
  const d = { ...deps(db, tg, media), resultsDir: dir };
  const b = beginJob(db, { chatId: 7, proposalId: card(db, imageSpec({ model: 'oonacode-qwen' })).id, offer: OFFER, marginE6: MARGIN_E6 });
  assert.equal(await runImageJob(d, b), null);
  return { db, d, tg, media, dir, it: () => db.prepare('SELECT * FROM items').get() };
}

test('a picture that comes as bytes is kept for a day: original, a source, swept', async () => {
  const r = await ownPicture();
  const it = r.it();
  assert.ok(it.delivered_at);
  assert.deepEqual(user(r.db), { b: 1_000_000 - 450_000, r: 0 });
  assert.match(it.result_url, /^file:\d+-[0-9a-f]{16}\.png$/);
  assert.ok(Math.abs(it.result_expires_at - (nowSec() + 86400)) < 5);
  const name = it.result_url.slice(5);
  assert.deepEqual(readFileSync(join(r.dir, name)), PNG);

  assert.equal(await sendOriginal(r.d, { chatId: 7, itemId: it.id }), null);
  const { uris } = await sourceImages(r.d, [it.id]);
  assert.equal(uris[0], `data:image/png;base64,${PNG.toString('base64')}`);
  assert.equal(r.tg.downloads, 0, 'the file itself, not Telegram\'s smaller copy');
  assert.equal(r.media.calls.some((c) => c.op === 'download'), false);

  // The sweep: only our own naming, only when old.
  const old = (f) => utimesSync(join(r.dir, f), nowSec() - 26 * 3600, nowSec() - 26 * 3600);
  writeFileSync(join(r.dir, 'notes.txt'), 'x');
  writeFileSync(join(r.dir, `9-${'a'.repeat(16)}.webp`), 'x');
  old('notes.txt');
  old(`9-${'a'.repeat(16)}.webp`);
  assert.equal(sweepResults(r.dir), 1);
  assert.deepEqual(readdirSync(r.dir).sort(), [name, 'notes.txt'].sort());
  assert.equal(sweepResults(r.dir, { now: nowSec() + 26 * 3600 }), 1);
  assert.equal(sweepResults(null), 0);
  assert.equal(sweepResults(join(r.dir, 'no-such-folder')), 0);
  assert.match(await sendOriginal(r.d, { chatId: 7, itemId: it.id }), /could not be fetched/, 'gone early: said, not thrown');
});

test('a picture that came as bytes and could not be sent is sent again from the file', async () => {
  const fail = ['photo', 'document'];
  const r = await ownPicture({ tg: fakeTg({ fail }) });
  assert.equal(r.it().delivered_at, null);
  fail.length = 0;
  assert.deepEqual(await redeliverSweep(r.d, { now: nowSec() + 600 }), { tried: 1, sent: 1 });
  assert.equal(user(r.db).b, 1_000_000 - 450_000);
});

test('a folder that cannot be written loses neither the picture nor the charge', async () => {
  for (const dir of [null, join(folder(), 'gone')]) {
    const r = await ownPicture({ dir });
    assert.ok(r.it().delivered_at, 'sent from memory');
    assert.equal(r.it().result_url, null);
    assert.deepEqual(user(r.db), { b: 1_000_000 - 450_000, r: 0 });
    assert.equal(reconcile(r.db).ok, true);
  }
});

test('an address never leaves the folder, and the service cannot name a file of ours', async () => {
  const outer = folder();
  const dir = mkdtempSync(join(outer, 'in-'));
  writeFileSync(join(outer, 'other.png'), PNG);
  const db = freshDb();
  const tg = fakeTg({ download: null });
  const d = { ...deps(db, tg, fakeMedia()), resultsDir: dir };
  for (const url of ['file:../other.png', 'file:..\\other.png', `file:${join(outer, 'other.png')}`, 'file:..', 'file:.', 'file:', 'file:///etc/passwd',
    'http://x.example/a.png', 'ftp://x/a.png', 'other.png']) {
    const id = addItem(db, { url });
    assert.match(await sendOriginal(d, { chatId: 7, itemId: id }), /could not be fetched/, url);
    await assert.rejects(sourceImages(d, [id]), /could not be fetched/, url);
  }
  assert.equal(tg.sent.length, 0);

  writeFileSync(join(dir, 'somebody.png'), PNG);
  const r = await ownPicture({ dir, image: { data: [{ url: 'file:somebody.png' }], usage: { credits: 0 } } });
  assert.equal(r.it().result_url, null);
  assert.equal(r.tg.sent.some((m) => m.kind === 'photo' || m.kind === 'document'), false);
  rmSync(outer, { recursive: true, force: true });
});

test('a change keeps the shape of the picture it starts from', async () => {
  const wide = Buffer.concat([PNG, Buffer.alloc(40)]);
  wide.writeUInt32BE(2000, 16);
  wide.writeUInt32BE(1000, 20);
  const db = freshDb();
  const photo = addItem(db, { kind: 'upload' });
  const media = fakeMedia({ image: IMAGE_OK(48) });
  const d = deps(db, fakeTg({ download: wide }), media);
  assert.deepEqual((await sourceImages(d, [photo])).size, { w: 2000, h: 1000 });
  const run = async (model) => {
    const p = card(db, imageSpec({ model, sources: [photo], shape: 'same' }));
    await runImageJob(d, beginJob(db, { chatId: 7, proposalId: p.id, offer: OFFER, marginE6: MARGIN_E6 }));
    return media.calls.filter((c) => c.op === 'image').at(-1).req.params;
  };
  assert.deepEqual(await run('qwen-image-3.0-pro'), { size: '1776x880' });
  assert.equal((await run(PICTURE)).aspect_ratio, 'auto');
});

// ---- what stands under a result --------------------------------------------------------------------

// A picture or a clip, from ✅ to the message it arrives in; null when it did not.
async function made(db, tg, spec, { chatId = 7, more = {} } = {}) {
  const b = beginJob(db, { chatId, proposalId: card(db, spec, chatId).id, offer: OFFER, marginE6: MARGIN_E6 });
  const isClip = spec.kind === 'video';
  const media = fakeMedia({ image: IMAGE_OK(), video: { id: `v${b.jobId}` }, videoView: doneView(`v${b.jobId}`), bytes: isClip ? mp4(5.04) : PNG });
  const d = { ...deps(db, tg, media), ...more };
  const before = tg.sent.length;
  if (isClip) { await startVideoJob(d, b); await pollVideos(d); } else await runImageJob(d, b);
  return { d, message: tg.sent.slice(before).findLast((m) => m.message_id && ['photo', 'video', 'document'].includes(m.kind)) ?? null };
}
const saysHow = (message) => message.caption.includes(t('en', 'res.hint'));
const buttons = (message) => message.keyboard.inline_keyboard.map((row) => row.map((b) => b.callback_data));

test('a person\'s first result says how to ask for a change; the ones after it, picture or video, do not', async () => {
  const db = freshDb({ balanceMicro: 9_000_000, chats: [7, 8] });
  addItem(db, { kind: 'upload' });                         // a photo they sent is not a result
  const tg = fakeTg();
  const told = async (chatId, ...specs) => {
    const all = [];
    for (const spec of specs) all.push(saysHow((await made(db, tg, spec, { chatId })).message));
    return all;
  };
  assert.deepEqual(await told(7, imageSpec(), imageSpec(), videoSpec()), [true, false, false]);
  assert.deepEqual(await told(8, videoSpec(), imageSpec(), videoSpec()), [true, false, false], 'somebody else, and a video first');
});

test('a result that had to be sent again says it only while nothing else has arrived', async () => {
  const fail = [];
  const tg = fakeTg({ fail });
  const unsent = async (db) => {
    fail.push('photo', 'document');
    const { d, message } = await made(db, tg, imageSpec());
    assert.equal(message, null);
    fail.length = 0;
    return async () => {
      assert.deepEqual(await redeliverSweep(d, { now: nowSec() + 600 }), { tried: 1, sent: 1 });
      return tg.sent.at(-1);
    };
  };
  const db = freshDb();
  const sendAgain = await unsent(db);
  assert.equal(saysHow(await sendAgain()), true, 'the first to arrive');
  assert.equal(saysHow((await made(db, tg, imageSpec())).message), false);

  const other = freshDb();
  const sendLate = await unsent(other);
  assert.equal(saysHow((await made(other, tg, imageSpec())).message), true, 'made second, the first to arrive');
  assert.equal(saysHow(await sendLate()), false);
});

test('what can be done with a result next stands under its two buttons, also when it went out as a file', async () => {
  const next = [[{ text: 'Longer', callback_data: 'x:1' }, { text: 'Shorter', callback_data: 'x:2' }], [{ text: 'In winter', callback_data: 'x:3' }]];
  const asked = [];
  const resultRows = (it) => { asked.push([it.kind, it.seconds]); return next; };
  for (const [spec, tg] of [[imageSpec(), fakeTg()], [videoSpec(), fakeTg()], [imageSpec(), fakeTg({ fail: ['photo'] })]]) {
    const { message } = await made(freshDb({ balanceMicro: 9_000_000 }), tg, spec, { more: { resultRows } });
    assert.deepEqual(buttons(message), [['ag:1', 'of:1'], ['x:1', 'x:2'], ['x:3']], message.kind);
  }
  // What a clip can still become depends on how long it really is, not on the 5 s that were asked for.
  assert.deepEqual(asked, [['image', null], ['video', 5.04], ['image', null]]);
});

test('without a next step, or when it cannot be worked out, a result arrives with its two buttons', async () => {
  for (const resultRows of [() => { throw new Error('no price list'); }, () => null, () => [], undefined]) {
    const db = freshDb();
    const { message } = await made(db, fakeTg(), imageSpec(), { more: { resultRows } });
    assert.deepEqual(buttons(message), [['ag:1', 'of:1']], String(resultRows));
    assert.ok(item(db, 1).delivered_at);
    assert.deepEqual(user(db), { b: 1_000_000 - 270_000, r: 0 });
  }
});

test('the longest summary and the hint together are never too long for Telegram, in any language', async () => {
  // Telegram counts an emoji as two.
  const summary = `x${'🦊'.repeat(299)}`;
  const chats = LANG_CODES.map((_, i) => i + 1);
  const db = freshDb({ chats });
  const tg = fakeTg();
  for (const chatId of chats) {
    const lang = LANG_CODES[chatId - 1];
    db.prepare('UPDATE users SET lang = ? WHERE chat_id = ?').run(lang, chatId);
    const { caption } = (await made(db, tg, imageSpec({ summary }), { chatId })).message;
    assert.ok(caption.endsWith(`\n\n${t(lang, 'res.hint')}`), lang);
    assert.ok(telegramLength(caption) <= CAPTION_LIMIT, `${lang}: ${telegramLength(caption)} characters`);
    assert.ok(caption.includes(summary), 'all of it, and no emoji cut in half');
  }
});

// ---- "Again" ----------------------------------------------------------------------------------------

// An item made from this card, without running a job.
const madeFrom = (db, spec) => addItem(db, { kind: spec.kind, proposalId: card(db, spec).id });
const again = (db, itemId, over = {}) => againSpec(db, { chatId: 7, itemId, settings: SETTINGS, offer: OFFER, ...over });

test('"Again" makes a new card with the model that made it -- it never charges by itself', async () => {
  const db = freshDb();
  const p = card(db, imageSpec({ model: 'qwen-image-3.0-pro', shape: 'tall' }));
  const b = beginJob(db, { chatId: 7, proposalId: p.id, offer: OFFER, marginE6: MARGIN_E6 });
  await runImageJob(deps(db, fakeTg(), fakeMedia({ image: IMAGE_OK(48) })), b);
  const it = db.prepare('SELECT * FROM items').get();
  const spent = user(db).b;
  assert.deepEqual(again(db, it.id), imageSpec({ model: 'qwen-image-3.0-pro', shape: 'tall' }));
  const { 'qwen-image-3.0-pro': gone, ...rest } = OFFER;
  assert.ok(gone);
  assert.equal(again(db, it.id, { offer: rest }).model, PICTURE, 'not on sale any more: today\'s model');
  assert.equal(user(db).b, spent);
  assert.equal(again(db, it.id, { chatId: 8 }), null);
  assert.equal(again(db, addItem(db, { kind: 'upload' })), null);
});

test('"Again" for a changed picture needs a model that takes all its pictures', () => {
  const db = freshDb();
  const src = [1, 2, 3, 4, 5].map(() => addItem(db, { kind: 'upload' }));
  const id = madeFrom(db, imageSpec({ sources: src, shape: 'same' }));
  assert.deepEqual(again(db, id).sources, src);
  const { [PICTURE]: grok, ...rest } = OFFER;
  assert.ok(grok);
  assert.equal(again(db, id, { offer: rest, settings: { ...SETTINGS, pictureModel: 'qwen-image-3.0-pro' } }), null, 'Qwen takes three');
});

test('"Again" for a clip keeps its own length and quality while they are sold', () => {
  const db = freshDb();
  const photo = addItem(db, { kind: 'upload' });
  const id = madeFrom(db, videoSpec({ seconds: 8, resolution: '480P', sources: [photo], startItemId: photo, shape: 'same' }));
  assert.deepEqual(again(db, id), videoSpec({ seconds: 8, resolution: '480P', sources: [photo], startItemId: photo, shape: 'same' }));
  // A clip from a model that is gone, of a length and quality today's does not have.
  db.prepare("UPDATE proposals SET model = 'old-model', seconds = 30, resolution = '4K'").run();
  const s = again(db, id);
  assert.deepEqual([s.model, s.seconds, s.resolution], [VIDEO, SETTINGS.videoSeconds, SETTINGS.videoResolution]);
});

test('"Again" for a changed clip changes the same clip the same way', () => {
  const db = freshDb();
  const clip = addItem(db, { kind: 'video', seconds: 5 });
  assert.deepEqual(again(db, madeFrom(db, changeSpec(clip))), changeSpec(clip));
  const longer = changeSpec(clip, { mode: 'extend', seconds: 4 });
  const id = madeFrom(db, longer);
  assert.deepEqual(again(db, id), longer);
  db.prepare("UPDATE proposals SET seconds = 60 WHERE mode = 'extend'").run();
  assert.equal(again(db, id).seconds, 6, 'more than can be added: the usual');
  // Not served just now: there is no price, so bot.mjs says "not available right now".
  const { [VIDEO_EDIT]: gone, ...rest } = OFFER;
  assert.ok(gone);
  const s = again(db, id, { offer: rest });
  assert.equal(s.mode, 'extend');
  assert.throws(() => quoteSpec(rest[s.model], s, MARGIN_E6), PriceUnavailable);
  // Switched off by the admin: no card at all, whatever is on sale.
  assert.equal(again(db, id, { settings: { ...SETTINGS, videoEditModel: '' } }), null);
});

test('items are per chat: the same message id in two chats is two items', () => {
  const db = freshDb({ chats: [7, 8] });
  addItem(db, { chatId: 7, messageId: 55 });
  addItem(db, { chatId: 8, messageId: 55 });
  assert.equal(db.prepare('SELECT COUNT(*) n FROM items WHERE tg_message_id = 55').get().n, 2);
  assert.throws(() => addItem(db, { chatId: 7, messageId: 55 }), /UNIQUE/);
  assert.equal(item(db, 1).chat_id, 7);
});
