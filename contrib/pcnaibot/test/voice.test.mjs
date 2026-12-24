// Voice messages (lib/voice.mjs): which messages are a recording, what was said in it, and how much is listened to.
//
// Pinned: what is too long, too big or over the day's limit is never fetched; an hour a day is for one person and a
// hundred for everybody, counted as the speech service counted them; what could not be listened to just now counts
// nothing. The service costs us money and users nothing, so these limits are all that bounds it.

import test from 'node:test';
import assert from 'node:assert/strict';

import { recordingOf, listen, speechHealth, VOICE_MAX_MINUTES, VOICE_MAX_MB, USER_DAY_SEC, ALL_DAY_SEC } from '../lib/voice.mjs';
import { MediaClient } from '../lib/media.mjs';
import { TelegramClient } from '../lib/telegram.mjs';
import { kvGetJson } from '../lib/db.mjs';
import { freshDb } from './fixtures.mjs';

const NOON = Date.UTC(2026, 11, 24, 12);
const LONGEST = VOICE_MAX_MINUTES * 60;
const BIGGEST = VOICE_MAX_MB * 1024 * 1024;
const SOUND = Buffer.from('OggS, somebody speaking');
const FOX = { text: 'Draw me a fox' };

// Telegram and the speech service, and what each was asked for. A test changes what they answer.
function ears(over = {}) {
  const e = {
    db: freshDb(),
    files: [],
    sounds: [],
    file: { ok: true, buffer: SOUND },
    said: { ...FOX, seconds: 10 },
    tg: { downloadFile: async (id) => { e.files.push(id); return e.file; } },
    media: { transcribe: async (req) => { e.sounds.push(req); return typeof e.said === 'function' ? e.said() : e.said; } },
    hear: (rec = {}, { chatId = 7, now = NOON } = {}) =>
      listen(e, chatId, { fileId: 'VOICE', bytes: 20_000, seconds: 10, type: 'audio/ogg', spoken: true, ...rec }, { now }),
    // Today's seconds: { total, by: { <chat>: seconds } }, or null while nothing was counted.
    counted: () => kvGetJson(e.db, 'voice:day'),
    ...over,
  };
  return e;
}
// The real clients, with the answers of the other side scripted.
const telegram = (getFile, download = () => new Response(SOUND)) =>
  new TelegramClient('1:test', { fetchImpl: async (url) => (url.endsWith('/getFile') ? new Response(JSON.stringify(getFile)) : download()) });
const service = (answer) => new MediaClient('https://api.example', 'k', { fetchImpl: async () => answer() });
const refusal = (status, type = 'invalid_request_error') => () =>
  new Response(JSON.stringify({ type: 'error', error: { type, message: 'no' } }), { status, headers: { 'content-type': 'application/json' } });

// ---- which messages are a recording ----------------------------------------------------------------

test('a voice message, an audio file and a sound sent as a file are recordings; only in the first the sender speaks', () => {
  assert.deepEqual(recordingOf({ voice: { file_id: 'V', duration: 7, mime_type: 'audio/ogg', file_size: 31_000 } }),
    { fileId: 'V', bytes: 31_000, seconds: 7, type: 'audio/ogg', spoken: true });
  assert.deepEqual(recordingOf({ audio: { file_id: 'A', duration: 63, mime_type: 'audio/mpeg', file_size: 900_000, title: 'Memo' }, caption: 'What does she say?' }),
    { fileId: 'A', bytes: 900_000, seconds: 63, type: 'audio/mpeg', spoken: false });
  // Telegram does not say how long a file is.
  assert.deepEqual(recordingOf({ document: { file_id: 'D', mime_type: 'audio/x-wav', file_size: 64_000, file_name: 'memo.wav' } }),
    { fileId: 'D', bytes: 64_000, seconds: 0, type: 'audio/x-wav', spoken: false });
  // Type, length and size are optional in Telegram's messages.
  assert.deepEqual(recordingOf({ voice: { file_id: 'V' } }), { fileId: 'V', bytes: 0, seconds: 0, type: 'audio/ogg', spoken: true });
});

test('a PDF, a picture, a clip and a plain text are not recordings', () => {
  for (const msg of [
    { document: { file_id: 'D', mime_type: 'application/pdf' } }, { document: { file_id: 'D' } }, { document: { file_id: 'D', mime_type: 'image/png' } },
    { photo: [{ file_id: 'P' }] }, { video: { file_id: 'C', duration: 5, mime_type: 'video/mp4' } }, { text: 'Draw me a fox' }, { voice: {} },
  ]) assert.equal(recordingOf(msg), null, JSON.stringify(msg));
});

// ---- what was said ---------------------------------------------------------------------------------

test('what was said comes back as text', async () => {
  const e = ears();
  assert.deepEqual(await e.hear(), FOX);
  assert.deepEqual(e.files, ['VOICE']);
  assert.deepEqual(e.sounds, [{ bytes: SOUND, name: 'voice.ogg', type: 'audio/ogg' }]);
});

test('the file handed to the service is named after the kind of sound it is', async () => {
  const e = ears();
  for (const [type, name] of [
    ['audio/ogg', 'voice.ogg'], ['audio/opus', 'voice.opus'], ['audio/mpeg', 'voice.mp3'], ['audio/mp4', 'voice.m4a'], ['audio/x-m4a', 'voice.m4a'],
    ['audio/aac', 'voice.aac'], ['audio/x-wav', 'voice.wav'], ['audio/flac', 'voice.flac'], ['audio/webm', 'voice.webm'],
  ]) {
    await e.hear({ type });
    assert.deepEqual([e.sounds.at(-1).name, e.sounds.at(-1).type], [name, type]);
  }
});

test('no words in it, or not a sound the service can read: "nothing"', async () => {
  assert.deepEqual(await ears({ said: { text: '', seconds: 10 } }).hear(), { problem: 'nothing' });
  for (const status of [400, 415, 422]) {
    assert.deepEqual(await ears({ media: service(refusal(status)) }).hear(), { problem: 'nothing' }, `HTTP ${status}`);
  }
});

// ---- too long, too big -----------------------------------------------------------------------------

test('a recording that is too long or too big is refused without fetching it; one right at the limit is heard', async () => {
  const e = ears();
  assert.deepEqual(await e.hear({ seconds: LONGEST + 1 }), { problem: 'long' });
  assert.deepEqual(await e.hear({ bytes: BIGGEST + 1 }), { problem: 'long' });
  assert.deepEqual(e.files, []);
  assert.deepEqual(await e.hear({ seconds: LONGEST, bytes: BIGGEST }), FOX);
});

test('a recording Telegram only now says is too big is "long" too, and the service is not asked', async () => {
  for (const [name, tg] of [
    ['Telegram hands over nothing that big', telegram({ ok: false, error_code: 400, description: 'Bad Request: file is too big' })],
    ['its size comes with the address', telegram({ ok: true, result: { file_path: 'voice/1.oga', file_size: BIGGEST + 1 } })],
    ['its size is seen when it is here', telegram({ ok: true, result: { file_path: 'voice/1.oga' } }, () => new Response(Buffer.alloc(BIGGEST + 1)))],
  ]) {
    const e = ears({ tg });
    assert.deepEqual(await e.hear({ bytes: 0 }), { problem: 'long' }, name);
    assert.deepEqual(e.sounds, [], name);
  }
});

// ---- could not be listened to just now -------------------------------------------------------------

test('a failed download or a service in trouble is "lost", and counts nothing: the user sends it again', async () => {
  const here = { ok: true, result: { file_path: 'voice/1.oga', file_size: SOUND.length } };
  const broken = () => { throw new TypeError('fetch failed'); };
  for (const [name, over] of [
    ['Telegram does not have it', { tg: telegram({ ok: false, error_code: 400, description: 'Bad Request: wrong file_id or the file is temporarily unavailable' }) }],
    ['the download is refused', { tg: telegram(here, () => new Response('', { status: 404 })) }],
    ['the download breaks off', { tg: telegram(here, broken) }],
    ['the service has an error', { media: service(refusal(500, 'api_error')) }],
    ['the service is busy', { media: service(refusal(503, 'overloaded_error')) }],
    ['the service is not there', { media: service(() => new Response('<html>Bad gateway</html>', { status: 502, headers: { 'content-type': 'text/html' } })) }],
    ['the line to the service breaks', { media: service(broken) }],
  ]) {
    const e = ears(over);
    assert.deepEqual(await e.hear(), { problem: 'lost' }, name);
    assert.equal(e.counted(), null, name);
  }
});

test('a service that does not answer for a minute is not waited for any longer: "lost", and nothing counted', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const silent = (url, { signal }) => new Promise((resolve, reject) => { signal.addEventListener('abort', () => reject(signal.reason)); });
  const e = ears({ media: new MediaClient('https://api.example', 'k', { fetchImpl: silent }) });
  const waiting = e.hear();
  await new Promise(setImmediate);
  t.mock.timers.tick(60_000);
  assert.deepEqual(await Promise.race([waiting, new Promise((resolve) => { setImmediate(resolve, 'still waiting'); })]), { problem: 'lost' });
  assert.equal(e.counted(), null);
});

// ---- how much is listened to -----------------------------------------------------------------------

test('a person is heard for an hour a day, and a new day (UTC) begins at zero', async () => {
  const e = ears({ said: { ...FOX, seconds: LONGEST } });
  const anHour = async (now) => {
    for (let s = 0; s < USER_DAY_SEC; s += LONGEST) assert.deepEqual(await e.hear({ seconds: LONGEST }, { now }), FOX, `${s} s before it`);
  };
  await anHour(NOON);
  const fetched = e.files.length;
  const midnight = Date.UTC(2026, 11, 25);
  assert.deepEqual(await e.hear({ seconds: 1 }, { now: midnight - 1 }), { problem: 'limit' });
  assert.equal(e.files.length, fetched, 'not even fetched');
  assert.deepEqual(await e.hear({ seconds: 1 }, { chatId: 8 }), FOX, 'somebody else is still heard');
  await anHour(midnight);
});

test('everybody together is heard for a hundred hours a day, also those who said nothing yet', async () => {
  // One recording the service counted as nearly all of it stands for a day of many people.
  const e = ears({ said: { ...FOX, seconds: ALL_DAY_SEC - 10 } });
  await e.hear({}, { chatId: 8 });
  e.said = { ...FOX, seconds: 10 };
  assert.deepEqual(await e.hear({ seconds: 11 }), { problem: 'limit' });
  assert.deepEqual(e.files, ['VOICE'], 'not even fetched');
  assert.deepEqual(await e.hear({ seconds: 10 }), FOX, 'the last ten seconds');
  assert.deepEqual(await e.hear({ seconds: 1 }, { chatId: 9 }), { problem: 'limit' });
  assert.deepEqual(await e.hear({ seconds: 1 }, { chatId: 9, now: NOON + 86400e3 }), FOX, 'the next day');
});

test('what counts is the length the service measured, a begun second as a whole one, or Telegram\'s when it names none', async () => {
  const e = ears();
  const after = async (telegramSays, serviceSays, text = 'x') => {
    e.said = { text, seconds: serviceSays };
    await e.hear({ seconds: telegramSays });
    return e.counted().by[7];
  };
  assert.equal(await after(10, 12), 12);
  assert.equal(await after(10, 2.4), 12 + 3);
  assert.equal(await after(10, null), 15 + 10);
  assert.equal(await after(10, 5, ''), 25 + 5, 'silence was listened to as well');
  assert.equal(e.counted().total, 30);
});

test('two recordings at the same time are both counted, of two people and of one', async () => {
  for (const [other, by] of [[8, { 7: 20, 8: 30 }], [7, { 7: 50 }]]) {
    const answers = [];
    const e = ears({ said: () => new Promise((resolve) => { answers.push(resolve); }) });
    const both = [e.hear({ seconds: 20 }), e.hear({ seconds: 30 }, { chatId: other })];
    while (answers.length < 2) await new Promise(setImmediate);
    // The one that came second is written down first.
    answers[1]({ text: 'second', seconds: 30 });
    answers[0]({ text: 'first', seconds: 20 });
    assert.deepEqual(await Promise.all(both), [{ text: 'first' }, { text: 'second' }]);
    assert.deepEqual([e.counted().total, e.counted().by], [50, by]);
  }
});

test('a recording that began before midnight does not undo what was counted after it', async () => {
  const answers = [];
  const e = ears({ said: () => new Promise((resolve) => { answers.push(resolve); }) });
  const midnight = Date.UTC(2026, 11, 25);
  const both = [e.hear({ seconds: 20 }, { now: midnight - 1000 }), e.hear({ seconds: 30 }, { chatId: 8, now: midnight + 1000 })];
  while (answers.length < 2) await new Promise(setImmediate);
  answers[1]({ text: 'after', seconds: 30 });
  await both[1];
  answers[0]({ text: 'before', seconds: 20 });
  await both[0];
  assert.deepEqual(e.counted(), { day: '2026-12-25', total: 50, by: { 7: 20, 8: 30 } });
});

test('a sound whose length nobody names is counted by its size', async () => {
  const e = ears({ file: { ok: true, buffer: Buffer.alloc(40_000) }, said: { ...FOX, seconds: null } });
  assert.deepEqual(await e.hear({ seconds: 0 }), FOX);
  assert.equal(e.counted().total, 10);
});

test('a file does not say how long it is: one that turns out to be a lecture is not answered, but counted', async () => {
  const file = { seconds: 0, bytes: 9_000_000, spoken: false };
  const e = ears({ said: { text: 'word '.repeat(9000), seconds: 11_400 } });
  assert.deepEqual(await e.hear(file), { problem: 'long' });
  assert.equal(e.counted().by[7], 11_400, 'the service was paid for it');
  assert.deepEqual(await e.hear(file), { problem: 'limit' }, 'and that is enough for one day');

  // Five minutes are never cut by a second ...
  assert.deepEqual(await ears({ said: { ...FOX, seconds: LONGEST + 0.6 } }).hear({ seconds: LONGEST }), FOX);
  // ... and a size alone proves nothing: a WAV of four minutes is as big as an hour of speech.
  assert.deepEqual(await ears({ said: { ...FOX, seconds: 0 }, file: { ok: true, buffer: Buffer.alloc(4_000_000) } }).hear(file), FOX);
});

test('a service that fails again and again is noticed; an answer of any kind ends the count', async () => {
  await ears().hear();
  assert.deepEqual(speechHealth(), { failures: 0, since: null, why: null, worked: true });
  const gone = ears({ media: service(refusal(404, 'not_found_error')) });
  await gone.hear();
  await gone.hear({}, { chatId: 8, now: NOON + 60_000 });
  assert.deepEqual([speechHealth().failures, speechHealth().since], [2, NOON / 1000]);
  assert.match(speechHealth().why, /no/);
  await ears({ tg: telegram({ ok: false, error_code: 400, description: 'Bad Request' }) }).hear();
  assert.equal(speechHealth().failures, 2, 'a download that fails is not the service');
  await ears({ media: service(refusal(422)) }).hear();
  assert.equal(speechHealth().failures, 0);
});
