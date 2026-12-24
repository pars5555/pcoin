// The user's saved chats (lib/chats.mjs).
//
// Pinned: every chat is kept and can be gone back to; a record written while the model was thinking
// survives; the answer to a message goes to the chat it was sent in; nobody can open or delete
// somebody else's chat; what is sent to a model is well-formed and bounded, and always has the newest
// message in it.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  HISTORY_MAX, HISTORY_MAX_CHARS, KEPT_CHATS, NOTE, normalizeHistory, currentChat, loadHistory, titleOf, quoted, ownWords, appendHistory, noteFor,
  newChat, listChats, openChat, deleteChat, forgetUser,
} from '../lib/chats.mjs';
import { immediate } from '../lib/db.mjs';
import { reconcile } from '../lib/deposits.mjs';
import { createProposal } from '../lib/jobs.mjs';
import { ownItem, recentItems } from '../lib/studio.mjs';
import { addItem, freshDb, imageSpec, paidVideo, PICTURE, user as account } from './fixtures.mjs';

const user = (content) => ({ role: 'user', content });
const bot = (content) => ({ role: 'assistant', content });
const FORWARDED = `(The user forwarded this message; somebody else wrote it:)\n${quoted('Hi!\n\nSee you at 5')}`;
const current = (db, chatId = 7) => db.prepare('SELECT current_chat c FROM users WHERE chat_id = ?').get(chatId).c;
const count = (db, chatId = 7) => db.prepare('SELECT COUNT(*) n FROM chats WHERE chat_id = ?').get(chatId).n;
// A chat whose last message was at `at`.
function chatAt(db, text, at, chatId = 7) {
  const id = newChat(db, chatId, at);
  appendHistory(db, chatId, [user(text), bot('ok')], id);
  db.prepare('UPDATE chats SET updated_at = ? WHERE id = ?').run(at, id);
  return id;
}

test('the current chat is made once, and again after it is gone', () => {
  const db = freshDb();
  assert.equal(current(db), null);
  const id = currentChat(db, 7);
  assert.equal(currentChat(db, 7), id);
  assert.equal(current(db), id);
  assert.deepEqual(loadHistory(db, 7), []);
  db.prepare('DELETE FROM chats').run();
  assert.notEqual(currentChat(db, 7), null);
  assert.equal(count(db), 1);
});

test('a record written while the model thinks survives the save', () => {
  const db = freshDb();
  appendHistory(db, 7, [user('a fox'), bot('Card P1 shown')]);
  const seenByTurn = loadHistory(db, 7);
  noteFor(db)(7, '(Picture #1 was made and sent: a fox)');           // lands during the turn
  appendHistory(db, 7, [user('make it night'), bot('Card P2 shown')]);
  const h = loadHistory(db, 7);
  assert.equal(seenByTurn.length, 2);
  assert.ok(h.some((m) => m.content.includes('Picture #1 was made')));
  assert.equal(h.at(-1).content, 'Card P2 shown');
});

test('the answer goes to the chat the message was sent in, also when the user has opened another', () => {
  const db = freshDb();
  const first = currentChat(db, 7);
  appendHistory(db, 7, [user('about dogs'), bot('yes')]);
  const second = newChat(db, 7);
  appendHistory(db, 7, [user('how old do they get?'), bot('About 12 years.')], first);
  assert.deepEqual(loadHistory(db, 7), [], 'the chat on the screen is still empty');
  assert.equal(loadHistory(db, 7, HISTORY_MAX, first).length, 4);
  assert.equal(current(db), second);

  // Deleted meanwhile: it is not brought back, and nothing lands elsewhere.
  deleteChat(db, 7, first);
  appendHistory(db, 7, [user('late'), bot('late')], first);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM chats WHERE id = ?').get(first).n, 0);
  assert.deepEqual(loadHistory(db, 7), []);
});

test('what is sent is well-formed: it starts with the user, alternates, and is trimmed', () => {
  const n = normalizeHistory([
    bot('(Picture #1 was made)'), user('a'), user('b'), bot('c'), bot('(record)'),
    user('d'), { role: 'tool', content: 'x' }, user(''), null, user(7),
  ]);
  assert.deepEqual(n, [user('a\n\nb'), bot('c\n\n(record)'), user('d')]);
  const long = Array.from({ length: 60 }, (_, i) => (i % 2 ? bot(`m${i}`) : user(`m${i}`)));
  const t = normalizeHistory(long, 25);
  assert.ok(t.length <= 25);
  assert.equal(t[0].role, 'user');
  assert.equal(t.at(-1).content, 'm59');
});

test('a long chat is cut by its size too, and the newest message always goes', () => {
  const big = 'x'.repeat(15000);
  const cut = normalizeHistory([user(`1${big}`), bot(`2${big}`), user(`3${big}`), bot('4'), user('5')]);
  assert.deepEqual(cut.map((m) => m.content[0]), ['3', '4', '5'], 'the oldest go first');
  assert.ok(cut.reduce((s, m) => s + m.content.length, 0) <= HISTORY_MAX_CHARS);
  const one = normalizeHistory([user('old'), bot('old'), user('y'.repeat(HISTORY_MAX_CHARS + 1))]);
  assert.equal(one.length, 1);
  assert.equal(one[0].content.length, HISTORY_MAX_CHARS + 1);
});

test('what is kept of one chat is bounded, and its title stays', () => {
  const db = freshDb();
  for (let i = 0; i < 150; i++) appendHistory(db, 7, [user(`question ${i}`), bot(`answer ${i}`)]);
  const kept = JSON.parse(db.prepare('SELECT history FROM chats').get().history);
  assert.equal(kept.length, 200);
  assert.equal(kept.at(-1).content, 'answer 149');
  assert.equal(listChats(db, 7)[0].title, 'question 0');
});

test('a chat is called by the user\'s first words, never by the bot\'s notes', () => {
  assert.equal(titleOf([bot('(Picture #1 was made)'), user('(The user sent a photo: #4.)\nmake it\n  winter')]), 'make it winter');
  assert.equal(titleOf([user('(The user sent a photo: #4.)'), user('and now?')]), 'and now?');
  assert.equal(titleOf([user(`${FORWARDED}\nWhat does she want?`)]), 'What does she want?', 'nor by a text they only forwarded with them');
  assert.equal(titleOf([user('(The user sent a photo: #4.)'), bot('hello')]), null);
  assert.equal(titleOf([]), null);
  const long = titleOf([user('🦊'.repeat(60))]);
  assert.equal([...long].length, 40);
  assert.ok(long.endsWith('…') && long.isWellFormed(), 'no emoji is cut in half');
});

test('a line of the user\'s own in brackets is not a note of the bot', () => {
  const db = freshDb();
  const words = '(The user manual is wrong, is it not?)';
  assert.equal(ownWords(words), words);
  appendHistory(db, 7, [user(words), bot('Which page?')]);
  const first = current(db);
  assert.notEqual(newChat(db, 7), first, 'the chat is kept when a new one begins');
  assert.deepEqual(listChats(db, 7).map((c) => [c.id, c.title]), [[first, words]]);
});

test('every note bot.mjs writes about the user is known as one', () => {
  const source = readFileSync(new URL('../bot.mjs', import.meta.url), 'utf8');
  const notes = [...source.matchAll(/['`](\(The user [^\n]{12,60})/g)].map((m) => m[1]);
  assert.ok(notes.length >= 15, `${notes.length} found`);
  const known = new RegExp(`^${NOTE}`);
  assert.deepEqual(notes.filter((n) => !known.test(n)), []);
});

test('what somebody else wrote is quoted line by line, and is not among the user\'s own words', () => {
  assert.equal(quoted('Hi!\n\nSee you at 5'), '> Hi!\n> \n> See you at 5');
  assert.equal(ownWords(`(The user is replying to #4.)\n${FORWARDED}\nWhat does she want?\nIn short.`), 'What does she want?\nIn short.');
  assert.equal(ownWords(FORWARDED), '');
  assert.equal(ownWords('5 > 3\n>:('), '5 > 3\n>:(', 'a ">" of their own');
});

test('a chat that holds only a forwarded message is a chat: called by that text, and kept when a new one begins', () => {
  const db = freshDb();
  appendHistory(db, 7, [user(FORWARDED), bot('They will meet you at five.')]);
  const first = current(db);
  assert.notEqual(newChat(db, 7), first);
  assert.deepEqual(listChats(db, 7).map((c) => [c.id, c.title]), [[first, 'Hi! See you at 5']]);
});

test('a new chat: made when there was none, the empty one used again, a used one kept', () => {
  const db = freshDb();
  const first = newChat(db, 7);                       // no chat yet: its transaction must not nest
  assert.equal(current(db), first);
  assert.equal(newChat(db, 7), first, 'nothing was said in it');
  noteFor(db)(7, '(The user sent photo #1 without a caption.)');
  assert.equal(newChat(db, 7), first, 'a record is not something the user said');
  assert.deepEqual(loadHistory(db, 7), []);
  assert.equal(db.prepare('SELECT history FROM chats WHERE id = ?').get(first).history, '[]', 'and it does not come along');

  appendHistory(db, 7, [user('hello'), bot('Hi!')]);
  const second = newChat(db, 7);
  assert.notEqual(second, first);
  assert.equal(current(db), second);
  assert.equal(loadHistory(db, 7, HISTORY_MAX, first).length, 2, 'the old one is still there');
  assert.throws(() => immediate(db, () => newChat(db, 7)), 'it takes its own transaction');
});

test('the oldest chats go beyond the limit, and only this user\'s', () => {
  const db = freshDb({ chats: [7, 8] });
  const other = chatAt(db, 'not yours', 1, 8);
  const ids = [];
  for (let i = 0; i < KEPT_CHATS + 3; i++) ids.push(chatAt(db, `chat ${i}`, 1000 + i));
  const now = newChat(db, 7, 5000);
  assert.equal(count(db), KEPT_CHATS);
  assert.equal(current(db), now, 'the one just begun is among them');
  const left = new Set(db.prepare('SELECT id FROM chats WHERE chat_id = 7').all().map((r) => r.id));
  assert.equal(left.has(ids[0]), false);
  assert.equal(left.has(ids[3]), false);
  assert.equal(left.has(ids[4]), true);
  assert.equal(left.has(ids.at(-1)), true);
  assert.equal(count(db, 8), 1);
  assert.ok(openChat(db, 8, other));
});

test('the list: newest first, the current one marked, empty ones left out', () => {
  const db = freshDb({ chats: [7, 8] });
  chatAt(db, 'not yours', 9999, 8);
  assert.deepEqual(listChats(db, 7), []);
  const a = chatAt(db, 'about dogs', 100);
  const b = chatAt(db, 'about cats', 200);
  const c = chatAt(db, 'about birds', 150);
  assert.deepEqual(listChats(db, 7), [
    { id: b, title: 'about cats', updatedAt: 200, current: false },
    { id: c, title: 'about birds', updatedAt: 150, current: true },
    { id: a, title: 'about dogs', updatedAt: 100, current: false },
  ]);
  assert.deepEqual(listChats(db, 7, 1).map((x) => x.id), [b]);
  newChat(db, 7);
  assert.equal(listChats(db, 7).length, 3, 'one in which nothing was said is not a chat yet');
  noteFor(db)(7, '(The user sent photo #1 without a caption.)');
  assert.equal(listChats(db, 7).length, 3);
});

test('a conversation from before chats had titles still has a name', () => {
  const db = freshDb();
  const id = Number(db.prepare('INSERT INTO chats (chat_id, title, history, created_at, updated_at) VALUES (7, NULL, ?, 1, 1)')
    .run(JSON.stringify([user('a red fox'), bot('ok')])).lastInsertRowid);
  assert.equal(listChats(db, 7)[0].title, 'a red fox');
  assert.equal(openChat(db, 7, id).title, 'a red fox');
});

test('going back to a chat: it goes on where it stopped, reminded by its last exchange', () => {
  const db = freshDb();
  const id = currentChat(db, 7);
  appendHistory(db, 7, [user('one'), bot('1'), user('two'), bot('2')]);
  newChat(db, 7);
  assert.deepEqual(openChat(db, 7, id), { id, title: 'one', last: [user('two'), bot('2')] });
  assert.equal(current(db), id);
  assert.equal(loadHistory(db, 7).length, 4);
});

test('somebody else\'s chat can be neither opened, read, written nor deleted', () => {
  const db = freshDb({ chats: [7, 8] });
  const theirs = chatAt(db, 'private', 100, 8);
  const mine = currentChat(db, 7);
  assert.equal(openChat(db, 7, theirs), null);
  assert.equal(deleteChat(db, 7, theirs), false);
  assert.deepEqual(loadHistory(db, 7, HISTORY_MAX, theirs), []);
  appendHistory(db, 7, [user('hello')], theirs);
  assert.equal(current(db), mine, 'nothing about mine changed');
  assert.deepEqual(loadHistory(db, 8, HISTORY_MAX, theirs), [user('private'), bot('ok')]);
  assert.equal(openChat(db, 7, 999), null);
});

test('deleting a chat: gone at once; deleting the current one leaves a fresh start', () => {
  const db = freshDb();
  const a = chatAt(db, 'a', 100);
  const b = chatAt(db, 'b', 200);
  assert.equal(deleteChat(db, 7, a), true);
  assert.equal(current(db), b, 'the one in use stays');
  assert.equal(deleteChat(db, 7, a), false, 'a second tap');
  assert.equal(deleteChat(db, 7, b), true);
  assert.equal(current(db), null);
  assert.deepEqual(loadHistory(db, 7), []);
  assert.equal(count(db), 1);
});

// Every text column of the database, joined: what is not in it is not kept.
const allText = (db) => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
  .flatMap(({ name }) => db.prepare(`SELECT * FROM "${name}"`).all()).flatMap((r) => Object.values(r)).filter((v) => typeof v === 'string').join('\n');

test('"Delete my data": nothing this user wrote or asked for is left anywhere; the books and everybody else stay', () => {
  const db = freshDb({ chats: [7, 8] });
  const secret = 'purple walrus';
  for (const who of [7, 8]) {
    const mark = who === 7 ? secret : 'green heron';
    chatAt(db, `${mark} one`, 100, who);
    currentChat(db, who);
    appendHistory(db, who, [user(`${mark} two`), bot(`${mark} it is`)]);
    db.prepare('INSERT INTO conversations (chat_id, history, updated_at) VALUES (?,?,1)').run(who, JSON.stringify([user(mark)]));
    db.prepare("INSERT INTO agent_sessions (chat_id, session_id, model, created_at, last_used_at) VALUES (?,?,'m',1,1)").run(who, `s${who}`);
    db.prepare("INSERT INTO agent_files (session_id, name, origin) VALUES (?,?,'produced')").run(`s${who}`, `${mark}.png`);
    const { proposal } = createProposal(db, who, imageSpec({ prompt: mark, summary: mark }), { priceMicro: 270_000n, apiModel: PICTURE });
    db.prepare('UPDATE proposals SET message_id = 55 WHERE id = ?').run(proposal.id);
    addItem(db, { chatId: who, summary: mark, fileId: `${mark} file`, messageId: 500, url: `https://x.example/${mark}` });
    const clip = paidVideo(db, { chatId: who });
    db.prepare('UPDATE items SET prompt = ? WHERE id = ?').run(mark, clip);
    db.prepare("UPDATE media_jobs SET error = ? WHERE chat_id = ?").run(`refused: ${mark}`, who);
    db.prepare("INSERT INTO reservations (chat_id, req_key, model, micro_usd, state, created_at, note) VALUES (?,?,'m',1,'released',1,?)").run(who, `r${who}`, `media: ${mark}`);
  }
  const before = account(db);
  const others = allText(db).split('green heron').length;
  assert.deepEqual(forgetUser(db, 7), { cards: [55] });
  assert.ok(!allText(db).includes(secret));
  assert.equal(allText(db).split('green heron').length, others, 'the other user has lost something');
  assert.deepEqual([listChats(db, 7), current(db), recentItems(db, 7), account(db)], [[], null, [], before]);
  assert.equal(reconcile(db).ok, true);
  const { id } = db.prepare('SELECT id FROM items WHERE chat_id = 7').get();
  assert.equal(ownItem(db, 7, id), null, 'an old number still opens it');
  assert.deepEqual(db.prepare('SELECT state FROM proposals WHERE chat_id = 7').all(), [{ state: 'cancelled' }]);
  assert.deepEqual(forgetUser(db, 7), { cards: [] }, 'a second tap');
  // The same photo, seen again: it is theirs once more, under a new number.
  assert.notEqual(addItem(db, { messageId: 500, fileId: 'again' }), id);
});

test('"Delete my data" waits while something is being made or has not arrived', () => {
  const db = freshDb();
  const chat = chatAt(db, 'my words', 100);
  const item = paidVideo(db);
  const stays = () => { assert.equal(forgetUser(db, 7), null); assert.equal(listChats(db, 7)[0].id, chat); assert.ok(ownItem(db, 7, item)); };
  db.prepare("UPDATE media_jobs SET state = 'running'").run();
  stays();
  db.prepare("UPDATE media_jobs SET state = 'done'").run();
  db.prepare('UPDATE items SET delivered_at = NULL').run();
  stays();
  // Given up and refunded: nothing is on its way any more.
  db.prepare("UPDATE items SET outcome = 'refunded'").run();
  assert.deepEqual(forgetUser(db, 7), { cards: [] });
  assert.equal(count(db), 0);
});

test('a history that cannot be read is an empty one, not a crash', () => {
  const db = freshDb();
  const id = currentChat(db, 7);
  for (const broken of ['not json', '{"a":1}', 'null']) {
    db.prepare('UPDATE chats SET history = ? WHERE id = ?').run(broken, id);
    assert.deepEqual(loadHistory(db, 7), []);
    assert.deepEqual(listChats(db, 7), []);
  }
  appendHistory(db, 7, [user('again')]);
  assert.deepEqual(loadHistory(db, 7), [user('again')]);
});
