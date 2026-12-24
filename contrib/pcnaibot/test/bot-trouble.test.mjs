// What the user reads when something is in the way: Telegram does not take a message, the chosen model does not respond
// while the free one may not answer, the day's gifts are gone, more was asked for than one card can hold. Nobody waits
// for something that will not come. Each scene is a running bot (bot-world.mjs).

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { kvSetJson } from '../lib/db.mjs';
import { DEFAULT_SETTINGS } from '../lib/settings.mjs';
import { JPEG, mp4, user } from './fixtures.mjs';
import { APPLE, buttonsOf, FORWARDED, GOT_CLIP, GOT_PHOTO, FREE, OPUS, OPUS_COST, OPUS_USAGE, OWNER, PDF, picturesIn, pieceOf, proposes, says, scene, sentTo, SKIP, sleep, START, textOf } from './bot-world.mjs';

const set = (over) => (db) => kvSetJson(db, 'studio:settings', { ...DEFAULT_SETTINGS, ...over });
const isCard = (m) => buttonsOf(m).some((b) => /^sc:/.test(b.callback_data ?? ''));
const LOST = textOf('chat.paid_lost', { model: 'Claude Opus 5.6' });
// The only money of this user is the welcome gift.
const onlyGift = (db) => {
  db.prepare('DELETE FROM ledger WHERE chat_id = 7').run();
  db.prepare("INSERT INTO ledger (chat_id, delta_micro_usd, kind, idem_key, note, created_at) VALUES (7, ?, 'gift', 'welcome:7', 'x', 1)").run(START);
};

describe('bot.mjs, when something is in the way', { ...SKIP, concurrency: 4 }, () => {
  it('a short answer and a card that got lost on the way come once more; the answer is paid once', async (t) => {
    const s = await scene(t);
    s.choose(OPUS);
    let lost = 0;
    s.refuses = (text) => text.startsWith('Opus heard: How far') && lost++ === 0 && 'lost';
    await s.hears(7, 'Opus heard: How far', s.write(7, 'How far is the moon?'));
    await s.settled();
    assert.deepEqual([lost, user(s.db)], [2, { b: START - OPUS_COST, r: 0 }]);

    s.reply = () => proposes(APPLE, 'Here is the card.', OPUS_USAGE);
    let cards = 0;
    s.refuses = (text, m) => isCard(m) && cards++ === 0 && 'lost';
    const card = await s.gets(7, 'A red apple', s.write(7, 'A red apple, please'));
    await s.settled();
    assert.deepEqual([cards, s.cards().map((c) => [c.state, c.message_id])], [2, [['open', card.id]]]);
  });

  it('an answer Telegram does not take at all: that is said, and nothing is charged', async (t) => {
    const s = await scene(t);
    s.choose(OPUS);
    s.refuses = (text) => text.startsWith('Opus heard') && 'something it does not like';
    const from = s.write(7, 'How far is the moon?');
    await s.hears(7, LOST, from);
    await s.settled();
    assert.deepEqual([s.heard(7, from), user(s.db)], [[LOST], { b: START, r: 0 }]);
  });

  it('the chosen model does not respond and the free one has done enough for today: try it again, not "come back tomorrow"', async (t) => {
    const s = await scene(t, { before: (db) => { set({ chatDailyBudget: 0 })(db); onlyGift(db); } });
    s.choose(OPUS);
    s.reply = (b) => (b.model === OPUS ? { http: 503, json: { type: 'error', error: { type: 'overloaded_error', message: 'overloaded' } } } : null);
    const from = s.write(7, 'What is the capital of France?');
    await s.hears(7, LOST, from);
    s.reply = null;
    await s.hears(7, 'Opus heard: Try again', s.write(7, 'Try again'));
    await s.settled();
    assert.deepEqual([s.heard(7, from).length, s.asked.map((b) => b.model), user(s.db)], [2, [OPUS, OPUS], { b: START - OPUS_COST, r: 0 }]);
    // "Again" needs the question.
    assert.equal(s.historyOf(s.chatOf(7))[0], 'What is the capital of France?');
  });

  it('files in an album sent on together: that they cannot be opened is said once, also when the album begins with a picture', async (t) => {
    const s = await scene(t);
    const picture = { document: { file_id: 'SCAN', mime_type: 'image/png' } };
    const file = textOf('msg.photos_only');
    for (const sentOn of [FORWARDED, {}]) {
      for (const [name, ...album] of [['a', picture, PDF], ['b', PDF, picture], ['c', PDF, PDF]]) {
        const from = s.said.length;
        for (const what of album) s.write(7, null, { ...what, media_group_id: name + Object.keys(sentOn).length, ...sentOn });
        await s.hears(7, file, from);
        await sleep(300);
        const heard = s.heard(7, from);
        assert.deepEqual([heard.at(-1), heard.length], [file, name === 'c' ? 1 : 2], name);
        if (name !== 'c') assert.ok(heard[0].includes(GOT_PHOTO), heard[0]);
      }
    }
    assert.equal(s.asked.length, 0);
  });

  it('a file that cannot be opened stays in the chat: "What does it say?" comes next', async (t) => {
    const s = await scene(t);
    const NOTE = '(The user sent something that cannot be opened here, such as a file. You have not seen it.)';
    const file = textOf('msg.photos_only');
    // The very first thing in a chat.
    await s.hears(7, file, s.write(7, null, PDF));
    await s.hears(7, 'Copilot heard: What does it say?', s.write(7, 'What does it say?'));
    // Later on, with words, alone and in an album.
    await s.hears(7, file, s.write(7, null, { ...PDF, caption: 'Sum it up,\nin Armenian' }));
    const from = s.write(7, null, { ...PDF, media_group_id: 'two', caption: 'Compare them' });
    s.write(7, null, { ...PDF, media_group_id: 'two' });
    await s.hears(7, file, from);
    await s.hears(7, 'Copilot heard: Here is the text', s.write(7, 'Here is the text'));
    assert.equal(sentTo(s.asked[0]), `${NOTE}\n\nWhat does it say?`);
    const { messages } = s.asked[1];
    assert.deepEqual(messages.map((m) => m.role), ['user', 'assistant', 'user']);
    assert.ok(messages[1].content.endsWith([
      `${NOTE}\n(The user wrote this with it: "Sum it up, in Armenian")`, `${NOTE}\n(The user wrote this with it: "Compare them")`].join('\n\n')), messages[1].content);
    assert.equal(s.asked.length, 2);
    // The chat is called after their first words, not after the file.
    assert.ok(buttonsOf(await s.gets(7, 'My chats', s.write(7, '/chats'))).some((b) => b.text.includes('What does it say?')));
  });

  it('an album of photos, clips and files is one question about all of it', async (t) => {
    const s = await scene(t);
    for (const [id, bytes] of Object.entries({ A: JPEG, B: JPEG, V: mp4(5), LONG: mp4(20) })) s.files.set(id, bytes);
    const [A, B] = ['A', 'B'].map((file_id) => ({ photo: [{ file_id }] }));
    const [V, LONG] = ['V', 'LONG'].map((file_id) => ({ video: { file_id } }));
    const album = (name, ...what) => what.map((x) => s.write(7, null, { ...x, media_group_id: name }))[0];

    await s.hears(7, 'Copilot heard: Which is the best?', album('g1', { ...A, caption: 'Which is the best?' }, V, B));
    assert.equal(sentTo(s.asked[0]), '(Attached: #1, #2.)\n(The user sent photos: #1, #2.)\n(The user sent a video: #3, 5 s.)\nWhich is the best?');
    assert.equal(picturesIn(s.asked[0]).length, 2);

    // Something in it cannot be opened: the model is asked about the rest, and knows.
    const [SHORTER, FILE] = [textOf('msg.video_bad', { max: 15, mb: 20 }), textOf('msg.photos_only')];
    for (const [name, closed, note, told] of [['g2', LONG, 'a video that could not be opened', SHORTER], ['g3', PDF, 'something that cannot be opened here', FILE]]) {
      const from = album(name, closed, { ...A, caption: 'Compare them' });
      await s.hears(7, 'Copilot heard: Compare them', from);
      assert.equal(s.heard(7, from)[0], told);
      assert.ok(sentTo(s.asked.at(-1)).split('\n')[1].startsWith(`(The user sent ${note}`), sentTo(s.asked.at(-1)));
      assert.equal(picturesIn(s.asked.at(-1)).length, 1);
    }
    // Nothing in it can be: the words are about that, so no model is asked.
    const asked = s.asked.length;
    let from = album('g4', { ...LONG, caption: 'Make it night' }, LONG);
    await s.hears(7, SHORTER, from);
    // Four clips take one place in the chat's queue, not four.
    from = album('g5', V, V, V, V);
    await s.wait(() => s.heard(7, from).length === 4, () => JSON.stringify(s.heard(7, from)));
    assert.ok(s.heard(7, from).every((x) => x.includes(GOT_CLIP)), JSON.stringify(s.heard(7, from)));
    assert.deepEqual([s.asked.length, s.heard(7).filter((x) => x === SHORTER).length], [asked, 2]);
  });

  it('a recording in which nothing is said does not silence what was sent on with it', async (t) => {
    const s = await scene(t);
    s.speech = () => ({ text: '', duration: 2 });
    s.files.set('VOICE', Buffer.from(`OggS${'x'.repeat(2000)}`));
    const voice = { voice: { file_id: 'VOICE', duration: 2, mime_type: 'audio/ogg', file_size: 2004 } };
    let from = s.write(7, 'What do they want?');
    s.write(7, 'Are you coming on Friday?', FORWARDED);
    s.write(7, null, { ...voice, ...FORWARDED });
    await s.hears(7, 'Copilot heard: What do they want?', from);
    assert.ok(s.heard(7, from)[0].includes(textOf('voice.nothing')), s.heard(7, from)[0]);
    assert.match(sentTo(s.asked[0]), /^\(The user sent a recording that could not be written down: .*\)\n.*\n> Are you coming on Friday\?\n\nWhat do they want\?$/);
    // Alone there is nothing to answer.
    from = s.write(7, null, voice);
    await s.hears(7, textOf('voice.nothing'), from);
    await s.hears(7, 'Copilot heard: Hello', s.write(7, 'Hello'));
    assert.equal(s.asked.length, 2);
  });

  it('a reply to a clip that cannot be opened: the model knows that it has not seen it', async (t) => {
    const s = await scene(t);
    s.files.set('LONG', mp4(20));
    const words = { reply_to_message: { message_id: 500, date: 1, chat: { id: 7, type: 'private' }, from: { id: 7 }, video: { file_id: 'LONG' } } };
    const NOTE = '(The user is replying to a video that could not be opened: you have not seen it.)';
    await s.hears(7, 'Copilot heard: Make it night', s.write(7, 'Make it night', words));
    kvSetJson(s.db, 'studio:settings', { ...DEFAULT_SETTINGS, videoEditModel: '' });
    await s.hears(7, 'Copilot heard: And now?', s.write(7, 'And now?', words));
    assert.deepEqual(s.asked.map(sentTo), [`${NOTE}\nMake it night`, `${NOTE}\nAnd now?`]);
  });

  it('a picture file too big to be looked at: the free model says so, and nobody pays for that', async (t) => {
    const s = await scene(t);
    s.choose(OPUS);
    s.files.set('BIG', Buffer.concat([JPEG, Buffer.alloc(5 * 1024 * 1024)]));
    const big = { document: { file_id: 'BIG', mime_type: 'image/jpeg' } };
    await s.hears(7, 'Copilot heard: What does it say?', s.write(7, null, { ...big, caption: 'What does it say?' }));
    assert.match(s.asked[0].system, /#1[^\n]*could not be opened|could not be opened[^\n]*#1/);
    // What follows is the chosen model's again.
    await s.hears(7, 'Opus heard: Thank you', s.write(7, 'Thank you'));
    await s.settled();
    assert.deepEqual([s.asked.map((b) => b.model), user(s.db)], [[FREE, OPUS], { b: START - OPUS_COST, r: 0 }]);
    // One of several: the chosen model answers about the others.
    s.files.set('SMALL', JPEG);
    const from = s.write(7, null, { photo: [{ file_id: 'SMALL' }], caption: 'Which is better?', media_group_id: 'G' });
    s.write(7, null, { ...big, media_group_id: 'G' });
    await s.hears(7, 'Opus heard: Which is better?', from);
    await s.settled();
    assert.deepEqual([s.asked.slice(2).map((b) => [b.model, picturesIn(b).length]), user(s.db)], [[[OPUS, 1]], { b: START - 2 * OPUS_COST, r: 0 }]);
  });

  it("the server's own line breaks while a model writes: who asked is told all the same", async (t) => {
    const s = await scene(t, { chats: [7, 8, OWNER] });
    s.choose(OPUS);
    s.reply = () => 'lost';
    const DOWN = textOf('chat.unavailable');
    const tries = {};
    s.refuses = (text, m) => [LOST, DOWN].includes(text) && (tries[m.chat] = (tries[m.chat] ?? 0) + 1) === 1 && 'lost';
    const from = s.write(7, 'How old is Rome?');
    s.write(8, 'How old is Rome?');
    await s.hears(7, LOST, from);
    await s.hears(8, DOWN, from);
    await s.settled();
    assert.deepEqual([tries, s.heard(7, from), s.heard(8, from), user(s.db)], [{ 7: 2, 8: 2 }, [LOST], [DOWN], { b: START, r: 0 }]);
  });

  it('the words above a card do not arrive: that is said, and nothing is charged', async (t) => {
    const s = await scene(t);
    s.choose(OPUS);
    s.reply = () => proposes({ ...APPLE, answer: 'Because of anthocyanins.' }, null, OPUS_USAGE);
    s.refuses = (text) => text.includes('anthocyanins') && 'something it does not like';
    const from = s.write(7, 'Why are apples red? And draw one');
    await s.hears(7, LOST, from);
    await s.settled();
    assert.deepEqual([s.cards().map((c) => c.state), s.heard(7, from).length, user(s.db)], [['open'], 2, { b: START, r: 0 }]);
  });

  it("the day's gifts are used up: the invite does not promise one, and who comes then is told", async (t) => {
    const s = await scene(t, { before: set({ giftUsd: 3, giftDailyCapUsd: 3 }) });
    const shared = async () => {
      const link = buttonsOf(await s.gets(7, 'Invite friends', s.write(7, '/invite'))).find((b) => b.url);
      return new URL(link.url).searchParams.get('text');
    };
    assert.equal(await shared(), textOf('invite.share_text', { gift: '$3' }));
    const [GIFT, NONE] = [pieceOf('en', 'start.gift'), textOf('start.gift_none')];
    const first = await s.hears(21, 'your AI assistant', s.write(21, '/start r7'));
    assert.deepEqual([first.includes(GIFT), first.includes(NONE)], [true, false]);
    assert.equal(await shared(), textOf('invite.share_text_nogift'));
    const second = await s.hears(22, 'your AI assistant', s.write(22, '/start r7'));
    assert.deepEqual([second.includes(GIFT), second.includes(NONE), user(s.db, 22).b], [false, true, 0]);
    const old = await s.hears(22, 'your AI assistant', s.write(22, '/start'));
    assert.equal(old.includes(NONE), false, 'said once');
  });

  it('more than one card can hold: the bot says what is missing, and the model knows it later', async (t) => {
    const s = await scene(t);
    const DOG = { ...APPLE, summary: 'A dog on a lawn' };
    s.reply = () => { const two = proposes(APPLE, 'Here are the two cards.'); two.content.push({ type: 'tool_use', id: 'u2', name: 'propose', input: DOG }); return two; };
    let from = s.write(7, 'Two pictures: an apple and a dog');
    await s.gets(7, 'A red apple', from);
    assert.equal(s.heard(7, from)[0], `Here are the two cards.\n\n${textOf('chat.one_card')}`);
    assert.match((await s.kept(2))[1], /waiting for the user's ✅\.\)\n\(No card was shown for: "A dog on a lawn"\.\)$/);

    // Five wanted, one proposed, and no word from the model: it stands on the card.
    s.reply = () => proposes({ ...APPLE, wanted: 5 });
    assert.ok(isCard(await s.gets(7, textOf('chat.one_card'), s.write(7, 'Five apples'))));

    // The same with a length there is not.
    const long = { kind: 'video', prompt: 'a rocket takes off', summary: 'A rocket takes off', shape: 'wide', seconds: 30 };
    s.reply = () => proposes(long);
    from = s.write(7, 'A video of a rocket, 30 seconds');
    assert.ok((await s.gets(7, 'A rocket takes off', from)).text.includes(textOf('chat.longest_video', { n: 15 })));
    assert.equal(s.said.slice(from).filter((m) => m.chat === 7 && m.method === 'sendMessage').length, 1);
    assert.equal(s.asked.at(-1).model, FREE);
  });
});
