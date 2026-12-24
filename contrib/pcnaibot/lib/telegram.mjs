// The Telegram Bot API client.
//
// TWO RULES SHAPE THIS FILE.
//
// 1. MARKDOWN HAS COST THIS PROJECT REAL MESSAGES TWICE -- 22 consecutive lost
//    wrap-desk nags, and five lost `index_unhealthy` alerts during a live
//    payment-rail outage where NO HUMAN WAS EVER TOLD. So: parse_mode=HTML with
//    every untrusted span escaped, and a plain-text fallback on "can't parse
//    entities". Formatting is decoration; delivery is the job.
//
// 2. sendMessage HAS NO IDEMPOTENCY KEY. If its HTTP response is lost the
//    message may well have arrived. The FACT is the message_id in the body, and
//    NO message_id MEANS UNKNOWN -- which is its own state and must not
//    collapse into "not sent". For a user-facing ANSWER the retry direction
//    inverts from pcoin-notify's: a duplicate is a second paid generation and a
//    confusing chat, so on an unknown outcome we ASK rather than silently
//    re-answer.

import { log } from './log.mjs';

// Telegram counts text in UTF-16 CODE UNITS, after the markup is parsed.
export const TEXT_LIMIT = 4096;
export const CAPTION_LIMIT = 1024;
// Where a text that needs more than one message is cut.
const SPLIT_TARGET = 3500;

export function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// The text a reader sees: without the markup.
export function plainText(html) {
  return String(html)
    .replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
}

// Its length as Telegram counts it: UTF-16 code units, which is what JS counts too. Every emoji is TWO.
export const telegramLength = (html) => plainText(html).length;

// Split a long answer into messages that each stand on their own: a tag that is open at the cut is closed
// there and opened again in the next part. (Until 2026-12-24 it was not, so Telegram refused every part of
// a long code block and the answer arrived as plain text.)
//
// The cut goes after a blank line when that is past the middle, else at the end of a line, else after a
// space, else where it must -- never inside a tag, an entity or an emoji.
const PIECE = /<[^>]*>|&(?:lt|gt|quot|amp|#\d+|#x[\da-f]+);|[\s\S]/giu;

export function splitMessage(html, target = telegramLength(html) <= TEXT_LIMIT ? TEXT_LIMIT : SPLIT_TARGET) {
  if (telegramLength(html) <= target) return [html];

  const parts = [];
  let open = [];              // the tags open now, outermost first: { name, tag }
  let head = [];              // those already open where this part begins
  let body = '';              // this part, without them
  let len = 0;                // its length as Telegram counts it
  let blank = true;           // is the line so far empty?
  let cuts = {};              // the last good places to cut: { paragraph, line, space }

  const here = () => ({ at: body.length, len, open: [...open] });
  const add = (upTo, ends) => {
    let part = head.map((t) => t.tag).join('') + body.slice(0, upTo).replace(/^\n+|\s+$/g, '')
      + [...ends].reverse().map((t) => `</${t.name}>`).join('');
    for (let before = null; before !== part;) { before = part; part = part.replace(/<([a-z][\w-]*)(?:\s[^>]*)?><\/\1>/gi, ''); }
    if (plainText(part).trim() !== '') parts.push(part);
  };
  const cut = () => {
    const { paragraph, line, space } = cuts;
    const best = paragraph?.len > target / 2 ? paragraph : line?.len > target / 3 ? line : space ?? line ?? here();
    add(best.at, best.open);
    head = best.open;
    body = body.slice(best.at);
    len -= best.len;
    const later = (c) => (c && c.at > best.at ? { ...c, at: c.at - best.at, len: c.len - best.len } : undefined);
    cuts = { paragraph: later(paragraph), line: later(line), space: later(space) };
  };

  for (const piece of String(html).match(PIECE) ?? []) {
    if (piece.length > 1 && piece[0] === '<') {
      const name = /^<\/?([a-z][\w-]*)/i.exec(piece)?.[1]?.toLowerCase();
      if (name && piece[1] === '/') {
        const i = open.findLastIndex((t) => t.name === name);
        if (i >= 0) open = open.filter((_, k) => k !== i);
      } else if (name) open = [...open, { name, tag: piece }];
      body += piece;
      continue;
    }
    const n = piece[0] === '&' && piece.length > 1 ? 1 : piece.length;
    while (len > 0 && len + n > target) cut();
    body += piece;
    len += n;
    if (piece === '\n') {
      cuts[blank ? 'paragraph' : 'line'] = here();
      blank = true;
    } else if (/\s/.test(piece)) cuts.space = here();
    else blank = false;
  }
  add(body.length, open);
  return parts;
}

// Tries once more: after "too many messages" when Telegram says (unless that is more than a minute), after trouble on
// its side (5xx) or on the line in a moment. Then nobody knows whether it arrived; the same words twice do no harm, an
// answer or a card that never comes does.
const TROUBLE_MS = 2000;
const LONGEST_WAIT_S = 60;
export async function sendPatiently(tg, chatId, html, extra = {}) {
  const res = await tg.sendMessage(chatId, html, extra);
  let ms = null;
  if (res.rateLimited) ms = Number.isFinite(res.retryAfter) && res.retryAfter <= LONGEST_WAIT_S ? (res.retryAfter + 1) * 1000 : null;
  else if (res.unknown || Number(res.errorCode) >= 500) ms = TROUBLE_MS;
  if (ms === null) return res;
  await new Promise((r) => setTimeout(r, ms));
  return tg.sendMessage(chatId, html, extra);
}

export class TelegramClient {
  constructor(token, { fetchImpl = fetch, timeoutMs = 30000 } = {}) {
    // The token lives here in module scope and NOWHERE else. It is never
    // logged, never put in an error, never in process.env.
    this.#token = token;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  #token;

  get apiBase() {
    return `https://api.telegram.org/bot${this.#token}`;
  }

  // Returns a discriminated result. `ok:false, unknown:true` means the outcome
  // is genuinely unknown -- the caller must NOT treat it as "not sent".
  async call(method, params, { timeoutMs = this.timeoutMs } = {}) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await this.fetchImpl(`${this.apiBase}/${method}`, {
        method: 'POST',
        signal: ctrl.signal,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params),
      });

      let body = null;
      try { body = await res.json(); } catch { /* shape unknown */ }

      if (res.status === 429) {
        const retryAfter = body?.parameters?.retry_after ?? null;
        return { ok: false, unknown: false, rateLimited: true, retryAfter, description: body?.description ?? null };
      }
      if (!body || typeof body !== 'object') {
        // We got a response we cannot read. UNKNOWN.
        return { ok: false, unknown: true, description: `unreadable body (HTTP ${res.status})`, errorCode: res.status };
      }
      if (body.ok !== true) {
        // Telegram answered and said no. That is a FACT, not an unknown.
        return { ok: false, unknown: false, description: body.description ?? 'unknown error', errorCode: body.error_code ?? null };
      }
      return { ok: true, result: body.result };
    } catch (e) {
      // The request itself failed. The message MAY HAVE ARRIVED.
      return { ok: false, unknown: true, description: e.name === 'AbortError' ? 'timeout' : e.message };
    } finally {
      clearTimeout(timer);
    }
  }

  // Send HTML, falling back to plain text if Telegram refuses the entities.
  // Never let formatting cost a delivery.
  async sendMessage(chatId, html, extra = {}) {
    const res = await this.call('sendMessage', {
      chat_id: chatId,
      text: html,
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      ...extra,
    });
    if (res.ok) return res;

    if (!res.unknown && /can't parse entities|unsupported start tag|can not parse/i.test(res.description || '')) {
      log.warn('telegram: entity parse failed, resending as plain text', { desc: res.description });
      const plain = plainText(html);
      return this.call('sendMessage', {
        chat_id: chatId,
        text: plain,
        link_preview_options: { is_disabled: true },
        ...extra,
      });
    }
    return res;
  }

  // Long answers, split. Sent sequentially and honouring retry_after -- a
  // splitter firing six parts back to back is exactly the shape that trips the
  // rate limit.
  async sendLong(chatId, html, extra = {}) {
    const parts = splitMessage(html);
    const results = [];
    for (const p of parts) {
      const res = await sendPatiently(this, chatId, p, extra);
      results.push(res);
      if (!res.ok && !res.unknown) break;
    }
    return results;
  }

  // A photo with a caption. Telegram caps a CAPTION at 1024 characters where a
  // message is 4096, so anything longer must be a photo plus a short caption
  // followed by the rest as its own message -- never silently truncated.
  async sendPhoto(chatId, buffer, { filename = 'qr.png', caption = null, parseMode = 'HTML', contentType = 'image/png', replyMarkup = null } = {}) {
    return this.#sendFile('sendPhoto', 'photo', chatId, buffer, { filename, caption, parseMode, contentType, replyMarkup });
  }

  // A clip, played inline. `supports_streaming` lets a phone start it before the whole file is in.
  async sendVideo(chatId, buffer, { filename = 'video.mp4', caption = null, parseMode = 'HTML', contentType = 'video/mp4', replyMarkup = null } = {}) {
    return this.#sendFile('sendVideo', 'video', chatId, buffer, { filename, caption, parseMode, contentType, replyMarkup, extra: { supports_streaming: true } });
  }

  // A file, sent as a FILE rather than a picture.
  //
  // Telegram renders a photo inline and a document as an attachment, and the
  // choice is not cosmetic: it re-encodes and downscales a photo, and it
  // refuses image types it cannot display. So anything that is not a plain
  // raster the user wants to LOOK at -- an SVG, a PDF, a zip, an oversized
  // render -- goes this way, where the bytes arrive intact.
  async sendDocument(chatId, buffer, { filename = 'file.bin', caption = null, parseMode = 'HTML', contentType = 'application/octet-stream', replyMarkup = null } = {}) {
    return this.#sendFile('sendDocument', 'document', chatId, buffer, { filename, caption, parseMode, contentType, replyMarkup });
  }

  async #sendFile(method, field, chatId, buffer, { filename, caption, parseMode, contentType, replyMarkup = null, extra = {} }) {
    if (caption !== null && telegramLength(caption) > CAPTION_LIMIT) {
      throw new Error(`caption is ${telegramLength(caption)} units, over Telegram's ${CAPTION_LIMIT} limit`);
    }
    const { boundary, body } = multipartBody(
      {
        chat_id: chatId, caption, parse_mode: caption ? parseMode : undefined,
        // A multipart field is a string, so the keyboard goes as JSON, as the Bot API expects.
        reply_markup: replyMarkup ? JSON.stringify(replyMarkup) : undefined,
        ...extra,
      },
      { field, filename, contentType, buffer }
    );
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(`${this.apiBase}/${method}`, {
        method: 'POST',
        signal: ctrl.signal,
        headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
        body,
      });
      let j = null;
      try { j = await res.json(); } catch { /* shape unknown */ }
      if (!j || typeof j !== 'object') return { ok: false, unknown: true, description: `unreadable body (HTTP ${res.status})` };
      if (j.ok !== true) return { ok: false, unknown: false, description: j.description ?? 'unknown error', errorCode: j.error_code ?? null };
      return { ok: true, result: j.result };
    } catch (e) {
      return { ok: false, unknown: true, description: e.name === 'AbortError' ? 'timeout' : e.message };
    } finally {
      clearTimeout(timer);
    }
  }

  // Resolve a file_id to a downloadable path, then fetch the bytes.
  //
  // Telegram caps a BOT download at 20 MB regardless of what the user could
  // upload, so that is the real limit -- the agent files API's 32 MB is never
  // the binding one.
  async downloadFile(fileId, { maxBytes = 20 * 1024 * 1024 } = {}) {
    const meta = await this.call('getFile', { file_id: fileId });
    if (!meta.ok) return { ok: false, reason: meta.description ?? 'getFile failed' };
    const path = meta.result?.file_path;
    if (typeof path !== 'string') return { ok: false, reason: 'no file_path in getFile' };
    const size = Number(meta.result?.file_size);
    if (Number.isFinite(size) && size > maxBytes) {
      return { ok: false, reason: `file is ${size} bytes, over the ${maxBytes} limit` };
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 120000);
    try {
      const res = await this.fetchImpl(`https://api.telegram.org/file/bot${this.#token}/${path}`, { signal: ctrl.signal });
      if (!res.ok) return { ok: false, reason: `download HTTP ${res.status}` };
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > maxBytes) return { ok: false, reason: `downloaded ${buf.length} bytes, over the limit` };
      return { ok: true, buffer: buf, path, size: buf.length };
    } catch (e) {
      return { ok: false, reason: e.name === 'AbortError' ? 'download timeout' : e.message };
    } finally {
      clearTimeout(timer);
    }
  }

  async getMe() {
    return this.call('getMe');
  }

  // Long polling. `allowed_updates` PERSISTS SERVER-SIDE, so it is passed
  // explicitly on every call rather than assumed.
  async getUpdates(offset, { timeout = 30 } = {}) {
    return this.call('getUpdates', {
      offset,
      timeout,
      // allowed_updates PERSISTS SERVER-SIDE and silently filters anything not
      // listed, so a missing type does not error -- the events simply never
      // arrive. `stopped_message_generation` (Bot API 10.3) is what the draft
      // stop button delivers; without it here the button would do nothing and
      // there would be no sign of why.
      // allowed_updates PERSISTS SERVER-SIDE and silently filters anything not
      // listed, so a missing type does not error -- the events simply never
      // arrive. That is how the /models keyboard shipped DEAD: callback_data
      // was set, no callback_query was requested, and tapping a model did
      // nothing with no sign of why.
      // `pre_checkout_query` (2026-09-26): Telegram Stars. Without it a payment is never asked
      // about, times out after 10 s, and fails for the user -- silently, from our side.
      allowed_updates: ['message', 'callback_query', 'stopped_message_generation', 'pre_checkout_query'],
    }, { timeoutMs: (timeout + 15) * 1000 });
  }

  // `languageCode` makes it the list for users whose Telegram is in that language.
  async setMyCommands(commands, scope, languageCode = null) {
    return this.call('setMyCommands', { commands, scope, ...(languageCode ? { language_code: languageCode } : {}) });
  }
}

// ---------------------------------------------------------------------------
// Multipart upload, built by hand.
//
// The QR is rendered LOCALLY and the bytes are POSTed straight to Telegram. It
// is deliberately NOT a link to a third-party QR service: a deposit address is
// per-user and reused forever, so handing it to an outside image host would
// publish a customer's chain identity to a party with no reason to have it --
// the same reasoning that keeps a chat id out of the same log line as an
// address.
// ---------------------------------------------------------------------------

function multipartBody(fields, file) {
  const boundary = `----pcnaibot${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`;
  const parts = [];
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined || v === null) continue;
    parts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${String(v)}\r\n`, 'utf8'));
  }
  if (file) {
    parts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${file.field}"; filename="${file.filename}"\r\n`
      + `Content-Type: ${file.contentType}\r\n\r\n`, 'utf8'));
    parts.push(file.buffer);
    parts.push(Buffer.from('\r\n', 'utf8'));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  return { boundary, body: Buffer.concat(parts) };
}
