// What people really do with the bot, each scene in a process and a world of its own (bot-world.mjs): they start
// another chat while an answer is being written, send five messages at once, paste a text in another language,
// send a PDF, answer an old message, write to support. Every scene here went wrong before 2026-12-24. The rules
// are tested one by one next door; an ordinary conversation is in bot-process.test.mjs, voice messages are in
// bot-voice, what a tap does in bot-buttons, messages that belong together in bot-messages, and how an answer
// arrives in bot-answers.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { kvGetJson, kvSetJson } from '../lib/db.mjs';
import { reconcile } from '../lib/deposits.mjs';
import { DEFAULT_SETTINGS } from '../lib/settings.mjs';
import { DICTS } from '../lib/i18n.mjs';
import { addItem, JPEG, mp4, user } from './fixtures.mjs';
import { APPLE, CLOSED, GOT_CLIP, hold, idIn, OPUS, OPUS_COST, OPUS_USAGE, OWNER, proposes, says, scene, sentTo, SKIP, START, wordsIn } from './bot-world.mjs';

describe('bot.mjs, what people do with it', { ...SKIP, concurrency: 3 }, () => {
  it('a new chat while the first answer is being written: both stay, each with its own words', async (t) => {
    const s = await scene(t);
    const slow = hold();
    s.reply = async (b) => { if (wordsIn(b) === 'First') await slow.until; return null; };
    const from = s.write(7, 'First');
    await s.askedFor(1);
    const old = s.chatOf();
    s.write(7, 'Second');                                 // still about the first one
    await s.hears(7, 'New chat. The last one is saved', s.write(7, '/new'));
    const next = s.chatOf();
    assert.notEqual(next, old, 'the first chat only looked empty');
    s.write(7, 'Third');
    // Three wait already: the fourth is not taken, and that is said.
    await s.hears(7, 'so I have not taken this one. Please send it again', s.write(7, 'Fourth'));

    slow.open();
    await s.hears(7, 'Copilot heard: Third', from);
    assert.deepEqual(s.asked.map((b) => b.messages.map((m) => m.content)),
      [['First'], ['First', 'Copilot heard: First', 'Second'], ['Third']]);
    await s.wait(() => s.historyOf(next).length === 2, () => 'the answer was not kept');
    assert.deepEqual(s.historyOf(old), ['First', 'Copilot heard: First', 'Second', 'Copilot heard: Second']);
    assert.deepEqual(s.historyOf(next), ['Third', 'Copilot heard: Third']);
    const list = await s.gets(7, 'My chats', s.write(7, '/chats'));
    assert.deepEqual(list.keyboard.inline_keyboard.flat().filter((b) => b.callback_data.startsWith('ch:')).map((b) => b.text.split(' · ')[0]), ['✓ Third', 'First']);
    // The place is free again.
    await s.hears(7, 'Copilot heard: Fourth', s.write(7, 'Fourth'));
  });

  it('answers that take long keep nobody else waiting for a screen or a button', async (t) => {
    const s = await scene(t, { chats: [7, 8, 9, OWNER], conf: { MAX_CONCURRENT_TURNS: 2 } });
    const slow = hold();
    s.reply = async (b) => { if (wordsIn(b) === 'Slow') await slow.until; return null; };
    for (const chat of [7, 8]) for (const text of ['Slow', 'And this']) s.write(chat, text);
    await s.askedFor(2);
    await s.hears(9, 'Balance: <b>$1</b>', s.write(9, '/balance'));
    assert.equal(await s.tap(9, 'mc:copilot-auto'), 'Now Copilot Auto answers');
    // Two answers at once is what was allowed here, so this one waits its turn, and gets it.
    const from = s.write(9, 'Quick');
    await s.hears(9, 'How to use this bot', s.write(9, '/help'));
    assert.equal(s.asked.length, 2);
    slow.open();
    await s.hears(9, 'Copilot heard: Quick', from);
    for (const chat of [7, 8]) await s.hears(chat, 'Copilot heard: And this');
  });

  it('files it cannot open, a reply to a text, and a message for the people behind the bot', async (t) => {
    const s = await scene(t);
    const pdf = (id, caption = null, group = null) => s.write(7, null, {
      document: { file_id: id, mime_type: 'application/pdf' }, ...(caption ? { caption } : {}), ...(group ? { media_group_id: group } : {}) });
    const from = pdf('D1', 'What does this contract say?');
    await s.hears(7, 'Other files I cannot open yet', from);
    for (const what of CLOSED.slice(1)) {
      await s.hears(7, 'Other files I cannot open yet', s.write(7, null, what));
    }
    for (const n of [1, 2, 3]) pdf(`E${n}`, n === 1 ? 'Compare these' : null, 'docs');
    await s.hears(7, 'Copilot heard: Hello', s.write(7, 'Hello'));
    assert.equal(s.heard(7, from).filter((x) => x.includes('I cannot open yet')).length, 5, 'the one file, a poll, a contact, a place, and once for the three');
    assert.equal(s.asked.length, 1, 'the words under a file were not answered as if it had been read');

    // A reply to a text: "why?" goes along with what it is about -- without the line on model and price.
    const mine = { message_id: 4000, chat: { id: 7 }, from: { id: 1, is_bot: true }, text: 'The first point.\nThe second point.\n\nClaude Opus 5.6 · $0.0088' };
    const reply = async (text, over) => { await s.hears(7, `Copilot heard: ${text}`, s.write(7, text, over)); return sentTo(s.asked.at(-1)); };
    assert.equal(await reply('Why?', { reply_to_message: mine }), '(The user is replying to your message: "The first point. The second point.")\nWhy?');
    assert.equal(await reply('And why this?', { reply_to_message: mine, quote: { text: 'second point' } }), '(The user is replying to your message: "second point")\nAnd why this?');
    const own = { message_id: 4001, chat: { id: 7 }, from: { id: 7, is_bot: false }, text: '👍'.repeat(600) };
    assert.equal(await reply('Shorter, please', { reply_to_message: own }), `(The user is replying to their own message: "${'👍'.repeat(499)}…")\nShorter, please`);

    // "Support" is an ordinary word too.
    await reply('Support my idea with three arguments', {});
    const n = s.asked.length;
    let at = s.write(7, 'SUPPORT my payment is missing');
    await s.hears(7, 'your message was passed to the people who run this bot', at);
    assert.equal(await s.hears(OWNER, '🆘', at), '🆘 <b>Support</b> from 7 (<code>7</code>, balance $1):\n\nSUPPORT my payment is missing');
    // The command with words does the same, and the screenshot goes along.
    at = s.write(7, null, { message_id: 777, photo: [{ file_id: 'SHOT' }], caption: '/support here is a picture of it' });
    await s.hears(7, 'your message was passed', at);
    assert.match(await s.hears(OWNER, '🆘', at), /\n\nhere is a picture of it$/);
    assert.deepEqual(s.calls.filter((c) => c.method === 'forwardMessage'), [{ method: 'forwardMessage', chat_id: OWNER, from_chat_id: 7, message_id: 777 }]);
    // Without words it says how.
    await s.hears(7, 'Send a message here that starts with SUPPORT', s.write(7, '/support'));
    assert.equal(s.asked.length, n, 'none of it reached a model');
  });

  it('the menus speak the language the user writes in, and never against their own choice', async (t) => {
    const s = await scene(t, { chats: [7, 8, 9, 10, 11, OWNER] });
    const RUSSIAN = 'Привет, что ты умеешь делать?';
    const write = async (chat, text, over = {}) => { await s.hears(chat, 'Copilot heard', s.write(chat, text, over)); return s.langOf(chat); };

    // Picked: stays, whatever is written or pasted.
    await s.tap(7, 'lang:hy');
    await s.hears(7, 'Հայերեն');
    assert.equal(await write(7, RUSSIAN), 'hy');
    assert.match(s.asked.at(-1).system, /\nLANGUAGE: reply, .* at its beginning use Հայերեն\./);
    await s.hears(7, DICTS.hy['bal.balance'].split('{')[0], s.write(7, '/balance'));

    // Guessed from Telegram: the first Russian sentence turns the menus Russian ...
    assert.equal(await write(8, RUSSIAN), 'ru');
    await s.hears(8, DICTS.ru['bal.balance'].split('{')[0], s.write(8, '/balance'));
    assert.match(s.asked.at(-1).system, /\nLANGUAGE: reply, .* at its beginning use Русский\./);
    // ... a word in Latin letters does not turn them back, a sentence does.
    assert.equal(await write(8, 'OK'), 'ru');
    assert.equal(await write(8, 'please answer me in English from now on'), 'en');

    // Arabic is not Persian.
    assert.equal(await write(9, 'مرحبا، ماذا يمكنك أن تفعل؟'), 'ar');
    assert.equal(await write(10, 'سلام، چه کارهایی می‌توانی بکنی؟'), 'fa');
    // Somebody else's words say nothing about the one who sends them on.
    assert.equal(await write(11, RUSSIAN, { forward_origin: { type: 'user' } }), 'en');
  });

  it('a paid model that cannot see hands over a photo; one that only shows a card sends one message', async (t) => {
    const s = await scene(t);
    s.files.set('PH1', JPEG);
    const ask = (caption, over = {}) => s.write(7, null, { photo: [{ file_id: 'PH1' }], caption, ...over });

    s.choose('deepseek-v4-pro');
    assert.equal(await s.hears(7, 'Copilot', ask('What is this?')), 'Copilot heard: What is this?\n\n<i>Copilot Auto (free) answered: DeepSeek V4 Pro cannot look at photos.</i>');
    assert.deepEqual(s.asked.at(-1).messages.at(-1).content.map((c) => c.type), ['image', 'text']);
    assert.deepEqual(user(s.db), { b: START, r: 0 });
    // The next question is about words again, and is answered by the model they chose.
    s.reply = (b) => (b.model === 'deepseek-v4-pro' ? says('DeepSeek here.', { input_tokens: 1000, output_tokens: 100 }) : null);
    assert.match(await s.hears(7, 'DeepSeek here.', s.write(7, 'Thank you')), /<i>DeepSeek V4 Pro · \$0\.000\d<\/i>$/);
    await s.settled();
    const before = user(s.db).b;
    assert.ok(before < START);

    // A card without words: the price of the answer stands on it, and the balance is the one after paying.
    s.choose(OPUS);
    s.reply = () => proposes(APPLE, null, OPUS_USAGE);
    const from = s.write(7, 'An apple, please');
    const card = await s.gets(7, 'A red apple', from);
    await s.settled();
    assert.equal(user(s.db).b, before - OPUS_COST);
    const left = Math.floor((before - OPUS_COST) / 100) / 10_000;
    assert.ok(card.text.includes(`Price: <b>$0.27</b> · your balance $${left}`), card.text);
    assert.ok(card.text.endsWith('\n\n<i>Claude Opus 5.6 · $0.0088</i>'), card.text);
    assert.equal(s.heard(7, from).length, 1, JSON.stringify(s.heard(7, from)));
    assert.equal(reconcile(s.db).ok, true);
  });

  it('changing clips switched off: the open card, 🔁 Again and a clip that was sent all say so', async (t) => {
    const s = await scene(t, { balanceMicro: 20_000_000 });
    s.files.set('CLIP', mp4(5));
    const id = idIn(await s.hears(7, GOT_CLIP, s.write(7, null, { video: { file_id: 'CLIP' } })));
    s.reply = () => proposes({ kind: 'video', prompt: 'make it snow, keep everything else', summary: 'The same, in the snow', shape: 'same', sources: [id], mode: 'edit' });
    const card = await s.gets(7, 'The same, in the snow', s.write(7, 'Make it snow'));
    s.reply = null;
    const make = card.keyboard.inline_keyboard.flat().find((b) => b.callback_data.startsWith('sc:')).callback_data;
    const changed = addItem(s.db, { kind: 'video', proposalId: Number(make.slice(3)), fileId: 'MADE', messageId: 9000 });

    kvSetJson(s.db, 'studio:settings', { ...DEFAULT_SETTINGS, videoEditModel: '' });
    const n = s.asked.length;
    let from = s.said.length;
    assert.equal(await s.tap(7, make, card.id), 'Not made');
    await s.hears(7, 'That model is not available right now. <b>Nothing has been charged.</b>', from);
    from = s.said.length;
    await s.tap(7, `ag:${changed}`);
    await s.hears(7, 'I cannot change videos right now', from);
    await s.hears(7, 'I cannot change videos right now', s.write(7, null, { video: { file_id: 'CLIP' }, caption: 'Make it night' }));
    assert.equal(s.asked.length, n);
    assert.deepEqual(user(s.db), { b: 20_000_000, r: 0 });

    // Back on: the card that stayed open still works as far as the money goes.
    kvSetJson(s.db, 'studio:settings', { ...DEFAULT_SETTINGS });
    from = s.said.length;
    await s.tap(7, `ag:${changed}`);
    assert.match(await s.hears(7, 'The same, in the snow', from), /Changed video<\/b> · 5 s/);
  });

  it('an answer that breaks on our side: the user is told, and pays nothing', async (t) => {
    const s = await scene(t);
    s.choose(OPUS);
    // The card's table is gone by the time the model answers with a card.
    s.reply = () => { s.db.exec('ALTER TABLE proposals RENAME TO proposals_gone'); return proposes(APPLE, null, OPUS_USAGE); };
    await s.hears(7, 'Something went wrong handling that', s.write(7, 'An apple, please'));
    await s.settled();
    assert.deepEqual(user(s.db), { b: START, r: 0 });
    s.db.exec('ALTER TABLE proposals_gone RENAME TO proposals');
    s.reply = null;
    // And the next one is answered.
    assert.match(await s.hears(7, 'Opus heard: Still there?', s.write(7, 'Still there?')), /\$0\.0088/);
    await s.settled();
    assert.equal(user(s.db).b, START - OPUS_COST);
  });

  it('the "/" list of everybody who chose a language is renewed at the start, once', async (t) => {
    const chose = (db) => { for (const [chat, lang] of [[7, 'hy'], [8, 'de'], [OWNER, 'ru']]) db.prepare('UPDATE users SET lang = ? WHERE chat_id = ?').run(lang, chat); };
    const own = (s) => s.calls.filter((c) => c.method === 'setMyCommands' && c.scope?.type === 'chat' && c.scope.chat_id !== OWNER)
      .map((c) => [c.scope.chat_id, c.commands.find((x) => x.command === 'chats').description]);
    const s = await scene(t, { chats: [7, 8, 9, OWNER], before: chose });
    const done = await s.wait(() => kvGetJson(s.db, 'tg:user-commands'), () => 'the lists were not renewed');
    assert.deepEqual(own(s), [[7, DICTS.hy['cmd.chats']], [8, DICTS.de['cmd.chats']]]);
    // The owner's has one command more, and is set like that at every start.
    const mine = s.calls.filter((c) => c.method === 'setMyCommands' && c.scope?.chat_id === OWNER);
    assert.deepEqual(mine.map((c) => [c.commands.at(-1).command, c.commands[0].description]), [['stats', DICTS.ru['cmd.start']]]);

    const again = await scene(t, { chats: [7, 8, 9, OWNER], before: (db) => { chose(db); kvSetJson(db, 'tg:user-commands', done); } });
    await again.hears(9, 'Copilot heard: Hello', again.write(9, 'Hello'));
    assert.deepEqual(own(again), []);
  });
});
