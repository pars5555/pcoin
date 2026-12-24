// Orders that failed: what is reported to the owner (lib/failures.mjs), and what the customer reads.

import test from 'node:test';
import assert from 'node:assert/strict';

import { failedOrders, isOutage, isFiltered } from '../lib/failures.mjs';
import { nowSec } from '../lib/db.mjs';
import { Bucket } from '../lib/oonacode.mjs';
import { MediaError } from '../lib/media.mjs';
import { quoteSpec, createProposal, beginJob, runImageJob, startVideoJob } from '../lib/jobs.mjs';
import { MARGIN_E6, OFFER, freshDb, user, fakeTg, fakeMedia, imageSpec, videoSpec } from './fixtures.mjs';

const NO_KEY = "no operator key can serve 'grok-imagine-video-1.5-lite' right now — try again later";
const begin = (db, spec) => {
  const p = createProposal(db, 7, spec, quoteSpec(OFFER[spec.model], spec, MARGIN_E6)).proposal;
  const b = beginJob(db, { chatId: 7, proposalId: p.id, offer: OFFER, marginE6: MARGIN_E6 });
  assert.equal(b.ok, true, 'the order was accepted');
  return b;
};
const deps = (db, media) => ({ db, tg: fakeTg(), media, marginE6: MARGIN_E6, note: () => undefined });

test('nothing failed: an empty list, not a missing one', () => {
  assert.deepEqual(failedOrders(freshDb(), nowSec()), { count: 0, ids: [], last: null });
});

test('a video the provider cannot make: reported, released, and the customer reads "busy", not "refused"', async () => {
  const db = freshDb({ balanceMicro: 5_000_000 });
  const b = begin(db, videoSpec());
  const text = await startVideoJob(deps(db, fakeMedia({ video: new MediaError(Bucket.PERMANENT, NO_KEY, { status: 400 }) })), b);
  assert.match(text, /busy right now/);
  assert.doesNotMatch(text, /operator key/);
  assert.equal(user(db).r, 0);
  const f = failedOrders(db, nowSec());
  assert.equal(f.count, 1);
  assert.deepEqual(f.ids, [b.jobId]);
  assert.match(f.last, /^a video with \S+: no operator key/);
});

test('a content filter that said no is not a fault, and the customer still reads why', async () => {
  const db = freshDb();
  const b = begin(db, imageSpec());
  const text = await runImageJob(deps(db, fakeMedia({ image: new MediaError(Bucket.PERMANENT, 'DataInspectionFailed: input', { status: 400 }) })), b);
  assert.match(text, /refused this request/);
  assert.equal(failedOrders(db, nowSec()).count, 0);
});

test('a lost connection is reported; it leaves the list after a day', async () => {
  const db = freshDb();
  const b = begin(db, imageSpec());
  await runImageJob(deps(db, fakeMedia({ image: new MediaError(Bucket.UNKNOWN, 'no answer within 300 s') })), b);
  assert.equal(failedOrders(db, nowSec()).count, 1);
  assert.equal(failedOrders(db, nowSec() + 86401).count, 0);
});

test('a made item that could not be sent is not counted twice: the owner hears of it elsewhere', async () => {
  const db = freshDb();
  const b = begin(db, imageSpec());
  await runImageJob(deps(db, fakeMedia({ image: new MediaError(Bucket.PERMANENT, 'x', { status: 400 }) })), b);
  db.prepare('UPDATE media_jobs SET item_id = 1').run();
  assert.equal(failedOrders(db, nowSec()).count, 0);
});

test('which words mean what', () => {
  for (const m of [NO_KEY, 'overloaded_error', 'Service temporarily unavailable', 'could not connect: ECONNREFUSED']) assert.equal(isOutage(m), true, m);
  for (const m of ['invalid size', 'DataInspectionFailed: try again later', undefined]) assert.equal(isOutage(m), false, String(m));
  assert.equal(isFiltered('Output blocked by content policy'), true);
  assert.equal(isFiltered("invalid content-type 'image/heic'"), false);
});
