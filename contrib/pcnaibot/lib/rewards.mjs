// Free money: the welcome gift and the invite reward (owner, 2026-09-26: "each new user should get
// 3$ gift balance, and also bounty program similar to webcrafter ... 2$ gift each invite, when
// created first video").
//
// webbuilderbot's shape, with its holes closed:
//   * THE GIFT IS A LEDGER ROW (kind 'gift', idem_key welcome:<chat_id>), written in the SAME
//     transaction that creates the account. webbuilderbot SET the balance with no row at all, so it
//     was invisible to every total and a deleted-and-returning user got it again. Here the key is
//     permanent: a user row re-created later finds the key taken and gets nothing.
//   * AN INVITE IS RECORDED ONLY BY THE UPDATE THAT CREATED THE ACCOUNT, once per invited person for
//     life (referrals.referred_chat_id UNIQUE), never for yourself, never to a referrer who does
//     not exist. A bad row is 'void', never deleted.
//   * THE REWARD IS PAID ONCE, when the invited person's video is delivered AND they have topped up
//     at least inviteMinTopupUsd of their own money (owner's choice, 2026-09-26: "first video after a
//     top-up"). The welcome gift alone never qualifies, which is what stops a fake account living on
//     its $3 from paying its maker $2. "Topped up" is deposits (PCN, wPCN, Stars) minus Stars refunds,
//     read from the ledger at payout time.
//   * The payout is a conditional UPDATE ... WHERE status = 'pending' plus a ledger row keyed
//     referral:<invited chat_id>, in one BEGIN IMMEDIATE: two deliveries racing pay once.
//
// No caps on invites, by the owner's decision (2026-09-26: "No limits"). The welcome gift has an
// optional daily total (giftDailyCapUsd, 0 = none), asked for in the review the same day. The
// amounts are admin settings.

import { immediate } from './db.mjs';
import { nowSec } from './time.mjs';

// Dollars (a settings number, whole cents) as micro-USD.
export const usdToMicro = (usd) => BigInt(Math.round(Number(usd) * 100)) * 10000n;

// The start payload of an invite link: t.me/<bot>?start=r<chat_id>.
export function parseInvite(payload) {
  const m = /^r(\d{1,20})$/.exec(String(payload ?? '').trim());
  if (!m) return null;
  const id = Number(m[1]);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

export const inviteLink = (botUsername, chatId) => `https://t.me/${botUsername}?start=r${chatId}`;

// Welcome gifts given since UTC midnight, in micro-USD.
export function giftsToday(db, now = nowSec()) {
  const dayStart = now - (now % 86400);
  return BigInt(db.prepare("SELECT COALESCE(SUM(delta_micro_usd), 0) n FROM ledger WHERE kind = 'gift' AND created_at >= ?").get(dayStart).n);
}

// Would somebody new get the welcome gift now? `s`: the settings.
export const giftLeft = (db, s) => s.giftEnabled && s.giftUsd > 0
  && !(s.giftDailyCapUsd > 0 && giftsToday(db) + usdToMicro(s.giftUsd) > usdToMicro(s.giftDailyCapUsd));

// Find or create the user. Only a call that CREATES the row may give the welcome gift or record an
// invite. Returns { user, created, giftMicro, capped, invite } where invite is null or one of
// 'recorded' | 'self' | 'no_referrer' | 'taken'.
//
// `giftCapMicro` (> 0) bounds the gifts given per UTC day. Read and written in the SAME transaction,
// so two accounts opened at once cannot both slip under it. A new account over the cap gets no gift
// -- then or later -- and `capped` says so.
export function openAccount(db, { chatId, model, lang = null, giftMicro = 0n, giftCapMicro = 0n, invitedBy = null, now = nowSec() }) {
  return immediate(db, () => {
    const existing = db.prepare('SELECT * FROM users WHERE chat_id = ?').get(chatId);
    if (existing) return { user: existing, created: false, giftMicro: 0n, capped: false, invite: null };

    db.prepare('INSERT INTO users (chat_id, model, lang, created_at) VALUES (?,?,?,?)').run(chatId, model, lang, now);

    let gave = 0n;
    let capped = false;
    let gift = BigInt(giftMicro);
    const cap = BigInt(giftCapMicro);
    if (gift > 0n && cap > 0n && giftsToday(db, now) + gift > cap) {
      capped = true;
      gift = 0n;
    }
    if (gift > 0n) {
      const r = db.prepare(
        `INSERT INTO ledger (chat_id, delta_micro_usd, kind, idem_key, note, created_at)
         VALUES (?,?, 'gift', ?, 'welcome gift', ?)
         ON CONFLICT (idem_key) DO NOTHING`
      ).run(chatId, Number(gift), `welcome:${chatId}`, now);
      if (r.changes === 1) {
        db.prepare('UPDATE users SET balance_micro_usd = balance_micro_usd + ? WHERE chat_id = ?').run(Number(gift), chatId);
        gave = gift;
      }
    }

    let invite = null;
    if (invitedBy !== null && invitedBy !== undefined) {
      if (invitedBy === chatId) invite = 'self';
      else if (!db.prepare('SELECT 1 FROM users WHERE chat_id = ?').get(invitedBy)) invite = 'no_referrer';
      else {
        const r = db.prepare(
          `INSERT INTO referrals (referrer_chat_id, referred_chat_id, status, created_at) VALUES (?,?, 'pending', ?)
           ON CONFLICT (referred_chat_id) DO NOTHING`
        ).run(invitedBy, chatId, now);
        invite = r.changes === 1 ? 'recorded' : 'taken';
      }
    }
    return { user: db.prepare('SELECT * FROM users WHERE chat_id = ?').get(chatId), created: true, giftMicro: gave, capped, invite };
  });
}

// What the person has paid in of their own money: deposits minus Stars refunds (a refund is an
// 'adjust' row keyed stars-refund:<charge>). Gifts, invite rewards, rebates and hand credits are
// not money they paid.
export function toppedUpMicro(db, chatId) {
  const n = db.prepare(
    `SELECT COALESCE(SUM(delta_micro_usd), 0) n FROM ledger
      WHERE chat_id = ? AND (kind IN ('deposit_pcn', 'deposit_wpcn', 'deposit_stars') OR idem_key LIKE 'stars-refund:%')`
  ).get(chatId).n;
  return BigInt(n);
}

// The account never received anything but the welcome gift, so its balance is money nobody paid.
// Every credit is a ledger row, which makes this exact and one indexed read. A deposit, a hand
// credit or an invite reward each make it false for good; an item that was refunded because it could
// not be sent ('undelivered:', lib/jobs.mjs) gives back what was spent, so it changes nothing. No
// credit row at all is an account we cannot explain: not called gift-only.
export function giftOnly(db, chatId) {
  const r = db.prepare(
    `SELECT COALESCE(SUM(kind = 'gift'), 0) AS gifts,
            COALESCE(SUM(kind <> 'gift' AND idem_key NOT LIKE 'undelivered:%'), 0) AS others
       FROM ledger WHERE chat_id = ? AND delta_micro_usd > 0`
  ).get(chatId);
  return r.gifts > 0 && r.others === 0;
}

// A video of `referredId` was delivered: pay their inviter, if one is waiting and the conditions
// hold. Returns { paid: true, referrerId, micro, balance } or { paid: false, why }. A 'pending' row
// that does not qualify yet stays pending -- the next delivered video asks again.
// What the user was charged for an item, from the ledger row its settle wrote (0 when none: a $0
// settle writes no row, and an item with no job or reservation was never charged).
export function itemChargedMicro(db, itemId) {
  if (itemId === null || itemId === undefined) return 0n;
  const row = db.prepare(
    `SELECT COALESCE(-l.delta_micro_usd, 0) AS charged
       FROM items i
       JOIN media_jobs j   ON j.id = i.job_id
       JOIN reservations r ON r.id = j.reservation_id
       JOIN ledger l       ON l.kind = 'ai_turn'
                          AND l.idem_key = CASE WHEN r.update_id IS NOT NULL THEN 'turn:' || r.update_id
                                                ELSE 'turn:api:' || r.req_key END
      WHERE i.id = ?`
  ).get(itemId);
  return BigInt(row?.charged ?? 0);
}

export function payInviteReward(db, { referredId, itemId = null, rewardMicro, minTopupMicro, enabled = true, now = nowSec() }) {
  const reward = BigInt(rewardMicro);
  if (!enabled || reward <= 0n) return { paid: false, why: 'off' };
  return immediate(db, () => {
    const ref = db.prepare("SELECT * FROM referrals WHERE referred_chat_id = ? AND status = 'pending'").get(referredId);
    if (!ref) return { paid: false, why: 'none' };
    if (ref.referrer_chat_id === referredId) {
      db.prepare("UPDATE referrals SET status = 'void', void_reason = 'self' WHERE id = ?").run(ref.id);
      return { paid: false, why: 'self' };
    }
    if (!db.prepare('SELECT 1 FROM users WHERE chat_id = ?').get(ref.referrer_chat_id)) {
      db.prepare("UPDATE referrals SET status = 'void', void_reason = 'inviter gone' WHERE id = ?").run(ref.id);
      return { paid: false, why: 'referrer_gone' };
    }
    if (toppedUpMicro(db, referredId) < BigInt(minTopupMicro)) return { paid: false, why: 'not_topped_up' };
    // ONLY A VIDEO THAT WAS PAID FOR COUNTS (review, 2026-09-27: "a video charged $0 still counts
    // toward it"). A $0 video is not a sale, and paying $2 on one is paying for nothing. The invite
    // stays pending, so the next paid video still earns it.
    if (itemChargedMicro(db, itemId) <= 0n) return { paid: false, why: 'unpaid_video' };

    // The minimum is stamped: a later Stars refund may not take the invited person below it
    // (lib/stars.mjs), whatever the setting says by then.
    const up = db.prepare(
      `UPDATE referrals SET status = 'rewarded', reward_micro_usd = ?, trigger_item_id = ?, rewarded_at = ?, min_topup_micro_usd = ?
        WHERE id = ? AND status = 'pending'`
    ).run(Number(reward), itemId, now, Number(minTopupMicro), ref.id);
    if (up.changes !== 1) return { paid: false, why: 'raced' };
    // A plain INSERT: a second row for the same invited person is a UNIQUE violation, which rolls
    // the whole transaction back -- the once-only guard at the database, under the one above.
    db.prepare(
      `INSERT INTO ledger (chat_id, delta_micro_usd, kind, idem_key, note, created_at) VALUES (?,?, 'referral', ?, ?, ?)`
    ).run(ref.referrer_chat_id, Number(reward), `referral:${referredId}`, `invite reward: ${referredId} made a video`, now);
    db.prepare('UPDATE users SET balance_micro_usd = balance_micro_usd + ? WHERE chat_id = ?').run(Number(reward), ref.referrer_chat_id);
    const balance = db.prepare('SELECT balance_micro_usd b FROM users WHERE chat_id = ?').get(ref.referrer_chat_id).b;
    return { paid: true, referrerId: ref.referrer_chat_id, micro: reward, balance };
  });
}

// The inviter's figures for the invite screen.
export function inviteStats(db, chatId) {
  const r = db.prepare(
    `SELECT COUNT(CASE WHEN status <> 'void' THEN 1 END) joined,
            COUNT(CASE WHEN status = 'rewarded' THEN 1 END) rewarded,
            COALESCE(SUM(CASE WHEN status = 'rewarded' THEN reward_micro_usd END), 0) earned
       FROM referrals WHERE referrer_chat_id = ?`
  ).get(chatId);
  return { joined: r.joined, rewarded: r.rewarded, earnedMicro: BigInt(r.earned) };
}
