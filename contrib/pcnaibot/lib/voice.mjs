// Voice messages: the user says it, the bot writes it down and goes on as if they had typed it.
//
// OonaCode's speech recogniser (lib/media.mjs transcribe) knows the language by itself, needs a second or two
// and costs $0.012 per HOUR. So it is free for users and only bounded: per recording, per person and day, and
// for everybody together -- or a stranger could have the bot write down their whole archive.

import { kvGetJson, kvSetJson } from './db.mjs';
import { log, chatTag, errFields } from './log.mjs';

export const VOICE_MAX_MINUTES = 5;
export const VOICE_MAX_MB = 10;
export const USER_DAY_SEC = 3600;
export const ALL_DAY_SEC = 100 * 3600;
const KEY = 'voice:day';
// When neither Telegram nor the service says how long it was: a poor recording has about this many bytes a second.
const BYTES_PER_SEC = 4000;

// Failures of the service one after the other. The user is only asked to send it again, so without this
// nobody would learn that voice stopped working for everybody (heartbeat-check.sh, lib/heartbeat.mjs).
// `worked`: whether it answered at all since the bot started.
const service = { failures: 0, since: null, why: null, worked: false };
export const speechHealth = () => ({ ...service });
const answered = () => Object.assign(service, { failures: 0, since: null, why: null, worked: true });

const ENDING = { 'audio/ogg': 'ogg', 'audio/opus': 'opus', 'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/mp4': 'm4a', 'audio/m4a': 'm4a',
  'audio/x-m4a': 'm4a', 'audio/aac': 'aac', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/flac': 'flac', 'audio/x-flac': 'flac', 'audio/webm': 'webm' };

// The recording in a message, or null. `spoken`: a voice message -- its sender is speaking; an audio file is
// a recording of anything.
export function recordingOf(msg) {
  const r = msg.voice ?? msg.audio ?? (/^audio\//.test(msg.document?.mime_type ?? '') ? msg.document : null);
  if (!r?.file_id) return null;
  return { fileId: r.file_id, bytes: Number(r.file_size) || 0, seconds: Number(r.duration) || 0, type: r.mime_type || 'audio/ogg', spoken: !!msg.voice };
}

// What a recording says: { text }, or { problem }: 'long' (too long or too big), 'limit' (enough for one day),
// 'nothing' (no words in it, or not a sound we can read), 'lost' (it could not be listened to just now).
export async function listen({ db, tg, media }, chatId, rec, { now = Date.now() } = {}) {
  const maxBytes = VOICE_MAX_MB * 1024 * 1024;
  if (rec.seconds > VOICE_MAX_MINUTES * 60 || rec.bytes > maxBytes) return { problem: 'long' };
  const day = new Date(now).toISOString().slice(0, 10);
  // A later day stays: what began before midnight may end after it, and another one was counted there already.
  const today = () => { const d = kvGetJson(db, KEY); return d?.day >= day ? d : { day, total: 0, by: {} }; };
  const heard = today();
  const full = heard.total + rec.seconds > ALL_DAY_SEC;
  if (full || (heard.by[chatId] ?? 0) + rec.seconds > USER_DAY_SEC) {
    (full ? log.warn : log.info)('a recording was not listened to: enough for today', { chat: chatTag(chatId), everybody: full, seconds: heard.total });
    return { problem: 'limit' };
  }
  const dl = await tg.downloadFile(rec.fileId, { maxBytes });
  if (!dl.ok) {
    log.warn('a recording could not be downloaded', { chat: chatTag(chatId), why: dl.reason });
    return { problem: /over the|too big/i.test(dl.reason ?? '') ? 'long' : 'lost' };
  }
  let said;
  try {
    said = await media.transcribe({ bytes: dl.buffer, name: `voice.${ENDING[rec.type] ?? 'ogg'}`, type: rec.type });
  } catch (e) {
    log.warn('a recording could not be written down', { chat: chatTag(chatId), type: rec.type, seconds: rec.seconds, status: e?.status ?? null, ...errFields(e) });
    if ([400, 415, 422].includes(e?.status)) { answered(); return { problem: 'nothing' }; }
    Object.assign(service, { failures: service.failures + 1, since: service.since ?? Math.floor(now / 1000), why: String(e?.message ?? e).slice(0, 160) });
    return { problem: 'lost' };
  }
  answered();
  // Counted as the service counts, and read again: another recording may have been added meanwhile.
  const d = today();
  const seconds = Math.ceil(said.seconds || rec.seconds || dl.buffer.length / BYTES_PER_SEC);
  kvSetJson(db, KEY, { ...d, total: d.total + seconds, by: { ...d.by, [chatId]: (d.by[chatId] ?? 0) + seconds } });
  // A sound sent as a FILE comes without its length, so only now is it known to be a whole lecture.
  if ((said.seconds || rec.seconds) > VOICE_MAX_MINUTES * 60 + 1) return { problem: 'long' };
  return said.text ? { text: said.text } : { problem: 'nothing' };
}
