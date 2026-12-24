// The user's chats: every conversation is kept (owner, 2026-12-23: "it should keep the user sessions").
//
// WHERE A SESSION LIVES. Here, in our own database -- never at a model provider. A provider remembers
// nothing between two messages: what makes it a conversation is that we send the earlier part along each
// time. So a chat goes on after a restart, after a week, and with ANOTHER model than it began with.
//
// Each user has one current chat (users.current_chat). 🆕 New chat starts another and keeps the old one;
// 💬 My chats goes back to any of them. The pictures and videos belong to the user, not to a chat.
//
// What is kept is plain strings: the user's words, the model's words, and the bot's records in
// parentheses ("(Picture #12 was made and sent: …)"). A tool call and its result live inside one turn;
// stored tool blocks break the moment a trimmed window starts at a tool_result.

import { immediate } from './db.mjs';
import { nowSec } from './time.mjs';

export const HISTORY_MAX = 40;
// What is sent to a model of one long chat, newest part first. A person reads "the last part"; a model
// is charged for all of it, every message.
export const HISTORY_MAX_CHARS = 40000;
export const KEPT_CHATS = 50;
const KEPT_MESSAGES = 200;

export function normalizeHistory(msgs, max = HISTORY_MAX, maxChars = HISTORY_MAX_CHARS) {
  const out = [];
  for (const m of msgs) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant') || typeof m.content !== 'string' || !m.content.trim()) continue;
    const last = out[out.length - 1];
    if (last && last.role === m.role) last.content = `${last.content}\n\n${m.content}`;
    else out.push({ role: m.role, content: m.content });
  }
  let trimmed = out.slice(-max);
  let chars = trimmed.reduce((n, m) => n + m.content.length, 0);
  // The newest message always goes, however long it is.
  while (trimmed.length > 1 && chars > maxChars) { chars -= trimmed[0].content.length; trimmed = trimmed.slice(1); }
  while (trimmed.length && trimmed[0].role !== 'user') trimmed = trimmed.slice(1);
  return trimmed;
}

const parse = (json) => { try { const a = JSON.parse(json); return Array.isArray(a) ? a : []; } catch { return []; } };
const row = (db, chatId, id) => db.prepare('SELECT * FROM chats WHERE id = ? AND chat_id = ?').get(id, chatId) ?? null;

// Inside a transaction already open (immediate() does not nest).
function findOrMake(db, chatId, now) {
  const id = db.prepare('SELECT current_chat c FROM users WHERE chat_id = ?').get(chatId)?.c ?? null;
  if (id !== null && row(db, chatId, id)) return id;
  const made = Number(db.prepare("INSERT INTO chats (chat_id, history, created_at, updated_at) VALUES (?, '[]', ?, ?)").run(chatId, now, now).lastInsertRowid);
  db.prepare('UPDATE users SET current_chat = ? WHERE chat_id = ?').run(made, chatId);
  return made;
}

// The chat the user is in now, made when there is none (a new user, or one who deleted it).
export const currentChat = (db, chatId, now = nowSec()) => immediate(db, () => findOrMake(db, chatId, now));

const historyOf = (db, chatId, id) => parse(row(db, chatId, id ?? currentChat(db, chatId))?.history ?? '[]');
export const loadHistory = (db, chatId, max = HISTORY_MAX, id = null) => normalizeHistory(historyOf(db, chatId, id), max);

// The bot's notes in a message ("(The user is replying to #12.)") are lines of their own; what somebody else
// wrote -- a forwarded message, a recording -- is quoted under such a note, line by line ("> "). Only the notes the bot
// really writes: "(The user manual is wrong)" is the user's own line, and a chat of nothing but notes is an empty one.
export const NOTE = String.raw`\(The user (?:sent|forwarded this|is replying to|spoke this;|wrote this with|pressed|tapped the|cancelled card) `;
const NOTE_LINE = new RegExp(`^${NOTE}`);
const withoutNotes = (content) => String(content ?? '').split('\n').filter((l) => !NOTE_LINE.test(l));
export const quoted = (text) => String(text ?? '').split('\n').map((l) => `> ${l}`).join('\n');
export const ownWords = (content) => withoutNotes(content).filter((l) => !/^> /.test(l)).join('\n').trim();

// The first words the user wrote in a chat, or else the first ones they forwarded: what the chat is called.
export function titleOf(history) {
  for (const m of history) {
    if (m?.role !== 'user' || typeof m.content !== 'string') continue;
    const said = (ownWords(m.content) || withoutNotes(m.content).map((l) => l.replace(/^> /, '')).join('\n')).replace(/\s+/g, ' ').trim();
    if (said) return [...said].length > 40 ? `${[...said].slice(0, 39).join('').trim()}…` : said;
  }
  return null;
}

// Re-read and append in ONE transaction: a record written while the model was thinking (a picture
// delivered meanwhile) is never overwritten by the turn that started before it. `id` is the chat the
// turn began in; one the user has deleted meanwhile is not brought back.
export function appendHistory(db, chatId, entries, id = null) {
  const target = id ?? currentChat(db, chatId);
  immediate(db, () => {
    const r = row(db, chatId, target);
    if (!r) return;
    // Records may start a conversation (an assistant line first); normalizeHistory drops it only from
    // what is SENT, so the list kept here is the whole one, trimmed generously.
    const merged = [...parse(r.history), ...entries];
    db.prepare('UPDATE chats SET history = ?, title = COALESCE(title, ?), updated_at = ? WHERE id = ?')
      .run(JSON.stringify(merged.slice(-KEPT_MESSAGES)), titleOf(merged), nowSec(), target);
  });
}

// A record of what the bot did, kept for the model in the chat the user is in, or in chat `id`.
export const noteFor = (db) => (chatId, text, id = null) => appendHistory(db, chatId, [{ role: 'assistant', content: text }], id);

// 🆕 A new chat. One in which the user has said nothing yet is used again -- unless `inUse(id)`: an answer
// is being written in it, and the user's words are kept together with that answer, so it only looks empty.
// The oldest beyond KEPT_CHATS goes; the user's list shows far fewer (bot.mjs CHATS_SHOWN).
export function newChat(db, chatId, now = nowSec(), { inUse = () => false } = {}) {
  return immediate(db, () => {
    const cur = row(db, chatId, db.prepare('SELECT current_chat c FROM users WHERE chat_id = ?').get(chatId)?.c ?? -1);
    if (cur && titleOf(parse(cur.history)) === null && !inUse(cur.id)) {
      db.prepare("UPDATE chats SET history = '[]', updated_at = ? WHERE id = ?").run(now, cur.id);
      return cur.id;
    }
    db.prepare('UPDATE users SET current_chat = NULL WHERE chat_id = ?').run(chatId);
    const id = findOrMake(db, chatId, now);
    db.prepare('DELETE FROM chats WHERE chat_id = ? AND id NOT IN (SELECT id FROM chats WHERE chat_id = ? ORDER BY updated_at DESC, id DESC LIMIT ?)')
      .run(chatId, chatId, KEPT_CHATS);
    return id;
  });
}

// The user's chats, newest first: { id, title, updatedAt, current }. An empty one is not a chat yet.
export function listChats(db, chatId, limit = 8) {
  const cur = db.prepare('SELECT current_chat c FROM users WHERE chat_id = ?').get(chatId)?.c ?? null;
  return db.prepare("SELECT id, title, history, updated_at FROM chats WHERE chat_id = ? AND history <> '[]' ORDER BY updated_at DESC, id DESC").all(chatId)
    .map((r) => ({ id: r.id, title: r.title ?? titleOf(parse(r.history)), updatedAt: r.updated_at, current: r.id === cur }))
    .filter((c) => c.title !== null)
    .slice(0, limit);
}

// Go back to a chat. Returns { id, title, last } -- `last` is its last exchange, to be reminded by --
// or null when it is not this user's (or is gone).
export function openChat(db, chatId, id) {
  const r = row(db, chatId, id);
  if (!r) return null;
  db.prepare('UPDATE users SET current_chat = ? WHERE chat_id = ?').run(id, chatId);
  const history = parse(r.history);
  return { id, title: r.title ?? titleOf(history), last: normalizeHistory(history, 2) };
}

// 🗑 "Delete my data" (/privacy): every chat goes, and of each picture and video what it was asked for and the way to find
// it again. Amounts, models and times stay: those are the books. Returns the messages of the cards that were still
// open, or null when nothing was deleted: something is being made or has not arrived yet. It is paid for, and its
// words are needed until then.
export function forgetUser(db, chatId, now = nowSec()) {
  return immediate(db, () => {
    if (db.prepare("SELECT 1 FROM media_jobs WHERE chat_id = ? AND state = 'running'").get(chatId)
      || db.prepare("SELECT 1 FROM items WHERE chat_id = ? AND kind <> 'upload' AND delivered_at IS NULL AND outcome IS NULL").get(chatId)) return null;
    const cards = db.prepare("SELECT message_id id FROM proposals WHERE chat_id = ? AND state = 'open' AND message_id IS NOT NULL").all(chatId);
    db.prepare('UPDATE users SET current_chat = NULL WHERE chat_id = ?').run(chatId);
    db.prepare('DELETE FROM chats WHERE chat_id = ?').run(chatId);
    db.prepare('DELETE FROM conversations WHERE chat_id = ?').run(chatId);
    // From the chats of before 2026-09-26: the names of the files made in them.
    db.prepare('DELETE FROM agent_files WHERE session_id IN (SELECT session_id FROM agent_sessions WHERE chat_id = ?)').run(chatId);
    db.prepare('DELETE FROM agent_sessions WHERE chat_id = ?').run(chatId);
    db.prepare("UPDATE proposals SET state = 'cancelled', decided_at = ? WHERE chat_id = ? AND state = 'open'").run(now, chatId);
    db.prepare("UPDATE proposals SET prompt = '', summary = '' WHERE chat_id = ?").run(chatId);
    db.prepare(`UPDATE items SET summary = NULL, prompt = NULL, tg_file_id = NULL, tg_message_id = NULL, result_url = NULL, forgotten_at = ?
      WHERE chat_id = ? AND forgotten_at IS NULL`).run(now, chatId);
    // Why something failed can quote what was asked for.
    db.prepare('UPDATE media_jobs SET error = NULL, result_url = NULL WHERE chat_id = ?').run(chatId);
    db.prepare("UPDATE reservations SET note = NULL WHERE chat_id = ? AND state = 'released'").run(chatId);
    return { cards: cards.map((c) => c.id) };
  });
}

// Deleted means deleted: `conversations` still holds what each user said before chats had a table of their
// own (migration 020 copied it), so that copy goes too.
export function deleteChat(db, chatId, id) {
  return immediate(db, () => {
    const gone = db.prepare('DELETE FROM chats WHERE id = ? AND chat_id = ?').run(id, chatId).changes === 1;
    if (gone) {
      db.prepare('UPDATE users SET current_chat = NULL WHERE chat_id = ? AND current_chat = ?').run(chatId, id);
      db.prepare('DELETE FROM conversations WHERE chat_id = ?').run(chatId);
    }
    return gone;
  });
}
