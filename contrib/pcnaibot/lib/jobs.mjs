// Cards, the ✅ that pays, and the builder's jobs -- every place money moves in the studio.
//
// THE RULES (owner, 2026-09-26, and this repo's money doctrine):
//   * Money moves ONLY when the user presses ✅ on a card. Chat is free; "Again" opens a card.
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

import { log, errFields, chatTag } from './log.mjs';
import { nowSec } from './time.mjs';
import { immediate } from './db.mjs';
import { Bucket } from './oonacode.mjs';
import { reserve, settle, release, hold, InsufficientFunds } from './billing.mjs';
import { creditsToMicroUsd } from './money.mjs';
import { MEDIA_MODELS, MediaError, priceFor, usdToMicro, moneyLabel, balanceLabel } from './media.mjs';
import { escapeHtml } from './telegram.mjs';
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
                              sources, new_version_of, price_micro, state, expires_at, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?, 'open', ?, ?)`
    ).run(chatId, spec.kind, spec.model, apiModel, spec.prompt, spec.summary, spec.shape,
      spec.kind === 'video' ? spec.seconds : null, spec.kind === 'video' ? spec.resolution : null,
      JSON.stringify(spec.sources), spec.newVersionOf ?? null, Number(priceMicro), now + ttlSec, now);
    return { proposal: db.prepare('SELECT * FROM proposals WHERE id = ?').get(r.lastInsertRowid), replaced };
  });
}

// A shape the builder knows is named in the user's language; anything else is shown as it is.
const shapeLabel = (lang, shape) => (['square', 'wide', 'tall'].includes(shape) ? t(lang, `shape.${shape}`) : escapeHtml(String(shape ?? '')));

export function cardText(p, { balanceMicro = null, status = null, lang = 'en' } = {}) {
  const sources = parseIds(p.sources);
  const lines = [
    p.kind === 'video'
      ? t(lang, 'card.video', { shape: shapeLabel(lang, p.shape), seconds: escapeHtml(String(p.seconds)), res: escapeHtml(p.resolution ?? '') })
      : t(lang, 'card.picture', { shape: shapeLabel(lang, p.shape) }),
    escapeHtml(p.summary),
  ];
  if (p.new_version_of) {
    lines.push(sources.length
      ? t(lang, 'card.new_version_from', { of: p.new_version_of, start: sources[0] })
      : t(lang, 'card.new_version', { of: p.new_version_of }));
  } else if (p.kind === 'video' && sources.length) lines.push(t(lang, 'card.starts_from', { id: sources[0] }));
  else if (sources.length) lines.push(t(lang, 'card.changes', { ids: sources.map((x) => `#${x}`).join(', ') }));
  lines.push('', balanceMicro === null
    ? t(lang, 'card.price', { price: moneyLabel(p.price_micro) })
    : t(lang, 'card.price_balance', { price: moneyLabel(p.price_micro), balance: balanceLabel(balanceMicro) }));
  if (status) lines.push('', `<i>${status}</i>`);
  return lines.join('\n');
}

export const cardKeyboard = (p, lang = 'en') => ({
  inline_keyboard: [[
    { text: `${t(lang, 'btn.make')} · ${moneyLabel(p.price_micro)}`, callback_data: `sc:${p.id}` },
    { text: t(lang, 'btn.cancel'), callback_data: `sx:${p.id}` },
  ]],
});

const balanceOf = (db, chatId) => db.prepare('SELECT balance_micro_usd b FROM users WHERE chat_id = ?').get(chatId)?.b ?? 0;

// Show a card, and mark the ones it replaced.
export async function sendCard(deps, { proposal: p, replaced = [] }) {
  const { db, tg } = deps;
  for (const r of replaced) await setCardStatus(deps, r.id, 'card.st.replaced');
  const lang = langOf(db, p.chat_id);
  const sent = await tg.sendMessage(p.chat_id, cardText(p, { balanceMicro: balanceOf(db, p.chat_id), lang }), { reply_markup: cardKeyboard(p, lang) });
  if (sent.ok) db.prepare('UPDATE proposals SET message_id = ? WHERE id = ?').run(sent.result?.message_id ?? null, p.id);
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
      startItemId: p.kind === 'video' && sources.length ? sources[0] : null,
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
    if (e instanceof InsufficientFunds) return { short: { needMicro: BigInt(p.price_micro), haveMicro: BigInt(e.available) }, proposal: p };
    throw e;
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
  if (r.short) return t(lang, 'refuse.short', { price: moneyLabel(r.short.needMicro), balance: balanceLabel(r.short.haveMicro) });
  if (r.repriced !== undefined) return t(lang, 'refuse.repriced', { price: moneyLabel(r.repriced) });
  switch (r.refused) {
    case 'started': case 'raced': return null; // a second tap on a card already being made
    case 'done': case 'cancelled': case 'replaced': case 'expired': case 'failed':
    case 'unavailable': case 'sources': case 'busy_image': case 'busy_video':
      return t(lang, `refuse.${r.refused}`);
    default: return t(lang, 'refuse.gone');
  }
}

// ---- running a job --------------------------------------------------------------------------

// `what` is 'picture' or 'video'.
function failureText(e, { what, lang = 'en' }) {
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

// Pictures a job starts from, as data URIs. The provider's original while it is small and still
// downloadable; otherwise Telegram's own copy (kept for good).
const sniffMime = (b) => (b[0] === 0x89 && b[1] === 0x50 ? 'image/png'
  : b[0] === 0xff && b[1] === 0xd8 ? 'image/jpeg'
  : b.slice(0, 4).toString() === 'RIFF' && b.slice(8, 12).toString() === 'WEBP' ? 'image/webp' : null);

export async function sourceImages(deps, ids) {
  const { db, tg, media } = deps;
  const out = [];
  for (const id of ids) {
    const it = item(db, id);
    if (!it || (it.kind !== 'image' && it.kind !== 'upload')) throw new Error(`#${id} is not a picture`);
    let buf = null;
    if (it.result_url && it.result_expires_at > nowSec() + 60) {
      try { buf = await media.download(it.result_url, { maxBytes: ORIGINAL_INPUT_MAX_BYTES }); } catch { buf = null; }
    }
    if (!buf && it.tg_file_id) {
      const dl = await tg.downloadFile(it.tg_file_id, { maxBytes: INPUT_MAX_BYTES });
      if (dl.ok) buf = dl.buffer;
    }
    if (!buf) throw new Error(`#${id} could not be fetched`);
    const mime = sniffMime(buf);
    if (!mime) throw new Error(`#${id} is not a PNG, JPEG or WebP picture`);
    out.push(`data:${mime};base64,${buf.toString('base64')}`);
  }
  return out;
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
  try {
    images = await sourceImages(deps, parseIds(p.sources));
  } catch (e) {
    clearInterval(tick);
    // Nothing was sent to the provider: release in full.
    return unwind(deps, begun, new MediaError(Bucket.PERMANENT, String(e.message)), { what: 'picture' });
  }

  let out;
  try {
    const size = MEDIA_MODELS[p.model]?.sizes?.[p.shape] ?? MEDIA_MODELS[p.model]?.sizes?.square;
    out = await media.generateImage({ model: p.api_model, prompt: p.prompt, size, images });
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
  const expires = Date.parse(out?.expires_at);
  const it = finishJob(db, begun, {
    kind: 'image', credits, url: first?.url ?? null,
    expires: Number.isFinite(expires) ? Math.floor(expires / 1000) : null,
  });
  await setCardStatus(deps, p.id, 'card.st.made', { vars: { id: it.id } });
  const bytes = first?.b64_json ? Buffer.from(first.b64_json, 'base64') : null;
  const d = await deliverItem(deps, it.id, { bytes });
  const facts = { chat: chatTag(p.chat_id), model: p.api_model, item: it.id, credits, ms: Date.now() - started };
  if (d.ok) log.info('picture delivered', facts);
  else log.warn('picture made but NOT delivered', { ...facts, ended: d.closed ?? 'no, will be tried again' });
  return null;
}

// The job is done: the item exists (not yet delivered), the card is done.
function finishJob(db, begun, { kind, credits, url, expires: said }) {
  const p = begun.proposal;
  const expires = said ?? (url ? nowSec() + RESULT_TTL_SEC : null);
  return immediate(db, () => {
    const sources = parseIds(p.sources);
    const r = db.prepare(
      `INSERT INTO items (chat_id, kind, job_id, proposal_id, summary, prompt, sources, start_item_id,
                          result_url, result_expires_at, delivery_attempts, last_attempt_at, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?, 0, ?, ?)`
    ).run(p.chat_id, kind, begun.jobId, p.id, p.summary, p.prompt, p.sources,
      kind === 'video' && sources.length ? sources[0] : null, url, expires, nowSec(), nowSec());
    const itemId = Number(r.lastInsertRowid);
    db.prepare(
      `UPDATE media_jobs SET state = 'done', credits = ?, result_url = ?, result_expires_at = ?, item_id = ?, finished_at = ?
        WHERE id = ?`
    ).run(credits === undefined || credits === null ? null : String(credits), url, expires, itemId, nowSec(), begun.jobId);
    db.prepare("UPDATE proposals SET state = 'done' WHERE id = ?").run(p.id);
    return item(db, itemId);
  });
}

// Start a clip. It is made while the user does something else; pollVideos delivers it.
export async function startVideoJob(deps, begun) {
  const { db, tg, media } = deps;
  const p = begun.proposal;
  await setCardStatus(deps, p.id, 'card.st.starting_video');
  const sources = parseIds(p.sources);
  let image = null;
  try {
    if (sources.length) image = (await sourceImages(deps, [sources[0]]))[0];
  } catch (e) {
    return unwind(deps, begun, new MediaError(Bucket.PERMANENT, String(e.message)), { what: 'video' });
  }

  let job;
  try {
    job = await media.createVideo({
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
        if (p) await setCardStatus(deps, p.id, 'card.st.not_made');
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
        note: `media ${j.model} P${p.id} credits=${v.credits ?? '?'} seconds=${v.duration ?? '?'} ${v.resolution ?? ''}`.trim(),
      });
    } else if (j.reservation_id) {
      // A clip started by the previous version of the bot (no card): its reservation was its price.
      const r = db.prepare('SELECT micro_usd FROM reservations WHERE id = ?').get(j.reservation_id);
      settleCapped(db, j.reservation_id, { credits: v.credits, marginE6, capMicro: r?.micro_usd ?? 0, note: `media ${j.model} credits=${v.credits ?? '?'}` });
    }
    const expires = Date.parse(v.expires_at);
    const it = finishJob(db, begun, {
      kind: 'video', credits: v.credits, url: v.url ?? null,
      expires: Number.isFinite(expires) ? Math.floor(expires / 1000) : null,
    });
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

export const resultKeyboard = (itemId, lang = 'en') => ({
  inline_keyboard: [[
    { text: t(lang, 'btn.again'), callback_data: `ag:${itemId}` },
    { text: t(lang, 'btn.original'), callback_data: `of:${itemId}` },
  ]],
});

const fileIdOf = (result) => {
  if (!result) return null;
  if (Array.isArray(result.photo) && result.photo.length) return result.photo[result.photo.length - 1].file_id ?? null;
  return result.video?.file_id ?? result.document?.file_id ?? result.animation?.file_id ?? null;
};

const jobOf = (db, it) => (it.job_id ? db.prepare('SELECT * FROM media_jobs WHERE id = ?').get(it.job_id) : null);
const whatIs = (it) => (it.kind === 'video' ? 'video' : 'picture');

// Is there a try left, and anything to send with it? A clip can be asked for again by its job id,
// which is free; a picture exists only at the address the answer gave.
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
      if (v?.url) {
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
  try { return { buf: await media.download(url) }; } catch (e) { return { why: `it could not be downloaded: ${e.message}` }; }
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

  const caption = `<b>#${it.id}</b> · ${escapeHtml(String(it.summary ?? '').slice(0, 300))}`;
  const opts = { caption, replyMarkup: resultKeyboard(it.id, langOf(db, it.chat_id)) };
  const isVideo = it.kind === 'video';
  const going = db.prepare('UPDATE items SET maybe_sent = maybe_sent + 1 WHERE id = ? AND delivered_at IS NULL AND outcome IS NULL').run(it.id).changes === 1;
  if (!going) return { ok: false }; // closed while its bytes were being fetched
  let sent = isVideo
    ? await tg.sendVideo(it.chat_id, buf, { ...opts, filename: `video-${it.id}.mp4` })
    : buf.length <= PHOTO_MAX_BYTES
      ? await tg.sendPhoto(it.chat_id, buf, { ...opts, filename: `picture-${it.id}.png`, contentType: sniffMime(buf) ?? 'image/png' })
      : { ok: false, unknown: false };
  let refused = definiteNo(sent);
  if (!sent.ok && !sent.unknown) {
    sent = await tg.sendDocument(it.chat_id, buf, {
      ...opts, filename: `${isVideo ? 'video' : 'picture'}-${it.id}.${isVideo ? 'mp4' : 'png'}`,
      contentType: isVideo ? 'video/mp4' : (sniffMime(buf) ?? 'image/png'),
    });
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
    const said = outcome === 'refunded' ? `made but could not be sent; ${moneyLabel(back)} refunded`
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
      : it.refund_micro > 0 ? t(lang, `fail.${what}.undelivered`, { id: it.id, amount: moneyLabel(it.refund_micro) })
        : t(lang, `fail.${what}.generic`); // a $0 result: there was nothing to give back
    const sent = await tg.sendMessage(it.chat_id, text);
    // "Not now" (429, 5xx) is asked again. No answer counts as told, and so does a real refusal: a
    // customer who blocked the bot cannot be told anything.
    if (sent.ok || sent.unknown || (!sent.rateLimited && definiteNo(sent))) db.prepare('UPDATE items SET told_at = ? WHERE id = ?').run(nowSec(), it.id);
  }
  if (!it.alerted_at && deps.alert) {
    const price = moneyLabel(itemChargedMicro(db, it.id));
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
  const { db, tg, media } = deps;
  const lang = langOf(db, chatId);
  const it = item(db, itemId);
  if (!it || it.chat_id !== chatId || it.kind === 'upload' || it.outcome === 'refunded') return t(lang, 'orig.unavailable');
  if (!it.result_url || (it.result_expires_at ?? 0) < nowSec()) return t(lang, 'orig.expired');
  let bytes;
  try { bytes = await media.download(it.result_url); } catch { return t(lang, 'orig.fetch_failed'); }
  const video = it.kind === 'video';
  const sent = await tg.sendDocument(chatId, bytes, {
    filename: `${video ? 'video' : 'picture'}-${it.id}.${video ? 'mp4' : 'png'}`,
    contentType: video ? 'video/mp4' : (sniffMime(bytes) ?? 'image/png'),
  });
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

// A new card for another one like #N, with today's models and prices. Never charges by itself.
export function againSpec(db, { chatId, itemId, settings }) {
  const it = item(db, itemId);
  if (!it || it.chat_id !== chatId || it.kind === 'upload') return null;
  const p = it.proposal_id ? db.prepare('SELECT * FROM proposals WHERE id = ?').get(it.proposal_id) : null;
  if (!p) return null;
  const sources = parseIds(p.sources);
  return {
    kind: p.kind,
    model: p.kind === 'video' ? settings.videoModel : settings.pictureModel,
    prompt: p.prompt,
    summary: p.summary,
    shape: p.shape,
    seconds: p.kind === 'video' ? settings.videoSeconds : null,
    resolution: p.kind === 'video' ? settings.videoResolution : null,
    sources,
    startItemId: p.kind === 'video' && sources.length ? sources[0] : null,
    newVersionOf: null,
  };
}
