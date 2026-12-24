// What a tap does: the keyboard under the text field, 🎨 Picture and 🎬 Video with their examples, the buttons under
// a picture or a clip, and the commands that do the same. Each scene is a running bot (bot-world.mjs).

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { kvSetJson, nowSec } from '../lib/db.mjs';
import { reconcile } from '../lib/deposits.mjs';
import { EXAMPLES, GO_ON } from '../lib/examples.mjs';
import { DICTS, LANG_CODES } from '../lib/i18n.mjs';
import { createProposal } from '../lib/jobs.mjs';
import { DEFAULT_SETTINGS } from '../lib/settings.mjs';
import { addItem, JPEG, LISTING, mp4, PNG, user, VIDEO, videoSpec } from './fixtures.mjs';
import { buttonsOf, FORWARDED, FREE, GOT_CLIP, GOT_PHOTO, hold, idIn, inOrder, OPUS, OPUS_USAGE, OWNER, picturesIn, proposes, scene, sentTo, SKIP, START, textOf } from './bot-world.mjs';

const EN = DICTS.en;
const NOT_NOW = EN['again.unavailable'];
const without = (modality) => LISTING.filter((m) => m.modality !== modality);
const PHOTO = { photo: [{ file_id: 'small' }, { file_id: 'PH1' }] };
const CLIP = { video: { file_id: 'CLIP' } };
const dataOf = (m) => buttonsOf(m).map((b) => b.callback_data ?? '');
const priceOf = (m) => /<b>(\$[\d.]+)<\/b>/.exec(m.text)[1];
// A clip that was made here, from a card with these words.
function clipOf(db, prompt, over = {}) {
  const { proposal } = createProposal(db, 7, videoSpec({ prompt }), { priceMicro: 2_520_000n, apiModel: VIDEO });
  db.prepare("UPDATE proposals SET state = 'done' WHERE id = ?").run(proposal.id);
  return addItem(db, { kind: 'video', proposalId: proposal.id, ...over });
}

// A tap under message `id`, and the first thing said after it that is `like` this: { from, m }.
async function taps(s, data, { id = 1, like = () => true } = {}) {
  const from = s.said.length;
  const toast = await s.tap(7, data, id);
  const m = await s.wait(() => s.said.slice(from).find((x) => x.chat === 7 && like(x)), () => `nothing came after ${data} (the pop-up: ${toast}): ${JSON.stringify(s.heard(7, from))}`);
  return { from, m };
}
// The card made by a tap: what is on the screen, and its row.
const cardFrom = async (s, data) => ({ ...await taps(s, data, { like: (m) => dataOf(m).some((d) => d.startsWith('sc:')) }), row: s.cards().at(-1) });
// The card stands at the end of the saved chat, so the chat model knows what they press ✅ on. It is written down a
// moment after the card is on the screen.
const noted = (s, id) => s.wait(() => s.historyOf(s.chatOf()).at(-1)?.includes(`card P${id} shown`), () => `card P${id} is not at the end of ${JSON.stringify(s.historyOf(s.chatOf()))}`);
// ✅, and the message with the result.
async function makes(s, { m, row }, method) {
  const from = s.said.length;
  await s.tap(7, `sc:${row.id}`, m.id);
  const done = await s.wait(() => s.said.slice(from).find((x) => x.method === method), () => `no ${method}: ${JSON.stringify(s.heard(7, from))}`);
  await s.settled();
  return done;
}

describe('bot.mjs, the keyboard and its screens', { ...SKIP, concurrency: 4 }, () => {
  it('eight labels in four rows of two, in the language of the user', async (t) => {
    const s = await scene(t, { chats: [7, 8, OWNER], before: (db) => db.prepare("UPDATE users SET lang = 'hy' WHERE chat_id = 8").run() });
    for (const [chat, lang] of [[7, 'en'], [8, 'hy']]) {
      const from = s.write(chat, '/start');
      const m = await s.wait(() => s.said.slice(from).find((x) => x.chat === chat && x.keyboard?.keyboard), () => `${chat} got no keyboard`);
      assert.deepEqual(m.keyboard.keyboard.map((row) => row.map((b) => b.text ?? b)),
        [['picture', 'video'], ['clear', 'chats'], ['models', 'balance'], ['topup', 'help']].map((row) => row.map((k) => DICTS[lang][`kb.${k}`])));
    }
  });

  it('every label opens its screen, in all languages, also those only older keyboards have', async (t) => {
    const chats = LANG_CODES.map((_, i) => 101 + i);
    const s = await scene(t, { chats: [...chats, OWNER] });
    const SCREENS = { picture: 'What picture shall I make?', video: 'What video shall I make?', chats: 'My chats', models: 'Who answers you', balance: 'Balance: <b>$1</b>',
      topup: '<b>Top up</b>', help: 'How to use this bot', clear: 'New chat. The last one is saved', invite: 'Invite friends, earn', language: 'Choose your language' };
    // Everybody has an English menu, and a keyboard in another language: one user for each.
    await Promise.all(chats.map(async (chat, i) => {
      await s.hears(chat, 'Copilot heard: Hello', s.write(chat, 'Hello'));
      for (const [key, shows] of Object.entries(SCREENS)) await s.hears(chat, shows, s.write(chat, DICTS[LANG_CODES[i]][`kb.${key}`]));
      assert.equal(s.langOf(chat), 'en');
    }));
    await s.hears(101, 'Who answers you', s.write(101, '🧠 Model: mimo-v2.5'));
    assert.equal(s.asked.length, chats.length, 'no label was taken for a question');
  });

  it('🎨 Picture and 🎬 Video: what to write, the prices of that kind only, and three examples', async (t) => {
    const s = await scene(t);
    for (const [kind, letter, price, other] of [['picture', 'p', '$0.27', '$2.52'], ['video', 'v', '$2.52', '$0.27']]) {
      const ways = [() => s.write(7, EN[`kb.${kind}`]), () => s.write(7, `/${kind}`), async () => (await taps(s, `nav:${kind}`)).from];
      for (const open of ways) {
        const m = await s.gets(7, EN[`make.${kind}_ask`], await open());
        inOrder(m.text, [EN[`make.${kind}_ask`], EN[`make.${kind}_how`], price, 'You see a card with the price first', EN['make.examples']]);
        assert.ok(!m.text.includes(other), m.text);
        assert.deepEqual(m.keyboard.inline_keyboard.map((row) => row.map((b) => [b.callback_data, b.text])), [1, 2, 3].map((n) => [[`ex:${letter}${n}`, EN[`ex.${letter}${n}`]]]));
      }
    }
    assert.equal(s.asked.length, 0);
  });

  it('a kind that is not on sale: that is said and nothing else, and the other kind goes on', async (t) => {
    const s = await scene(t, { listing: without('image') });
    const quiet = async (from) => {
      const m = await s.gets(7, NOT_NOW, from);
      assert.deepEqual([m.text, buttonsOf(m)], [NOT_NOW, []]);
    };
    for (const text of ['🎨 Picture', '/picture']) await quiet(s.write(7, text));
    for (const data of ['nav:picture', 'ex:p1']) await quiet((await taps(s, data)).from);
    assert.deepEqual(s.cards(), []);
    assert.deepEqual(s.historyOf(s.chatOf()), [], 'nobody was asked what to make');

    await s.hears(7, 'What video shall I make?', s.write(7, '/video'));
    assert.equal(priceOf((await cardFrom(s, 'ex:v1')).m), '$2.52');
  });

  it('what they tapped is part of the chat, once: "a cat on a table" is understood', async (t) => {
    const s = await scene(t);
    for (const text of ['🎨 Picture', '/picture']) await s.hears(7, 'What picture shall I make?', s.write(7, text));
    await s.hears(7, 'Copilot heard: a cat on a table', s.write(7, 'a cat on a table'));
    const [tap, question, words, ...more] = s.asked[0].messages;
    assert.deepEqual([tap.content, words.content, more], ['(The user pressed 🎨 Picture.)', 'a cat on a table', []]);
    assert.deepEqual([tap.role, question.role, words.role], ['user', 'assistant', 'user']);
    assert.match(question.content, /^🎨 What picture shall I make\?[^<]*$/);
    await s.kept(4);
    // The other one is another question.
    await s.hears(7, 'What video shall I make?', s.write(7, '🎬 Video'));
    const [tapped, asked] = (await s.kept(6)).slice(4);
    assert.equal(tapped, '(The user pressed 🎬 Video.)');
    assert.match(asked, /^🎬 What video shall I make\?[^<]*$/);
  });

  it('invites stand on the balance and top-up screens while they run, the language on the help screen', async (t) => {
    const s = await scene(t);
    const screen = async (command, shows) => s.gets(7, shows, s.write(7, command));
    const invites = async () => [await screen('/balance', 'Balance:'), await screen('/topup', 'Top up')].map((m) => buttonsOf(m).find((b) => b.callback_data === 'nav:invite')?.text);
    assert.deepEqual(await invites(), [EN['kb.invite'], EN['kb.invite']]);
    assert.match((await taps(s, 'nav:invite')).m.text, /Invite friends, earn \$2/);

    assert.equal(buttonsOf(await screen('/help', 'How to use this bot')).find((b) => b.callback_data === 'nav:language')?.text, EN['kb.language']);
    const { m } = await taps(s, 'nav:language');
    assert.deepEqual(dataOf(m).filter((d) => d.startsWith('lang:')), LANG_CODES.map((c) => `lang:${c}`));

    kvSetJson(s.db, 'studio:settings', { ...DEFAULT_SETTINGS, invitesEnabled: false });
    assert.deepEqual(await invites(), [undefined, undefined]);
  });
});

describe('bot.mjs, cards made by a tap', { ...SKIP, concurrency: 4 }, () => {
  it('an example: a card at once, in their language and with their picture model; ✅ makes it for exactly its price', async (t) => {
    const s = await scene(t, { before: (db) => db.prepare("UPDATE users SET lang = 'hy', picture_model = 'qwen-image-3.0-pro' WHERE chat_id = 7").run() });
    s.choose(OPUS);
    s.credits = 48;                                       // $0.048 at OonaCode, three times that here
    const card = await cardFrom(s, 'ex:p2');
    const label = DICTS.hy['ex.p2'];
    const summary = label.slice(label.indexOf(' ') + 1);
    assert.ok(card.m.text.includes(summary) && !card.m.text.includes(label), card.m.text);
    assert.match(card.m.text, /Qwen Image 3\.0 Pro/);
    assert.equal(priceOf(card.m), '$0.144');
    assert.deepEqual([card.row.prompt, card.row.summary, card.row.shape], [EXAMPLES.p2.prompt, summary, 'wide']);
    await noted(s, card.row.id);
    assert.deepEqual(user(s.db), { b: START, r: 0 });

    const picture = await makes(s, card, 'sendPhoto');
    assert.deepEqual([s.made[0].model, s.made[0].prompt, picture.file.bytes], ['qwen-image-3.0-pro', EXAMPLES.p2.prompt, PNG]);
    assert.deepEqual(user(s.db), { b: START - 144_000, r: 0 });
    assert.equal(s.asked.length, 0, 'no chat model had to be asked');
    assert.equal(reconcile(s.db).ok, true);
  });

  it('a card made by a tap that Telegram refuses: they read that it cannot be had, and the chat knows of no card', async (t) => {
    const s = await scene(t);
    s.refuses = (text, m) => !!m.keyboard?.inline_keyboard && 'BUTTON_DATA_INVALID';
    const from = s.said.length;
    await s.tap(7, 'ex:p1');
    await s.hears(7, EN['again.unavailable'], from);
    s.refuses = () => false;
    await s.hears(7, 'Copilot heard: Where is it?', s.write(7, 'Where is it?'));
    assert.deepEqual([s.cards().map((c) => c.state), await s.kept(2)], [['failed'], ['Where is it?', 'Copilot heard: Where is it?']]);
  });

  it('🆕 New chat after an example only: they have said nothing yet, so nothing is "saved"', async (t) => {
    const s = await scene(t);
    const { row } = await cardFrom(s, 'ex:p1');
    await noted(s, row.id);
    assert.equal(await s.hears(7, '🆕', s.write(7, '/new')), EN['clear.empty']);
    assert.deepEqual([s.cards().map((c) => c.state), s.historyOf(s.chatOf())], [['cancelled'], []]);
  });

  it('🔁 Again under a picture: the same card once more, unless pictures are off sale by now', async (t) => {
    const s = await scene(t);
    const first = await cardFrom(s, 'ex:p1');
    const id = idIn((await makes(s, first, 'sendPhoto')).text);
    const again = await cardFrom(s, `ag:${id}`);
    assert.notEqual(again.row.id, first.row.id);
    assert.deepEqual(['prompt', 'summary', 'model', 'price_micro'].map((k) => again.row[k]), ['prompt', 'summary', 'model', 'price_micro'].map((k) => first.row[k]));
    await noted(s, again.row.id);

    kvSetJson(s.db, 'media:listing', { at: nowSec(), entries: without('image').filter((m) => m.modality !== 'chat') });
    assert.equal((await taps(s, `ag:${id}`)).m.text, NOT_NOW);
    assert.equal(s.asked.length, 0);
  });

  it('the first result says how to go on, and every picture can be brought to life', async (t) => {
    const s = await scene(t);
    const results = [];
    for (const key of ['p1', 'p3']) results.push(await makes(s, await cardFrom(s, `ex:${key}`), 'sendPhoto'));
    assert.deepEqual(results.map((m) => m.text.includes(EN['res.hint'])), [true, false]);
    for (const m of results) {
      const id = idIn(m.text);
      assert.equal(buttonsOf(m).find((b) => b.callback_data === `an:${id}`)?.text, EN['btn.animate']);
    }
  });

  it('an example that is more than the balance: ✅ says so, and works once there is enough', async (t) => {
    const s = await scene(t);
    const { m, row } = await cardFrom(s, 'ex:v2');
    assert.equal(priceOf(m), '$2.52');
    const from = s.said.length;
    assert.equal(await s.tap(7, `sc:${row.id}`, m.id), 'Not enough balance');
    await s.hears(7, 'This costs <b>$2.52</b>', from);
    assert.deepEqual([s.made.length, s.cards().at(-1).state], [0, 'open']);

    s.db.prepare('UPDATE users SET balance_micro_usd = 3000000 WHERE chat_id = 7').run();
    assert.equal(await s.tap(7, `sc:${row.id}`, m.id), 'Starting the video…');
    await s.wait(() => s.made.length, () => 'the video was not started');
    assert.deepEqual([s.made[0].prompt, s.made[0].duration, s.made[0].ratio], [EXAMPLES.v2.prompt, 5, '9:16']);
    assert.deepEqual(user(s.db), { b: 480_000, r: 2_520_000 });
    assert.equal(s.asked.length, 0);
  });

  it('⏩ Make it longer: for a clip that was made here, and for one the user sent', async (t) => {
    const s = await scene(t, { balanceMicro: 20_000_000 });
    s.files.set('CLIP', mp4(5));
    const made = clipOf(s.db, 'a horse on a beach', { fileId: 'CLIP' });
    const got = await s.gets(7, GOT_CLIP, s.write(7, null, CLIP));
    const sent = idIn(got.text);
    assert.equal(got.text, textOf('msg.got_video', { id: `#${sent}`, seconds: 5 }));
    assert.deepEqual(buttonsOf(got).map((b) => [b.callback_data, b.text]), [[`lo:${sent}`, EN['btn.longer']]]);

    for (const id of [made, sent]) {
      const { m, row } = await cardFrom(s, `lo:${id}`);
      inOrder(m.text, ['Longer video</b> · +6 s', EN['longer.summary'], `Continues #${id}.`]);
      assert.equal(priceOf(m), '$3.90');                  // 6 s x $0.60, and 5 s x $0.06 to read it
      assert.deepEqual([row.mode, row.seconds, row.summary, row.prompt.endsWith(GO_ON)], ['extend', 6, EN['longer.summary'], true]);
      if (id === made) assert.ok(row.prompt.startsWith('a horse on a beach'), row.prompt);
      await noted(s, row.id);
    }
    const { row } = await cardFrom(s, `lo:${made}`);
    await s.tap(7, `sc:${row.id}`);
    await s.wait(() => s.made.length, () => 'nothing was started');
    assert.deepEqual(s.made[0], { model: 'grok-imagine-video', mode: 'extend', prompt: row.prompt, video: `data:video/mp4;base64,${mp4(5).toString('base64')}`, duration: 6 });
    assert.equal(s.asked.length, 0);
  });

  it('⏩ stands only under a clip that can go on, a clip made here included', async (t) => {
    // One was made just before a restart and not sent yet: it comes at the start.
    const waiting = (db) => {
      kvSetJson(db, 'media:listing', { at: nowSec(), entries: LISTING.filter((m) => m.modality !== 'chat') });
      clipOf(db, 'a horse on a beach', { url: 'https://x.example/v.mp4', fileId: null });
      db.prepare('UPDATE items SET delivered_at = NULL, delivery_attempts = 1, last_attempt_at = 1').run();
    };
    const s = await scene(t, { before: waiting });
    const result = await s.wait(() => s.said.find((m) => m.method === 'sendVideo'), () => 'the clip was not sent');
    assert.ok(dataOf(result).includes('lo:1'), JSON.stringify(dataOf(result)));
    assert.ok(result.text.includes(EN['res.hint']), 'their first one');

    const got = async (seconds) => {
      s.files.set('CLIP', mp4(seconds));
      return dataOf(await s.gets(7, '#', s.write(7, null, CLIP))).map((d) => d.split(':')[0]);
    };
    assert.deepEqual([await got(12), await got(1)], [['lo'], []], 'too long to change, and too short to go on');
    kvSetJson(s.db, 'studio:settings', { ...DEFAULT_SETTINGS, videoEditModel: '' });
    assert.equal((await taps(s, 'lo:1')).m.text, NOT_NOW);
    assert.equal(s.cards().length, 1, 'only the one it was made from');
  });

  it("nothing is made of somebody else's picture or clip, and they are told", async (t) => {
    const s = await scene(t, { chats: [7, 8, OWNER] });
    const picture = addItem(s.db, { chatId: 8 });
    const clip = addItem(s.db, { chatId: 8, kind: 'video' });
    for (const data of [`lo:${clip}`, `ag:${clip}`, `an:${picture}`, 'lo:999', 'an:999']) {
      const from = s.said.length;
      const toast = await s.tap(7, data);
      // In the pop-up or as a message.
      const [said] = toast ? [toast] : await s.wait(() => s.heard(7, from).length && s.heard(7, from), () => `nothing was said about ${data}`);
      assert.ok(said.length < 200, said);
    }
    await s.hears(7, 'Copilot heard: Hello', s.write(7, 'Hello'));
    assert.deepEqual([s.asked.length, s.cards(), s.cards(8)], [1, [], []]);
    assert.deepEqual(picturesIn(s.asked[0]), []);
  });

  it('🎬 Bring it to life: the free model looks at the picture and shows a card, and only the card costs', async (t) => {
    const s = await scene(t);
    s.choose(OPUS);
    s.files.set('PH1', JPEG);
    const got = await s.gets(7, GOT_PHOTO, s.write(7, null, PHOTO));
    const id = idIn(got.text);
    assert.equal(got.text, textOf('msg.got_photo', { ids: `#${id}` }));
    assert.deepEqual(buttonsOf(got).map((b) => [b.callback_data, b.text]), [[`an:${id}`, EN['btn.animate']]]);
    // Not the newest one: that would be looked at anyway.
    s.files.set('PH2', PNG);
    await s.hears(7, GOT_PHOTO, s.write(7, null, { photo: [{ file_id: 'PH2' }] }));

    s.reply = () => proposes({ kind: 'video', prompt: 'the woman smiles and waves', summary: 'She smiles and waves', shape: 'same', sources: [id] }, 'Here it is.', OPUS_USAGE);
    const { from } = await taps(s, `an:${id}`, { id: got.id });
    const card = await s.gets(7, 'She smiles and waves', from);
    assert.match(card.text, new RegExp(`Starts from #${id}\\.`));
    assert.equal(priceOf(card), '$2.556');
    assert.deepEqual([s.asked.length, s.asked[0].model, picturesIn(s.asked[0])], [1, FREE, [JPEG]]);
    assert.ok(sentTo(s.asked[0]).includes(`(The user pressed 🎬 Bring it to life under #${id}:`), sentTo(s.asked[0]));
    await s.settled();
    // Nobody wonders who answered: they pressed a button.
    for (const text of s.heard(7, from)) assert.ok(!/Copilot|Opus/.test(text), text);
    assert.deepEqual(user(s.db), { b: START, r: 0 });
    // What they write themselves is answered by the model they chose.
    s.reply = null;
    await s.hears(7, 'Opus heard: Thank you', s.write(7, 'Thank you'));
    // Under an album there is no button: which of them should move?
    const album = s.write(7, null, { ...PHOTO, media_group_id: 'g' });
    s.write(7, null, { ...PHOTO, media_group_id: 'g' });
    assert.deepEqual(buttonsOf(await s.gets(7, GOT_PHOTO, album)), []);
  });

  it('no 🎬 under a picture while no video can be made', async (t) => {
    const s = await scene(t, { listing: without('video') });
    s.files.set('PH1', JPEG);
    assert.deepEqual(buttonsOf(await s.gets(7, GOT_PHOTO, s.write(7, null, PHOTO))), []);
    const picture = await makes(s, await cardFrom(s, 'ex:p1'), 'sendPhoto');
    assert.deepEqual(dataOf(picture).filter((d) => /^(an|lo):/.test(d)), []);
  });
});

describe('bot.mjs, commands', { ...SKIP, concurrency: 4 }, () => {
  const wrote = (kind) => `(The user wrote this with /${kind}: they want a ${kind}; call propose for it.)`;

  it('/picture and /video with words ask for exactly that, whatever they are called', async (t) => {
    const lines = [['picture', ['/picture a cat', '/Picture@TestBot a cat', '/picture\na cat', '/imagine a cat', '/image a cat', '/img a cat', '/draw a cat', '/pic a cat', '/photo a cat', '/generate a cat']],
      ['video', ['/video a cat', '/VIDEO a cat', '/animate a cat']]].flatMap(([kind, texts]) => texts.map((text) => [kind, text]));
    const s = await scene(t, { chats: [...lines.map((_, i) => 101 + i), OWNER] });
    await Promise.all(lines.map(async ([, text], i) => s.hears(101 + i, 'Copilot heard: a cat', s.write(101 + i, text))));
    for (const [i, [kind, text]] of lines.entries()) assert.equal((await s.kept(2, 101 + i))[0], `${wrote(kind)}\na cat`, text);
  });

  it('under a photo or a clip they are about that one, with words or without', async (t) => {
    const s = await scene(t);
    s.files.set('PH1', JPEG);
    s.files.set('CLIP', mp4(5));
    await s.hears(7, 'Copilot heard: make it blue', s.write(7, null, { ...PHOTO, caption: '/picture make it blue' }));
    await s.hears(7, 'Copilot heard', s.write(7, null, { ...PHOTO, caption: '/video' }));
    await s.hears(7, 'Copilot heard: let it snow', s.write(7, null, { ...CLIP, caption: '/video let it snow' }));
    assert.deepEqual(s.asked.map(picturesIn), [[JPEG], [JPEG], []]);
    for (const [i, kind] of ['picture', 'video', 'video'].entries()) assert.ok(sentTo(s.asked[i]).includes(wrote(kind)), sentTo(s.asked[i]));
    assert.match(sentTo(s.asked[2]), /\(The user sent a video: #\d+, 5 s\.\)/);
  });

  it('/animate as a reply to a photo is about that photo; by itself it is the screen', async (t) => {
    const s = await scene(t);
    s.files.set('PH1', JPEG);
    const reply_to_message = { message_id: 600, chat: { id: 7 }, from: { id: 7 }, ...PHOTO };
    await s.hears(7, 'Copilot heard', s.write(7, '/animate', { reply_to_message }));
    assert.ok(sentTo(s.asked[0]).endsWith(`\n(The user is replying to #1.)\n${wrote('video')}`), sentTo(s.asked[0]));
    assert.deepEqual(picturesIn(s.asked[0]), [JPEG]);
    await s.hears(7, 'What video shall I make?', s.write(7, '/animate'));
    assert.equal(s.asked.length, 1);
  });

  it('a text that only begins with a stroke goes to the model as it is', async (t) => {
    const texts = ['/home/me/a.txt is gone', '/etc/hosts', '/translate hello', '/r/programming is what?', '/ is what in Linux?', '/* header */ what does this comment do?',
      '// add two numbers\nfunction add(a, b) { return a - b; }\nWhy is this wrong?'];
    const s = await scene(t, { chats: [...texts.map((_, i) => 101 + i), 7, OWNER] });
    await Promise.all(texts.map(async (text, i) => {
      await s.hears(101 + i, 'Copilot heard', s.write(101 + i, text));
      assert.deepEqual((await s.kept(2, 101 + i))[0], text);
    }));
    // The same under a photo.
    s.files.set('PH1', JPEG);
    await s.hears(7, 'Copilot heard: / what is this sign called?', s.write(7, null, { ...PHOTO, caption: '/ what is this sign called?' }));
  });

  it('a command that does not exist says so; one that somebody else wrote is only a text', async (t) => {
    const s = await scene(t);
    for (const text of ['/nonsense', '/Nonsense@TestBot']) assert.equal(await s.hears(7, 'Try /help', s.write(7, text)), EN['msg.no_command']);
    assert.equal(s.asked.length, 0);
    const from = s.write(7, '/start', FORWARDED);
    await s.hears(7, 'Copilot heard', from);
    assert.equal(sentTo(s.asked[0]), '(The user forwarded this message; somebody else wrote it:)\n> /start');
    assert.equal(s.heard(7, from).length, 1, 'no start screen');
  });

  it('/privacy: what is saved, and "Delete my data": the chats, the open card and the pictures are gone, the money is not', async (t) => {
    const s = await scene(t);
    await s.hears(7, 'Copilot heard: a purple walrus', s.write(7, 'a purple walrus'));
    const picture = await makes(s, await cardFrom(s, 'ex:p1'), 'sendPhoto');
    const old = idIn(picture.text);
    const open = await cardFrom(s, 'ex:p3');
    await noted(s, open.row.id);
    const money = user(s.db);

    const told = await s.gets(7, EN['privacy.text'], s.write(7, '/privacy'));
    assert.deepEqual(dataOf(told), ['nav:forget', 'nav:start']);
    const sure = await taps(s, 'nav:forget', { id: told.id });
    assert.deepEqual([sure.m.method, sure.m.id, sure.m.text, dataOf(sure.m)], ['editMessageText', told.id, EN['privacy.sure'], ['nav:forget_yes', 'nav:privacy']]);
    assert.equal(s.historyOf(s.chatOf()).length > 0, true, 'asked only, and already deleted');
    const done = await taps(s, 'nav:forget_yes', { id: told.id });
    assert.deepEqual([done.m.text, dataOf(done.m)], [EN['privacy.done'], ['nav:start']]);

    // The card that was open cannot be made any more, and shows no button for it.
    await s.wait(() => s.calls.some((c) => c.method === 'editMessageReplyMarkup' && c.message_id === open.m.id && c.reply_markup.inline_keyboard.length === 0), () => 'the card kept its buttons');
    await s.tap(7, `sc:${open.row.id}`, open.m.id);
    assert.equal(s.cards().at(-1).state, 'cancelled');
    // The buttons under the old picture have nothing to work with.
    for (const data of [`ag:${old}`, `an:${old}`]) assert.equal(dataOf((await taps(s, data)).m).some((d) => d.startsWith('sc:')), false, data);
    assert.deepEqual([user(s.db), s.made.length], [money, 1]);

    // And the model starts from nothing.
    s.asked.length = 0;
    await s.hears(7, 'Copilot heard: What did I say?', s.write(7, 'What did I say?'));
    assert.equal(s.asked[0].messages.length, 1);
    assert.ok(!JSON.stringify(s.asked[0]).includes('walrus') && !JSON.stringify(s.asked[0].messages).includes(`#${old}`), JSON.stringify(s.asked[0].messages));
    assert.match(s.asked[0].system, /Saved under the user's Telegram ID, without their name/);
    assert.equal(reconcile(s.db).ok, true);
  });

  it('"Delete my data" while a picture is being made: they read why nothing was deleted, and it still arrives', async (t) => {
    const s = await scene(t);
    const card = await cardFrom(s, 'ex:p1');
    await noted(s, card.row.id);
    const wait = hold();
    s.slow = wait.until;
    const from = s.said.length;
    await s.tap(7, `sc:${card.row.id}`, card.m.id);
    await s.wait(() => s.made.length === 1, () => 'nothing is being made');
    assert.equal((await taps(s, 'nav:forget_yes')).m.text, EN['privacy.busy']);
    assert.ok(s.historyOf(s.chatOf()).length > 0);
    wait.open();
    await s.wait(() => s.said.slice(from).some((m) => m.method === 'sendPhoto'), () => 'the picture never came');
    await s.settled();
    assert.equal((await taps(s, 'nav:forget_yes')).m.text, EN['privacy.done']);
  });

  it('the "/" menu lists both, in every language', async (t) => {
    const s = await scene(t);
    const lists = () => s.calls.filter((c) => c.method === 'setMyCommands' && !c.scope?.chat_id);
    await s.wait(() => new Set(lists().map((c) => c.language_code)).size >= LANG_CODES.length, () => `only ${lists().length} lists were set`);
    for (const c of lists()) {
      const lang = c.language_code || 'en';
      for (const k of ['picture', 'video', 'privacy']) assert.equal(c.commands.find((x) => x.command === k)?.description, DICTS[lang][`cmd.${k}`], `${lang} /${k}`);
    }
  });
});
