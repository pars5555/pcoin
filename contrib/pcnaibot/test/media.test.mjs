// The builder's catalogue, prices and client (lib/media.mjs).

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

import { Bucket } from '../lib/oonacode.mjs';
import {
  MEDIA_MODELS, mediaOffer, priceFor, usdToMicro, moneyLabel, balanceLabel, priceLabel, maxInputs, videoDurations, extendDurations, clipModes, wholeSeconds,
  pictureSize, shapeParams, mp4Seconds, patientFetch, MediaClient, MediaError, PriceUnavailable,
} from '../lib/media.mjs';
import { creditsToMicroUsd } from '../lib/money.mjs';
import { LISTING, OFFER, LIVE_OFFER, MARGIN_E6, PICTURE, VIDEO, VIDEO_EDIT, PNG, mp4 } from './fixtures.mjs';

test('only what OonaCode is serving is on sale; a picture model needs its making half', () => {
  assert.deepEqual(Object.keys(OFFER).sort(), [PICTURE, VIDEO_EDIT, VIDEO, 'oonacode-qwen', 'qwen-image-3.0-pro'].sort());
  const noEdit = mediaOffer(LISTING.filter((m) => m.id !== 'oonacode-qwen-image-edit-2511'))['oonacode-qwen'];
  assert.ok(noEdit, 'a picture model that cannot change pictures just now still makes them');
  assert.equal(maxInputs(noEdit), 0);
  assert.equal(mediaOffer(LISTING.filter((m) => m.id !== 'oonacode-qwen-image-2512'))['oonacode-qwen'], undefined);
  assert.equal(mediaOffer(LISTING.map((m) => (m.id === VIDEO ? { ...m, available: false } : m)))[VIDEO], undefined);
  assert.deepEqual(mediaOffer(null), {});
  assert.deepEqual([PICTURE, 'qwen-image-3.0-pro', 'oonacode-qwen'].map((id) => maxInputs(OFFER[id])), [5, 3, 3]);
  assert.deepEqual(videoDurations(OFFER[VIDEO]), { min: 1, max: 15 });
  assert.deepEqual(extendDurations(OFFER[VIDEO_EDIT]), { min: 2, max: 10, usual: 6 });
});

const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-12, `${a} is not ${b}`);

test('the exact price of a job, and which model it calls', () => {
  assert.deepEqual(priceFor(OFFER[PICTURE], { kind: 'image' }), { usd: 0.09, apiModel: PICTURE });
  const q = priceFor(OFFER['qwen-image-3.0-pro'], { kind: 'image', inputs: 2 });
  assert.ok(Math.abs(q.usd - (0.048 + 2 * 0.0036)) < 1e-12, 'the 1k tier every size we ask for is in, plus each input image');
  assert.deepEqual(priceFor(OFFER['oonacode-qwen'], { kind: 'image', inputs: 1 }), { usd: 0.2, apiModel: 'oonacode-qwen-image-edit-2511' }, 'changing is another model there');
  const v = priceFor(OFFER[VIDEO], { kind: 'video', seconds: 5, resolution: '720P' });
  assert.equal(v.apiModel, VIDEO);
  assert.ok(Math.abs(v.usd - 0.84) < 1e-12);
  near(priceFor(OFFER[VIDEO], { kind: 'video', seconds: 3, resolution: '480P', fromImage: true }).usd, 3 * 0.084 + 0.012);
  assert.throws(() => priceFor(OFFER[VIDEO], { kind: 'video', seconds: 5, resolution: '4K' }), PriceUnavailable);
  assert.throws(() => priceFor({ ...OFFER[VIDEO], i2v: null }, { kind: 'video', seconds: 5, resolution: '720P', fromImage: true }), PriceUnavailable);
  assert.throws(() => priceFor({ ...OFFER['oonacode-qwen'], edit: null }, { kind: 'image', inputs: 1 }), PriceUnavailable);
  assert.throws(() => priceFor(OFFER[VIDEO], { kind: 'image' }), PriceUnavailable);
  // x3 margin, integer micro-USD, rounded up.
  assert.equal(usdToMicro(0.09, MARGIN_E6), 270000n);
  assert.equal(usdToMicro(0.84, MARGIN_E6), 2520000n);
  assert.equal(moneyLabel(270000n), '$0.27');
  assert.equal(moneyLabel(144000n), '$0.144');
  assert.equal(moneyLabel(100000n), '$0.10');
  assert.equal(moneyLabel(2000000n), '$2.00');
  assert.equal(balanceLabel(172577), '$0.1725', 'a balance is shown to the hundredth of a cent, never rounded up');
  assert.equal(balanceLabel(1830000), '$1.83');
  assert.deepEqual([25_200, 25_201, 270_000, 1].map(priceLabel), ['$0.0252', '$0.0253', '$0.27', '$0.0001'], 'a price is, and never rounded down');
  assert.equal(creditsToMicroUsd(90, MARGIN_E6), 270000n);
  assert.equal(creditsToMicroUsd(51.6, MARGIN_E6), 154800n);
});

test('changing a clip is priced by the clip: making and reading it, or making the new seconds and reading it', () => {
  const o = LIVE_OFFER[VIDEO_EDIT];
  const edit = priceFor(o, { kind: 'video', mode: 'edit', sourceSeconds: 5.04, resolution: '720P' });
  assert.equal(edit.apiModel, VIDEO_EDIT);
  assert.equal(usdToMicro(edit.usd, MARGIN_E6), 144_000n);
  assert.equal(usdToMicro(priceFor(o, { kind: 'video', mode: 'extend', sourceSeconds: 5, seconds: 4, resolution: '720P' }).usd, MARGIN_E6), 118_800n);
  assert.throws(() => priceFor(o, { kind: 'video', mode: 'edit', sourceSeconds: null, resolution: '720P' }), PriceUnavailable);
  assert.throws(() => priceFor(LIVE_OFFER[VIDEO], { kind: 'video', mode: 'edit', sourceSeconds: 5, resolution: '720P' }), PriceUnavailable);
  const { input_video: _, ...pricing } = o.video.pricing;
  assert.throws(() => priceFor({ ...o, video: { ...o.video, pricing } }, { kind: 'video', mode: 'edit', sourceSeconds: 5, resolution: '720P' }), PriceUnavailable, 'an unknown reading price is not free');
});

test('what can be done to a clip of a given length', () => {
  const o = OFFER[VIDEO_EDIT];
  assert.deepEqual(clipModes(o, 5.04), { edit: true, extend: true });
  assert.deepEqual(clipModes(o, 1.5), { edit: true, extend: false });
  assert.deepEqual(clipModes(o, 9.04), { edit: false, extend: true });
  assert.deepEqual(clipModes(o, 15.5), { edit: false, extend: false });
  for (const s of [null, 0, NaN]) assert.deepEqual(clipModes(o, s), { edit: false, extend: false });
  assert.deepEqual(clipModes(undefined, 5), { edit: false, extend: false });
  assert.deepEqual([5, 5.04, 5.3, 0.1].map(wholeSeconds), [5, 5, 6, 1]);
});

test('a clip says how long it is, a picture how big it is; anything else says nothing', () => {
  assert.equal(mp4Seconds(mp4(5.04)), 5.04);
  for (const b of [null, Buffer.alloc(0), PNG, mp4(5).subarray(0, 40), Buffer.alloc(64, 0xff)]) assert.equal(mp4Seconds(b), null);
  const png = Buffer.concat([PNG, Buffer.alloc(40)]);
  png.writeUInt32BE(800, 16);
  png.writeUInt32BE(600, 20);
  assert.deepEqual(pictureSize(png), { w: 800, h: 600 });
  assert.equal(pictureSize(Buffer.alloc(64)), null);
  assert.equal(pictureSize(null), null);
});

// The boxes of an MP4 that say how long it is: for the whole film, and frame by frame for each track.
const box = (name, ...parts) => { const body = Buffer.concat(parts); const h = Buffer.alloc(8); h.writeUInt32BE(8 + body.length); h.write(name, 4, 'latin1'); return Buffer.concat([h, body]); };
const u32 = (...n) => { const b = Buffer.alloc(4 * n.length); n.forEach((v, i) => b.writeUInt32BE(v, 4 * i)); return b; };
const clock = (perSecond, ticks) => Buffer.concat([u32(0, 0, 0, perSecond, ticks), Buffer.alloc(80)]);
const track = (kind, perSecond, ...frames) => box('trak', box('mdia', box('mdhd', clock(perSecond, 0)), box('hdlr', u32(0, 0), Buffer.from(kind), Buffer.alloc(12)),
  box('minf', box('stbl', box('stts', u32(0, frames.length / 2, ...frames))))));
const film = (seconds, ...tracks) => Buffer.concat([box('ftyp', Buffer.from('isom0000')), box('moov', box('mvhd', clock(1000, seconds * 1000)), ...tracks)]);

test('a clip that calls itself shorter than it is counts as long as it is: we are billed for that', () => {
  assert.equal(mp4Seconds(film(2, track('vide', 30, 600, 1))), 20, '600 frames at 30 a second');
  assert.equal(mp4Seconds(film(2, track('vide', 1000, 100, 40, 50, 20))), 5, 'two runs of frames');
  assert.equal(mp4Seconds(film(20, track('vide', 30, 60, 1))), 20, 'the longer of the two');
  assert.equal(mp4Seconds(film(5, track('soun', 48_000, 1000, 48_000), track('vide', 30, 150, 1))), 5, 'sound is not picture');
  assert.equal(mp4Seconds(Buffer.concat([film(5), box('moof', u32(0))])), null, 'a file in fragments says nothing true about the whole');
  // The long form of the header, with 64-bit times.
  const long = Buffer.concat([u32(0x01000000, 0, 0, 0, 0, 1000, 0, 5040), Buffer.alloc(80)]);
  assert.equal(mp4Seconds(box('moov', box('mvhd', long))), 5.04);
});

test('a shape is said the way each model takes it', () => {
  const grok = MEDIA_MODELS[PICTURE];
  const qwen = MEDIA_MODELS['qwen-image-3.0-pro'];
  assert.deepEqual(shapeParams(grok, 'tall'), { size: '1.5k', quality: 'medium', aspect_ratio: '9:16' });
  assert.equal(shapeParams(grok, 'same').aspect_ratio, 'auto');
  assert.deepEqual(shapeParams(qwen, 'wide'), { size: '1536x1024' });
  assert.deepEqual(shapeParams(qwen, 'same', { w: 2000, h: 1000 }), { size: '1776x880' });
  assert.deepEqual(shapeParams(qwen, 'same', null), { size: '1024x1024' }, 'a size that cannot be read is a square');
});

test('the client classifies an answer the way every other gateway call does', async () => {
  const answer = (status, json) => async () => new Response(JSON.stringify(json), { status, headers: { 'content-type': 'application/json' } });
  const refused = new MediaClient('https://api.example', 'k', { fetchImpl: answer(400, { type: 'error', error: { type: 'invalid_request_error', message: 'DataInspectionFailed' } }) });
  await assert.rejects(refused.generateImage({ model: 'm', prompt: 'p', params: { size: '1024x1024' } }), (e) => e instanceof MediaError && e.bucket === Bucket.PERMANENT && /DataInspectionFailed/.test(e.message));

  const html502 = new MediaClient('https://api.example', 'k', { fetchImpl: async () => new Response('<html>502</html>', { status: 502, headers: { 'content-type': 'text/html' } }) });
  await assert.rejects(html502.generateImage({ model: 'm', prompt: 'p' }), (e) => e.bucket === Bucket.UNKNOWN);

  const dropped = new MediaClient('https://api.example', 'k', { fetchImpl: async () => { throw new TypeError('fetch failed'); } });
  await assert.rejects(dropped.generateImage({ model: 'm', prompt: 'p' }), (e) => e.bucket === Bucket.UNKNOWN);

  const refusedConn = new MediaClient('https://api.example', 'k', { fetchImpl: async () => { const e = new TypeError('fetch failed'); e.cause = { code: 'ECONNREFUSED' }; throw e; } });
  await assert.rejects(refusedConn.generateImage({ model: 'm', prompt: 'p' }), (e) => e.bucket === Bucket.PERMANENT);

  let sent = null;
  const ok = new MediaClient('https://api.example', 'k', { fetchImpl: async (url, init) => { sent = JSON.parse(init.body); return new Response('{"data":[]}', { status: 200, headers: { 'content-type': 'application/json' } }); } });
  await ok.generateImage({ model: 'qwen-image-3.0-pro', prompt: 'p', params: { size: '1024x1024' }, images: ['data:image/png;base64,AA=='] });
  assert.deepEqual(sent, { model: 'qwen-image-3.0-pro', prompt: 'p', n: 1, size: '1024x1024', image: ['data:image/png;base64,AA=='] });
  // A change says nothing about length, shape or size: the service refuses any of them.
  await ok.changeVideo({ model: VIDEO_EDIT, mode: 'edit', prompt: 'p', video: 'https://x.example/v.mp4', duration: 5 });
  assert.deepEqual(sent, { model: VIDEO_EDIT, mode: 'edit', prompt: 'p', video: 'https://x.example/v.mp4' });
  await ok.changeVideo({ model: VIDEO_EDIT, mode: 'extend', prompt: 'p', video: 'https://x.example/v.mp4', duration: 4 });
  assert.equal(sent.duration, 4);
});

test('a picture that takes minutes is waited for, and a line that breaks is not "it did not run"', async (t) => {
  // Node's own fetch gives up after 300 s of silence, so pictures go through one that does not.
  const got = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      got.push({ method: req.method, path: req.url, key: req.headers['x-api-key'], body: body && JSON.parse(body) });
      const { prompt } = got.at(-1).body || {};
      if (prompt === 'silence') return;
      if (prompt === 'broken') { res.destroy(); return; }
      res.writeHead(prompt === 'busy' ? 503 : 200, { 'content-type': 'application/json', ...(prompt === 'busy' ? { 'x-oonacode-refusal': 'media_busy' } : {}) });
      res.end(JSON.stringify(prompt === 'busy' ? { type: 'error', error: { type: 'overloaded_error', message: 'busy' } } : { data: [{ url: 'https://x.example/ա.png' }] }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const real = globalThis.fetch;
  globalThis.fetch = () => assert.fail('Node\'s own fetch was used');
  const client = new MediaClient(base, 'the-key');
  globalThis.fetch = real;
  const draw = (prompt) => client.generateImage({ model: 'm', prompt });

  assert.deepEqual(await draw('a fox'), { data: [{ url: 'https://x.example/ա.png' }] });
  assert.deepEqual(got[0], { method: 'POST', path: '/v1/images/generations', key: 'the-key', body: { model: 'm', prompt: 'a fox', n: 1 } });
  await assert.rejects(draw('busy'), (e) => e.status === 503 && e.refusal === 'media_busy' && e.bucket !== Bucket.UNKNOWN);
  await assert.rejects(draw('broken'), (e) => e instanceof MediaError && e.bucket === Bucket.UNKNOWN);

  // It waits until it is told to stop.
  const stop = new AbortController();
  const waiting = patientFetch(`${base}/x`, { method: 'POST', body: '{"prompt":"silence"}', signal: stop.signal });
  while (got.at(-1).body?.prompt !== 'silence') await new Promise((r) => setTimeout(r, 5));
  stop.abort();
  await assert.rejects(waiting, (e) => e instanceof TypeError && e.cause?.name === 'AbortError');

  // Nobody there: the picture was surely not made.
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  await assert.rejects(draw('a fox'), (e) => e.bucket === Bucket.PERMANENT && /could not connect: ECONNREFUSED/.test(e.message));
});

// A service on this PC that writes down what reaches it, byte for byte.
async function recorder(t, answer) {
  const got = [];
  const server = createServer((req, res) => {
    const parts = [];
    req.on('data', (c) => parts.push(c));
    req.on('end', () => {
      got.push({ method: req.method, path: req.url, key: req.headers['x-api-key'], type: req.headers['content-type'], body: Buffer.concat(parts) });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { got, client: new MediaClient(`http://127.0.0.1:${server.address().port}`, 'the-key') };
}

test('a recording reaches the speech service whole, in a form that names the model and asks for JSON', async (t) => {
  const { got, client } = await recorder(t, { text: 'Draw me a fox', usage: { seconds: 3 } });
  // Bytes that are not text, and the beginning of a boundary.
  const sound = Buffer.concat([Buffer.from('OggS'), Buffer.from([0x00, 0xff, 0xfe, 0x80]), Buffer.from('\r\n--')]);
  assert.deepEqual(await client.transcribe({ bytes: sound, name: 'voice.mp3', type: 'audio/mpeg' }), { text: 'Draw me a fox', seconds: 3 });
  const [{ type, body, ...rest }] = got;
  assert.deepEqual(rest, { method: 'POST', path: '/v1/audio/transcriptions', key: 'the-key' });
  // Only fetch knows the boundary, so the header must be its own: with one set by hand nobody can read the form.
  assert.match(type, /^multipart\/form-data; boundary=/);
  const form = await new Response(body, { headers: { 'content-type': type } }).formData();
  assert.deepEqual([...form.keys()].sort(), ['file', 'model', 'response_format']);
  assert.deepEqual([form.get('model'), form.get('response_format')], ['grok-voice-transcribe-2.0', 'json']);
  const file = form.get('file');
  assert.deepEqual([file.name, file.type], ['voice.mp3', 'audio/mpeg']);
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), sound);
});

test('everything but a recording is still sent as JSON', async (t) => {
  const { got, client } = await recorder(t, { id: 'v1' });
  await client.generateImage({ model: 'm', prompt: 'a picture' });
  await client.createVideo({ model: 'm', prompt: 'a clip', resolution: '720P', duration: 5 });
  await client.changeVideo({ model: 'm', mode: 'edit', prompt: 'a change', video: 'https://x.example/v.mp4' });
  assert.deepEqual(got.map((r) => [r.type, JSON.parse(r.body).prompt]), ['a picture', 'a clip', 'a change'].map((p) => ['application/json', p]));
});

test('what was said, without the space around it, and how long the service says it was, or null', async () => {
  const hear = (json) => new MediaClient('https://api.example', 'k', { fetchImpl: async () => new Response(JSON.stringify(json), { headers: { 'content-type': 'application/json' } }) })
    .transcribe({ bytes: Buffer.from('OggS'), name: 'voice.ogg', type: 'audio/ogg' });
  assert.deepEqual(await hear({ text: ' Բարև, ինչպե՞ս ես։\n', usage: { seconds: 2.4 } }), { text: 'Բարև, ինչպե՞ս ես։', seconds: 2.4 });
  for (const usage of [undefined, null, {}, { seconds: 0 }, { seconds: -1 }, { seconds: 'some' }]) {
    assert.deepEqual(await hear({ text: 'Hi', usage }), { text: 'Hi', seconds: null }, JSON.stringify(usage));
  }
  for (const text of [undefined, null, 5, '  ']) assert.equal((await hear({ text })).text, '', 'no words');
});

test('a refusal is shown to the user without the addresses it quotes', () => {
  assert.equal(new MediaError(Bucket.PERMANENT, 'cannot read https://docs.pc.am/clip/abc.mp4?x=1 (HTTP 404)').message, 'cannot read (address) (HTTP 404)');
});
