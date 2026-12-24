// Shared setup for the studio tests: OonaCode's media list as measured, a fresh database, and fakes
// for Telegram, the builder and the chat model. No tests here.

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { openDb, pendingMigrations, applyMigration, nowSec } from '../lib/db.mjs';
import { parseScaled } from '../lib/money.mjs';
import { mediaOffer } from '../lib/media.mjs';
import { extractChatModels } from '../lib/chat-models.mjs';
import { DEFAULT_SETTINGS } from '../lib/settings.mjs';
import { reserve, settle } from '../lib/billing.mjs';

export const MARGIN_E6 = parseScaled('3.0', 6);

// A margin of the tests' own, so that a price without it is seen; the bot's is 1 (settings.test.mjs).
// OonaCode's list: the shape and limits as served on 2026-12-23. The media prices and that of GPT-6.2 Astra ARE
// ROUND ONES MADE UP FOR THE TESTS ($0.27 a picture and $2.52 a 5 s video with this margin); LIVE_LISTING has the
// real ones for pictures and videos.
const image = (id, tiers, input_image, input_images, extra = {}) => ({ id, modality: 'image', available: true,
  pricing: { currency: 'USD', unit: 'image', tiers, ...(input_image ? { input_image } : {}) }, limits: { input_images, ...extra } });
const chat = (id, name, input, output, { vision = true, read = null, write = null } = {}) => ({ id, modality: 'chat', available: true, display_name: name,
  capabilities: { vision: { supported: vision }, tools: { supported: true } },
  pricing: { currency: 'USD', input_per_mtok: input, output_per_mtok: output, cache_read_per_mtok: read, cache_write_per_mtok: write } });
const CHAT_LISTING = [
  chat('copilot-auto', 'Copilot Auto', 0.24, 1.44),
  chat('gpt-6.2-astra', 'GPT-6.2 Astra', 0.48, 2.4, { read: 0.024, write: 0.6 }),
  chat('grok-4.7', 'Grok 4.7', 0.48, 1.44, { read: 0.12 }),
  chat('deepseek-v4-pro', 'DeepSeek V4 Pro (preview)', 0.24, 0.48, { vision: false }),
  chat('gpt-6-luna', 'GPT-6 Luna', 0.02, 0.1),
  chat('mimo-v2.6-flash', 'MiMo V2.6 Flash', 0.02, 0.1, { vision: false }),
];
const mediaListing = (p) => [
  image('grok-imagine-image-2.0', p.grok, p.grokInput, { min: 0, max: 5 }),
  image('qwen-image-3.0-pro', p.qwen, p.qwenInput, { min: 0, max: 3 }),
  image('oonacode-qwen-image-2512', p.own, 0, { min: 0, max: 0 }),
  image('oonacode-qwen-image-edit-2511', p.ownEdit, 0, { min: 1, max: 3 }),
  { id: 'grok-imagine-video-1.5-lite', modality: 'video', available: true, pricing: { currency: 'USD', unit: 'second', tiers: p.lite, input_image: p.liteInput },
    limits: { durations: { min: 1, max: 15 } } },
  { id: 'grok-imagine-video', modality: 'video', available: true, pricing: { currency: 'USD', unit: 'second', tiers: p.video, input_image: p.videoImage, input_video: p.videoInput },
    limits: { durations: { min: 1, max: 15 }, extend_durations: { min: 2, max: 10, default: 6 } } },
];
export const LISTING = [
  ...mediaListing({
    grok: { '1k-medium': 0.06, '1.5k-medium': 0.09, '2k-medium': 0.12 }, grokInput: 0.01,
    qwen: { '1k': 0.048, '2k': 0.09 }, qwenInput: 0.0036, own: { default: 0.15 }, ownEdit: { default: 0.2 },
    lite: { '480P': 0.084, '720P': 0.168, '1080P': 0.216 }, liteInput: 0.012,
    video: { '480P': 0.1, '720P': 0.2 }, videoImage: 0.0024, videoInput: 0.02,
  }),
  ...CHAT_LISTING,
];
export const LIVE_LISTING = [
  ...mediaListing({
    grok: { '1k-low': 0.0048, '1.5k-low': 0.006, '2k-low': 0.0072, '1k-medium': 0.0072, '1.5k-medium': 0.0084, '2k-medium': 0.0096 }, grokInput: 0.0012,
    qwen: { '1k': 0.004, '2k': 0.0075 }, qwenInput: 0.0003, own: { default: 0.015 }, ownEdit: { default: 0.02 },
    lite: { '480P': 0.0024, '720P': 0.0036, '1080P': 0.0168 }, liteInput: 0.0012,
    video: { '480P': 0.006, '720P': 0.0084 }, videoImage: 0.00024, videoInput: 0.0012,
  }),
  ...CHAT_LISTING,
];
export const OFFER = mediaOffer(LISTING);
export const LIVE_OFFER = mediaOffer(LIVE_LISTING);
export const CATALOG = extractChatModels(LISTING);
export const PICTURE = 'grok-imagine-image-2.0';
export const VIDEO = 'grok-imagine-video-1.5-lite';
export const VIDEO_EDIT = 'grok-imagine-video';
export const SETTINGS = { ...DEFAULT_SETTINGS, margin: 3 };

export const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('PNGBODY')]);
export const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('JPEGBODY')]);
// The smallest file that says how long it is: a clip of `seconds`, padded to `bytes`.
export function mp4(seconds = 5, bytes = 0) {
  const box = (name, body) => { const h = Buffer.alloc(8); h.writeUInt32BE(8 + body.length, 0); h.write(name, 4, 'latin1'); return Buffer.concat([h, body]); };
  const mvhd = Buffer.alloc(100);
  mvhd.writeUInt32BE(1000, 12);
  mvhd.writeUInt32BE(Math.round(seconds * 1000), 16);
  const head = Buffer.concat([box('ftyp', Buffer.from('isom0000isommp42')), box('moov', box('mvhd', mvhd))]);
  return Buffer.concat([head, box('mdat', Buffer.alloc(Math.max(0, bytes - head.length - 8)))]);
}

export function freshDb({ balanceMicro = 1_000_000, chats = [7] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pcnaibot-studio-'));
  const db = openDb(join(dir, 's.db'));
  for (const m of pendingMigrations(db)) applyMigration(db, m);
  for (const c of chats) {
    db.prepare('INSERT INTO users (chat_id, model, created_at, balance_micro_usd) VALUES (?,?,?,?)').run(c, 'studio', nowSec(), balanceMicro);
    // The money came from somewhere: a ledger row, so reconcile() closes from the start.
    db.prepare(`INSERT INTO ledger (chat_id, delta_micro_usd, kind, idem_key, note, created_at) VALUES (?,?, 'adjust', ?, 'test seed', ?)`)
      .run(c, balanceMicro, `seed:${c}`, nowSec());
  }
  return db;
}
export const user = (db, chatId = 7) => db.prepare('SELECT balance_micro_usd b, reserved_micro_usd r FROM users WHERE chat_id = ?').get(chatId);

// Telegram. `fail` names methods that answer a definite refusal; `unknown` methods that time out.
export function fakeTg({ fail = [], unknown = [], download = JPEG } = {}) {
  const sent = [];
  let mid = 100;
  const send = (kind, extra, result) => {
    if (unknown.includes(kind)) { sent.push({ kind, lost: true, ...extra }); return { ok: false, unknown: true, description: 'timeout' }; }
    if (fail.includes(kind)) { sent.push({ kind, refused: true, ...extra }); return { ok: false, unknown: false, description: 'Bad Request' }; }
    const message_id = ++mid;
    sent.push({ kind, message_id, ...extra });
    return { ok: true, result: { message_id, ...result } };
  };
  return {
    sent,
    downloads: 0,
    async downloadFile() { this.downloads++; return download ? { ok: true, buffer: download } : { ok: false, reason: 'gone' }; },
    sendPhoto: async (chatId, buf, o) => send('photo', { chatId, caption: o.caption, keyboard: o.replyMarkup }, { photo: [{ file_id: 'small' }, { file_id: `PHOTO-${mid + 1}` }] }),
    sendDocument: async (chatId, buf, o) => send('document', { chatId, caption: o.caption, keyboard: o.replyMarkup }, { document: { file_id: `DOC-${mid + 1}` } }),
    sendVideo: async (chatId, buf, o) => send('video', { chatId, caption: o.caption, keyboard: o.replyMarkup }, { video: { file_id: `VID-${mid + 1}` } }),
    sendMessage: async (chatId, text, extra = {}) => send('message', { chatId, text, keyboard: extra.reply_markup }),
    call: async (method, p) => send(method, p),
  };
}

// The builder.
export function fakeMedia({ image = null, video = null, change = video, videoView = null, bytes = PNG } = {}) {
  const calls = [];
  return {
    calls,
    generateImage: async (req) => { calls.push({ op: 'image', req }); if (image instanceof Error) throw image; return image; },
    createVideo: async (req) => { calls.push({ op: 'video', req }); if (video instanceof Error) throw video; return video; },
    changeVideo: async (req) => { calls.push({ op: 'change', req }); if (change instanceof Error) throw change; return change; },
    getVideo: async (id) => { calls.push({ op: 'get', id }); if (videoView instanceof Error) throw videoView; return typeof videoView === 'function' ? videoView() : videoView; },
    download: async (url, opts = {}) => {
      calls.push({ op: 'download', url });
      if (bytes instanceof Error) throw bytes;
      if (opts.maxBytes && bytes.length > opts.maxBytes) throw new Error('too big');
      return bytes;
    },
  };
}

export const IMAGE_OK = (credits = 90) => ({
  data: [{ url: 'https://x.example/a.png' }],
  expires_at: new Date(Date.now() + 86400e3).toISOString(),
  usage: { images: 1, input_images: 0, credits },
});

export function imageSpec(over = {}) {
  return { kind: 'image', model: PICTURE, prompt: 'a red fox in snow', summary: 'A red fox in the snow', shape: 'square',
    seconds: null, resolution: null, sources: [], startItemId: null, newVersionOf: null, mode: null, sourceSeconds: null, ...over };
}
export function videoSpec(over = {}) {
  return { kind: 'video', model: VIDEO, prompt: 'a horse on a beach', summary: 'A horse running on a beach', shape: 'wide',
    seconds: 5, resolution: '720P', sources: [], startItemId: null, newVersionOf: null, mode: null, sourceSeconds: null, ...over };
}
// A clip changed itself ('edit') or continued ('extend', then `seconds` is what is added).
export function changeSpec(clipId, over = {}) {
  return { kind: 'video', model: VIDEO_EDIT, prompt: 'make it snow', summary: 'The same beach, in the snow', shape: 'same',
    seconds: null, resolution: '720P', sources: [clipId], startItemId: null, newVersionOf: null, mode: 'edit', sourceSeconds: 5, ...over };
}

// A delivered video the user was charged `micro` for, through the real reserve -> settle path, so
// its ledger row is keyed exactly as production writes it. `micro` 0 makes a $0 video.
export function paidVideo(db, { chatId = 7, micro = 252_000 } = {}) {
  const n = db.prepare('SELECT COUNT(*) n FROM media_jobs').get().n + 1;
  const { reservationId } = reserve(db, { chatId, reqKey: `proposal:test-video-${n}`, model: VIDEO, microUsd: BigInt(micro) });
  settle(db, reservationId, BigInt(micro));
  const job = db.prepare(
    `INSERT INTO media_jobs (chat_id, kind, model, api_model, reservation_id, state, created_at, finished_at)
     VALUES (?, 'video', '${VIDEO}', '${VIDEO}', ?, 'done', ?, ?)`
  ).run(chatId, reservationId, nowSec(), nowSec()).lastInsertRowid;
  return Number(db.prepare(
    `INSERT INTO items (chat_id, kind, job_id, summary, prompt, seconds, delivered_at, created_at) VALUES (?, 'video', ?, 'a clip', 'a clip', 5, ?, ?)`
  ).run(chatId, job, nowSec(), nowSec()).lastInsertRowid);
}

// An item row, as the bot would have made it.
export function addItem(db, { chatId = 7, kind = 'image', summary = 'a thing', startItemId = null, url = null, fileId = 'F1', messageId = null, proposalId = null, seconds = kind === 'video' ? 5 : null, jobId = null } = {}) {
  const r = db.prepare(
    `INSERT INTO items (chat_id, kind, summary, prompt, start_item_id, tg_file_id, tg_message_id, result_url, result_expires_at,
                        delivered_at, proposal_id, seconds, job_id, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run(chatId, kind, summary, summary, startItemId, fileId, messageId, url, url ? nowSec() + 3600 : null, nowSec(), proposalId, seconds, jobId, nowSec());
  return Number(r.lastInsertRowid);
}
