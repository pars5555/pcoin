// Speaking instead of writing, from the recording to the answer, in the running bot (bot-world.mjs). What a
// recording may be, and how the hours are counted, is tested in voice.test.mjs.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { kvGetJson, kvSetJson } from '../lib/db.mjs';
import { user } from './fixtures.mjs';
import { FORWARDED, FREE, hold, inOrder, ASTRA, ASTRA_COST, OWNER, scene, sentTo, SKIP, sleep, START, textOf, wordsIn } from './bot-world.mjs';

const SPOKEN = '(The user spoke this; a speech recogniser wrote it down, so a word may be wrong.)';
const RECORDING = '(The user sent a recording, written down by a speech recogniser:)';
const SOUND = Buffer.from('OggS and then some sound');

const hears = (s, text) => { s.speech = () => ({ text, usage: { seconds: 4 } }); };
// A voice message of four seconds from `chat`; `over` for what is different. Returns where to listen from.
const speaks = (s, { chat = 7, voice = {}, ...over } = {}) => {
  s.files.set('VOICE', SOUND);
  return s.write(chat, null, { voice: { file_id: 'VOICE', duration: 4, mime_type: 'audio/ogg', file_size: SOUND.length, ...voice }, ...over });
};

describe('bot.mjs, voice messages', { ...SKIP, concurrency: 4 }, () => {
  it('what they say is written down, shown under the recording, and answered as if they had typed it', async (t) => {
    const s = await scene(t);
    hears(s, 'Is <b> a tag & why?');
    const from = speaks(s, { message_id: 500 });
    await s.hears(7, 'Copilot heard: Is', from);

    assert.equal(s.listened.length, 1);
    const { file, ...fields } = s.listened[0];
    assert.deepEqual(fields, { model: 'grok-voice-transcribe-2.0', response_format: 'json' });
    assert.deepEqual([file.name, file.type, file.bytes], ['voice.ogg', 'audio/ogg', SOUND]);

    const [echo, , ...more] = s.said.slice(from);
    assert.deepEqual([echo.text, echo.replyTo], ['🎤 <i>Is &lt;b&gt; a tag &amp; why?</i>', 500]);
    assert.deepEqual(more, [], 'the echo and the answer, nothing else');
    assert.equal(sentTo(s.asked[0]), `${SPOKEN}\nIs <b> a tag & why?`);
    assert.equal((await s.kept(2))[0], `${SPOKEN}\nIs <b> a tag & why?`);
    assert.deepEqual(user(s.db), { b: START, r: 0 });
  });

  it('a voice message with words under it is one question, and costs one answer', async (t) => {
    const s = await scene(t);
    s.choose(ASTRA);
    hears(s, 'It is about the red bicycle.');
    const from = speaks(s, { caption: 'Write an advert for this' });
    await s.hears(7, 'Astra heard', from);
    await s.settled();
    assert.equal(s.asked.length, 1);
    inOrder(sentTo(s.asked[0]), [SPOKEN]);
    for (const words of ['It is about the red bicycle.', 'Write an advert for this']) assert.ok(sentTo(s.asked[0]).split('\n').includes(words), sentTo(s.asked[0]));
    assert.deepEqual(user(s.db), { b: START - ASTRA_COST, r: 0 });
  });

  it('a recording that cannot be used: one short message says why, no model is asked, nothing is charged', async (t) => {
    const s = await scene(t, { chats: [7, 8, OWNER] });
    s.choose(ASTRA);
    const words = () => ({ text: 'Never mind', usage: { seconds: 4 } });
    const first = s.said.length;
    const cases = [
      ['six minutes', { duration: 360 }, words, 'long'],
      ['11 MB', { file_size: 11 * 1024 * 1024 }, words, 'long'],
      ['silence', {}, () => ({ text: ' ', usage: { seconds: 4 } }), 'nothing'],
      ['not a sound', {}, () => ({ http: 422, json: { error: { message: 'cannot be decoded' } } }), 'nothing'],
      ['the recogniser is down', {}, () => null, 'lost'],
      ['the file is gone', { file_id: 'GONE' }, words, 'lost'],
    ];
    for (const [what, voice, speech, said] of cases) {
      s.speech = speech;
      const from = speaks(s, { voice });
      const [text] = await s.wait(() => s.heard(7, from).length && s.heard(7, from), () => `${what}: nothing was said`);
      assert.equal(text, textOf(`voice.${said}`, { min: 5, mb: 10 }), what);
    }
    // An hour a day for each: this one has a second left, the other one has not said anything yet.
    s.speech = words;
    kvSetJson(s.db, 'voice:day', { day: new Date().toISOString().slice(0, 10), total: 3599, by: { 7: 3599 } });
    await s.hears(7, textOf('voice.limit'), speaks(s));
    await s.hears(8, 'Copilot heard: Never mind', speaks(s, { chat: 8 }));

    assert.equal(s.heard(7, first).length, cases.length + 1, JSON.stringify(s.heard(7, first)));
    assert.deepEqual(s.asked.map((b) => b.model), [FREE], 'only the other one was answered');
    assert.deepEqual(user(s.db), { b: START, r: 0 });
  });

  it("somebody else's voice message is quoted, with the comment on it, and does not turn the menus", async (t) => {
    const s = await scene(t, { chats: [7, 8, 9, 10, OWNER] });
    const RUSSIAN = 'Привет, как у тебя дела?\nПозвони мне вечером.';
    const QUOTED = `${RECORDING}\n> Привет, как у тебя дела?\n> Позвони мне вечером.`;
    hears(s, RUSSIAN);
    let from = speaks(s, { ...FORWARDED, message_id: 500 });
    const echo = await s.gets(7, 'Позвони мне вечером.', from);
    assert.deepEqual([echo.text.startsWith('🎤 <i>Привет'), echo.replyTo], [true, 500]);
    await s.hears(7, 'Copilot heard', from);
    assert.equal(sentTo(s.asked[0]), QUOTED);

    // The comment is typed first, and Telegram sends the two one after the other.
    from = s.write(8, 'What does he want?');
    speaks(s, { chat: 8, ...FORWARDED });
    await s.hears(8, 'Copilot heard: What does he want?', from);
    assert.equal(s.asked.length, 2, 'one question, not two');
    assert.equal(sentTo(s.asked[1]), `${QUOTED}\n\nWhat does he want?`);
    assert.deepEqual([s.langOf(7), s.langOf(8)], ['en', 'en']);

    // Their own voice does, also when it is sent on from a chat of their own.
    for (const [chat, over] of [[9, {}], [10, { forward_origin: { type: 'user', date: 1, sender_user: { id: 10 } } }]]) {
      await s.hears(chat, 'Copilot heard', speaks(s, { chat, ...over }));
      assert.deepEqual([sentTo(s.asked.at(-1)), s.langOf(chat)], [`${SPOKEN}\n${RUSSIAN}`, 'ru']);
    }
  });

  it('an audio file is a recording of somebody, and the words under it are what to do with it', async (t) => {
    const s = await scene(t);
    hears(s, 'Good evening, dear listeners.');
    s.files.set('SONG', SOUND);
    // Sent as music, and sent as a file.
    for (const sent of [{ audio: { file_id: 'SONG', duration: 4, mime_type: 'audio/mpeg', file_size: SOUND.length } }, { document: { file_id: 'SONG', mime_type: 'audio/mpeg', file_size: SOUND.length } }]) {
      const from = s.write(7, null, { ...sent, caption: 'Translate it into German' });
      await s.hears(7, '🎤 <i>Good evening, dear listeners.</i>', from);
      await s.hears(7, 'Copilot heard: Translate it into German', from);
      assert.equal(sentTo(s.asked.at(-1)), `${RECORDING}\n> Good evening, dear listeners.\n\nTranslate it into German`);
      assert.equal(s.listened.at(-1).file.name, 'voice.mp3');
    }
  });

  it('a sound file that turns out to be a whole lecture is too long, and no model is asked', async (t) => {
    const s = await scene(t);
    s.speech = () => ({ text: 'Dear students', usage: { seconds: 400 } });
    s.files.set('LECTURE', SOUND);
    const from = s.write(7, null, { document: { file_id: 'LECTURE', mime_type: 'audio/mpeg', file_size: SOUND.length }, caption: 'Sum it up' });
    await s.hears(7, 'Copilot heard: Hello', s.write(7, 'Hello'));
    assert.deepEqual(s.heard(7, from), [textOf('voice.long', { min: 5, mb: 10 }), 'Copilot heard: Hello']);
    assert.deepEqual([s.listened.length, s.asked.length], [1, 1]);
    assert.equal(kvGetJson(s.db, 'voice:day').by[7], 400, 'it was listened to, and counts for the day');
  });

  it('nothing could be listened to three times in a row: the heartbeat says so until it works again', async (t) => {
    const s = await scene(t);
    const shows = (n) => s.wait(() => s.heartbeat()?.speech?.failures === n, () => `not ${n} failures: ${JSON.stringify(s.heartbeat())}`);
    s.speech = () => null;
    for (let i = 0; i < 3; i++) await s.hears(7, textOf('voice.lost'), speaks(s));
    await shows(3);
    hears(s, 'Hello');
    await s.hears(7, 'Copilot heard', speaks(s));
    await shows(0);
  });

  it('a reply to a voice message is about what was said in it', async (t) => {
    const s = await scene(t);
    hears(s, 'The key is under the mat.');
    for (const [id, over, whose] of [[500, {}, 'their own recording'], [501, FORWARDED, "a recording they forwarded, which is somebody else's"]]) {
      const from = speaks(s, { message_id: id, ...over });
      await s.hears(7, 'Copilot heard', from);
      const reply_to_message = { message_id: id, chat: { id: 7 }, from: { id: 7 }, voice: { file_id: 'VOICE', duration: 4 }, ...over };
      await s.hears(7, 'Copilot heard: Translate it', s.write(7, 'Translate it', { reply_to_message }));
      assert.equal(sentTo(s.asked.at(-1)), `(The user is replying to ${whose}: "The key is under the mat.")\nTranslate it`);
    }
  });

  it('somebody new begins with a voice message: first who we are, then what was heard, then the answer', async (t) => {
    const s = await scene(t);
    hears(s, 'Who are you?');
    const from = speaks(s, { chat: 55 });
    await s.hears(55, 'Copilot heard: Who are you?', from);
    inOrder(s.heard(55, from).join('\n'), ['I am your AI assistant', 'Choose your language', '🎤 <i>Who are you?</i>', 'Copilot heard: Who are you?']);
    assert.equal(s.asked.length, 1);
  });

  it('what is typed right after a voice message is answered after it', async (t) => {
    const s = await scene(t);
    const slow = hold();
    s.speech = async () => { await slow.until; return { text: 'Spoken first', usage: { seconds: 4 } }; };
    const from = speaks(s);
    await s.wait(() => s.listened.length, () => 'nobody listened');
    s.write(7, 'Typed second');
    await sleep(800);                                     // long enough for it to overtake
    slow.open();
    await s.hears(7, 'Copilot heard: Typed second', from);
    assert.deepEqual(s.asked.map(wordsIn), ['Spoken first', 'Typed second']);
  });
});
