// bot.mjs as a process of its own, for the tests that need the whole of it: a made-up config, and EVERY outgoing
// request sent to a world of ours on 127.0.0.1. launch() is the bare process; scene() is what most tests use: a
// bot with a few users and an AI gateway that repeats what it heard.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { kvGetJson } from '../lib/db.mjs';
import { DICTS, t as translate } from '../lib/i18n.mjs';
import { telegramLength } from '../lib/telegram.mjs';
import { freshDb, IMAGE_OK, LISTING, mp4, PNG } from './fixtures.mjs';

const BOT = join(dirname(fileURLToPath(import.meta.url)), '..', 'bot.mjs');
export const OWNER = 99;

// Loaded before bot.mjs: no request leaves this machine. (And Windows refuses fsync on a handle
// opened for reading; there, only that error is let go.)
const PRELOAD = `data:text/javascript,${encodeURIComponent(`
  import fs from 'node:fs'; import http from 'node:http'; import https from 'node:https'; import { syncBuiltinESMExports } from 'node:module';
  const send = globalThis.fetch;
  https.request = (to, options, done) => http.request(new URL(process.env.FAKE_WORLD + '/' + to.host + to.pathname + to.search), options, done);
  globalThis.fetch = (to, init) => { const u = new URL(String(to?.url ?? to)); return send(process.env.FAKE_WORLD + '/' + u.host + u.pathname + u.search, init); };
  if (process.platform === 'win32') {
    const real = fs.fsyncSync;
    fs.fsyncSync = (fd) => { try { real(fd); } catch (e) { if (e.code !== 'EPERM') throw e; } };
    syncBuiltinESMExports();
  }`)}`;

export const freePort = () => new Promise((done) => { const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => done(port)); }); });
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const HOUR_MS = 3_600_000;

export const SKIP = { skip: existsSync(BOT) ? false : 'bot.mjs is not here' };

// What a request carried: JSON, or the fields of a form, where a file is { name, type, bytes }.
async function bodyOf(req, raw) {
  const type = req.headers['content-type'] ?? '';
  if (!type.startsWith('multipart/form-data')) { try { return JSON.parse(raw); } catch { return null; } }
  const out = {};
  for (const [k, v] of await new Response(raw, { headers: { 'content-type': type } }).formData()) {
    out[k] = typeof v === 'string' ? v : { name: v.name, type: v.type, bytes: Buffer.from(await v.arrayBuffer()) };
  }
  return out;
}
// The messages with a file in them, and the field it is in.
const WITH_FILE = { sendPhoto: 'photo', sendVideo: 'video', sendDocument: 'document' };

// bot.mjs, started with `db` in a world of ours. `world(host, path, query, body)` answers everything that
// is not Telegram: a value = JSON with 200, a Buffer = those bytes, null = 503, { http, json } = that status,
// 'lost' = the connection breaks after the request went out; a promise is waited for. Files a user sends, and those
// the bot sent, are in `files`, by file_id. `refuses(text, message)` says which messages Telegram will not take:
// true = blocked by the user, a text = that reason, a number = too many now, again after that many seconds, 'lost' =
// nobody knows whether it arrived. `calls` is all that Telegram was asked. All of it is put into `bot`.
export async function launch(t, db, world, conf = {}, bot = {}) {
  // What the bot counts by the hour and by the day (UTC) begins anew at the full hour: no test starts just before it.
  const left = HOUR_MS - (Date.now() % HOUR_MS);
  if (left < 30_000) await sleep(left + 50);
  const updates = [];
  // The numbers go on where another bot with this database stopped.
  const first = kvGetJson(db, 'tg:offset')?.offset ?? 1;
  // Every message, as { method, chat, text, keyboard, id, replyTo, file }; `text` of a file is its caption.
  const said = [];
  const toasts = [];
  const files = new Map();
  const page = [];                                        // what was set on the bot's own page
  const calls = [];
  Object.assign(bot, { said, toasts, files, page, calls, refuses: () => false });
  const parsed = (v) => (typeof v === 'string' ? JSON.parse(v) : v);   // in a form, everything is text
  const telegram = (method, body) => {
    if (method !== 'getUpdates') calls.push({ method, ...body });
    if (method === 'getMe') return { ok: true, result: { id: 1, username: 'TestBot', can_read_all_group_messages: false } };
    if (method === 'getUpdates') return { ok: true, result: updates.filter((u) => u.update_id >= (body.offset ?? 0)) };
    if (method === 'getFile') {
      const buf = files.get(body.file_id);
      return buf ? { ok: true, result: { file_path: body.file_id, file_size: buf.length } } : { ok: false, error_code: 400, description: 'Bad Request: wrong file_id' };
    }
    if (method === 'getMyDescription') return { ok: true, result: { description: body.language_code === 'hy' ? DICTS.hy['profile.description'] : '' } };
    if (/^setMy(Short)?Description$/.test(method)) page.push({ method, ...body });
    if (method === 'answerCallbackQuery') toasts.push(body.text);
    const field = WITH_FILE[method];
    if (!field && method !== 'sendMessage' && method !== 'editMessageText') return { ok: true, result: { message_id: 1000 + said.length } };
    const m = { method, chat: Number(body.chat_id), text: body.text ?? body.caption ?? '', keyboard: parsed(body.reply_markup), id: body.message_id ?? first * 1000 + 1 + said.length,
      replyTo: parsed(body.reply_parameters)?.message_id ?? null, file: body[field] ?? null };
    const refused = bot.refuses(m.text, m);
    if (refused === 'lost') return refused;
    if (typeof refused === 'number') return { http: 429, json: { ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: refused } } };
    if (refused === true) return { ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' };
    if (refused) return { ok: false, error_code: 400, description: `Bad Request: ${refused}` };
    if (telegramLength(m.text) > (field ? 1024 : 4096)) return { ok: false, error_code: 400, description: 'Bad Request: message is too long' };
    said.push(m);
    if (!field) return { ok: true, result: { message_id: m.id } };
    const file_id = `SENT-${m.id}`;
    if (m.file?.bytes) files.set(file_id, m.file.bytes);
    return { ok: true, result: { message_id: m.id, [field]: field === 'photo' ? [{ file_id: 'small' }, { file_id }] : { file_id } } };
  };
  const server = createServer((req, res) => {
    const got = [];
    req.on('data', (c) => got.push(c));
    req.on('end', async () => {
      const u = new URL(req.url, 'http://x');
      const [, host, ...rest] = u.pathname.split('/');
      if (host === 'api.telegram.org' && rest[0] === 'file') { res.end(files.get(rest.at(-1))); return; }
      const body = await bodyOf(req, Buffer.concat(got));
      const answer = host === 'api.telegram.org' ? telegram(rest.at(-1), body) : await world(host, `/${rest.join('/')}`, u.searchParams, body);
      if (answer === 'lost') { res.destroy(); return; }
      if (Buffer.isBuffer(answer)) { res.end(answer); return; }
      if (answer?.result?.length === 0) await sleep(50);  // no updates yet
      res.writeHead(answer?.http ?? (answer ? 200 : 503), { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer?.json ?? answer ?? { error: { message: 'not in this world' } }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));

  const dir = mkdtempSync(join(tmpdir(), 'pcnaibot-bot-'));
  const adminPort = await freePort();
  const adminToken = 'a'.repeat(40);
  writeFileSync(join(dir, 'bot.conf'), Object.entries({
    // Three times the listed prices, so that one shown or charged without the margin is seen.
    MARGIN: 3,
    TELEGRAM_TOKEN: '1:test', OONACODE_KEY: 'test', OPEN_TO_ALL: 1, ADMIN_CHAT_IDS: OWNER,
    DB_PATH: db.name, BOT_HEARTBEAT_FILE: join(dir, 'bot-heartbeat.json'), ADMIN_API_TOKEN: adminToken, ADMIN_API_PORT: adminPort, ...conf,
  }).map(([k, v]) => `${k}=${v}`).join('\n'));
  let log = '';
  const proc = spawn(process.execPath, ['--import', PRELOAD, BOT], {
    env: { ...process.env, PCNAIBOT_CONF: join(dir, 'bot.conf'), FAKE_WORLD: `http://127.0.0.1:${server.address().port}` },
  });
  for (const s of [proc.stdout, proc.stderr]) s.on('data', (c) => { log += c; });
  t.after(() => { proc.kill('SIGKILL'); server.closeAllConnections(); server.close(); db.close(); });

  // Patient: with many tests at once on a busy computer a bot takes its time to start.
  const wait = async (find, what) => {
    for (let i = 0; i < 600; i++) {
      const hit = find();
      if (hit) return hit;
      assert.equal(proc.exitCode, null, `the bot ended:\n${log}`);
      await sleep(50);
    }
    return assert.fail(`${what()}\n${log.slice(-3000)}`);
  };
  // The first message to `chat` that contains `text`, from message number `from` on: the whole of it.
  const gets = (chat, text, from = 0) => wait(() => said.slice(from).find((m) => m.chat === chat && m.text.includes(text)),
    () => `chat ${chat} never heard "${text}". It heard: ${JSON.stringify(said.slice(from).filter((m) => m.chat === chat).map((m) => ({ ...m, file: m.file?.name })))}`);
  const hears = async (...a) => (await gets(...a)).text;
  const push = (up) => { updates.push({ update_id: first + updates.length, ...up }); };
  // A message from `chat`; `over` for what is not plain text. Returns where to listen from. Those written without
  // waiting in between reach the bot together.
  const write = (chat, text, over = {}) => {
    const from = said.length;
    push({ message: { message_id: first + updates.length, date: 1, chat: { id: chat, type: 'private' }, from: { id: chat, language_code: 'en' }, ...(text === null ? {} : { text }), ...over } });
    return from;
  };
  // A tap on the button with this data, under message `id`. Returns the pop-up's text.
  const tap = async (chat, data, id = 1) => {
    const n = toasts.length;
    push({ callback_query: { id: `q${updates.length}`, from: { id: chat, language_code: 'en' }, message: { message_id: id, chat: { id: chat, type: 'private' } }, data } });
    await wait(() => toasts.length > n, () => `the tap on ${data} was never answered`);
    return toasts[n];
  };
  const admin = async (path, body = null) => {
    const r = await fetch(`http://127.0.0.1:${adminPort}${path}`, {
      method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, data: await r.json() };
  };
  // The process ends at once, as in a crash.
  const kill = () => new Promise((r) => { proc.once('exit', r); proc.kill('SIGKILL'); });
  // What it wrote down about itself last; null while that is being written.
  const heartbeat = () => { try { return JSON.parse(readFileSync(join(dir, 'bot-heartbeat.json'), 'utf8')); } catch { return null; } };
  return Object.assign(bot, { wait, gets, hears, write, tap, admin, kill, heartbeat, log: () => log });
}

// ---- a scene --------------------------------------------------------------------------------

export const START = 1_000_000;
export const FREE = 'copilot-auto';
export const ASTRA = 'gpt-6.2-astra';
// What an answer of Astra uses here, and what it costs at three times the prices in LISTING: 4,000 x $0.48 +
// 400 x $2.40 + 1,000 from the cache x $0.024, per million.
export const ASTRA_USAGE = { input_tokens: 4000, output_tokens: 400, cache_read_input_tokens: 1000 };
export const ASTRA_COST = 8712;
export const APPLE = { kind: 'image', prompt: 'a red apple on a table', summary: 'A red apple', shape: 'square' };
export const FORWARDED = { forward_origin: { type: 'user', date: 1, sender_user: { id: 5, is_bot: false, first_name: 'Anna' } } };
// What cannot be opened here.
export const PDF = { document: { file_id: 'D1', mime_type: 'application/pdf' } };
export const CLOSED = [PDF, { poll: { id: '1', question: 'Tea?', options: [] } }, { contact: { phone_number: '1', first_name: 'Anna' } }, { location: { latitude: 40, longitude: 44 } }];

export const says = (text, usage = { input_tokens: 10, output_tokens: 5 }) => ({ content: [{ type: 'text', text }], stop_reason: 'end_turn', usage });
export const proposes = (input, text = null, usage = { input_tokens: 10, output_tokens: 5 }) => ({
  content: [...(text ? [{ type: 'text', text }] : []), { type: 'tool_use', id: 'u1', name: 'propose', input }], stop_reason: 'tool_use', usage });
// The bot's own check whether a model can show a card.
export const isCheck = (body) => /^You make pictures for the user\. When/.test(body.system);
// What the model was sent last; the user's own words, which are its last line; and what is attached to it.
export const sentTo = (body) => { const c = body.messages.at(-1).content; return typeof c === 'string' ? c : c.find((x) => x.type === 'text').text; };
export const wordsIn = (body) => sentTo(body).split('\n').at(-1);
export const picturesIn = (body) => { const c = body.messages.at(-1).content; return typeof c === 'string' ? [] : c.filter((x) => x.type === 'image').map((x) => Buffer.from(x.source.data, 'base64')); };
// Something that waits until it is let go.
export const hold = () => { let open; const until = new Promise((r) => { open = r; }); return { until, open }; };
export const buttonsOf = (m) => (m.keyboard?.inline_keyboard ?? []).flat();
// The longest piece of a text of ours that has no {placeholder} in it.
export const pieceOf = (lang, key) => DICTS[lang][key].split(/\{\w+\}/).sort((a, b) => b.length - a.length)[0];
// The whole of it in English, with these values.
export const textOf = (key, values) => translate('en', key, values);
// What is said to a photo and to a clip that come without words, and the number they got.
export const GOT_PHOTO = pieceOf('en', 'msg.got_photo');
export const GOT_CLIP = pieceOf('en', 'msg.got_video');
export const idIn = (text) => Number(/#(\d+)/.exec(text)[1]);
// A piece of a long text: `n` characters that begin and end with its name.
export const piece = (name, n) => `${name} ${'x'.repeat(n - 2 * name.length - 2)} ${name}`;
// Every part is in the text, one after the other.
export function inOrder(text, parts) {
  let at = 0;
  for (const p of parts) {
    const i = text.indexOf(p, at);
    assert.ok(i >= 0, `"${p}" is ${text.includes(p) ? 'not in its place' : 'missing'} in:\n${text}`);
    at = i + p.length;
  }
}

// A bot with these users, and a gateway that repeats what it heard unless `scene.reply` says otherwise. What reached
// the gateway: `asked` (questions to a chat model), `listened` (recordings, where `speech` says what is said in
// them), `made` (pictures and clips). `slow`: a promise a picture waits for. `listing()`: the models it offers. `db`: it goes on with this database, which
// another one had.
export async function scene(t, { chats = [7, OWNER], balanceMicro = START, conf = {}, before = null, listing = LISTING, db = freshDb({ balanceMicro, chats }) } = {}) {
  before?.(db);
  const s = { db, asked: [], reply: null, listened: [], speech: null, made: [], credits: 90, listing: () => listing };
  const world = async (host, path, query, body) => {
    // Where a result is fetched from: x.example/<file_id>, or any picture or clip.
    if (host === 'x.example') return s.files.get(path.slice(1)) ?? (path.endsWith('.mp4') ? mp4(5) : PNG);
    if (host !== 'api.oonacode.oonak.ai') return null;
    if (path === '/v1/models') return { data: await s.listing() };
    if (path === '/v1/audio/transcriptions') { s.listened.push(body); return (await s.speech?.(body)) ?? null; }
    if (path === '/v1/images/generations') { s.made.push(body); await s.slow; return IMAGE_OK(s.credits); }
    if (path === '/v1/videos') { s.made.push(body); return { id: `clip-${s.made.length}`, status: 'queued' }; }
    if (path !== '/v1/messages') return null;
    if (isCheck(body)) return proposes(APPLE);
    s.asked.push(body);
    return (await s.reply?.(body)) ?? (body.model === ASTRA ? says(`Astra heard: ${wordsIn(body)}`, ASTRA_USAGE) : says(`Copilot heard: ${wordsIn(body)}`));
  };
  await launch(t, db, world, conf, s);
  s.choose = (model, chat = 7) => db.prepare('UPDATE users SET chat_model = ? WHERE chat_id = ?').run(model, chat);
  s.chatOf = (chat = 7) => db.prepare('SELECT current_chat c FROM users WHERE chat_id = ?').get(chat).c;
  s.historyOf = (id) => JSON.parse(db.prepare('SELECT history FROM chats WHERE id = ?').get(id)?.history ?? '[]').map((m) => m.content);
  // The saved chat of a user, once it has `n` lines: an answer is written down a moment after it was heard.
  s.kept = (n, chat = 7) => s.wait(() => { const h = s.historyOf(s.chatOf(chat)); return h.length >= n && h; }, () => `${n} lines were not kept: ${JSON.stringify(s.historyOf(s.chatOf(chat)))}`);
  s.langOf = (chat) => db.prepare('SELECT lang FROM users WHERE chat_id = ?').get(chat).lang;
  s.cards = (chat = 7) => db.prepare('SELECT * FROM proposals WHERE chat_id = ? ORDER BY id').all(chat);
  s.heard = (chat, from = 0) => s.said.slice(from).filter((m) => m.chat === chat).map((m) => m.text);
  s.askedFor = (n) => s.wait(() => s.asked.length >= n, () => `${s.asked.length} of ${n} questions reached a model`);
  s.settled = () => s.wait(() => db.prepare("SELECT COUNT(*) n FROM reservations WHERE state = 'open'").get().n === 0, () => 'a reservation was left open');
  return s;
}
