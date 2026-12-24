// Cards, the ✅ that pays, and the builder's jobs -- every place money moves in the studio.
//
// THE RULES (owner, 2026-09-26, and this repo's money doctrine):
//   * For a picture or a video, money moves ONLY when the user presses ✅ on a card; "Again" opens
//     a card. (What a paid chat model costs is bot.mjs's business, not this file's.)
//   * The button's price is the most the user pays. Exactly that is reserved; the settle is what
//     OonaCode charged x our margin, CAPPED at the button (a cap that bites is the house's loss and
//     is logged as an error). With our fixed sizes, tiers and lengths the two are equal.
//   * No overdraft: a balance under the price is refused before anything is called.
//   * A call that positively did not run is released in full; one that MAY have run is HELD (the
//     age-out returns it within the hour). A failed read resolves nothing.
//   * The ✅ path is SYNCHRONOUS up to the reservation (better-sqlite3 is synchronous, so nothing
//     can interleave): card state, reservation and job row are written before the first await.
//     Two taps, two callbacks or a tap racing a new card can never charge twice -- and the
//     reservation's UNIQUE req_key ('proposal:<id>') makes a second one impossible at the database.
//   * A job row exists BEFORE the provider is called, so a restart always knows what was running.
//   * A paid result that could not be sent is re-sent (a duplicate picture is harmless; a missing
//     paid one is not). One that can no longer be sent is refunded, once -- unless a send may have
//     arrived, which a person decides (see "delivery" below).

import { lstatSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

import { log, errFields, chatTag } from './log.mjs';
import { nowSec } from './time.mjs';
import { immediate } from './db.mjs';
import { Bucket } from './oonacode.mjs';
import { reserve, settle, release, hold, InsufficientFunds } from './billing.mjs';
import { creditsToMicroUsd } from './money.mjs';
import {
  MEDIA_MODELS, MediaError, priceFor, usdToMicro, priceLabel, balanceLabel, shapeParams, pictureSize, mp4Seconds,
  clipModes, wholeSeconds, maxInputs, videoDurations, extendDurations,
} from './media.mjs';
import { escapeHtml, sendPatiently } from './telegram.mjs';
import { t, langOf } from './i18n.mjs';
import { itemChargedMicro } from './rewards.mjs';
import { isOutage } from './failures.mjs';

export const CARD_TTL_SEC = 24 * 3600;
// A clip normally takes 1-5 minutes. One the provider still calls unfinished after this is given
// up on (pollVideos), and its money held, then returned by the age-out.
export const VIDEO_GIVE_UP_SEC = 3 * 3600;
// Telegram refuses a PHOTO over 10 MB; a bigger picture goes as a file.
export const PHOTO_MAX_BYTES = 10 * 1024 * 1024;
// An input image larger than this is sent from Telegram's own (smaller) copy instead of the original.
const ORIGINAL_INPUT_MAX_BYTES = 4 * 1024 * 1024;
const INPUT_MAX_BYTES = 10 * 1024 * 1024;
// A clip that is changed: Telegram gives a bot files up to 20 MB, and the service takes the clip itself
// (a data URI) only while it is small -- 3.7 MB was answered with HTTP 500 (measured 2026-12-23).
const CLIP_MAX_BYTES = 20 * 1024 * 1024;
const CLIP_INLINE_MAX_BYTES = 1_400_000;
// The provider's own address of a clip is handed back to it only while it surely outlives the start.
const CLIP_ADDRESS_MIN_SEC = 600;
const REDELIVER_AFTER_SEC = 300;
const MAX_DELIVERY_ATTEMPTS = 4;
// OonaCode keeps a result for 24 h (measured; /help promises it for the original file). Used when its
// answer names an address but no expiry: not being told is not the same as expired.
const RESULT_TTL_SEC = 24 * 3600;
// Refunds the bot makes by itself, per chat and 24 h. Telegram refuses every send to somebody who
// has blocked the bot, so "press ✅, block the bot, get the money back" costs them nothing and us a
// generation each time; after this many a person looks.
export const AUTO_REFUNDS_PER_DAY = 3;

const parseIds = (json) => { try { const a = JSON.parse(json || '[]'); return Array.isArray(a) ? a.map(Number).filter(Number.isInteger) : []; } catch { return []; } };
export const item = (db, id) => db.prepare('SELECT * FROM items WHERE id = ?').get(id);

// ---- pricing a job --------------------------------------------------------------------------

// The price on the button, in micro-USD with our margin, and the model that will be called.
export function quoteSpec(offer, spec, marginE6) {
  const q = priceFor(offer, {
    kind: spec.kind,
    inputs: spec.kind === 'image' ? spec.sources.length : 0,
    seconds: spec.seconds ?? 0,
    resolution: spec.resolution ?? null,
    fromImage: spec.kind === 'video' && spec.startItemId !== null && spec.startItemId !== undefined,
    mode: spec.mode ?? null,
    sourceSeconds: spec.sourceSeconds ?? 0,
  });
  return { priceMicro: usdToMicro(q.usd, marginE6), apiModel: q.apiModel };
}

// ---- cards ----------------------------------------------------------------------------------

// A new card replaces every open one of the chat. Returns the new row and the cards it replaced
// (their messages are edited by sendCard).
export function createProposal(db, chatId, spec, { priceMicro, apiModel }, { now = nowSec(), ttlSec = CARD_TTL_SEC } = {}) {
  return immediate(db, () => {
    const replaced = db.prepare("SELECT id, message_id FROM proposals WHERE chat_id = ? AND state = 'open'").all(chatId);
    if (replaced.length) {
      db.prepare("UPDATE proposals SET state = 'replaced', decided_at = ? WHERE chat_id = ? AND state = 'open'").run(now, chatId);
    }
    const r = db.prepare(
      `INSERT INTO proposals (chat_id, kind, model, api_model, prompt, summary, shape, seconds, resolution,
                              sources, new_version_of, mode, source_seconds, price_micro, state, expires_at, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'open', ?, ?)`
    ).run(chatId, spec.kind, spec.model, apiModel, spec.prompt, spec.summary, spec.shape,
      // An edit is as long as the clip it changes (source_seconds); it has no length of its own to ask for.
      spec.kind === 'video' && spec.mode !== 'edit' ? spec.seconds : null, spec.kind === 'video' ? spec.resolution : null,
      JSON.stringify(spec.sources), spec.newVersionOf ?? null, spec.mode ?? null, spec.mode ? spec.sourceSeconds : null,
      Number(priceMicro), now + ttlSec, now);
    return { proposal: db.prepare('SELECT * FROM proposals WHERE id = ?').get(r.lastInsertRowid), replaced };
  });
}

// A shape the builder knows is named in the user's language; anything else is shown as it is.
const shapeLabel = (lang, shape) => (['square', 'wide', 'tall', 'same'].includes(shape) ? t(lang, `shape.${shape}`) : escapeHtml(String(shape ?? '')));

function cardTitle(p, lang) {
  if (p.mode === 'edit') return t(lang, 'card.video_edit', { seconds: wholeSeconds(p.source_seconds) });
  if (p.mode === 'extend') return t(lang, 'card.video_extend', { seconds: escapeHtml(String(p.seconds)) });
  if (p.kind === 'video') return t(lang, 'card.video', { shape: shapeLabel(lang, p.shape), seconds: escapeHtml(String(p.seconds)), res: escapeHtml(p.resolution ?? '') });
  return t(lang, 'card.picture', { shape: shapeLabel(lang, p.shape), model: escapeHtml(MEDIA_MODELS[p.model]?.name ?? p.model) });
}

// `status` is what became of the card; `foot` is a line about the answer it came with (who wrote it and
// what that cost), when there were no words of its own to stand under.
export function cardText(p, { balanceMicro = null, status = null, foot = null, lang = 'en' } = {}) {
  const sources = parseIds(p.sources);
  const lines = [
    cardTitle(p, lang),
    escapeHtml(p.summary),
  ];
  if (p.new_version_of) {
    lines.push(sources.length
      ? t(lang, 'card.new_version_from', { of: p.new_version_of, start: sources[0] })
      : t(lang, 'card.new_version', { of: p.new_version_of }));
  } else if (p.mode === 'extend') lines.push(t(lang, 'card.continues', { id: sources[0] }));
  else if (p.kind === 'video' && !p.mode && sources.length) lines.push(t(lang, 'card.starts_from', { id: sources[0] }));
  else if (sources.length) lines.push(t(lang, 'card.changes', { ids: sources.map((x) => `#${x}`).join(', ') }));
  if (p.model === 'oonacode-qwen') lines.push(t(lang, 'card.slow'));
  lines.push('', balanceMicro === null
    ? t(lang, 'card.price', { price: priceLabel(p.price_micro) })
    : t(lang, 'card.price_balance', { price: priceLabel(p.price_micro), balance: balanceLabel(balanceMicro) }));
  if (status) lines.push('', `<i>${status}</i>`);
  if (foot) lines.push('', foot);
  return lines.join('\n');
}

export const cardKeyboard = (p, lang = 'en') => ({
  inline_keyboard: [[
    { text: `${t(lang, 'btn.make')} · ${priceLabel(p.price_micro)}`, callback_data: `sc:${p.id}` },
    { text: t(lang, 'btn.cancel'), callback_data: `sx:${p.id}` },
  ]],
});

const balanceOf = (db, chatId) => db.prepare('SELECT balance_micro_usd b FROM users WHERE chat_id = ?').get(chatId)?.b ?? 0;

// Show a card, and mark the ones it replaced. `balanceMicro` when the caller knows it better than the
// database: while an answer is being written, part of the balance is set aside for it.
export async function sendCard(deps, { proposal: p, replaced = [] }, { balanceMicro = null, foot = null } = {}) {
  const { db, tg } = deps;
  for (const r of replaced) await setCardStatus(deps, r.id, 'card.st.replaced');
  const lang = langOf(db, p.chat_id);
  const sent = await sendPatiently(tg, p.chat_id, cardText(p, { balanceMicro: balanceMicro ?? balanceOf(db, p.chat_id), foot, lang }), { reply_markup: cardKeyboard(p, lang) });
  if (sent.ok) db.prepare('UPDATE proposals SET message_id = ? WHERE id = ?').run(sent.result?.message_id ?? null, p.id);
  // Telegram did not take it: there is no button to press, so it must not pass for the open card.
  else if (!sent.unknown) db.prepare("UPDATE proposals SET state = 'failed', decided_at = ? WHERE id = ? AND state = 'open'").run(nowSec(), p.id);
  return sent;
}

// Re-render a card with a status line (a locales key, card.st.*) and no buttons. Cosmetic: a card
// that cannot be edited (too old, deleted) changes nothing about the money.
export async function setCardStatus(deps, proposalId, statusKey, { keepButtons = false, vars = {} } = {}) {
  const { db, tg } = deps;
  const p = db.prepare('SELECT * FROM proposals WHERE id = ?').get(proposalId);
  if (!p?.message_id) return;
  const lang = langOf(db, p.chat_id);
  try {
    await tg.call('editMessageText', {
      chat_id: p.chat_id, message_id: p.message_id, parse_mode: 'HTML',
      text: cardText(p, { status: t(lang, statusKey, vars), balanceMicro: keepButtons ? balanceOf(db, p.chat_id) : null, lang }),
      reply_markup: keepButtons ? cardKeyboard(p, lang) : { inline_keyboard: [] },
    });
  } catch { /* cosmetic */ }
}

export function cancelProposal(db, chatId, proposalId, now = nowSec()) {
  return db.prepare("UPDATE proposals SET state = 'cancelled', decided_at = ? WHERE id = ? AND chat_id = ? AND state = 'open'")
    .run(now, proposalId, chatId).changes === 1;
}

export function expireCards(db, now = nowSec()) {
  return db.prepare("UPDATE proposals SET state = 'expired', decided_at = ? WHERE state = 'open' AND expires_at < ?").run(now, now).changes;
}

// ---- ✅ -----------------------------------------------------------------------------------

// Everything up to and including the reservation, SYNCHRONOUSLY (see the header). Returns
//   { ok, proposal, reservationId, jobId }                  -- the job may start
//   { repriced: priceMicro, proposal }                      -- the card now shows the new price
//   { short: { needMicro, haveMicro }, proposal }           -- not enough balance; card still open
//   { refused: 'writing', proposal }                        -- enough, once the answer being written is; card still open
//   { refused: <reason>, proposal? }                        -- nothing happened
export function beginJob(db, { chatId, proposalId, offer, marginE6, now = nowSec() }) {
  const p = db.prepare('SELECT * FROM proposals WHERE id = ?').get(proposalId);
  if (!p || p.chat_id !== chatId) return { refused: 'gone' };
  if (p.state !== 'open') return { refused: p.state, proposal: p };
  if (p.expires_at < now) {
    db.prepare("UPDATE proposals SET state = 'expired', decided_at = ? WHERE id = ? AND state = 'open'").run(now, p.id);
    return { refused: 'expired', proposal: p };
  }
  const o = offer[p.model];
  if (!o && !Object.hasOwn(MEDIA_MODELS, p.model)) {
    // A model this version of the bot does not have: it will never be there again, so neither will the card.
    db.prepare("UPDATE proposals SET state = 'expired', decided_at = ? WHERE id = ? AND state = 'open'").run(now, p.id);
    return { refused: 'expired', proposal: p };
  }
  if (!o) return { refused: 'unavailable', proposal: p };

  // The sources must still be this chat's.
  const sources = parseIds(p.sources);
  for (const id of sources) {
    const it = item(db, id);
    if (!it || it.chat_id !== chatId) return { refused: 'sources', proposal: p };
  }

  // RE-PRICE. The user agreed to the number on the button; if OonaCode's price moved since, they
  // see the new one and press again. Never charge a number they did not see.
  let quote;
  try {
    quote = quoteSpec(o, {
      kind: p.kind, sources, seconds: p.seconds, resolution: p.resolution,
      startItemId: p.kind === 'video' && !p.mode && sources.length ? sources[0] : null,
      mode: p.mode, sourceSeconds: p.source_seconds,
    }, marginE6);
  } catch {
    return { refused: 'unavailable', proposal: p };
  }
  if (quote.priceMicro !== BigInt(p.price_micro) || quote.apiModel !== p.api_model) {
    db.prepare('UPDATE proposals SET price_micro = ?, api_model = ? WHERE id = ?').run(Number(quote.priceMicro), quote.apiModel, p.id);
    return { repriced: quote.priceMicro, proposal: db.prepare('SELECT * FROM proposals WHERE id = ?').get(p.id) };
  }

  // One running job of each kind per chat.
  const running = db.prepare("SELECT id FROM media_jobs WHERE chat_id = ? AND kind = ? AND state = 'running'").get(chatId, p.kind);
  if (running) return { refused: p.kind === 'video' ? 'busy_video' : 'busy_image', proposal: p };

  if (db.prepare("UPDATE proposals SET state = 'started', decided_at = ? WHERE id = ? AND state = 'open'").run(now, p.id).changes !== 1) {
    return { refused: 'raced', proposal: p };
  }
  let resv;
  try {
    resv = reserve(db, { chatId, reqKey: `proposal:${p.id}`, model: p.model, microUsd: BigInt(p.price_micro), allowOverdraft: false });
  } catch (e) {
    // Put the card back -- unless a newer one appeared meanwhile, which replaces it.
    const newer = db.prepare("SELECT id FROM proposals WHERE chat_id = ? AND state = 'open' AND id > ?").get(chatId, p.id);
    db.prepare('UPDATE proposals SET state = ?, decided_at = NULL WHERE id = ?').run(newer ? 'replaced' : 'open', p.id);
    if (!(e instanceof InsufficientFunds)) throw e;
    // While a paid model writes, the most its answer could cost is set aside (reservations of chat answers
    // carry the message's update_id). Most of it comes back in a moment, so that is not "too little".
    const writing = db.prepare("SELECT COALESCE(SUM(micro_usd), 0) m FROM reservations WHERE chat_id = ? AND state = 'open' AND update_id IS NOT NULL").get(chatId).m;
    if (writing > 0 && e.available + writing >= p.price_micro) return { refused: 'writing', proposal: p };
    return { short: { needMicro: BigInt(p.price_micro), haveMicro: BigInt(e.available) }, proposal: p };
  }
  if (resv.duplicate) return { refused: 'raced', proposal: p };

  const job = db.prepare(
    `INSERT INTO media_jobs (chat_id, kind, model, api_model, shape, reservation_id, state, proposal_id, created_at)
     VALUES (?,?,?,?,?,?, 'running', ?, ?)`
  ).run(chatId, p.kind, p.model, p.api_model, p.shape, resv.reservationId, p.id, now);
  return { ok: true, proposal: { ...p, state: 'started' }, reservationId: resv.reservationId, jobId: Number(job.lastInsertRowid) };
}

// The words for every refusal of ✅.
export function refusalText(r, lang = 'en') {
  if (r.short) return t(lang, 'refuse.short', { price: priceLabel(r.short.needMicro), balance: balanceLabel(r.short.haveMicro) });
  if (r.repriced !== undefined) return t(lang, 'refuse.repriced', { price: priceLabel(r.repriced) });
  switch (r.refused) {
    case 'started': case 'raced': return null; // a second tap on a card already being made
    case 'done': case 'cancelled': case 'replaced': case 'expired': case 'failed':
    case 'unavailable': case 'sources': case 'busy_image': case 'busy_video': case 'writing':
      return t(lang, `refuse.${r.refused}`);
    default: return t(lang, 'refuse.gone');
  }
}

// ---- running a job --------------------------------------------------------------------------

// The clip to change could not be handed to the video service, so the service was never called.
class ClipNotHanded extends MediaError {
  constructor(message) { super(Bucket.PERMANENT, message); }
}

// `what` is 'picture' or 'video'.
function failureText(e, { what, lang = 'en' }) {
  if (e instanceof ClipNotHanded) return t(lang, 'fail.video.source');
  if (!(e instanceof MediaError)) return t(lang, `fail.${what}.generic`);
  if (e.bucket === Bucket.UNKNOWN) return t(lang, `fail.${what}.unknown`);
  if (e.bucket === Bucket.BACKOFF || e.bucket === Bucket.NOT_BILLED || isOutage(e.message)) return t(lang, `fail.${what}.busy`);
  // PERMANENT: the request itself was refused -- most often a content filter. Say what it said.
  return t(lang, `fail.${what}.refused`, { why: escapeHtml(e.message.slice(0, 200)) });
}

// Undo a reservation according to how the call failed, and close the job and the card.
function unwind(deps, begun, e, { what }) {
  const { db } = deps;
  const unknown = e instanceof MediaError && e.bucket === Bucket.UNKNOWN;
  const reason = `media: ${e?.message ?? e}`.slice(0, 200);
  if (unknown) hold(db, begun.reservationId, reason);
  else release(db, begun.reservationId, reason);
  db.prepare('UPDATE media_jobs SET state = ?, error = ?, finished_at = ? WHERE id = ? AND state = \'running\'')
    .run(unknown ? 'unknown' : 'failed', String(e?.message ?? e).slice(0, 200), nowSec(), begun.jobId);
  if (begun.proposal.id) {
    db.prepare("UPDATE proposals SET state = 'failed' WHERE id = ?").run(begun.proposal.id);
    deps.note?.(begun.proposal.chat_id, `(Card P${begun.proposal.id} failed: ${String(e?.message ?? e).slice(0, 120)}. ${unknown ? 'Its amount is held.' : 'Nothing was charged.'})`);
  }
  deps.clipLinks?.done(begun.jobId);
  return failureText(e, { what, lang: langOf(db, begun.proposal.chat_id) });
}

// Settle what OonaCode charged, capped at the button's price. No credits reported -> the button's
// price: the user agreed to it, and the thing was made.
export function settleCapped(db, reservationId, { credits, marginE6, capMicro, note }) {
  const cap = BigInt(capMicro);
  let charge = cap;
  const c = Number(credits);
  if (Number.isFinite(c) && c >= 0) {
    const actual = creditsToMicroUsd(c, marginE6);
    if (actual > cap) log.error('MEDIA CHARGE ABOVE THE CARD PRICE -- capped at the card; the difference is the house\'s', { reserved: String(cap), actual: String(actual), note });
    charge = actual < cap ? actual : cap;
  } else {
    log.warn('media result reported no credits; settled at the card price', { note });
  }
  settle(db, reservationId, charge, { note });
  return charge;
}

// ---- where a result is kept -------------------------------------------------------------------
//
// Grok and Qwen answer with an https address that lives about 24 h. Our own Qwen answers with the
// picture itself and no address, so it is kept in a folder of ours for the same time, as
// 'file:<name>' -- then sending it again, 📎 Original file and changing it later work like the others.

export const sniffMime = (b) => (b[0] === 0x89 && b[1] === 0x50 ? 'image/png'
  : b[0] === 0xff && b[1] === 0xd8 ? 'image/jpeg'
  : b.slice(0, 4).toString() === 'RIFF' && b.slice(8, 12).toString() === 'WEBP' ? 'image/webp' : null);
const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };
const OUR_RESULT = /^\d+-[0-9a-f]{16}\.(png|jpg|webp)$/;

// An address the SERVICE gave. Only https: its answer must not be able to name one of our own files.
const givenAddress = (url) => (typeof url === 'string' && /^https:\/\//i.test(url) ? url : null);

// The one place that reads an address, ours or the service's. Throws when it cannot.
async function readAddress(deps, address, { maxBytes } = {}) {
  if (/^https:\/\//i.test(address)) return deps.media.download(address, maxBytes ? { maxBytes } : {});
  const name = address.startsWith('file:') ? address.slice(5) : '';
  // A plain name and nothing else, so it cannot leave the folder.
  if (!/^[\w.-]+$/.test(name) || /^\.+$/.test(name)) throw new Error('not an address of a result');
  if (!deps.resultsDir) throw new Error('there is no folder for results');
  const path = join(deps.resultsDir, name);
  let size;
  try { size = statSync(path).size; } catch { throw new Error('the saved file is gone'); }
  if (maxBytes && size > maxBytes) throw new Error(`${size} bytes, over the limit`);
  return readFileSync(path);
}

// Keep a picture that came as bytes. Returns its address, or null when it cannot be kept: it is then
// sent from memory, as it always was -- the picture is made and paid for, so nothing here may throw.
function keepResult(deps, jobId, bytes) {
  const ext = EXT[sniffMime(bytes)];
  if (!deps.resultsDir || !ext) {
    log.warn('a picture that came as bytes is not kept', { job: jobId, why: ext ? 'no folder for results' : 'not a PNG, JPEG or WebP' });
    return null;
  }
  const name = `${jobId}-${randomBytes(8).toString('hex')}.${ext}`;
  try {
    writeFileSync(join(deps.resultsDir, name), bytes, { flag: 'wx', mode: 0o600 });
    return `file:${name}`;
  } catch (e) {
    log.error('a picture that came as bytes could not be kept', { job: jobId, ...errFields(e) });
    try { unlinkSync(join(deps.resultsDir, name)); } catch { /* there may be no part of it */ }
    return null;
  }
}

// Delete kept pictures past their time. Only files of our own naming. Returns how many went.
export function sweepResults(dir, { now = nowSec(), maxAgeSec = 25 * 3600 } = {}) {
  if (!dir) return 0;
  let names;
  try { names = readdirSync(dir); } catch (e) { log.warn('the folder of results could not be read', errFields(e)); return 0; }
  let gone = 0;
  for (const name of names) {
    if (!OUR_RESULT.test(name)) continue;
    const path = join(dir, name);
    try {
      const st = lstatSync(path);
      if (st.isFile() && st.mtimeMs / 1000 < now - maxAgeSec) { unlinkSync(path); gone++; }
    } catch (e) { log.warn('an old result could not be deleted', errFields(e)); }
  }
  return gone;
}

// A made item as a file: its name and type say what the bytes are (Grok answers with JPEG).
function fileOf(it, buf) {
  if (it.kind === 'video') return { filename: `video-${it.id}.mp4`, contentType: 'video/mp4' };
  const mime = sniffMime(buf) ?? 'image/png';
  return { filename: `picture-${it.id}.${EXT[mime]}`, contentType: mime };
}

// Pictures a job starts from, as data URIs, and the size of the first one (null when it cannot be
// read), for a change that keeps its shape. The original while it is small and still there;
// otherwise Telegram's own copy (kept for good).
export async function sourceImages(deps, ids) {
  const { db, tg } = deps;
  const uris = [];
  let size = null;
  for (const id of ids) {
    const it = item(db, id);
    if (!it || (it.kind !== 'image' && it.kind !== 'upload')) throw new Error(`#${id} is not a picture`);
    let buf = null;
    if (it.result_url && it.result_expires_at > nowSec() + 60) {
      try { buf = await readAddress(deps, it.result_url, { maxBytes: ORIGINAL_INPUT_MAX_BYTES }); } catch { buf = null; }
    }
    if (!buf && it.tg_file_id) {
      const dl = await tg.downloadFile(it.tg_file_id, { maxBytes: INPUT_MAX_BYTES });
      if (dl.ok) buf = dl.buffer;
    }
    if (!buf) throw new Error(`#${id} could not be fetched`);
    const mime = sniffMime(buf);
    if (!mime) throw new Error(`#${id} is not a PNG, JPEG or WebP picture`);
    if (!uris.length) size = pictureSize(buf);
    uris.push(`data:${mime};base64,${buf.toString('base64')}`);
  }
  return { uris, size };
}

// The clip a job changes, in the form the video service takes: the service's own address of it, or the
// clip itself while it is small, or a short-lived link of ours (lib/clip-links.mjs). Throws
// ClipNotHanded when there is no way, and then nothing has been sent to the service.
async function sourceClip(deps, itemId, jobId) {
  const { db, tg } = deps;
  const it = item(db, itemId);
  if (it?.kind !== 'video') throw new ClipNotHanded(`#${itemId} is not a video`);
  const left = (it.result_expires_at ?? 0) - nowSec();
  if (givenAddress(it.result_url) && left >= CLIP_ADDRESS_MIN_SEC) return it.result_url;
  let buf = null;
  if (it.result_url && left > 0) {
    try { buf = await readAddress(deps, it.result_url, { maxBytes: CLIP_MAX_BYTES }); } catch { buf = null; }
  }
  if (!buf && it.tg_file_id) {
    const dl = await tg.downloadFile(it.tg_file_id, { maxBytes: CLIP_MAX_BYTES });
    if (dl.ok) buf = dl.buffer;
  }
  if (!buf?.length) throw new ClipNotHanded(`the clip #${itemId} could not be fetched`);
  if (buf.length <= CLIP_INLINE_MAX_BYTES) return `data:video/mp4;base64,${buf.toString('base64')}`;
  const link = deps.clipLinks?.put(buf, jobId);
  if (!link) throw new ClipNotHanded(`the clip #${itemId} is ${buf.length} bytes and no link to it could be made`);
  return link;
}

// Make a picture: the ✅ has been paid for (beginJob). Returns text for the user, or null.
export async function runImageJob(deps, begun, { draft = null } = {}) {
  const { db, media, marginE6 } = deps;
  const p = begun.proposal;
  const started = Date.now();
  const lang = langOf(db, p.chat_id);
  const status = () => t(lang, 'job.drawing', { s: Math.floor((Date.now() - started) / 1000) });
  let tick = null;
  if (draft) {
    await draft.push(status()).catch(() => undefined);
    tick = setInterval(() => { draft.push(status()).catch(() => undefined); }, 5000);
  }
  await setCardStatus(deps, p.id, 'card.st.making');

  let images;
  let sourceSize;
  try {
    ({ uris: images, size: sourceSize } = await sourceImages(deps, parseIds(p.sources)));
  } catch (e) {
    clearInterval(tick);
    // Nothing was sent to the provider: release in full.
    await setCardStatus(deps, p.id, 'card.st.not_made');
    return unwind(deps, begun, new MediaError(Bucket.PERMANENT, String(e.message)), { what: 'picture' });
  }

  let out;
  try {
    const params = shapeParams(MEDIA_MODELS[p.model], p.shape, sourceSize);
    out = await media.generateImage({ model: p.api_model, prompt: p.prompt, params, images });
  } catch (e) {
    clearInterval(tick);
    log.warn('picture failed', { chat: chatTag(p.chat_id), model: p.api_model, bucket: e?.bucket ?? null, err: String(e?.message ?? e).slice(0, 160) });
    await setCardStatus(deps, p.id, e instanceof MediaError && e.bucket === Bucket.UNKNOWN ? 'card.st.held' : 'card.st.not_made');
    return unwind(deps, begun, e, { what: 'picture' });
  }
  clearInterval(tick);

  // FROM HERE THE PICTURE EXISTS AND IS PAID FOR. Nothing below may unwind the money.
  const credits = out?.usage?.credits;
  settleCapped(db, begun.reservationId, {
    credits, marginE6, capMicro: p.price_micro,
    note: `media ${p.model} P${p.id} credits=${credits ?? '?'} in=${out?.usage?.input_images ?? images.length}`,
  });
  const first = Array.isArray(out?.data) ? out.data[0] : null;
  const bytes = typeof first?.b64_json === 'string' && first.b64_json ? Buffer.from(first.b64_json, 'base64') : null;
  const given = givenAddress(first?.url);
  const expires = given ? Date.parse(out?.expires_at) : NaN;
  const it = finishJob(db, begun, {
    kind: 'image', credits, url: given ?? (bytes ? keepResult(deps, begun.jobId, bytes) : null),
    expires: Number.isFinite(expires) ? Math.floor(expires / 1000) : null,
  });
  await setCardStatus(deps, p.id, 'card.st.made', { vars: { id: it.id } });
  const d = await deliverItem(deps, it.id, { bytes });
  const facts = { chat: chatTag(p.chat_id), model: p.api_model, item: it.id, credits, ms: Date.now() - started };
  if (d.ok) log.info('picture delivered', facts);
  else log.warn('picture made but NOT delivered', { ...facts, ended: d.closed ?? 'no, will be tried again' });
  return null;
}

// How long the clip a card asked for will be; null when the card does not say. The clip itself says it
// exactly once its bytes are here (deliverItem). Never the service's `duration`: for a changed clip it
// was wrong (measured 2026-12-23). A longer clip comes back WHOLE, its old seconds included.
function askedSeconds(p) {
  if (p.mode === 'edit') return p.source_seconds;
  if (p.mode === 'extend') return p.source_seconds + p.seconds;
  return p.seconds ?? null;
}

// The job is done: the item exists (not yet delivered), the card is done.
function finishJob(db, begun, { kind, credits, url, expires: said }) {
  const p = begun.proposal;
  const expires = said ?? (url ? nowSec() + RESULT_TTL_SEC : null);
  return immediate(db, () => {
    const sources = parseIds(p.sources);
    const r = db.prepare(
      `INSERT INTO items (chat_id, kind, job_id, proposal_id, summary, prompt, sources, start_item_id,
                          seconds, result_url, result_expires_at, delivery_attempts, last_attempt_at, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?, 0, ?, ?)`
    ).run(p.chat_id, kind, begun.jobId, p.id, p.summary, p.prompt, p.sources,
      // A changed clip did not START from its source: "make it again" must not take a clip for a first frame.
      kind === 'video' && !p.mode && sources.length ? sources[0] : null,
      kind === 'video' ? askedSeconds(p) : null, url, expires, nowSec(), nowSec());
    const itemId = Number(r.lastInsertRowid);
    db.prepare(
      `UPDATE media_jobs SET state = 'done', credits = ?, result_url = ?, result_expires_at = ?, item_id = ?, finished_at = ?
        WHERE id = ?`
    ).run(credits === undefined || credits === null ? null : String(credits), url, expires, itemId, nowSec(), begun.jobId);
    db.prepare("UPDATE proposals SET state = 'done' WHERE id = ?").run(p.id);
    return item(db, itemId);
  });
}

// Start a clip, or a change to one. It is made while the user does something else; pollVideos delivers it.
export async function startVideoJob(deps, begun) {
  const { db, tg, media } = deps;
  const p = begun.proposal;
  await setCardStatus(deps, p.id, 'card.st.starting_video');
  const sources = parseIds(p.sources);
  let image = null;
  let clip = null;
  try {
    if (p.mode) clip = await sourceClip(deps, sources[0], begun.jobId);
    else if (sources.length) image = (await sourceImages(deps, [sources[0]])).uris[0];
  } catch (e) {
    // Nothing was sent to the provider: release in full.
    log.warn('the source of a video could not be had', { chat: chatTag(p.chat_id), job: begun.jobId, err: String(e?.message ?? e).slice(0, 160) });
    await setCardStatus(deps, p.id, 'card.st.not_started');
    return unwind(deps, begun, p.mode ? new ClipNotHanded(String(e.message)) : new MediaError(Bucket.PERMANENT, String(e.message)), { what: 'video' });
  }

  let job;
  try {
    job = clip ? await media.changeVideo({
      model: p.api_model, mode: p.mode, prompt: p.prompt, video: clip, duration: p.mode === 'extend' ? p.seconds : null,
    }) : await media.createVideo({
      model: p.api_model, prompt: p.prompt, image,
      resolution: p.resolution, duration: p.seconds,
      // A first frame decides its own shape; a ratio is for text-to-video only.
      ratio: image ? null : (MEDIA_MODELS[p.model]?.ratios?.[p.shape] ?? null),
    });
  } catch (e) {
    log.warn('video could not be started', { chat: chatTag(p.chat_id), bucket: e?.bucket ?? null, err: String(e?.message ?? e).slice(0, 160) });
    await setCardStatus(deps, p.id, e instanceof MediaError && e.bucket === Bucket.UNKNOWN ? 'card.st.held' : 'card.st.not_started');
    return unwind(deps, begun, e, { what: 'video' });
  }
  if (typeof job?.id !== 'string' || !job.id) {
    // It answered but named no job: something may be running that we cannot find. Hold.
    await setCardStatus(deps, p.id, 'card.st.held');
    return unwind(deps, begun, new MediaError(Bucket.UNKNOWN, 'the video service named no job'), { what: 'video' });
  }
  db.prepare('UPDATE media_jobs SET remote_id = ? WHERE id = ?').run(job.id, begun.jobId);
  await setCardStatus(deps, p.id, 'card.st.making_video');
  const msg = await tg.sendMessage(p.chat_id, t(langOf(db, p.chat_id), 'job.video_started'));
  if (msg.ok) db.prepare('UPDATE media_jobs SET status_message_id = ? WHERE id = ?').run(msg.result?.message_id ?? null, begun.jobId);
  log.info('video started', { chat: chatTag(p.chat_id), model: p.api_model, job: begun.jobId });
  return null;
}

// Read every clip still being made; finish the ones that are done. Safe to run again on the same
// job: a job leaves 'running' exactly once. A row with no remote id is never polled (restart
// recovery handles it).
export async function pollVideos(deps, { giveUpSec = VIDEO_GIVE_UP_SEC, now = nowSec } = {}) {
  const { db, tg, media, marginE6 } = deps;
  const jobs = db.prepare("SELECT * FROM media_jobs WHERE kind = 'video' AND state = 'running' AND remote_id IS NOT NULL ORDER BY id").all();
  const counts = { checked: 0, done: 0, failed: 0 };
  for (const j of jobs) {
    counts.checked++;
    const p = j.proposal_id ? db.prepare('SELECT * FROM proposals WHERE id = ?').get(j.proposal_id) : null;
    const begun = { proposal: p ?? { id: null, chat_id: j.chat_id, summary: '', prompt: '', sources: '[]', price_micro: null }, reservationId: j.reservation_id, jobId: j.id };
    let v;
    try {
      v = await media.getVideo(j.remote_id);
    } catch (e) {
      // Not knowing is not an ending. Only a clip far past any normal time is given up on, and
      // its money is HELD, never released: it may yet have been made and charged. The SAME bound as
      // a clip still in progress (review, 2026-09-27, item F1): this branch kept the old 45 minutes,
      // so one network error on a 50-minute clip abandoned a video the provider went on to finish.
      if (now() - j.created_at > giveUpSec) {
        const text = unwind(deps, begun, new MediaError(Bucket.UNKNOWN, `unreadable past its time: ${e?.message ?? e}`), { what: 'video' });
        await dropStatus(tg, j);
        if (p) await setCardStatus(deps, p.id, 'card.st.held');
        await tg.sendMessage(j.chat_id, t(langOf(db, j.chat_id), 'job.video_lost', { detail: text }));
      }
      continue;
    }

    if (v.status === 'failed') {
      const text = unwind(deps, begun, new MediaError(Bucket.PERMANENT, v.error?.message ?? 'failed'), { what: 'video' });
      await dropStatus(tg, j);
      if (p) await setCardStatus(deps, p.id, 'card.st.not_made');
      await tg.sendMessage(j.chat_id, text);
      counts.failed++;
      continue;
    }
    if (v.status !== 'completed') {
      // Still unfinished far past any normal time: given up on, its money HELD (it may yet be made
      // and charged), and the job leaves 'running' -- which is what lets the age-out release it.
      // The age-out never touches a running job's hold any more (lib/billing.mjs), so without
      // this bound a clip stuck at the provider would hold the user's money for ever.
      if (now() - j.created_at > giveUpSec) {
        const text = unwind(deps, begun, new MediaError(Bucket.UNKNOWN, `still ${v.status ?? 'unfinished'} after ${Math.round(giveUpSec / 60)} min`), { what: 'video' });
        await dropStatus(tg, j);
        if (p) await setCardStatus(deps, p.id, 'card.st.held');
        await tg.sendMessage(j.chat_id, t(langOf(db, j.chat_id), 'job.video_lost', { detail: text }));
        counts.failed++;
        continue;
      }
      await touchStatus(tg, j, now(), langOf(db, j.chat_id));
      continue;
    }

    const cap = p ? p.price_micro : null;
    if (j.reservation_id && cap !== null) {
      settleCapped(db, j.reservation_id, {
        credits: v.credits, marginE6, capMicro: cap,
        note: `media ${j.model} P${p.id} credits=${v.credits ?? '?'} seconds=${(p.mode ? askedSeconds(p) : v.duration) ?? '?'} ${v.resolution ?? ''}`.trim(),
      });
    } else if (j.reservation_id) {
      // A clip started by the previous version of the bot (no card): its reservation was its price.
      const r = db.prepare('SELECT micro_usd FROM reservations WHERE id = ?').get(j.reservation_id);
      settleCapped(db, j.reservation_id, { credits: v.credits, marginE6, capMicro: r?.micro_usd ?? 0, note: `media ${j.model} credits=${v.credits ?? '?'}` });
    }
    const expires = Date.parse(v.expires_at);
    const it = finishJob(db, begun, {
      kind: 'video', credits: v.credits, url: givenAddress(v.url),
      expires: Number.isFinite(expires) ? Math.floor(expires / 1000) : null,
    });
    deps.clipLinks?.done(j.id);
    counts.done++;
    await dropStatus(tg, j);
    if (p) await setCardStatus(deps, p.id, 'card.st.made', { vars: { id: it.id } });
    const d = await deliverItem(deps, it.id);
    const facts = { chat: chatTag(j.chat_id), job: j.id, item: it.id, credits: v.credits, secs: now() - j.created_at };
    if (d.ok) log.info('video delivered', facts);
    else log.warn('video made but NOT delivered', { ...facts, ended: d.closed ?? 'no, will be tried again' });
  }
  return counts;
}

async function dropStatus(tg, j) {
  if (!j.status_message_id) return;
  try { await tg.call('deleteMessage', { chat_id: j.chat_id, message_id: j.status_message_id }); } catch { /* untidy, never harmful */ }
}

// The "making your video" line, with the clock moved on -- once a minute is enough.
async function touchStatus(tg, j, nowS, lang = 'en') {
  if (!j.status_message_id) return;
  const secs = nowS - j.created_at;
  if (secs < 60 || secs % 60 >= 20) return; // the poller runs every ~15 s; one edit per minute
  const clock = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
  try {
    await tg.call('editMessageText', {
      chat_id: j.chat_id, message_id: j.status_message_id, parse_mode: 'HTML',
      text: t(lang, 'job.video_clock', { clock }),
    });
  } catch { /* cosmetic */ }
}

// ---- delivery -------------------------------------------------------------------------------
//
// WHEN A PAID RESULT IS GIVEN UP ON, AND WHERE THE MONEY GOES (2026-12-22). The charge is settled
// before the result is sent, and an item with no address, no expiry or four failed sends used to
// end in silence: charged, "delivered" in the log, never looked at again.
//   * It is tried MAX_DELIVERY_ATTEMPTS times, for as long as there is something to send.
//   * EVERY try definitely failed (nothing to send, or Telegram answered no): the customer has
//     nothing, so the price goes back by itself, once -- ledger key undelivered:<item>.
//   * ANY try got no answer: it may be in their chat right now. A timeout is not evidence of a
//     loss, so it never makes a refund on its own -- keeping the picture AND the money must not be
//     one slow upload away. The next tries usually settle it (a duplicate is harmless); when they
//     do not, a person decides, and the customer and the owner are both told so.
//   * "May have arrived" (items.maybe_sent) is written down BEFORE a send and taken back only by a
//     definite no, so a process that dies mid-send leaves it standing. That mark and the closing are
//     conditional updates of the same row: a refunded item cannot be sent any more, and a send
//     under way stops the refund.

// `rows`: what can be done with it next (bot.mjs nextRows).
export const resultKeyboard = (itemId, lang = 'en', rows = []) => ({
  inline_keyboard: [[
    { text: t(lang, 'btn.again'), callback_data: `ag:${itemId}` },
    { text: t(lang, 'btn.original'), callback_data: `of:${itemId}` },
  ], ...rows],
});

const fileIdOf = (result) => {
  if (!result) return null;
  if (Array.isArray(result.photo) && result.photo.length) return result.photo[result.photo.length - 1].file_id ?? null;
  return result.video?.file_id ?? result.document?.file_id ?? result.animation?.file_id ?? null;
};

const jobOf = (db, it) => (it.job_id ? db.prepare('SELECT * FROM media_jobs WHERE id = ?').get(it.job_id) : null);
const whatIs = (it) => (it.kind === 'video' ? 'video' : 'picture');

// Is there a try left, and anything to send with it? A clip can be asked for again by its job id,
// which is free; a picture exists only at its address (the service's, or a file we kept).
function canRetry(db, it, now) {
  if (it.delivery_attempts >= MAX_DELIVERY_ATTEMPTS) return false;
  if (it.result_url && (it.result_expires_at ?? 0) > now) return true;
  return it.kind === 'video' && !!jobOf(db, it)?.remote_id;
}

// The bytes of a made item ({ buf }), or why there are none ({ why }). An address is tried even when
// it should have expired: the download is what knows.
async function fetchResult(deps, it) {
  const { db, media } = deps;
  let url = it.result_url;
  const remoteId = it.kind === 'video' && (!url || (it.result_expires_at ?? 0) <= nowSec()) ? jobOf(db, it)?.remote_id : null;
  if (remoteId) {
    try {
      const v = await media.getVideo(remoteId);
      if (givenAddress(v?.url)) {
        url = v.url;
        const expires = Date.parse(v.expires_at);
        db.prepare('UPDATE items SET result_url = ?, result_expires_at = ? WHERE id = ?')
          .run(url, Number.isFinite(expires) ? Math.floor(expires / 1000) : nowSec() + RESULT_TTL_SEC, it.id);
      }
    } catch (e) {
      if (!url) return { why: `the service did not say where the video is: ${e.message}` };
    }
  }
  if (!url) return { why: 'the service returned no file and no address' };
  try { return { buf: await readAddress(deps, url) }; } catch (e) { return { why: `it could not be downloaded: ${e.message}` }; }
}

// Telegram's own "no" is a fact. Its 5xx is its front end losing track, which says nothing about the
// message -- so for a refund it counts as "may have arrived", like no answer at all.
const definiteNo = (r) => !r.ok && !r.unknown && !(Number(r.errorCode) >= 500);

// Send a made item. The attempt is recorded BEFORE sending, so the re-send sweep never races a
// send in progress (`seen`: the number of tries the caller saw; another worker's try since then
// means this one is not needed). A send that definitely failed falls back to a file; one whose
// outcome is unknown is left to the sweep (a duplicate is harmless, a missing paid result is not).
// Returns { ok } and, when this was the last try, { closed: 'refunded' | 'person' }.
export async function deliverItem(deps, itemId, { bytes = null, seen = null } = {}) {
  const { db, tg } = deps;
  const it = item(db, itemId);
  if (!it || it.delivered_at) return { ok: !!it?.delivered_at };
  const mine = db.prepare(
    `UPDATE items SET delivery_attempts = delivery_attempts + 1, last_attempt_at = ?
      WHERE id = ? AND delivery_attempts = ? AND delivered_at IS NULL AND outcome IS NULL`
  ).run(nowSec(), it.id, seen ?? it.delivery_attempts).changes === 1;
  if (!mine) return { ok: false };
  const { buf = null, why = null } = bytes ? { buf: bytes } : await fetchResult(deps, it);
  if (!buf) return notDelivered(deps, it.id, why);
  const isVideo = it.kind === 'video';
  // What a later change of this clip is priced by: its own header, not what was asked for.
  const exact = isVideo ? mp4Seconds(buf) : null;
  if (exact) db.prepare('UPDATE items SET seconds = ? WHERE id = ?').run(exact, it.id);

  const lang = langOf(db, it.chat_id);
  // Under somebody's first result: nobody guesses that saying what to change is enough.
  const first = !db.prepare('SELECT 1 FROM items WHERE chat_id = ? AND proposal_id IS NOT NULL AND delivered_at IS NOT NULL LIMIT 1').get(it.chat_id);
  const caption = `<b>#${it.id}</b> · ${escapeHtml([...String(it.summary ?? '')].slice(0, 300).join(''))}${first ? `\n\n${t(lang, 'res.hint')}` : ''}`;
  let next = [];
  try { next = deps.resultRows?.(item(db, it.id)) ?? []; } catch (e) { log.warn('a result goes out without its extra buttons', { item: it.id, ...errFields(e) }); }
  const opts = { caption, replyMarkup: resultKeyboard(it.id, lang, next) };
  const file = fileOf(it, buf);
  const going = db.prepare('UPDATE items SET maybe_sent = maybe_sent + 1 WHERE id = ? AND delivered_at IS NULL AND outcome IS NULL').run(it.id).changes === 1;
  if (!going) return { ok: false }; // closed while its bytes were being fetched
  let sent = isVideo
    ? await tg.sendVideo(it.chat_id, buf, { ...opts, filename: file.filename })
    : buf.length <= PHOTO_MAX_BYTES
      ? await tg.sendPhoto(it.chat_id, buf, { ...opts, ...file })
      : { ok: false, unknown: false };
  let refused = definiteNo(sent);
  if (!sent.ok && !sent.unknown) {
    sent = await tg.sendDocument(it.chat_id, buf, { ...opts, ...file });
    refused = refused && definiteNo(sent);
  }
  if (!sent.ok) {
    if (refused) db.prepare('UPDATE items SET maybe_sent = maybe_sent - 1 WHERE id = ?').run(it.id);
    return notDelivered(deps, it.id, `${refused ? 'Telegram refused it' : 'no answer from Telegram'}: ${sent.description ?? '-'}`);
  }
  try {
    db.prepare('UPDATE items SET delivered_at = ?, tg_file_id = ?, tg_message_id = ? WHERE id = ?')
      .run(nowSec(), fileIdOf(sent.result), sent.result?.message_id ?? null, it.id);
  } catch (e) {
    // (chat, message) is unique; a clash would mean Telegram reused an id -- keep the delivery.
    db.prepare('UPDATE items SET delivered_at = ?, tg_file_id = ? WHERE id = ?').run(nowSec(), fileIdOf(sent.result), it.id);
    log.warn('item message id not recorded', { item: it.id, ...errFields(e) });
  }
  // The chat agent's record, written when it is true and not before.
  if (it.proposal_id) deps.note?.(it.chat_id, `(${isVideo ? 'Video' : 'Picture'} #${it.id} was made and sent: ${it.summary})`);
  // Delivered, once (delivered_at was null above). What follows -- an inviter's reward -- must never
  // cost the user their result, so it cannot throw into here.
  if (deps.onDelivered) {
    try { await deps.onDelivered(it); } catch (e) { log.error('after-delivery hook threw', { item: it.id, ...errFields(e) }); }
  }
  return { ok: true };
}

// A try that did not work. The sweep tries again while it can; otherwise the item ends here.
async function notDelivered(deps, itemId, why) {
  const it = item(deps.db, itemId);
  const again = canRetry(deps.db, it, nowSec());
  log.warn(again ? 'could not deliver a made item; the sweep will try again' : 'could not deliver a made item, and nothing is left to try',
    { chat: chatTag(it.chat_id), item: it.id, attempt: it.delivery_attempts, why });
  return again ? { ok: false } : { ok: false, closed: await giveUp(deps, it.id, why) };
}

// End an item that cannot be sent any more: the price goes back, or a person decides (the rule is at
// the top of this section). One transaction and one winner -- a retry, a restart or a second worker
// finds `outcome` set, and the ledger's UNIQUE key is the second lock. Returns the outcome, or null
// when it had already ended.
async function giveUp(deps, itemId, why) {
  const { db } = deps;
  const now = nowSec();
  const end = immediate(db, () => {
    const it = item(db, itemId);
    if (!it || it.delivered_at || it.outcome) return null;
    const charged = itemChargedMicro(db, it.id);
    const recent = db.prepare("SELECT COUNT(*) n FROM items WHERE chat_id = ? AND outcome = 'refunded' AND closed_at > ?").get(it.chat_id, now - 86400).n;
    const outcome = it.maybe_sent > 0 || recent >= AUTO_REFUNDS_PER_DAY ? 'person' : 'refunded';
    const back = outcome === 'refunded' ? charged : 0n;
    if (back > 0n) {
      const row = db.prepare(
        `INSERT INTO ledger (chat_id, delta_micro_usd, kind, idem_key, note, created_at) VALUES (?,?, 'adjust', ?, ?, ?)
         ON CONFLICT (idem_key) DO NOTHING`
      ).run(it.chat_id, Number(back), `undelivered:${it.id}`, `refund: ${whatIs(it)} #${it.id} could not be sent`, now);
      if (row.changes === 1
          && db.prepare('UPDATE users SET balance_micro_usd = balance_micro_usd + ? WHERE chat_id = ?').run(Number(back), it.chat_id).changes !== 1) {
        throw new Error(`refund of item ${it.id}: no users row`);
      }
    }
    const said = outcome === 'refunded' ? `made but could not be sent; ${priceLabel(back)} refunded`
      : it.maybe_sent > 0 ? 'made; not known whether it arrived; not refunded'
        : `made but could not be sent; not refunded: already ${recent} refunds in 24 h`;
    db.prepare('UPDATE items SET outcome = ?, closed_at = ?, refund_micro = ? WHERE id = ?').run(outcome, now, Number(back), it.id);
    db.prepare('UPDATE media_jobs SET state = ?, error = ? WHERE id = ?').run(outcome === 'refunded' ? 'failed' : 'unknown', `${said} (${why})`.slice(0, 300), it.job_id);
    if (outcome === 'refunded') db.prepare("UPDATE proposals SET state = 'failed' WHERE id = ?").run(it.proposal_id);
    return { it, outcome, said, charged };
  });
  if (!end) return null;
  const { it, outcome, said, charged } = end;
  log.error('A PAID RESULT WAS NOT DELIVERED', { chat: chatTag(it.chat_id), item: it.id, outcome, charged: String(charged), why });
  if (it.proposal_id) deps.note?.(it.chat_id, `(${whatIs(it) === 'video' ? 'Video' : 'Picture'} #${it.id} was ${said}.)`);
  if (outcome === 'refunded' && it.proposal_id) await setCardStatus(deps, it.proposal_id, 'card.st.refunded');
  await tellEnding(deps, it.id);
  return outcome;
}

// Tell the customer, in one short message, and the owner. Each is marked once it went out, so a
// restart right after the refund, or a Telegram that is refusing everything just then -- which may
// be why the item could not be sent -- only delays them: the sweep asks again.
async function tellEnding(deps, itemId) {
  const { db, tg } = deps;
  const it = item(db, itemId);
  const what = whatIs(it);
  if (!it.told_at) {
    const lang = langOf(db, it.chat_id);
    const text = it.outcome === 'person' ? t(lang, `fail.${what}.unsure`, { id: it.id })
      : it.refund_micro > 0 ? t(lang, `fail.${what}.undelivered`, { id: it.id, amount: priceLabel(it.refund_micro) })
        : t(lang, `fail.${what}.generic`); // a $0 result: there was nothing to give back
    const sent = await tg.sendMessage(it.chat_id, text);
    // "Not now" (429, 5xx) is asked again. No answer counts as told, and so does a real refusal: a
    // customer who blocked the bot cannot be told anything.
    if (sent.ok || sent.unknown || (!sent.rateLimited && definiteNo(sent))) db.prepare('UPDATE items SET told_at = ? WHERE id = ?').run(nowSec(), it.id);
  }
  if (!it.alerted_at && deps.alert) {
    const price = priceLabel(itemChargedMicro(db, it.id));
    const head = `⚠️ ${what === 'video' ? 'Video' : 'Picture'} <b>#${it.id}</b> for chat <code>${it.chat_id}</code> (${price})`;
    const reason = escapeHtml(jobOf(db, it)?.error ?? '-');
    const told = await deps.alert(it.outcome === 'refunded'
      ? `${head}: ${reason}. The refund is done; nothing to do.`
      : `${head}: ${reason}. The customer was asked to write SUPPORT if it is missing. To refund it, credit ${price} on admin.pc.am → PcoinAiBot, with "#${it.id}" in the note.`);
    if (told) db.prepare('UPDATE items SET alerted_at = ? WHERE id = ?').run(nowSec(), it.id);
  }
}

// Paid results that never arrived: re-sent while they can be, ended when they cannot.
export async function redeliverSweep(deps, { now = nowSec() } = {}) {
  const { db } = deps;
  const rows = db.prepare(
    `SELECT * FROM items
      WHERE delivered_at IS NULL AND outcome IS NULL AND kind IN ('image', 'video')
        AND (last_attempt_at IS NULL OR last_attempt_at < ?)`
  ).all(now - REDELIVER_AFTER_SEC);
  let tried = 0;
  let sent = 0;
  for (const it of rows) {
    // One item that throws must not keep the others from their owners.
    try {
      if (canRetry(db, it, now)) {
        tried++;
        if ((await deliverItem(deps, it.id, { seen: it.delivery_attempts })).ok) sent++;
      } else {
        // Its time ran out between two tries, or the process died in the last one.
        await giveUp(deps, it.id, it.delivery_attempts >= MAX_DELIVERY_ATTEMPTS ? `${it.delivery_attempts} tries`
          : it.result_url ? 'its address has expired' : 'the service returned no file and no address');
      }
    } catch (e) { log.error('re-send of a paid result threw', { item: it.id, ...errFields(e) }); }
  }
  // Endings somebody has not been told about yet. Not the newest: giveUp() may be telling them now.
  const untold = db.prepare(
    `SELECT id FROM items WHERE outcome IN ('refunded', 'person') AND (told_at IS NULL OR alerted_at IS NULL)
        AND closed_at BETWEEN ? AND ?`
  ).all(now - 86400, now - 120);
  for (const { id } of untold) {
    try { await tellEnding(deps, id); } catch (e) { log.error('the ending of a paid result could not be told', { item: id, ...errFields(e) }); }
  }
  return { tried, sent };
}

// "Original file": the untouched bytes, as a document. Free.
export async function sendOriginal(deps, { chatId, itemId }) {
  const { db, tg } = deps;
  const lang = langOf(db, chatId);
  const it = item(db, itemId);
  if (!it || it.chat_id !== chatId || it.kind === 'upload' || it.outcome === 'refunded') return t(lang, 'orig.unavailable');
  if (!it.result_url || (it.result_expires_at ?? 0) < nowSec()) return t(lang, 'orig.expired');
  let bytes;
  try { bytes = await readAddress(deps, it.result_url); } catch { return t(lang, 'orig.fetch_failed'); }
  const sent = await tg.sendDocument(chatId, bytes, fileOf(it, bytes));
  return sent.ok ? null : t(lang, 'orig.send_failed');
}

// ---- a restart ------------------------------------------------------------------------------

// Whatever was being made when the process died. Returns the messages to send to users.
//   * a picture being drawn, or a video whose job id was never recorded: the amount is HELD (it
//     may have been made and charged), the job 'unknown', the card failed, the user told;
//   * a video with a job id keeps running -- pollVideos finishes it;
//   * a card left 'started' with no job (cannot normally happen) becomes 'failed'.
export function recoverAfterRestart(deps) {
  const { db } = deps;
  const msgs = [];
  const lost = db.prepare(
    "SELECT * FROM media_jobs WHERE state = 'running' AND (kind = 'image' OR remote_id IS NULL)"
  ).all();
  for (const j of lost) {
    if (j.reservation_id) hold(db, j.reservation_id, 'bot restarted while this was being made');
    db.prepare("UPDATE media_jobs SET state = 'unknown', error = 'interrupted by a restart', finished_at = ? WHERE id = ?").run(nowSec(), j.id);
    if (j.proposal_id) db.prepare("UPDATE proposals SET state = 'failed' WHERE id = ?").run(j.proposal_id);
    deps.note?.(j.chat_id, `(The ${j.kind === 'video' ? 'video' : 'picture'} being made was interrupted by a restart; its amount is held.)`);
    msgs.push({ chatId: j.chat_id, text: t(langOf(db, j.chat_id), j.kind === 'video' ? 'restart.video' : 'restart.picture') });
  }
  const orphaned = db.prepare(
    "UPDATE proposals SET state = 'failed' WHERE state = 'started' AND id NOT IN (SELECT proposal_id FROM media_jobs WHERE proposal_id IS NOT NULL)"
  ).run().changes;
  const expired = expireCards(db);
  if (lost.length || orphaned || expired) log.info('studio restart recovery', { interrupted: lost.length, orphaned, expired });
  return msgs;
}

// The reservations a restart must NOT release: clips still being made settle through the poller.
export function runningReservationIds(db) {
  return new Set(db.prepare("SELECT reservation_id FROM media_jobs WHERE state = 'running' AND reservation_id IS NOT NULL").all().map((r) => r.reservation_id));
}

// ---- "Again" --------------------------------------------------------------------------------

// The model that made it while it can still do this job, otherwise the one set today.
const pickModel = (offer, own, today, fits) => (offer[own] && fits(offer[own]) ? own : today);
const hasTier = (entry, tier) => entry?.pricing?.tiers?.[tier] !== undefined;

// A new card for the same thing again, at today's price: the same words, sources and kind of change, by
// the same model while it is on sale. Its length and quality are kept where that model still has them.
// Never charges by itself. null = it cannot be repeated (now).
export function againSpec(db, { chatId, itemId, settings, offer = {} }) {
  const it = item(db, itemId);
  if (!it || it.chat_id !== chatId || it.kind === 'upload' || it.forgotten_at) return null;
  const p = it.proposal_id ? db.prepare('SELECT * FROM proposals WHERE id = ?').get(it.proposal_id) : null;
  if (!p) return null;
  const sources = parseIds(p.sources);
  const spec = {
    kind: p.kind, model: null, prompt: p.prompt, summary: p.summary, shape: p.shape, seconds: null, resolution: null,
    sources, startItemId: null, newVersionOf: null, mode: p.mode ?? null, sourceSeconds: null,
  };
  if (p.kind === 'image') {
    spec.model = pickModel(offer, p.model, settings.pictureModel, (o) => o.info.kind === 'image' && maxInputs(o) >= sources.length);
    // Another model may take fewer pictures than this one was made from.
    const most = maxInputs(offer[spec.model]);
    if (most > 0 && sources.length > most) return null;
    return spec;
  }
  if (p.mode) {
    if (settings.videoEditModel === '') return null;    // the admin has switched changing clips off
    spec.model = pickModel(offer, p.model, settings.videoEditModel, (o) => o.info.kind === 'video-edit');
    const o = offer[spec.model];
    spec.sourceSeconds = p.source_seconds;
    if (o && !clipModes(o, p.source_seconds)[p.mode]) return null;
    spec.resolution = !o || hasTier(o.video, p.resolution) ? p.resolution : '720P';
    if (p.mode === 'extend') {
      const d = extendDurations(o);
      spec.seconds = p.seconds >= d.min && p.seconds <= d.max ? p.seconds : d.usual;
    }
    return spec;
  }
  const from = sources.length > 0;
  const entry = (o) => (from ? o?.i2v : o?.t2v);
  spec.model = pickModel(offer, p.model, settings.videoModel, (o) => o.info.kind === 'video' && !!entry(o));
  const d = videoDurations(offer[spec.model]);
  spec.seconds = p.seconds >= d.min && p.seconds <= d.max ? p.seconds : settings.videoSeconds;
  spec.resolution = hasTier(entry(offer[spec.model]), p.resolution) ? p.resolution : settings.videoResolution;
  spec.startItemId = from ? sources[0] : null;
  return spec;
}
