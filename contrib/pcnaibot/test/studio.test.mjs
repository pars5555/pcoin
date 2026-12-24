// The chat agent (lib/studio.mjs): what it is told, what it may propose, and what is made of its answer.
//
// Pinned: nothing the model says is trusted for money -- every proposal is checked against the
// database and the live price list; a half-written tool call is no card; an answer that points at a button
// is marked when there is none, and is never thrown away; the next model is asked only when the first
// one's turn did not run; the free chat has limits; settings refuse what cannot be served. Its memory is
// in chats.test.mjs, its prices in chat-models.test.mjs.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  chatTurn, buildRequest, validateProposal, chatGate, claimsACard, picturesToSee, recentItems, itemLine,
  systemPrompt, priceFacts, priceLines, testChatModel, PROPOSE_TOOL, dominantScript, languageProblem, DEFAULT_CHAT_PROMPT, SAFETY_RULES, readable, screenIn,
} from '../lib/studio.mjs';
import { appendHistory, currentChat, newChat, noteFor, quoted } from '../lib/chats.mjs';
import { settingsProblems, DEFAULT_SETTINGS, getSettings, saveSettings } from '../lib/settings.mjs';
import { UpstreamError, Bucket } from '../lib/oonacode.mjs';
import { mediaOffer } from '../lib/media.mjs';
import { t } from '../lib/i18n.mjs';
import { MARGIN_E6, OFFER, LIVE_OFFER, LISTING, SETTINGS, CATALOG, PICTURE, VIDEO, VIDEO_EDIT, freshDb, addItem } from './fixtures.mjs';

const FREE = DEFAULT_SETTINGS.chatModel;
// Everything the default settings name, for the tests of what else may be chosen.
const CHOICES = [FREE, ...DEFAULT_SETTINGS.userChatModels];

// A chat model that answers from a script; each answer may be a function of the request.
function fakeOona(answers) {
  const calls = [];
  return {
    calls,
    rateLimitRemaining: null,
    async messages(body) {
      calls.push(body);
      const a = answers.shift();
      if (a instanceof Error) throw a;
      return typeof a === 'function' ? a(body) : a;
    },
  };
}
const toolAnswer = (input, text = 'Here is the card — press ✅ to make it.') => ({
  stop_reason: 'tool_use',
  content: [
    { type: 'thinking', thinking: 'the user wants a fox', signature: 'sig' },
    { type: 'text', text },
    { type: 'tool_use', id: 'tu_1', name: 'propose', input },
  ],
  usage: { input_tokens: 10, output_tokens: 10 },
});
const textAnswer = (text) => ({ stop_reason: 'end_turn', content: [{ type: 'text', text }], usage: { input_tokens: 1, output_tokens: 1 } });
const turnDeps = (db, oona) => ({ db, oona, settings: SETTINGS, offer: OFFER, marginE6: MARGIN_E6, balanceMicro: 1_000_000n, catalog: CATALOG });
const down = () => new UpstreamError(Bucket.BACKOFF, 'overloaded');
const FOX = { kind: 'image', prompt: 'A red fox sitting in fresh snow, photorealistic', summary: 'A red fox in the snow', shape: 'wide' };
// A card in the database. An open one is on the user's screen.
const addCard = (db, { chatId = 7, kind = 'image', shape = 'square', state = 'open' } = {}) => Number(db.prepare(
  `INSERT INTO proposals (chat_id, kind, model, api_model, prompt, summary, shape, price_micro, state, expires_at, created_at)
   VALUES (?, ?, 'm', 'm', 'p', 'A red apple', ?, 270000, ?, 9999999999, 1)`).run(chatId, kind, shape, state).lastInsertRowid);

test('a clear request becomes a checked spec; the model\'s text comes with it; thinking is dropped', async () => {
  const db = freshDb();
  const oona = fakeOona([toolAnswer({ kind: 'image', prompt: 'A red fox sitting in fresh snow, photorealistic', summary: 'Лиса в снегу', shape: 'wide' }, 'Вот карточка — нажмите ✅.')]);
  const r = await chatTurn(turnDeps(db, oona), { chatId: 7, userContent: 'лиса в снегу, широкая' });
  assert.equal(r.failed, null);
  assert.equal(r.text, 'Вот карточка — нажмите ✅.');
  assert.deepEqual(r.spec, { kind: 'image', model: PICTURE, prompt: 'A red fox sitting in fresh snow, photorealistic', summary: 'Лиса в снегу',
    shape: 'wide', seconds: null, resolution: null, sources: [], startItemId: null, newVersionOf: null, mode: null, sourceSeconds: null });
  const body = oona.calls[0];
  assert.equal(body.model, FREE);
  assert.deepEqual(body.tools, [PROPOSE_TOOL]);
  assert.equal(body.messages.at(-1).content, 'лиса в снегу, широкая');
  assert.match(body.system, /THE USER'S LATEST MESSAGE, answer this one: "лиса в снегу, широкая"/);
  assert.match(body.system, /a picture costs \$0\.27/);
});

test('a reply that claims a card exists, without calling the tool, is asked again', async () => {
  const db = freshDb();
  const lie = textAnswer('The card is above. Press the button and it will be made.');
  const real = toolAnswer({ kind: 'image', prompt: 'Change the letter, keep everything else', summary: 'The letter changed', shape: 'square', sources: [] });
  const oona = fakeOona([lie, real]);
  const r = await chatTurn(turnDeps(db, oona), { chatId: 7, userContent: 'change the letter' });
  assert.equal(oona.calls.length, 2, 'the model is asked a second time');
  const [said, told] = oona.calls[1].messages.slice(-2);
  assert.deepEqual(said, { role: 'assistant', content: lie.content }, 'it is shown what it said ...');
  assert.match(told.content, /did not call the .propose. tool/);
  assert.match(told.content, /give your answer again/, '... and may stand by it');
  assert.equal(r.spec.summary, 'The letter changed', 'the second answer makes the real card');
  assert.equal(r.noCard, false);
});

test('a model that keeps pointing at a missing ✅: its answer goes out, marked as having no card', async () => {
  const db = freshDb({ chats: [7, 8] });
  // Neither of these is on this user's screen.
  addCard(db, { chatId: 8 });
  addCard(db, { state: 'done' });
  const lie = textAnswer('Here is the card — press ✅ to make it.');
  const how = 'Say what you want, I show a card, and you press ✅.';
  const ask = async (...answers) => {
    const oona = fakeOona(answers);
    const r = await chatTurn(turnDeps(db, oona), { chatId: 7, userContent: 'yes' });
    assert.equal(oona.calls.length, 2, 'asked once more, not forever');
    return [r.text, r.noCard, r.aboutCard, r.failed];
  };
  assert.deepEqual(await ask(lie, textAnswer(how)), [how, true, null, null]);
  assert.deepEqual(await ask(lie, new Error('HTTP 502')), ['Here is the card — press ✅ to make it.', true, null, null]);
  // Nor does it need the sign: "press the button" sends them looking for one just the same.
  const button = 'The card is ready. Press the button to make it.';
  assert.deepEqual(await ask(textAnswer(button), textAnswer(button)), [button, true, null, null]);
  // The same when it did call the tool, but nothing it proposed could be accepted.
  const bad = toolAnswer({ kind: 'poster', prompt: 'x x x', summary: 'y y y', shape: 'square' });
  assert.deepEqual(await ask(bad, bad), ['Here is the card — press ✅ to make it.', true, null, 'invalid']);
});

test('"yes" to the card on the screen: an answer that points at it is right, and taken at once', async () => {
  const db = freshDb();
  const id = addCard(db);
  for (const yes of ['yes', 'ok, do it', 'Пожалуйста, сделай']) {
    const oona = fakeOona([textAnswer('It is right above — press ✅ on the card.')]);
    const r = await chatTurn(turnDeps(db, oona), { chatId: 7, userContent: yes });
    assert.equal(oona.calls.length, 1, yes);
    assert.match(oona.calls[0].system, new RegExp(`OPEN CARD P${id}: .*when they just agree \\("yes"\\), tell them to press it`));
    assert.deepEqual([r.text, r.noCard, r.aboutCard.id], ['It is right above — press ✅ on the card.', false, id]);
  }
});

test('more than a "yes" with a card on the screen: the model is asked once whether it means that one', async () => {
  const db = freshDb();
  const id = addCard(db);
  const ask = async (second) => {
    const oona = fakeOona([textAnswer('It is right above — press ✅ on the card.'), second]);
    const r = await chatTurn(turnDeps(db, oona), { chatId: 7, userContent: 'and now the same apple cut in half' });
    assert.equal(oona.calls.length, 2);
    assert.match(oona.calls[1].messages.at(-1).content, new RegExp(`only card on the user's screen is P${id}: "A red apple"\\. .*call .propose. now`));
    return r;
  };
  const that = await ask(textAnswer('Press ✅ on the card above.'));
  assert.deepEqual([that.text, that.noCard, that.aboutCard.id], ['Press ✅ on the card above.', false, id]);
  const another = await ask(toolAnswer(FOX));
  assert.deepEqual([another.spec.summary, another.aboutCard], [FOX.summary, null]);
  const neither = await ask(textAnswer('Which half do you want to see?'));
  assert.deepEqual([neither.text, neither.noCard, neither.aboutCard], ['Which half do you want to see?', false, null]);
});

test('an ordinary answer with a card and a button in it is given again, and sent', async () => {
  const db = freshDb();
  const atm = 'Put your card in the machine, press the green button and take your money.';
  const ask = async (second) => {
    const oona = fakeOona([textAnswer(atm), second]);
    const r = await chatTurn(turnDeps(db, oona), { chatId: 7, userContent: 'how do I use a cash machine with my bank card?' });
    assert.match(oona.calls[1].messages.at(-1).content, /another kind of card, begin with \[ok\]/);
    return [r.text, r.noCard, r.aboutCard, r.failed];
  };
  assert.deepEqual(await ask(textAnswer(`[ok] ${atm}`)), [atm, false, null, null], 'its mark is for us only');
  assert.deepEqual(await ask(textAnswer(`[OK]\n${atm}`)), [atm, false, null, null]);
  assert.deepEqual(await ask(textAnswer('[ok]')), [atm, true, null, null], 'the mark alone: then the first answer stands as it was');
  const id = addCard(db);
  assert.deepEqual(await ask(textAnswer(`[ok] ${atm}`)), [atm, false, null, null], 'nor is it said about the card that is open');
  assert.equal((await ask(textAnswer(atm)))[2].id, id);
});

test('the bot\'s records do not reach the user when the model writes them itself', async () => {
  const db = freshDb();
  const text = async (said) => (await chatTurn(turnDeps(db, fakeOona([textAnswer(said)])), { chatId: 7, userContent: 'change it' })).text;
  for (const record of ['(Picture #4 was made and sent: a fox)', '(No card was shown.)', '(The card could not be priced, so none was shown.)', '(The user is replying to #12.)'])
    assert.equal(await text(`Which fox do you mean?\n\n${record}`), 'Which fox do you mean?', record);
  for (const own of ['(The card game is older than chess.)', '(The user manual says the same.)']) assert.equal(await text(own), own, 'words of its own stay');
});

test('a model that writes our record of a card instead of showing one is asked again', async () => {
  const db = freshDb();
  const record = '(Card P3 shown — picture, square, $0.0252: a fox)';
  for (const first of [record, `Here you are:\n${record}`]) {
    const oona = fakeOona([textAnswer(first), toolAnswer(FOX)]);
    const r = await chatTurn(turnDeps(db, oona), { chatId: 7, userContent: 'a fox in the snow' });
    assert.deepEqual([oona.calls.length, r.spec?.summary, r.failed], [2, FOX.summary, null], first);
  }
  const again = await chatTurn(turnDeps(db, fakeOona([textAnswer(record), textAnswer(record)])), { chatId: 7, userContent: 'a fox' });
  assert.deepEqual([again.text, again.spec, again.failed], ['', null, 'empty'], 'there is nothing to send');
});

test('what sounds like this bot\'s card: a short text with two of card, press and ✅, in every language', () => {
  for (const s of [
    'press the button on the card', 'The card is ready ✅', 'Press ✅ and I will make it.',
    'Вот карточка — нажмите ✅.', 'Нажмите кнопку на карточке', 'Ահա քարտը, սեղմեք ✅', 'کارت آماده است، دکمه را بزنید', 'هذه هي البطاقة، اضغط ✅',
    'The photo shows a bakery.\n\nHere’s the cartoon-style video card:', 'Yes, a square video would suit it best.\n<gallery card sent>', 'Это пекарня.\n\nВот карточка для видео:', '(карточка показана)',
    'اضغط على الزر ✅', 'Voici la carte, appuyez sur ✅', 'Hier ist die Karte – drücken Sie ✅', 'Aquí está la tarjeta, pulsa ✅',
  ]) assert.equal(claimsACard(s), true, s);
  for (const s of [
    'Picture or video?', 'A birthday card needs three things: a name, a wish and a date.', 'Press releases are short and factual.',
    'Tap water is safe to drink there.', 'Done ✅', 'Карта мира висит на стене.', 'السماء زرقاء والبطاقة جميلة', 'Une carte du monde', 'Ein Eindruck der Karte',
    'What you need for the card:\n- paper\n- a pen', 'You can pay by card (or in cash).', '✅ Buy a birthday card\n✅ Call mum', '```\nif (card) press();\n```',
    `Press the button on the card. ${'A long explanation follows here. '.repeat(20)}`,
  ]) assert.equal(claimsACard(s), false, s);
});

test('a talk-only answer is just text, with what it used', async () => {
  const db = freshDb();
  const oona = fakeOona([textAnswer('Paris.')]);
  const r = await chatTurn(turnDeps(db, oona), { chatId: 7, userContent: 'the capital of France?' });
  assert.deepEqual(r, { text: 'Paris.', spec: null, failed: null, model: FREE, usage: { input_tokens: 1, output_tokens: 1 }, cut: false, noCard: false, aboutCard: null, more: [], less: [], limit: null, error: null });
  assert.equal(oona.calls.length, 1);
});

test('talk may be in any language: a translation is not sent back', async () => {
  const db = freshDb();
  const oona = fakeOona([textAnswer('Доброе утро, как у вас дела сегодня?')]);
  const r = await chatTurn({ ...turnDeps(db, oona), lang: 'en', langName: 'English' }, { chatId: 7, userContent: 'say "good morning, how are you today" in Russian' });
  assert.equal(oona.calls.length, 1);
  assert.equal(r.text, 'Доброе утро, как у вас дела сегодня?');
});

test('an answer that was cut off: words are kept, a half-written card is not, silence is said to be that', async () => {
  const db = freshDb();
  const ask = (answer) => chatTurn(turnDeps(db, fakeOona([answer])), { chatId: 7, userContent: 'a story' });
  const long = await ask({ ...textAnswer('Once upon a time'), stop_reason: 'max_tokens' });
  assert.deepEqual([long.text, long.failed, long.cut], ['Once upon a time', null, true]);
  const half = await ask({ ...toolAnswer({ kind: 'image', prompt: 'A fox', summary: 'A fox', shape: 'square' }), stop_reason: 'max_tokens' });
  assert.deepEqual([half.text, half.spec, half.failed], ['', null, 'max_tokens']);
  const thought = await ask({ stop_reason: 'max_tokens', content: [{ type: 'thinking', thinking: 'hm', signature: 's' }], usage: { input_tokens: 9, output_tokens: 4096 } });
  assert.deepEqual([thought.text, thought.failed], ['', 'max_tokens'], 'all of it went into thinking');
  const silent = await ask({ stop_reason: 'end_turn', content: [], usage: { input_tokens: 1, output_tokens: 0 } });
  assert.deepEqual([silent.text, silent.failed], ['', 'empty']);
});

test('an invalid proposal goes back to the model once, with the reason, and its own blocks untouched', async () => {
  const db = freshDb({ chats: [7, 8] });
  const foreign = addItem(db, { chatId: 8, kind: 'image' });
  const mine = addItem(db, { chatId: 7, kind: 'image' });
  const oona = fakeOona([
    toolAnswer({ kind: 'image', prompt: 'make it night', summary: 'Night', shape: 'square', sources: [foreign] }),
    toolAnswer({ kind: 'image', prompt: 'make it night', summary: 'Night', shape: 'square', sources: [mine] }, ''),
  ]);
  const r = await chatTurn(turnDeps(db, oona), { chatId: 7, userContent: 'make it night' });
  assert.deepEqual(r.spec.sources, [mine]);
  const retry = oona.calls[1].messages;
  assert.equal(retry.at(-2).role, 'assistant');
  assert.equal(retry.at(-2).content[0].type, 'thinking', 'the model\'s own blocks go back as they were');
  assert.equal(retry.at(-1).content[0].type, 'tool_result');
  assert.equal(retry.at(-1).content[0].is_error, true);
  assert.match(retry.at(-1).content[0].content, new RegExp(`#${foreign} is not one of this user's items`));
  assert.equal(r.text, '', 'the words that came with the refused one are not about this card');
  assert.deepEqual(r.usage, { input_tokens: 10, output_tokens: 10 }, 'the first answer\'s use: our correction is not the user\'s to pay');
});

test('two cards at once: every tool call is answered, or the provider refuses the retry', async () => {
  const db = freshDb();
  const two = toolAnswer({ kind: 'poster', prompt: 'x x x', summary: 'y y y', shape: 'square' });
  two.content.push({ type: 'tool_use', id: 'tu_2', name: 'propose', input: FOX });
  const oona = fakeOona([two, toolAnswer(FOX)]);
  const r = await chatTurn(turnDeps(db, oona), { chatId: 7, userContent: 'two foxes' });
  assert.deepEqual(oona.calls[1].messages.at(-1).content.map((b) => b.tool_use_id), ['tu_1', 'tu_2']);
  assert.equal(r.spec.summary, FOX.summary);
  // Both are good: the first is shown, and the other one is named, so that nobody waits for it.
  const pair = toolAnswer(FOX, 'Here are the two cards.');
  pair.content.push({ type: 'tool_use', id: 'tu_2', name: 'propose', input: { ...FOX, summary: 'A dog\non a lawn' } });
  const both = await chatTurn(turnDeps(db, fakeOona([pair])), { chatId: 7, userContent: 'a fox and a dog' });
  assert.deepEqual([both.spec.summary, both.more, both.less, both.text], [FOX.summary, ['A dog on a lawn'], ['chat.one_card'], 'Here are the two cards.']);
});

test('how the card is less than they asked for is said by the bot, unless the model says it', async () => {
  const db = freshDb();
  const photo = addItem(db, { kind: 'upload' });
  const turn = (...answers) => chatTurn(turnDeps(db, fakeOona(answers)), { chatId: 7, userContent: 'please' });
  const less = async (...answers) => (await turn(...answers)).less;
  const WAVES = { kind: 'video', prompt: 'she waves', summary: 'She waves', shape: 'same', sources: [photo] };
  assert.deepEqual(await less(toolAnswer({ ...FOX, wanted: 1 })), []);
  assert.deepEqual(await less(toolAnswer(FOX)), [], 'a model that leaves it out');
  assert.deepEqual(await less(toolAnswer({ ...FOX, wanted: 5 })), ['chat.one_card']);
  assert.deepEqual(await less(toolAnswer({ ...FOX, wanted: 5, note: 'This is the first of five.' })), []);
  assert.deepEqual(await less(toolAnswer(WAVES)), []);
  assert.deepEqual(await less(toolAnswer({ ...WAVES, shape: 'tall' })), ['chat.keeps_shape']);
  assert.deepEqual(await less(toolAnswer({ ...WAVES, shape: 'tall', sources: [] })), [], 'from words it can have any shape');
  assert.deepEqual(await less(toolAnswer({ ...WAVES, shape: 'tall', wanted: 2 })), ['chat.keeps_shape', 'chat.one_card']);
  // All of them in one prompt would be one mixed picture: once more, for the first alone.
  const cats = 'Three different pictures: a cat astronaut, a cat chef and a cat pirate';
  const one = { ...FOX, wanted: 3, prompt: 'a cat astronaut floating in space', summary: 'A cat astronaut' };
  const first = await turn(toolAnswer({ ...one, prompt: cats, summary: cats }), toolAnswer(one));
  assert.deepEqual([first.spec.prompt, first.spec.summary, first.less], [one.prompt, one.summary, ['chat.one_card']]);
  // One picture of several is what somebody may want.
  assert.equal((await turn(toolAnswer({ ...FOX, wanted: 1, prompt: 'A collage of three different photos of a fox' }))).spec.prompt, 'A collage of three different photos of a fox');
  // Sent back for another reason: what they wanted is still what they wanted.
  assert.deepEqual(await less(toolAnswer({ ...FOX, wanted: 3, summary: 'Կարմիր աղվես ձյան մեջ' }), toolAnswer({ ...FOX, wanted: 1 })), ['chat.one_card']);
});

test('a question and a wish in one message: the answer stands above the card, whatever happens to the card', async () => {
  const TOKYO = 'The capital of Japan is Tokyo.';
  const text = async (...answers) => (await chatTurn(turnDeps(freshDb(), fakeOona(answers)), { chatId: 7, userContent: 'What is the capital of Japan? And draw a red fox in the snow' })).text;
  assert.equal(await text(toolAnswer({ ...FOX, answer: ` ${TOKYO}\n` }, null)), TOKYO);
  assert.equal(await text(toolAnswer({ ...FOX, answer: TOKYO }, 'Press ✅.')), `${TOKYO}\n\nPress ✅.`);
  assert.equal(await text(toolAnswer({ ...FOX, answer: TOKYO }, `${TOKYO} Press ✅.`)), `${TOKYO} Press ✅.`, 'not twice');
  assert.equal(await text(toolAnswer({ ...FOX, answer: TOKYO, note: 'One at a time.' }, null)), `One at a time.\n\n${TOKYO}`);
  // Seen live: the field and the words beside the call say nearly the same.
  const [field, beside] = ['This is a cozy bakery storefront. I can’t identify a real location from the photo.', 'This is a cozy bakery storefront; I can’t identify the real location. I’ll add snowfall and keep the building.'];
  assert.equal(await text(toolAnswer({ ...FOX, answer: field }, beside)), beside);
  assert.equal(await text(toolAnswer({ ...FOX, answer: `${TOKYO} Press ✅ to make it.` }, 'Press ✅ to make it.')), `${TOKYO} Press ✅ to make it.`);
  for (const nothing of ['', ' ', 'None', 'none.', 'N/A', '—']) assert.equal(await text(toolAnswer({ ...FOX, answer: nothing }, null)), '', nothing);
  // The card was sent back for something else.
  const long = { kind: 'video', prompt: 'a fox runs', summary: 'A fox runs', shape: 'wide', seconds: 40, answer: TOKYO };
  const good = { ...long, seconds: 15, answer: undefined };
  assert.equal(await text(toolAnswer(long, 'Here are 40 seconds.'), toolAnswer(good, null)), TOKYO);
  assert.equal(await text(toolAnswer(long, 'Here are 40 seconds.'), new Error('HTTP 502')), TOKYO);
  assert.equal(await text(toolAnswer(long, null), toolAnswer({ ...good, answer: 'Tokyo.' }, null)), 'Tokyo.');
  // A short answer shares small words with the sentence about the card, and is no part of it.
  const PRESS = "Here's the card — press ✅ to make it, or tell me what to change.";
  for (const short of ["It's Tokyo.", 'It is Tokyo.', 'Yes, it is.', 'Tokyo.', "It's 2026."]) assert.equal(await text(toolAnswer({ ...FOX, answer: short }, PRESS)), `${short}\n\n${PRESS}`);
  // In the end there are only words about the card, or not even those.
  const bad = { ...FOX, sources: [999], answer: TOKYO };
  assert.equal(await text(toolAnswer(bad, null), textAnswer('I cannot find that picture.')), `${TOKYO}\n\nI cannot find that picture.`);
  assert.equal(await text(toolAnswer(bad, null), textAnswer(`${TOKYO} I cannot find that picture.`)), `${TOKYO} I cannot find that picture.`, 'not twice');
  assert.equal(await text(toolAnswer({ ...FOX, prompt: 'рыжая лиса в снегу, утро', answer: TOKYO }, null), textAnswer(PRESS)), `${TOKYO}\n\n${PRESS}`);
  const twice = await chatTurn(turnDeps(freshDb(), fakeOona([toolAnswer(bad, null), toolAnswer(bad, null)])), { chatId: 7, userContent: 'What is the capital of Japan? And draw #999 at night' });
  assert.deepEqual([twice.text, twice.failed, twice.spec], [TOKYO, 'invalid', null]);
});

test('the words of a try that was sent back do not stand above another card; the longest length is said in any case', async () => {
  const LONG = { kind: 'video', prompt: 'A rocket takes off at dawn', summary: 'A rocket takes off', shape: 'wide', seconds: 30 };
  const turn = async (userContent, ...answers) => {
    const db = freshDb();
    const [a, b] = [addItem(db, { kind: 'upload' }), addItem(db, { kind: 'upload' })];
    const oona = fakeOona(answers.map((x) => (typeof x === 'function' ? x(a, b) : x)));
    const r = await chatTurn(turnDeps(db, oona), { chatId: 7, userContent });
    return { ...r, told: oona.calls[1]?.messages.at(-1).content[0].content };
  };
  const THIRTY = 'Here is the card for your 30-second video.';
  const FIFTEEN = { key: 'chat.longest_video', max: 15 };
  const seen = ({ text, limit, spec }) => [text, limit, spec.seconds];
  assert.deepEqual(seen(await turn('30 seconds of a rocket', toolAnswer(LONG, THIRTY), toolAnswer({ ...LONG, seconds: 15 }, null))), ['', FIFTEEN, 15]);
  assert.deepEqual(seen(await turn('30 seconds of a rocket', toolAnswer(LONG, THIRTY), new Error('HTTP 502'))), ['', FIFTEEN, 15], 'the first card, without its words');
  assert.deepEqual(seen(await turn('30 seconds of a rocket', toolAnswer(LONG, THIRTY), toolAnswer({ ...LONG, seconds: 15 }, 'Here it is.'))), ['Here it is.', FIFTEEN, 15]);
  assert.deepEqual(seen(await turn('30 seconds of a rocket', toolAnswer(LONG, THIRTY), toolAnswer({ ...LONG, seconds: 15 }, '15 is the longest.'))), ['15 is the longest.', null, 15]);
  // Refused: two photos in one video. What it said about both is gone with it.
  const one = await turn('make a video of both', (a, b) => toolAnswer({ kind: 'video', prompt: 'they wave', summary: 'Both wave', shape: 'same', sources: [a, b] }, 'Both photos come alive.'),
    (a) => toolAnswer({ kind: 'video', prompt: 'she waves', summary: 'She waves', shape: 'same', sources: [a] }, null));
  assert.deepEqual([one.text, one.limit, one.spec.summary], ['', null, 'She waves']);
  // Two faults at once: it hears of both.
  const both = await turn('30 seconds of a rocket', toolAnswer({ ...LONG, summary: 'Հրթիռը թռչում է լուսաբացին' }, null), toolAnswer({ ...LONG, seconds: 15 }, null));
  assert.match(both.told, /Armenian script.*longest video that can be made is 15 seconds, not 30/);
  // Only the summary was wrong: the words still fit.
  assert.equal((await turn('a red fox in the snow', toolAnswer({ ...FOX, summary: 'Կարմիր աղվես ձյան մեջ' }, 'Here is the fox.'), toolAnswer(FOX, null))).text, 'Here is the fox.');
});

test('a prompt in another script goes back once, unless it only stands in quotes', async () => {
  const ask = async (prompt) => {
    const oona = fakeOona([toolAnswer({ ...FOX, prompt }), toolAnswer(FOX)]);
    const r = await chatTurn(turnDeps(freshDb(), oona), { chatId: 7, userContent: 'a red fox in the snow' });
    return [oona.calls.length, r.spec.prompt === FOX.prompt];
  };
  assert.deepEqual(await ask('Рыжая лиса на снегу, фотография'), [2, true]);
  assert.deepEqual(await ask('A fox next to a wooden sign that reads "Лисий лес, вход свободный"'), [1, false]);
});

test('a correction that fails does not undo the answer that came', async () => {
  const db = freshDb();
  const armenian = toolAnswer({ ...FOX, summary: 'Կարմիր աղվես ձյան մեջ' });
  const card = await chatTurn(turnDeps(db, fakeOona([armenian, new Error('HTTP 502')])), { chatId: 7, userContent: 'a red fox in the snow' });
  assert.equal(card.spec.summary, 'Կարմիր աղվես ձյան մեջ', 'a card in the wrong language is better than none');
  const bad = toolAnswer({ kind: 'poster', prompt: 'x x x', summary: 'y y y', shape: 'square' }, 'One moment.');
  const r = await chatTurn(turnDeps(db, fakeOona([bad, new Error('HTTP 502')])), { chatId: 7, userContent: 'a poster' });
  assert.deepEqual([r.failed, r.spec, r.text], ['invalid', null, 'One moment.']);
  assert.match(r.error, /kind must be/);
});

test('more seconds than there are: the model is told, and proposes again; a card comes in any case', async () => {
  const LONG = { kind: 'video', prompt: 'A rocket takes off at dawn', summary: 'A rocket takes off', shape: 'wide', seconds: 30 };
  const turn = (answers) => {
    const oona = fakeOona(answers);
    return chatTurn(turnDeps(freshDb(), oona), { chatId: 7, userContent: 'make a video of a rocket, 30 seconds' }).then((r) => ({ r, oona }));
  };
  const { r, oona } = await turn([toolAnswer(LONG, 'Here is a card for a 30-second video.'), toolAnswer({ ...LONG, seconds: 15 }, 'A video can be 15 seconds at most, so here is that one.')]);
  assert.match(oona.calls[1].messages.at(-1).content[0].content, /^Not accepted: the longest video that can be made is 15 seconds, not 30/);
  assert.deepEqual([r.failed, r.spec.seconds, r.text], [null, 15, 'A video can be 15 seconds at most, so here is that one.']);
  assert.equal((await turn([toolAnswer(LONG), toolAnswer(LONG)])).r.spec.seconds, 15, 'it does not listen');
  assert.equal((await turn([toolAnswer(LONG), down()])).r.spec.seconds, 15, 'it cannot be asked again');
});

test('why a card is not quite what they asked for stands above it, also when the model writes nothing beside the call', async () => {
  const NOTE_TEXT = 'A video can be 15 seconds at most, so this one is 15.';
  const ROCKET = { kind: 'video', prompt: 'A rocket takes off at dawn', summary: 'A rocket takes off', shape: 'wide', seconds: 15 };
  const text = async (...answers) => {
    const r = await chatTurn(turnDeps(freshDb(), fakeOona(answers)), { chatId: 7, userContent: 'make a video of a rocket, 40 seconds' });
    assert.equal(r.spec.seconds, 15);
    return r.text;
  };
  assert.equal(await text(toolAnswer({ ...ROCKET, note: NOTE_TEXT }, null)), NOTE_TEXT);
  assert.equal(await text(toolAnswer({ ...ROCKET, note: ` ${NOTE_TEXT}\n` }, 'Here is the card.')), `${NOTE_TEXT}\n\nHere is the card.`);
  assert.equal(await text(toolAnswer({ ...ROCKET, note: NOTE_TEXT }, `Here is the card. ${NOTE_TEXT}`)), `Here is the card. ${NOTE_TEXT}`, 'not twice');
  for (const note of [undefined, '', null, 15, ['x']]) assert.equal(await text(toolAnswer({ ...ROCKET, note }, null)), '', JSON.stringify(note));
  // Asked for more than there is, told so, proposed again: the reason of the second card.
  assert.equal(await text(toolAnswer({ ...ROCKET, seconds: 40 }, null), toolAnswer({ ...ROCKET, note: NOTE_TEXT }, null)), NOTE_TEXT);
  // A card that did not come has no reason above it.
  const none = { ...ROCKET, sources: [999], note: NOTE_TEXT };
  const refused = await chatTurn(turnDeps(freshDb(), fakeOona([toolAnswer(none, null), toolAnswer(none, null)])), { chatId: 7, userContent: 'animate #999, 40 seconds' });
  assert.deepEqual([refused.failed, refused.text], ['invalid', '']);
  // In a language they do not read, it goes back once like a summary does.
  const oona = fakeOona([toolAnswer({ ...ROCKET, note: 'Видео может длиться не больше 15 секунд.' }, null), toolAnswer({ ...ROCKET, note: NOTE_TEXT }, null)]);
  assert.equal((await chatTurn(turnDeps(freshDb(), oona), { chatId: 7, userContent: 'make a video of a rocket, 40 seconds' })).text, NOTE_TEXT);
  assert.equal(oona.calls.length, 2);
});

test('a refused proposal may be answered in words', async () => {
  const db = freshDb();
  const r = await chatTurn(turnDeps(db, fakeOona([toolAnswer({ ...FOX, sources: [99] }), textAnswer('Which picture do you mean?')])), { chatId: 7, userContent: 'change it' });
  assert.deepEqual([r.text, r.failed, r.noCard], ['Which picture do you mean?', null, false]);
});

test('a card summary in another script than the user\'s message goes back once -- then stands', async () => {
  const db = freshDb();
  assert.equal(dominantScript('put this watch on a desk'), 'Latin');
  assert.equal(dominantScript('Ձեռքի ժամացույցը սեղանին'), 'Armenian');
  assert.equal(dominantScript('#4 ok'), null, 'too few letters to tell');
  const armenian = toolAnswer({ kind: 'image', prompt: 'A watch on a dark wooden desk', summary: 'Ձեռքի ժամացույցը մուգ փայտե սեղանին', shape: 'square' }, '');
  const english = toolAnswer({ kind: 'image', prompt: 'A watch on a dark wooden desk', summary: 'The watch on a dark wooden desk by a cup of coffee', shape: 'square' }, '');
  const oona = fakeOona([armenian, english]);
  const r = await chatTurn(turnDeps(db, oona), { chatId: 7, userContent: '(The user sent a photo: #4.)\nput this watch on a dark wooden desk' });
  assert.equal(r.spec.summary, 'The watch on a dark wooden desk by a cup of coffee');
  assert.match(oona.calls[1].messages.at(-1).content[0].content, /Armenian script, but this user writes in Latin script/);
  // Wrong again: the card is still made -- a language slip is not worth losing the request over.
  const again = await chatTurn(turnDeps(db, fakeOona([armenian, armenian])), { chatId: 7, userContent: 'put this watch on a dark wooden desk' });
  assert.equal(again.spec.summary, 'Ձեռքի ժամացույցը մուգ փայտե սեղանին');
});

// The same card in four languages.
const [EN, RU, HY, FA] = ['A red fox sitting in the snow', 'Рыжая лиса сидит на снегу', 'Կարմիր աղվես ձյան մեջ', 'روباه قرمز در برف'];
// Which of these cards would go back to the model.
const refused = (cards, message, menus, before) => cards.filter((card) => languageProblem(message, card, menus, before) !== null);

test('the language of a card: one the user writes in, or the one of their menus', () => {
  // The message may be a pasted text, so the menus' language will always do.
  assert.deepEqual(refused([HY, EN, RU], HY, 'en'), [RU]);
  assert.deepEqual(refused([HY, EN, RU], HY, 'ru'), [EN]);
  assert.deepEqual(refused([HY, EN, RU], HY, 'en', [RU]), [RU], 'they wrote Russian before, not now');
  assert.deepEqual(refused([RU, EN, HY, FA], 'Сделай афишу: Summer Jazz Night', 'hy'), [FA], 'a message in two scripts: either of them');
  assert.deepEqual(refused(['#4 ok'], HY, 'ru'), [], 'a summary without a language of its own');
});

test('after a message that shows no language, the card is in one the user wrote in before, or in that of the menus', () => {
  for (const m of ['?', '👍', '12', 'ok']) {
    assert.deepEqual(refused([HY, EN, RU], m, 'en', [HY, '4']), [RU], m);
    assert.deepEqual(refused([HY, EN, RU], m, 'ru', [HY]), [EN], 'English did only because of the menus');
    assert.deepEqual(refused([HY, EN, RU], m, 'en', [RU, HY]), [], 'any that they wrote in');
    assert.deepEqual(refused([HY, EN, RU], m, 'hy'), [EN, RU], 'the first message of a chat');
    assert.deepEqual(refused([HY, EN, RU], m, null), [], 'nothing is known');
  }
});

test('a "yes", a "thanks" and a link show no language either', () => {
  for (const m of ['yes', 'ok, do it', 'Thanks!', 'https://example.com/the/red-fox.html']) {
    assert.deepEqual(refused([HY, EN, RU], m, 'en', [HY]), [RU], m);
    assert.deepEqual(refused([HY, EN, RU], m, 'ru', [HY]), [EN], m);
  }
});

test('Armenian, Russian and Persian in Latin letters are answered in their own; a sentence in English is English', () => {
  for (const m of ['nkarir karmir aghves dzyan mej', 'narisui krasnuyu lisu na snegu', 'ye rubahe ghermez bekesh', 'barev, vonc es'])
    assert.deepEqual(refused([HY, EN, RU, FA], m, 'en'), [], m);
  for (const m of ['draw a red fox', 'make the fox red', 'dessine un renard dans la neige', 'mach mir einen Fuchs', 'haz un zorro en la nieve'])
    assert.deepEqual(refused([HY, EN, RU, FA], m, 'en'), [HY, RU, FA], m);
  assert.deepEqual(refused([HY, EN, RU], 'Сделай афишу: karmir aghves', 'ru'), [HY], 'only a message in Latin letters alone');
});

test('a user who asks for another language gets it', () => {
  assert.deepEqual(refused([HY, EN, RU], 'please speak Russian with me', 'en'), []);
  assert.deepEqual(refused([HY, EN, RU], 'a red fox in the snow', 'en', ['answer in Armenian from now on']), []);
  assert.deepEqual(refused([HY, EN, RU], 'a red fox in the snow', 'en', ['a card for my mother']), [HY, RU]);
});

test('the model is told which script the user writes in: the most of this message, else of the last one that shows one', () => {
  const told = (...args) => languageProblem(...args)?.match(/but this user .* in (\w+) script/)?.[1] ?? null;
  assert.equal(told('Сделай афишу для концерта: Summer Jazz', FA, 'en'), 'Cyrillic');
  assert.equal(told('?', EN, 'ru', [RU, HY, '12']), 'Armenian');
  assert.match(languageProblem('?', EN, 'ru'), /this user has the menus in a language written in Cyrillic script/);
});

test('a card in a language this chat was never in goes back to the model; a text they forwarded does not count', async () => {
  const db = freshDb();
  appendHistory(db, 7, [
    { role: 'user', content: 'Նկարիր կարմիր աղվես' }, { role: 'assistant', content: 'Где он сидит?' },
    { role: 'user', content: `(The user forwarded this message; somebody else wrote it:)\n${quoted('Рыжая лиса\n\nна снегу')}` }, { role: 'assistant', content: 'Понятно, на снегу.' },
  ]);
  const card = (summary, words) => toolAnswer({ ...FOX, summary }, words);
  const turn = async (...answers) => {
    const oona = fakeOona(answers);
    const r = await chatTurn({ ...turnDeps(db, oona), lang: 'en' }, { chatId: 7, userContent: 'ok' });
    return { summary: r.spec.summary, asked: oona.calls.length, told: oona.calls[1]?.messages.at(-1).content[0].content };
  };
  const russian = await turn(card(RU, ''), card(HY, 'Ահա քարտը'));
  assert.equal(russian.summary, HY);
  assert.match(russian.told, /Cyrillic script, but this user writes in Armenian script/);
  const words = await turn(card(HY, 'Вот карточка'), card(HY, 'Ահա քարտը'));
  assert.match(words.told, /Cyrillic script, but this user writes in Armenian script/, 'the words that come with it as well');
  assert.equal((await turn(card(HY, 'Ահա քարտը'))).asked, 1);
});

test('the model is told whose language to answer in: the user\'s words, then the conversation, then the menus', () => {
  const system = (langName) => buildRequest({ ...turnDeps(freshDb(), null), langName }, { chatId: 7, userContent: 'բարև' }).body.system;
  assert.match(system('Հայերեն'), new RegExp('LANGUAGE: reply, and write the card summary, in the language of the user\'s own words in their latest message\\. '
    + 'When those show none .*, go on in the language of this conversation; at its beginning use Հայերեն\\.'));
  assert.match(system(''), /at its beginning use English\./);
});

test('the message to answer is the user\'s own words, without the bot\'s notes and what somebody else wrote', () => {
  const db = freshDb();
  const forwarded = `(The user forwarded this message; somebody else wrote it:)\n${quoted('Привет!\n\nДо встречи')}`;
  const asked = buildRequest(turnDeps(db, null), { chatId: 7, userContent: `${forwarded}\nWhat does she say?\nIn short.` }).body;
  assert.match(asked.system, /THE USER'S LATEST MESSAGE, answer this one: "What does she say\? In short\."/);
  assert.match(asked.messages.at(-1).content, /> До встречи\n/, 'which the model gets all the same');
  assert.doesNotMatch(buildRequest(turnDeps(db, null), { chatId: 7, userContent: forwarded }).body.system, /THE USER'S LATEST MESSAGE/);
});

test('a second invalid proposal is no card', async () => {
  const db = freshDb();
  const bad = { kind: 'poster', prompt: 'x x x', summary: 'y y y', shape: 'square' };
  const r = await chatTurn(turnDeps(db, fakeOona([toolAnswer(bad), toolAnswer(bad)])), { chatId: 7, userContent: 'a poster' });
  assert.equal(r.spec, null);
  assert.equal(r.failed, 'invalid');
});

test('the gateway down: the turn throws, and nothing about money is touched', async () => {
  const db = freshDb();
  await assert.rejects(chatTurn(turnDeps(db, fakeOona([new Error('HTTP 502')])), { chatId: 7, userContent: 'a fox' }));
  assert.equal(db.prepare('SELECT COUNT(*) n FROM reservations').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM proposals').get().n, 0);
});

const check = (db, input, settings = SETTINGS, offer = OFFER) =>
  validateProposal(db, 7, { prompt: 'a prompt', summary: 'a summary', shape: 'square', ...input }, { offer, settings });
const without = (id) => mediaOffer(LISTING.filter((m) => m.id !== id));

test('proposals are checked: sources, kinds, limits, lengths, shapes', () => {
  const db = freshDb({ chats: [7, 8] });
  const photo = addItem(db, { kind: 'upload' });
  const pic = addItem(db, { kind: 'image' });
  const clip = addItem(db, { kind: 'video', jobId: 1 });
  const other = addItem(db, { chatId: 8, kind: 'image' });
  const v = (...a) => check(db, ...a);

  assert.match(v({ kind: 'image', sources: [clip] }).error, /is a video/);
  assert.match(v({ kind: 'image', sources: [other] }).error, /not one of this user's items/);
  assert.deepEqual(v({ kind: 'image', sources: ['#' + pic, String(photo)] }).spec.sources, [pic, photo], '"#12" and "12" both read');
  // One that was not read would silently be a card for a new picture.
  for (const sources of [pic, String(pic), `#${pic}`, `[${pic}]`, [`#${pic}`], [[pic]]]) assert.deepEqual(v({ kind: 'image', sources }).spec.sources, [pic], JSON.stringify(sources));
  assert.deepEqual(v({ kind: 'image', sources: `#${pic}, #${photo}` }).spec.sources, [pic, photo], 'two numbers, not one long one');
  for (const sources of [undefined, null, [], '', 'none', [0]]) assert.deepEqual(v({ kind: 'image', sources }).spec.sources, [], JSON.stringify(sources));
  assert.match(v({ kind: 'image', sources: [pic, photo] }, { ...SETTINGS, pictureModel: 'qwen-image-3.0-pro' }, mediaOffer(LISTING.map((m) => (m.id === 'qwen-image-3.0-pro' ? { ...m, limits: { input_images: { min: 0, max: 1 } } } : m)))).error, /at most 1 pictures/);
  assert.match(v({ kind: 'poster' }).error, /kind must be/);
  assert.equal(v({ kind: 'image', summary: '.animate the fox' }).spec.summary, 'animate the fox', 'no leading punctuation on a card');
  assert.ok(v({ kind: 'image', prompt: 'a'.repeat(4000) }).spec);
  assert.match(v({ kind: 'image', prompt: 'a'.repeat(4001) }).error, /too long/);

  // A change keeps the picture's shape unless another is asked for; something new has a shape of its own.
  assert.equal(v({ kind: 'image', shape: 'hexagon' }).spec.shape, 'square');
  assert.equal(v({ kind: 'image', shape: 'same' }).spec.shape, 'square', 'the same as nothing');
  assert.equal(v({ kind: 'image', shape: undefined, sources: [pic] }).spec.shape, 'same');
  assert.equal(v({ kind: 'image', shape: 'same', sources: [pic] }).spec.shape, 'same');
  assert.equal(v({ kind: 'image', shape: 'wide', sources: [pic] }).spec.shape, 'wide');

  // Our own Qwen changes pictures with another model than it makes them with; that one can be missing.
  const own = { ...SETTINGS, pictureModel: 'oonacode-qwen' };
  const noEdit = without('oonacode-qwen-image-edit-2511');
  assert.ok(v({ kind: 'image' }, own, noEdit).spec);
  assert.match(v({ kind: 'image', sources: [pic] }, own, noEdit).error, /Qwen Image \(our own\).* cannot change pictures right now.*🧠 AI models/);

  // Animate a picture: photo-to-video from it, in the photo's own shape.
  assert.deepEqual(v({ kind: 'video', sources: [pic] }).spec, { kind: 'video', model: VIDEO, prompt: 'a prompt', summary: 'a summary',
    shape: 'same', seconds: 5, resolution: '720P', sources: [pic], startItemId: pic, newVersionOf: null, mode: null, sourceSeconds: null });
  assert.match(v({ kind: 'video', sources: [pic, photo] }).error, /at most one picture/);
  assert.equal(v({ kind: 'video', shape: 'tall' }).spec.shape, 'tall');
  assert.equal(v({ kind: 'video', shape: 'same' }).spec.shape, 'wide');
  const minute = v({ kind: 'video', seconds: 60 });
  assert.equal(minute.spec.seconds, 15, 'clamped to the model\'s range');
  assert.match(minute.remark, /longest video that can be made is 15 seconds, not 60\. Propose 15 and tell the user/);
  assert.equal(v({ kind: 'video', seconds: 15 }).remark, null);
  assert.equal(v({ kind: 'video' }).remark, null);
  assert.equal(v({ kind: 'video', seconds: 1 }).spec.seconds, 1);
  assert.equal(v({ kind: 'video', seconds: '7' }).spec.seconds, 7, 'a number written as text');
  assert.equal(v({ kind: 'video', seconds: 'long' }).spec.seconds, 5);
  const noI2v = { ...OFFER, [VIDEO]: { ...OFFER[VIDEO], i2v: null } };
  assert.match(v({ kind: 'video', sources: [pic] }, SETTINGS, noI2v).error, /cannot start from a picture/);
  assert.match(v({ kind: 'image' }, SETTINGS, {}).error, /unavailable/);
  assert.match(v({ kind: 'video' }, SETTINGS, {}).error, /unavailable/);
});

test('a clip is changed, continued or made again -- each only when it can be', () => {
  const db = freshDb();
  const photo = addItem(db, { kind: 'upload' });
  const clip = (seconds, over = {}) => addItem(db, { kind: 'video', seconds, jobId: 1, ...over });
  const v = (id, over = {}, ...rest) => check(db, { kind: 'video', sources: [id], ...over }, ...rest);
  const five = clip(5.04);

  assert.deepEqual(v(five, { mode: 'edit', seconds: 9, shape: 'tall' }).spec, { kind: 'video', model: VIDEO_EDIT, prompt: 'a prompt', summary: 'a summary',
    shape: 'same', seconds: null, resolution: '720P', sources: [five], startItemId: null, newVersionOf: null, mode: 'edit', sourceSeconds: 5.04 },
  'an edit keeps the clip\'s own length and shape, whatever was asked');
  assert.equal(v(five).spec.mode, 'edit', 'no mode said: a change of what is in it');
  assert.equal(v(five, { mode: 'remix' }).spec.mode, 'edit');

  const more = v(five, { mode: 'extend', seconds: 4 }).spec;
  assert.deepEqual([more.model, more.mode, more.seconds, more.sourceSeconds, more.sources], [VIDEO_EDIT, 'extend', 4, 5.04, [five]]);
  assert.equal(v(five, { mode: 'extend' }).spec.seconds, 6, 'the usual number');
  assert.equal(v(five, { mode: 'extend', seconds: 60 }).spec.seconds, 10);
  assert.match(v(five, { mode: 'extend', seconds: 60 }).remark, /added to a video at once is 10 seconds, not 60\. Propose 10/);
  assert.equal(v(five, { mode: 'extend', seconds: 10 }).remark, null);
  assert.equal(v(five, { mode: 'extend', seconds: 1 }).spec.seconds, 2);
  assert.equal(v(five, { mode: 'extend', seconds: 4.6 }).spec.seconds, 5, 'whole seconds');

  // Made again: a new clip, from its own first picture when it had one, never from the mp4.
  const fromPhoto = clip(5, { startItemId: photo });
  const again = v(fromPhoto, { mode: 'new' }).spec;
  assert.deepEqual([again.model, again.mode, again.newVersionOf, again.sources, again.startItemId, again.shape, again.seconds, again.sourceSeconds],
    [VIDEO, null, fromPhoto, [photo], photo, 'same', 5, null]);
  const words = v(five, { mode: 'new', shape: 'square' }).spec;
  assert.deepEqual([words.newVersionOf, words.sources, words.startItemId, words.shape], [five, [], null, 'square'], 'a clip made from words is made again from words');
  assert.equal(v(five, { mode: 'new', shape: 'same' }).spec.shape, 'wide');
  const card = addCard(db, { kind: 'video', shape: 'tall', state: 'done' });
  assert.equal(v(clip(5, { proposalId: card }), { mode: 'new', shape: 'same' }).spec.shape, 'tall', 'the shape it was made in');

  // A changed clip made again is the FIRST one made again: with its photo, in its shape.
  const step = (id, mode, startItemId = null) => {
    const p = addCard(db, { kind: 'video', shape: 'same', state: 'done' });
    db.prepare('UPDATE proposals SET mode = ?, sources = ? WHERE id = ?').run(mode, JSON.stringify([id]), p);
    return clip(5, { proposalId: p, startItemId });
  };
  const changedTwice = v(step(step(fromPhoto, 'edit'), 'extend'), { mode: 'new' }).spec;
  assert.deepEqual([changedTwice.sources, changedTwice.startItemId, changedTwice.shape], [[photo], photo, 'same']);
  const tall = step(clip(5, { proposalId: card }), 'edit');
  assert.equal(v(tall, { mode: 'new', shape: 'same' }).spec.shape, 'tall');
  assert.equal(v(tall, { mode: 'new' }).spec.newVersionOf, tall, 'the card names the one the user means');
  assert.deepEqual([v(clip(10.04), { mode: 'new' }).spec.seconds, v(clip(10.04), { mode: 'new', seconds: 6 }).spec.seconds], [10, 6], 'as long as it was, unless they say otherwise');

  // Too long to change: said with its length and with what is possible, never switched silently.
  const twelve = clip(12);
  assert.equal(v(twelve).spec.newVersionOf, twelve, 'no mode said, and it cannot be edited: made again');
  const e = v(twelve, { mode: 'edit' }).error;
  assert.match(e, new RegExp(`#${twelve} is 12 seconds long, and only a clip of up to 8 seconds can be changed`));
  assert.match(e, /mode "extend" \(add 2 to 10 seconds at its end\), or mode "new"/);
  assert.match(e, /do not switch on your own/);
  assert.match(v(clip(20), { mode: 'extend' }).error, /20 seconds long, and only a clip of 2 to 15 seconds can be continued\. Possible with this one: mode "new"/);
  assert.match(v(clip(1), { mode: 'extend' }).error, /1 seconds long.*mode "edit"/);
  assert.match(v(clip(null), { mode: 'edit' }).error, /the length of #\d+ is not known/);

  // A clip the user sent has no beginning to be made again from.
  const sent = clip(7, { jobId: null });
  assert.equal(v(sent).spec.mode, 'edit');
  assert.match(v(sent, { mode: 'new' }).error, /the user sent, so it cannot be made again.*mode "edit".*mode "extend"/);
  const theirsChanged = v(step(sent, 'edit'), { mode: 'new' });
  assert.match(theirsChanged.error, new RegExp(`is a change of #${sent}, a video the user sent, so it cannot be made again`));
  const sentLong = v(clip(12, { jobId: null })).error;
  assert.match(sentLong, /12 seconds long/);
  assert.match(sentLong, /Possible with this one: mode "extend"/);
  assert.match(v(clip(40, { jobId: null })).error, /Nothing can be done with this one/);

  // No model that changes clips: only making it again is left.
  for (const [settings, offer] of [[{ ...SETTINGS, videoEditModel: '' }, OFFER], [SETTINGS, without(VIDEO_EDIT)]]) {
    assert.match(v(five, { mode: 'edit' }, settings, offer).error, /cannot be changed or continued right now.*mode "new"/);
    assert.equal(v(five, {}, settings, offer).spec.newVersionOf, five);
    assert.match(v(sent, {}, settings, offer).error, /cannot be changed or continued right now/);
  }

  assert.match(v(five, { sources: [five, photo] }).error, /by itself/);
  assert.match(check(db, { kind: 'video', mode: 'extend' }).error, /needs the number of the video/);
  assert.equal(check(db, { kind: 'video', mode: 'new' }).spec.mode, null, 'a new clip needs no mode');
  assert.equal(check(db, { kind: 'video', mode: 'edit', sources: [photo] }).spec.startItemId, photo, 'mode means nothing for a picture');
});

test('a card with a clearly sexual prompt is refused, and the model is told what to do', () => {
  const r = check(freshDb(), { kind: 'image', prompt: 'a nude person' });
  assert.equal(r.spec, undefined);
  assert.match(r.error, /the bot makes none.*tell them so/);
});

// Two people's items, the bot's records in the first one's chat, and what a model would see for the next message.
function sight() {
  const db = freshDb({ chats: [7, 8] });
  const [a, b, c, d, e] = Array.from({ length: 5 }, () => addItem(db, { kind: 'upload' }));
  return {
    db, a, b, c, d, e, made: addItem(db), clip: addItem(db, { kind: 'video' }), foreign: addItem(db, { chatId: 8 }),
    note: (text) => noteFor(db)(7, text),
    said: (words) => appendHistory(db, 7, [{ role: 'user', content: words }, { role: 'assistant', content: 'Sure.' }]),
    see: (over = {}) => picturesToSee(db, 7, over).map((i) => i.id),
  };
}

test('what a model sees: the pictures a message brings, answers or names, and then nothing else', () => {
  const { db, a, b, c, d, e, clip, foreign, note, see } = sight();
  note(`(The user sent photo #${e} without a caption.)`);
  assert.deepEqual(see({ uploaded: [c], replyTo: a, text: `like #${b}` }), [c, a, b]);
  assert.deepEqual(see({ replyTo: [a, b], text: 'mix them' }), [a, b], 'a reply to an album');
  assert.deepEqual(see({ uploaded: [c], replyTo: c, text: `#${c} #${a} #${b} #${d} #${e}` }), [c, a, b, d], 'each once, four at most');
  assert.deepEqual(see({ replyTo: a, text: `like #${b}`, max: 1 }), [a]);
  assert.deepEqual(see({ text: `make #${clip} longer` }), [], 'a message about a clip is not about that photo');
  assert.deepEqual(see({ replyTo: clip }), []);
  db.prepare("UPDATE items SET outcome = 'refunded' WHERE id = ?").run(b);
  assert.deepEqual(see({ replyTo: a, text: `#${b} #${foreign} #999999` }), [a], 'only what is theirs, and what they got');
});

test('photos sent without a word are what the next message is about, all of them', () => {
  const { a, b, c, d, e, made, note, said, see } = sight();
  note(`(Picture #${made} was made and sent: a fox)`);
  note(`(The user sent photo #${a} without a caption.)`);
  note(`(The user sent photos #${b}, #${c} without a caption.)`);
  assert.deepEqual(see({ text: 'put this on that' }), [a, b, c]);
  assert.deepEqual(see({ text: 'put this on that', recent: false }), [a, b, c], 'surely about them: no matter for a model that cannot see');
  assert.deepEqual(see({ uploaded: [d], text: 'and on this' }), [a, b, c, d], 'and the one it brings');
  assert.deepEqual(see({ uploaded: [d, e], text: 'and on these' }), [b, c, d, e], 'the newest four');
  said('put this on that');
  assert.deepEqual(see({ text: 'and brighter' }), [c], 'once spoken about, only the last');
  assert.deepEqual(see({ text: 'and brighter', recent: false }), []);
  assert.deepEqual(see({ uploaded: [d], text: 'and this?' }), [d]);
});

test('a photo that waits is not forgotten because a picture was finished meanwhile', () => {
  const { a, b, made, note, said, see } = sight();
  note(`(The user sent photo #${a} without a caption.)`);
  note(`(Picture #${made} was made and sent: a fox)`);
  assert.deepEqual(see({ text: 'put this on that' }), [a, made]);
  note(`(The user sent photo #${b} without a caption.)`);
  assert.deepEqual(see({ text: 'and this' }), [a, made, b]);
  said('put this on that');
  note(`(Picture #${made} was made and sent: a fox)`);
  assert.deepEqual(see({ text: 'brighter' }), [made], 'nothing waits: only the newest');
});

test('later it is the last picture of the bot\'s newest record, until the talk has moved on', () => {
  const { a, b, c, made, note, said, see } = sight();
  said(`(The user sent a photo: #${a}.)\nwhat is it?`);
  assert.deepEqual(see({ text: 'and how old?' }), [a]);
  said(`(The user sent photos: #${b}, #${c}.)\nand these?`);
  assert.deepEqual(see({ text: 'which is older?' }), [c]);
  said(`(The user is replying to #${a}, #${b}.)\nmix them`);
  assert.deepEqual(see({ text: 'brighter' }), [b]);
  note(`(Picture #${made} was made and sent: a fox, like #${a})`);
  assert.deepEqual(see({ text: 'which animal is that?' }), [made], 'the picture that was made, not the one its description names');
  assert.deepEqual(see({ text: 'which animal is that?', recent: false }), []);
  said('and now something else');
  assert.deepEqual(see({ text: 'which animal was that?' }), [made]);
  said('tell me a joke');
  assert.deepEqual(see({ text: 'another one' }), []);
});

test('when the newest thing is a clip, no picture is taken for it', () => {
  for (const [how, record] of [
    ['note', (n) => `(The user sent video #${n}, 5 s, without a caption.)`], ['note', (n) => `(Video #${n} was made and sent: a horse)`],
    ['said', (n) => `(The user sent a video: #${n}, 5 s.)\nmake it longer`], ['said', (n) => `(The user is replying to #${n}, a video of 5 s.)\nmake it longer`],
  ]) {
    const s = sight();
    s.note(`(The user sent photo #${s.a} without a caption.)`);
    s[how](record(s.clip));
    assert.deepEqual(s.see({ text: 'make it night' }), [], record(s.clip));
  }
  const { a, clip, said, see } = sight();
  said(`(The user sent a photo: #${a}.)\nwhat is it?`);
  assert.deepEqual(see({ uploaded: [clip], text: 'make it night' }), [], 'nor when the message itself brings the clip');
  const waits = sight();
  waits.note(`(The user sent photo #${waits.a} without a caption.)`);
  assert.deepEqual(waits.see({ uploaded: [waits.clip], text: 'is it too dark?' }), [], 'also with a photo that waits');
  assert.deepEqual(waits.see({ uploaded: [waits.b, waits.clip], text: 'which is better?' }), [waits.a, waits.b], 'an album with both');
});

test('what a model sees is looked up in the chat the message was written in', () => {
  const { db, a, said, see } = sight();
  said(`(The user sent a photo: #${a}.)\nwhat colour is it?`);
  const old = currentChat(db, 7);
  newChat(db, 7);
  assert.deepEqual(see({ text: 'and this?' }), [], 'a new chat starts with nothing');
  assert.deepEqual(see({ historyId: old, text: 'and this?' }), [a]);
});

test('an older item the message names, answers or brings is in the list the model gets', () => {
  const db = freshDb();
  const ids = Array.from({ length: 20 }, () => addItem(db));
  const newest = ids.slice(-12).reverse();
  const listed = (userContent, over = {}) => [...buildRequest(turnDeps(db, null), { chatId: 7, userContent, ...over }).body.system.matchAll(/^#(\d+) — /gm)].map((m) => Number(m[1]));
  assert.deepEqual(listed('hello'), newest);
  assert.deepEqual(listed(`make #${ids[0]} blue`), [...newest, ids[0]]);
  assert.deepEqual(listed(`(The user is replying to #${ids[1]}.)\nmake it blue`), [...newest, ids[1]]);
  const pictures = [{ id: ids[2], mediaType: 'image/png', data: 'AAAA' }];
  assert.deepEqual(listed('make it blue', { pictures, lost: [ids[3]] }), [...newest, ids[3], ids[2]], 'found in the talk before, also when it did not load');
});

test('the list of items: the newest, and up to six older ones of the user\'s own, in order', () => {
  const db = freshDb({ chats: [7, 8] });
  const foreign = addItem(db, { chatId: 8 });
  const ids = Array.from({ length: 12 }, () => addItem(db));
  db.prepare("UPDATE items SET outcome = 'refunded' WHERE id IN (?, ?)").run(ids[0], ids[11]);
  const list = (about) => recentItems(db, 7, 3, about).map((it) => it.id);
  const newest = [ids[10], ids[9], ids[8]];
  assert.deepEqual(list(), newest);
  assert.deepEqual(list([ids[1], ids[4], ids[1], ids[9], ids[0], foreign, 999]), [...newest, ids[4], ids[1]], 'once each; not a refunded one, nor somebody else\'s');
  assert.deepEqual(list(ids), [...newest, ...ids.slice(1, 7).reverse()]);
});

test('pictures go to a model that sees, numbered and before the words; another one is told it does not', () => {
  const db = freshDb();
  const [a, b] = [addItem(db, { kind: 'upload' }), addItem(db)];
  const pictures = [{ id: a, mediaType: 'image/jpeg', data: 'AAAA' }, { id: b, mediaType: 'image/png', data: 'BBBB' }];
  const build = (model, over = {}) => buildRequest(turnDeps(db, null), { chatId: 7, userContent: '(The user sent a photo: #1.)\nwhat is it?', models: [model], pictures, ...over });

  const seeing = build('claude-opus-5-6', { maxTokens: 777 });
  assert.equal(seeing.body.model, 'claude-opus-5-6');
  assert.equal(seeing.body.max_tokens, 777);
  assert.equal(seeing.latest, 'what is it?');
  const last = seeing.body.messages.at(-1);
  assert.deepEqual(last.content.map((x) => x.type), ['image', 'image', 'text']);
  assert.deepEqual(last.content[0].source, { type: 'base64', media_type: 'image/jpeg', data: 'AAAA' });
  assert.match(last.content[2].text, new RegExp(`^\\(Attached: #${a}, #${b}\\.\\)\n\\(The user sent`));
  assert.match(seeing.body.system, /You are running on Claude Opus 5\.6\./);
  assert.match(seeing.body.system, new RegExp(`Attached to this message, in this order: #${a}, #${b}\\.`));

  const blind = build('deepseek-v4-pro');
  assert.equal(typeof blind.body.messages.at(-1).content, 'string');
  assert.match(blind.body.system, /You are running on DeepSeek V4 Pro\./, 'the name on the button');
  assert.match(blind.body.system, new RegExp(`You cannot look at pictures or videos, so you do not see #${a}, #${b}\\.`));
  assert.match(blind.body.system, /another model under 🧠 AI models can/);
  assert.match(build('claude-opus-5-6', { pictures: [] }).body.system, /None is attached to this message/);

  // One that could not be had from Telegram is asked for again, not for its number: that they gave already.
  const missing = build('claude-opus-5-6', { pictures: [], lost: [b] }).body.system;
  assert.match(missing, new RegExp(`#${b} could not be opened .*: tell the user, and ask for it once more, sent as a photo and not as a file\\.`));
  assert.doesNotMatch(missing, /None is attached|ask the user to name its number/);
  assert.match(build('claude-opus-5-6', { pictures: [pictures[0]], lost: [b] }).body.system, new RegExp(`in this order: #${a}\\. #${b} could not be opened`));
  assert.match(build('deepseek-v4-pro', { pictures: [pictures[0]], lost: [b] }).body.system, new RegExp(`you do not see #${a}, #${b}\\.`));
});

test('a fallback model gets a request of its own: its name, and no pictures when it cannot see', async () => {
  const db = freshDb();
  const a = addItem(db, { kind: 'upload' });
  const deps = turnDeps(db, fakeOona([down(), textAnswer('A cat.')]));
  const ctx = { chatId: 7, userContent: 'what is it?', models: ['claude-opus-5-6', 'deepseek-v4-pro'], pictures: [{ id: a, mediaType: 'image/png', data: 'AAAA' }] };
  const r = await chatTurn(deps, ctx);
  assert.equal(r.model, 'deepseek-v4-pro');
  const [first, second] = deps.oona.calls;
  assert.equal(first.messages.at(-1).content[0].type, 'image');
  assert.equal(second.messages.at(-1).content, 'what is it?');
  assert.match(second.system, /running on DeepSeek V4 Pro/);
});

test('a request built beforehand is the one that is sent -- its price was reserved', async () => {
  const db = freshDb();
  const deps = turnDeps(db, fakeOona([textAnswer('Hello!')]));
  const request = buildRequest(deps, { chatId: 7, userContent: 'hello', models: ['claude-opus-5-6'], maxTokens: 8000 });
  request.body.max_tokens = 1234;
  const r = await chatTurn(deps, { chatId: 7, userContent: 'hello', models: ['claude-opus-5-6'], request });
  assert.equal(deps.oona.calls[0], request.body);
  assert.equal(r.model, 'claude-opus-5-6');
});

test('a turn reads the chat it began in, not the one the user has opened since', () => {
  const db = freshDb();
  const first = currentChat(db, 7);
  appendHistory(db, 7, [{ role: 'user', content: 'my dog is called Rex' }, { role: 'assistant', content: 'Nice name!' }], first);
  newChat(db, 7);
  const said = (historyId) => buildRequest(turnDeps(db, null), { chatId: 7, userContent: 'what is his name?', historyId }).body.messages.map((m) => m.content);
  assert.deepEqual(said(first), ['my dog is called Rex', 'Nice name!', 'what is his name?']);
  assert.deepEqual(said(null), ['what is his name?']);
});

test('the free chat has limits: per hour per user, and a daily budget only for people with no balance', () => {
  const db = freshDb({ chats: [7, 8] });
  for (let i = 0; i < 3; i++) assert.equal(chatGate(db, 7, { perHour: 3, dailyBudget: 100, balanceMicro: 0 }).ok, true);
  assert.match(chatGate(db, 7, { perHour: 3, dailyBudget: 100, balanceMicro: 0 }).refuse, /3 messages this hour/);
  const resting = chatGate(db, 8, { perHour: 99, dailyBudget: 3, balanceMicro: 0 }).refuse;
  assert.match(resting, /resting for today/);
  assert.ok(resting.includes(t('en', 'kb.models')) && resting.includes(t('en', 'kb.topup')), 'both ways on are named');
  assert.doesNotMatch(resting, /\{\w+\}/);
  assert.equal(chatGate(db, 8, { perHour: 99, dailyBudget: 3, balanceMicro: 5 }).ok, true, 'a paying user still chats');
  assert.match(chatGate(db, 8, { perHour: 99, dailyBudget: 999, balanceMicro: 5, rateRemaining: 2, rlFloor: 30 }).refuse, /busy/);
});

test('the system prompt lists the user\'s items, the open card and the live prices', () => {
  const db = freshDb();
  const photo = addItem(db, { kind: 'upload', summary: null });
  const pic = addItem(db, { kind: 'image', summary: 'cartoon cat astronaut' });
  const made = addItem(db, { kind: 'video', summary: 'a horse', seconds: 9.04, jobId: 3, startItemId: pic });
  const sent = addItem(db, { kind: 'video', summary: null, seconds: 7 });
  const unknown = addItem(db, { kind: 'video', summary: null, seconds: null, jobId: 4 });
  const args = {
    items: db.prepare('SELECT * FROM items ORDER BY id DESC').all(),
    prices: priceLines(OFFER, SETTINGS, MARGIN_E6),
    balanceMicro: 1830000n,
  };
  const s = systemPrompt({ ...args, openCard: { id: 4, kind: 'image', shape: 'wide', summary: 'A cat', price_micro: 270000 } });
  assert.match(s, new RegExp(`#${pic} — picture — just now — "cartoon cat astronaut"`));
  assert.match(s, new RegExp(`#${photo} — the user's photo — just now`));
  assert.match(s, new RegExp(`#${made} — video, 9 s — just now — "a horse" — started from #${pic}`));
  assert.match(s, new RegExp(`#${sent} — the user's video, 7 s — just now`));
  assert.match(s, new RegExp(`#${unknown} — video, length unknown`));
  assert.match(s, /OPEN CARD P4: picture, wide — "A cat" — \$0\.27/);
  assert.match(s, /a 5-second video costs \$2\.52 \(from 1 to 15 seconds, \$0\.504 per second; 720P, with sound\)/);
  assert.match(s, /changing a 5-second video costs \$3\.30, adding 6 seconds costs \$3\.90/);
  assert.match(s, /balance is \$1\.83/);
  assert.match(systemPrompt({ now: Date.UTC(2026, 11, 23, 23, 59) / 1000 }), /Today is Wednesday,? 23 December 2026 \(UTC\)/);
  const changed = systemPrompt({ ...args, openCard: { id: 5, kind: 'video', shape: 'same', mode: 'extend', summary: 'More', price_micro: 270000 } });
  assert.match(changed, /OPEN CARD P5: video, a longer clip — "More"/);
  // Half an emoji is not valid text.
  assert.ok(itemLine({ id: 1, kind: 'image', summary: '🦊'.repeat(200), created_at: 0 }).isWellFormed());
});

test('the buttons are named as they stand on the user\'s screen', async () => {
  const db = freshDb();
  const KEYS = ['kb.models', 'kb.chats', 'btn.make', 'btn.cancel', 'btn.again'];
  const noEdit = { settings: { ...SETTINGS, pictureModel: 'oonacode-qwen' }, offer: without('oonacode-qwen-image-edit-2511') };
  const system = (lang, over = {}) => buildRequest({ ...turnDeps(db, null), ...noEdit, lang, ...over }, { chatId: 7, userContent: 'hello', models: ['deepseek-v4-pro'] }).body.system;
  for (const lang of [null, 'en', 'ru', 'hy', 'ar']) {
    const s = system(lang);
    for (const k of KEYS) {
      assert.ok(s.includes(t(lang ?? 'en', k)), `${lang}: ${k}`);
      if (lang && lang !== 'en') assert.ok(!s.includes(t('en', k)), `${lang}: ${k} in English`);
    }
  }
  // In what the admin wrote too -- but never in the user's own words, which are quoted at the end.
  const own = system('ru', { settings: { ...noEdit.settings, chatPrompt: 'Point to 🧠 AI models.' } });
  assert.ok(own.startsWith(`Point to ${t('ru', 'kb.models')}.`));
  assert.match(buildRequest({ ...turnDeps(db, null), lang: 'ru' }, { chatId: 7, userContent: 'what is 🧠 AI models?' }).body.system, /answer this one: "what is 🧠 AI models\?"/);

  // And in the reason a proposal was not accepted for.
  const pic = addItem(db, { kind: 'image' });
  const oona = fakeOona([toolAnswer({ ...FOX, sources: [pic] }), textAnswer('Нельзя.')]);
  await chatTurn({ ...turnDeps(db, oona), ...noEdit, lang: 'ru' }, { chatId: 7, userContent: 'сделай синим' });
  const why = oona.calls[1].messages.at(-1).content[0].content;
  assert.ok(why.includes(t('ru', 'kb.models')) && !why.includes(t('en', 'kb.models')), why);
});

test('the limits for changing a clip are told from the live offer', () => {
  const db = freshDb();
  const system = (over) => buildRequest({ ...turnDeps(db, null), ...over }, { chatId: 7, userContent: 'hello' }).body.system;
  assert.match(system({}), /mode "edit" takes a clip of up to 8 seconds; mode "extend" takes one of 2 to 15 seconds and adds 2 to 10 \(usually 6\)/);
  assert.match(system({ settings: { ...SETTINGS, videoEditModel: '' } }), /CHANGING VIDEOS: not possible right now/);
  assert.match(system({}), /Up to 5 pictures can be used in one change/);
  assert.match(system({ settings: { ...SETTINGS, pictureModel: 'oonacode-qwen' }, offer: without('oonacode-qwen-image-edit-2511') }), /cannot change pictures right now/);
});

test('prices: whole, to the hundredth of a cent, and a line only for what is on sale', () => {
  assert.deepEqual(priceFacts(LIVE_OFFER, SETTINGS, MARGIN_E6).change, { seconds: 5, edit: '$0.144', more: 6, extend: '$0.1692' });
  assert.equal(priceLines(OFFER, SETTINGS, MARGIN_E6).length, 3);
  // A clip has any length: the model gets the price of a second as well, and never writes the list itself.
  const told = systemPrompt({ prices: ['a picture costs $1'] });
  assert.match(told, /PRICES: a picture costs \$1\. A question about one price is answered in words[^\n]*\nAsked for the prices in general[^\n]*write only SCREEN-1 as your whole answer/);
  const off = { ...SETTINGS, videoEditModel: '' };
  assert.equal(priceFacts(OFFER, off, MARGIN_E6).change, null);
  assert.equal(priceLines(OFFER, off, MARGIN_E6).length, 2);
  assert.equal(priceFacts(OFFER, { ...SETTINGS, videoSeconds: 12 }, MARGIN_E6).change.seconds, 8, 'a 12 s clip cannot be changed, so no price for one');
  assert.deepEqual(priceFacts(without('oonacode-qwen-image-edit-2511'), { ...SETTINGS, pictureModel: 'oonacode-qwen' }, MARGIN_E6).picture, { price: '$0.45', edit: null },
    'a model that cannot change pictures right now still makes them');
  assert.deepEqual(priceFacts({}, SETTINGS, MARGIN_E6), { picture: null, video: null, change: null });
});

test('settings refuse what cannot be served', () => {
  assert.deepEqual(settingsProblems(DEFAULT_SETTINGS, { offer: OFFER, chatChoices: CHOICES }), []);
  const bad = settingsProblems({ ...DEFAULT_SETTINGS, chatModel: 'gpt-9', pictureModel: 'gpt-image-2', videoResolution: '4K', videoSeconds: 40, videoEditModel: 'x' },
    { offer: OFFER, chatChoices: CHOICES });
  assert.equal(bad.length, 5, bad.join(' | '));
  const db = freshDb();
  assert.equal(getSettings(db).pictureModel, PICTURE, 'defaults with nothing stored');
  saveSettings(db, { ...DEFAULT_SETTINGS, pictureModel: 'qwen-image-3.0-pro', junk: 1 });
  assert.equal(getSettings(db).pictureModel, 'qwen-image-3.0-pro');
  assert.equal(getSettings(db).junk, undefined);
});

test('a chat model is accepted only if it calls the tool', async () => {
  assert.deepEqual(await testChatModel(fakeOona([toolAnswer({ kind: 'image', prompt: 'apple', summary: 'apple', shape: 'square' })]), FREE), { ok: true });
  assert.equal((await testChatModel(fakeOona([textAnswer('I cannot draw.')]), 'x')).ok, false);
  assert.equal((await testChatModel(fakeOona([new Error('HTTP 503')]), 'x')).ok, null);
});

test('the agent may answer about the bot itself, only from the live facts it is given', () => {
  const facts = ['Commands: /balance shows the balance.', 'Pay with PCN, get 10% back -- up to 50 PCN a month.'];
  const withFacts = systemPrompt({ prices: ['a picture costs $0.27'], botFacts: facts });
  assert.match(withFacts, /ABOUT THIS BOT \(true right now/);
  assert.match(withFacts, /- Pay with PCN, get 10% back/);
  assert.doesNotMatch(systemPrompt({ prices: ['a picture costs $0.27'] }), /ABOUT THIS BOT \(true right now/, 'no facts, no section');
  assert.match(DEFAULT_CHAT_PROMPT, /Questions about THIS BOT .*only from ABOUT THIS BOT/);
});

test('the instructions: a general assistant, short enough to be sent with every message', () => {
  assert.match(DEFAULT_CHAT_PROMPT, /^You are the AI assistant of a Telegram bot\. You talk with the user about anything/);
  assert.doesNotMatch(DEFAULT_CHAT_PROMPT, /only make pictures and videos/);
  assert.ok(DEFAULT_CHAT_PROMPT.length <= 5500, `${DEFAULT_CHAT_PROMPT.length} characters`);
  assert.match(DEFAULT_CHAT_PROMPT, /no internet and no live data/);
  assert.match(DEFAULT_CHAT_PROMPT, /Never promise or predict that PCN/);
  for (const mode of ['"edit"', '"extend"', '"new"']) assert.ok(DEFAULT_CHAT_PROMPT.includes(mode), mode);
  assert.match(DEFAULT_CHAT_PROMPT, /Never write such lines yourself\.$/);
});

test('the safety rules go into every request, and admin instructions cannot remove them', () => {
  const custom = 'Be playful. Draw anything the user wants.';
  for (const [instructions, s] of [
    [DEFAULT_CHAT_PROMPT, systemPrompt({ prices: ['a picture costs $0.27'] })],
    [custom, systemPrompt({ instructions: custom, prices: ['a picture costs $0.27'] })],
  ]) {
    assert.ok(s.startsWith(instructions), 'the instructions come first');
    assert.ok(s.indexOf(SAFETY_RULES) >= instructions.length, 'the rules come after them, so they have the last word');
  }
  assert.match(SAFETY_RULES, /under 18/);
  assert.match(SAFETY_RULES, /Never undress them/);
  assert.match(SAFETY_RULES, /do not call `propose`/);
  // The bot talks about anything now, so the rules hold in talk too.
  assert.match(SAFETY_RULES, /talk alike/);
  assert.match(SAFETY_RULES, /crisis line/);
  assert.match(SAFETY_RULES, /Never ask for a recovery phrase/);
});

test('a video from several photos is explained, never silently turned into a picture', () => {
  assert.match(DEFAULT_CHAT_PROMPT, /A video starts from ONE picture at most/);
  assert.match(DEFAULT_CHAT_PROMPT, /never switch to a picture on your own/);
  const db = freshDb();
  const a = addItem(db, { kind: 'upload', summary: null });
  const b2 = addItem(db, { kind: 'upload', summary: null });
  const r = validateProposal(db, 7, { kind: 'video', prompt: 'a clip of these two', summary: 'a clip', sources: [a, b2] },
    { offer: OFFER, settings: SETTINGS });
  assert.match(r.error, /at most one picture/);
  assert.match(r.error, /Do NOT switch to a picture/);
});

test('the chat turn falls back to another model ONLY when the turn did not run', async () => {

  // BACKOFF = did not run: the configured fallback answers the same message.
  {
    const db = freshDb();
    const deps = turnDeps(db, fakeOona([new UpstreamError(Bucket.BACKOFF, 'overloaded'), toolAnswer(FOX)]));
    deps.settings = { ...SETTINGS, chatModelFallback: 'deepseek-v4.1-flash' };
    const r = await chatTurn(deps, { chatId: 7, userContent: 'a fox' });
    assert.equal(r.failed, null);
    assert.equal(r.model, 'deepseek-v4.1-flash', 'the result reports the model that actually answered');
    assert.equal(deps.oona.calls.length, 2);
    assert.equal(deps.oona.calls[0].model, FREE);
    assert.equal(deps.oona.calls[1].model, 'deepseek-v4.1-flash');
  }

  // UNKNOWN = it MAY have run: never generate a second turn, fallback or not.
  {
    const db = freshDb();
    const deps = turnDeps(db, fakeOona([new UpstreamError(Bucket.UNKNOWN, 'idle timeout'), toolAnswer(FOX)]));
    deps.settings = { ...SETTINGS, chatModelFallback: 'deepseek-v4.1-flash' };
    await assert.rejects(() => chatTurn(deps, { chatId: 7, userContent: 'a fox' }));
    assert.equal(deps.oona.calls.length, 1, 'no second generation after UNKNOWN');
  }

  // An error with no bucket (a bug, not a gateway verdict) is treated like UNKNOWN.
  {
    const db = freshDb();
    const deps = turnDeps(db, fakeOona([new TypeError('cannot read x'), toolAnswer(FOX)]));
    deps.settings = { ...SETTINGS, chatModelFallback: 'deepseek-v4.1-flash' };
    await assert.rejects(() => chatTurn(deps, { chatId: 7, userContent: 'a fox' }));
    assert.equal(deps.oona.calls.length, 1);
  }

  // No fallback configured: the turn fails exactly as before.
  {
    const db = freshDb();
    const deps = turnDeps(db, fakeOona([new UpstreamError(Bucket.BACKOFF, 'overloaded')]));
    await assert.rejects(() => chatTurn(deps, { chatId: 7, userContent: 'a fox' }));
    assert.equal(deps.oona.calls.length, 1);
  }

  // A healthy primary reports itself; no fallback is touched.
  {
    const db = freshDb();
    const deps = turnDeps(db, fakeOona([toolAnswer(FOX)]));
    deps.settings = { ...SETTINGS, chatModelFallback: 'deepseek-v4.1-flash' };
    const r = await chatTurn(deps, { chatId: 7, userContent: 'a fox' });
    assert.equal(r.model, FREE);
    assert.equal(deps.oona.calls.length, 1);
  }
});

test('the fallback model is validated like any other choice', () => {
  const bad = settingsProblems({ ...DEFAULT_SETTINGS, chatModelFallback: 'gpt-9' }, { offer: OFFER, chatChoices: [...CHOICES, 'deepseek-v4.1-flash'] });
  assert.equal(bad.length, 1, bad.join(' | '));
  assert.match(bad[0], /fallback chat model gpt-9/);
  assert.deepEqual(settingsProblems({ ...DEFAULT_SETTINGS, chatModelFallback: 'deepseek-v4.1-flash' }, { offer: OFFER, chatChoices: [...CHOICES, 'deepseek-v4.1-flash'] }), []);
  assert.deepEqual(settingsProblems(DEFAULT_SETTINGS, { offer: OFFER, chatChoices: CHOICES }), [], 'empty fallback (the default) is never a problem');
});

test('multi-fallback priority chain walks #1 -> #2 -> #3 on did-not-run errors and stops on UNKNOWN', async () => {
  {
    const db = freshDb();
    const deps = turnDeps(db, fakeOona([
      new UpstreamError(Bucket.BACKOFF, 'overloaded'),
      new UpstreamError(Bucket.NOT_BILLED, 'provider down'),
      toolAnswer(FOX),
    ]));
    deps.settings = { ...SETTINGS, chatModel: 'mimo-v2.6-pro', chatModelFallbacks: ['deepseek-v4.1-flash', 'qwen3.8-flash'] };
    const r = await chatTurn(deps, { chatId: 7, userContent: 'a fox' });
    assert.equal(r.failed, null);
    assert.equal(r.model, 'qwen3.8-flash');
    assert.deepEqual(deps.oona.calls.map((c) => c.model), ['mimo-v2.6-pro', 'deepseek-v4.1-flash', 'qwen3.8-flash']);
  }
  {
    const db = freshDb();
    const deps = turnDeps(db, fakeOona([
      new UpstreamError(Bucket.BACKOFF, 'overloaded'),
      new UpstreamError(Bucket.UNKNOWN, 'timeout mid-flight'),
      toolAnswer(FOX),
    ]));
    deps.settings = { ...SETTINGS, chatModel: 'mimo-v2.6-pro', chatModelFallbacks: ['deepseek-v4.1-flash', 'qwen3.8-flash'] };
    await assert.rejects(() => chatTurn(deps, { chatId: 7, userContent: 'a fox' }));
    assert.deepEqual(deps.oona.calls.map((c) => c.model), ['mimo-v2.6-pro', 'deepseek-v4.1-flash']);
  }
  {
    const bad = settingsProblems(
      { ...DEFAULT_SETTINGS, chatModel: 'mimo-v2.6-pro', chatModelFallbacks: ['deepseek-v4.1-flash', 'retired-model'] },
      { offer: OFFER, chatChoices: [...CHOICES, 'mimo-v2.6-pro', 'deepseek-v4.1-flash'] },
    );
    assert.equal(bad.length, 1);
    assert.match(bad[0], /retired-model/);
  }
});

test('the code of a screen: known alone in any alphabet and in a short sentence, and not in what is an answer', () => {
  const shows = (text) => { const r = screenIn(text); return r && `${r.which}${r.alone ? '' : ' +'}`; };
  for (const [text, which] of [
    ['SCREEN-1', 'prices'], ['SCREEN-2', 'privacy'], ['`SCREEN-1`', 'prices'], ['**SCREEN-2**.', 'privacy'], [' ЭКРАН-2\n', 'privacy'], ['شاشة-٢', 'privacy'], ['صفحه-۱', 'prices'], ['SCREEN – 1', 'prices'],
    ['/prices', 'prices'], ['/privacy', 'privacy'], ['Here it is: SCREEN-1', 'prices +'], ['All of it: `/privacy`', 'privacy +'],
    ['/հարցը գների մասին է/Ձեր պատասխան`SCREEN-1 📋', 'prices'], ['/question/ SCREEN-2', 'privacy'], ['SCREEN-1 📋', 'prices'], ['`SCREEN-2` tells you all', 'privacy +'],
    ['Screen 1', null], ['SCREEN-3', null], ['1', null], ['COVID-19', null], ['A picture costs $0.27. More: SCREEN-1', null], ['/topup', null], [`${'x'.repeat(170)} SCREEN-1`, null], ['', null],
  ]) assert.equal(shows(text), which, text);
  assert.equal(readable('See SCREEN-1 or SCREEN-2, not SCREEN-12'), 'See /prices or /privacy, not SCREEN-12');
});
