// Several messages that are one thought, messages that come while an answer is being written, and what is not a
// text at all: who gets an answer to what, and in which order. Each scene is a running bot (bot-world.mjs); the
// rule of what belongs together is in lib/gather.mjs.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { kvGetJson, kvSetJson, nowSec } from '../lib/db.mjs';
import { DEFAULT_SETTINGS } from '../lib/settings.mjs';
import { addItem, JPEG, LISTING, mp4, user } from './fixtures.mjs';
import { CLOSED, FORWARDED, FREE, GOT_PHOTO, hold, idIn, inOrder, OPUS, OPUS_COST, OWNER, PDF, picturesIn, piece, scene, sentTo, SKIP, sleep, START, textOf, wordsIn } from './bot-world.mjs';

const SENT_ON = '(The user forwarded this message; somebody else wrote it:)';
// A picture like no other one, and a message with it.
const pictureOf = (name) => Buffer.concat([JPEG, Buffer.from(name)]);
const photo = (s, name, over = {}) => { s.files.set(name, pictureOf(name)); return { photo: [{ file_id: 'small' }, { file_id: name }], ...over }; };

describe('bot.mjs, what is answered together', { ...SKIP, concurrency: 4 }, () => {
  it('a comment and the message it is about: one answer to both, at one price', async (t) => {
    const s = await scene(t);
    s.choose(OPUS);
    const from = s.write(7, 'Is this true?');             // Telegram sends the comment first
    s.write(7, 'The earth is flat.\n\nShare this!', FORWARDED);
    await s.hears(7, 'Opus heard: Is this true?', from);
    await s.settled();
    const both = `${SENT_ON}\n> The earth is flat.\n> \n> Share this!\n\nIs this true?`;
    assert.deepEqual(s.asked.map(sentTo), [both]);
    assert.equal((await s.kept(2))[0], both);
    assert.equal(s.heard(7, from).length, 1, JSON.stringify(s.heard(7, from)));
    assert.deepEqual(user(s.db), { b: START - OPUS_COST, r: 0 });
  });

  it('several messages sent on at once: one answer that knows them all', async (t) => {
    const s = await scene(t);
    const from = s.said.length;
    for (const text of ['Dinner on Friday?', 'I can only come\nafter eight.', 'Then Saturday.']) s.write(7, text, FORWARDED);
    await s.hears(7, 'Copilot heard', from);
    await s.hears(7, 'Copilot heard: Hello', s.write(7, 'Hello'));
    assert.equal(s.heard(7, from).length, 2, JSON.stringify(s.heard(7, from)));
    inOrder(sentTo(s.asked[0]), ['(The user forwarded', '> Dinner on Friday?', '> I can only come\n> after eight.', '> Then Saturday.']);
  });

  it('a message sent on without a word of their own is answered too', async (t) => {
    const s = await scene(t);
    await s.hears(7, 'Copilot heard', s.write(7, 'Meeting moved to 10:00', FORWARDED));
    assert.deepEqual(s.asked.map(sentTo), [`${SENT_ON}\n> Meeting moved to 10:00`]);
  });

  it("a comment on somebody else's photo: the photo, its words and the comment go together", async (t) => {
    const s = await scene(t);
    const from = s.write(7, 'What breed is it?');
    s.write(7, null, photo(s, 'DOG', { caption: 'Look at my new dog', ...FORWARDED }));
    await s.hears(7, 'Copilot heard: What breed is it?', from);
    assert.equal(s.asked.length, 1);
    assert.deepEqual(picturesIn(s.asked[0]), [pictureOf('DOG')]);
    assert.ok(sentTo(s.asked[0]).split('\n').includes('> Look at my new dog'), sentTo(s.asked[0]));
  });

  it("somebody's post with a clip that is too long, or with a file: its words are read, and the model knows what it has not seen", async (t) => {
    const s = await scene(t);
    s.files.set('LONG', mp4(20));
    const LONG = { video: { file_id: 'LONG' } };
    for (const [what, unseen] of [[LONG, /^\(The user sent a video that could not be opened: .*\)$/], [PDF, /^\(The user sent something that cannot be opened here, .*\)$/]]) {
      const from = s.write(7, 'Is this true?');
      s.write(7, null, { ...what, caption: 'The bridge has fallen', ...FORWARDED });
      await s.hears(7, 'Copilot heard: Is this true?', from);
      const [first, ...rest] = sentTo(s.asked.at(-1)).split('\n');
      assert.match(first, unseen);
      assert.deepEqual(rest, [SENT_ON, '> The bridge has fallen', '', 'Is this true?']);
    }
    // The words under a clip of their own are about the clip, also when it does not load.
    const from = s.write(7, null, { ...LONG, caption: 'Make it night' });
    s.write(7, null, { video: { file_id: 'GONE' }, caption: 'Make it night' });
    await s.hears(7, 'Copilot heard: Hello', s.write(7, 'Hello'));
    assert.deepEqual(s.heard(7, from), [textOf('msg.video_bad', { max: 15, mb: 20 }), textOf('msg.error'), 'Copilot heard: Hello']);
    assert.equal(s.asked.length, 3);
  });

  it('a comment on something without words that cannot be opened: that is said once, no model is asked, nothing is charged', async (t) => {
    const s = await scene(t);
    s.choose(OPUS);
    const [FILES, CLIPS] = [textOf('msg.photos_only'), textOf('msg.video_off')];
    // A comment, what is sent on with it, and what is said.
    const sendsOn = async (told, comment, ...sent) => {
      const from = s.said.length;
      if (comment) s.write(7, comment);
      for (const what of sent) s.write(7, null, { ...what, ...FORWARDED });
      await s.hears(7, told, from);
    };
    for (const what of CLOSED) await sendsOn(FILES, 'What does it say?', what);
    await sendsOn(FILES, null, ...[1, 2, 3].map(() => ({ ...PDF, media_group_id: 'files' })));
    kvSetJson(s.db, 'studio:settings', { ...DEFAULT_SETTINGS, videoEditModel: '' });
    await sendsOn(CLIPS, 'What happens here?', { video: { file_id: 'CLIP' } });
    await s.hears(7, 'Opus heard: Hello', s.write(7, 'Hello'));
    await s.settled();
    assert.deepEqual(s.heard(7).slice(0, -1), [...CLOSED.map(() => FILES), FILES, CLIPS]);
    assert.deepEqual([s.asked.length, user(s.db)], [1, { b: START - OPUS_COST, r: 0 }]);
  });

  it('what they send on from a chat of their own they wrote themselves', async (t) => {
    const s = await scene(t);
    await s.hears(7, 'Copilot heard', s.write(7, 'Draw a cat with a hat', { forward_origin: { type: 'user', date: 1, sender_user: { id: 7, is_bot: false } } }));
    assert.deepEqual(s.asked.map(sentTo), ['(The user forwarded this message, which they wrote themselves:)\n> Draw a cat with a hat']);
  });

  it('a long text that Telegram cut into parts is one text again', async (t) => {
    const s = await scene(t, { chats: [7, 8, OWNER] });
    for (const [chat, sizes] of [[7, [4096, 4096, 800]], [8, [4096, 4096, 4096, 3000]]]) {
      const parts = sizes.map((n, i) => piece(`part${i + 1}`, n));
      const [from] = parts.map((text) => s.write(chat, text));
      await s.hears(chat, 'Copilot heard: part', from);
      assert.equal(sentTo(s.asked.at(-1)), parts.join('\n'));
      assert.equal((await s.kept(2, chat))[0], parts.join('\n'));
      assert.equal(s.heard(chat, from).length, 1);
    }
    assert.equal(s.asked.length, 2);
  });

  it('a long Russian text in two parts does not turn the menus of an Armenian; its last line alone would', async (t) => {
    const s = await scene(t, { chats: [7, 8, OWNER], before: (db) => db.prepare("UPDATE users SET lang = 'hy'").run() });
    const END = 'Подписи сторон и печать.';
    const from = s.write(7, 'Договор аренды квартиры. '.repeat(170).slice(0, 4096));
    s.write(7, END);
    await s.hears(7, `Copilot heard: ${END}`, from);
    await s.hears(8, `Copilot heard: ${END}`, s.write(8, END));
    assert.deepEqual([s.asked.length, s.langOf(7), s.langOf(8)], [2, 'hy', 'ru']);
  });

  it('more than can be read at once: that is said once, and no model is asked', async (t) => {
    const s = await scene(t, { chats: [7, 8, OWNER] });
    const from = s.said.length;
    for (const name of ['one', 'two', 'three', 'four', 'five']) s.write(7, piece(name, 4096));
    await s.hears(7, 'That is a long message', from);
    await s.hears(7, 'Copilot heard: Hello', s.write(7, 'Hello'));
    assert.equal(s.heard(7, from).length, 2, JSON.stringify(s.heard(7, from).map((x) => x.slice(0, 80))));
    // One message is too long by itself where the owner allows less.
    kvSetJson(s.db, 'studio:settings', { ...DEFAULT_SETTINGS, chatMaxChars: 1000 });
    await s.hears(8, 'please keep it under 1', s.write(8, piece('long', 1500)));
    assert.deepEqual(s.asked.map(wordsIn), ['Hello']);
  });

  it('two short messages in a row are two questions, answered in their order', async (t) => {
    const s = await scene(t);
    const from = s.write(7, 'My name is Anna');
    s.write(7, 'What is my name?');
    await s.hears(7, 'Copilot heard: What is my name?', from);
    assert.deepEqual(s.heard(7, from), ['Copilot heard: My name is Anna', 'Copilot heard: What is my name?']);
    assert.deepEqual(s.asked[1].messages.map((m) => m.content), ['My name is Anna', 'Copilot heard: My name is Anna', 'What is my name?']);
  });

  it('an album stays by itself, whatever stands before and after it', async (t) => {
    const s = await scene(t);
    const album = (group, words) => [1, 2].map((n) => s.write(7, null, photo(s, `${group}${n}`, { media_group_id: group, ...(n === 1 ? { caption: words } : {}) })));
    const LONG = piece('text', 2500);                     // long enough to have a next part
    let from = s.write(7, LONG);
    album('A', 'Which of them is older?');
    await s.hears(7, 'Copilot heard: Which of them is older?', from);
    [from] = album('B', 'And of these?');
    s.write(7, 'How much is two plus two?');
    await s.hears(7, 'Copilot heard: How much is two plus two?', from);
    assert.deepEqual(s.asked.map(wordsIn), [LONG, 'Which of them is older?', 'And of these?', 'How much is two plus two?']);
    assert.deepEqual([1, 2].map((i) => picturesIn(s.asked[i])), [['A1', 'A2'].map(pictureOf), ['B1', 'B2'].map(pictureOf)]);
  });

  it('an album is one question also while the price list is slow to come', async (t) => {
    const s = await scene(t, { conf: { MEDIA_FRESH_WAIT_MS: 1500 } });
    await s.hears(7, 'Copilot heard: Hello', s.write(7, 'Hello'));
    // What was read then is old now, and nobody answers.
    kvSetJson(s.db, 'media:listing', { ...kvGetJson(s.db, 'media:listing'), at: nowSec() - 3600 });
    const slow = hold();
    let read = 0;
    s.listing = async () => { read++; await slow.until; return LISTING; };
    const from = s.said.length;
    for (const n of [1, 2, 3]) s.write(7, null, photo(s, `P${n}`, { media_group_id: 'g', ...(n === 1 ? { caption: 'Compare them' } : {}) }));
    await s.hears(7, 'Copilot heard: Compare them', from);
    slow.open();
    await s.hears(7, 'Copilot heard: Thank you', s.write(7, 'Thank you'));
    assert.deepEqual([read, s.asked.map(wordsIn)], [1, ['Hello', 'Compare them', 'Thank you']]);
    assert.deepEqual(picturesIn(s.asked[1]), ['P1', 'P2', 'P3'].map(pictureOf));
  });

  it('the fourth one waiting is not taken, and that is said once for everything that belongs together', async (t) => {
    const s = await scene(t);
    const slow = hold();
    s.reply = async (b) => { if (wordsIn(b) === 'One') await slow.until; return null; };
    const busy = () => s.heard(7).filter((x) => x.includes('so I have not taken this one'));
    const from = s.write(7, 'One');
    await s.askedFor(1);
    for (const text of ['Two', 'Three']) s.write(7, text);
    await sleep(1200);                                    // or what follows would belong to "Three"
    for (const text of ['Look', 'at', 'this']) s.write(7, text, FORWARDED);
    await s.wait(() => busy().length === 1, () => `said ${busy().length} times`);
    for (const n of [1, 2, 3]) s.write(7, null, photo(s, `P${n}`, { media_group_id: 'g', ...(n === 1 ? { caption: 'Compare these' } : {}) }));
    await s.wait(() => busy().length === 2, () => `said ${busy().length} times`);
    slow.open();
    await s.hears(7, 'Copilot heard: Three', from);
    assert.equal(busy().length, 2, 'once for the messages sent on, once for the album');
    assert.deepEqual(s.asked.map(wordsIn), ['One', 'Two', 'Three']);
  });

  it('the bot ends while it answers several at once: that is said once, nothing is charged, and it goes on', async (t) => {
    const s = await scene(t);
    s.choose(OPUS);
    s.reply = () => new Promise(() => {});                // never
    s.write(7, 'Is this true?');
    s.write(7, 'The moon is made of cheese', FORWARDED);
    await s.askedFor(1);
    assert.ok(user(s.db).r > 0, 'the money for it is held');
    await s.kill();

    const next = await scene(t, { db: s.db });
    await next.hears(7, 'Opus heard: Hello', next.write(7, 'Hello'));
    await next.settled();
    assert.deepEqual(next.heard(7).map((x) => x.split('\n')[0]), [textOf('turn.lost'), 'Opus heard: Hello']);
    assert.deepEqual(user(s.db), { b: START - OPUS_COST, r: 0 });
  });
});

describe('bot.mjs, photos, stickers and replies', { ...SKIP, concurrency: 4 }, () => {
  it('a photo that comes while an answer is being written: taken at once, and remembered after that answer', async (t) => {
    const s = await scene(t);
    const slow = hold();
    s.reply = async (b) => { if (wordsIn(b) === 'Tell me a story') await slow.until; return null; };
    const from = s.write(7, 'Tell me a story');
    await s.askedFor(1);
    const id = idIn(await s.hears(7, GOT_PHOTO, s.write(7, null, photo(s, 'BOAT'))));
    slow.open();
    await s.hears(7, 'Copilot heard: Tell me a story', from);
    assert.deepEqual(await s.kept(3), ['Tell me a story', 'Copilot heard: Tell me a story', `(The user sent photo #${id} without a caption.)`]);
    await s.hears(7, 'Copilot heard: make it blue', s.write(7, 'make it blue'));
    assert.deepEqual(picturesIn(s.asked[1]), [pictureOf('BOAT')]);
  });

  it('a question that waits behind an answer is about the photo sent just before it, not about an older one', async (t) => {
    const s = await scene(t);
    await s.hears(7, 'Copilot heard: What is this?', s.write(7, null, photo(s, 'OLD', { caption: 'What is this?' })));
    const slow = hold();
    s.reply = async (b) => { if (wordsIn(b) === 'Tell me more') await slow.until; return null; };
    const from = s.write(7, 'Tell me more');
    await s.askedFor(2);
    await s.hears(7, GOT_PHOTO, s.write(7, null, photo(s, 'NEW')));
    s.write(7, 'And what is this one?');
    await sleep(800);                                     // it is waiting now
    slow.open();
    await s.hears(7, 'Copilot heard: And what is this one?', from);
    assert.deepEqual(picturesIn(s.asked[2]), [pictureOf('NEW')]);
  });

  it('a sticker is answered as the feeling it shows, by the free model, and is no picture of theirs', async (t) => {
    const s = await scene(t);
    s.choose(OPUS);
    await s.hears(7, 'Copilot heard: 😂', s.write(7, null, { sticker: { file_id: 'STICKER', emoji: '😂' } }));
    await s.settled();
    assert.deepEqual([s.asked[0].model, sentTo(s.asked[0]), picturesIn(s.asked[0])], [FREE, '(The user sent a sticker.)\n😂', []]);
    assert.equal(s.db.prepare('SELECT COUNT(*) n FROM items').get().n, 0);
    assert.deepEqual(user(s.db), { b: START, r: 0 });
  });

  it('words that reply to a sticker do mean it: it is one of their pictures from then on', async (t) => {
    const s = await scene(t);
    const WEBP = Buffer.concat([Buffer.from('RIFF\x20\x00\x00\x00WEBPVP8L', 'latin1'), Buffer.alloc(24)]);
    s.files.set('STICKER', WEBP);
    const sticker = { message_id: 600, chat: { id: 7 }, from: { id: 7 }, sticker: { file_id: 'STICKER', emoji: '😂' } };
    await s.hears(7, 'Copilot heard: make this a poster', s.write(7, 'make this a poster', { reply_to_message: sticker }));
    const item = s.db.prepare('SELECT id FROM items WHERE chat_id = 7 AND tg_message_id = 600').get();
    assert.ok(item, 'it has a number');
    assert.ok(sentTo(s.asked[0]).includes(`#${item.id}`), sentTo(s.asked[0]));
    assert.deepEqual(picturesIn(s.asked[0]), [WEBP]);
  });

  // Their words, with what they reply to; what the model was asked then.
  const asks = async (s, words, over) => { await s.hears(7, `Copilot heard: ${words}`, s.write(7, words, over)); return s.asked.at(-1); };
  // A reply to a text of ours, as Telegram shows it: without the markup.
  const replies = (s, told, words) => asks(s, words, { reply_to_message: { message_id: 4000, chat: { id: 7 }, from: { id: 1, is_bot: true }, text: told.replace(/<[^>]+>/g, '') } });

  it('a reply to "#3 and #5 are ready" is about those two', async (t) => {
    const s = await scene(t, { chats: [7, 8, OWNER] });
    for (const name of ['1', '2', '3', '4', '5', '6']) { s.files.set(name, pictureOf(name)); addItem(s.db, { chatId: name === '4' ? 8 : 7, fileId: name }); }
    let body = await replies(s, '#3 and #5 are ready.', 'Put them together');
    for (const part of ['(The user is replying to #3, #5.)', '"#3 and #5 are ready."']) assert.ok(sentTo(body).includes(part), sentTo(body));
    assert.deepEqual(picturesIn(body), ['3', '5'].map(pictureOf));
    // A number that is not theirs, or nobody's, is only a word in it.
    body = await replies(s, 'You have #4, #2 and #77.', 'Make it brighter');
    assert.ok(sentTo(body).includes('(The user is replying to #2.)'), sentTo(body));
    assert.deepEqual(picturesIn(body), [pictureOf('2')]);
    body = await replies(s, '#1, #2, #3, #5 and #6 are ready.', 'Put them together');
    assert.ok(sentTo(body).includes('(The user is replying to #1, #2, #3, #5.)'), `at most four: ${sentTo(body)}`);
  });

  it('a reply to a file: theirs nobody has read, ours is code out of an answer', async (t) => {
    const s = await scene(t);
    const UNREAD = '(The user is replying to something that cannot be opened here, such as a file. You have not seen it.)';
    const PY = { document: { file_id: 'F1', file_name: 'app.py', mime_type: 'text/plain' } };
    for (const [from, file, notes] of [
      [{ id: 7 }, PDF, UNREAD],
      [{ id: 7 }, { ...PDF, caption: 'My contract' }, `${UNREAD}\n(The user is replying to their own message: "My contract")`],
      [{ id: 1, is_bot: true }, PY, '(The user is replying to the file "app.py": code from an earlier answer of yours.)'],
    ]) assert.equal(sentTo(await asks(s, 'Make it shorter', { reply_to_message: { message_id: 500, chat: { id: 7 }, from, ...file } })), `${notes}\nMake it shorter`);
  });

  it('a reply to what was said about a photo is about that photo, although a newer one came since', async (t) => {
    const s = await scene(t);
    const got = await s.hears(7, GOT_PHOTO, s.write(7, null, photo(s, 'FIRST')));
    await s.hears(7, GOT_PHOTO, s.write(7, null, photo(s, 'SECOND')));
    assert.deepEqual(picturesIn(await replies(s, got, 'What is in the background?')), [pictureOf('FIRST')]);
  });

  it('a reply says whose words it is about: a message of another chat, a part of what stood under a photo, one they forwarded', async (t) => {
    const s = await scene(t);
    let body = await asks(s, 'What does it mean?', { external_reply: { origin: { type: 'channel' }, message_id: 9 }, quote: { text: 'Rent goes up in May.' } });
    assert.equal(sentTo(body), '(The user is replying to a message in another chat: "Rent goes up in May.")\nWhat does it mean?');

    body = await asks(s, 'Is it true?', { reply_to_message: { message_id: 501, chat: { id: 7 }, from: { id: 7 }, text: 'The earth is flat.', ...FORWARDED } });
    assert.equal(sentTo(body), '(The user is replying to a message they forwarded, which is somebody else\'s: "The earth is flat.")\nIs it true?');

    const house = photo(s, 'HOUSE', { message_id: 500, caption: 'Our house in the hills, built in 1950' });
    await s.hears(7, 'Copilot heard: Our house', s.write(7, null, house));
    body = await asks(s, 'Is that old?', { reply_to_message: { chat: { id: 7 }, from: { id: 7 }, ...house }, quote: { text: 'built in 1950' } });
    assert.ok(sentTo(body).endsWith('\n(The user is replying to their own message: "built in 1950")\nIs that old?'), sentTo(body));
    assert.deepEqual(picturesIn(body), [pictureOf('HOUSE')]);
  });
});
