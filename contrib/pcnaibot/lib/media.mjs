// The builder: OonaCode's picture and video models, what each costs, and the client that calls them.
//
// The user agrees with the chat (lib/studio.mjs) what to make, the ✅ on a card starts it
// (lib/jobs.mjs), and this file is what makes it. The user chooses the picture model from those here
// (🧠 AI models); the admin chooses the default one and the video models (lib/settings.mjs).
//
// The owner's list, 2026-12-23: Grok, Qwen and our own Qwen for pictures, all three with editing;
// Grok lite for making videos. Lite cannot take a clip in, so changing or continuing a clip goes to
// `grok-imagine-video`. Everything was called live that day: a picture in 13-110 s, an edit that kept
// the building and the writing on it, a 5 s clip in ~55 s, an edit of it in ~45 s, an extension in ~60 s.

import http from 'node:http';
import https from 'node:https';

import { classify, Bucket } from './oonacode.mjs';
import { CREDITS_PER_USD, ceilDiv, creditsToMicroUsd, microUsdToString } from './money.mjs';

// What the bot can use, and how it asks for it. OonaCode's own list (`GET /v1/models` with an API
// key) decides WHETHER each is served and at WHAT price; `tier` is the one price line our requests
// fall in, so the button's price is the price.
export const MEDIA_MODELS = {
  'grok-imagine-image-2.0': {
    kind: 'image', make: 'grok-imagine-image-2.0', edit: 'grok-imagine-image-2.0',
    name: 'Grok Imagine', label: 'fast, sharp, good with writing in the picture',
    tier: '1.5k-medium', params: { size: '1.5k', quality: 'medium' },
    // Takes a ratio by name; "auto" keeps the shape of the picture being changed.
    ratios: { square: '1:1', wide: '16:9', tall: '9:16', same: 'auto' },
  },
  'qwen-image-3.0-pro': {
    kind: 'image', make: 'qwen-image-3.0-pro', edit: 'qwen-image-3.0-pro',
    name: 'Qwen Image 3.0 Pro', label: 'the cheapest, very good with writing in the picture',
    // The "1k" tier goes up to 2,250,000 px of area; every size asked for is well inside it.
    tier: '1k', pixels: true,
  },
  'oonacode-qwen': {
    kind: 'image', make: 'oonacode-qwen-image-2512', edit: 'oonacode-qwen-image-edit-2511',
    name: 'Qwen Image (our own)', label: 'runs on our own server, slower',
    tier: 'default', pixels: true,
  },
  'grok-imagine-video-1.5-lite': {
    kind: 'video', t2v: 'grok-imagine-video-1.5-lite', i2v: 'grok-imagine-video-1.5-lite',
    name: 'Grok Imagine Video Lite', label: 'video with sound',
    // Text-to-video takes a ratio; from a photo, the photo decides its own shape.
    ratios: { square: '1:1', wide: '16:9', tall: '9:16' },
  },
  'grok-imagine-video': {
    kind: 'video-edit', api: 'grok-imagine-video',
    name: 'Grok Imagine Video', label: 'changes a clip, or adds seconds to it',
    // What users are told. The provider takes a clip of up to 8.7 s to change and of 2-15 s to
    // continue (clipModes below has the exact limits).
    editMaxSeconds: 8, extendMinSeconds: 2, extendMaxSeconds: 15,
  },
};

export const SHAPES = { square: 'square', wide: 'wide', tall: 'tall', same: 'same' };

// Writes down what is said in a recording, in any language, by itself. $0.012 per HOUR (2026-12-24).
const SPEECH_MODEL = 'grok-voice-transcribe-2.0';

// ---- shapes and sizes -----------------------------------------------------------------------

const PIXELS = { square: [1024, 1024], wide: [1536, 1024], tall: [1024, 1536] };
const SAME_AREA = 1536 * 1024;
const step16 = (n) => Math.max(512, Math.min(2048, Math.round(n / 16) * 16));

// The width and height of a PNG, JPEG or WebP, from its header; null when they cannot be read.
export function pictureSize(b) {
  if (!b || b.length < 30) return null;
  if (b[0] === 0x89 && b[1] === 0x50) return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
  if (b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) { i++; continue; }
      const m = b[i + 1];
      if (m === 0xff) { i++; continue; }
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { w: b.readUInt16BE(i + 7), h: b.readUInt16BE(i + 5) };
      if (m === 0x01 || (m >= 0xd0 && m <= 0xd9)) { i += 2; continue; }
      i += 2 + b.readUInt16BE(i + 2);
    }
    return null;
  }
  if (b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') {
    const kind = b.subarray(12, 16).toString('latin1');
    if (kind === 'VP8X') return { w: 1 + b.readUIntLE(24, 3), h: 1 + b.readUIntLE(27, 3) };
    if (kind === 'VP8 ') return { w: b.readUInt16LE(26) & 0x3fff, h: b.readUInt16LE(28) & 0x3fff };
    if (kind === 'VP8L') { const v = b.readUInt32LE(21); return { w: 1 + (v & 0x3fff), h: 1 + ((v >>> 14) & 0x3fff) }; }
  }
  return null;
}

// How a picture's shape is said to this model: a named ratio, or pixels. `source` is the size of the
// (first) picture being changed: 'same' keeps its proportions.
export function shapeParams(info, shape, source = null) {
  if (info.ratios) return { ...(info.params ?? {}), aspect_ratio: info.ratios[shape] ?? info.ratios.square };
  let [w, h] = PIXELS[shape] ?? PIXELS.square;
  if (shape === 'same' && source && source.w > 0 && source.h > 0) {
    const r = Math.min(3, Math.max(1 / 3, source.w / source.h));
    w = step16(Math.sqrt(SAME_AREA * r));
    h = step16(Math.sqrt(SAME_AREA / r));
  }
  return { ...(info.params ?? {}), size: `${w}x${h}` };
}

// How long an MP4 or MOV is, in seconds, from its own header; null when it does not say. A clip is
// priced by its length, and Telegram's `duration` is only what the sender's app claims.
//
// The header says it twice: for the whole film, and frame by frame for the picture track. THE LONGER ONE
// COUNTS -- a file that calls itself 2 seconds long and holds 20 is billed to us as 20.
export function mp4Seconds(b) {
  if (!Buffer.isBuffer(b)) return null;
  // The boxes between two places, as [name, [from, to]]; stops at the first that makes no sense.
  const inside = ([from, to]) => {
    const out = [];
    for (let i = from; i + 8 <= to;) {
      let size = b.readUInt32BE(i);
      let head = 8;
      if (size === 1) { if (i + 16 > to) break; size = Number(b.readBigUInt64BE(i + 8)); head = 16; }
      else if (size === 0) size = to - i;
      if (size < head || i + size > to) break;
      out.push([b.toString('latin1', i + 4, i + 8), [i + head, i + size]]);
      i += size;
    }
    return out;
  };
  const find = (box, ...path) => path.reduce((at, name) => at && inside(at).find(([n]) => n === name)?.[1], box);
  // An mvhd or an mdhd: its clock's ticks per second, and its length in ticks.
  const clock = (box) => {
    if (!box) return null;
    const long = b[box[0]] === 1;                     // version 1 has 64-bit times
    const at = box[0] + (long ? 20 : 12);
    if (at + (long ? 12 : 8) > box[1]) return null;
    const scale = b.readUInt32BE(at);
    return scale > 0 ? { scale, ticks: long ? Number(b.readBigUInt64BE(at + 4)) : b.readUInt32BE(at + 4) } : null;
  };

  const top = inside([0, b.length]);
  const moov = top.find(([n]) => n === 'moov')?.[1];
  // A file in fragments ('moof') keeps its times in them, and its header says nothing true about the whole.
  if (!moov || top.some(([n]) => n === 'moof')) return null;
  const film = clock(find(moov, 'mvhd'));
  let s = film ? film.ticks / film.scale : 0;
  for (const [name, trak] of inside(moov)) {
    const mdia = name === 'trak' ? find(trak, 'mdia') : null;
    const kind = mdia && find(mdia, 'hdlr');
    if (!kind || kind[0] + 12 > kind[1] || b.toString('latin1', kind[0] + 8, kind[0] + 12) !== 'vide') continue;
    const track = clock(find(mdia, 'mdhd'));
    const frames = find(mdia, 'minf', 'stbl', 'stts');  // [how many frames, ticks each] ...
    if (!track || !frames) continue;
    let ticks = 0;
    for (let i = frames[0] + 8; i + 8 <= frames[1]; i += 8) ticks += b.readUInt32BE(i) * b.readUInt32BE(i + 4);
    s = Math.max(s, ticks / track.scale);
  }
  return s > 0 && s < 36000 ? s : null;
}

// ---- what is on sale ------------------------------------------------------------------------

const served = (e, modality) => (e && e.modality === modality && e.available !== false && e.pricing?.tiers ? e : null);

// The entries of OonaCode's list we can use, keyed by OUR id, each with the listing it prices from.
// A picture model needs its making half (changing is an extra that may be absent); a video model its
// text-to-video half.
export function mediaOffer(listing) {
  const byId = new Map((Array.isArray(listing) ? listing : []).map((m) => [m.id, m]));
  const out = {};
  for (const [id, info] of Object.entries(MEDIA_MODELS)) {
    if (info.kind === 'image') {
      const make = served(byId.get(info.make), 'image');
      if (make) out[id] = { id, info, image: make, edit: served(byId.get(info.edit), 'image') };
    } else if (info.kind === 'video') {
      const t2v = served(byId.get(info.t2v), 'video');
      if (t2v) out[id] = { id, info, t2v, i2v: served(byId.get(info.i2v), 'video') };
    } else {
      const video = served(byId.get(info.api), 'video');
      if (video) out[id] = { id, info, video };
    }
  }
  return out;
}

// The most input pictures a model takes (0 when it cannot change a picture right now).
export const maxInputs = (offer) => Math.max(0, Number(offer?.edit?.limits?.input_images?.max ?? 0));

// A clip's allowed lengths, from the model's own limits.
export function videoDurations(offer) {
  const d = offer?.t2v?.limits?.durations;
  return { min: Number(d?.min ?? 1), max: Number(d?.max ?? 15) };
}
// How many seconds can be added to a clip.
export function extendDurations(offer) {
  const d = offer?.video?.limits?.extend_durations;
  return { min: Number(d?.min ?? 2), max: Number(d?.max ?? 10), usual: Number(d?.default ?? 6) };
}

// What can be done to a clip of this length right now. `offer` is the video-edit model's entry.
export function clipModes(offer, seconds) {
  const i = offer?.info;
  const s = Number(seconds);
  if (i?.kind !== 'video-edit' || !(s > 0)) return { edit: false, extend: false };
  return { edit: s <= i.editMaxSeconds + 0.6, extend: s >= i.extendMinSeconds && s <= i.extendMaxSeconds + 0.1 };
}
// A clip's length as it is billed and shown: whole seconds, where 5.04 s is 5 and 5.3 s is 6.
export const wholeSeconds = (seconds) => Math.max(1, Math.ceil(Number(seconds) - 0.25));

export class PriceUnavailable extends Error {}

const usdOf = (entry, field, { required = false } = {}) => {
  const n = Number(entry.pricing[field] ?? 0);
  if (!Number.isFinite(n) || (required && entry.pricing[field] === undefined)) throw new PriceUnavailable(`${entry.id} has no ${field} price`);
  return n;
};
function tierOf(entry, tier) {
  const n = Number(entry.pricing.tiers[tier]);
  // Never the nearest tier: a price that was guessed is a price the user did not agree to.
  if (entry.pricing.tiers[tier] === undefined || !Number.isFinite(n)) throw new PriceUnavailable(`${entry.id} has no ${tier} price`);
  return n;
}

// What ONE job costs at OonaCode's retail, in USD, before our margin -- and which model is called.
//   picture:       its tier + each input picture it bills (changing one may be another model)
//   video:         price per second x seconds, + the first frame when it starts from a picture
//   video, edit:   (making + reading) per second x the clip's length: it comes back as long as it was
//   video, extend: making x the new seconds + reading x the clip's length
export function priceFor(offer, { kind, inputs = 0, seconds = 0, resolution = null, fromImage = false, mode = null, sourceSeconds = 0 }) {
  if (kind === 'image') {
    if (offer?.info?.kind !== 'image') throw new PriceUnavailable('not a picture model');
    const e = inputs > 0 ? offer.edit : offer.image;
    if (!e) throw new PriceUnavailable(`${offer.id} cannot change a picture right now`);
    return { usd: tierOf(e, offer.info.tier) + inputs * usdOf(e, 'input_image'), apiModel: e.id };
  }
  if (mode) {
    if (offer?.info?.kind !== 'video-edit') throw new PriceUnavailable('not a model that changes videos');
    if (!(Number(sourceSeconds) > 0)) throw new PriceUnavailable('the length of the clip is not known');
    const clip = wholeSeconds(sourceSeconds);
    const e = offer.video;
    const made = mode === 'edit' ? clip : seconds;
    return { usd: made * tierOf(e, resolution) + clip * usdOf(e, 'input_video', { required: true }), apiModel: e.id };
  }
  if (offer?.info?.kind !== 'video') throw new PriceUnavailable('not a video model');
  const api = fromImage ? offer.i2v : offer.t2v;
  if (!api) throw new PriceUnavailable(`${offer.id} cannot start from a picture right now`);
  return { usd: tierOf(api, resolution) * seconds + (fromImage ? usdOf(api, 'input_image') : 0), apiModel: api.id };
}

export const usdToMicro = (usd, marginE6) => creditsToMicroUsd(Number(usd) * CREDITS_PER_USD, marginE6);
// $0.27, $0.144, $2.52, $0.10 -- at least two decimals, more only when they are not zero; what is past
// `dp` is cut off.
export function moneyLabel(micro, dp = 3) {
  const [whole, frac = ''] = microUsdToString(micro, dp).split('.');
  return `$${whole}.${frac.replace(/0+$/, '').padEnd(2, '0')}`;
}
// What somebody has, to the hundredth of a cent and rounded DOWN: never more than there is.
export const balanceLabel = (micro) => moneyLabel(micro, 4);
// What something costs, to the hundredth of a cent and rounded UP: nobody is charged more than they were
// shown. (Until 2026-12-24 a picture of $0.0252 had $0.025 on its button.)
export const priceLabel = (micro) => moneyLabel(ceilDiv(BigInt(micro), 100n) * 100n, 4);

// ---- the API --------------------------------------------------------------------------------

// `refusal` is the gateway's own word for why (header x-oonacode-refusal): media_busy, media_unavailable …
// A refusal is shown to the user and may quote what we sent; an address in it is nobody's business.
export class MediaError extends Error {
  constructor(bucket, message, { status = null, refusal = null } = {}) {
    super(String(message).replace(/https?:\/\/\S+/gi, '(address)'));
    this.name = 'MediaError';
    this.bucket = bucket;
    this.status = status;
    this.refusal = refusal;
  }
}

// fetch() for an answer that takes minutes. Node's own gives up when nothing has come within 300 seconds,
// whatever the caller allows, and our own Qwen took 252 for one change: a picture that was made and not
// waited for is paid for and lost. This one waits until `signal` says stop. It answers as fetch does: a
// Response, or an error with the reason in `cause`.
export function patientFetch(url, { method = 'GET', headers = {}, body, signal } = {}) {
  return new Promise((resolve, reject) => {
    const failed = (cause) => reject(Object.assign(new TypeError('fetch failed'), { cause }));
    const to = new URL(url);
    const req = (to.protocol === 'http:' ? http : https).request(to, { method, headers, signal, agent: false }, (res) => {
      const got = [];
      res.on('data', (piece) => got.push(piece));
      res.on('error', failed);
      res.on('end', () => {
        try {
          const h = new Headers();
          for (const [k, v] of Object.entries(res.headers)) for (const one of [v].flat()) h.append(k, one);
          resolve(new Response([204, 205, 304].includes(res.statusCode) ? null : Buffer.concat(got), { status: res.statusCode, headers: h }));
        } catch (e) { failed(e); }
      });
    });
    // The line is silent while the picture is drawn; this keeps the routers on the way from forgetting it.
    req.on('socket', (s) => s.setKeepAlive(true, 30_000));
    req.on('error', failed);
    req.end(body);
  });
}

export class MediaClient {
  #key;

  constructor(baseUrl, apiKey, { fetchImpl = null } = {}) {
    this.base = baseUrl.replace(/\/+$/, '');
    this.#key = apiKey;
    this.fetchImpl = fetchImpl ?? fetch;
    this.slowFetch = fetchImpl ?? patientFetch;
  }

  // One exchange, classified the way every other gateway call here is: a JSON answer or a
  // MediaError carrying its bucket. A connection that never opened did not run; anything lost
  // after the request left is UNKNOWN -- a picture may have been made and charged.
  async #call(method, path, body, timeoutMs, send = this.fetchImpl) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    const form = body instanceof FormData;                 // says its own type, with the boundary in it
    let res;
    try {
      res = await send(`${this.base}${path}`, {
        method,
        headers: { 'x-api-key': this.#key, accept: 'application/json', ...(form ? {} : { 'content-type': 'application/json' }) },
        body: body === null ? undefined : form ? body : JSON.stringify(body),
        signal: ctrl.signal,
      });
    } catch (e) {
      const code = e?.cause?.code ?? '';
      if (!ctrl.signal.aborted && /ECONNREFUSED|ENOTFOUND|EAI_AGAIN/.test(code)) {
        throw new MediaError(Bucket.PERMANENT, `could not connect: ${code}`);
      }
      throw new MediaError(Bucket.UNKNOWN, ctrl.signal.aborted ? `no answer within ${Math.round(timeoutMs / 1000)} s` : `the request failed: ${e?.cause?.message || e.message}`);
    } finally {
      clearTimeout(t);
    }
    const ct = res.headers.get('content-type') || '';
    let json = null;
    if (ct.includes('application/json')) { try { json = await res.json(); } catch { /* unreadable */ } }
    const bucket = classify(res.status, json, { hadJsonContentType: json !== null });
    if (bucket !== Bucket.OK) {
      const msg = json?.error?.message ?? `HTTP ${res.status}`;
      throw new MediaError(bucket, String(msg).slice(0, 300), { status: res.status, refusal: res.headers.get('x-oonacode-refusal') });
    }
    if (!json || typeof json !== 'object') throw new MediaError(Bucket.UNKNOWN, `HTTP ${res.status} with an unreadable body`, { status: res.status });
    return json;
  }

  // Every model this key can call, media included, with prices and limits.
  async listModels() {
    const j = await this.#call('GET', '/v1/models', null, 30000);
    return Array.isArray(j.data) ? j.data : [];
  }

  // One picture. Measured at 13-114 s, and 252 s for an edit on our own Qwen; the wait allows for a
  // slow provider. `params` is the shape as this model takes it (shapeParams).
  async generateImage({ model, prompt, params = {}, images = [] }) {
    const body = { model, prompt, n: 1, ...params };
    if (images.length) body.image = images;
    return this.#call('POST', '/v1/images/generations', body, 480000, this.slowFetch);
  }

  async createVideo({ model, prompt, image = null, resolution, duration, ratio = null }) {
    const body = { model, resolution, duration };
    if (prompt) body.prompt = prompt;
    if (image) body.image = image;
    if (ratio) body.ratio = ratio;
    return this.#call('POST', '/v1/videos', body, 60000);
  }

  // Change a clip ('edit') or add seconds at its end ('extend'). `video` is an https link to an .mp4, or
  // the clip itself as a data URI while it is small: the gateway answers 500 for one of 3.7 MB (measured
  // 2026-12-23), so a bigger one goes as a link (sourceClip in lib/jobs.mjs). An edit keeps the clip's own length, shape and
  // size: sending any of them is refused.
  async changeVideo({ model, mode, prompt, video, duration = null }) {
    const body = { model, mode, prompt, video };
    if (mode === 'extend' && duration) body.duration = duration;
    return this.#call('POST', '/v1/videos', body, 120000);
  }

  async getVideo(id) {
    return this.#call('GET', `/v1/videos/${encodeURIComponent(id)}`, null, 30000);
  }

  // What is said in a recording: { text, seconds }, `seconds` as the service counted them or null.
  async transcribe({ bytes, name, type }) {
    const form = new FormData();
    form.append('model', SPEECH_MODEL);
    form.append('response_format', 'json');
    form.append('file', new Blob([bytes], { type }), name);
    const j = await this.#call('POST', '/v1/audio/transcriptions', form, 60000);
    const seconds = Number(j.usage?.seconds);
    return { text: typeof j.text === 'string' ? j.text.trim() : '', seconds: seconds > 0 ? seconds : null };
  }

  // The result itself, from the provider's short-lived URL.
  async download(url, { maxBytes = 50 * 1024 * 1024 } = {}) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 120000);
    try {
      const res = await this.fetchImpl(url, { signal: ctrl.signal });
      if (!res.ok) throw new Error(`download HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > maxBytes) throw new Error(`${buf.length} bytes, over the limit`);
      return buf;
    } finally {
      clearTimeout(t);
    }
  }
}
