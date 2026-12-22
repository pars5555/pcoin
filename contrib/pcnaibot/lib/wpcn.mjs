// wPCN top-ups, modelled directly on checker_pc_am's WpcnService.php.
//
// THE TWO PATHS ARE ARITHMETICALLY IDENTICAL, ON PURPOSE.
//
// wPCN is a 1:1 claim on PCN, redeemable 1:1. Since 2026-09-11 the shared
// verifier credits from `serviceRate` with `bonusPercent: 0`, so N wPCN is worth
// exactly what N PCN is worth -- and crediting it at any other number would
// contradict the one property that makes it work.
//
// Parity in VALUE is the verifier's job. Parity in ARITHMETIC is this file's:
// both paths floor to a sub-unit and CARRY the remainder, so flooring each
// payment independently does not eat a fraction every time. checker does the
// same, and the only difference is where the carry lives, forced by the asset:
//
//     PCN  -> pcn_addresses.remainder_nano_usd   (a deposit HAS an address)
//     wPCN -> users.wpcn_remainder_nano_usd      (a BEP-20 transfer has none)
//
// The client is VENDORED VERBATIM from contrib/wpcn-pay/clients/wpcn-pay.mjs --
// six rails already shipped one shared bug in a hand-written claims() parser and
// it failed safe, so nobody saw it for weeks. FIX UPSTREAM AND RE-COPY; do not
// edit lib/vendor/wpcn-pay.mjs in place.
//
// WHY A TRANSACTION HASH and not a per-user address: BEP-20 has no memo field; a
// per-user address needs BNB in it before anything can be swept out; and
// eth_getLogs is refused by public BSC RPCs -- measured at spans of 1, 50, 500
// and 5000 blocks, all four "limit exceeded". EVEN A SINGLE BLOCK IS REFUSED.
// eth_getTransactionReceipt for one hash is still free everywhere, so the
// customer pastes the hash.
//
// WHY THE AMOUNT MUST CARRY THE USER'S TAG (2026-12-22). A hash is public the
// moment the payment is made, and the first account to paste it got the credit.
// Now the bot reads the transaction itself (lib/wpcn-chain.mjs) and asks the
// verifier only for a payment whose amount ends in this user's own tag
// (lib/wpcn-tags.mjs). Everything else is left unclaimed for a person
// (lib/wpcn-review.mjs).

import { WpcnPay, STATE, isCredit, humanMessage } from './vendor/wpcn-pay.mjs';
import { immediate, kvGet, kvSet } from './db.mjs';
import { splitNano, satsToNanoUsd, parseScaled } from './money.mjs';
import { nowSec } from './time.mjs';
import { log } from './log.mjs';
import { WpcnChain } from './wpcn-chain.mjs';
import { tagFor, tagOfAmount, tagOwner, tagsUsed, TAGS_TOTAL } from './wpcn-tags.mjs';
import { openReview, byHandCredit } from './wpcn-review.mjs';

export { STATE, isCredit, humanMessage };
// Our own final answer, beside the verifier's: not credited, not claimed, handed to a person.
export const NEEDS_PERSON = 'needs_person';

export function isTxHash(s) {
  return typeof s === 'string' && /^0x[0-9a-fA-F]{64}$/.test(s.trim());
}

// ---- pasted hashes that have not had a final answer (migration 016) ----------------------------
//
// The verifier commits its claim BEFORE it answers, so a restart between its answer and our credit
// parked the payment there until the user happened to paste the hash again. Every pasted hash is
// now written down FIRST and asked about again every minute until the answer is final.

// Answers that asking again cannot change. Everything else -- pending, confirming, reorged,
// unreadable -- is asked again.
export const FINAL_STATES = new Set([STATE.CREDITED, STATE.ALREADY_CLAIMED, STATE.NO_PAYMENT, STATE.REVERTED, STATE.BAD_REQUEST, NEEDS_PERSON]);
export const CHECK_MAX_AGE_SEC = 6 * 3600;

// A pasted hash, before anything else happens to it. A hash closed earlier is opened again.
export function recordCheck(db, chatId, txhashRaw, now = nowSec()) {
  const txhash = String(txhashRaw).trim().toLowerCase();
  db.prepare(
    `INSERT INTO wpcn_checks (chat_id, txhash, created_at) VALUES (?,?,?)
     ON CONFLICT (chat_id, txhash) DO UPDATE SET created_at = excluded.created_at, done_at = NULL, attempts = 0, last_state = NULL
       WHERE wpcn_checks.done_at IS NOT NULL`
  ).run(chatId, txhash, now);
  return txhash;
}

// What the verifier said this time; closes the row if the answer is final.
export function noteCheck(db, chatId, txhash, state, now = nowSec()) {
  db.prepare(
    `UPDATE wpcn_checks SET checked_at = ?, attempts = attempts + 1, last_state = ?, done_at = CASE WHEN ? THEN ? ELSE done_at END
      WHERE chat_id = ? AND txhash = ?`
  ).run(now, String(state), FINAL_STATES.has(state) ? 1 : 0, now, chatId, String(txhash).toLowerCase());
}

// Open rows due another question: asked more than a minute ago, or never asked and older than 30 s
// (a fresh paste is still being answered by its own message). Rows past CHECK_MAX_AGE_SEC are
// closed as 'expired' first -- the user can always paste the hash again.
//
// Everybody's first before anybody's second, and at most CHECKS_PER_CHAT each: a hash nobody has
// ever seen stays open for six hours, and fifty invented ones pasted by one person used to take
// every place in every round, so nobody else's payment was looked at again until they expired.
export const CHECKS_PER_CHAT = 5;
export function dueChecks(db, now = nowSec()) {
  const expired = db.prepare(
    "UPDATE wpcn_checks SET done_at = ?, last_state = 'expired' WHERE done_at IS NULL AND created_at < ?"
  ).run(now, now - CHECK_MAX_AGE_SEC).changes;
  if (expired) log.warn('wpcn: pasted hashes given up on after 6 hours without a final answer', { count: expired });
  return db.prepare(
    `SELECT * FROM (
       SELECT c.*, ROW_NUMBER() OVER (PARTITION BY chat_id ORDER BY checked_at IS NOT NULL, checked_at, created_at) AS turn
         FROM wpcn_checks c WHERE done_at IS NULL
          AND ((checked_at IS NULL AND created_at < ?) OR checked_at < ?))
      WHERE turn <= ? ORDER BY turn, checked_at IS NOT NULL, checked_at, created_at LIMIT 50`
  ).all(now - 30, now - 55, CHECKS_PER_CHAT);
}

// Payments that are on the chain, or could not be read, and still have no answer after
// CHECK_MAX_AGE_SEC. Their customers were promised one, so a person gets them. (A hash no node has
// ever seen is not a payment: dueChecks lets it expire.) Returns the rows, for the customers' messages.
export function giveUpChecks(db, now = nowSec()) {
  const rows = db.prepare(
    'SELECT chat_id, txhash FROM wpcn_checks WHERE done_at IS NULL AND created_at < ? AND last_state IN (?,?,?)'
  ).all(now - CHECK_MAX_AGE_SEC, STATE.UNREADABLE, STATE.CONFIRMING, STATE.REORGED);
  for (const c of rows) {
    openReview(db, { chatId: c.chat_id, txhash: c.txhash, why: 'unanswered' }, now);
    noteCheck(db, c.chat_id, c.txhash, NEEDS_PERSON, now);
  }
  return rows;
}

// A number as the verifier prints it, as a plain decimal. JSON writes anything under a millionth in
// exponent form ("9.9e-7"), which parseScaled refuses: a payment of just the tag was unreadable for ever.
const plain = (v) => (/e/i.test(String(v)) && Number.isFinite(Number(v)) ? Number(v).toFixed(20) : String(v));

// Normalise verifier rows into what the ledger writer needs.
//
// ACCEPT BOTH FIELD SPELLINGS. A /verify transfer carries `logIndex`, `usd`,
// `rate_usd`; a /claims record carries `log_index`, `usd_credited`,
// `credited_rate_usd`. An integrator read the /verify names off a /claims row,
// got undefined for all three, and FAILED SILENTLY.
//
// Every figure is parsed from its DECIMAL STRING with parseScaled, which
// truncates -- so nothing passes through a double on its way to an integer, and
// the direction of the rounding matches the PCN path exactly.
export function creditableRows(rows, requireState) {
  if (!Array.isArray(rows)) return [];
  const out = [];
  for (const t of rows) {
    if (!t || typeof t !== 'object') continue;
    if (requireState && t.state !== requireState) continue;

    const li = t.logIndex ?? t.log_index ?? null;
    const usd = t.usd ?? t.usd_credited ?? null;
    const rate = t.rate_usd ?? t.credited_rate_usd ?? null;
    const wpcn = t.wpcn ?? t.wpcn_amount ?? null;
    const bonus = t.bonus_pct ?? t.bonusPercent ?? 0;

    // A row missing any of these is UNREADABLE, not zero.
    if (!Number.isInteger(Number(li)) || !Number.isFinite(Number(usd)) || !Number.isFinite(Number(rate))) continue;

    let usdNano;
    let rateE12;
    let wpcnSat;
    try {
      usdNano = parseScaled(plain(usd), 9);
      rateE12 = parseScaled(plain(rate), 12);
      // wPCN HAS 8 DECIMALS, NOT 18 -- the SAME unit as a PCN satoshi, which is
      // what lets the cross-check below reuse the PCN path's own function.
      wpcnSat = parseScaled(plain(wpcn ?? 0), 8);
    } catch {
      continue; // unparseable is unreadable, never zero
    }

    out.push({ logIndex: Number(li), usdNano, rateE12, wpcnSat, bonusPct: Math.round(Number(bonus) || 0) });
  }
  return out;
}

export class WpcnService {
  // `chain` reads BNB Smart Chain (lib/wpcn-chain.mjs); `alert(html)` reaches the owner.
  constructor(db, { token, endpoint = 'https://wpcnpay.pc.am', enabled = false, chain = new WpcnChain(), alert = async () => false } = {}) {
    this.db = db;
    this.enabled = enabled;
    this.client = enabled && token ? new WpcnPay(token, { endpoint }) : null;
    this.chain = chain;
    this.alert = alert;
  }

  // This user's own payment tag, or null when none is left: their payments then go to a person. The
  // owner hears about it once a day, from the moment nine in ten are gone.
  tagOf(chatId) {
    const tag = tagFor(this.db, chatId);
    const used = tagsUsed(this.db);
    const today = `wpcn:tags_low:${new Date().toISOString().slice(0, 10)}`;
    if ((tag === null || used * 10 >= TAGS_TOTAL * 9) && !kvGet(this.db, today)) {
      kvSet(this.db, today, used);
      log.error('wpcn: the payment tags are running out', { used, total: TAGS_TOTAL });
      this.alert(`⚠️ wPCN: ${used} of ${TAGS_TOTAL} payment codes are given out. When none is left, a new user cannot top up with wPCN by themselves and every payment of theirs needs a person. Longer codes need a code change (lib/wpcn-tags.mjs).`)
        .catch((e) => log.warn('wpcn: could not alert about the payment tags', { err: e.message }));
    }
    return tag;
  }

  // READ payTo AND bonusPercent FROM /health, NEVER HARDCODE.
  //
  // The vendored WpcnPay client is verbatim and carries verify() and claims() only, so the
  // health read is made here. It was `this.client.health()` -- a method that does not exist --
  // and every /topup_wpcn answered "unreachable" while the verifier was fine (2026-09-14).
  async paymentInfo() {
    if (!this.client) return null;
    try {
      const res = await fetch(`${this.client.endpoint.replace(/\/+$/, '')}/health`, {
        headers: { Accept: 'application/json', Authorization: `Bearer ${this.client.token}` },
        signal: AbortSignal.timeout(10000),
      });
      const h = res.ok ? await res.json() : null;
      if (!h || h.ok !== true) return null;
      if (typeof h.payTo !== 'string' || !Number.isFinite(Number(h.bonusPercent))) return null;
      return {
        payTo: h.payTo,
        bonusPct: Number(h.bonusPercent),
        minConfirmations: Number(h.minConfirmations) || null,
      };
    } catch (e) {
      log.warn('wpcn: /health unreadable', { err: e.message });
      return null;
    }
  }

  #haveRow(txhash) {
    return this.db.prepare('SELECT COUNT(*) n FROM wpcn_claims WHERE txhash = ?').get(txhash).n > 0;
  }

  async verifyAndCredit(chatId, txhashRaw) {
    const txhash = String(txhashRaw).trim().toLowerCase();
    const base = { state: STATE.UNREADABLE, creditedMicro: 0n, duplicate: false, yours: false, healed: false };

    if (!isTxHash(txhash)) return { ...base, state: STATE.BAD_REQUEST };
    if (!this.client) return { ...base, state: 'disabled' };

    // Only a hash pasted before tags existed is still claimed whole, without looking at the amount:
    // its payer was never asked for a tag (migration 019). The rest of this function is that rule.
    const before = this.db.prepare('SELECT untagged_ok FROM wpcn_checks WHERE chat_id = ? AND txhash = ?').get(chatId, txhash);
    if (!before?.untagged_ok) return this.#claimTagged(chatId, txhash, base);

    const r = await this.client.verify(txhash, String(chatId));
    const state = String(r?.state ?? STATE.UNREADABLE);
    log.info('wpcn verify', { chat: String(chatId).slice(-4), tx: txhash.slice(0, 12), state });

    // SWITCH ON `state`, NEVER ON `ok`. ok:false accompanies pending,
    // confirming and no_payment at HTTP 200, and `state !== 'unreadable'` would
    // make every unknown a credit.
    if (state === STATE.CREDITED) {
      // A `credited` reply we cannot read is NOT a credit. Write nothing and
      // return unreadable: the verifier has banked it, so the retry lands in
      // the heal path below.
      const rows = isCredit(r) ? creditableRows(r.transfers, STATE.CREDITED) : [];
      if (rows.length === 0) {
        log.error('wpcn: credited reply without usable transfers', { tx: txhash.slice(0, 12) });
        return { ...base, state: STATE.UNREADABLE };
      }
      return this.#credit(chatId, txhash, rows, base);
    }

    if (state === STATE.ALREADY_CLAIMED) {
      // ALREADY_CLAIMED IS TWO STATES, AND REFUSING BOTH LOSES A PAYING
      // CUSTOMER'S MONEY.
      const rows = Array.isArray(r.transfers) ? r.transfers : [];
      const yours = rows.length > 0 && rows.every((t) => t && t.yours);
      const out = { ...base, state, duplicate: true, yours };

      if (yours && !this.#haveRow(txhash)) {
        // THE HEAL PATH. insertClaim() commits to the verifier's ledger BEFORE
        // the credited result reaches us, so any lost response or process kill
        // between those two moments parks the payment there permanently.
        const recs = await this.#claimRows(String(chatId), txhash) ?? [];
        if (recs.length > 0) {
          log.warn('wpcn: HEALING a lost credit', { chat: String(chatId).slice(-4), tx: txhash.slice(0, 12) });
          const res = this.#credit(chatId, txhash, recs, out);
          return { ...res, healed: true };
        }
        // We hold nothing and cannot read the record: say "try again", NEVER
        // "already credited", and leave a loud trail.
        log.error('wpcn: verifier says claimed by this user but /claims has no record', { tx: txhash.slice(0, 12) });
        return { ...out, state: STATE.UNREADABLE };
      }
      return out;
    }

    // "confirming" carries how far along it is; the user is shown n/required.
    return { ...base, state, confirmations: r?.confirmations ?? null, required: r?.required ?? null };
  }

  // THE RULE SINCE 2026-12-22. Look first: asking the verifier IS claiming, for every transfer in the
  // transaction at once. So it is asked only when a transfer carries this user's tag, and each
  // transfer is judged by its own amount.
  async #claimTagged(chatId, txhash, base) {
    const tx = txhash.slice(0, 12);
    const used = { ...base, state: STATE.ALREADY_CLAIMED, duplicate: true };
    const toPerson = (why, logs, claimed = false) => {
      openReview(this.db, { chatId, txhash, why, logs, claimed });
      return { ...base, state: NEEDS_PERSON, review: { why, logs } };
    };

    // What we know already. A credit made by hand counts: its note names the hash.
    const hand = byHandCredit(this.db, txhash);
    if (hand?.chatId === chatId || this.db.prepare('SELECT 1 FROM wpcn_claims WHERE txhash = ? AND chat_id = ?').get(txhash, chatId)) return { ...used, yours: true };

    const info = await this.paymentInfo();
    if (!info) return base;
    const seen = await this.chain.transfers(txhash, info.payTo);
    if (seen.state !== 'found') return { ...base, state: seen.state };
    const credited = this.db.prepare('SELECT 1 FROM wpcn_claims WHERE txhash = ? AND log_index = ?');
    const free = seen.logs.filter((l) => !credited.get(txhash, l.logIndex));
    const tag = this.tagOf(chatId);
    const own = free.filter((l) => tagOfAmount(l.raw) === tag);
    if (!own.length) return !free.length || hand ? used : toPerson(tag === null ? 'no_tag' : 'untagged', free);
    if (hand) return toPerson('by_hand', own);

    const r = await this.client.verify(txhash, String(chatId));
    const state = String(r?.state ?? STATE.UNREADABLE);
    log.info('wpcn verify', { chat: String(chatId).slice(-4), tx, state });
    if (state === STATE.PENDING || state === STATE.NO_PAYMENT || state === STATE.REVERTED || state === STATE.BAD_REQUEST) {
      // It says there is no such payment, and we have just read it. One of the two is wrong (pending:
      // its node is behind), so nothing is known: it is asked again.
      log.error('wpcn: the verifier and the chain disagree about a transaction', { tx, verifier: state });
      return base;
    }
    if (state !== STATE.CREDITED && state !== STATE.ALREADY_CLAIMED) return { ...base, state, confirmations: r?.confirmations ?? null, required: r?.required ?? null };

    // What the verifier has banked for this bot must match the chain, transfer by transfer: the same
    // log and the same amount. An answer that was lost, or that somebody else's paste of the same
    // transaction got, is read back from its records.
    const rows = creditableRows(r.transfers, STATE.CREDITED);
    const rowOf = (l) => rows.find((x) => x.logIndex === l.logIndex && x.wpcnSat === l.raw);
    const said = (l, yours) => (Array.isArray(r.transfers) ? r.transfers : []).some((t) => t?.yours === yours && Number(t.logIndex) === l.logIndex);
    const healed = own.some((l) => said(l, true));
    if (!own.every(rowOf)) {
      const others = this.db.prepare('SELECT chat_id FROM wpcn_checks WHERE txhash = ? AND chat_id <> ? ORDER BY created_at LIMIT 20').pluck().all(txhash, chatId);
      for (const ref of [chatId, ...others]) {
        if (own.every(rowOf)) break;
        const recs = await this.#claimRows(String(ref), txhash);
        if (recs === null) return base;
        rows.push(...recs);
      }
    }
    const lost = own.filter((l) => !rowOf(l));
    if (!lost.every((l) => said(l, false))) {
      log.error('wpcn: the verifier claimed a payment for this user but its record does not match the chain', { tx });
      return base;
    }

    // `lost` now means one thing: claimed by somebody outside this bot. A transfer that ends in
    // nobody's tag was claimed along with ours, so it cannot be left for later either.
    const found = own.map(rowOf).filter(Boolean);
    const rest = lost.length ? lost : free.filter((l) => tagOwner(this.db, tagOfAmount(l.raw)) === null);
    if (healed) log.warn('wpcn: HEALING a lost credit', { chat: String(chatId).slice(-4), tx });
    const out = found.length ? { ...this.#credit(chatId, txhash, found, base), healed } : null;
    const review = rest.length ? toPerson(lost.length ? 'elsewhere' : 'untagged', rest, true) : null;
    return out ? { ...out, review: review?.review ?? null } : review;
  }

  // The verifier's records of one transaction under one user_ref; null when they could not be read,
  // which is not the same as there being none.
  async #claimRows(ref, txhash) {
    let c;
    try { c = await this.client.claims(ref); } catch (e) { c = { message: e.message }; }
    if (!Array.isArray(c?.claims)) {
      log.error('wpcn: /claims unreadable during heal', { err: String(c?.message ?? '-') });
      return null;
    }
    return creditableRows(c.claims.filter((x) => String(x?.txhash ?? '').toLowerCase() === txhash), null);
  }

  // ONE ROW PER transfers[] ENTRY -- usd_total is the sum over all of them, and
  // reading transfers[0] only protects the first log index.
  #credit(chatId, txhash, rows, out) {
    return immediate(this.db, () => {
      const now = nowSec();
      const taken = [];
      let nanoNew = 0n;

      for (const row of rows) {
        const ins = this.db.prepare(
          `INSERT INTO wpcn_claims (txhash, log_index, chat_id, wpcn_sat, usd_micro, rate_e12, bonus_pct, created_at)
           VALUES (?,?,?,?,?,?,?,?)
           ON CONFLICT(txhash, log_index) DO NOTHING`
        ).run(txhash, row.logIndex, chatId, Number(row.wpcnSat),
              Number(row.usdNano / 1000n), Number(row.rateE12), row.bonusPct, now);
        if (ins.changes !== 1) continue; // this log index is already ours

        // CREDIT FROM THE PCN PATH'S OWN FUNCTION, not from the verifier's
        // stamped USD.
        //
        // wPCN has 8 decimals and a PCN satoshi is 1e-8 PCN, so the two amounts
        // are the SAME integer unit -- satsToNanoUsd() is therefore literally
        // the same arithmetic for both assets, and N wPCN credits exactly what
        // N PCN credits, by construction rather than by tolerance.
        //
        // The verifier's own figure comes from a FLOAT multiply rounded at 9dp,
        // where this floors an exact integer product: measured at 139 units the
        // two differ by 1 nano-USD ($1e-9). That is economically nothing and
        // arithmetically not parity, and parity is the whole proposition of a
        // 1:1 claim -- so the verifier's number becomes the CROSS-CHECK and
        // ours becomes the credit.
        //
        // If the amount is not readable we fall back to the stamped figure,
        // because a payment we cannot recompute is still a payment the verifier
        // has banked to us.
        const ours = row.wpcnSat > 0n ? satsToNanoUsd(row.wpcnSat, row.rateE12) : row.usdNano;
        const drift = ours === 0n ? 0 : Number(row.usdNano - ours) / Number(ours);
        if (Math.abs(drift) > 0.001) {
          // A tenth of a percent is far above float noise and far below
          // anything that could be a rate change we should silently accept.
          log.error('wpcn: verifier USD disagrees with the PCN arithmetic on the same inputs', {
            tx: txhash.slice(0, 12), logIndex: row.logIndex,
            verifier_nano: String(row.usdNano), ours_nano: String(ours), drift: drift.toFixed(4),
          });
        }
        if (row.bonusPct !== 0) {
          // Parity is the point. A non-zero bonus means wPCN credits more than
          // the same PCN -- the arbitrage that was closed on 2026-09-11 by
          // setting bonusPercent to 0.
          log.error('wpcn: verifier is applying a NON-ZERO bonus; wPCN is no longer at parity with PCN', {
            tx: txhash.slice(0, 12), bonus_pct: row.bonusPct,
          });
        }

        nanoNew += ours;
        taken.push({ ...row, creditedNano: ours });
      }

      if (taken.length === 0) {
        return { ...out, state: STATE.CREDITED, creditedMicro: 0n, duplicate: true };
      }

      // FLOOR ONCE over the whole payment, plus whatever the last one left
      // over, and carry the rest. Same shape as the PCN path; the carry lives
      // on the USER because a BEP-20 transfer has no address.
      const u = this.db.prepare('SELECT wpcn_remainder_nano_usd r FROM users WHERE chat_id = ?').get(chatId);
      if (!u) throw new Error('wpcn credit: no user row');
      const split = splitNano(nanoNew + BigInt(u.r));

      // LEDGER ROWS, keyed on (txhash, logIndex) -- the BEP-20 shape of the
      // (txid, address) rule. Keying on the hash alone silently drops the
      // second Transfer log. The whole floored amount is attributed to the
      // first log so the ledger sums to the balance move exactly; the rest are
      // ZERO ROWS, still written, because a deposit invisible to a
      // reconciliation is how webbuilderbot's dust vanished.
      for (const row of taken) {
        try {
          this.db.prepare(
            `INSERT INTO ledger (chat_id, delta_micro_usd, kind, idem_key, rate_e12, note, created_at)
             VALUES (?,?,?,?,?,?,?)`
          ).run(chatId,
                row === taken[0] ? Number(split.micro) : 0,
                'deposit_wpcn',
                `wpcn:${txhash}:${row.logIndex}`,
                Number(row.rateE12),
                `${row.wpcnSat} wpcn-sat, bonus ${row.bonusPct}%`,
                now);
        } catch (e) {
          if (/UNIQUE constraint failed/i.test(e.message)) continue;
          throw e;
        }
      }

      if (split.micro > 0n) {
        this.db.prepare('UPDATE users SET balance_micro_usd = balance_micro_usd + ? WHERE chat_id = ?')
          .run(Number(split.micro), chatId);
      }
      this.db.prepare('UPDATE users SET wpcn_remainder_nano_usd = ? WHERE chat_id = ?')
        .run(Number(split.remainder), chatId);

      return { ...out, state: STATE.CREDITED, creditedMicro: split.micro, duplicate: false };
    });
  }
}
