// The Telegram process itself, in a made-up world (bot-world.mjs). The rules are tested one by one elsewhere;
// this pins that bot.mjs is wired to them -- what a customer reads, and what reaches the owner (2026-12-22);
// and, since 2026-12-23, whole conversations: who answers, what it costs, which chat it belongs to. What goes
// wrong around one of them is in bot-journeys.test.mjs.

import test from 'node:test';
import assert from 'node:assert/strict';

import { parseScaled } from '../lib/money.mjs';
import { reconcile } from '../lib/deposits.mjs';
import { kvGetJson, kvSetJson } from '../lib/db.mjs';
import { newChat } from '../lib/chats.mjs';
import { DEFAULT_SETTINGS } from '../lib/settings.mjs';
import { DICTS, LANG_CODES } from '../lib/i18n.mjs';
import { freshDb, JPEG, LISTING, mp4, paidVideo, user } from './fixtures.mjs';
import { APPLE, freePort, GOT_CLIP, GOT_PHOTO, idIn, isCheck, launch, OPUS, OPUS_COST, OPUS_USAGE, OWNER, pieceOf, proposes, says, SKIP, START, textOf } from './bot-world.mjs';

const PAY_TO = `0x${'aa'.repeat(20)}`;
const SENDER = `0x${'bb'.repeat(20)}`;
const RATE = 0.0297;
const word = (v) => `0x${BigInt(v).toString(16).padStart(64, '0')}`;

test('bot.mjs: the wPCN code from the screen to the credit, and a refund it owes from before', SKIP, async (t) => {
  const db = freshDb({ balanceMicro: START, chats: [7, 8, OWNER] });
  // A paid clip that four tries could not send, left behind by the process before this one.
  const clip = paidVideo(db, { chatId: 8, micro: 252_000 });
  db.prepare('UPDATE items SET delivered_at = NULL, delivery_attempts = 4, last_attempt_at = 1 WHERE id = ?').run(clip);

  const txs = new Map();
  const claimed = new Map();
  const codes = new Map();                                // as the verifier gives them out: user -> code
  let noCodes = false;
  const pay = (n, amount) => { txs.set(word(n), parseScaled(amount, 8)); return word(n); };
  const world = (host, path, query, body) => {
    if (host === 'wpcnpay.pc.am') {
      if (path === '/health') return { ok: true, payTo: PAY_TO, bonusPercent: 0, minConfirmations: 3 };
      if (path === '/code') {
        if (noCodes) return null;
        if (!codes.has(body.user_ref)) codes.set(body.user_ref, String(60001 + codes.size));
        const code = codes.get(body.user_ref);
        return { ok: true, code, example: `50.000${code}`, payTo: PAY_TO, minConfirmations: 3 };
      }
      const rows = [...claimed.values()];
      if (path === '/claims') return { ok: true, claims: rows.filter((c) => c.ref === query.get('user_ref')) };
      const raw = txs.get(body.txhash);
      if (raw === undefined) return { ok: false, state: 'pending' };
      const had = claimed.get(body.txhash);
      const wpcn = Number(raw) / 1e8;
      const codeOf = String(raw % 100_000n).padStart(5, '0');
      const owner = [...codes].find(([, c]) => c === codeOf)?.[0];
      if (path === '/look') {
        return { ok: true, state: 'found', confirmations: 20, transfers: [{ logIndex: 4, payer: SENDER, wpcn, wpcn_raw: String(raw),
          code_owner: owner === body.user_ref ? 'you' : owner ? 'someone_else' : 'nobody', claimed: !!had, yours: had?.ref === body.user_ref }] };
      }
      if (had) return { ok: true, state: 'already_claimed', transfers: [{ state: 'already_claimed', logIndex: 4, yours: had.ref === body.user_ref }] };
      if (owner !== body.user_ref && (owner || body.require_code)) {
        const state = body.require_code ? 'wrong_code' : 'already_claimed';
        return { ok: false, state, transfers: [{ state, logIndex: 4, yours: false, ...(owner ? { reserved: true } : {}) }] };
      }
      claimed.set(body.txhash, { ref: body.user_ref, txhash: body.txhash, log_index: 4, wpcn, usd_credited: wpcn * RATE, credited_rate_usd: RATE });
      return { ok: true, state: 'credited', usd_total: wpcn * RATE, transfers: [{ state: 'credited', logIndex: 4, wpcn, usd: wpcn * RATE, rate_usd: RATE, bonus_pct: 0 }] };
    }
    if (host === 'price.pc.am') return { creditRateUsd: RATE, sellPriceUsd: RATE, floorUsd: 0, state: 'live', stale: false, ageSeconds: 5 };
    return null;                                          // the AI gateway: not needed here
  };
  const { hears, write, admin, log } = await launch(t, db, world, { WPCN_PAY_TOKEN: 'test', WPCN_ENABLED: 1 });

  // At start: the refund it owes, to the customer and to the owner -- and whether the verifier answers.
  await hears(8, `video #${clip} was made, but it could not be sent to you. <b>$0.252 is back on your balance.</b>`);
  await hears(OWNER, 'The refund is done; nothing to do.');
  assert.equal(user(db, 8).b, START);
  assert.match(log(), /wpcn: the verifier answers/);

  // No code to be had: no address either, because a payment without a code waits for a person.
  noCodes = true;
  const refused = await hears(7, 'wPCN', write(7, '/wpcn'));
  assert.ok(!refused.includes(PAY_TO) && !refused.includes('your personal code'), refused);
  noCodes = false;

  // The screen shows each customer a code of their own.
  const codeOf = async (chat) => /ends in …(\d{5})<\/b> — for example <code>50\.000(\d{5})<\/code>/.exec(await hears(chat, 'your personal code', write(chat, '/wpcn')));
  const [, seven, sevenToo] = await codeOf(7);
  const [, eight] = await codeOf(8);
  assert.equal(seven, sevenToo);
  assert.deepEqual([codes.get('7'), codes.get('8')], [seven, eight], 'as the verifier gave them out');

  // Chat 7 pays; chat 8 has seen it on BscScan and is faster.
  const hash = pay(1, `50.000${seven}`);
  let from = write(8, hash);
  assert.match(await hears(8, 'Nothing is lost', from), new RegExp(`I found 50\\.000${seven} wPCN .* does not end in your code …${eight}`));
  const alert = await hears(OWNER, hash, from);
  assert.match(alert, new RegExp(`Pasted by chat <code>8</code>, whose code is ${eight}`));
  assert.match(alert, /\(about \$1\.48\).*the code of <b>another user<\/b>, chat <code>7<\/code>/);
  assert.equal(claimed.size, 0);
  await hears(7, '✅ <b>Payment credited</b>\n\n💵 +$1.48', write(7, hash));
  assert.deepEqual([user(db, 7).b, user(db, 8).b], [START + Number(parseScaled(`50.000${seven}`, 8) * 297n / 1_000_000n), START]);

  // No code at all. The owner credits it on admin.pc.am with the hash in the note; the next look at
  // the waiting payments (here: when another one arrives) tells the customer and uses the hash up.
  const plain = pay(2, '10');
  from = write(7, plain);
  await hears(7, 'Nothing is lost', from);
  await hears(OWNER, plain, from);
  // One, not two: what chat 8 pasted went to its owner after all, so nobody has to decide about it.
  await hears(OWNER, 'waiting for a person: 1', write(OWNER, '/stats'));
  const credit = await admin('/admin/credit', { chat_id: 7, micro_usd: 297_000, note: `wPCN ${plain}`, request_id: 'req-00001' });
  assert.equal(credit.status, 200);
  from = write(8, pay(3, '20'));
  await hears(7, '+$0.297', from);
  assert.equal(claimed.get(plain).ref, 'by-hand');
  await hears(OWNER, word(3), from);
  await hears(OWNER, 'waiting for a person: 1', write(OWNER, '/stats'));
  assert.equal(reconcile(db).ok, true);
});

// ---- conversations --------------------------------------------------------------------------

test('bot.mjs: the free model, a paid one, saved chats, photos and clips', SKIP, async (t) => {
  const db = freshDb({ balanceMicro: START, chats: [7, OWNER] });
  // Chat 8 has a tenth of a cent, which pays for no answer of a strong model.
  db.prepare("INSERT INTO users (chat_id, model, created_at, balance_micro_usd) VALUES (8, 'studio', 1, 1000)").run();
  db.prepare("INSERT INTO ledger (chat_id, delta_micro_usd, kind, idem_key, note, created_at) VALUES (8, 1000, 'adjust', 'seed:8', 'test seed', 1)").run();

  const asked = [];                                       // every request a chat model got
  let mute = null;
  let reply = null;                                       // (body) => what the gateway answers instead
  const world = (host, path, query, body) => {
    if (host !== 'api.oonacode.oonak.ai') return null;
    if (path === '/v1/models') return { data: LISTING };
    if (path !== '/v1/messages') return null;
    // The bot's own check whether a model can show a card: of the free one at start, of a new one on the list.
    if (isCheck(body)) return body.model === mute ? says('An apple?') : proposes(APPLE);
    asked.push(body);
    const special = reply?.(body);
    if (special) return special;
    return body.model === OPUS ? says('**Opus** here.', OPUS_USAGE) : says('Copilot here.');
  };
  const linkPort = await freePort();
  const bot = await launch(t, db, world, { CLIP_LINK_BASE: 'https://clips.test/c', CLIP_LINK_PORT: linkPort });
  const { gets, hears, write, tap, admin, files, said, log } = bot;
  const balance = (chat = 7) => user(db, chat);
  const chatOf = (chat = 7) => db.prepare('SELECT current_chat c FROM users WHERE chat_id = ?').get(chat).c;
  const historyOf = (id) => JSON.parse(db.prepare('SELECT history FROM chats WHERE id = ?').get(id).history);
  // Settled after the answer went out, so a moment after it was heard.
  const idle = () => bot.wait(() => db.prepare("SELECT COUNT(*) n FROM reservations WHERE state = 'open'").get().n === 0
    && db.prepare('SELECT COUNT(*) n FROM users WHERE reserved_micro_usd <> 0').get().n === 0
    && asked.length > 0, () => 'a reservation was left open');

  await t.test('the free model answers, costs nothing, and says nothing about money', async () => {
    assert.equal(await hears(7, 'Copilot', write(7, 'Hello there')), 'Copilot here.');
    assert.equal(asked.at(-1).model, 'copilot-auto');
    assert.match(asked.at(-1).system, /Copilot Auto is free/);
    assert.match(asked.at(-1).system, /Claude Opus 5\.6 about \$0\.0087/);
    assert.equal(asked.at(-1).messages.length, 1);
    assert.deepEqual(balance(), { b: START, r: 0 });
  });

  await t.test('the menu names the models with their prices, and a tap chooses', async () => {
    const menu = await gets(7, 'Who answers you', write(7, '/models'));
    assert.match(menu.text, /Now: <b>Copilot Auto<\/b>/);
    assert.match(menu.text, /💎 <b>Claude Opus 5\.6<\/b> — about \$0\.0087 a message\n/);
    assert.match(menu.text, /<b>DeepSeek V4 Pro<\/b> — about \$0\.0035 a message · cannot look at photos/);
    assert.ok(!menu.text.includes('Your balance is'));
    const buttons = menu.keyboard.inline_keyboard.flat();
    assert.equal(buttons.find((b) => b.callback_data === 'mc:copilot-auto').text, '✓ Copilot Auto');
    // The fixture's list has five of the ten on the menu; the others are not served, so not offered.
    assert.deepEqual(buttons.filter((b) => b.callback_data.startsWith('mc:')).length, 6);
    // Labels of the keyboard, the old one included, open the same screen.
    for (const label of ['🧠 AI models', '🧠 Model: mimo-v2.5']) await hears(7, 'Who answers you', write(7, label));

    const from = said.length;
    assert.equal(await tap(7, `mc:${OPUS}`, menu.id), 'Now Claude Opus 5.6 answers');
    const redrawn = await gets(7, 'Now: <b>Claude Opus 5.6</b>', from);
    assert.deepEqual([redrawn.method, redrawn.id], ['editMessageText', menu.id], 'in place, not a second menu');
    assert.equal(await tap(7, 'mc:gpt-6.2-sol'), 'That model is not offered any more');
    assert.equal(db.prepare('SELECT chat_model m FROM users WHERE chat_id = 7').get().m, OPUS);
  });

  await t.test('a paid answer: its exact price under it, on the balance and in the ledger', async () => {
    const text = await hears(7, 'Opus', write(7, 'And now?'));
    assert.equal(text, '<b>Opus</b> here.\n\n<i>Claude Opus 5.6 · $0.0088</i>');
    await idle();
    assert.deepEqual(balance(), { b: START - OPUS_COST, r: 0 });
    assert.deepEqual(db.prepare("SELECT delta_micro_usd d, note FROM ledger WHERE chat_id = 7 AND kind = 'ai_turn'").all(),
      [{ d: -OPUS_COST, note: `chat ${OPUS} in=4000 out=400 cached=1000` }]);
    assert.equal(asked.at(-1).max_tokens, 8000);
    // It goes on with what was said to the other model, and the price line is not part of the conversation.
    assert.deepEqual(asked.at(-1).messages.map((m) => m.content), ['Hello there', 'Copilot here.', 'And now?']);
    assert.equal(historyOf(chatOf()).at(-1).content, '**Opus** here.');
    assert.match(await hears(7, 'Recent activity', write(7, '/balance')), /· 🧠 chat ×1 −\$0\.0088/);
  });

  await t.test('the paid model is down: the free one answers, and nothing is charged', async () => {
    reply = (b) => (b.model === OPUS ? { http: 503, json: { type: 'error', error: { type: 'overloaded_error', message: 'busy' } } } : null);
    assert.equal(await hears(7, 'Copilot', write(7, 'Still there?')),
      'Copilot here.\n\n<i>Copilot Auto (free) answered: Claude Opus 5.6 did not respond just now. Nothing was charged.</i>');
    await idle();
    assert.equal(balance().b, START - OPUS_COST);
    assert.equal(db.prepare('SELECT chat_model m FROM users WHERE chat_id = 7').get().m, OPUS, 'the choice stays');
  });

  await t.test('the answer is lost on the way: told so, not charged, and not answered twice', async () => {
    const n = asked.length;
    reply = () => 'lost';
    await hears(7, 'Claude Opus 5.6 did not finish its answer. <b>Nothing was charged</b>', write(7, 'One more'));
    reply = null;
    await idle();
    assert.equal(balance().b, START - OPUS_COST);
    assert.deepEqual(asked.slice(n).map((b) => b.model), [OPUS]);
    assert.match(historyOf(chatOf()).at(-1).content, /One more/);
  });

  await t.test('it speaks of a card that is not there: the user reads so, and pays for one answer', async () => {
    const before = balance().b;
    const n = asked.length;
    reply = () => says('The card is ready, press ✅ to make it.', OPUS_USAGE);
    const text = await hears(7, 'The card is ready', write(7, 'Talk about a card'));
    assert.ok(text.includes('\n\n<i>No card is open right now.'), text);
    assert.match(text, /Claude Opus 5\.6 · \$0\.0088/);
    assert.equal(asked.length, n + 2, 'it was asked once more, which is on us');
    // Written down after it was sent, so a moment after it was heard.
    await bot.wait(() => historyOf(chatOf()).at(-1).content.includes('(No card was shown.)'), () => `kept: ${historyOf(chatOf()).at(-1).content}`);
    reply = null;
    await idle();
    assert.deepEqual(balance(), { b: before - OPUS_COST, r: 0 });
  });

  await t.test('no words, no readable count of them, or a send that Telegram refuses: not charged', async () => {
    const before = balance().b;
    reply = () => ({ content: [], stop_reason: 'end_turn', usage: OPUS_USAGE });
    assert.equal(await hears(7, 'I have no answer', write(7, 'Say nothing')), 'I have no answer to that — could you say it another way?');
    reply = () => says('UNSENDABLE', OPUS_USAGE);
    bot.refuses = (text) => text.includes('UNSENDABLE');
    write(7, 'And this?');
    await bot.wait(() => db.prepare("SELECT 1 FROM reservations WHERE note = 'the answer could not be sent'").get(), () => 'it was not given back');
    bot.refuses = () => false;
    reply = () => says('No numbers.', {});
    assert.equal(await hears(7, 'No numbers.', write(7, 'Usage?')), 'No numbers.');
    reply = null;
    await idle();
    assert.equal(balance().b, before);
    assert.match(log(), /without a readable usage/);
  });

  await t.test('a balance that is too low: the free one answers, and the screens say why', async () => {
    const from = said.length;
    await tap(8, `mc:${OPUS}`, 5);
    await hears(8, '⚠️ Your balance is $0.001. Copilot Auto answers until you top up: /topup', from);
    assert.equal(await hears(8, 'Copilot', write(8, 'Hi')),
      'Copilot here.\n\n<i>Copilot Auto (free) answered: your balance is too low for Claude Opus 5.6. /topup</i>');
    assert.deepEqual(balance(8), { b: 1000, r: 0 });
    assert.equal(db.prepare('SELECT COUNT(*) n FROM reservations WHERE chat_id = 8').get().n, 0);
  });

  await t.test('the owner takes the model off the list: the free one goes on, said once', async () => {
    kvSetJson(db, 'studio:settings', { ...DEFAULT_SETTINGS, userChatModels: ['grok-4.7'] });
    assert.match(await hears(8, 'Copilot', write(8, 'Hi again')), /Claude Opus 5\.6 is not offered any more\. \/models/);
    assert.equal(await hears(8, 'Copilot', write(8, 'And again')), 'Copilot here.');
    kvSetJson(db, 'studio:settings', { ...DEFAULT_SETTINGS });
  });

  await t.test('chats are kept: a new one starts empty, the old one goes on where it stopped', async () => {
    await tap(7, 'mc:copilot-auto');
    const old = chatOf();
    await hears(7, 'New chat. The last one is saved', write(7, '/new'));
    assert.equal(await hears(7, 'This is a new chat', write(7, '🆕 New chat')), '🆕 This is a new chat — write to me.');
    await hears(7, 'Copilot', write(7, 'A second subject'));
    assert.deepEqual(asked.at(-1).messages.map((m) => m.content), ['A second subject']);

    const list = await gets(7, 'My chats', write(7, '/chats'));
    const buttons = list.keyboard.inline_keyboard.flat();
    assert.match(buttons[0].text, /^✓ A second subject · \d+ \w+$/);
    assert.match(buttons.find((b) => b.callback_data === `ch:${old}`).text, /^Hello there · /);

    // Nobody else can open it or throw it away.
    const his = chatOf(8);
    assert.equal(await tap(8, `ch:${old}`), 'That chat is gone');
    assert.equal(await tap(8, `cd:${old}`), 'That chat is gone');
    assert.deepEqual([chatOf(8), historyOf(old).length > 0], [his, true]);

    const from = said.length;
    await tap(7, `ch:${old}`, list.id);
    const opened = await hears(7, 'This is where we stopped', from);
    assert.match(opened, /<b>Hello there<\/b>[\s\S]*<b>You:<\/b> Usage\?[\s\S]*<b>Me:<\/b> No numbers\./);
    await hears(7, 'Copilot', write(7, 'Back again'));
    assert.equal(asked.at(-1).messages[0].content, 'Hello there');
    assert.equal(asked.at(-1).messages.at(-1).content, 'Back again');

    // The user starts another chat while the answer is being written: it belongs where it was asked.
    reply = () => { newChat(db, 7); return null; };
    await hears(7, 'Copilot', write(7, 'Slow question'));
    reply = null;
    await bot.wait(() => historyOf(old).at(-2).content === 'Slow question', () => 'the answer is not in the chat it was asked in');
    assert.notEqual(chatOf(), old);
    assert.deepEqual(historyOf(chatOf()), []);
    await tap(7, `ch:${old}`, list.id);

    // Deleting one, and only that one.
    const second = buttons[0].callback_data.slice(3);
    assert.equal(await tap(7, `cd:${second}`, list.id), 'Chat deleted');
    assert.equal(db.prepare('SELECT COUNT(*) n FROM chats WHERE id = ?').get(second).n, 0);
    assert.equal(chatOf(), old);
  });

  await t.test('a photo with a question is looked at', async () => {
    files.set('PH1', JPEG);
    const n = asked.length;
    await hears(7, 'Copilot', write(7, null, { photo: [{ file_id: 'small' }, { file_id: 'PH1' }], caption: 'What is this?' }));
    const [picture, words] = asked[n].messages.at(-1).content;
    assert.deepEqual(picture, { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: JPEG.toString('base64') } });
    assert.match(words.text, /What is this\?$/);
  });

  await t.test("the bot's page says what it does, in every language, and is only written where it differs", async () => {
    await bot.wait(() => bot.page.length >= 15, () => `only ${bot.page.length} texts were set`);
    assert.equal(bot.page.length, 15, 'the Armenian text was already right');
    for (const [method, field, key] of [['setMyShortDescription', 'short_description', 'profile.about'], ['setMyDescription', 'description', 'profile.description']]) {
      const set = Object.fromEntries(bot.page.filter((x) => x.method === method).map((x) => [x.language_code ?? 'en', x[field]]));
      const want = Object.fromEntries(LANG_CODES.map((c) => [c, DICTS[c][key]]));
      if (method === 'setMyDescription') delete want.hy;
      assert.deepEqual(set, want);
    }
  });

  await t.test('an album is answered once, with every photo in it', async () => {
    for (const f of ['AL1', 'AL2', 'AL3']) files.set(f, JPEG);
    const part = (id, group, caption) => write(7, null, { photo: [{ file_id: 'small' }, { file_id: id }], media_group_id: group, ...(caption ? { caption } : {}) });
    let n = asked.length;
    let from = part('AL1', 'g1', 'Put the cat into the room');
    part('AL2', 'g1');
    await hears(7, 'Copilot', from);
    const last = asked[n].messages.at(-1).content;
    assert.deepEqual(last.map((c) => c.type), ['image', 'image', 'text']);
    const [, a, b] = /\(Attached: #(\d+), #(\d+)\.\)\n\(The user sent photos: #\1, #\2\.\)\nPut the cat into the room$/.exec(last[2].text);
    assert.equal(Number(b), Number(a) + 1);
    assert.equal(asked.length, n + 1, 'one question to the model');

    // The words may be on any of them, and a late one does not start another answer.
    n = asked.length;
    from = part('AL1', 'g2');
    part('AL2', 'g2');
    part('AL3', 'g2', 'Which is the oldest?');
    await hears(7, 'Copilot', from);
    assert.deepEqual(asked[n].messages.at(-1).content.map((c) => c.type), ['image', 'image', 'image', 'text']);
    assert.equal(asked.length, n + 1);
    const heard = said.length;
    part('AL1', 'g2');

    // Without words: one answer that names them all, and nothing asked.
    from = part('AL1', 'g3');
    part('AL2', 'g3');
    const got = await hears(7, GOT_PHOTO, from);
    assert.equal(got, textOf('msg.got_photo', { ids: /#\d+, #\d+/.exec(got)?.[0] }));
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(said.slice(heard).length, 1, JSON.stringify(said.slice(heard)));
    assert.equal(asked.length, n + 1);
  });

  await t.test('the picture model the user chose makes the card', async () => {
    let from = said.length;
    await tap(7, 'nav:models_pic', 4);
    const pic = await gets(7, 'Who makes your pictures', from);
    assert.equal(pic.method, 'editMessageText');
    assert.match(pic.text, /<b>Grok Imagine<\/b> — \$0\.27 a picture, \$0\.30 to change one\. Fast.* up to 5 pictures\./);
    assert.equal(await tap(7, 'mp:qwen-image-3.0-pro', 4), 'Now Qwen Image 3.0 Pro makes your pictures');
    reply = () => proposes({ kind: 'image', prompt: 'a red fox', summary: 'A red fox', shape: 'square' }, 'Here is a card.');
    from = write(7, 'Draw a fox');
    await hears(7, 'Here is a card.', from);
    const card = await gets(7, 'A red fox', from);
    assert.match(card.text, /Qwen Image 3\.0 Pro[\s\S]*Price: <b>\$0\.144<\/b>/);
    reply = null;
    // A new chat closes it.
    await hears(7, 'Cancelled — a new chat was started.', write(7, '/clear'));
  });

  await t.test('a clip the user sent can be changed, at the price of its own length', async () => {
    files.set('CLIP7', mp4(7.04, 3000));
    // A GIF comes with a document beside it.
    const got = await hears(7, GOT_CLIP, write(7, null, { animation: { file_id: 'CLIP7', file_size: 3000 }, document: { file_id: 'CLIP7', mime_type: 'video/mp4' } }));
    const id = idIn(got);
    assert.equal(got, textOf('msg.got_video', { id: `#${id}`, seconds: 7 }));
    assert.deepEqual(db.prepare('SELECT kind, seconds, job_id, proposal_id FROM items WHERE id = ?').get(id), { kind: 'video', seconds: 7.04, job_id: null, proposal_id: null });

    reply = () => proposes({ kind: 'video', prompt: 'make it snow, keep everything else', summary: 'The same, in the snow', shape: 'same', sources: [id], mode: 'edit' });
    const card = await hears(7, 'The same, in the snow', write(7, 'Make it snow'));
    // 7 s x ($0.20 made + $0.02 read) x 3.
    assert.match(card, /Changed video<\/b> · 7 s[\s\S]*Price: <b>\$4\.62<\/b>/);
    assert.match(asked.at(-1).system, new RegExp(`#${id}.*7 s`));
    reply = null;

    // A reply to a clip the bot does not know yet: it becomes one of theirs on the spot. The message is
    // about the clip, so the photo sent just before it does not go along (a paid model would charge for it).
    await hears(7, GOT_PHOTO, write(7, null, { photo: [{ file_id: 'PH1' }] }));
    files.set('OLD', mp4(4));
    await hears(7, 'Copilot', write(7, 'What about this one?', { reply_to_message: { message_id: 5000, chat: { id: 7 }, video: { file_id: 'OLD' } } }));
    const old = db.prepare('SELECT id, seconds FROM items WHERE tg_message_id = 5000').get();
    assert.equal(old.seconds, 4);
    assert.equal(asked.at(-1).messages.at(-1).content, `(The user is replying to #${old.id}, a video of 4 s.)\nWhat about this one?`);
    // The same for a clip that comes with its own words.
    await hears(7, GOT_PHOTO, write(7, null, { photo: [{ file_id: 'PH1' }] }));
    files.set('ASKED', mp4(3));
    await hears(7, 'Copilot', write(7, null, { video: { file_id: 'ASKED' }, caption: 'Is it too dark?' }));
    assert.match(asked.at(-1).messages.at(-1).content, /^\(The user sent a video: #\d+, 3 s\.\)\nIs it too dark\?$/);

    files.set('LONG', mp4(12));
    const long = await hears(7, pieceOf('en', 'msg.got_video_long'), write(7, null, { video: { file_id: 'LONG' } }));
    assert.equal(long, textOf('msg.got_video_long', { id: `#${idIn(long)}`, seconds: 12, max: 8 }));
    files.set('MOVIE', mp4(90));
    await hears(7, 'I can work with MP4 videos of up to 15 seconds and 20 MB', write(7, null, { video: { file_id: 'MOVIE' }, caption: 'Make it night' }));
    await hears(7, 'I can work with MP4 videos', write(7, null, { video: { file_id: 'NEVER-ASKED-FOR', file_size: 30 * 1024 * 1024 } }));
  });

  await t.test('/start and /help say it as it is', async () => {
    const start = await hears(7, 'I am your AI assistant', write(7, '/start'));
    assert.match(start, /Copilot Auto is free, stronger models cost a little per message: <b>🧠 AI models<\/b>/);
    assert.match(start, /A picture costs \$0\.144, a 5-second video \$2\.52\. You see the price first/, 'the picture model they chose');
    assert.ok(!start.includes(pieceOf('en', 'start.gift')), 'that is for somebody new');
    const help = await hears(7, 'How to use this bot', write(7, '/help'));
    for (const line of [
      textOf('help.chat_3', { n: 8, chats: DICTS.en['kb.chats'], newchat: DICTS.en['kb.clear'] }),
      textOf('help.vid_3', { edit: 8, extend: 15, longer: DICTS.en['btn.longer'] }),
    ]) assert.ok(help.includes(line), help);
    assert.ok(!/\{\w+\}/.test(start + help), 'every name is filled in');
  });

  await t.test('the owner sees it, and can change the lists', async () => {
    const st = (await admin('/admin/settings')).data;
    assert.deepEqual([st.stats.paidChatDay, st.stats.paidChatMicroDay, st.stats.videosDay], [2, 2 * OPUS_COST, 0], 'clips users sent are not ours');
    assert.deepEqual(st.choices.videoEdit.map((v) => [v.id, v.resolutions.at(-1)]),
      [['grok-imagine-video', { id: '720P', perSecond: '$0.66', addedPerSecond: '$0.60', readPerSecond: '$0.06' }]]);
    assert.equal(st.choices.picture[0].editPrice, '$0.30');
    assert.equal(st.choices.chatCatalog.find((m) => m.id === OPUS).pricing.output_per_mtok, 2.4);
    // The list of cards says what was to be done to a clip, and how long that clip is.
    const change = (await admin('/admin/jobs?limit=20')).data.jobs.find((j) => j.kind === 'video');
    assert.deepEqual([change.mode, change.seconds, change.source_seconds], ['edit', null, 7.04]);
    assert.match(await hears(OWNER, 'paid chat today', write(OWNER, '/stats')), /paid chat today: 2 answers, \$0\.0175/);

    // Saved as it stands although five of the ten are not in OonaCode's list any more.
    const save = async (body) => (await admin('/admin/settings', body)).data;
    assert.equal((await save({ historyMax: 30 })).ok, true);
    // A list that was changed has to be right.
    const wrong = await save({ userChatModels: [OPUS, 'nobody-knows-it'] });
    assert.match(JSON.stringify(wrong), /nobody-knows-it is not one of/);
    // A new one is tried first: one that calls no tool does not get in.
    mute = 'mimo-v2.6-flash';
    assert.match(JSON.stringify(await save({ userChatModels: [OPUS, mute] })), /mimo-v2\.6-flash did not propose anything/);
    mute = null;
    assert.equal((await save({ userChatModels: [OPUS, 'mimo-v2.6-flash'] })).ok, true);
    assert.deepEqual(kvGetJson(db, 'studio:settings').userChatModels, [OPUS, 'mimo-v2.6-flash']);
  });

  // The door for clips that are too big to send is open, and shows nothing.
  assert.equal((await fetch(`http://127.0.0.1:${linkPort}/`)).status, 404);
  await idle();
  assert.equal(reconcile(db).ok, true);
});
