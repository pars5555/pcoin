// wPCN payments a person has to decide (2026-12-22, migration 019).
//
// A pasted hash whose amount does not carry its sender's tag (lib/wpcn-tags.mjs) is not credited and
// not claimed. It is written down on its wpcn_checks row, the customer is told that nothing is lost,
// and the owner gets everything needed to decide. The decision itself is the admin credit that
// already exists on admin.pc.am, with the hash in its note -- that is how the bot learns that the
// payment is dealt with (settleReviews).

import { nowSec } from './db.mjs';
import { log, chatTag } from './log.mjs';
import { STATE } from './vendor/wpcn-pay.mjs';
import { escapeHtml } from './telegram.mjs';
import { satsToPcnString, satsToNanoUsd, splitNano, microUsdToString } from './money.mjs';
import { tagOfAmount, tagOwner, tagText, tagFor } from './wpcn-tags.mjs';

// Payments to our address are public, so one person can paste dozens of other people's. Their owner
// alerts are rationed per 24 h -- the rest wait, and somebody who has had none yet always goes first.
export const ALERTS_PER_CHAT = 3;
export const ALERTS_PER_DAY = 20;
const ALERT_WITHIN_SEC = 7 * 86400;
// After this a review nobody decided is no longer looked at (it stays in the table).
const OPEN_FOR_SEC = 30 * 86400;

// The name a claim is made under when a person has credited its payment (settleReviews).
export const BY_HAND = 'by-hand';

const WHY = {
  untagged: 'The amount does not end in the code of the person who pasted it.',
  no_tag: 'Every payment code has been given out, so the person who pasted it has none.',
  elsewhere: 'It ends in the right code, but the verifier says it was already claimed outside this bot (another PCoin service).',
  by_hand: 'It ends in the right code, but it was already credited by hand to somebody else.',
  unanswered: 'For six hours it could not be checked: BNB Smart Chain or the verifier gave no usable answer. Once they do, it is enough to ask for the hash to be pasted again.',
};

// Hand a pasted hash to a person. The same finding again (the customer pastes it once more) does not
// alert the owner again; a different one does. `claimed`: the verifier has already given this
// transaction to somebody, so there is nothing left to claim when it is settled.
export function openReview(db, { chatId, txhash, why, logs = [], claimed = false }, now = nowSec()) {
  const review = JSON.stringify({ why, claimed, logs: logs.map((l) => ({ log: l.logIndex, raw: String(l.raw), sender: l.sender })) });
  db.prepare(
    `INSERT INTO wpcn_checks (chat_id, txhash, created_at, review, review_at) VALUES (@chatId, @txhash, @now, @review, @now)
     ON CONFLICT (chat_id, txhash) DO UPDATE SET review = @review, review_at = @now, alerted_at = NULL, settled_at = NULL
       WHERE wpcn_checks.review IS NOT @review`
  ).run({ chatId, txhash, review, now });
  log.warn('wpcn: a payment needs a person', { chat: chatTag(chatId), tx: txhash.slice(0, 12), why });
}

// The owner's own credits for wPCN payments: admin credits whose note names a transaction hash.
const HAND_CREDITS = `SELECT chat_id chatId, delta_micro_usd micro, created_at at, lower(note) note FROM ledger
  WHERE kind = 'adjust' AND idem_key LIKE 'admin:%' AND note LIKE '%0x%'`;
export const byHandCredit = (db, txhash) => db.prepare(`${HAND_CREDITS} AND instr(lower(note), ?) > 0 ORDER BY id LIMIT 1`).get(txhash) ?? null;

const openReviews = (db, now) => db.prepare(
  'SELECT * FROM wpcn_checks WHERE review IS NOT NULL AND settled_at IS NULL AND review_at > ? ORDER BY review_at'
).all(now - OPEN_FOR_SEC);
export const reviewsWaiting = (db, now = nowSec()) => new Set(openReviews(db, now).map((c) => c.txhash)).size;

// ---- the owner's alert ----------------------------------------------------------------------------

function alertText(db, c, rate) {
  const { why, logs } = JSON.parse(c.review);
  const tag = tagFor(db, c.chat_id);
  const line = (l) => {
    const usd = rate ? ` (about $${microUsdToString(splitNano(satsToNanoUsd(l.raw, rate)).micro, 2)})` : '';
    const owner = tagOwner(db, tagOfAmount(l.raw));
    return `• <b>${satsToPcnString(l.raw)} wPCN</b>${usd} from <code>${escapeHtml(l.sender)}</code>, log ${l.log}: ends in `
      + (owner === null ? "nobody's code." : owner === c.chat_id ? "this person's own code."
        : `the code of <b>another user</b>, chat <code>${owner}</code>, who gets it automatically by pasting this hash. Do not credit it to chat ${c.chat_id}.`);
  };
  return [
    '⚠️ <b>A wPCN payment needs a person</b>',
    `<code>${escapeHtml(c.txhash)}</code>`,
    `Pasted by chat <code>${c.chat_id}</code>${tag === null ? '' : `, whose code is ${tagText(tag)}`}.`,
    ...logs.map(line),
    WHY[why] ?? escapeHtml(String(why)),
    'Nothing was credited. If it is theirs, credit it on admin.pc.am → PcoinAiBot <b>with this hash in the note</b>: that also tells them, and marks it as used on every PCoin service.'
      + (why === 'untagged' && tag !== null ? ` Not sure who paid? Ask for any small amount ending in ${tagText(tag)} from the same wallet.` : ''),
  ].join('\n');
}

// Tell the owner about the reviews they have not heard of. `alert` answers true once a message went
// out (or may have); until then the review keeps waiting. `rate` is read once, and only when there is
// something to say. Returns how many were sent.
export async function alertReviews(db, { alert, rate = async () => null }, now = nowSec()) {
  const day = now - 86400;
  const told = db.prepare('SELECT chat_id, COUNT(*) n FROM wpcn_checks WHERE alerted_at > ? GROUP BY chat_id').all(day);
  const perChat = new Map(told.map((r) => [r.chat_id, r.n]));
  let left = ALERTS_PER_DAY - told.reduce((a, r) => a + r.n, 0);
  const waiting = openReviews(db, now).filter((c) => c.alerted_at === null && c.review_at > now - ALERT_WITHIN_SEC);
  let sent = 0;
  let rateNow;
  while (left > 0) {
    // The fewest alerts today first, then the oldest: a flood from one person never holds up the
    // next person's payment.
    const next = waiting.filter((c) => (perChat.get(c.chat_id) ?? 0) < ALERTS_PER_CHAT)
      .sort((a, b) => (perChat.get(a.chat_id) ?? 0) - (perChat.get(b.chat_id) ?? 0) || a.review_at - b.review_at)[0];
    if (!next) break;
    waiting.splice(waiting.indexOf(next), 1);
    if (rateNow === undefined) rateNow = await rate();
    if (!await alert(alertText(db, next, rateNow))) break;
    db.prepare('UPDATE wpcn_checks SET alerted_at = ? WHERE chat_id = ? AND txhash = ?').run(now, next.chat_id, next.txhash);
    perChat.set(next.chat_id, (perChat.get(next.chat_id) ?? 0) + 1);
    left--;
    sent++;
  }
  return sent;
}

// ---- the end of a review --------------------------------------------------------------------------

// A review is over when every transfer in it has been credited after all (the tag's owner pasted the
// hash; or, when nothing could be read at the time, this person did), or when the owner has credited
// it by hand since. That credit never went through the verifier, so the same hash would still buy
// something on another PCoin service: it is claimed here, under BY_HAND, before the review is closed.
// An answer that is not final closes nothing; it is asked again. Returns the payments credited by
// hand: { chatId, micro, txhash, elsewhere }, `elsewhere` when somebody outside this bot had already
// claimed it.
export async function settleReviews(db, client, now = nowSec()) {
  const open = openReviews(db, now);
  if (!open.length) return [];
  const credits = db.prepare(`${HAND_CREDITS} ORDER BY id`).all();
  const credited = db.prepare('SELECT 1 FROM wpcn_claims WHERE txhash = ? AND log_index = ?');
  const theirs = db.prepare('SELECT 1 FROM wpcn_claims WHERE txhash = ? AND chat_id = ?');
  const done = [];
  for (const c of open) {
    const { logs, claimed } = JSON.parse(c.review);
    const hand = credits.find((h) => h.at >= c.review_at && h.note.includes(c.txhash));
    if (!hand) {
      if (logs.length ? logs.every((l) => credited.get(c.txhash, l.log)) : theirs.get(c.txhash, c.chat_id)) {
        db.prepare('UPDATE wpcn_checks SET settled_at = ? WHERE chat_id = ? AND txhash = ?').run(now, c.chat_id, c.txhash);
      }
      continue;
    }
    let elsewhere = false;
    if (!claimed) {
      const r = await client.verify(c.txhash, BY_HAND);
      if (r?.state !== STATE.CREDITED && r?.state !== STATE.ALREADY_CLAIMED) {
        log.warn('wpcn: a payment credited by hand is not claimed yet', { tx: c.txhash.slice(0, 12), state: String(r?.state) });
        continue;
      }
      elsewhere = (Array.isArray(r.transfers) ? r.transfers : []).some((t) => t?.yours === false);
    }
    // One credit decides for everybody who had pasted this hash by then -- and is told once.
    const closed = db.prepare('UPDATE wpcn_checks SET settled_at = ? WHERE txhash = ? AND review IS NOT NULL AND settled_at IS NULL AND review_at <= ?')
      .run(now, c.txhash, hand.at).changes;
    if (closed) {
      log.info('wpcn: a payment was credited by hand', { chat: chatTag(hand.chatId), tx: c.txhash.slice(0, 12), micro: hand.micro, elsewhere });
      done.push({ chatId: hand.chatId, micro: hand.micro, txhash: c.txhash, elsewhere });
    }
  }
  return done;
}
