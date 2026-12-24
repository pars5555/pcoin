#!/usr/bin/env node
// The Telegram-facing process: an AI assistant that also makes pictures and videos.
//
// The user talks to a chat model of their choice (🧠 AI models): one is free, the others are paid by
// use (runChat; the arithmetic is lib/chat-models.mjs). What they say is written down first (lib/voice.mjs),
// and messages that belong together get one answer (lib/gather.mjs). Whoever answers (lib/studio.mjs) can propose ONE
// picture or video as a card with its price, and the user's ✅ on that card is the only thing that pays
// for it (lib/jobs.mjs); the builder makes it (lib/media.mjs). Every chat is saved (lib/chats.mjs). What
// is on offer, and the margin, are the admin's choice (lib/settings.mjs, admin.pc.am → PcoinAiBot).
//
// It never touches the explorer and never reads the rate oracle for crediting -- that is the
// watcher's job, in its own process. It does read the rate to RENDER the deposit screen, because
// a screen quoting a config constant while the watcher credits at the oracle is the pc.am 1/15th
// incident reproduced per-user.
//
// LONG POLLING, NOT A WEBHOOK. ufw is active on this host and long polling opens nothing --
// outbound HTTPS only, no firewall change at all. It also survives a Caddy reload, a cert renewal
// and an IP change.

import { createHash } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { loadConfig } from './lib/config.mjs';
import { log, errFields, installCrashHandlers, chatTag } from './lib/log.mjs';
import { openDb, assertSchema, pendingMigrations, kvGetJson, kvSetJson } from './lib/db.mjs';
import { nowSec } from './lib/time.mjs';
import { TelegramClient, escapeHtml, plainText, splitMessage } from './lib/telegram.mjs';
import { readRate } from './lib/rate.mjs';
import { allocateAddress, poolStats, PoolEmpty } from './lib/pool.mjs';
import { creditedUsdLast30Days, REBATE, configureRebate } from './lib/deposits.mjs';
import { rebatePromo } from './lib/promo.mjs';
import { microUsdToString, trimZeros, usdToPcnString, satsToPcnString, parseScaled } from './lib/money.mjs';
import { OonaCodeClient } from './lib/oonacode.mjs';
import { reserve, settle, release, ageOutReservations, InsufficientFunds } from './lib/billing.mjs';
import { WpcnService, WPCN_CONTRACT, isTxHash, STATE as WSTATE, NEEDS_PERSON, FINAL_STATES, recordCheck, noteCheck, dueChecks, giveUpChecks } from './lib/wpcn.mjs';
import { tagText, tagExample, tagOfChat, tagsUsed } from './lib/wpcn-tags.mjs';
import { alertReviews, settleReviews, reviewsWaiting } from './lib/wpcn-review.mjs';
import { startAdminApi } from './lib/admin-api.mjs';
import QRCode from 'qrcode';
import { MEDIA_MODELS, MediaClient, mediaOffer, priceFor, usdToMicro, moneyLabel, priceLabel, videoDurations, maxInputs, mp4Seconds, clipModes, wholeSeconds } from './lib/media.mjs';
import { getSettings, saveSettings, settingsProblems, mediaChoices, mergeSettingsInput, orderedChatModels, settingsFor, DEFAULT_SETTINGS, DEFAULT_PAY_SUPPORT } from './lib/settings.mjs';
import {
  quoteSpec, createProposal, sendCard, setCardStatus, cancelProposal, expireCards, beginJob, refusalText,
  runImageJob, startVideoJob, pollVideos, redeliverSweep, sendOriginal, recoverAfterRestart,
  runningReservationIds, againSpec, sniffMime, sweepResults,
} from './lib/jobs.mjs';
import { clipLinks } from './lib/clip-links.mjs';
import {
  extractChatModels, paidChoices, freeModelName, modelName, seesPictures, answerBudget, usageMicro, typicalMicro, smallMoney,
  MAX_ANSWER_TOKENS, FREE_ANSWER_TOKENS,
} from './lib/chat-models.mjs';
import { currentChat, appendHistory, loadHistory, noteFor, newChat, listChats, openChat, deleteChat, forgetUser, quoted } from './lib/chats.mjs';
import {
  chatTurn, chatGate, testChatModel, priceLines, priceFacts, buildRequest, picturesToSee, validateProposal, ownItem, idsIn, DEFAULT_CHAT_PROMPT, readable, screenCode, screenIn,
} from './lib/studio.mjs';
import { recordingOf, listen, speechHealth, VOICE_MAX_MINUTES, VOICE_MAX_MB } from './lib/voice.mjs';
import { EXAMPLES, GO_ON } from './lib/examples.mjs';
import { gatherer } from './lib/gather.mjs';
import {
  packages as starsPackages, packageButtonText, sendStarsInvoice, checkPreCheckout, creditStarsPayment,
  expireInvoices, refundStarsPayment, starsReport, RefundRefused, notifyStarsPaid, unnotifiedPayments,
} from './lib/stars.mjs';
import { readStarTransactions, compareStarsBooks, nextBooksState } from './lib/stars-books.mjs';
import { mdToHtml, longCode } from './lib/markdown.mjs';
import { DraftStream } from './lib/drafts.mjs';
import { takePaymentUpdate, parkedCount, parkedChargeIds, retryParked } from './lib/updates.mjs';
import { turnQueue, limiter } from './lib/turns.mjs';
import { claimMessage, startTurn, finishTurn, recoverTurns } from './lib/inbox.mjs';
import { gracefulStop, installShutdown, DRAIN_TIMEOUT_MS } from './lib/shutdown.mjs';
import { botHeartbeat } from './lib/heartbeat.mjs';
import { failedOrders } from './lib/failures.mjs';
import { t, langOf, LANGS, LANG_CODES, detectLang, learnLang, isLang, everyLabel, whenLabel } from './lib/i18n.mjs';
import { openAccount, parseInvite, inviteLink, inviteStats, payInviteReward, giftsToday, giftLeft, usdToMicro as dollarsToMicro } from './lib/rewards.mjs';

const cfg = loadConfig();
installCrashHandlers();

// The P3 rebate's switch, read from the same config keys watch.mjs reads. The watcher PAYS the
// rebate; the bot only ADVERTISES it ("pay with PCN, get 10% back"), and must advertise exactly
// what the watcher will pay -- so it reads the same keys, never a copy of the numbers. Without
// this the bot saw the env-only defaults (off) and the line would never show.
configureRebate({
  ppm: cfg.strOr('REBATE_PPM', null),
  capSat: cfg.strOr('REBATE_CAP_SAT', null),
  from: cfg.strOr('REBATE_FROM', null),
});
// The line, or null while the rebate would pay nothing (lib/promo.mjs says which cases).
function promoLine(L) {
  const p = rebatePromo(REBATE, nowSec());
  return p ? t(L, p.key, p.vars) : null;
}

// What the chat agent may say about THIS bot, built from the live settings each turn. Before this
// its instructions forbade every question that was not a picture or a video, so "how do I top up?"
// or "what is the 10% back?" got "I only make pictures and videos". `s` are the user's own settings
// (settingsFor); the buttons are named as they stand on this user's screen. Sent with every message, and on a
// paid model the user pays for it: keep it short.
function botFacts(s, L = 'en') {
  const catalog = chatCatalog();
  const offer = currentOffer();
  const m = marginE6();
  const b = buttonNames(L);
  const paid = paidChoices(catalog, s).map((p) => `${p.name} about ${smallMoney(typicalMicro(p.price, m))}`);
  const drawers = pictureRows(offer, m).map((r) => `${r.name} (${r.price} a picture${r.edit ? `, ${r.edit} to change one` : ''})`);
  const on = priceFacts(offer, s, m);
  const examples = [on.picture ? b.picture : null, on.video ? b.video : null].filter(Boolean).join(' or ');
  const under = [offer[s.videoModel]?.i2v ? `${b.animate} under a picture` : null, on.change ? `${b.longer} under a video` : null, `${b.again} and ${b.original} under both (24 hours)`];
  const facts = [
    `Buttons under the text field: ${QUICK_ROWS.flat().map((k) => t(L, `kb.${k}`)).join(' | ')}. The same as commands: /picture /video /new /chats /models /balance /topup /help. `
      + 'And /prices shows the whole price list, /invite gives a personal invite link, /language changes the language of the menus.',
    `A picture or video begins when the user writes or says what they want, sends a photo to be changed${examples ? `, or taps an example under ${examples}` : ''}. `
      + `Buttons under a finished one: ${under.filter(Boolean).join(', ')}.`,
    `Voice messages of up to ${VOICE_MAX_MINUTES} minutes are understood, free of charge. Every answer comes in writing, never as a voice message. A long piece of code arrives as a file. PDF and other files cannot be opened.`,
    `Who answers in the chat: ${freeModelName(catalog, s)} is free.`
      + (paid.length ? ` Under ${b.models} or /models the user can choose a stronger model, paid by use. What a typical message costs: ${paid.join(', ')}. A long text or a long chat costs more, and every paid answer shows its price.` : ''),
    drawers.length ? `Who makes the pictures: ${drawers.join(', ')} — the user chooses under /models too; now it is ${MEDIA_MODELS[s.pictureModel]?.name ?? s.pictureModel}.` : null,
    `Every chat is saved. ${b.chats} goes back to one of the last ${CHATS_SHOWN}, ${b.newchat} starts another. Pictures and videos keep their numbers in every chat.`,
    `Top up with ${[s.starsEnabled ? 'Telegram Stars (credited at once)' : null, 'PCN (credited after '
      + MIN_CONF + ' confirmations, about 30 minutes; freshly mined coins after 100)', WPCN_ENABLED ? "wPCN on BNB Smart Chain (about a minute; the amount must end in the user's own code, shown on the wPCN screen of /topup)" : null]
      .filter(Boolean).join(', ')}.`,
    'What costs money: a picture or a video, only when the user presses ✅ on its card; and each answer of a paid chat model. Answers of the free model cost nothing, and an answer that does not come is not charged.',
  ].filter(Boolean);
  const promo = promoLine('en');
  if (promo) facts.push(promo.replace(/<[^>]+>/g, '').replace(/^\W+/u, ''));
  if (s.giftEnabled && Number(s.giftUsd) > 0) facts.push(`A NEW account gets a one-time welcome gift of $${Number(s.giftUsd)} (while the day's gift budget lasts).`);
  if (s.invitesEnabled && Number(s.inviteRewardUsd) > 0) {
    facts.push(`Invites: share the /invite link. ${Number(s.inviteMinTopupUsd) > 0
      ? `When an invited NEW user tops up at least $${Number(s.inviteMinTopupUsd)} and after that a video of theirs is delivered (one made before the top-up does not count)`
      : "When an invited NEW user's first video is delivered"}, the inviter gets $${Number(s.inviteRewardUsd)} on their balance.`);
  }
  facts.push("Saved under the user's Telegram ID, without their name: their chats, what pictures and videos were asked for, balance and payments. "
    + 'What they write or send goes to the AI service that answers, which is not told who they are. The people who run the bot can read a chat when something has to be checked.');
  facts.push('Anything about a payment problem: send a message starting with SUPPORT and it goes to the people who run the bot.');
  return facts;
}

const DB_PATH = cfg.str('DB_PATH');
const db = openDb(DB_PATH);
if (pendingMigrations(db).length) {
  log.error('refusing to start: pending migrations');
  process.exit(1);
}
assertSchema(db);

const kvStore = { getJson: (k) => kvGetJson(db, k), setJson: (k, v) => kvSetJson(db, k, v) };

const tg = new TelegramClient(cfg.str('TELEGRAM_TOKEN'));
// The chat agent's client: plain /v1/messages on the API key, NOT the agentic API.
const oona = new OonaCodeClient(
  cfg.strOr('OONACODE_BASE', 'https://api.oonacode.oonak.ai'),
  cfg.str('OONACODE_KEY'),
  {
    // Nothing arrives until the whole answer is written, and a strong model's long one takes minutes.
    idleTimeoutMs: cfg.int('UPSTREAM_IDLE_TIMEOUT_MS', 240000),
    connectTimeoutMs: cfg.int('UPSTREAM_CONNECT_TIMEOUT_MS', 10000),
    maxConcurrent: cfg.int('MAX_CONCURRENT_UPSTREAM', 4),
  }
);
// The builder's client: the same key, which is the kind OonaCode serves its media models to.
const media = new MediaClient(cfg.strOr('OONACODE_BASE', 'https://api.oonacode.oonak.ai'), cfg.str('OONACODE_KEY'));

// EVERY STUDIO KNOB IS THE ADMIN'S (admin.pc.am → PcoinAiBot), read fresh on each use. The margin
// lived in pcnaibot.conf before; that value is now only the default until the admin sets one.
const SETTINGS_BASE = { margin: cfg.num('MARGIN', DEFAULT_SETTINGS.margin) };
const settings = () => getSettings(db, SETTINGS_BASE);
const marginE6 = () => parseScaled(String(settings().margin), 6);
const ALLOWED_CHATS = new Set(cfg.intList('ALLOWLIST_CHAT_IDS'));
const ADMIN_CHATS = new Set(cfg.intList('ADMIN_CHAT_IDS'));
// OPEN_TO_ALL=1 answers everybody; ALLOWLIST_CHAT_IDS then no longer gates.
// Kept separate from the list so an empty list still means "nobody".
const OPEN_TO_ALL = cfg.bool('OPEN_TO_ALL', false);
const mayUse = (chatId) => OPEN_TO_ALL || ALLOWED_CHATS.has(chatId) || ADMIN_CHATS.has(chatId);
const MIN_CONF = cfg.int('MIN_CONF', 3);
const PUBLISHED_MIN_USD = cfg.num('PUBLISHED_MIN_USD', 5);
const CAP_USER_MICRO = BigInt(Math.round(cfg.num('CAP_30D_USD_PER_USER', 2000) * 1e6));
const RL_FLOOR = cfg.int('RATELIMIT_REMAINING_FLOOR', 30);
const REGISTRY_MAX_AGE = cfg.int('REGISTRY_MAX_AGE_SECONDS', 21600);
const WPCN_ENABLED = cfg.bool('WPCN_ENABLED', false);
const EXPLORER_PUBLIC = cfg.strOr('EXPLORER_URL', 'https://explorer.pc.am');
// `users.model` is NOT NULL and no longer means anything: the admin picks the models.
const USERS_MODEL_PLACEHOLDER = 'studio';

const wpcn = new WpcnService(db, {
  token: cfg.strOr('WPCN_PAY_TOKEN', null),
  endpoint: cfg.strOr('WPCN_PAY_URL', 'https://wpcnpay.pc.am'),
  enabled: WPCN_ENABLED && !!cfg.strOr('WPCN_PAY_TOKEN', null),
});

// A global ceiling on work being handled at once: this many messages are read at a time, and as many answers
// written (enqueueChat). Not about money -- about not letting a burst of users open an unbounded number of
// upstream calls against a gateway that shares a box, nor fill our memory with their photos.
const MAX_CONCURRENT_TURNS = cfg.int('MAX_CONCURRENT_TURNS', 8);
// Messages queued for a slot. Only a flood reaches it; then the loop holds as it used to.
const MAX_WAITING_TURNS = 500;
// Work in flight. THE POLL LOOP MUST NOT AWAIT A TURN, NOR A FREE SLOT (lib/turns.mjs): a picture
// takes up to a minute, and a Stars pre-checkout behind it has 10 seconds.
const turns = turnQueue(MAX_CONCURRENT_TURNS);
const inFlightTurns = turns.running;
const track = (p) => turns.track(p);
// Pictures that came without an address of their own are kept here for a day (lib/jobs.mjs). null = the
// folder cannot be made: they are then sent once, from memory.
const RESULTS_DIR = (() => {
  const dir = join(dirname(DB_PATH), 'results');
  try { mkdirSync(dir, { recursive: true, mode: 0o700 }); return dir; } catch (e) {
    log.error('the folder for results could not be made; original files of our own picture model are not kept', errFields(e));
    return null;
  }
})();
// Short-lived links by which the video service fetches a clip that is too big to send (lib/clip-links.mjs).
const CLIP_LINK_BASE = cfg.strOr('CLIP_LINK_BASE', null);
const CLIP_LINK_PORT = cfg.int('CLIP_LINK_PORT', 0);
const links = CLIP_LINK_BASE && CLIP_LINK_PORT ? clipLinks({ base: CLIP_LINK_BASE, port: CLIP_LINK_PORT }) : null;
// Set by a shutdown signal (lib/shutdown.mjs): the poll loop takes no more updates. Every timer is
// kept here so the shutdown can stop them all.
let stopping = false;
const timers = [];
const every = (fn, ms) => { timers.push(setInterval(fn, ms)); };
const later = (fn, ms) => { timers.push(setTimeout(fn, ms)); };
// The last heartbeat's fields, rewritten by the shutdown.
let lastBeat = null;
// Telegram's Stars books against ours (lib/stars-books.mjs), hourly; carried in the heartbeat.
let starsBooks = null;

// draft_id MUST be non-zero, and stable for the life of one answer. The update_id is unique.
function draftIdFor(updateId) {
  const n = Number(updateId) | 0;
  return n === 0 ? 1 : Math.abs(n);
}

// ---------------------------------------------------------------------------
// What is on sale: OonaCode's live list of media models. A failed read keeps the last good one;
// one older than REGISTRY_MAX_AGE sells nothing -- an unknown price does not bill.
// ---------------------------------------------------------------------------
// The chat models come in the same list and are kept beside them, prices included: a paid answer is
// charged from this. Two keys, so the media half keeps the shape it had.
function keepListing(all) {
  if (!all.length) throw new Error('an empty model list');
  kvSetJson(db, 'media:listing', { at: nowSec(), entries: all.filter((m) => m.modality === 'image' || m.modality === 'video') });
  kvSetJson(db, 'chat:models', { at: nowSec(), models: extractChatModels(all) });
}
const keptChat = () => {
  const c = kvGetJson(db, 'chat:models');
  return Array.isArray(c?.models) ? c : { at: 0, models: [] };
};
// The chat models with a price that still counts. Too old = none: an unknown price does not bill.
const chatCatalog = () => { const c = keptChat(); return nowSec() - c.at > REGISTRY_MAX_AGE ? [] : c.models; };

// For the admin pages: the chat models now, and where the list came from.
async function fetchLiveChatModels({ fresh = true } = {}) {
  let error = null;
  let live = false;
  if (fresh || !keptChat().models.length) {
    try {
      keepListing(await media.listModels());
      live = true;
    } catch (e) {
      error = String(e?.message ?? e).slice(0, 200);
      log.warn('could not fetch live OonaCode /v1/models for admin', errFields(e));
    }
  }
  const { at, models } = keptChat();
  return {
    ok: error === null, source: live ? 'live' : models.length ? 'cached' : 'none',
    fetchedAt: at ? new Date(at * 1000).toISOString() : null, error, models,
  };
}

async function refreshMedia() {
  try {
    keepListing(await media.listModels());
    log.info('models refreshed', { media: Object.keys(currentOffer()).join(',') || '(none)', chat: keptChat().models.length });
  } catch (e) {
    log.warn('could not list the models; keeping the previous list', errFields(e));
  }
}
function currentOffer() {
  const l = kvGetJson(db, 'media:listing');
  if (!l || nowSec() - l.at > REGISTRY_MAX_AGE) return {};
  return mediaOffer(l.entries);
}

// Asked when a person uses the bot, never on a timer (owner, 2026-10-01: "it doesnt need at all to
// ping. when user will tap on models list then it should get the list and show"). It used to read
// OonaCode's model list every REGISTRY_REFRESH_SECONDS (10 minutes) whether anyone was here or
// not. Now the list kept in the DB is read again only when a message or a tap arrives and the kept
// one is older than MEDIA_FRESH_SECONDS; a slow answer never holds the tap up — past
// MEDIA_FRESH_WAIT_MS the kept list is used and the read finishes behind it.
const MEDIA_FRESH = cfg.int('MEDIA_FRESH_SECONDS', 300);
const MEDIA_FRESH_WAIT_MS = cfg.int('MEDIA_FRESH_WAIT_MS', 4000);
let mediaInFlight = null;
let mediaWaitedFor = null;
async function mediaFreshEnough() {
  const l = kvGetJson(db, 'media:listing');
  if (l && nowSec() - l.at <= MEDIA_FRESH && kvGetJson(db, 'chat:models')) return;
  mediaInFlight ??= refreshMedia().finally(() => { mediaInFlight = null; });
  // One message waits for it. Each photo of an album waiting anew would arrive too late for the others.
  if (mediaWaitedFor === mediaInFlight) return;
  mediaWaitedFor = mediaInFlight;
  let timer;
  const waited = new Promise((resolve) => { timer = setTimeout(resolve, MEDIA_FRESH_WAIT_MS); });
  try {
    await Promise.race([mediaInFlight, waited]);
  } finally {
    clearTimeout(timer);
  }
}

// The chat model's last health check (a tool call it must make), for /stats, the logs and the
// heartbeat. `since` is when it began to fail: heartbeat-check.sh alerts once that is a while ago.
let chatHealth = { model: null, ok: null, why: 'not checked yet', at: 0 };
function scheduleChatRecheck() {
  // Re-check soon rather than tomorrow. Seen 2026-09-27 12:49: a restart landed in a minute-long
  // provider maintenance window ("503 overloaded_error"), and /stats would have said FAILING for
  // the next 24 hours while chats worked. One pending retry at a time.
  if (!chatRecheck) {
    chatRecheck = setTimeout(() => {
      chatRecheck = null;
      checkChatModel().catch((e) => log.error('chat model check failed', errFields(e)));
    }, 10 * 60 * 1000);
    chatRecheck.unref?.();
  }
}
async function checkChatModel() {
  const s = settings();
  const chain = orderedChatModels(s);
  const model = chain[0] || s.chatModel;
  const r = await testChatModel(oona, model);
  if (r.ok) {
    chatHealth = { model, ok: true, why: null, at: nowSec() };
    log.info('chat model answers with a tool call', { model });
    return;
  }
  // The primary is down. Walk configured fallbacks in priority order -- if one answers, the studio
  // can still propose cards, so report that honestly and keep re-checking.
  for (const fb of chain.slice(1)) {
    const rf = await testChatModel(oona, fb);
    if (rf.ok) {
      chatHealth = { model, ok: true, why: `primary failed (${r.why ?? '?'}); fallback ${fb} answers`, at: nowSec() };
      log.warn('chat model failing; configured fallback answers', { model, fallback: fb, why: r.why ?? null });
      scheduleChatRecheck();
      return;
    }
  }
  chatHealth = { model, ok: false, why: r.why ?? null, at: nowSec(), since: chatHealth.ok === false ? chatHealth.since : nowSec() };
  log.error('CHAT MODEL CHECK FAILED -- the studio cannot propose anything', { model, why: r.why ?? null });
  scheduleChatRecheck();
}
let chatRecheck = null;

const note = noteFor(db);
const jobDeps = () => ({
  db, tg, media, marginE6: marginE6(), note, onDelivered: afterDelivery, alert: alertAdmins, resultsDir: RESULTS_DIR, clipLinks: links, resultRows: nextRows,
});

// Tell the admins what a person must know. True once it reached one of them, or may have: whoever
// has to be told exactly once writes that down, and asks again while this says false.
async function alertAdmins(html) {
  const sent = await Promise.all([...ADMIN_CHATS].map((a) => tg.sendMessage(a, html).catch(() => ({ ok: false }))));
  return sent.some((r) => r.ok || r.unknown);
}

// The bot's @username, for invite links (read from getMe at start).
let BOT_USERNAME = null;

// ---------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------

// Find or create the user. Creating one is the ONLY moment the welcome gift is given and an invite
// recorded (lib/rewards.mjs), and it is when the language is first read from Telegram. A user from
// before languages existed gets theirs from Telegram on their next message.
function account(chatId, from = null, invitedBy = null) {
  const existing = db.prepare('SELECT * FROM users WHERE chat_id = ?').get(chatId);
  if (existing) {
    if (!isLang(existing.lang) && from) {
      const lang = detectLang(from.language_code);
      db.prepare('UPDATE users SET lang = ? WHERE chat_id = ? AND lang IS NULL').run(lang, chatId);
      existing.lang = lang;
    }
    return { user: existing, created: false, giftMicro: 0n, invite: null };
  }
  const s = settings();
  const open = mayUse(chatId);
  const r = openAccount(db, {
    chatId, model: USERS_MODEL_PLACEHOLDER, lang: detectLang(from?.language_code),
    giftMicro: open && s.giftEnabled ? dollarsToMicro(s.giftUsd) : 0n,
    giftCapMicro: dollarsToMicro(s.giftDailyCapUsd),
    invitedBy: open && s.invitesEnabled ? invitedBy : null,
  });
  if (r.created) {
    log.info('new user', { chat: chatTag(chatId), lang: r.user.lang, gift: Number(r.giftMicro), capped: r.capped, invite: r.invite ?? '-' });
  }
  if (r.capped) giftCapReached(s);
  return r;
}

// The daily cap on welcome gifts was reached: the admins hear it once that UTC day.
function giftCapReached(s) {
  const day = new Date().toISOString().slice(0, 10);
  if (kvGetJson(db, `gift:capped:${day}`)) return;
  kvSetJson(db, `gift:capped:${day}`, { at: nowSec() });
  log.warn('welcome gift daily cap reached; new accounts get no gift until UTC midnight', { capUsd: s.giftDailyCapUsd });
  for (const a of ADMIN_CHATS) {
    tg.sendMessage(a, `🎁 Today's welcome gifts reached the $${escapeHtml(String(s.giftDailyCapUsd))} cap. New accounts get no gift until 00:00 UTC. Change it on admin.pc.am → PcoinAiBot → Gifts &amp; invites.`)
      .catch(() => undefined);
  }
}
const ensureUser = (chatId, from = null) => account(chatId, from).user;
const langOfUser = (u) => (isLang(u?.lang) ? u.lang : 'en');

// A delivered result (lib/jobs.mjs deliverItem). A VIDEO may pay the person who invited its maker:
// once, and only after the maker has topped up (lib/rewards.mjs). The inviter is told in their own
// language.
async function afterDelivery(it) {
  if (it.kind !== 'video') return;
  const s = settings();
  const r = payInviteReward(db, {
    referredId: it.chat_id, itemId: it.id, enabled: s.invitesEnabled,
    rewardMicro: dollarsToMicro(s.inviteRewardUsd), minTopupMicro: dollarsToMicro(s.inviteMinTopupUsd),
  });
  if (!r.paid) {
    if (r.why !== 'none' && r.why !== 'off') log.info('invite reward not paid', { chat: chatTag(it.chat_id), why: r.why });
    return;
  }
  log.info('invite reward paid', { inviter: chatTag(r.referrerId), invited: chatTag(it.chat_id), micro: Number(r.micro), item: it.id });
  const L = langOf(db, r.referrerId);
  await tg.sendMessage(r.referrerId, t(L, 'invite.earned_msg', { reward: dollars(Number(r.micro) / 1e6), balance: balanceLabel(r.balance) }))
    .catch((e) => log.warn('invite reward notice failed', errFields(e)));
}

// ---------------------------------------------------------------------------
// Screens -- every text is in lib/locales, in the user's language.
// ---------------------------------------------------------------------------
const NEWLINE = String.fromCharCode(10);

// A settings amount ($3, $2.50) as people write it.
const dollars = (usd) => (Number.isInteger(Number(usd)) ? `$${Number(usd)}` : `$${Number(usd).toFixed(2)}`);

// THE MENU: a keyboard that stays under the composer. Telegram sends a tapped button's text as a
// message, so `quickAction` turns those texts back into screens before anything reaches the agent
// -- in ANY language, because a keyboard drawn before a language change stays on screen.
const QUICK_ROWS = [['picture', 'video'], ['clear', 'chats'], ['models', 'balance'], ['topup', 'help']];
// The last two were on the keyboard until 2026-12-24, and one that was drawn before still is on its screen.
const QUICK_KEYS = [...QUICK_ROWS.flat(), 'invite', 'language'];
const QUICK_BY_LABEL = new Map(QUICK_KEYS.flatMap((k) => [...everyLabel(`kb.${k}`)].map((label) => [label, k])));
// The four labels of the keyboard before 2026-09-26 (English only).
for (const [label, k] of [['💳 Balance', 'balance'], ['➕ Top up', 'topup'], ['🆕 New chat', 'clear'], ['❓ How it works', 'help']]) QUICK_BY_LABEL.set(label, k);
const quickKeyboard = (L) => ({
  keyboard: QUICK_ROWS.map((row) => row.map((k) => ({ text: t(L, `kb.${k}`) }))),
  resize_keyboard: true,
  is_persistent: true,
});
function quickAction(text) {
  // The keyboard before 2026-09-26 had a "🧠 Model: …" button, and it stays on users' screens until
  // replaced. It chose the model then, and does again.
  if (/^(🧠|🎨|🎬) Model:/u.test(text)) return 'models';
  return QUICK_BY_LABEL.get(text) ?? null;
}
const pricesButton = (L) => ({ text: t(L, 'btn.prices'), callback_data: 'nav:prices' });
const backKeyboard = (L) => ({ inline_keyboard: [[{ text: t(L, 'btn.menu'), callback_data: 'nav:start' }]] });

const balanceLabel = (micro) => `$${escapeHtml(trimZeros(microUsdToString(micro, 4)))}`;

// Button names used inside sentences, in the sentence's language.
const buttonNames = (L) => ({
  make: t(L, 'btn.make'), cancel: t(L, 'btn.cancel'), again: t(L, 'btn.again'), original: t(L, 'btn.original'),
  topup: t(L, 'kb.topup'), help: t(L, 'kb.help'), newchat: t(L, 'kb.clear'), language: t(L, 'kb.language'),
  models: t(L, 'kb.models'), chats: t(L, 'kb.chats'), picture: t(L, 'kb.picture'), video: t(L, 'kb.video'),
  animate: t(L, 'btn.animate'), longer: t(L, 'btn.longer'),
});
// `s` are the user's own settings (settingsFor): the prices are those of the model that draws for them.
const pricesNow = (L, s) => escapeHtml(priceLines(currentOffer(), s, marginE6(), L).join(t(L, 'price.sep')));
// The model that changes clips, while it is on sale: its limits, else null.
const clipEditor = (s, offer = currentOffer()) => (offer[s.videoEditModel]?.info.kind === 'video-edit' ? offer[s.videoEditModel].info : null);

// What a user reads first (/start) and in full (/help): what the bot answers and makes, who answers and
// what that costs, how to change a photo, a picture or a clip, and how paying works. Prices, models,
// video length and resolution are read live, so the text stays true when the admin changes them. `fresh` is the
// account just opened by this very message: its gift and invite are said once, here.
function startScreen(u, fresh = null) {
  const L = langOfUser(u);
  const offer = currentOffer();
  const s = settingsFor(u, offer, settings());
  const catalog = chatCatalog();
  const names = buttonNames(L);
  const { picture, video } = priceFacts(offer, s, marginE6());
  const lines = [t(L, 'start.title')];
  if (fresh?.giftMicro > 0n) lines.push('', t(L, 'start.gift', { amount: dollars(Number(fresh.giftMicro) / 1e6) }));
  if (fresh?.capped) lines.push('', t(L, 'start.gift_none'));
  if (fresh?.invite === 'recorded') lines.push(t(L, 'start.invited'));
  lines.push('', t(L, 'start.chat'), t(L, 'start.pictures'), t(L, 'start.videos'));
  if (paidChoices(catalog, s).length) lines.push(t(L, 'start.models', { free: escapeHtml(freeModelName(catalog, s)), ...names }));
  // {picture} and {video} are prices here, not the two buttons.
  lines.push('', picture && video
    ? `${t(L, 'start.prices', { ...names, picture: picture.price, seconds: video.seconds, video: video.price })} /prices`
    : t(L, 'start.now', { prices: pricesNow(L, s) }));
  if (invitesRun(s)) lines.push('', t(L, 'start.invite', { reward: dollars(s.inviteRewardUsd) }));
  lines.push('', t(L, 'start.balance', { balance: balanceLabel(u.balance_micro_usd), ...names }));
  return lines.join('\n');
}

function helpScreen(u) {
  const L = langOfUser(u);
  const s = settingsFor(u, currentOffer(), settings());
  const names = buttonNames(L);
  const catalog = chatCatalog();
  const editor = clipEditor(s);
  const lines = [t(L, 'help.title'), '', t(L, 'help.chat_title'), t(L, 'help.chat_1')];
  if (paidChoices(catalog, s).length) lines.push(t(L, 'help.chat_2', { free: escapeHtml(freeModelName(catalog, s)), ...names }));
  lines.push(
    t(L, 'help.chat_3', { n: CHATS_SHOWN, ...names }), t(L, 'help.chat_4'),
    '',
    t(L, 'help.pic_title'), t(L, 'help.pic_1', names), t(L, 'help.pic_2'), t(L, 'help.pic_3', names), t(L, 'help.pic_4', names),
    '',
    t(L, 'help.edit_title'), t(L, 'help.edit_1'), t(L, 'help.edit_2'), t(L, 'help.edit_3'),
    '',
    t(L, 'help.vid_title'),
    t(L, 'help.vid_1', { seconds: escapeHtml(String(s.videoSeconds)), res: escapeHtml(s.videoResolution) }),
    t(L, 'help.vid_2', names),
  );
  if (editor) lines.push(t(L, 'help.vid_3', { edit: editor.editMaxSeconds, extend: editor.extendMaxSeconds, ...names }));
  lines.push(
    t(L, 'help.vid_4'),
    '',
    t(L, 'help.pay_title'), t(L, 'help.pay_1', names), t(L, 'help.pay_2'), t(L, 'help.pay_3'), t(L, 'help.pay_4', names),
    '',
    t(L, 'help.top_title'),
  );
  if (starsPackages(s).length) lines.push(t(L, 'help.top_stars'));
  lines.push(t(L, 'help.top_pcn', { conf: MIN_CONF }));
  if (WPCN_ENABLED) lines.push(t(L, 'help.top_wpcn'));
  if (s.invitesEnabled && s.inviteRewardUsd > 0) {
    lines.push('', t(L, 'help.inv_title'), s.inviteMinTopupUsd > 0
      ? t(L, 'help.inv_1', { reward: dollars(s.inviteRewardUsd), min: dollars(s.inviteMinTopupUsd) })
      : t(L, 'help.inv_1_nomin', { reward: dollars(s.inviteRewardUsd) }));
  }
  lines.push(
    '',
    t(L, 'help.know_title'), t(L, 'help.know_2', names), t(L, 'help.know_3', names), t(L, 'help.know_4'), t(L, 'help.know_5'),
    '',
    `${t(L, 'start.now', { prices: pricesNow(L, s) })} /prices`,
    '',
    `<i>${t(L, 'terms.studio')}</i>`,
  );
  return lines.join('\n');
}

// 🎨 Picture and 🎬 Video: what to write, what it costs, and examples to tap -- for somebody who does not know
// what to ask for. null while that kind is not on sale.
function makeScreen(u, kind) {
  const L = langOfUser(u);
  const offer = currentOffer();
  const s = settingsFor(u, offer, settings());
  if (!priceFacts(offer, s, marginE6())[kind]) return null;
  const [picture, ...video] = priceLines(offer, s, marginE6(), L);
  const prices = escapeHtml((kind === 'picture' ? [picture] : video).join(t(L, 'price.sep')));
  const ask = kind === 'picture' ? t(L, 'make.picture_ask') : t(L, 'make.video_ask');
  const how = kind === 'picture' ? t(L, 'make.picture_how') : t(L, 'make.video_how');
  const examples = Object.keys(EXAMPLES).filter((k) => (EXAMPLES[k].kind === 'video') === (kind === 'video'));
  return {
    asked: `${plainText(ask)} ${plainText(how)}`,
    html: [ask, '', how, '', t(L, 'make.pay', { prices, ...buttonNames(L) }), '', t(L, 'make.examples')].join('\n'),
    keyboard: { inline_keyboard: examples.map((k) => [{ text: t(L, `ex.${k}`), callback_data: `ex:${k}` }]) },
  };
}

// 🤝 Invite friends: the user's own link, what it pays, and how it has gone.
const invitesRun = (s) => s.invitesEnabled && s.inviteRewardUsd > 0 && !!BOT_USERNAME;
// Its button, for the screens about money.
const inviteRow = (L) => (invitesRun(settings()) ? [[{ text: t(L, 'kb.invite'), callback_data: 'nav:invite' }]] : []);
function inviteScreen(chatId, L) {
  const s = settings();
  if (!invitesRun(s)) {
    return { html: t(L, 'invite.off'), keyboard: backKeyboard(L) };
  }
  const link = inviteLink(BOT_USERNAME, chatId);
  const st = inviteStats(db, chatId);
  const reward = dollars(s.inviteRewardUsd);
  const html = [
    t(L, 'invite.title', { reward }),
    '',
    s.inviteMinTopupUsd > 0 ? t(L, 'invite.how', { reward, min: dollars(s.inviteMinTopupUsd) }) : t(L, 'invite.how_nomin', { reward }),
    '',
    t(L, 'invite.link_title'),
    `<code>${escapeHtml(link)}</code>`,
    t(L, 'invite.tap_copy'),
    '',
    t(L, 'invite.stats_title'),
    t(L, 'invite.joined', { n: st.joined }),
    t(L, 'invite.rewarded', { n: st.rewarded }),
    t(L, 'invite.earned', { amount: dollars(Number(st.earnedMicro) / 1e6) }),
    '',
    t(L, 'invite.fine'),
  ].join('\n');
  const shareText = giftLeft(db, s) ? t(L, 'invite.share_text', { gift: dollars(s.giftUsd) }) : t(L, 'invite.share_text_nogift');
  const share = `https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent(shareText)}`;
  return {
    html,
    keyboard: { inline_keyboard: [[{ text: t(L, 'btn.share'), url: share }], [{ text: t(L, 'btn.menu'), callback_data: 'nav:start' }]] },
  };
}

const inPairs = (buttons) => {
  const rows = [];
  for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
  return rows;
};
const ticked = (on, name) => `${on ? '✓ ' : ''}${name}`;

// 🌐 Language: every language, the current one ticked, two to a row. `first`: the question a new user is asked.
const languageKeyboard = (L, first = false) => ({
  inline_keyboard: inPairs(LANG_CODES.map((c) => ({ text: ticked(c === L, `${LANGS[c].flag} ${LANGS[c].name}`), callback_data: `lang:${c}${first ? ':new' : ''}` }))),
});

// ---- 🧠 AI models: who answers, and who draws ----

// The paid models on the menu now. Telegram refuses a whole keyboard over one button whose data is
// longer than 64 bytes, so a model with such a name is not on it.
const menuModels = (s, catalog) => paidChoices(catalog, s).filter((p) => Buffer.byteLength(`mc:${p.id}`) <= 64);
const pickOf = (u, s, catalog) => (u.chat_model ? menuModels(s, catalog).find((p) => p.id === u.chat_model) ?? null : null);
const balanceNow = (chatId) => db.prepare('SELECT balance_micro_usd b FROM users WHERE chat_id = ?').get(chatId)?.b ?? 0;

// Everything the agent is given about a user and what is on sale (lib/studio.mjs buildRequest).
function agentDeps(chatId, { s, offer, catalog, lang }) {
  return {
    db, oona, settings: s, offer, catalog, marginE6: marginE6(), balanceMicro: BigInt(balanceNow(chatId)),
    botFacts: botFacts(s, lang), lang, langName: LANGS[lang].name,
  };
}

// Would the balance pay for an answer of this model in the chat the user is in? The same request and the
// same sum as a real turn, so the screen never says otherwise than the next message.
function canPay(u, pick, ctx) {
  const deps = agentDeps(u.chat_id, ctx);
  const { body } = buildRequest(deps, { chatId: u.chat_id, historyId: currentChat(db, u.chat_id), userContent: '?', models: [pick.id], maxTokens: MAX_ANSWER_TOKENS });
  return answerBudget({ body, price: pick.price, marginE6: deps.marginE6, balanceMicro: deps.balanceMicro }) !== null;
}

// Who answers in the chat and what a message costs, a line each: the free model, then the paid ones.
function chatRows(L, s, catalog) {
  const noPhotos = (name, sees) => (sees ? name : `${name} · ${t(L, 'models.no_photos')}`);
  // Nothing is said about the photos of a free model that is not in the list now.
  const freeSees = seesPictures(catalog, s.chatModel) || !catalog.some((x) => x.id === s.chatModel);
  const m = marginE6();
  return [
    noPhotos(t(L, 'models.free', { name: escapeHtml(freeModelName(catalog, s)) }), freeSees),
    ...menuModels(s, catalog).map((p) => noPhotos(t(L, 'models.paid', { name: escapeHtml(p.name), price: escapeHtml(smallMoney(typicalMicro(p.price, m))) }), p.vision)),
  ];
}

function modelsScreen(u) {
  const L = langOfUser(u);
  const offer = currentOffer();
  const catalog = chatCatalog();
  const s = settingsFor(u, offer, settings());
  const pick = pickOf(u, s, catalog);
  const free = freeModelName(catalog, s);
  const paid = menuModels(s, catalog);
  const lines = [t(L, 'models.title'), t(L, 'models.now', { name: escapeHtml(pick?.name ?? free) }), '', ...chatRows(L, s, catalog)];
  if (paid.length) lines.push('', t(L, 'models.note'));
  if (pick && !canPay(u, pick, { s, offer, catalog, lang: L })) {
    lines.push('', t(L, 'models.low', { balance: balanceLabel(balanceNow(u.chat_id)), free: escapeHtml(free) }));
  }
  const buttons = [
    { text: ticked(!pick, free), callback_data: `mc:${s.chatModel}` },
    ...paid.map((p) => ({ text: ticked(p.id === pick?.id, p.name), callback_data: `mc:${p.id}` })),
  ];
  return {
    html: lines.join('\n'),
    keyboard: {
      inline_keyboard: [
        ...inPairs(buttons),
        [{ text: t(L, 'btn.pick_picture'), callback_data: 'nav:models_pic' }, pricesButton(L)],
        [{ text: t(L, 'btn.menu'), callback_data: 'nav:start' }],
      ],
    },
  };
}

// The picture models on sale and what each costs, as figures. One without a price is left out.
function pictureRows(offer, m) {
  return mediaChoices(offer, 'image').flatMap((id) => {
    const price = (inputs) => priceLabel(usdToMicro(priceFor(offer[id], { kind: 'image', inputs }).usd, m));
    const n = maxInputs(offer[id]);
    try { return [{ id, n, name: MEDIA_MODELS[id].name, price: price(0), edit: n > 0 ? price(1) : null }]; } catch { return []; }
  });
}

// 💵 Prices: all the bot sells and what it costs right now, in one message. The chat model shows it too, by writing
// /prices as its answer (systemPrompt), so no figure of the list ever passes through a model.
function pricesScreen(u) {
  const L = langOfUser(u);
  const offer = currentOffer();
  const catalog = chatCatalog();
  const s = settingsFor(u, offer, settings());
  const m = marginE6();
  const line = (x) => `• ${escapeHtml(x.charAt(0).toLocaleUpperCase(LANGS[L].locale) + x.slice(1))}`;
  const videos = priceLines(offer, s, m, L).slice(1);
  const seconds = s.videoSeconds;
  try {
    const usd = priceFor(offer[s.videoModel], { kind: 'video', seconds, resolution: s.videoResolution, fromImage: true }).usd;
    videos.splice(1, 0, t(L, 'prices.video_photo', { seconds, price: priceLabel(usdToMicro(usd, m)) }));
  } catch { /* the video model cannot start from a photo right now */ }
  const pictures = pictureRows(offer, m).map((r) => {
    const vars = { name: escapeHtml(r.name), price: r.price, note: '' };
    return (r.edit ? t(L, 'pic.row', { ...vars, edit: r.edit }) : t(L, 'pic.row_make', vars)).trimEnd();
  });
  const promo = promoLine(L);
  return {
    html: [
      t(L, 'prices.title'),
      '', t(L, 'help.chat_title'), ...chatRows(L, s, catalog), ...(menuModels(s, catalog).length ? [t(L, 'models.note')] : []),
      '', t(L, 'help.pic_title'), ...(pictures.length ? pictures : [line(t(L, 'price.picture_off'))]),
      '', t(L, 'help.vid_title'), ...videos.map(line),
      '', `<i>${t(L, 'prices.pay', buttonNames(L))}</i>`,
      ...(promo ? ['', promo] : []),
    ].join('\n'),
    keyboard: {
      inline_keyboard: [
        [{ text: t(L, 'btn.topup'), callback_data: 'nav:topup' }, { text: t(L, 'kb.models'), callback_data: 'nav:models' }],
        [{ text: t(L, 'btn.menu'), callback_data: 'nav:start' }],
      ],
    },
  };
}

// What is said about each picture model besides its price.
const PICTURE_NOTES = { 'grok-imagine-image-2.0': 'pic.grok', 'qwen-image-3.0-pro': 'pic.qwen', 'oonacode-qwen': 'pic.own' };

function pictureModelsScreen(u) {
  const L = langOfUser(u);
  const offer = currentOffer();
  const m = marginE6();
  const mine = settingsFor(u, offer, settings()).pictureModel;
  const rows = [];
  const buttons = [];
  const priced = pictureRows(offer, m);
  for (const { id, n, name, price, edit } of priced) {
    const vars = { name: escapeHtml(name), price, note: n > 1 && PICTURE_NOTES[id] ? t(L, PICTURE_NOTES[id], { n }) : '' };
    rows.push((edit ? t(L, 'pic.row', { ...vars, edit }) : t(L, 'pic.row_make', vars)).trimEnd());
    buttons.push({ text: ticked(id === mine, name), callback_data: `mp:${id}` });
  }
  const missing = mediaChoices(offer, 'image').filter((id) => !priced.some((r) => r.id === id));
  if (missing.length) log.warn('a picture model without a price is not shown', { model: missing.join() });
  return {
    html: [t(L, 'pic.title'), '', ...(rows.length ? rows : [t(L, 'price.picture_off')])].join('\n'),
    keyboard: {
      inline_keyboard: [
        ...inPairs(buttons),
        [{ text: t(L, 'btn.pick_chat'), callback_data: 'nav:models' }],
        [{ text: t(L, 'btn.menu'), callback_data: 'nav:start' }],
      ],
    },
  };
}

// A tap on a model. Only what is offered at this moment is taken: the button may be a month old.
// Returns the pop-up's text; the screen it was tapped on is drawn again in place.
function chooseModel(chatId, kind, id, messageId, L) {
  const u = ensureUser(chatId);
  const offer = currentOffer();
  const catalog = chatCatalog();
  const s = settings();
  if (kind === 'chat') {
    const free = id === s.chatModel;
    const pick = menuModels(s, catalog).find((p) => p.id === id);
    if (!free && !pick) return t(L, 'toast.model_gone');
    // The free one is "nothing chosen", so a user keeps the free model when the admin changes it.
    db.prepare('UPDATE users SET chat_model = ? WHERE chat_id = ?').run(free ? null : id, chatId);
    log.info('chat model chosen', { chat: chatTag(chatId), model: id });
    track(drawScreen(chatId, modelsScreen(ensureUser(chatId)), messageId, { resend: false }).catch((e) => log.warn('the models screen was not redrawn', errFields(e))));
    return t(L, 'toast.model_set', { model: pick?.name ?? freeModelName(catalog, s) });
  }
  if (offer[id]?.info.kind !== 'image') return t(L, 'toast.model_gone');
  db.prepare('UPDATE users SET picture_model = ? WHERE chat_id = ?').run(id, u.chat_id);
  log.info('picture model chosen', { chat: chatTag(chatId), model: id });
  track(drawScreen(chatId, pictureModelsScreen(ensureUser(chatId)), messageId, { resend: false }).catch((e) => log.warn('the models screen was not redrawn', errFields(e))));
  return t(L, 'toast.picture_set', { model: MEDIA_MODELS[id].name });
}

// ---- 💬 My chats ----

// How many chats the screen shows, newest first. /help names the same number.
const CHATS_SHOWN = 8;

function dayLabel(L, sec) {
  try {
    return new Intl.DateTimeFormat(LANGS[L].locale, { day: 'numeric', month: 'short', timeZone: 'UTC' }).format(new Date(sec * 1000));
  } catch { return new Date(sec * 1000).toISOString().slice(5, 10); }
}

function chatsScreen(chatId, L, { deleting = false } = {}) {
  const chats = listChats(db, chatId, CHATS_SHOWN);
  const button = (c) => ({ text: ticked(c.current, `${c.title} · ${dayLabel(L, c.updatedAt)}`), callback_data: `${deleting ? 'cd' : 'ch'}:${c.id}` });
  const rows = chats.map((c) => [button(c)]);
  if (deleting && chats.length) {
    return { html: t(L, 'chats.delete_title'), keyboard: { inline_keyboard: [...rows, [{ text: t(L, 'btn.back'), callback_data: 'nav:chats' }]] } };
  }
  if (chats.length) rows.push([{ text: t(L, 'kb.clear'), callback_data: 'nav:clear' }, { text: t(L, 'btn.delete_chat'), callback_data: 'nav:chats_del' }]);
  rows.push([{ text: t(L, 'btn.menu'), callback_data: 'nav:start' }]);
  return { html: [t(L, 'chats.title'), '', t(L, chats.length ? 'chats.how' : 'chats.none')].join('\n'), keyboard: { inline_keyboard: rows } };
}

// A piece of a saved chat as a person reads it: without the bot's own records, without Markdown signs,
// cut to length, escaped.
const RECORD_LINE = /^[ \t]*\((?:The (?:user|card|picture|video)\b|Card P\d|Picture #\d|Video #\d|No card\b|no reply)[^\n]*\)[ \t]*$/gm;
function excerpt(text, max) {
  const plain = plainText(mdToHtml(String(text ?? '').replace(RECORD_LINE, '').trim())).replace(/\n{3,}/g, '\n\n').trim();
  const chars = [...plain];
  return escapeHtml(chars.length > max ? `${chars.slice(0, max - 1).join('').trimEnd()}…` : plain);
}

function openedScreen(chat, L) {
  const lines = [t(L, 'chats.opened', { title: escapeHtml(chat.title ?? '') })];
  for (const m of chat.last) {
    const text = excerpt(m.role === 'user' ? m.content : readable(m.content), m.role === 'user' ? 300 : 500);
    if (text) lines.push('', m.role === 'user' ? t(L, 'chats.you', { text }) : t(L, 'chats.me', { text }));
  }
  return lines.join('\n');
}

// A tap on a saved chat: go back to it, or delete it. Returns the pop-up's text.
function tapChat(chatId, id, { remove, messageId, L }) {
  if (remove) {
    const gone = deleteChat(db, chatId, id);
    if (gone) log.info('chat deleted by its user', { chat: chatTag(chatId), id });
    track(drawScreen(chatId, chatsScreen(chatId, L, { deleting: true }), messageId, { resend: false }).catch((e) => log.warn('the chats screen was not redrawn', errFields(e))));
    return t(L, gone ? 'toast.chat_deleted' : 'toast.chat_gone');
  }
  const chat = openChat(db, chatId, id);
  if (!chat) return t(L, 'toast.chat_gone');
  track(tg.sendMessage(chatId, openedScreen(chat, L), { reply_markup: quickKeyboard(L) }).catch((e) => log.warn('the opened chat was not shown', errFields(e))));
  return '';
}

// The "/" menu, in one language; admins also see /stats.
function commandsFor(L, admin = false) {
  const list = ['start', 'picture', 'video', 'new', 'chats', 'models', 'prices', 'balance', 'topup', 'invite', 'language', 'help', 'paysupport', 'privacy']
    .map((c) => ({ command: c, description: t(L, `cmd.${c}`) }));
  return admin ? [...list, { command: 'stats', description: 'Admin: rail and studio status' }] : list;
}

// A new language: saved as the user's own choice, which no message changes any more, said in that language,
// and the keyboard and "/" menu redrawn in it. `first`: the answer to the question a new user is asked under
// their first screen -- they get that screen again, now in a language they read.
async function setLanguage(chatId, code, { first = false } = {}) {
  const was = langOf(db, chatId);
  db.prepare('UPDATE users SET lang = ?, lang_picked = 1 WHERE chat_id = ?').run(code, chatId);
  log.info('language changed', { chat: chatTag(chatId), lang: code });
  if (first && was !== code) {
    const u = ensureUser(chatId);
    const isNew = nowSec() - u.created_at < 3600;
    const gift = isNew ? db.prepare('SELECT delta_micro_usd d FROM ledger WHERE idem_key = ?').get(`welcome:${chatId}`)?.d : 0;
    const invited = isNew && db.prepare('SELECT 1 FROM referrals WHERE referred_chat_id = ?').get(chatId);
    await sendScreen(chatId, startScreen(u, { giftMicro: BigInt(gift ?? 0), invite: invited ? 'recorded' : null }), quickKeyboard(code));
  } else {
    await tg.sendMessage(chatId, t(code, 'lang.changed', { flag: LANGS[code].flag, name: LANGS[code].name }), { reply_markup: quickKeyboard(code) });
  }
  const r = await tg.setMyCommands(commandsFor(code, ADMIN_CHATS.has(chatId)), { type: 'chat', chat_id: chatId });
  if (!r.ok) log.warn('setMyCommands (chat language) failed', { desc: r.description });
}

// The QR carries a BARE ADDRESS, not a pcoin: payment URI.
//
// A URI scheme does exist -- contrib/windows-tray/PaymentUri.cs parses
// `pcoin:` / `pcn:` / `bitcoin:` with ?amount= and ?label= -- but ONLY the
// Windows wallet parses it; nothing in the Android or iOS trees does. A bare
// bech32 address is what every scanner handles, and a QR that some of our own
// wallets cannot read is worse than one with no amount pre-filled.
//
// Rendered LOCALLY. Never a link to a third-party QR service: a deposit address
// is per-user and reused forever, so handing it to an outside image host would
// publish a customer's chain identity to a party with no reason to have it.
async function depositQr(address) {
  return QRCode.toBuffer(address, {
    type: 'png',
    errorCorrectionLevel: 'M',
    margin: 2,
    width: 512,
    color: { dark: '#000000ff', light: '#ffffffff' },
  });
}

// ➕ → PCN: the user's own permanent address, in webbuilderbot's three steps, with the live rate,
// the 30-day headroom and the last deposits. Returns { html, keyboard }.
async function depositScreen(chatId, L) {
  let alloc;
  try {
    alloc = allocateAddress(db, chatId);
  } catch (e) {
    if (e instanceof PoolEmpty) {
      log.error('ADDRESS POOL EMPTY -- a user could not be given a deposit address', { chat: chatTag(chatId) });
      // The user is WAITING for an answer. Telling the admins is important but
      // it is not their problem: awaiting a send per admin chat delays the
      // person's own message by one Telegram timeout each, and if the admin
      // chat is unreachable they wait for all of them. Fire the alerts off and
      // answer the user now.
      for (const a of ADMIN_CHATS) {
        tg.sendMessage(a, 'The pcnaibot deposit address pool is EMPTY. New users cannot be given an address.')
          .catch(err => log.error('admin alert failed', errFields(err)));
      }
      return { html: t(L, 'pcn.pool_empty'), keyboard: backKeyboard(L) };
    }
    throw e;
  }

  // QUOTE THE LIVE ORACLE, OR SAY "RATE UNAVAILABLE". Never a config constant.
  const rate = await readRate(kvStore, cfg);

  const promo = promoLine(L);
  const lines = [
    t(L, 'pcn.title'),
    ...(promo ? ['', promo] : []),
    '',
    t(L, 'pcn.step1'),
    '',
    `<code>${escapeHtml(alloc.address)}</code>`,
    t(L, 'pcn.tap_copy'),
    '',
    t(L, 'pcn.step2'),
    '',
    t(L, 'pcn.step3'),
    '',
  ];

  if (rate.usable) {
    const minPcn = usdToPcnString(BigInt(Math.round(PUBLISHED_MIN_USD * 1e6)), rate.rateE12);
    lines.push(
      t(L, 'pcn.rate', { rate: escapeHtml(Number(rate.rateText).toFixed(6)) }),
      t(L, 'pcn.min', { pcn: escapeHtml(minPcn), usd: PUBLISHED_MIN_USD }),
    );
    // 30-day headroom, stated in PCN at the live rate. CAPS ARE ENFORCED BEFORE
    // THE MONEY MOVES -- a deposit that lands over a cap is credited and
    // flagged, never kept and refused.
    const used = creditedUsdLast30Days(db, chatId);
    const headroom = CAP_USER_MICRO > used ? CAP_USER_MICRO - used : 0n;
    lines.push(headroom <= 0n
      ? t(L, 'pcn.cap_used')
      : t(L, 'pcn.headroom', { usd: escapeHtml(microUsdToString(headroom, 2)), pcn: escapeHtml(usdToPcnString(headroom, rate.rateE12)) }));
    lines.push(t(L, 'pcn.conf', { conf: MIN_CONF }), '', t(L, 'pcn.rate_note'));
  } else {
    lines.push(t(L, 'pcn.rate_off'), t(L, 'pcn.conf', { conf: MIN_CONF }));
  }
  lines.push('', t(L, 'terms.one_way'));

  const recent = db.prepare(
    `SELECT amount_sat, status, credited_micro_usd FROM pcn_deposits
      WHERE chat_id = ? ORDER BY id DESC LIMIT 10`
  ).all(chatId);
  if (recent.length) {
    lines.push('', t(L, 'pcn.recent'));
    for (const d of recent) {
      const st = ['seen', 'confirming', 'credited', 'rejected', 'held'].includes(d.status) ? t(L, `pcn.st.${d.status}`) : escapeHtml(d.status);
      lines.push(`· ${escapeHtml(satsToPcnString(d.amount_sat))} PCN — ${st}`
        + (d.credited_micro_usd !== null ? ` — $${escapeHtml(microUsdToString(d.credited_micro_usd, 4))}` : ''));
    }
  }
  return {
    html: lines.join('\n'),
    keyboard: {
      inline_keyboard: [
        [{ text: t(L, 'btn.buy_pcn'), url: 'https://market.pc.am' }],
        [{ text: t(L, 'btn.explorer'), url: `${EXPLORER_PUBLIC}/address/${encodeURIComponent(alloc.address)}` }],
        [{ text: t(L, 'btn.menu'), callback_data: 'nav:start' }],
      ],
    },
  };
}

// The wPCN token and the one PancakeSwap route to it, pinned by contract address -- a search for
// "wPCN" can land on any token that claims the name, and buying the wrong one is unrecoverable
// (webbuilderbot's WPCN_SWAP_URL).
const WPCN_SWAP_URL = `https://pancakeswap.finance/swap?inputCurrency=0x55d398326f99059fF775485246999027B3197955&outputCurrency=${WPCN_CONTRACT}`;

// ➕ → wPCN: pay the shared address, paste the hash. Returns { html, keyboard }.
async function wpcnScreen(chatId, L) {
  if (!WPCN_ENABLED) return { html: t(L, 'wpcn.off'), keyboard: backKeyboard(L) };
  const [info, tag] = await Promise.all([wpcn.paymentInfo(), wpcn.tagOf(chatId)]);
  // No screen without the user's own code: a payment sent without it has to wait for a person.
  if (!info || tag === null) return { html: t(L, 'wpcn.unreachable'), keyboard: backKeyboard(L) };
  const lines = [
    t(L, 'wpcn.title'),
    '',
    t(L, 'wpcn.what'),
    // wPCN is a 1:1 claim on PCN, redeemable 1:1, so it credits at PARITY --
    // and the screen must say whatever is actually true rather than a number
    // baked in here. bonusPercent went 10 -> 0 on 2026-09-11 precisely because
    // a bonus on a 1:1 claim contradicts the property that makes it work; if it
    // is ever non-zero again, the user is told, not silently given a rate the
    // code did not expect.
    info.bonusPct === 0 ? t(L, 'wpcn.parity') : t(L, 'wpcn.bonus', { pct: escapeHtml(String(info.bonusPct)) }),
    '',
    t(L, 'wpcn.step1'),
    `<code>${escapeHtml(info.payTo)}</code>`,
    '',
    t(L, 'wpcn.tag', { tag: tagText(tag), example: tagExample(tag) }),
    '',
    t(L, 'wpcn.network', { contract: WPCN_CONTRACT }),
    '',
    t(L, 'wpcn.step2'),
    '',
    t(L, 'wpcn.step3'),
    '',
    t(L, 'wpcn.conf', { conf: escapeHtml(String(info.minConfirmations ?? '?')) }),
    '',
    t(L, 'terms.one_way'),
  ];
  const paid = db.prepare(
    `SELECT txhash, SUM(wpcn_sat) sat, SUM(usd_micro) usd FROM wpcn_claims WHERE chat_id = ?
      GROUP BY txhash ORDER BY MAX(created_at) DESC LIMIT 10`
  ).all(chatId);
  if (paid.length) {
    lines.push('', t(L, 'wpcn.recent'));
    for (const p of paid) {
      lines.push(t(L, 'wpcn.recent_row', {
        wpcn: escapeHtml(satsToPcnString(p.sat)), usd: escapeHtml(microUsdToString(p.usd, 4)), hash: escapeHtml(String(p.txhash).slice(0, 12)),
      }));
    }
  }
  return {
    html: lines.join('\n'),
    keyboard: {
      inline_keyboard: [
        [{ text: t(L, 'btn.buy_wpcn'), url: WPCN_SWAP_URL }],
        [{ text: t(L, 'btn.bscscan'), url: `https://bscscan.com/address/${encodeURIComponent(info.payTo)}` }],
        [{ text: t(L, 'btn.menu'), callback_data: 'nav:start' }],
      ],
    },
  };
}

// Hashes being asked about right now, "<chat>:<hash>" -- the sweep leaves them to their own message.
const wpcnInFlight = new Set();

// Ask the verifier once, and write down what it said (lib/wpcn.mjs noteCheck).
async function checkWpcn(chatId, txhash) {
  const key = `${chatId}:${txhash}`;
  wpcnInFlight.add(key);
  try {
    const r = await wpcn.verifyAndCredit(chatId, txhash);
    noteCheck(db, chatId, txhash, r.state);
    if (r.review) wpcnReviews(); // tells the owner; the customer's answer does not wait for it
    return r;
  } finally {
    wpcnInFlight.delete(key);
  }
}

// A pasted 0x hash: "checking…" at once (the verifier can take several seconds), then the verdict.
// Anything short of a final answer is asked again every minute by the sweep, and the user is told
// so -- a payment pasted while still confirming is credited without pasting it twice.
async function handleTxHash(chatId, txhashRaw, L) {
  if (!WPCN_ENABLED) return t(L, 'wpcn.hash_off');
  const txhash = recordCheck(db, chatId, txhashRaw);
  await tg.sendMessage(chatId, t(L, 'wpcn.checking')).catch(() => undefined);
  const r = await checkWpcn(chatId, txhash);
  const text = wpcnVerdict(chatId, r, L);
  return FINAL_STATES.has(r.state) ? text : `${text}\n\n${t(L, 'wpcn.auto')}`;
}

function wpcnCreditedText(chatId, micro, L) {
  const bal = db.prepare('SELECT balance_micro_usd b FROM users WHERE chat_id = ?').get(chatId)?.b ?? 0;
  return t(L, 'wpcn.credited', { usd: escapeHtml(microUsdToString(micro, 4)), balance: balanceLabel(bal) });
}

// A payment a person has to look at (lib/wpcn-review.mjs). The customer reads what was wrong with the
// amount and that nothing is lost -- never whose code it did end in.
function wpcnReviewText(chatId, { why, logs }, L) {
  const tag = why === 'untagged' ? tagOfChat(db, chatId) : null;
  if (tag === null) return t(L, 'wpcn.review_other');
  return t(L, 'wpcn.review', { wpcn: satsToPcnString(logs.reduce((a, l) => a + l.raw, 0n)), tag: tagText(tag), example: tagExample(tag) });
}

// The verifier's answer, as the user reads it.
function wpcnVerdict(chatId, r, L) {
  // Not `creditedMicro > 0`: a first try with the tag alone is worth less than a millionth of a
  // dollar, and it did arrive.
  if (r.state === WSTATE.CREDITED && !r.duplicate) {
    return wpcnCreditedText(chatId, r.creditedMicro, L)
      + (r.healed ? `\n\n${t(L, 'wpcn.healed')}` : '')
      + (r.review ? `\n\n${wpcnReviewText(chatId, r.review, L)}` : '');
  }
  if (r.state === NEEDS_PERSON) return wpcnReviewText(chatId, r.review, L);
  if (r.state === WSTATE.CREDITED && r.duplicate) return t(L, 'wpcn.dup');
  if (r.state === WSTATE.ALREADY_CLAIMED) return r.yours ? t(L, 'wpcn.dup') : t(L, 'wpcn.claimed_other');
  // 503 unreadable -> THE QUESTION IS UNANSWERED. Resolve nothing, and never
  // say "payment not found".
  if (r.state === WSTATE.UNREADABLE) return t(L, 'wpcn.unreadable');
  switch (r.state) {
    case WSTATE.PENDING: return t(L, 'wpcn.st.pending');
    case WSTATE.CONFIRMING: return t(L, 'wpcn.st.confirming', { n: escapeHtml(String(r.confirmations ?? '?')), req: escapeHtml(String(r.required ?? '?')) });
    case WSTATE.NO_PAYMENT: return t(L, 'wpcn.st.no_payment');
    case WSTATE.REVERTED: return t(L, 'wpcn.st.reverted');
    case WSTATE.REORGED: return t(L, 'wpcn.st.reorged');
    case WSTATE.BAD_REQUEST: return t(L, 'wpcn.st.bad_request');
    // Anything else is NOT "you did not pay" -- it is "we could not check".
    default: return t(L, 'wpcn.unreadable');
  }
}

// Every minute (and at start): ask again about every pasted hash still without a final answer.
// A credit, or a definite "no", is told to the user with the hash it is about; an answer that is
// still not final is not repeated to them.
async function wpcnSweep() {
  if (!WPCN_ENABLED) return { asked: 0 };
  let asked = 0;
  const tellAbout = (c, text) => tg.sendMessage(c.chat_id, `<code>${escapeHtml(c.txhash.slice(0, 12))}…</code>\n${text}`)
    .catch((e) => log.warn('wpcn sweep notice failed', errFields(e)));
  for (const c of giveUpChecks(db)) await tellAbout(c, t(langOfUser(ensureUser(c.chat_id)), 'wpcn.review_other'));
  for (const c of dueChecks(db)) {
    if (wpcnInFlight.has(`${c.chat_id}:${c.txhash}`)) continue;
    asked++;
    const L = langOfUser(ensureUser(c.chat_id));
    const r = await checkWpcn(c.chat_id, c.txhash);
    const tell = (r.state === WSTATE.CREDITED && !r.duplicate)
      || r.state === WSTATE.NO_PAYMENT || r.state === WSTATE.REVERTED || r.state === NEEDS_PERSON
      || (r.state === WSTATE.ALREADY_CLAIMED && !r.yours);
    if (r.state === WSTATE.CREDITED && !r.duplicate) {
      log.info('wpcn: a pasted hash was credited by the sweep', { chat: chatTag(c.chat_id), tx: c.txhash.slice(0, 12), micro: Number(r.creditedMicro), attempts: c.attempts + 1 });
    }
    if (tell) await tellAbout(c, wpcnVerdict(c.chat_id, r, L));
  }
  await wpcnReviews();
  return { asked };
}

// Payments waiting for a person: those the owner has credited by hand are closed and their customer
// told, then the owner hears about the new ones. One run at a time; what fails is done by the next.
let reviewsBusy = false;
async function wpcnReviews() {
  if (reviewsBusy || !wpcn.client) return;
  reviewsBusy = true;
  try {
    for (const p of await settleReviews(db, wpcn.client)) {
      await tg.sendMessage(p.chatId, wpcnCreditedText(p.chatId, p.micro, langOfUser(ensureUser(p.chatId)))).catch(() => undefined);
      if (p.taken) await alertAdmins(`⚠️ The wPCN payment <code>${p.txhash}</code>, which you credited by hand to chat <code>${p.chatId}</code>, `
        + (p.taken === 'code' ? 'ends in the payment code of another customer, who can still use it. Please check whose payment it was.'
          : 'had already been claimed before that. Check that it was not used on another PCoin service.'));
    }
    await alertReviews(db, { alert: alertAdmins, rate: async () => { const r = await readRate(kvStore, cfg); return r.usable ? r.rateE12 : null; } });
  } catch (e) { log.error('wpcn: the payments waiting for a person could not be handled', errFields(e)); } finally { reviewsBusy = false; }
}

const twoRows = (...buttons) => ({ inline_keyboard: buttons.map(([text, callback_data]) => [{ text, callback_data }]) });
const privacyScreen = (L) => ({ html: t(L, 'privacy.text'), keyboard: twoRows([t(L, 'btn.forget'), 'nav:forget'], [t(L, 'btn.menu'), 'nav:start']) });

async function deleteMyData(chatId, L) {
  const gone = forgetUser(db, chatId);
  if (!gone) return t(L, 'privacy.busy');
  log.info('a user deleted their data', { chat: chatTag(chatId) });
  // A card that was still open can no longer be made: its buttons go.
  for (const id of gone.cards) await tg.call('editMessageReplyMarkup', { chat_id: chatId, message_id: id, reply_markup: { inline_keyboard: [] } }).catch(() => undefined);
  return t(L, 'privacy.done');
}

// One screen, sent with its buttons. The text is what the slash command would have returned;
// the keyboard is what makes it a menu.
async function sendScreen(chatId, html, keyboard) {
  const parts = splitMessage(html);
  for (let i = 0; i < parts.length; i++) {
    const last = i === parts.length - 1;
    await tg.sendMessage(chatId, parts[i], last && keyboard ? { reply_markup: keyboard } : {});
  }
}

// A screen a user moves about in (models, chats): drawn over the message its button was on, or sent when
// there is none. `resend`: when that message can no longer be changed, send the screen instead -- not
// after a choice, which the pop-up has already confirmed.
async function drawScreen(chatId, { html, keyboard }, messageId = null, { resend = true } = {}) {
  if (messageId !== null) {
    const r = await tg.call('editMessageText', {
      chat_id: chatId, message_id: messageId, text: html, parse_mode: 'HTML', link_preview_options: { is_disabled: true }, reply_markup: keyboard,
    });
    if (r.ok || r.unknown || !resend || /not modified/i.test(r.description ?? '')) return;
  }
  await sendScreen(chatId, html, keyboard);
}

// What each menu button (and its typed alias) shows. `null` from a handler means it sent its own
// messages. Shared by the slash commands and the inline buttons so the two can never drift.
// `fresh` is set when this very message opened the account (lib/rewards.mjs openAccount); `messageId`
// is the message whose button was tapped.
async function showScreen(chatId, u, which, fresh = null, messageId = null) {
  const L = langOfUser(u);
  switch (which) {
    case 'start':
      await sendScreen(chatId, startScreen(u, fresh), quickKeyboard(L));
      // A new user is asked their language once -- it was guessed from Telegram's.
      if (fresh?.created) await tg.sendMessage(chatId, t(L, 'lang.choose'), { reply_markup: languageKeyboard(L, true) });
      return null;
    case 'help':
      await sendScreen(chatId, helpScreen(u), {
        inline_keyboard: [[pricesButton(L), { text: t(L, 'kb.language'), callback_data: 'nav:language' }], [{ text: t(L, 'btn.menu'), callback_data: 'nav:start' }]],
      });
      return null;
    case 'picture':
    case 'video': {
      const screen = makeScreen(u, which);
      if (!screen) { await tg.sendMessage(chatId, t(L, 'again.unavailable')); return null; }
      // The question belongs into the chat, or "a cat on a table" would mean nothing there. Once, however often it is tapped.
      const pressed = `(The user pressed ${which === 'picture' ? '🎨 Picture' : '🎬 Video'}.)`;
      keepInOrder(chatId, currentChat(db, chatId), (last) => (last?.endsWith(screen.asked) ? []
        : [{ role: 'user', content: pressed }, { role: 'assistant', content: screen.asked }]));
      await sendScreen(chatId, screen.html, screen.keyboard);
      return null;
    }
    case 'models':
      await drawScreen(chatId, modelsScreen(u), messageId);
      return null;
    case 'models_pic':
      await drawScreen(chatId, pictureModelsScreen(u), messageId);
      return null;
    case 'prices': {
      const s = pricesScreen(u);
      await sendScreen(chatId, s.html, s.keyboard);
      return null;
    }
    case 'chats':
    case 'chats_del':
      await drawScreen(chatId, chatsScreen(chatId, L, { deleting: which === 'chats_del' }), messageId);
      return null;
    // What is saved, then "are you sure?", then done: one message, redrawn.
    case 'privacy':
      await drawScreen(chatId, privacyScreen(L), messageId);
      return null;
    case 'forget':
      await drawScreen(chatId, { html: t(L, 'privacy.sure'), keyboard: twoRows([t(L, 'btn.forget_yes'), 'nav:forget_yes'], [t(L, 'btn.back'), 'nav:privacy']) }, messageId);
      return null;
    case 'forget_yes':
      await drawScreen(chatId, { html: await deleteMyData(chatId, L), keyboard: backKeyboard(L) }, messageId);
      return null;
    case 'invite': {
      const s = inviteScreen(chatId, L);
      await sendScreen(chatId, s.html, s.keyboard);
      return null;
    }
    case 'language':
      await tg.sendMessage(chatId, t(L, 'lang.choose'), { reply_markup: languageKeyboard(L) });
      return null;
    case 'balance':
      await sendScreen(chatId, balanceScreen(u), {
        inline_keyboard: [[{ text: t(L, 'btn.topup'), callback_data: 'nav:topup' }, pricesButton(L)], ...inviteRow(L), [{ text: t(L, 'btn.menu'), callback_data: 'nav:start' }]],
      });
      return null;
    case 'topup': {
      // Telegram Stars first -- paid in two taps, credited at once -- then the PCN rails.
      const pk = starsPackages(settings());
      const rows = pk.map((p) => [{ text: packageButtonText(p), callback_data: `st:${p.index}` }]);
      rows.push([{ text: t(L, 'btn.pcn'), callback_data: 'nav:topup_pcn' }]);
      if (WPCN_ENABLED) rows.push([{ text: t(L, 'btn.wpcn'), callback_data: 'nav:topup_wpcn' }]);
      rows.push(...inviteRow(L), [{ text: t(L, 'btn.menu'), callback_data: 'nav:start' }]);
      await tg.sendMessage(chatId, [
        t(L, 'topup.title', { balance: balanceLabel(u.balance_micro_usd) }),
        '',
        pk.length ? t(L, 'topup.stars') : null,
        pk.length ? '' : null,
        t(L, 'topup.pcn', { conf: MIN_CONF }),
        promoLine(L),
        WPCN_ENABLED ? t(L, 'topup.wpcn') : null,
      ].filter((l) => l !== null && l !== undefined).join('\n'), { reply_markup: { inline_keyboard: rows } });
      return null;
    }
    case 'topup_pcn': {
      // The QR goes FIRST, with a short caption carrying the address itself --
      // a caption is capped at 1024 where a message is 4096, so the full detail
      // follows as its own message rather than being truncated.
      let alloc = null;
      try { alloc = allocateAddress(db, chatId); } catch { /* depositScreen reports it properly */ }
      if (alloc) {
        try {
          const png = await depositQr(alloc.address);
          await tg.sendPhoto(chatId, png, {
            filename: `pcn-${alloc.address.slice(0, 10)}.png`,
            caption: t(L, 'pcn.qr_caption', { address: escapeHtml(alloc.address) }),
          });
        } catch (e) {
          // A QR that fails to render must never cost the user the address.
          log.warn('QR render/send failed; sending the address as text only', errFields(e));
        }
      }
      const s = await depositScreen(chatId, L);
      await sendScreen(chatId, s.html, s.keyboard);
      return null;
    }
    case 'topup_wpcn': {
      const s = await wpcnScreen(chatId, L);
      await sendScreen(chatId, s.html, s.keyboard);
      return null;
    }
    case 'clear': {
      const was = db.prepare('SELECT current_chat c FROM users WHERE chat_id = ?').get(chatId)?.c ?? null;
      const now = newChat(db, chatId, nowSec(), { inUse: (id) => openTurns.has(id) });
      const open = db.prepare("SELECT id FROM proposals WHERE chat_id = ? AND state = 'open'").all(chatId);
      for (const p of open) {
        cancelProposal(db, chatId, p.id);
        await setCardStatus(jobDeps(), p.id, 'card.st.new_chat');
      }
      // The same one: nothing had been said in it yet, so there is nothing to go back to.
      const empty = was === null || was === now;
      await sendScreen(chatId, empty ? t(L, 'clear.empty') : t(L, 'clear.done', buttonNames(L)), backKeyboard(L));
      return null;
    }
    default:
      return null;
  }
}

// A ledger row as a person reads it: WHAT it was and WHEN, not the row's kind tag. A studio charge
// is noted "media <model> P<card> …" and a paid chat answer "chat <model> in=…" (its days are added up in
// balanceScreen); older rows name the chat model ("agent <model> …",
// "stream <model> …", "<model> in=…").
function ledgerLabel(l, L) {
  if (l.kind === 'ai_turn') {
    const words = String(l.note ?? '').trim().split(/\s+/);
    if (words[0] === 'media') {
      const kind = MEDIA_MODELS[words[1]]?.kind ?? (/video|t2v|i2v|horse/.test(words[1] ?? '') ? 'video' : 'image');
      return kind === 'video' ? t(L, 'led.video') : t(L, 'led.picture');
    }
    const model = words[0] === 'agent' || words[0] === 'stream' ? words[1] : words[0];
    return model ? `<code>${escapeHtml(model)}</code>` : t(L, 'led.turn');
  }
  const key = String(l.idem_key ?? '');
  if (l.kind === 'deposit_pcn') return t(L, 'led.pcn');
  if (l.kind === 'deposit_wpcn') return t(L, 'led.wpcn');
  if (l.kind === 'deposit_stars') return t(L, 'led.stars', { n: escapeHtml(String(l.note ?? '').replace(/ Telegram Stars$/, '')) });
  if (l.kind === 'gift') return t(L, 'led.gift');
  if (l.kind === 'referral') return t(L, 'led.referral');
  if (l.kind === 'grant') return t(L, 'led.grant');
  // A refund Telegram refused, put back: an adjustment, not a second refund.
  if (key.startsWith('stars-refund:') && key.endsWith(':undo')) return t(L, 'led.adjust');
  if (key.startsWith('stars-refund:')) return t(L, 'led.stars_refund');
  if (key.startsWith('rebate:')) return t(L, 'led.rebate');
  if (key.startsWith('undelivered:')) return t(L, 'led.undelivered', { id: escapeHtml(key.slice('undelivered:'.length)) });
  return t(L, 'led.adjust');
}

// A ledger row that is one paid chat answer (settled in paidTurn).
const PAID_CHAT = "(kind = 'ai_turn' AND COALESCE(note, '') LIKE 'chat %')";
const paidChatSince = (since) => db.prepare(`SELECT COUNT(*) n, COALESCE(-SUM(delta_micro_usd), 0) micro FROM ledger WHERE ${PAID_CHAT} AND created_at >= ?`).get(since);

function balanceScreen(u) {
  const L = langOfUser(u);
  // A grant row moves nothing and no longer means anything; it is not shown. Paid chat answers are many
  // and small, so a day of them is one line.
  const led = db.prepare(
    `SELECT kind, idem_key, note, delta_micro_usd, created_at, NULL AS answers, id AS last FROM ledger
      WHERE chat_id = ? AND kind <> 'grant' AND NOT ${PAID_CHAT}
     UNION ALL
     SELECT 'ai_turn', NULL, NULL, SUM(delta_micro_usd), MAX(created_at), COUNT(*), MAX(id) FROM ledger
      WHERE chat_id = ? AND ${PAID_CHAT} GROUP BY created_at / 86400
     ORDER BY last DESC LIMIT 10`
  ).all(u.chat_id, u.chat_id);
  const lines = [t(L, 'bal.balance', { balance: balanceLabel(u.balance_micro_usd) })];
  if (u.reserved_micro_usd > 0) lines.push(t(L, 'bal.reserved', { amount: `$${escapeHtml(microUsdToString(u.reserved_micro_usd, 4))}` }));
  if (u.balance_micro_usd < 0) lines.push('', t(L, 'bal.negative'));
  const promo = promoLine(L);
  if (promo) lines.push('', promo);
  if (led.length) {
    lines.push('', t(L, 'bal.recent'));
    for (const l of led) {
      if (l.answers !== null) {
        lines.push(`· ${escapeHtml(dayLabel(L, l.created_at))} · ${t(L, 'led.chat', { n: l.answers })} −${escapeHtml(smallMoney(-l.delta_micro_usd))}`);
        continue;
      }
      const sign = l.delta_micro_usd >= 0 ? '+' : '−';
      lines.push(`· ${escapeHtml(whenLabel(L, l.created_at))} · ${ledgerLabel(l, L)} ${sign}$${escapeHtml(microUsdToString(Math.abs(l.delta_micro_usd), 4))}`);
    }
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// The studio: what the user sends, and the buttons on cards and results.
// ---------------------------------------------------------------------------

// What a picture model can take: a photo, or an image sent as a file. A clip is clipOf's, a recording
// lib/voice.mjs's, and any other file is answered for free and never reaches the agent. A still sticker counts
// only when somebody replies to it ("make this a poster"): sent by itself it is a smile, not a picture to work on.
function collectPictures(msg, { stickers = false } = {}) {
  const out = [];
  if (Array.isArray(msg.photo) && msg.photo.length) {
    const biggest = msg.photo[msg.photo.length - 1];
    if (biggest?.file_id) out.push(biggest.file_id);
  }
  if (msg.document?.file_id && /^image\/(png|jpe?g|webp)$/.test(msg.document.mime_type ?? '')) out.push(msg.document.file_id);
  if (stickers && msg.sticker?.file_id && !msg.sticker.is_animated && !msg.sticker.is_video) out.push(msg.sticker.file_id);
  return out;
}
// A clip: a video, a GIF (Telegram sends those as MP4, with a `document` beside them), a round one, or a
// video sent as a file.
function clipOf(msg) {
  const v = msg.video ?? msg.animation ?? msg.video_note ?? (/^video\//.test(msg.document?.mime_type ?? '') ? msg.document : null);
  return v?.file_id ? { fileId: v.file_id, bytes: Number(v.file_size) || 0 } : null;
}
// Sent on purpose, but nothing we can open. A sticker is the smile it stands for; a service message, such as a
// pinned one, is none of these.
const OTHER_CONTENT = ['document', 'sticker', 'poll', 'contact', 'location', 'venue', 'dice', 'story', 'paid_media'];
const cannotOpen = (m) => !collectPictures(m).length && !clipOf(m) && !recordingOf(m) && OTHER_CONTENT.some((k) => m[k] && !(k === 'sticker' && m.sticker.emoji));
const numbers = (ids) => ids.map((id) => `#${id}`).join(', ');

// A picture the user sent becomes item #N, so the agent can point at it.
function registerUpload(chatId, fileId, messageId) {
  const r = db.prepare(
    `INSERT INTO items (chat_id, kind, tg_file_id, tg_message_id, delivered_at, created_at)
     VALUES (?, 'upload', ?, ?, ?, ?)
     ON CONFLICT (chat_id, tg_message_id) WHERE tg_message_id IS NOT NULL DO NOTHING`
  ).run(chatId, fileId, messageId, nowSec(), nowSec());
  if (r.changes === 1) return Number(r.lastInsertRowid);
  return db.prepare('SELECT id FROM items WHERE chat_id = ? AND tg_message_id = ?').get(chatId, messageId)?.id ?? null;
}

// A reply points at an item: looked up by (chat, message) -- message ids are per chat. A reply to a
// picture that is not an item yet (one the bot sent before 2026-09-26) becomes one on the spot.
function itemFromReply(chatId, msg) {
  const r = msg.reply_to_message;
  if (!r || r.chat?.id !== chatId) return null;
  const hit = db.prepare('SELECT id FROM items WHERE chat_id = ? AND tg_message_id = ?').get(chatId, r.message_id);
  if (hit) return hit.id;
  const pics = collectPictures(r, { stickers: true });
  if (!pics.length) return null;
  const kind = r.from?.is_bot ? 'image' : 'upload';
  const ins = db.prepare(
    `INSERT INTO items (chat_id, kind, tg_file_id, tg_message_id, delivered_at, created_at)
     VALUES (?,?,?,?,?,?) ON CONFLICT (chat_id, tg_message_id) WHERE tg_message_id IS NOT NULL DO NOTHING`
  ).run(chatId, kind, pics[0], r.message_id, r.date ?? nowSec(), r.date ?? nowSec());
  return ins.changes === 1 ? Number(ins.lastInsertRowid) : null;
}

// Or it points at words that name items ("#3 is ready", a card that changes #3): those are what it is about.
function itemsNamedIn(chatId, msg) {
  const r = msg.reply_to_message;
  if (!r || r.chat?.id !== chatId) return [];
  return [...new Set(idsIn(msg.quote?.text ?? r.text ?? r.caption ?? ''))].filter((id) => ownItem(db, chatId, id)).slice(0, 4);
}

// Sent on from somebody else. What people forward from a chat of their own they wrote themselves.
const somebodyElses = (m) => !!m.forward_origin && !(m.from && m.forward_origin.sender_user?.id === m.from.id);

// What recordings said, for a reply to one. Only in memory: what a user deletes is to be gone.
const heard = new Map();
const HEARD_KEPT = 500;

// The words a message replies to, as a note for the model: "Why?" means nothing without them. The part the user
// marked, or the whole message, in one line and cut -- without the line on model and price under our answers. Of a
// message in another chat Telegram gives only what was marked. A file has no words: ours is code out of an answer
// (sendCode), theirs nobody has read.
const QUOTED_MAX = 500;
const inOneLine = (text) => {
  const chars = [...text.replace(/\s+/g, ' ').trim()];
  return chars.length > QUOTED_MAX ? `${chars.slice(0, QUOTED_MAX - 1).join('').trimEnd()}…` : chars.join('');
};
function quotedText(chatId, msg) {
  const r = msg.reply_to_message?.chat?.id === chatId ? msg.reply_to_message : null;
  const what = r && recordingOf(r) ? 'recording' : 'message';
  const raw = msg.quote?.text ?? (what === 'recording' ? heard.get(`${chatId}:${r.message_id}`) : null) ?? r?.text ?? r?.caption ?? '';
  const said = inOneLine(String(raw).replace(/\n[^\n]* · <?\$\d+(?:\.\d+)?\s*$/, ''));
  const file = !r || !cannotOpen(r) ? null
    : r.from?.is_bot ? `(The user is replying to the file "${String(r.document?.file_name ?? 'code').replace(/[\s"]+/g, ' ').slice(0, 80)}": code from an earlier answer of yours.)`
      : '(The user is replying to something that cannot be opened here, such as a file. You have not seen it.)';
  if (!said) return file ?? (what === 'recording' ? '(The user is replying to an earlier recording of theirs.)' : null);
  const whose = !r ? 'a message in another chat' : somebodyElses(r) ? `a ${what} they forwarded, which is somebody else's` : r.from?.is_bot ? `your ${what}` : `their own ${what}`;
  return `${file ? `${file}\n` : ''}(The user is replying to ${whose}: "${said}")`;
}

// A clip the user sent becomes item #N too. It is downloaded for its exact length: that is what changing
// it costs, and Telegram's own `duration` is only what the sender's app claims. Returns { id, seconds },
// or { problem }: 'bad' = not a clip we can work with, 'lost' = it could not be fetched now.
const CLIP_MAX_MB = 20;                             // Telegram's limit for what a bot may download
const CLIP_LONGEST = MEDIA_MODELS['grok-imagine-video'].extendMaxSeconds;
async function registerClip(chatId, clip, messageId) {
  const known = db.prepare("SELECT id, seconds FROM items WHERE chat_id = ? AND tg_message_id = ? AND kind = 'video'").get(chatId, messageId);
  if (known) return known;
  const maxBytes = CLIP_MAX_MB * 1024 * 1024;
  if (clip.bytes > maxBytes) return { problem: 'bad' };
  const dl = await tg.downloadFile(clip.fileId, { maxBytes });
  if (!dl.ok) {
    log.warn('a clip a user sent could not be downloaded', { chat: chatTag(chatId), why: dl.reason });
    return { problem: /over the|too big/i.test(dl.reason ?? '') ? 'bad' : 'lost' };
  }
  const seconds = mp4Seconds(dl.buffer);
  if (seconds === null || seconds > CLIP_LONGEST + 0.1) return { problem: 'bad' };
  const now = nowSec();
  // No job and no proposal: that is what makes it the user's own clip, never one of ours.
  const r = db.prepare(
    `INSERT INTO items (chat_id, kind, tg_file_id, tg_message_id, seconds, delivered_at, created_at)
     VALUES (?, 'video', ?, ?, ?, ?, ?)
     ON CONFLICT (chat_id, tg_message_id) WHERE tg_message_id IS NOT NULL DO NOTHING`
  ).run(chatId, clip.fileId, messageId, seconds, now, now);
  return r.changes === 1 ? { id: Number(r.lastInsertRowid), seconds } : { problem: 'lost' };
}

// What else can be done with an item, as rows of buttons under it (lib/jobs.mjs puts them under a result too).
function nextRows(it) {
  const L = langOf(db, it.chat_id);
  const s = settings();
  const offer = currentOffer();
  if (it.kind !== 'video') return offer[s.videoModel]?.i2v ? [[{ text: t(L, 'btn.animate'), callback_data: `an:${it.id}` }]] : [];
  return clipModes(offer[s.videoEditModel], it.seconds).extend ? [[{ text: t(L, 'btn.longer'), callback_data: `lo:${it.id}` }]] : [];
}
const withRows = (rows) => (rows.length ? { reply_markup: { inline_keyboard: rows } } : {});

// Photos or a clip without a word: kept, and the user is told what can be done with them. No model is asked.
async function gotPhotos(chatId, ids) {
  await tg.sendMessage(chatId, t(langOf(db, chatId), 'msg.got_photo', { ids: numbers(ids) }), withRows(ids.length === 1 ? nextRows(ownItem(db, chatId, ids[0])) : []));
}
async function gotClip(chatId, clip) {
  const L = langOf(db, chatId);
  const editor = currentOffer()[settings().videoEditModel];
  const vars = { id: `#${clip.id}`, seconds: wholeSeconds(clip.seconds), max: MEDIA_MODELS['grok-imagine-video'].editMaxSeconds };
  await tg.sendMessage(chatId, !editor || clipModes(editor, clip.seconds).edit ? t(L, 'msg.got_video', vars) : t(L, 'msg.got_video_long', vars),
    withRows(nextRows(ownItem(db, chatId, clip.id))));
}

// A recording, written down (lib/voice.mjs): what was understood is shown as a reply to it, so that a wrong word
// is seen at once. null = it could not be, and the user knows why.
async function hear(chatId, p) {
  const r = await listen({ db, tg, media }, chatId, p.recording);
  const L = langOf(db, chatId);
  const html = !r.problem ? `🎤 <i>${escapeHtml(r.text)}</i>`
    : r.problem === 'long' ? t(L, 'voice.long', { min: VOICE_MAX_MINUTES, mb: VOICE_MAX_MB })
      : r.problem === 'limit' ? t(L, 'voice.limit') : r.problem === 'nothing' ? t(L, 'voice.nothing') : t(L, 'voice.lost');
  await tg.sendLong(chatId, html, { reply_parameters: { message_id: p.msg.message_id, allow_sending_without_reply: true } });
  if (r.problem) return null;
  heard.set(`${chatId}:${p.msg.message_id}`, r.text);
  if (heard.size > HEARD_KEPT) heard.delete(heard.keys().next().value);
  return r.text;
}

// The messages that belong together (lib/gather.mjs), in their place in the chat's queue, as ONE question to the
// model: what they bring by number, what somebody else wrote or said quoted, and the user's own words last. A
// clip's and a recording's download can take a while, and the user's next words are about them. `again`: the album
// these came with has had its answer already.
const WISHED = {
  picture: '(The user wrote this with /picture: they want a picture; call propose for it.)',
  video: '(The user wrote this with /video: they want a video; call propose for it.)',
};
// Something in it cannot be opened. If there is anything else to look at -- somebody's post, a photo beside it -- the
// model is asked and knows what it has not seen. The user's words alone would be answered as if it had been opened:
// they are told, and no model is asked.
const CLOSED = {
  clip: { told: 'msg.video_off', note: '(The user sent a video that could not be opened: you have not seen it.)' },
  file: { told: 'msg.photos_only', note: '(The user sent something that cannot be opened here, such as a file. You have not seen it.)' },
};
const UNHEARD = '(The user sent a recording that could not be written down: you have not heard it.)';
const CLIP_UNSEEN = '(The user is replying to a video that could not be opened: you have not seen it.)';
// When no model is asked, the chat still knows of it and of the words that came with it: "What does it say?" may come
// next. The first thing in a chat has to be the user's own line (`last` is missing), or it is not sent to a model.
const unopenedRecord = (notes, words) => (last) => [{
  role: last === undefined ? 'user' : 'assistant',
  content: [...notes, ...(words.trim() ? [`(The user wrote this with it: "${inOneLine(words)}")`] : [])].join('\n'),
}];
async function answerParts(chatId, historyId, parts, again = false) {
  const notes = new Set();
  const unseen = new Set();            // what could not be opened, for the model
  const replyTo = [];
  const photos = parts.flatMap((p) => p.ids);
  const clips = [];
  const theirs = [];
  const typed = parts.filter((p) => p.text && !p.forwarded).map((p) => p.text);
  const spoken = [];
  let unopened = null;                 // what to say about the first thing that could not be opened; '': that was said
  // From all of it together: the end of a long text alone would pass for the language they speak.
  if (typed.length) learnLanguage(ensureUser(chatId), parts[0].msg, typed.join('\n'));
  // Nothing goes to the model: the chat still knows what was sent.
  const keep = () => {
    if (unseen.size) writeDown(chatId, historyId, unopenedRecord([...unseen], typed.join('\n')));
    for (const c of clips) note(chatId, `(The user sent video #${c.id}, ${wholeSeconds(c.seconds)} s, without a caption.)`, historyId);
    if (photos.length) note(chatId, `(The user sent photo${photos.length > 1 ? 's' : ''} ${numbers(photos)} without a caption.)`, historyId);
  };

  for (const p of parts) {
    for (const n of p.notes) notes.add(n);
    replyTo.push(...p.replyTo);
    if (p.closed) {
      unseen.add(CLOSED[p.closed].note);
      unopened ??= again ? '' : t(langOf(db, chatId), CLOSED[p.closed].told);
    }
    if (p.clipReplied) {
      const c = await registerClip(chatId, p.clipReplied, p.msg.reply_to_message.message_id);
      if (c.id) { notes.add(`(The user is replying to #${c.id}, a video of ${wholeSeconds(c.seconds)} s.)`); replyTo.push(c.id); }
      else notes.add(CLIP_UNSEEN);
    }
    if (p.clip) {
      const c = await registerClip(chatId, p.clip, p.msg.message_id);
      if (!c.problem) clips.push(c);
      else {
        const L = langOf(db, chatId);
        unseen.add(CLOSED.clip.note);
        unopened ??= c.problem === 'bad' ? t(L, 'msg.video_bad', { max: CLIP_LONGEST, mb: CLIP_MAX_MB }) : t(L, 'msg.error');
      }
    }
    if (p.recording) {
      const words = await hear(chatId, p);
      if (words === null) { notes.add(UNHEARD); unopened ??= ''; }
      else if (p.recording.spoken && !(p.forwarded && somebodyElses(p.msg))) spoken.push(words);
      else theirs.push('(The user sent a recording, written down by a speech recogniser:)', quoted(words));
    }
    if (p.text && p.forwarded) {
      theirs.push(somebodyElses(p.msg) ? '(The user forwarded this message; somebody else wrote it:)' : '(The user forwarded this message, which they wrote themselves:)', quoted(p.text));
    }
  }

  const wish = parts.find((p) => p.wish)?.wish ?? null;
  const own = [...typed, ...spoken];
  if (spoken.length) learnLanguage(ensureUser(chatId), parts[0].msg, own.join('\n'));
  const blind = unopened !== null && !photos.length && !clips.length && !theirs.length;
  if (blind || (!own.length && !theirs.length && !wish)) {
    keep();
    for (const c of clips) await gotClip(chatId, c);
    if (photos.length) await gotPhotos(chatId, photos);
    if (unopened) await tg.sendMessage(chatId, unopened);
    return;
  }
  if (unopened && !parts.some((p) => p.forwarded && p.text)) await tg.sendMessage(chatId, unopened);
  const maxChars = settings().chatMaxChars;
  const chars = (forwarded) => parts.reduce((n, p) => n + (p.forwarded === forwarded ? p.text.length : 0), 0);
  if (chars(false) > maxChars * Math.min(4, Math.max(1, typed.length)) || chars(true) > maxChars * 4) {
    keep();
    await tg.sendMessage(chatId, t(langOf(db, chatId), 'msg.too_long', { n: maxChars }));
    return;
  }

  const content = [
    ...notes, ...unseen,
    ...(photos.length ? [`(The user sent ${photos.length > 1 ? 'photos' : 'a photo'}: ${numbers(photos)}.)`] : []),
    ...clips.map((c) => `(The user sent a video: #${c.id}, ${wholeSeconds(c.seconds)} s.)`),
    ...(wish ? [WISHED[wish]] : []),
    ...(parts.some((p) => p.sticker) ? ['(The user sent a sticker.)'] : []),
    ...theirs,
    ...(theirs.length && own.length ? [''] : []),
    ...typed,
    ...(spoken.length ? ['(The user spoke this; a speech recogniser wrote it down, so a word may be wrong.)', ...spoken] : []),
  ].join('\n');
  await runChat(chatId, parts[0].msg.__update_id, content, {
    // A clip is named like a photo is, so that no older photo is taken for what this is about (picturesToSee).
    text: own.join('\n'), uploaded: [...photos, ...clips.map((c) => c.id)], replyTo, historyId,
    // A smile is answered, but nobody pays a strong model for it.
    free: parts.every((p) => p.sticker),
  });
}

// One conversation at a time per chat, in order; a picture being drawn does not block talking. `historyId` is
// the saved chat the message was written in: it is in use until the answer is there, or /new would take it for
// an empty one and use it again (lib/chats.mjs newChat). Returns a promise that always resolves, or null:
// three are waiting already.
const chatQueues = new Map();
const openTurns = new Map();          // saved chat -> answers waiting or being written in it
const writing = limiter(MAX_CONCURRENT_TURNS);
function enqueueChat(chatId, historyId, fn) {
  const q = chatQueues.get(chatId) ?? { tail: Promise.resolve(), depth: 0 };
  if (q.depth >= 3) return null;
  q.depth++;
  openTurns.set(historyId, (openTurns.get(historyId) ?? 0) + 1);
  q.tail = q.tail.then(() => writing(fn)).catch(async (e) => {
    log.error('chat turn threw', errFields(e));
    try { await tg.sendMessage(chatId, t(langOf(db, chatId), 'msg.error')); } catch { /* best effort */ }
  }).finally(() => {
    q.depth--;
    if (q.depth === 0) chatQueues.delete(chatId);
    const left = openTurns.get(historyId) - 1;
    if (left > 0) openTurns.set(historyId, left); else openTurns.delete(historyId);
  });
  chatQueues.set(chatId, q);
  return q.tail;
}

// What the chat is told goes in after the answer being written now: that one is kept together with the message it
// answers. `entries`, or a function of the chat's last line that makes them.
function keepInOrder(chatId, historyId, entries) {
  const q = chatQueues.get(chatId);
  if (!q) { writeDown(chatId, historyId, entries); return; }
  track(q.tail.then(() => writeDown(chatId, historyId, entries)).catch((e) => log.error('the chat was not told', errFields(e))));
}
function writeDown(chatId, historyId, entries) {
  const list = typeof entries === 'function' ? entries(loadHistory(db, chatId, 1000, historyId).at(-1)?.content) : entries;
  if (list.length) appendHistory(db, chatId, list, historyId);
}

// Puts a message with those it belongs to, or gives it its own place in the chat's queue. Returns { later }, the
// answer to all of them; a text to send instead; or null. `fresh`: the account this message opened -- its first
// screen goes out before the answer, from the queue, so that the rest of an album does not overtake it.
const gathering = gatherer();
function take(chatId, historyId, part, fresh) {
  const joined = gathering.join(chatId, historyId, part);
  if (joined) return joined.later && { later: joined.later };             // null: refused, and told so once
  if (part.album && !part.text && !part.wish && !part.clip && !part.recording && answeredAlbums.has(part.album)) {
    // Came long after the others, which have had their answer.
    if (part.ids.length) keepInOrder(chatId, historyId, [{ role: 'assistant', content: `(The user sent photo ${numbers(part.ids)} without a caption.)` }]);
    return null;
  }
  const g = gathering.begin(chatId, historyId, part);
  // The first screen speaks the language of the first words.
  if (fresh && part.text && !part.forwarded) learnLanguage(ensureUser(chatId), part.msg, part.text);
  g.later = enqueueChat(chatId, historyId, async () => {
    if (fresh) await showScreen(chatId, ensureUser(chatId), 'start', fresh);
    const parts = await gathering.all(chatId, g);
    const [again] = parts.map((p) => albumAnswered(p.msg));
    await answerParts(chatId, historyId, parts, again);
  });
  if (g.later) return { later: g.later };
  return albumAnswered(part.msg) ? null : t(langOf(db, chatId), 'msg.busy');
}

// Albums that have had their answer: what comes late is not told the same again.
const answeredAlbums = new Map();
// Has this message's album had its answer? Says yes from the second message on.
function albumAnswered(msg) {
  if (!msg.media_group_id) return false;
  if (answeredAlbums.has(msg.media_group_id)) return true;
  answeredAlbums.set(msg.media_group_id, nowSec());
  for (const [k, at] of answeredAlbums) if (nowSec() - at > 600) answeredAlbums.delete(k);
  return false;
}

// ---- a chat turn --------------------------------------------------------------------------------
//
// WHO ANSWERS: the model the user chose, if they can pay for it now; otherwise the free one, with a line
// under the answer that says so. WHO PAYS: the free model is the house's. For a paid one the worst case is
// reserved before the call and what was really used is taken after the answer went out (lib/chat-models.mjs);
// no answer that reached the user, no charge. The model says nothing about money that is believed.

// The pictures this message is about, as the model takes them: Telegram's copy, which it keeps for good.
// Returns { pictures, lost }: one that cannot be read (over the limit, or not to be had now) is named in
// `lost`, so that the model asks for it again and not for its number.
const SEEN_PICTURE_MAX_BYTES = 4 * 1024 * 1024;
async function readPictures(chatId, rows) {
  const pictures = [];
  const lost = [];
  for (const it of rows) {
    const dl = it.tg_file_id ? await tg.downloadFile(it.tg_file_id, { maxBytes: SEEN_PICTURE_MAX_BYTES }) : { ok: false, reason: 'no copy at Telegram' };
    const mediaType = dl.ok ? sniffMime(dl.buffer) : null;
    if (mediaType) { pictures.push({ id: it.id, mediaType, data: dl.buffer.toString('base64') }); continue; }
    lost.push(it.id);
    log.info('a picture is not shown to the chat model', { chat: chatTag(chatId), item: it.id, why: dl.ok ? 'not a PNG, JPEG or WebP' : dl.reason });
  }
  return { pictures, lost };
}

// While the language is our guess, the user's own words say more about it than Telegram's setting did
// (lib/i18n.mjs learnLang). Returns the one to go on in. A language the user picked stays. `text` is what they wrote
// or said themselves, never what they forwarded.
function learnLanguage(u, msg, text) {
  const now = langOfUser(u);
  if (u.lang_picked === 1) return now;
  const lang = learnLang(text, { menus: now, home: detectLang(msg.from?.language_code) });
  if (!lang) return now;
  db.prepare('UPDATE users SET lang = ? WHERE chat_id = ? AND lang_picked = 0').run(lang, u.chat_id);
  log.info('language learned from a message', { chat: chatTag(u.chat_id), lang });
  return lang;
}

// "… is writing" while the model works. A draft lives about 30 s, so it is pushed again and again until
// the returned function stops it -- which waits for the last push, or it could land under the answer.
const WRITING_EVERY_MS = 10000;
function showWriting({ chatId, updateId, L }, name = null) {
  const draft = new DraftStream(tg, chatId, draftIdFor(updateId), { canStop: false });
  const started = Date.now();
  let last = Promise.resolve();
  const push = () => {
    const s = Math.round((Date.now() - started) / 1000);
    last = draft.push(name ? t(L, 'chat.writing', { model: escapeHtml(name), s }) : '<i>✍️ …</i>').catch(() => undefined);
  };
  push();
  const h = setInterval(push, WRITING_EVERY_MS);
  return async () => { clearInterval(h); await last; };
}

// Everything a turn needs, whichever model answers it. `seen`: { text, uploaded, replyTo, historyId, free } -- the
// user's own words, the item numbers this message is about, and the saved chat it was written in: the answer
// belongs there, also when the user has opened another one while it waited. `free`: the free model answers this,
// whatever the user chose, and there is nothing to say about that.
async function runChat(chatId, updateId, userContent, seen = {}) {
  const u = ensureUser(chatId);
  const L = langOfUser(u);
  const offer = currentOffer();
  const catalog = chatCatalog();
  const s = settingsFor(u, offer, settings());
  const historyId = seen.historyId ?? currentChat(db, chatId);
  const about = { historyId, uploaded: seen.uploaded ?? [], replyTo: seen.replyTo ?? null, text: seen.text ?? '' };

  const free = freeModelName(catalog, s);
  let pick = null;
  let foot = null;
  let down = null;                     // the name of the chosen model, when that did not respond just now
  let gone = false;
  if (!seen.free && u.chat_model && u.chat_model !== s.chatModel) {
    pick = pickOf(u, s, catalog);
    const model = escapeHtml(modelName(catalog.find((m) => m.id === u.chat_model) ?? { id: u.chat_model }));
    if (!(s.userChatModels ?? []).includes(u.chat_model)) {
      gone = true;
      foot = t(L, 'chat.foot_gone', { free: escapeHtml(free), model });
    } else if (!pick) {
      foot = t(L, 'chat.foot_down', { free: escapeHtml(free), model });
      down = model;
    } else if (!pick.vision && seesPictures(catalog, s.chatModel) && picturesToSee(db, chatId, { ...about, recent: false }).length) {
      // About a photo, which this model cannot look at and the free one can: nobody pays for "I cannot see it".
      foot = t(L, 'chat.foot_blind', { free: escapeHtml(free), model });
      pick = null;
    }
  }

  const turn = { chatId, updateId, userContent, historyId, L, lang: L, s, offer, catalog, free, pictures: [], lost: [] };
  const models = [...(pick ? [pick.id] : []), ...orderedChatModels(s)];
  if (models.some((id) => seesPictures(catalog, id))) Object.assign(turn, await readPictures(chatId, picturesToSee(db, chatId, about)));
  // No picture this is about could be opened (a file of many megabytes): nobody pays to be told that.
  const theirs = [...about.uploaded, ...(about.replyTo ?? [])];
  if (theirs.length && theirs.every((id) => turn.lost.includes(id))) pick = null;
  if (pick) {
    const r = await paidTurn(turn, pick);
    if (r.done) return;
    foot = r.foot;
    down = r.down ?? null;
  }
  const told = await freeTurn(turn, foot, down);
  if (gone && told) db.prepare('UPDATE users SET chat_model = NULL WHERE chat_id = ? AND chat_model = ?').run(chatId, u.chat_model);
}

const askOf = ({ chatId, userContent, historyId, pictures, lost }) => ({ chatId, userContent, historyId, pictures, lost });
const gateOf = (turn, paid) => chatGate(db, turn.chatId, {
  perHour: turn.s.chatPerHour, dailyBudget: turn.s.chatDailyBudget, balanceMicro: balanceNow(turn.chatId),
  rateRemaining: oona.rateLimitRemaining, rlFloor: RL_FLOOR, lang: turn.L, paid,
});

// "No answer, no charge" is the house's loss, so it has an end: after this many in a day a model rests for that user.
const UNPAID_PER_DAY = 5;
const unpaidKey = () => `chat:unpaid:${new Date().toISOString().slice(0, 10)}`;
const unpaidToday = (chatId, model) => kvGetJson(db, unpaidKey())?.[`${chatId}:${model}`] ?? 0;
const countUnpaid = (chatId, model) => kvSetJson(db, unpaidKey(), { ...kvGetJson(db, unpaidKey()), [`${chatId}:${model}`]: unpaidToday(chatId, model) + 1 });

// The chosen model answers and the user pays for it. Returns { done: true }, or { foot, down }: it could not
// answer, and why -- the free model does then. EVERY way out closes the reservation: settled after the
// answer went out, given back otherwise.
async function paidTurn(turn, pick) {
  const { chatId, updateId, L, historyId, userContent } = turn;
  const gate = gateOf(turn, true);
  if (gate.refuse) { await tg.sendLong(chatId, gate.refuse); return { done: true }; }

  const names = { free: escapeHtml(turn.free), model: escapeHtml(pick.name) };
  const low = { foot: t(L, 'chat.foot_low', names) };
  // From reading the balance to the reservation nothing waits, so nothing can change in between.
  const deps = agentDeps(chatId, turn);
  const ctx = { ...askOf(turn), models: [pick.id], maxTokens: MAX_ANSWER_TOKENS };
  const request = buildRequest(deps, ctx);
  const budget = answerBudget({ body: request.body, price: pick.price, marginE6: deps.marginE6, balanceMicro: deps.balanceMicro });
  if (!budget) return low;
  // Answers cut short by a low balance are counted apart from the others: after a top-up they say nothing any more.
  const short = budget.maxTokens < MAX_ANSWER_TOKENS;
  const tally = short ? `${pick.id}:short` : pick.id;
  if (unpaidToday(chatId, tally) >= UNPAID_PER_DAY) return short ? low : { foot: t(L, 'chat.foot_rest', names) };
  let held;
  try {
    held = reserve(db, { chatId, updateId, model: pick.id, microUsd: budget.microUsd });
  } catch (e) {
    if (e instanceof InsufficientFunds) return low;
    throw e;
  }
  if (held.duplicate) {
    log.warn('this message already has a reservation; not answered twice', { chat: chatTag(chatId), update: updateId });
    return { done: true };
  }

  let open = true;
  const giveBack = (why) => { if (open) { release(db, held.reservationId, why); open = false; } };
  const started = Date.now();
  try {
    request.body.max_tokens = budget.maxTokens;
    const stopWriting = showWriting(turn, pick.name);
    let r;
    try {
      r = await chatTurn(deps, { ...ctx, maxTokens: budget.maxTokens, request });
    } catch (e) {
      // Only a bucket that says so means "it did not run". Without one it may have, and asking another
      // model would answer the same message twice.
      const ran = !e?.bucket || e.bucket === 'unknown';
      giveBack(ran ? 'the answer was lost' : 'the model did not run');
      log.warn('paid chat turn failed', { chat: chatTag(chatId), model: pick.id, ms: Date.now() - started, ran, ...errFields(e) });
      if (!ran) return { foot: t(L, 'chat.foot_down', names), down: names.model };
      appendHistory(db, chatId, [{ role: 'user', content: userContent }], historyId);
      // What broke the answer off may have been our own line, which this text needs too: it is tried twice.
      await tg.sendLong(chatId, t(L, 'chat.paid_lost', { model: names.model }));
      return { done: true };
    } finally {
      await stopWriting();
    }

    // The balance paid for a short answer only, and the model did not get to the end of its thinking.
    if (r.failed === 'max_tokens' && short) {
      giveBack('the balance paid for too short an answer');
      countUnpaid(chatId, tally);
      return low;
    }

    // No answer, no charge: a cut-off or empty turn, a proposal that was not accepted, and a card that cannot be
    // priced are ours to pay.
    const card = priceCard(turn, r);
    const answered = !r.failed && !(r.spec && !card);
    let cost = answered ? usageMicro(r.usage, pick.price, deps.marginE6) : null;
    if (answered && cost === null) log.error('a paid answer without a readable usage; not charged', { chat: chatTag(chatId), model: pick.id, usage: JSON.stringify(r.usage ?? null).slice(0, 200) });
    if (cost !== null && cost > budget.microUsd) {
      log.error('a paid answer cost more than was reserved; charged only the reservation', { chat: chatTag(chatId), model: pick.id, cost: String(cost), reserved: String(budget.microUsd) });
      cost = budget.microUsd;
    }
    // Not to be charged: given back before anything else can go wrong.
    if (cost === null) giveBack(r.failed ? `no answer (${r.failed})` : 'an answer that is not charged');
    if (r.failed) countUnpaid(chatId, tally);
    const foot = cost === null ? null : t(L, 'chat.foot', { model: names.model, price: escapeHtml(smallMoney(cost)) });
    // What will be left: a card under this answer shows it, and the reservation is still held.
    const left = cost === null ? null : BigInt(balanceNow(chatId)) + budget.microUsd - cost;
    const sent = await deliverAnswer(turn, r, card, foot, left);
    if (cost !== null && sent) {
      const n = (v) => Number(v ?? 0);
      const written = n(r.usage.cache_creation_input_tokens);
      settle(db, held.reservationId, cost, {
        note: `chat ${pick.id} in=${n(r.usage.input_tokens)} out=${n(r.usage.output_tokens)} cached=${n(r.usage.cache_read_input_tokens)}${written > 0 ? ` written=${written}` : ''}`,
      });
      open = false;
    } else if (cost !== null) countUnpaid(chatId, tally);
    log.info('chat turn', { chat: chatTag(chatId), model: pick.id, ms: Date.now() - started, card: !!r.spec, failed: r.failed ?? null, micro: open || cost === null ? 0 : Number(cost), sent });
    return { done: true };
  } finally {
    giveBack('the answer could not be sent');
  }
}

// The free model answers, on the house. `foot` says why it is not the chosen one; `down` is the name of that one when
// it did not respond just now. Returns whether the free model did answer.
async function freeTurn(turn, foot, down) {
  const { chatId, L, s } = turn;
  const gate = gateOf(turn, false);
  if (gate.refuse) {
    // Their own model is worth another try, whatever the limits of the free one are; "again" needs the question.
    if (down) appendHistory(db, chatId, [{ role: 'user', content: turn.userContent }], turn.historyId);
    await tg.sendLong(chatId, down ? t(L, 'chat.paid_lost', { model: down }) : gate.refuse);
    return false;
  }
  const started = Date.now();
  const stopWriting = showWriting(turn);
  let r;
  try {
    r = await chatTurn(agentDeps(chatId, turn), { ...askOf(turn), models: orderedChatModels(s), maxTokens: FREE_ANSWER_TOKENS });
  } catch (e) {
    log.warn('chat turn failed', { chat: chatTag(chatId), model: s.chatModel, ...errFields(e) });
    // Every configured model was tried. Look now, not at tomorrow's check, so that somebody is told.
    if (nowSec() - chatHealth.at > 300) {
      chatHealth = { ...chatHealth, at: nowSec() };
      checkChatModel().catch((err) => log.error('chat model check failed', errFields(err)));
    }
    await stopWriting();
    // "Try again" needs the question. One the service refuses for good would only spoil the messages after it.
    if (e?.bucket !== 'permanent') appendHistory(db, chatId, [{ role: 'user', content: turn.userContent }], turn.historyId);
    await tg.sendLong(chatId, t(L, 'chat.unavailable'));
    return false;
  } finally {
    await stopWriting();
  }
  log.info('chat turn', { chat: chatTag(chatId), model: r.model ?? s.chatModel, ms: Date.now() - started, card: !!r.spec, failed: r.failed ?? null });
  await deliverAnswer(turn, r, priceCard(turn, r), foot);
  return true;
}

// The price of the card the model proposed, or null (nothing proposed, or it cannot be priced now).
function priceCard({ chatId, offer }, r) {
  if (!r.spec) return null;
  try { return quoteSpec(offer[r.spec.model], r.spec, marginE6()); } catch (e) {
    log.warn('a proposal could not be priced', { chat: chatTag(chatId), ...errFields(e) });
    return null;
  }
}

// As far as can be known: an unclear send counts as sent, a definite refusal does not.
const arrived = (x) => !!x && (x.ok === true || x.unknown === true);

// Send what the model said, then its card, and write both into the chat. `foot` goes under the text and
// never into the history: the model would copy it. `balanceMicro`: what the card shows as the balance, when
// that is not what the database says yet. Returns whether ALL of the answer reached the user.
async function deliverAnswer(turn, r, quote, foot, balanceMicro = null) {
  const { chatId, userContent, historyId, s } = turn;
  const L = langOf(db, chatId);                     // now: it may have been changed while the answer was written
  const feet = [r.limit ? t(L, r.limit.key, { n: r.limit.max }) : null, ...r.less.map((key) => t(L, key)),
    r.noCard ? t(L, 'chat.nocard') : null, r.cut && r.text ? t(L, 'chat.foot_cut') : null, foot].filter(Boolean).join('\n');
  const say = async (html, under = feet, extra = {}) => {
    const body = [html, under].filter(Boolean).join('\n\n');
    if (!body) return false;
    return (await tg.sendLong(chatId, body, { reply_markup: quickKeyboard(L), ...extra })).every(arrived);
  };

  // Part of the answer is missing: they are told, and nobody pays for it.
  const tellLost = () => tg.sendLong(chatId, t(L, 'chat.paid_lost', { model: escapeHtml(modelName(turn.catalog.find((m) => m.id === r.model) ?? { id: r.model ?? s.chatModel })) }));

  let sent;
  let said = r.text || null;
  let record = null;
  if (r.failed === 'max_tokens') {
    sent = await say(t(L, 'chat.lost_thread'));
    appendHistory(db, chatId, [{ role: 'user', content: userContent }], historyId);
    return sent;
  }
  if (r.spec && quote) {
    const created = createProposal(db, chatId, r.spec, quote, { ttlSec: s.cardTtlHours * 3600 });
    // Without words of the model's own, what goes under them stands on the card: one message, not two.
    const told = !said || await say(mdToHtml(readable(said)));
    sent = arrived(await sendCard(jobDeps(), created, { balanceMicro, foot: said ? null : feet || null }));
    const p = created.proposal;
    const what = p.mode === 'edit' ? 'a change of a video' : p.mode === 'extend' ? `${p.seconds} s more of a video` : p.kind === 'video' ? `video ${p.seconds} s, ${p.shape}` : `picture, ${p.shape}`;
    record = sent ? `(Card P${p.id} shown: ${what} — "${p.summary}" — ${priceLabel(p.price_micro)}; waiting for the user's ✅.)` : '(No card was shown.)';
    if (r.more.length) record += `\n(No card was shown for: ${r.more.map((x) => `"${x}"`).join(', ')}.)`;
    // The words above promise a card that Telegram did not take.
    if (!sent) await say(t(L, 'chat.nocard'), '');
    else if (!told) await tellLost();
    sent = sent && told;
  } else if (r.spec) {
    // Its text speaks of a card that will not come, so only the plain fact is sent.
    sent = await say(t(L, 'chat.unpriced'));
    said = null;
    record = '(The card could not be priced, so none was shown.)';
  } else if (r.failed === 'invalid' && (r.noCard || r.aboutCard)) {
    // So does this one's: what it proposed was not accepted.
    sent = await say(t(L, 'chat.invalid'), foot);
    said = null;
    record = '(No card was shown.)';
  } else {
    // A long piece of code is no use in a message: it comes as a file, after the text.
    const { md, files } = said && !r.cut ? longCode(said) : { md: said, files: [] };
    const own = said ? screenIn(said) : null;
    const screen = own && (own.which === 'prices' ? pricesScreen(ensureUser(chatId)) : privacyScreen(L));
    const words = md && !own?.alone ? mdToHtml(readable(md)) : null;
    if (own?.alone) said = screenCode(own.which);
    // Words about the card on the user's screen go out as a reply to it: that is where the button is.
    const at = r.aboutCard?.message_id ? { reply_parameters: { message_id: r.aboutCard.message_id, allow_sending_without_reply: true } } : {};
    // What it proposed with these words was not accepted: the user would wait for it.
    const failed = r.failed === 'invalid' ? t(L, 'chat.invalid') : null;
    sent = await say([words, screen?.html, failed].filter(Boolean).join('\n\n') || t(L, 'chat.ask'), feet, { ...at, ...(screen ? { reply_markup: screen.keyboard } : {}) });
    for (const f of files) sent = await sendCode(chatId, f) && sent;
    if (!sent) await tellLost();
    // Kept, or the model believes its own words.
    if (r.noCard || failed) record = '(No card was shown.)';
  }
  appendHistory(db, chatId, [
    { role: 'user', content: userContent },
    { role: 'assistant', content: [said, record].filter(Boolean).join('\n\n') || '(no reply)' },
  ], historyId);
  return sent;
}

// Code as a file; as text when Telegram will not take the file. Returns whether it arrived.
async function sendCode(chatId, { name, code }) {
  const r = await tg.sendDocument(chatId, Buffer.from(code, 'utf8'), { filename: name, contentType: 'text/plain; charset=utf-8' });
  if (arrived(r)) return true;
  log.warn('a file with code was refused; sent as text', { chat: chatTag(chatId), bytes: code.length, desc: r.description });
  return (await tg.sendLong(chatId, `<pre>${escapeHtml(code)}</pre>`)).every(arrived);
}

// What may be made now: changing clips is one more thing the admin can switch off, also for a card that is
// open already.
const sellable = (offer, s) => (s.videoEditModel === ''
  ? Object.fromEntries(Object.entries(offer).filter(([, o]) => o.info.kind !== 'video-edit')) : offer);

// ✅ on a card: everything up to the reservation is synchronous (lib/jobs.mjs beginJob), then the
// job runs in the background.
function confirmCard(chatId, updateId, proposalId) {
  const L = langOf(db, chatId);
  const b = beginJob(db, { chatId, proposalId, offer: sellable(currentOffer(), settings()), marginE6: marginE6() });
  if (b.ok) {
    note(chatId, `(The user pressed ✅ on card P${proposalId}; it is being made.)`);
    const work = b.proposal.kind === 'image'
      ? runImageJob(jobDeps(), b, { draft: new DraftStream(tg, chatId, draftIdFor(updateId), { canStop: false }) })
      : startVideoJob(jobDeps(), b);
    track(work.then((text) => (text ? tg.sendMessage(chatId, text) : null))
      .catch((e) => log.error('studio job threw', { chat: chatTag(chatId), job: b.jobId, ...errFields(e) })));
    return b.proposal.kind === 'image' ? t(L, 'toast.making') : t(L, 'toast.starting_video');
  }
  const text = refusalText(b, L);
  track((async () => {
    if (b.short) {
      note(chatId, `(The user pressed ✅ on card P${proposalId}, but the balance was short.)`);
      const promo = promoLine(L);
      await tg.sendMessage(chatId, promo ? `${text}\n\n${promo}` : text, { reply_markup: { inline_keyboard: [[{ text: t(L, 'btn.topup'), callback_data: 'nav:topup' }]] } });
    } else if (b.repriced !== undefined) {
      await setCardStatus(jobDeps(), proposalId, 'card.st.price_updated', { keepButtons: true });
      await tg.sendMessage(chatId, text);
    } else if (text) {
      await tg.sendMessage(chatId, text);
    }
  })().catch((e) => log.warn('card refusal could not be sent', errFields(e))));
  return b.short ? t(L, 'toast.short') : b.refused === 'started' || b.refused === 'raced' ? t(L, 'toast.already') : t(L, 'toast.not_made');
}

// ---- cards made by a button, without a chat model ----

// `why` is what the chat is told: "The user pressed Again on #12".
async function cardByCode(chatId, spec, { offer, s, why }) {
  let quote;
  try { quote = quoteSpec(offer[spec.model], spec, marginE6()); } catch {
    await tg.sendMessage(chatId, t(langOf(db, chatId), 'again.unavailable'));
    return;
  }
  const created = createProposal(db, chatId, spec, quote, { ttlSec: s.cardTtlHours * 3600 });
  if (!arrived(await sendCard(jobDeps(), created))) {
    await tg.sendMessage(chatId, t(langOf(db, chatId), 'again.unavailable'));
    return;
  }
  note(chatId, `(${why}; card P${created.proposal.id} shown, ${priceLabel(created.proposal.price_micro)}.)`);
}
// What the user can have now: their own settings, and what is on sale.
function onSaleFor(chatId) {
  const offer = currentOffer();
  const s = settingsFor(ensureUser(chatId), offer, settings());
  return { s, offer: sellable(offer, s) };
}

async function againCard(chatId, itemId) {
  const L = langOf(db, chatId);
  const { s, offer } = onSaleFor(chatId);
  const spec = againSpec(db, { chatId, itemId, settings: s, offer });
  if (!spec) {
    const changed = db.prepare('SELECT p.mode FROM items i JOIN proposals p ON p.id = i.proposal_id WHERE i.id = ? AND i.chat_id = ?').get(itemId, chatId)?.mode;
    await tg.sendMessage(chatId, t(L, changed && s.videoEditModel === '' ? 'msg.video_off' : 'again.cannot'));
    return;
  }
  await cardByCode(chatId, spec, { offer, s, why: `The user pressed Again on #${itemId}` });
}

// An example under 🎨 Picture or 🎬 Video. On the card stands what the button said, without its emoji.
async function exampleCard(chatId, key) {
  const L = langOf(db, chatId);
  const { s, offer } = onSaleFor(chatId);
  const summary = t(L, `ex.${key}`).replace(/^\P{L}+/u, '');
  const { spec, error } = validateProposal(db, chatId, { ...EXAMPLES[key], summary }, { offer, settings: s });
  if (error) { await tg.sendMessage(chatId, t(L, 'again.unavailable')); return; }
  await cardByCode(chatId, spec, { offer, s, why: `The user tapped the example "${summary}"` });
}

// ⏩ Make it longer: the usual number of seconds more, going on in the words the clip was made from.
async function longerCard(chatId, itemId) {
  const L = langOf(db, chatId);
  const it = ownItem(db, chatId, itemId);
  if (it?.kind !== 'video') { await tg.sendMessage(chatId, t(L, 'orig.unavailable')); return; }
  const { s, offer } = onSaleFor(chatId);
  const made = it.proposal_id ? db.prepare('SELECT prompt FROM proposals WHERE id = ?').get(it.proposal_id)?.prompt ?? '' : '';
  const { spec, error } = validateProposal(db, chatId, {
    kind: 'video', mode: 'extend', sources: [it.id], shape: 'same', summary: t(L, 'longer.summary'), prompt: `${[...made].slice(0, 3500).join('')}\n${GO_ON}`.trim(),
  }, { offer, settings: s });
  if (error) { await tg.sendMessage(chatId, t(L, 'again.unavailable')); return; }
  await cardByCode(chatId, spec, { offer, s, why: `The user pressed ⏩ Make it longer under #${it.id}` });
}

// 🎬 Bring it to life: the free model looks at the picture and proposes movement that suits it. Nobody pays for
// that, whatever model they chose.
async function animateItem(chatId, updateId, itemId) {
  const L = langOf(db, chatId);
  const it = ownItem(db, chatId, itemId);
  if (!it || it.kind === 'video') { await tg.sendMessage(chatId, t(L, 'orig.unavailable')); return; }
  const historyId = currentChat(db, chatId);
  const wish = `(The user pressed 🎬 Bring it to life under #${it.id}: call propose for a video that starts from it, with movement that suits what it shows. Ask nothing.)`;
  const queued = enqueueChat(chatId, historyId, () => runChat(chatId, updateId, wish, { replyTo: [it.id], historyId, free: true }));
  if (!queued) { await tg.sendMessage(chatId, t(L, 'msg.busy')); return; }
  await queued;
}

// ---------------------------------------------------------------------------
// Payments by Telegram Stars (lib/stars.mjs), and messages to the admins
// ---------------------------------------------------------------------------

// Telegram has taken the Stars. Credit once (keyed on Telegram's charge id), and say so. A credit
// that cannot be made is an ERROR for the admins -- the user paid -- and the user is told it will
// be sorted out, never that it failed silently.
//
// SYNCHRONOUS, and called from the poll loop BEFORE the update is claimed (see there): a restart
// can then only make it run twice, and the charge id makes the second run "already credited". A
// throw here (the database, not the payment) is NOT turned into "could not be credited" -- the
// loop fetches the same update again until it goes through.
// Returns { chargeId } for a payment that is credited -- now or by an earlier delivery -- whose user
// is then told by notifyStarsPaid (lib/stars.mjs), or { text } for one that could not be credited.
function handleStarsPaid(chatId, sp, from = null) {
  const L = langOfUser(ensureUser(chatId, from));
  const r = creditStarsPayment(db, { chatId, sp });
  const chargeId = String(sp?.telegram_payment_charge_id ?? '');
  if (r.credited) {
    log.info('stars payment credited', { chat: chatTag(chatId), stars: r.stars, micro: Number(r.micro) });
    // The admins hear about every Stars payment, as webcrafter's do. Fire-and-forget: a slow or
    // dead Telegram must never delay the user's own "Paid" or the poll loop.
    for (const a of ADMIN_CHATS) {
      tg.sendMessage(a, `⭐ Stars payment: ${escapeHtml(String(r.stars))} ⭐ = $${escapeHtml(microUsdToString(r.micro, 2))} credited to chat ${chatId}.`)
        .catch(() => undefined);
    }
    return { chargeId };
  }
  // A second delivery of a payment already credited: "✅ Paid" if its user was never told, nothing if
  // they were. Never "already credited" -- right after paying that reads like an error.
  if (r.duplicate) return { chargeId };
  log.error('STARS PAYMENT NOT CREDITED -- the user paid; credit or refund by hand', {
    chat: chatTag(chatId), stars: sp?.total_amount ?? null, charge: String(sp?.telegram_payment_charge_id ?? '').slice(0, 24), why: r.refused,
  });
  for (const a of ADMIN_CHATS) {
    tg.sendMessage(a, `⚠️ A Stars payment of ${escapeHtml(String(sp?.total_amount ?? '?'))} ⭐ from chat ${chatId} could not be credited: ${escapeHtml(String(r.refused))}. Credit or refund it on admin.pc.am → PcoinAiBot → Payments.`)
      .catch(() => undefined);
  }
  return { text: t(L, 'stars.not_credited') };
}

// One chat message, from its durable claim (lib/inbox.mjs): started exactly once, marked done after.
// A turn that was queued, or cut off, when the process ended is dealt with at the next start.
//
// handleMessage returns a text to send, or { later }: an answer being written in the chat's own queue. That
// can take minutes, so it does not keep this place (lib/turns.mjs): the turn is over when the answer is.
function runTurn(msg) {
  return async () => {
    if (!startTurn(db, msg.__update_id)) return;
    let answer = null;
    try {
      const reply = await handleMessage(msg);
      // A text goes out without this place too: somebody who writes too fast is held back by Telegram for up to
      // half a minute, and two dozen such replies would leave no place for anybody else.
      answer = reply?.later ?? (reply ? tg.sendLong(msg.chat.id, reply) : null);
    } catch (e) {
      log.error('handler threw', errFields(e));
      try { await tg.sendMessage(msg.chat.id, t(langOf(db, msg.chat.id), 'msg.error')); }
      catch { /* best effort */ }
    } finally {
      if (answer) track(answer.finally(() => finishTurn(db, msg.__update_id)));
      else finishTurn(db, msg.__update_id);
    }
  };
}

// "✅ Paid", once Telegram accepts it (lib/stars.mjs). Never awaited by the poll loop.
const notifying = new Set();
function tellPaid(chargeId) {
  return track(notifyStarsPaid({ db, tg }, chargeId, { inFlight: notifying })
    .then((r) => { if (r.sent === false) log.warn('payment reply not sent yet; the sweep retries it', { error: r.error }); })
    .catch((e) => log.warn('payment reply failed; the sweep retries it', errFields(e))));
}

// A message that starts with SUPPORT (the /paysupport text asks for it), or /support with words, goes to the
// admins -- with the screenshot or file it came with.
async function relaySupport(chatId, msg, text) {
  const who = (await telegramNames([chatId]).catch(() => ({})))[chatId] ?? String(chatId);
  const u = ensureUser(chatId);
  let told = 0;
  for (const a of ADMIN_CHATS) {
    const r = await tg.sendMessage(a, `🆘 <b>Support</b> from ${escapeHtml(who)} (<code>${chatId}</code>, balance ${balanceLabel(u.balance_micro_usd)}):\n\n${escapeHtml(text.slice(0, 3000))}`).catch(() => ({ ok: false }));
    if (!r.ok) continue;
    told++;
    if (msg.photo || msg.video || msg.document) {
      await tg.call('forwardMessage', { chat_id: a, from_chat_id: chatId, message_id: msg.message_id }).catch(() => undefined);
    }
  }
  log.info('support message relayed', { chat: chatTag(chatId), admins: told });
  return t(langOfUser(u), told ? 'support.passed' : 'support.failed');
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------
// Commands and the screen each of them shows (showScreen).
const SCREEN_OF = new Map(Object.entries({
  help: 'help', balance: 'balance', new: 'clear', clear: 'clear', chats: 'chats', invite: 'invite', language: 'language', lang: 'language', models: 'models',
  model: 'models', prices: 'prices', price: 'prices', pricelist: 'prices', privacy: 'privacy', topup: 'topup', pcn: 'topup_pcn', topup_pcn: 'topup_pcn', wpcn: 'topup_wpcn', topup_wpcn: 'topup_wpcn',
}));
// Those that say what is wanted, under the names other bots have taught people: with words they are a request.
const WISH_OF = new Map(Object.entries({
  picture: 'picture', image: 'picture', imagine: 'picture', img: 'picture', draw: 'picture', pic: 'picture', photo: 'picture', generate: 'picture',
  video: 'video', animate: 'video',
}));
const COMMANDS = new Set([...SCREEN_OF.keys(), ...WISH_OF.keys(), 'start', 'menu', 'paysupport', 'support', 'stats', 'stop']);

async function handleMessage(msg) {
  // `from` CAN BE ABSENT -- channel posts and anonymous admins carry
  // sender_chat. State keyed on message.from.id would collide or crash.
  const chat = msg.chat;
  if (!chat || chat.type !== 'private') return null;     // DM-only
  if (msg.from?.is_bot) return null;                     // never answer a bot
  if (msg.is_automatic_forward) return null;             // nor our own announcements
  const chatId = chat.id;

  // A Stars payment never gets here: the poll loop credits it before the update is claimed.
  if (msg.successful_payment) return null;

  // Before the account exists, speak the language Telegram says they use.
  const guess = () => {
    const r = db.prepare('SELECT lang FROM users WHERE chat_id = ?').get(chatId);
    return isLang(r?.lang) ? r.lang : detectLang(msg.from?.language_code);
  };

  const pictures = collectPictures(msg);
  const clip = clipOf(msg);
  const recording = recordingOf(msg);
  const text = String(msg.text ?? msg.caption ?? msg.sticker?.emoji ?? '').trim();
  const onlyWords = !pictures.length && !clip && !recording;
  const other = cannotOpen(msg);
  if (!text && onlyWords && !other) return null;         // a service message, such as a pinned one

  // A COMMAND IS THE WHOLE FIRST WORD, so /topup_pcn cannot be swallowed by /topup, and "/home/me/a.txt is
  // gone" is a question. What somebody else wrote is never one.
  const forwarded = !!msg.forward_origin;
  const command = forwarded ? null : /^\/(\w{1,32})(?:@\w+)?(?=\s|$)/.exec(text)?.[1].toLowerCase() ?? null;
  const rest = command === null ? text : text.replace(/^\S+\s*/, '');
  const wish = WISH_OF.get(command) ?? null;

  // THE ALLOW-LIST. Empty means the bot answers nobody -- that is the launch
  // gate, not a bug. Checked BEFORE an account (and its welcome gift) exists.
  if (!mayUse(chatId)) {
    return COMMANDS.has(command) || isTxHash(text) ? t(guess(), 'msg.not_open') : null;
  }

  // The account. An invite link opens the bot with "/start r<inviter>"; only the message that
  // CREATES the account can record it (lib/rewards.mjs).
  const acct = account(chatId, msg.from, command === 'start' ? parseInvite(rest.split(/\s/, 1)[0]) : null);
  const u = acct.user;
  let L = langOfUser(u);
  const fresh = acct.created ? acct : null;
  // Someone new whose first message is not /start still sees what the bot does -- and their gift.
  const welcome = async () => { if (fresh) await showScreen(chatId, ensureUser(chatId), 'start', fresh); };

  // Intercept a bare 0x + 64 hex ABOVE the agent even while wPCN is off: a
  // payment receipt is not a picture request.
  if (isTxHash(text)) {
    await welcome();
    return handleTxHash(chatId, text, L);
  }
  if (command === 'start' || command === 'menu') return showScreen(chatId, u, 'start', fresh);

  // A tapped keyboard button arrives as its text. It is a screen, never a chat turn. /video alone is one too, but
  // not as a reply: then it is about what it replies to.
  const screen = SCREEN_OF.get(command) ?? (wish && !rest && onlyWords && !msg.reply_to_message ? wish : null) ?? (forwarded ? null : quickAction(text));
  if (screen) {
    await welcome();
    return showScreen(chatId, u, screen);
  }
  if (command === 'stop') {
    await welcome();
    return t(L, 'msg.nothing_to_stop');
  }
  if (command === 'stats' && ADMIN_CHATS.has(chatId)) return statsText();
  // A message to the people who run the bot (the /paysupport text says how): passed to the admin chats, never
  // to the agent. In capitals, or with a colon: "Support vector machines, please" is a question like any other.
  const support = command === 'support' || command === 'paysupport' ? rest
    : !forwarded && (/^SUPPORT(?![\p{L}\p{N}])/u.test(text) || /^support\s*:/i.test(text)) ? text : null;
  if (support !== null) {
    await welcome();
    if (support) return relaySupport(chatId, msg, support);
    // The admin's own text if they wrote one; the built-in one is said in the user's language.
    const txt = settings().paySupportText;
    return txt.trim() === DEFAULT_PAY_SUPPORT.trim() ? t(L, 'paysupport.default') : escapeHtml(txt);
  }
  // A dead command never reaches the agent, unless there is a question behind it.
  if (command !== null && !wish && !rest && onlyWords) {
    await welcome();
    return t(L, 'msg.no_command');
  }

  // ---- the assistant ----
  const words = wish ? rest : text;
  // A PDF with words under it: answering the words alone would look as if it had been read. A forwarded one, or one in
  // an album, is looked at together with what it came with (answerParts).
  const canChangeClips = clipEditor(settings()) !== null;
  const closed = other ? 'file' : clip && !canChangeClips ? 'clip' : null;
  if (closed && !forwarded && !msg.media_group_id) {
    if (words) L = learnLanguage(u, msg, words);
    keepInOrder(chatId, currentChat(db, chatId), unopenedRecord([CLOSED[closed].note], words));
    await welcome();
    return t(L, CLOSED[closed].told);
  }
  const historyId = currentChat(db, chatId);
  const ids = pictures.map((fid) => registerUpload(chatId, fid, msg.message_id)).filter((id) => id !== null);
  if (ids.length && !words && !wish && !forwarded && !msg.media_group_id) {
    // One photo and no word: that needs no model, so it does not wait for the answer being written.
    keepInOrder(chatId, historyId, [{ role: 'assistant', content: `(The user sent photo ${numbers(ids)} without a caption.)` }]);
    await welcome();
    await gotPhotos(chatId, ids);
    return null;
  }

  const reply = msg.reply_to_message;
  const item = itemFromReply(chatId, msg);
  // A reply to a clip that is not an item yet (from before 2026-09-26, or sent while clips were off).
  const unknownClip = !item && reply?.chat?.id === chatId ? clipOf(reply) : null;
  const clipReplied = canChangeClips ? unknownClip : null;
  const replyTo = item ? [item] : clipReplied ? [] : itemsNamedIn(chatId, msg);
  // What stands under a picture of ours says nothing new; what the user wrote under theirs, or marked, does.
  const ours = (item || clipReplied) && reply.from?.is_bot && !msg.quote?.text;
  return take(chatId, historyId, {
    msg, text: words, ids, clip: closed ? null : clip, closed, clipReplied, recording, wish, replyTo,
    notes: [replyTo.length ? `(The user is replying to ${numbers(replyTo)}.)` : null, unknownClip && !clipReplied ? CLIP_UNSEEN : null,
      ours ? null : quotedText(chatId, msg)].filter(Boolean),
    sticker: !!msg.sticker, forwarded: forwarded && !msg.sticker, typed: typeof msg.text === 'string' && !forwarded, starts: !!reply || command !== null,
    album: msg.media_group_id ?? null,
  }, fresh);
}

function statsText() {
  const st = poolStats(db);
  const dep = db.prepare('SELECT status, COUNT(*) n FROM pcn_deposits GROUP BY status').all();
  const s = settings();
  const offer = currentOffer();
  const running = db.prepare("SELECT kind, COUNT(*) n FROM media_jobs WHERE state = 'running' GROUP BY kind").all();
  const openCards = db.prepare("SELECT COUNT(*) n FROM proposals WHERE state = 'open'").get().n;
  const calls = kvGetJson(db, `studio:chatcalls:${new Date().toISOString().slice(0, 10)}`)?.n ?? 0;
  const paid = paidChatSince(Math.floor(nowSec() / 86400) * 86400);
  const choices = paidChoices(chatCatalog(), s);
  return [
    '<b>Rail status</b>',
    `pool: ${st.issued} issued / ${st.total} (free ${st.free}, index ${st.minIndex}-${st.maxIndex})`,
    `deposits: ${dep.length ? dep.map((d) => `${d.status}=${d.n}`).join(' ') : 'none yet'}`,
    `wPCN: ${WPCN_ENABLED ? `enabled · ${tagsUsed(db)} payment codes given out · waiting for a person: ${reviewsWaiting(db)}` : 'off'}`,
    '',
    '<b>Studio</b>',
    `chat: ${orderedChatModels(s).map((m) => escapeHtml(m)).join(' → ')} — ${chatHealth.ok === true ? 'OK' : chatHealth.ok === false ? `FAILING (${escapeHtml(chatHealth.why ?? '')})` : `unchecked (${escapeHtml(chatHealth.why ?? '')})`}`,
    `picture: ${escapeHtml(s.pictureModel)} ${offer[s.pictureModel] ? 'on sale' : 'NOT ON SALE'}`,
    `video: ${escapeHtml(s.videoModel)} ${s.videoSeconds} s ${escapeHtml(s.videoResolution)} ${offer[s.videoModel] ? 'on sale' : 'NOT ON SALE'}`,
    `changing videos: ${s.videoEditModel ? `${escapeHtml(s.videoEditModel)} ${clipEditor(s, offer) ? 'on sale' : 'NOT ON SALE'}` : 'off'} · clip links ${links ? 'on' : 'off'}`,
    `running: ${running.length ? running.map((r) => `${r.kind}=${r.n}`).join(' ') : 'nothing'} · open cards: ${openCards}`,
    `chat messages today: ${calls} of ${s.chatDailyBudget} free`,
    `paid chat today: ${paid.n} answers, ${escapeHtml(smallMoney(paid.micro))} · ${choices.length} of ${(s.userChatModels ?? []).length} paid models on offer`,
  ].join(NEWLINE);
}

// ---------------------------------------------------------------------------
// The admin's studio settings (admin.pc.am → PcoinAiBot, through lib/admin-api.mjs)
// ---------------------------------------------------------------------------
function studioChoices(chatInfo) {
  const offer = currentOffer();
  const label = (micro) => priceLabel(micro);
  // One price OonaCode does not give must not take the whole admin page down.
  const ours = (usd) => { try { return label(usdToMicro(usd(), marginE6())); } catch { return null; } };
  return {
    chat: chatInfo.models.map((m) => m.id),
    chatCatalog: chatInfo.models,
    chatSource: chatInfo.source,
    chatFetchedAt: chatInfo.fetchedAt,
    chatError: chatInfo.error,
    // `editPrice` is null when the model cannot change a picture now.
    picture: mediaChoices(offer, 'image').map((id) => ({
      id, label: MEDIA_MODELS[id].label,
      price: label(usdToMicro(priceFor(offer[id], { kind: 'image' }).usd, marginE6())),
      editPrice: ours(() => priceFor(offer[id], { kind: 'image', inputs: 1 }).usd),
    })),
    video: mediaChoices(offer, 'video').map((id) => ({
      id, label: MEDIA_MODELS[id].label,
      durations: videoDurations(offer[id]),
      resolutions: Object.keys(offer[id].t2v.pricing.tiers).map((res) => ({
        id: res, perSecond: label(usdToMicro(priceFor(offer[id], { kind: 'video', seconds: 1, resolution: res }).usd, marginE6())),
      })),
      fromPhoto: !!offer[id].i2v,
    })),
    // A second of a changed clip is paid twice, read and made again; the seconds added to one are made, and
    // the clip they continue is read.
    videoEdit: mediaChoices(offer, 'video-edit').map((id) => ({
      id, label: MEDIA_MODELS[id].label,
      resolutions: Object.keys(offer[id].video.pricing.tiers).map((res) => {
        const usd = (mode, seconds) => priceFor(offer[id], { kind: 'video', mode, seconds, sourceSeconds: 1, resolution: res }).usd;
        return {
          id: res, perSecond: ours(() => usd('edit', 0)),
          addedPerSecond: ours(() => usd('extend', 1) - usd('extend', 0)), readPerSecond: ours(() => usd('extend', 0)),
        };
      }),
    })),
    listingFresh: Object.keys(offer).length > 0,
  };
}

async function saveStudioSettings(input) {
  const cur = settings();
  const next = mergeSettingsInput(cur, input && typeof input === 'object' ? input : {});
  // Instructions saved unchanged from the built-in text are stored as "use the built-in ones", so
  // they keep following the code's version.
  if (next.chatPrompt.trim() === DEFAULT_CHAT_PROMPT.trim()) next.chatPrompt = '';
  const liveChat = await fetchLiveChatModels({ fresh: true });
  const curChain = orderedChatModels(cur);
  const nextChain = orderedChatModels(next);
  const chainChanged = JSON.stringify(curChain) !== JSON.stringify(nextChain);
  const paidChanged = JSON.stringify(cur.userChatModels) !== JSON.stringify(next.userChatModels);
  if ((chainChanged || paidChanged) && !liveChat.models.length) {
    return { ok: false, problems: [`could not fetch live OonaCode model list (${liveChat.error || 'empty list'}); nothing changed`] };
  }
  // Checked against OonaCode's live list, prices included. A list that was not touched (only the prompt or
  // the payments were saved) stays valid even if OonaCode has retired a model on it or taken its price
  // away: a bare id is not checked further.
  const kept = new Set([...(chainChanged ? [] : curChain), ...(paidChanged ? [] : cur.userChatModels ?? [])]);
  const chatChoices = [...liveChat.models.filter((m) => !kept.has(m.id)), ...kept];
  const problems = settingsProblems(next, { offer: currentOffer(), chatChoices });
  if (problems.length) return { ok: false, problems };
  // Test every newly added model live, free chain and paid list alike (in parallel, bounded by
  // OonaCodeClient), so no model gets in unless it actually calls the `propose` tool.
  const before = new Set([...curChain, ...(cur.userChatModels ?? [])]);
  const toTest = [...new Set([...nextChain, ...next.userChatModels])].filter((m) => !before.has(m));
  if (toTest.length) {
    const results = await Promise.all(toTest.map(async (m) => ({ model: m, res: await testChatModel(oona, m) })));
    const failedTests = results.filter((r) => r.res.ok !== true);
    if (failedTests.length) {
      return {
        ok: false,
        problems: failedTests.map((r) => `${r.model} did not propose anything when tested (${r.res.why ?? 'no tool call'}); kept previous models`),
      };
    }
  }
  const saved = saveSettings(db, next);
  // What changed, by name (the instructions can be long: their length, not their text).
  const changed = Object.keys(saved).filter((k) => JSON.stringify(saved[k]) !== JSON.stringify(cur[k]))
    .map((k) => (k === 'chatPrompt' ? `chatPrompt(${String(saved[k]).length} chars)` : `${k}=${JSON.stringify(saved[k])}`));
  log.info('studio settings changed', { changed: changed.join(' ') || '(nothing)' });
  if (next.chatModel !== cur.chatModel) chatHealth = { model: next.chatModel, ok: true, why: null, at: nowSec() };
  return { ok: true, settings: saved };
}

// Everything the admin pages show about the studio.
async function studioGet({ fresh = false } = {}) {
  const s = settings();
  const chatInfo = await fetchLiveChatModels({ fresh });
  const today = new Date().toISOString().slice(0, 10);
  const count = (sql, ...a) => db.prepare(sql).get(...a).n;
  const since = nowSec() - 86400;
  const paidChat = paidChatSince(since);
  return {
    settings: s,
    defaults: { ...DEFAULT_SETTINGS, margin: SETTINGS_BASE.margin, chatPrompt: DEFAULT_CHAT_PROMPT },
    choices: studioChoices(chatInfo),
    chatHealth,
    stats: {
      chatToday: kvGetJson(db, `studio:chatcalls:${today}`)?.n ?? 0,
      cardsDay: count('SELECT COUNT(*) n FROM proposals WHERE created_at > ?', since),
      openCards: count("SELECT COUNT(*) n FROM proposals WHERE state = 'open'"),
      picturesDay: count("SELECT COUNT(*) n FROM items WHERE kind = 'image' AND job_id IS NOT NULL AND created_at > ?", since),
      videosDay: count("SELECT COUNT(*) n FROM items WHERE kind = 'video' AND job_id IS NOT NULL AND created_at > ?", since),
      // Answers of paid chat models, and what users paid for them (micro-USD).
      paidChatDay: paidChat.n,
      paidChatMicroDay: paidChat.micro,
      running: count("SELECT COUNT(*) n FROM media_jobs WHERE state = 'running'"),
      failedDay: count("SELECT COUNT(*) n FROM media_jobs WHERE state IN ('failed','unknown') AND created_at > ?", since),
      spentDay: db.prepare("SELECT COALESCE(-SUM(delta_micro_usd), 0) n FROM ledger WHERE kind = 'ai_turn' AND created_at > ?").get(since).n,
      giftsTodayMicro: Number(giftsToday(db)),
    },
  };
}

// What the chat model would receive right now for this user and message -- built by the SAME code
// a real turn uses (lib/studio.mjs buildRequest), so the preview cannot drift from the truth.
function studioPreview({ chatId, text }) {
  const u = db.prepare('SELECT * FROM users WHERE chat_id = ?').get(chatId);
  if (!u) return { error: `no user ${chatId}` };
  const offer = currentOffer();
  const catalog = chatCatalog();
  const s = settingsFor(u, offer, settings());
  const pick = pickOf(u, s, catalog);
  const { body } = buildRequest(agentDeps(chatId, { s, offer, catalog, lang: langOfUser(u) }), {
    chatId, historyId: currentChat(db, chatId), userContent: String(text || 'make me a picture of a cat'),
    models: pick ? [pick.id] : orderedChatModels(s), maxTokens: pick ? MAX_ANSWER_TOKENS : FREE_ANSWER_TOKENS,
  });
  return { model: body.model, system: body.system, messages: body.messages };
}

// The latest cards and what became of them.
function studioJobs(limit = 50) {
  return db.prepare(
    `SELECT p.id, p.chat_id, p.kind, p.model, p.api_model, p.shape, p.mode, p.seconds, p.source_seconds, p.resolution, p.summary,
            p.price_micro, p.state, p.created_at, p.decided_at, j.state AS job_state, j.credits, j.error, i.id AS item_id
       FROM proposals p
       LEFT JOIN media_jobs j ON j.proposal_id = p.id
       LEFT JOIN items i ON i.proposal_id = p.id AND i.kind IN ('image','video')
      ORDER BY p.id DESC LIMIT ?`
  ).all(Math.min(200, Math.max(1, Number(limit) || 50)));
}

// Stars, for the Payments page: our books, and Telegram's.
async function starsAdmin() {
  const payments = db.prepare(
    `SELECT id, chat_id, stars, micro_usd, created_at, refunded_at, refund_note, refund_state, refund_started_at, charge_id
       FROM stars_payments ORDER BY id DESC LIMIT 200`
  ).all();
  const totals = db.prepare(
    `SELECT COUNT(*) n, COALESCE(SUM(stars),0) stars, COALESCE(SUM(micro_usd),0) micro,
            COALESCE(SUM(CASE WHEN refunded_at IS NOT NULL THEN stars END),0) refunded_stars
       FROM stars_payments`
  ).get();
  const invoices = db.prepare("SELECT state, COUNT(*) n FROM stars_invoices GROUP BY state").all();
  const telegram = await starsReport(tg).catch((e) => ({ ok: false, error: e.message }));
  return { payments, totals, invoices, telegram, packages: starsPackages(settings()) };
}

// ---------------------------------------------------------------------------
// The poll loop
// ---------------------------------------------------------------------------
const HEARTBEAT = cfg.strOr('BOT_HEARTBEAT_FILE', '/var/lib/pcnaibot/bot-heartbeat.json');

async function writeBotHeartbeat(fields) {
  const payload = JSON.stringify({ at: nowSec(), ...fields });
  try {
    writeFileSync(`${HEARTBEAT}.tmp`, payload);
    renameSync(`${HEARTBEAT}.tmp`, HEARTBEAT);
  } catch (e) { log.warn('could not write bot heartbeat', errFields(e)); }
}

// The tap-to-select menu.
//
// Registered with BotCommandScopeAllPrivateChats, and the ADMIN list is a
// SEPARATE per-chat scope -- a single global list would show admin commands to
// everybody, which is both confusing and an invitation.
//
// Telegram CACHES this list per chat and only refreshes it on that user's next
// /start, which is why /clear and /stop are still ANSWERED though no longer listed.
//
// One list per language (commandsFor), published for each Telegram language_code, English as the
// default. A user who picks a language in the bot gets their own per-chat list (setLanguage).
// Telegram asks every bot that takes Stars to answer /paysupport.
async function publishCommands() {
  const r = await tg.setMyCommands(commandsFor('en'), { type: 'all_private_chats' });
  if (!r.ok) log.warn('setMyCommands (public) failed', { desc: r.description });
  for (const code of LANG_CODES.filter((c) => c !== 'en')) {
    const x = await tg.setMyCommands(commandsFor(code), { type: 'all_private_chats' }, code);
    if (!x.ok) log.warn('setMyCommands (language) failed', { lang: code, desc: x.description });
  }
  log.info('command menu published', { languages: LANG_CODES.length });

  // Admin commands are scoped to each admin's own chat, never global -- in the admin's language.
  for (const id of ADMIN_CHATS) {
    const a = await tg.setMyCommands(commandsFor(langOf(db, id), true), { type: 'chat', chat_id: id });
    if (!a.ok) log.warn('setMyCommands (admin scope) failed', { desc: a.description });
  }
}

// A user who chose a language has a "/" list of their own at Telegram, which wins over the general one and
// would go on showing the commands of that day. So when the list changes, everybody's is renewed, once and
// slowly: nobody's message waits for this.
async function renewUserCommands() {
  const version = createHash('sha256').update(JSON.stringify(LANG_CODES.map((c) => commandsFor(c)))).digest('hex').slice(0, 16);
  if (kvGetJson(db, 'tg:user-commands')?.version === version) return;
  const users = db.prepare('SELECT chat_id AS id FROM users WHERE lang IS NOT NULL ORDER BY chat_id').all().filter((u) => !ADMIN_CHATS.has(u.id));
  let renewed = 0;
  for (const { id } of users) {
    if (stopping) return;
    const r = await tg.setMyCommands(commandsFor(langOf(db, id)), { type: 'chat', chat_id: id }).catch(() => ({ ok: false }));
    if (r.ok) renewed++;                            // not for one who has blocked the bot
    await new Promise((go) => setTimeout(go, 200));
  }
  kvSetJson(db, 'tg:user-commands', { version, at: nowSec() });
  log.info('command menus of the users renewed', { renewed, of: users.length });
}

// What Telegram shows about the bot before anybody presses Start: the line on its page (and beside a
// shared link), and the text in the empty chat. One pair per language, English for everybody else.
// Asked first and set only when it differs: Telegram limits how often these may change.
async function publishProfile() {
  let changed = 0;
  for (const code of LANG_CODES) {
    const of = code === 'en' ? {} : { language_code: code };
    for (const [what, field, text] of [
      ['ShortDescription', 'short_description', t(code, 'profile.about')],
      ['Description', 'description', t(code, 'profile.description')],
    ]) {
      const now = await tg.call(`getMy${what}`, of);
      if (!now.ok || now.result?.[field] === text) continue;
      const r = await tg.call(`setMy${what}`, { ...of, [field]: text });
      if (r.ok) changed++;
      else log.warn('the text on the bot\'s page was not set', { what, lang: code, desc: r.description });
    }
  }
  if (changed) log.info('texts on the bot\'s page set', { changed });
}

// Display names for the admin Users page. The bot stores no names, so ask
// Telegram, and remember the answer for an hour -- the page reloads often and
// a user's name rarely changes.
const nameCache = new Map();
async function telegramNames(chatIds) {
  const out = {};
  const now = Date.now();
  await Promise.all(chatIds.map(async (id) => {
    const hit = nameCache.get(id);
    if (hit && now - hit.at < 3600000) { out[id] = hit.name; return; }
    const r = await tg.call('getChat', { chat_id: id }, { timeoutMs: 5000 }).catch(() => null);
    if (!r || !r.ok) return;
    const c = r.result || {};
    const name = [[c.first_name, c.last_name].filter(Boolean).join(' '), c.username ? `@${c.username}` : '']
      .filter(Boolean).join(' ') || null;
    nameCache.set(id, { name, at: now });
    out[id] = name;
  }));
  return out;
}

// A button from before 2026-09-26: `mj:<job>:<action>` under a picture, `m:<model>` on the model
// list, `stop:` on a streaming answer. Answered, never charged.
async function legacyButton(chatId, data) {
  const L = langOf(db, chatId);
  if (data.startsWith('mj:') && data.endsWith(':file')) {
    const j = db.prepare('SELECT * FROM media_jobs WHERE id = ? AND chat_id = ?').get(Number(data.split(':')[1]), chatId);
    if (j?.result_url && (j.result_expires_at ?? 0) > nowSec()) {
      try {
        const bytes = await media.download(j.result_url);
        await tg.sendDocument(chatId, bytes, { filename: `${j.model}-${j.id}.${j.kind === 'video' ? 'mp4' : 'png'}`, contentType: j.kind === 'video' ? 'video/mp4' : 'image/png' });
        return;
      } catch { /* fall through */ }
    }
    await tg.sendMessage(chatId, t(L, 'legacy.expired_file'));
    return;
  }
  await tg.sendMessage(chatId, t(L, 'legacy.old_button'), { reply_markup: quickKeyboard(L) });
}

const STARTED_AT = nowSec();   // in the heartbeat: see lib/heartbeat.mjs

async function main() {
  // A deploy lets running work finish (lib/shutdown.mjs): no new updates, nothing queued started,
  // running turns get DRAIN_TIMEOUT_MS -- inside the unit's `docker stop -t 20` -- then exit 0.
  let adminServer = null;
  installShutdown({
    log,
    stop: () => gracefulStop({
      turns,
      log,
      timeoutMs: DRAIN_TIMEOUT_MS,
      stopIntake: () => {
        stopping = true;
        for (const h of timers) clearInterval(h);
        adminServer?.close();
      },
      finalize: async () => {
        await writeBotHeartbeat({ ...(lastBeat ?? {}), stopping: true, in_flight: turns.running.size, waiting: turns.waiting.length });
        await links?.close();
        db.close();
      },
    }),
  });

  const me = await tg.getMe();
  if (!me.ok) { log.error('getMe failed; refusing to start', { desc: me.description }); process.exit(1); }
  // Verify privacy mode from getMe, NOT from the BotFather screen.
  log.info('bot identity', {
    username: me.result.username,
    can_read_all_group_messages: me.result.can_read_all_group_messages,
  });
  if (me.result.can_read_all_group_messages === true) {
    log.warn('PRIVACY MODE IS OFF -- this bot would see every message in any group it is added to. Turn it ON in BotFather.');
  }
  BOT_USERNAME = me.result.username ?? null;

  // A RESTART ENDS EVERY TURN -- but not every JOB. First: whatever was being made. A picture being
  // drawn, or a clip whose job id was never recorded, is HELD (it may have been made and charged)
  // and its owner told; a clip with a job id keeps going and the poller finishes it.
  const recovered = recoverAfterRestart(jobDeps());
  // Then the rest, as before: locks from the old process, and open reservations that belong to
  // nothing still running.
  const unlocked = db.prepare('UPDATE users SET busy_at = NULL WHERE busy_at IS NOT NULL').run().changes;
  const stillMaking = runningReservationIds(db);
  const orphans = db.prepare("SELECT id FROM reservations WHERE state = 'open'").all().filter((r) => !stillMaking.has(r.id));
  for (const r of orphans) release(db, r.id, 'bot restarted mid-turn');
  if (unlocked || orphans.length) log.info('cleared turns cut off by the restart', { unlocked, released: orphans.length });

  // The links for clips that are too big to send. Without them such a clip is refused before anything is
  // charged; everything else works.
  if (links) log.info('clip links', { port: await links.listen() });
  else log.info('clip links are off: a big clip that is no longer at the video service cannot be changed (CLIP_LINK_BASE, CLIP_LINK_PORT)');
  const sweepKept = () => {
    const gone = sweepResults(RESULTS_DIR);
    if (gone) log.info('old original pictures deleted', { files: gone });
  };
  every(sweepKept, 3600 * 1000);
  sweepKept();

  // Clips being made, and paid results that never arrived: before anything that can be slow.
  let videosBusy = false;
  const pollClips = () => {
    if (videosBusy) return;
    videosBusy = true;
    pollVideos(jobDeps())
      .then((c) => { if (c.done || c.failed) log.info('video jobs', c); })
      .catch((e) => log.warn('video poll failed', errFields(e)))
      .finally(() => { videosBusy = false; });
  };
  every(pollClips, 15000);
  pollClips();
  let sweepBusy = false;
  const sweep = () => {
    if (sweepBusy) return;
    sweepBusy = true;
    redeliverSweep(jobDeps())
      .then((c) => { if (c.tried) log.info('re-sent paid results', c); })
      .catch((e) => log.warn('re-send sweep failed', errFields(e)))
      .finally(() => { sweepBusy = false; });
  };
  every(sweep, 120000);
  sweep();
  // Stars payments parked by the poll loop: credited as soon as they will go through. Then every
  // payment whose user was never told gets its "✅ Paid" (lib/stars.mjs notifyStarsPaid).
  const creditParked = () => {
    try {
      const r = retryParked(db, (rec) => handleStarsPaid(rec.chat_id, rec.successful_payment, rec.from));
      for (const { rec, reply } of r.credited) {
        log.info('parked Stars payment credited', { update: rec.update_id, chat: chatTag(rec.chat_id), parkedFor: nowSec() - rec.parked_at });
        if (reply.chargeId) tellPaid(reply.chargeId);
        else track(tg.sendLong(rec.chat_id, reply.text).catch((e) => log.warn('payment reply failed', errFields(e))));
        for (const a of ADMIN_CHATS) tg.sendMessage(a, `✅ The parked Stars payment from chat ${rec.chat_id} is now credited.`).catch(() => undefined);
      }
      if (r.failed) log.error('parked Stars payments still not credited', { count: r.failed });
      for (const chargeId of unnotifiedPayments(db)) tellPaid(chargeId);
    } catch (e) { log.error('parked-payment sweep failed', errFields(e)); }
  };
  every(creditParked, 120000);
  creditParked();
  // Pasted wPCN hashes without a final answer -- including one cut off by the restart that
  // started this process.
  let wpcnBusy = false;
  const askWpcn = () => {
    if (wpcnBusy) return;
    wpcnBusy = true;
    wpcnSweep()
      .then((c) => { if (c.asked) log.info('wpcn: re-asked the verifier about pasted hashes', c); })
      .catch((e) => log.warn('wpcn sweep failed', errFields(e)))
      .finally(() => { wpcnBusy = false; });
  };
  every(askWpcn, 60000);
  askWpcn();
  // Without the verifier no wPCN payment is credited, so the log says at every start whether it answers.
  if (WPCN_ENABLED) wpcn.paymentInfo().then((i) => (i ? log.info('wpcn: the verifier answers', i) : log.error('wpcn: the verifier does not answer')));

  for (const m of recovered) {
    await tg.sendMessage(m.chatId, m.text).catch(() => undefined);
  }

  await publishCommands();
  // Nobody waits for these two.
  publishProfile().catch((e) => log.warn('the texts on the bot\'s page', errFields(e)));
  renewUserCommands().catch((e) => log.warn('the command menus of the users', errFields(e)));

  adminServer = startAdminApi({
    db,
    token: cfg.strOr('ADMIN_API_TOKEN', ''),
    port: cfg.int('ADMIN_API_PORT', 8797),
    names: telegramNames,
    studio: {
      get: studioGet,
      chatModels: fetchLiveChatModels,
      save: saveStudioSettings,
      preview: studioPreview,
      jobs: studioJobs,
      test: async (model) => testChatModel(oona, model),
    },
    stars: {
      get: starsAdmin,
      refund: async ({ paymentId, note: why, clawback = false }) => {
        try {
          const r = await refundStarsPayment({ db, tg }, { paymentId, note: why, clawback: clawback === true });
          await tg.sendMessage(r.chatId, t(langOf(db, r.chatId), 'stars.refunded', { stars: r.stars, usd: moneyLabel(r.micro) })).catch(() => undefined);
          return { ok: true, ...r, micro: Number(r.micro), clawback: r.clawback ? { inviter: r.clawback.inviter, micro: Number(r.clawback.micro) } : null };
        } catch (e) {
          if (e instanceof RefundRefused) return { ok: false, error: e.message };
          throw e;
        }
      },
    },
  });

  // No timer and no read at start: the media list is read when someone uses the bot and the kept
  // one is stale (`mediaFreshEnough`, 2026-10-01).

  // The chat model must call its tool. Checked now and daily; a failure is logged loudly and the
  // chat says "unavailable" -- the bot does NOT exit, because clips being made must still arrive.
  checkChatModel().catch((e) => log.error('chat model check failed', errFields(e)));
  every(() => checkChatModel().catch((e) => log.error('chat model check failed', errFields(e))), 86400 * 1000);

  every(() => {
    try {
      ageOutReservations(db, { olderThanMinutes: cfg.int('RESERVATION_AGE_OUT_MINUTES', 60) });
      expireInvoices(db);
      expireCards(db);
    } catch (e) { log.error('age-out failed', errFields(e)); }
  }, 300000);

  // Telegram's Stars books against ours, hourly and two minutes after start (lib/stars-books.mjs).
  // The result rides in the heartbeat; heartbeat-check.sh alerts the private ops channel on it.
  const checkStarsBooks = async () => {
    const read = await readStarTransactions(tg);
    const ignore = new Set(parkedChargeIds(db));
    starsBooks = nextBooksState(starsBooks, read, (txs) => compareStarsBooks(db, txs, { ignore }));
    if (starsBooks.state === 'ok') log.info('stars books match Telegram', starsBooks.counts ?? {});
    else log.warn('stars books check', { state: starsBooks.state, failures: starsBooks.failures, problems: starsBooks.problems.length, error: starsBooks.last_error ?? '-' });
  };
  const runBooks = () => checkStarsBooks().catch((e) => log.error('stars books check threw', errFields(e)));
  every(runBooks, 3600 * 1000);
  later(runBooks, 120000);

  // Chat messages claimed but not answered when the last process ended (lib/inbox.mjs): recent
  // queued ones are answered now; older ones, and any that were cut off mid-turn, are never re-run
  // -- their users are asked to send the message again, once per chat.
  const turnsLeft = recoverTurns(db);
  for (const msg of turnsLeft.resume) turns.submit(runTurn(msg));
  const toldLost = new Set();
  for (const l of turnsLeft.lost) {
    if (l.chatId === null || toldLost.has(l.chatId)) continue;
    toldLost.add(l.chatId);
    // Not waited for: with Telegram out of reach, the start would hang on every one of them.
    track(tg.sendLong(l.chatId, t(langOf(db, l.chatId), 'turn.lost')).catch(() => undefined));
  }
  if (turnsLeft.resume.length || turnsLeft.lost.length) {
    log.info('messages left by the last process', { resumed: turnsLeft.resume.length, lost: turnsLeft.lost.length, told: toldLost.size });
  }

  let offset = (kvGetJson(db, 'tg:offset') ?? { offset: 0 }).offset;
  let processed = 0;
  let pollFailures = 0;
  const POLL_WARN_AFTER = 3;
  // Failed credit attempts per Stars update, before it is parked (lib/updates.mjs).
  const paymentTries = new Map();

  while (!stopping) {
    const res = await tg.getUpdates(offset, { timeout: 30 });
    // A shutdown began during the poll: take nothing. What was fetched is not claimed, so the next
    // process fetches it again.
    if (stopping) break;
    if (!res.ok) {
      if (res.errorCode === 409) {
        // TWO CONSUMERS STEAL EACH OTHER'S UPDATES AND EACH SEES HALF A
        // CONVERSATION. Report loudly rather than retrying -- retrying is what
        // makes the two of you fight.
        log.error('409 from getUpdates: ANOTHER CONSUMER IS POLLING THIS TOKEN. Not retrying.');
        process.exit(1);
      }
      // A LONE TIMEOUT IS NOT A FAULT. The long poll holds the connection for
      // 30s and we give up at 45s; about 0.3% of polls (~9 a day, measured
      // 2026-09-24) lose that race to a network blip between here and
      // Telegram. Nothing is lost -- the offset has not moved, so the next poll
      // re-reads the same updates -- so retry at once, quietly. Only a RUN of
      // failures is an outage worth a warning, and only then do we back off.
      pollFailures++;
      const blip = res.unknown && res.description === 'timeout' && pollFailures < POLL_WARN_AFTER;
      if (blip) {
        log.debug('getUpdates timed out; retrying', { inARow: pollFailures });
        continue;
      }
      log.warn('getUpdates failed', { desc: res.description, unknown: !!res.unknown, inARow: pollFailures });
      await new Promise((r) => setTimeout(r, 5000));
      continue;
    }
    if (pollFailures >= POLL_WARN_AFTER) log.info('getUpdates recovered', { afterFailures: pollFailures });
    pollFailures = 0;

    for (const up of res.result) {
      if (stopping) break;
      offset = up.update_id + 1;

      // MONEY THAT HAS ALREADY MOVED IS HANDLED BEFORE THE CLAIM (review, 2026-09-26: "fix the
      // lost-payment-on-restart bug"). The claim below makes work AT-MOST-ONCE, which is right for
      // a chat turn and wrong for a payment: the update was claimed, then waited for a free slot,
      // and a restart in that wait lost a Stars payment Telegram had already taken -- claimed, so
      // never retried. A Stars credit is idempotent on Telegram's charge id, so it runs here,
      // synchronously, first: a restart can only make it run twice, never not at all.
      const pm = up.message;
      if (pm?.successful_payment) {
        // A few quick tries of the same update, then it is PARKED and the loop goes on -- one payment
        // must never hold the bot. The decision is lib/updates.mjs takePaymentUpdate.
        const taken = takePaymentUpdate(db, up, (m) => handleStarsPaid(m.chat.id, m.successful_payment, m.from), paymentTries);
        if (taken.outcome === 'retry') {
          log.error('STARS PAYMENT NOT CREDITED YET', { update: up.update_id, chat: chatTag(pm.chat.id), tries: taken.tries, ...errFields(taken.error) });
          offset = up.update_id;
          await new Promise((r) => setTimeout(r, 3000));
          break;
        }
        kvSetJson(db, 'tg:offset', { offset });
        if (taken.outcome === 'parked') {
          log.error('Stars payment PARKED -- retried every 2 minutes until it is credited', { update: up.update_id, chat: chatTag(pm.chat.id), ...errFields(taken.error) });
          for (const a of ADMIN_CHATS) {
            tg.sendMessage(a, `⚠️ A Stars payment from chat ${pm.chat.id} (${escapeHtml(String(pm.successful_payment.total_amount))} ⭐) could not be credited: ${escapeHtml(String(taken.error?.message ?? taken.error).slice(0, 200))}. `
              + 'It is parked and retried every 2 minutes; the bot carries on meanwhile.').catch(() => undefined);
          }
          continue;
        }
        // Credited, now or by an earlier delivery: "✅ Paid" unless its user was told already. A payment
        // that could not be credited is answered by the delivery that claimed it.
        if (taken.reply.chargeId) tellPaid(taken.reply.chargeId);
        else if (taken.claimed) track(tg.sendLong(pm.chat.id, taken.reply.text).catch((e) => log.warn('payment reply failed', errFields(e))));
        continue;
      }
      // A pasted wPCN hash is written down first too: the sweep asks the verifier about it until
      // the answer is final, so a restart before (or during) its own check loses nothing.
      if (WPCN_ENABLED && pm?.chat?.type === 'private' && typeof pm.text === 'string' && isTxHash(pm.text) && mayUse(pm.chat.id)) {
        try { recordCheck(db, pm.chat.id, pm.text); } catch (e) { log.error('could not record a pasted wPCN hash', errFields(e)); }
      }

      // TELEGRAM'S LAST CHECK BEFORE IT TAKES THE STARS, answered within 10 seconds: a synchronous
      // look-up against the invoice we wrote (lib/stars.mjs), then the answer. Never queued behind
      // other work -- and answered BEFORE the claim below, so it waits on no write lock, and a crash
      // between a claim and the answer cannot leave the payment unanswered. It needs no claim:
      // answering the same query twice is harmless (Telegram ignores the second), and it spends
      // nothing. Its offset is saved with the next claimed update; a restart before that just
      // answers it again.
      if (up.pre_checkout_query) {
        const q = up.pre_checkout_query;
        let verdict;
        try { verdict = checkPreCheckout(db, q); } catch (e) { log.error('pre-checkout check threw', errFields(e)); verdict = { ok: false, error: t(detectLang(q.from?.language_code), 'pc.error') }; }
        const a = await tg.call('answerPreCheckoutQuery', verdict.ok
          ? { pre_checkout_query_id: q.id, ok: true }
          : { pre_checkout_query_id: q.id, ok: false, error_message: verdict.error });
        log.info('stars pre-checkout', { chat: chatTag(q.from?.id ?? 0), stars: q.total_amount, ok: verdict.ok, why: verdict.error ?? '-', answered: a.ok });
        continue;
      }

      // CLAIM BEFORE WORK. This turns at-least-once DELIVERY into at-most-once
      // WORK, and it must happen before the expensive call, never after. A chat message's claim
      // carries the message, so one waiting for a slot survives a restart (lib/inbox.mjs).
      const claimed = up.message
        ? claimMessage(db, up)
        : db.prepare('INSERT OR IGNORE INTO tg_updates (update_id, claimed_at) VALUES (?,?)').run(up.update_id, nowSec()).changes === 1;
      if (!claimed) {
        log.info('update already claimed; skipping', { update: up.update_id });
        continue;
      }
      // Advance the offset only AFTER the claim is durable.
      kvSetJson(db, 'tg:offset', { offset });

      // A stop press on a draft from the old streaming answers. Nothing streams now.
      if (up.stopped_message_generation) continue;

      // Someone is using the bot: make sure what is on sale is current (read only when stale).
      if (up.message || up.callback_query) await mediaFreshEnough();

      // Buttons. Answer the callback FIRST in spirit -- an unanswered callback leaves a spinner on
      // the button for a minute -- so anything slow runs in the background.
      if (up.callback_query) {
        const cq = up.callback_query;
        const cid = cq.message?.chat?.id ?? cq.from?.id ?? null;
        const data = typeof cq.data === 'string' ? cq.data : '';
        let toast = '';
        // The pop-up's language: the user's, or Telegram's before they have an account.
        let L = detectLang(cq.from?.language_code);
        try {
          if (cid === null || !mayUse(cid)) {
            toast = t(L, 'toast.not_open');
          } else {
            L = langOfUser(ensureUser(cid, cq.from));
            if (/^sc:\d+$/.test(data)) {
              toast = confirmCard(cid, up.update_id, Number(data.slice(3)));
            } else if (/^st:\d+$/.test(data)) {
              // A Stars package: write the invoice, send it.
              toast = t(L, 'toast.opening_payment');
              track(sendStarsInvoice({ db, tg }, { chatId: cid, settings: settings(), index: Number(data.slice(3)) })
                .then((r) => (r.ok ? null : tg.sendMessage(cid, r.text)))
                .catch((e) => log.error('stars invoice threw', errFields(e))));
            } else if (/^sx:\d+$/.test(data)) {
              const id = Number(data.slice(3));
              if (cancelProposal(db, cid, id)) {
                toast = t(L, 'toast.cancelled');
                note(cid, `(The user cancelled card P${id}.)`);
                track(setCardStatus(jobDeps(), id, 'card.st.cancelled'));
              } else {
                toast = t(L, 'toast.card_closed');
              }
            } else if (/^ag:\d+$/.test(data)) {
              toast = t(L, 'toast.new_card');
              track(againCard(cid, Number(data.slice(3))).catch((e) => log.error('again threw', errFields(e))));
            } else if (data.startsWith('ex:') && Object.hasOwn(EXAMPLES, data.slice(3))) {
              toast = t(L, 'toast.new_card');
              track(exampleCard(cid, data.slice(3)).catch((e) => log.error('an example threw', errFields(e))));
            } else if (/^lo:\d+$/.test(data)) {
              toast = t(L, 'toast.new_card');
              track(longerCard(cid, Number(data.slice(3))).catch((e) => log.error('make it longer threw', errFields(e))));
            } else if (/^an:\d+$/.test(data)) {
              toast = t(L, 'toast.new_card');
              track(animateItem(cid, up.update_id, Number(data.slice(3))).catch((e) => log.error('bring it to life threw', errFields(e))));
            } else if (/^of:\d+$/.test(data)) {
              toast = t(L, 'toast.sending_file');
              track(sendOriginal(jobDeps(), { chatId: cid, itemId: Number(data.slice(3)) })
                .then((text) => (text ? tg.sendMessage(cid, text) : null))
                .catch((e) => log.error('original file threw', errFields(e))));
            } else if (/^lang:[a-z]{2}(?::new)?$/.test(data)) {
              const code = data.slice(5, 7);
              if (isLang(code)) {
                toast = `${LANGS[code].flag} ${LANGS[code].name}`;
                track(setLanguage(cid, code, { first: data.endsWith(':new') }).catch((e) => log.error('language change threw', errFields(e))));
              }
            } else if (/^m[cp]:./.test(data)) {
              toast = chooseModel(cid, data[1] === 'c' ? 'chat' : 'picture', data.slice(3), cq.message?.message_id ?? null, L);
            } else if (/^c[hd]:\d+$/.test(data)) {
              toast = tapChat(cid, Number(data.slice(3)), { remove: data[1] === 'd', messageId: cq.message?.message_id ?? null, L });
            } else if (data.startsWith('nav:')) {
              // A menu button is the same screen its slash command shows. NOT awaited: this
              // loop also answers Stars pre_checkout_query, which Telegram fails after 10 s,
              // and some screens make slow network calls (topup_pcn reads the rate and sends a
              // QR photo; topup_wpcn asks the verifier). One user's menu tap must never make
              // another user's payment fail. Every other button here is already tracked.
              track(showScreen(cid, ensureUser(cid, cq.from), data.slice(4), null, cq.message?.message_id ?? null)
                .catch((e) => log.error('screen threw', errFields(e))));
            } else if (data.startsWith('mj:') || data.startsWith('m:') || data.startsWith('stop:')) {
              toast = data.startsWith('stop:') ? t(L, 'toast.nothing_to_stop') : '';
              track(legacyButton(cid, data).catch((e) => log.warn('legacy button threw', errFields(e))));
            }
          }
        } catch (e) {
          log.error('callback handler threw', errFields(e));
          toast = t(L, 'toast.error');
        }
        try { await tg.call('answerCallbackQuery', { callback_query_id: cq.id, text: toast }); }
        catch (e) { log.warn('answerCallbackQuery failed', errFields(e)); }
        continue;
      }

      if (!up.message) continue;
      up.message.__update_id = up.update_id;

      // Queued, never awaited: it starts when a slot is free, and the loop goes straight on to the
      // next update (a pre-checkout may be right behind it).
      const msg = up.message;
      if (turns.waiting.length >= MAX_WAITING_TURNS) {
        log.warn('turn queue full; holding the poll loop until it drains', { waiting: turns.waiting.length });
        while (turns.waiting.length >= MAX_WAITING_TURNS && !stopping) await new Promise((r) => setTimeout(r, 250));
      }
      turns.submit(runTurn(msg));

      processed++;
    }

    if (stopping) break;
    const making = db.prepare("SELECT COUNT(*) n FROM media_jobs WHERE state = 'running'").get().n;
    // A parked Stars payment is money taken and not credited, and the Stars books check can find
    // money on one side only: heartbeat-check.sh alerts on both (lib/heartbeat.mjs).
    lastBeat = botHeartbeat({
      processed, offset, inFlight: inFlightTurns.size, waiting: turns.waiting.length, making,
      starsParked: parkedCount(db), starsBooks, failedOrders: failedOrders(db, nowSec()),
      chat: { ok: chatHealth.ok, why: chatHealth.why, since: chatHealth.since ?? null }, speech: speechHealth(), startedAt: STARTED_AT,
    });
    await writeBotHeartbeat(lastBeat);
  }
}

main().catch((e) => {
  log.error('bot exited', errFields(e));
  process.exit(1);
});
