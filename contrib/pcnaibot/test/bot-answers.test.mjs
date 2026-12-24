// How an answer reaches the user: a long program as a file, words about a card, an answer that ran out of room, one
// that did not come at all. And what somebody new sees first. Each scene is a running bot (bot-world.mjs).

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { kvSetJson } from '../lib/db.mjs';
import { DICTS, LANG_CODES } from '../lib/i18n.mjs';
import { LISTING, LIVE_LISTING, user, SETTINGS } from './fixtures.mjs';
import { APPLE, buttonsOf, CLOSED, FORWARDED, FREE, hold, inOrder, ASTRA, ASTRA_COST, ASTRA_USAGE, OWNER, PDF, piece, pieceOf, proposes, says, scene, SKIP, START, textOf,
  wordsIn } from './bot-world.mjs';

const EN = DICTS.en;
// The lines under an answer: what it cost, and why the free model gave it.
const PAID = textOf('chat.foot', { model: 'GPT-6.2 Astra', price: '$0.0088' });
const freeFor = (why) => textOf(`chat.foot_${why}`, { free: 'Copilot Auto', model: 'GPT-6.2 Astra' });
// A card of something that does not exist: not accepted.
const BAD_CARD = { ...APPLE, sources: [999] };
const PAGE = `<!doctype html>\n${'<p>One more line of the page.</p>\n'.repeat(100)}</html>`;
const PROGRAM = `Here is the page:\n\n\`\`\`html index.html\n${PAGE}\n\`\`\`\n\nOpen it in a browser.`;
// How many lines of that page stand in the messages.
const linesIn = (texts) => texts.join('\n').split('One more line of the page.').length - 1;

// The user goes back to the chat they are in. Returns where to listen from.
async function opened(s) {
  const from = s.said.length;
  await s.tap(7, `ch:${s.chatOf()}`);
  return from;
}

describe('bot.mjs, answers', { ...SKIP, concurrency: 4 }, () => {
  it('a long program comes as a file to save, after the words; the saved chat has all of it', async (t) => {
    const s = await scene(t);
    s.reply = () => says(PROGRAM);
    const from = s.write(7, 'Make me a web page');
    const doc = await s.wait(() => s.said.slice(from).find((m) => m.method === 'sendDocument'), () => `no file: ${s.heard(7, from)}`);
    assert.deepEqual([doc.file.name, doc.file.bytes.toString()], ['index.html', PAGE]);
    assert.deepEqual(s.heard(7, from), ['Here is the page:\n\n📄 <b>index.html</b>\n\nOpen it in a browser.', doc.text]);
    assert.equal((await s.kept(2))[1], PROGRAM);
  });

  it('asked what is saved, or to delete it: the bot\'s own text, with the button that deletes', async (t) => {
    const s = await scene(t);
    const own = await s.gets(7, EN['privacy.text'], s.write(7, '/privacy'));
    for (const answer of ['SCREEN-2', '`/privacy`', 'You can see and delete it here: SCREEN-2']) {
      s.reply = () => says(answer);
      const shown = await s.gets(7, EN['privacy.text'], s.write(7, 'do you save my messages?'));
      assert.equal(shown.text, answer.startsWith('You') ? `You can see and delete it here: /privacy\n\n${own.text}` : own.text);
      assert.deepEqual(buttonsOf(shown).map((b) => b.callback_data), ['nav:forget', 'nav:start']);
    }
    assert.match(s.asked.at(-1).system, /write only SCREEN-2 as your whole answer/);
    // In a longer answer the code becomes the command, to be tapped; the same above a card.
    const long = 'A program that sorts names. '.repeat(8);
    s.reply = () => says(`${long}See also SCREEN-2`);
    assert.equal(await s.hears(7, 'See also', s.write(7, 'write a program')), `${long}See also /privacy`);
    s.reply = () => proposes(APPLE, 'All prices: SCREEN-1');
    assert.equal(await s.hears(7, 'All prices', s.write(7, 'an apple, and what does it cost?')), 'All prices: /prices');
  });

  it('a file that Telegram refuses comes as text; one that may have arrived does not come twice', async (t) => {
    const s = await scene(t, { chats: [7, 8, OWNER] });
    s.reply = () => says(PROGRAM);
    s.refuses = (text, m) => m.method === 'sendDocument' && (m.chat === 8 ? 'lost' : 'not enough rights to send documents');
    const from = s.write(7, 'Make me a web page');
    await s.wait(() => linesIn(s.heard(7, from)) === 100, () => `${linesIn(s.heard(7, from))} of 100 lines came`);
    s.write(8, 'Make me a web page');
    await s.kept(2, 8);
    s.reply = null;
    await s.hears(8, 'Copilot heard: Thank you', s.write(8, 'Thank you'));
    assert.equal(linesIn(s.heard(8)), 0);
  });

  it('the price list: written by the bot, for /prices and for the question in the chat', async (t) => {
    const s = await scene(t);
    const list = await s.gets(7, EN['prices.title'], s.write(7, '/prices'));
    inOrder(list.text, [EN['help.chat_title'], '🆓 <b>Copilot Auto</b> — free', '💎 <b>GPT-6.2 Astra</b> — about $0.0087 a message', EN['models.note'],
      EN['help.pic_title'], '<b>Grok Imagine</b> — $0.27 a picture, $0.30 to change one.', '<b>Qwen Image 3.0 Pro</b> — $0.144 a picture',
      EN['help.vid_title'], '• A 5-second video costs $2.52', '• A 5-second video from your photo costs $', '• Changing a 5-second video costs $3.30, adding 6 seconds costs $3.90',
      'before you press ✅ Make it']);
    assert.ok(!/undefined|NaN|\{\w+\}/.test(list.text), list.text);
    assert.deepEqual(buttonsOf(list).map((b) => b.callback_data), ['nav:topup', 'nav:models', 'nav:start']);
    const again = s.said.length;
    await s.tap(7, 'nav:prices');
    assert.equal((await s.gets(7, EN['prices.title'], again)).text, list.text);

    // In the chat the model writes only a code, so every figure is the bot's own.
    const answers = ['SCREEN-1', '**/prices**', 'ԷԿՐԱՆ-1', 'Here is the list: SCREEN-1'];
    for (const answer of answers) {
      s.reply = () => says(answer);
      const shown = await s.gets(7, EN['prices.title'], s.write(7, 'what is price list'));
      assert.equal(shown.text, answer.startsWith('Here') ? `Here is the list: /prices\n\n${list.text}` : list.text);
      assert.deepEqual(buttonsOf(shown), buttonsOf(list));
    }
    assert.deepEqual((await s.kept(8)).filter((_, i) => i % 2), ['SCREEN-1', 'SCREEN-1', 'SCREEN-1', 'Here is the list: SCREEN-1']);
    // Gone back to, the chat shows a command to tap, never the code.
    assert.match(await s.hears(7, 'This is where we stopped', await opened(s)), /Here is the list: \/prices$/);
    // What it was told: the figures for a question about one price, and when to point to the list.
    const { system } = s.asked.at(-1);
    assert.match(system, /write only SCREEN-1 as your whole answer/);
    assert.match(system, /changing a video costs \$0\.66 per second of it/);
    assert.match(system, /Qwen Image 3\.0 Pro \(\$0\.144 a picture, \$[\d.]+ to change one\)/);
    assert.match(system, /Every answer comes in writing, never as a voice message/);
    // Another command of ours is only a word, and an answer with a figure of its own is left as it is.
    s.reply = () => says('/topup');
    assert.equal(await s.hears(7, '/topup', s.write(7, 'where do I pay?')), '/topup');
    s.reply = () => says('A picture costs $0.27. More under /prices');
    assert.equal(await s.hears(7, 'More under', s.write(7, 'how much is a picture?')), 'A picture costs $0.27. More under /prices');
  });

  it('with a margin of 1 everything is shown and charged at the price OonaCode lists', async (t) => {
    const s = await scene(t, { conf: { MARGIN: 1 }, listing: LIVE_LISTING });
    const list = await s.gets(7, EN['prices.title'], s.write(7, '/prices'));
    // 4,000 tokens x $0.48 and 400 x $2.40 per million; a picture at $0.0084, and $0.0012 more for each photo put in;
    // five seconds of a clip at $0.0036.
    inOrder(list.text, ['<b>GPT-6.2 Astra</b> — about $0.0029 a message', '<b>Grok Imagine</b> — $0.0084 a picture, $0.0096 to change one.',
      '• A 5-second video costs $0.018', '• A 5-second video from your photo costs $0.0192', '• Changing a 5-second video costs $0.048, adding 6 seconds costs $0.0564']);
    s.choose(ASTRA);
    assert.match(await s.hears(7, 'Astra heard: Hello', s.write(7, 'Hello')), /GPT-6\.2 Astra · \$0\.003</);
    await s.settled();
    assert.deepEqual(user(s.db), { b: START - ASTRA_COST / 3, r: 0 });
  });

  it('an answer that was cut at its greatest length stays text, its program too, and is paid', async (t) => {
    const s = await scene(t);
    s.choose(ASTRA);
    s.reply = () => ({ ...says(`${PROGRAM} Then you`, ASTRA_USAGE), stop_reason: 'max_tokens' });
    const from = s.write(7, 'Make me a web page');
    await s.hears(7, `${EN['chat.foot_cut']}\n${PAID}`, from);
    await s.settled();
    assert.deepEqual(user(s.db), { b: START - ASTRA_COST, r: 0 });
    assert.equal(linesIn(s.heard(7, from)), 100);
    assert.ok(!s.said.some((m) => m.method === 'sendDocument'));
  });

  it('a long paid answer: a part that got lost comes once more, and all of it is paid once; one that is refused makes it free', async (t) => {
    const s = await scene(t, { chats: [7, 8, OWNER] });
    const [one, two, three] = ['one', 'two', 'three'].map((name) => piece(name, 3000));
    s.reply = () => says([one, two, three].join('\n\n'), ASTRA_USAGE);
    let lost = 0;
    s.refuses = (text, m) => text === two && (m.chat === 8 ? 'not enough rights to send text messages' : lost++ === 0 && 'lost');
    for (const chat of [7, 8]) s.choose(ASTRA, chat);
    await s.hears(7, PAID, s.write(7, 'Tell me a long story'));
    await s.hears(8, 'did not finish its answer', s.write(8, 'Tell me a long story'));
    await s.settled();
    assert.deepEqual([s.heard(7), s.heard(8)], [[one, two, `${three}\n\n${PAID}`], [one, textOf('chat.paid_lost', { model: 'GPT-6.2 Astra' })]]);
    assert.deepEqual([user(s.db, 7), user(s.db, 8)], [{ b: START - ASTRA_COST, r: 0 }, { b: START, r: 0 }]);
  });

  it('Telegram says "too many": the answer waits as long as it is told to, comes once and is paid once; not twice in a row', async (t) => {
    const s = await scene(t, { chats: [7, 8, OWNER] });
    for (const chat of [7, 8]) s.choose(ASTRA, chat);
    const tries = { 7: 0, 8: 0 };
    s.refuses = (text, m) => text.startsWith('Astra heard: Hello') && (++tries[m.chat] === 1 || m.chat === 8) && 0;
    s.write(8, 'Hello');
    await s.hears(7, 'Astra heard: Hello', s.write(7, 'Hello'));
    await s.kept(2, 8);
    await s.settled();
    assert.deepEqual([tries, s.heard(7).length, s.heard(8)], [{ 7: 2, 8: 2 }, 1, [textOf('chat.paid_lost', { model: 'GPT-6.2 Astra' })]]);
    assert.deepEqual([user(s.db, 7), user(s.db, 8)], [{ b: START - ASTRA_COST, r: 0 }, { b: START, r: 0 }]);
  });

  it('another language chosen while the answer is being written: it brings the keyboard in that one', async (t) => {
    const s = await scene(t);
    const slow = hold();
    s.reply = async () => { await slow.until; return null; };
    const from = s.write(7, 'Tell me a story');
    await s.askedFor(1);
    await s.tap(7, 'lang:hy');
    slow.open();
    const { keyboard } = await s.gets(7, 'Copilot heard: Tell me a story', from);
    assert.equal(keyboard.keyboard[0][0].text, DICTS.hy['kb.picture']);
  });

  it('words about a card that is not there carry a line that says so', async (t) => {
    const s = await scene(t);
    const HOW = 'You see a card with its price, and you pay when you press ✅.';
    s.reply = () => says(HOW);
    assert.equal(await s.hears(7, 'You see a card', s.write(7, 'How does it work, when do I pay for a picture?')), `${HOW}\n\n${EN['chat.nocard']}`);
    const kept = (await s.kept(2)).at(-1);
    for (const part of [HOW, '(No card was shown.)']) assert.ok(kept.includes(part), kept);
    // Asked again, the model says it meant cards in general: no line, and its mark is for us only.
    s.reply = () => says(s.asked.length === 3 ? HOW : `[ok] ${HOW}`);
    assert.equal(await s.hears(7, 'You see a card', s.write(7, 'Once more, please')), HOW);
    assert.equal((await s.kept(4)).at(-1), HOW);
  });

  it('words about the card on the screen come as a reply to that card', async (t) => {
    const s = await scene(t);
    s.reply = () => proposes(APPLE);
    const card = await s.gets(7, 'A red apple', s.write(7, 'An apple, please'));
    s.reply = () => says('Press ✅ on the card and I make it.');
    const answer = await s.gets(7, 'Press ✅', s.write(7, 'yes'));
    assert.deepEqual([answer.text, answer.replyTo], ['Press ✅ on the card and I make it.', card.id]);
    s.reply = null;
    assert.notEqual((await s.gets(7, 'Copilot heard: What time is it?', s.write(7, 'What time is it?'))).replyTo, card.id);
  });

  it('a card that Telegram refuses: that is said, nothing is charged, and it is not the open card', async (t) => {
    const s = await scene(t);
    s.choose(ASTRA);
    s.reply = () => proposes(APPLE, 'An apple, with pleasure.', ASTRA_USAGE);
    s.refuses = (text, m) => !!m.keyboard?.inline_keyboard && 'BUTTON_DATA_INVALID';
    const from = s.write(7, 'An apple, please');
    await s.hears(7, EN['chat.nocard'], from);
    await s.settled();
    assert.deepEqual([s.heard(7, from).length, s.cards().map((c) => c.state)], [2, ['failed']], JSON.stringify(s.heard(7, from)));
    assert.deepEqual(user(s.db), { b: START, r: 0 });
    s.reply = null;
    await s.hears(7, 'Astra heard: Where is it?', s.write(7, 'Where is it?'));
    assert.match(s.asked.at(-1).system, /\nNo card is open\.\n/);
  });

  it('a card that is refused twice: the words that came with it, then that nothing was set up, and no charge', async (t) => {
    const s = await scene(t);
    s.choose(ASTRA);
    s.reply = () => proposes(BAD_CARD, 'An apple, with pleasure.', ASTRA_USAGE);
    assert.equal(await s.hears(7, 'An apple', s.write(7, 'An apple, please')), `An apple, with pleasure.\n\n${EN['chat.invalid']}`);
    assert.equal((await s.kept(2))[1], 'An apple, with pleasure.\n\n(No card was shown.)');
    await s.settled();
    assert.deepEqual([s.asked.length, s.cards(), user(s.db)], [2, [], { b: START, r: 0 }]);
  });

  it('a longer video than any can be: the model hears so once, and why it is shorter stands above the card', async (t) => {
    const s = await scene(t);
    const WAVES = { kind: 'video', prompt: 'waves at night', summary: 'Waves at night', shape: 'wide', seconds: 40 };
    const WHY = 'A video can be 15 seconds at most, so this one is 15.';
    s.reply = () => (s.asked.length === 1 ? proposes(WAVES) : proposes({ ...WAVES, seconds: 15, note: WHY }, 'Here it comes.'));
    const from = s.write(7, 'Waves at night, 40 seconds');
    const card = await s.gets(7, 'Waves at night', from);
    assert.deepEqual(s.heard(7, from), [`${WHY}\n\nHere it comes.`, card.text]);
    assert.match(JSON.stringify(s.asked[1].messages.at(-1)), /the longest video that can be made is 15 seconds, not 40/);
    // It asks for the same once more: they get the longest there is.
    s.reply = () => proposes(WAVES);
    await s.gets(7, 'Waves at night', s.write(7, 'No, 40 seconds'));
    assert.deepEqual([s.asked.length, s.cards().map((c) => c.seconds)], [4, [15, 15]]);
  });

  it('a paid model that gave no answer five times today rests for this user, and the free one answers', async (t) => {
    const s = await scene(t, { chats: [7, 8, OWNER] });
    for (const chat of [7, 8]) s.choose(ASTRA, chat);
    const NOTHING = [
      [{ content: [{ type: 'thinking', thinking: 'First', signature: 'x' }], stop_reason: 'max_tokens', usage: ASTRA_USAGE }, EN['chat.lost_thread']],
      [says('', ASTRA_USAGE), EN['chat.ask']],
      [proposes(BAD_CARD, null, ASTRA_USAGE), EN['chat.invalid']],
    ];
    for (const i of [0, 1, 2, 0, 1]) {
      const [answer, told] = NOTHING[i];
      s.reply = () => answer;
      await s.hears(7, told, s.write(7, 'Explain it to me'));
    }
    assert.ok(s.asked.every((b) => b.model === ASTRA), 'until then it was asked');
    s.reply = null;
    const n = s.asked.length;
    assert.equal(await s.hears(7, 'heard: And now?', s.write(7, 'And now?')), `Copilot heard: And now?\n\n${freeFor('rest')}`);
    assert.deepEqual(s.asked.slice(n).map((b) => b.model), [FREE]);
    assert.deepEqual(user(s.db), { b: START, r: 0 });
    // Another paid model of theirs still answers, and so does this one to somebody else.
    s.choose('gpt-6-luna');
    await s.hears(7, 'GPT-6 Luna · ', s.write(7, 'Hello'));
    await s.hears(8, 'Astra heard: Hello', s.write(8, 'Hello'));
  });

  it('a balance too low for the paid model, and enough free answers for this hour: only that is said', async (t) => {
    const s = await scene(t, { balanceMicro: 100, before: (db) => kvSetJson(db, 'studio:settings', { ...SETTINGS, chatPerHour: 1 }) });
    s.choose(ASTRA);
    await s.hears(7, freeFor('low'), s.write(7, 'One'));
    const from = s.write(7, 'Two');
    await s.hears(7, 'That is 1 messages this hour. The free assistant goes on in ', from);
    await s.hears(7, 'Balance: ', s.write(7, '/balance'));
    assert.deepEqual([s.heard(7, from).length, /goes on in \d{1,2} min; a paid model/.test(s.heard(7, from)[0]), s.asked.length], [2, true, 1]);
  });

  it('nobody can answer now: the question is kept for "try again", unless it was the question that was refused', async (t) => {
    const s = await scene(t, { chats: [7, 8, OWNER] });
    for (const [chat, http, then] of [[7, 503, ['How far is the moon?', 'try again']], [8, 400, ['try again']]]) {
      s.reply = () => ({ http, json: { type: 'error', error: { type: 'api_error', message: 'not now' } } });
      await s.hears(chat, EN['chat.unavailable'], s.write(chat, 'How far is the moon?'));
      s.reply = null;
      await s.hears(chat, 'Copilot heard: try again', s.write(chat, 'try again'));
      assert.deepEqual(s.asked.at(-1).messages.flatMap((m) => m.content.split('\n\n')), then, `HTTP ${http}`);
    }
  });

  it('a balance for a short answer only, and the model needs more: the free one answers, for nothing', async (t) => {
    const s = await scene(t, { balanceMicro: 45_000 });
    s.choose(ASTRA);
    s.reply = (b) => (b.model === ASTRA ? { content: [{ type: 'thinking', thinking: 'First', signature: 'x' }], stop_reason: 'max_tokens', usage: ASTRA_USAGE } : null);
    assert.equal(await s.hears(7, 'Copilot heard', s.write(7, 'Explain it to me')),
      `Copilot heard: Explain it to me\n\n${freeFor('low')}`);
    assert.deepEqual(s.asked.map((b) => b.model), [ASTRA, FREE]);
    assert.ok(s.asked[0].max_tokens < 8000, `${s.asked[0].max_tokens} would have been the usual answer`);
    await s.settled();
    assert.deepEqual(user(s.db), { b: 45_000, r: 0 });
  });

  const unpriced = LISTING.map((m) => (m.id === 'grok-imagine-image-2.0' ? { ...m, pricing: { ...m.pricing, tiers: { other: 1 } } } : m));
  for (const [what, listing, input] of [['of something that does not exist', LISTING, BAD_CARD], ['that has no price', unpriced, APPLE]]) {
    it(`a card ${what} is not shown, and the answer costs nothing`, async (t) => {
      const s = await scene(t, { listing });
      s.choose(ASTRA);
      s.reply = () => proposes(input, null, ASTRA_USAGE);
      const from = s.write(7, 'An apple, please');
      await s.wait(() => s.heard(7, from).length, () => 'nothing was said');
      await s.settled();
      assert.deepEqual([s.heard(7, from).length, s.cards()], [1, []], JSON.stringify(s.heard(7, from)));
      assert.deepEqual(user(s.db), { b: START, r: 0 });
    });
  }
});

describe('bot.mjs, somebody new', { ...SKIP, concurrency: 4 }, () => {
  const LINES = ['title', 'gift', 'invited', 'chat', 'pictures', 'videos', 'models', 'prices', 'invite', 'balance'].map((k) => `start.${k}`);
  // User 55 comes by the link of user 7: the start screen, and the question for the language after it.
  async function joins(t, options) {
    const s = await scene(t, options);
    const from = s.write(55, '/start r7');
    const choose = await s.gets(55, 'Choose your language', from);
    const heard = s.said.slice(from).filter((m) => m.chat === 55);
    assert.deepEqual([heard.length, heard[1]], [2, choose]);
    return { s, screen: heard[0], choose };
  }

  it('sees what it can do, the gift, the prices and the balance, and is asked for the language', async (t) => {
    const { s, screen, choose } = await joins(t);
    inOrder(screen.text, LINES.map((k) => pieceOf('en', k)));
    for (const part of ['Welcome gift: $3', 'Copilot Auto is free', 'A picture costs $0.27, a 5-second video $2.52', 'earn $2', 'Balance: <b>$3</b>']) {
      assert.ok(screen.text.includes(part), `${part}: ${screen.text}`);
    }
    assert.ok(!/\{\w+\}/.test(screen.text), screen.text);
    assert.deepEqual(buttonsOf(choose).map((b) => b.callback_data), LANG_CODES.map((c) => `lang:${c}:new`));
    assert.deepEqual(user(s.db, 55), { b: 3_000_000, r: 0 });
  });

  it('sees what is not on sale now, in the place of the prices', async (t) => {
    const { screen } = await joins(t, { listing: LISTING.filter((m) => m.modality !== 'video') });
    inOrder(screen.text, [pieceOf('en', 'start.models'), 'Now: ', '$0.27', EN['price.video_off'], pieceOf('en', 'start.invite')]);
    assert.ok(!screen.text.includes(pieceOf('en', 'start.prices')), screen.text);
  });

  it('chooses another language: the same screen again in it, the gift included, and nothing else', async (t) => {
    const { s, choose } = await joins(t);
    const from = s.said.length;
    await s.tap(55, 'lang:hy:new', choose.id);
    const again = await s.gets(55, pieceOf('hy', 'start.title'), from);
    inOrder(again.text, LINES.map((k) => pieceOf('hy', k)));
    assert.equal(again.keyboard.keyboard[0][0].text, DICTS.hy['kb.picture']);
    await s.hears(55, '$3', s.write(55, '/balance'));
    assert.equal(s.heard(55, from).length, 2, JSON.stringify(s.heard(55, from)));
    assert.deepEqual(s.db.prepare('SELECT lang, lang_picked FROM users WHERE chat_id = 55').get(), { lang: 'hy', lang_picked: 1 });
  });

  it('keeps the language: only that is confirmed; so does /language for every choice', async (t) => {
    const { s, choose } = await joins(t);
    const from = s.said.length;
    await s.tap(55, 'lang:en:new', choose.id);
    await s.hears(55, '✅ Language: 🇬🇧 <b>English</b>', from);
    await s.tap(55, 'lang:de', choose.id);
    await s.hears(55, '🇩🇪 <b>Deutsch</b>', from);
    await s.hears(55, '$3', s.write(55, '/balance'));
    assert.equal(s.heard(55, from).length, 3, JSON.stringify(s.heard(55, from)));
    assert.equal(s.langOf(55), 'de');
  });

  it('begins with something that cannot be opened: the start screen with the gift, then that; who is not let in hears nothing', async (t) => {
    const s = await scene(t);
    for (const [i, what] of [...CLOSED, { ...PDF, ...FORWARDED }].entries()) {
      await s.hears(60 + i, textOf('msg.photos_only'), s.write(60 + i, null, what));
      const [screen, , told, ...more] = s.heard(60 + i);
      assert.ok(screen.includes('Welcome gift: $3'), screen);
      assert.deepEqual([told, more], [textOf('msg.photos_only'), []]);
    }
    const closed = await scene(t, { conf: { OPEN_TO_ALL: 0, ALLOWLIST_CHAT_IDS: 7 } });
    for (const what of CLOSED) closed.write(60, null, what);
    await closed.hears(7, 'Copilot heard: Hello', closed.write(7, 'Hello'));
    assert.deepEqual([closed.heard(60), user(closed.db, 60)], [[], undefined]);
  });

  it('begins with questions: the start screen comes first, then an answer to each', async (t) => {
    const s = await scene(t);
    const from = s.write(55, 'My name is Anna');
    s.write(55, 'What is my name?');
    await s.hears(55, 'Copilot heard: What is my name?', from);
    assert.deepEqual(s.heard(55, from).map((x) => ['I am your AI assistant', 'Choose your language', 'Copilot heard'].findIndex((part) => x.includes(part))), [0, 1, 2, 2]);
    assert.deepEqual(s.asked.map(wordsIn), ['My name is Anna', 'What is my name?']);
  });
});
