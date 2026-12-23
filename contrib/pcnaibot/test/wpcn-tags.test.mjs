// A wPCN payment is credited to whoever's code its amount carries, not to whoever pastes its hash
// first (migration 019, lib/wpcn.mjs verifyAndCredit).
//
// Pinned (found 2026-12-22): every payment is public on BscScan, and the first account to paste a
// hash got the credit. A stranger watching the payment address could take anybody's money.
//
// The verifier here is a fake that behaves like contrib/wpcn-pay/server.mjs where it matters: it gives
// out the codes, LOOKING claims nothing, and ASKING FOR A CREDIT IS CLAIMING, for every transfer in the
// transaction that is open to whoever asks. wpcn-e2e.test.mjs drives the real one.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { openDb, pendingMigrations, applyMigration, nowSec } from '../lib/db.mjs';
import { adminCredit } from '../lib/admin-api.mjs';
import { reconcile } from '../lib/deposits.mjs';
import { parseScaled, rateToE12, satsToNanoUsd } from '../lib/money.mjs';
import { t, LANG_CODES } from '../lib/i18n.mjs';
import * as W from '../lib/wpcn.mjs';
import * as tags from '../lib/wpcn-tags.mjs';
import * as review from '../lib/wpcn-review.mjs';
import { freshDb, user } from './fixtures.mjs';

const { WpcnService, STATE } = W;
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PAY_TO = `0x${'aa'.repeat(20)}`;
const SENDER = `0x${'bb'.repeat(20)}`;
const RATE = 0.0297;
const RATE_E12 = rateToE12(String(RATE));
const START = 1_000_000;
const TAG = { 7: 1234, 8: 56789, 9: 40021 };      // 50.00001234 is chat 7's, 50.00056789 chat 8's
const hashOf = (n) => `0x${String(n).padStart(64, '0')}`;
const sat = (wpcn) => parseScaled(wpcn, 8);
const worth = (wpcn) => Number(satsToNanoUsd(sat(wpcn), RATE_E12) / 1000n);

// BNB Smart Chain and the shared verifier. `sees` and `says` are what it answers instead of the truth
// when it is asked to look and to credit.
function world() {
  const txs = new Map();
  const claimed = new Map();
  const codes = new Map(Object.entries(TAG).map(([chat, code]) => [code, { project: 'pcnaibot', ref: chat }]));
  const w = { txs, claimed, codes, asked: [], sees: null, says: null, claimsDown: false, codesDown: false };
  w.pay = (n, ...amounts) => {
    txs.set(hashOf(n), amounts.map((a, i) => ({ logIndex: i * 3, raw: sat(a) })));
    return hashOf(n);
  };
  const wire = (x) => JSON.parse(JSON.stringify(x));
  w.client = (project) => {
    const is = (who, ref) => who?.project === project && who.ref === ref;
    const owner = (raw, ref) => { const o = codes.get(Number(raw % 100_000n)); return !o ? 'nobody' : is(o, ref) ? 'you' : 'someone_else'; };
    return {
      code: async (ref, { prefer } = {}) => {
        if (w.codesDown) return { state: STATE.UNREADABLE, message: 'down' };
        let code = [...codes].find(([, o]) => is(o, ref))?.[0];
        if (code === undefined) {
          code = prefer && !codes.has(Number(prefer)) ? Number(prefer) : 60001 + codes.size;
          codes.set(code, { project, ref });
        }
        return wire({ ok: true, code: tags.tagText(code), example: tags.tagExample(code), payTo: PAY_TO, minConfirmations: 3 });
      },
      look: async (hash, ref) => {
        if (w.sees) return wire(typeof w.sees === 'string' ? { ok: false, state: w.sees } : w.sees);
        if (!txs.has(hash)) return { ok: false, state: STATE.PENDING };
        return wire({ ok: true, state: STATE.FOUND, confirmations: 20, transfers: txs.get(hash).map((l) => {
          const had = claimed.get(`${hash}:${l.logIndex}`);
          return { logIndex: l.logIndex, payer: SENDER, wpcn: Number(l.raw) / 1e8, wpcn_raw: String(l.raw), code_owner: owner(l.raw, ref), claimed: !!had, yours: is(had, ref) };
        }) });
      },
      verify: async (hash, ref, { requireCode = false } = {}) => {
        w.asked.push(`${project}:${ref}`);
        if (w.says) return wire({ ok: false, state: w.says });
        const transfers = txs.get(hash).map((l) => {
          const key = `${hash}:${l.logIndex}`;
          const had = claimed.get(key);
          if (had) return { state: STATE.ALREADY_CLAIMED, logIndex: l.logIndex, yours: is(had, ref) };
          const whose = owner(l.raw, ref);
          if (whose !== 'you' && requireCode) return { state: STATE.WRONG_CODE, logIndex: l.logIndex, yours: false };
          if (whose === 'someone_else') return { state: STATE.ALREADY_CLAIMED, logIndex: l.logIndex, yours: false, reserved: true };
          const wpcn = Number(l.raw) / 1e8;
          claimed.set(key, { project, ref, txhash: hash, log_index: l.logIndex, wpcn, credited_rate_usd: RATE, usd_credited: wpcn * RATE, bonus_pct: 0 });
          return { state: STATE.CREDITED, logIndex: l.logIndex, wpcn, rate_usd: RATE, bonus_pct: 0, usd: wpcn * RATE };
        });
        const paid = transfers.filter((x) => x.state === STATE.CREDITED);
        const state = paid.length ? STATE.CREDITED : transfers.some((x) => x.state === STATE.WRONG_CODE) ? STATE.WRONG_CODE : STATE.ALREADY_CLAIMED;
        return wire({ state, transfers, usd_total: paid.reduce((a, x) => a + x.usd, 0) });
      },
      claims: async (ref) => (w.claimsDown ? { state: STATE.UNREADABLE } : wire({ ok: true, claims: [...claimed.values()].filter((c) => is(c, ref)) })),
    };
  };
  // A claim from before 2026-12-23, when whoever asked first got everything.
  w.claimOldRule = (project, ref, hash) => {
    for (const l of txs.get(hash)) {
      const wpcn = Number(l.raw) / 1e8;
      claimed.set(`${hash}:${l.logIndex}`, { project, ref, txhash: hash, log_index: l.logIndex, wpcn, credited_rate_usd: RATE, usd_credited: wpcn * RATE, bonus_pct: 0 });
    }
  };
  return w;
}

// The bot: chats 7, 8 and 9 with $1 each and their codes above.
function bot(w) {
  const db = freshDb({ balanceMicro: START, chats: [7, 8, 9] });
  for (const [chat, tag] of Object.entries(TAG)) tags.saveTag(db, Number(chat), tag);
  const alerts = [];
  const alert = async (html) => { alerts.push(html); return true; };
  const svc = new WpcnService(db, { token: 'x', enabled: true });
  svc.client = w.client('pcnaibot');
  return {
    db, svc, alerts,
    // What a pasted hash goes through in bot.mjs: written down, asked about, the answer written down.
    async paste(chat, hash) {
      W.recordCheck(db, chat, hash);
      const r = await svc.verifyAndCredit(chat, hash);
      W.noteCheck(db, chat, hash, r.state);
      return r;
    },
    got: (chat) => user(db, chat).b - START,
    tellOwner: (o = {}) => review.alertReviews(db, { alert, rate: async () => RATE_E12, ...o }),
    settle: () => review.settleReviews(db, svc.client),
  };
}

test('a stranger who pastes the hash first gets nothing, and the payer still gets the payment', async () => {
  const w = world();
  const b = bot(w);
  const hash = w.pay(1, '50.00001234');                 // chat 7 paid; the hash is public
  const stranger = await b.paste(8, hash);
  assert.equal(b.got(8), 0, "somebody else's payment");
  assert.equal(stranger.state, 'needs_person');
  assert.deepEqual([w.asked, w.claimed.size], [[], 0], 'and nothing was claimed');

  const payer = await b.paste(7, hash);
  assert.equal(payer.state, STATE.CREDITED);
  assert.equal(b.got(7), worth('50.00001234'));
  await b.paste(7, hash);
  await b.paste(8, hash);
  assert.equal(b.got(7), worth('50.00001234'), 'once');
  assert.equal(b.got(8), 0);
  assert.equal(reconcile(b.db).ok, true);
});

test('an amount without a tag: not credited, not claimed, written down, and the owner told once', async () => {
  const w = world();
  const b = bot(w);
  const hash = w.pay(2, '50');
  const r = await b.paste(7, hash);
  assert.equal(b.got(7), 0);
  assert.equal(r.state, 'needs_person');
  assert.deepEqual([r.review.why, r.review.logs[0].raw], ['untagged', sat('50')]);
  assert.deepEqual([w.asked.length, w.claimed.size], [0, 0]);
  const row = b.db.prepare('SELECT * FROM wpcn_checks').get();
  assert.equal(row.last_state, 'needs_person');
  assert.ok(row.done_at && row.review && row.alerted_at === null);
  assert.equal(W.dueChecks(b.db, nowSec() + 3600).length, 0, 'final: nobody keeps asking about it');

  assert.equal(await b.tellOwner(), 1);
  await b.paste(7, hash);
  assert.equal(await b.tellOwner(), 0, 'pasted again: the owner knows already');
  const [text] = b.alerts;
  for (const need of [hash, '50.00000000 wPCN', '(about $1.48)', SENDER, 'chat <code>7</code>, whose code is 01234', "nobody's code"]) assert.ok(text.includes(need), `the alert must say ${need}: ${text}`);
});

test('a payment that ends in the code of another user: the alert says whose it is, and they still get it', async () => {
  const w = world();
  const b = bot(w);
  const hash = w.pay(3, '12.50056789');
  await b.paste(7, hash);
  await b.tellOwner();
  assert.match(b.alerts[0], /the code of <b>another user<\/b>, chat <code>8<\/code>/);
  assert.match(b.alerts[0], /Do not credit it to chat 7/);
  assert.match(b.alerts[0], /there is nothing to do\.$/, 'and it does not go on to say how to credit it');
  assert.equal(review.reviewsWaiting(b.db), 1);
  await b.paste(8, hash);
  assert.equal(b.got(8), worth('12.50056789'));
  assert.deepEqual(await b.settle(), []);
  assert.equal(review.reviewsWaiting(b.db), 0, 'nothing is left to decide');
  assert.equal(b.got(7), 0);

  // The code of somebody this bot has never seen: all PCoin services share the address.
  w.codes.set(77777, { project: 'another-service', ref: 'x' });
  await b.paste(7, w.pay(50, '3.00077777'));
  await b.tellOwner();
  assert.match(b.alerts[1], /the code of <b>a customer of another PCoin service<\/b>.*Do not credit it to chat 7/);
});

test('several transfers in one transaction: each is judged by its own amount', async () => {
  const w = world();
  const b = bot(w);
  const hash = w.pay(4, '10.00001234', '20.00056789', '5.5', '1.00001234');
  const r = await b.paste(7, hash);
  assert.equal(r.state, STATE.CREDITED);
  assert.equal(b.got(7), Number((satsToNanoUsd(sat('10.00001234'), RATE_E12) + satsToNanoUsd(sat('1.00001234'), RATE_E12)) / 1000n), 'both of its own, and no more');
  assert.deepEqual(r.review.logs.map((l) => l.raw), [sat('5.5')], 'only the one without a code needs a person');
  assert.equal(w.claimed.size, 2, 'and the verifier has claimed no more than that');

  const other = await b.paste(8, hash);
  assert.equal(other.state, STATE.CREDITED);
  assert.equal(b.got(8), worth('20.00056789'));
  for (const chat of [7, 8, 9]) await b.paste(chat, hash);
  assert.equal(b.got(8), worth('20.00056789'));
  assert.equal(b.got(9), 0);
  assert.deepEqual(b.db.prepare('SELECT log_index, chat_id FROM wpcn_claims ORDER BY log_index').all(),
    [{ log_index: 0, chat_id: 7 }, { log_index: 3, chat_id: 8 }, { log_index: 9, chat_id: 7 }]);
  // The owner gives the last one to chat 7. What the others had claimed does not worry anybody.
  adminCredit(b.db, { chatId: 7, microUsd: 163_350n, note: hash, requestId: 'req-00004' });
  assert.deepEqual(await b.settle(), [{ chatId: 7, micro: 163_350, txhash: hash, taken: null }]);
  assert.equal(w.claimed.get(`${hash}:6`).ref, 'by-hand');
  assert.equal(reconcile(b.db).ok, true);
});

test('what was paid before codes existed is still theirs', async () => {
  const w = world();
  const b = bot(w);
  // Banked for chat 7 by the verifier, and the answer was lost: the amount carries no code.
  const parked = w.pay(5, '30');
  w.claimOldRule('pcnaibot', '7', parked);
  assert.equal((await b.paste(8, parked)).state, STATE.ALREADY_CLAIMED, 'not for anybody else');
  const r = await b.paste(7, parked);
  assert.deepEqual([r.state, r.healed, b.got(7), b.got(8)], [STATE.CREDITED, true, worth('30'), 0]);
  // Credited by the old code: still theirs, and nobody is asked about it.
  const done = w.pay(6, '40');
  b.db.prepare('INSERT INTO wpcn_claims (txhash, log_index, chat_id, wpcn_sat, usd_micro, rate_e12, bonus_pct, created_at) VALUES (?,0,9,?,?,?,0,?)')
    .run(done, Number(sat('40')), worth('40'), Number(RATE_E12), nowSec());
  const asked = w.asked.length;
  const again = await b.paste(9, done);
  assert.deepEqual([again.state, again.yours, w.asked.length], [STATE.ALREADY_CLAIMED, true, asked]);
  const thief = await b.paste(8, done);
  assert.deepEqual([thief.state, thief.yours, b.got(8)], [STATE.ALREADY_CLAIMED, false, 0], 'used, and nothing for a person to do');
  // Used up at another PCoin service: the same.
  const elsewhere = w.pay(51, '15');
  w.claimOldRule('another-service', 'x', elsewhere);
  assert.deepEqual(await b.paste(7, elsewhere).then((x) => [x.state, x.yours]), [STATE.ALREADY_CLAIMED, false]);
  assert.equal(review.reviewsWaiting(b.db), 0);
});

test('what cannot be read resolves nothing, and is not claimed either', async () => {
  const w = world();
  const b = bot(w);
  const hash = w.pay(7, '50.00001234');
  for (const seen of [STATE.UNREADABLE, STATE.PENDING, STATE.REORGED]) {
    w.sees = seen;
    const r = await b.paste(7, hash);
    assert.equal(r.state, seen);
    assert.ok(!W.FINAL_STATES.has(r.state), 'it is asked again');
  }
  w.sees = { ok: false, state: STATE.CONFIRMING, confirmations: 2, required: 15, transfers: [] };
  assert.deepEqual(await b.paste(7, hash).then((r) => [r.state, r.confirmations, r.required]), [STATE.CONFIRMING, 2, 15]);
  // Found, and something in the answer is not what it should be.
  const good = { logIndex: 0, payer: SENDER, wpcn: 50.00001234, wpcn_raw: '5000001234', code_owner: 'you', claimed: false, yours: false };
  for (const bad of [{ wpcn_raw: undefined }, { wpcn_raw: '0' }, { wpcn_raw: '5e9' }, { logIndex: '0' }, { code_owner: undefined }, { claimed: undefined }, { yours: null }]) {
    w.sees = { ok: true, state: STATE.FOUND, transfers: [{ ...good, ...bad }] };
    assert.equal((await b.paste(7, hash)).state, STATE.UNREADABLE, JSON.stringify(bad));
  }
  w.sees = { ok: true, state: STATE.FOUND, transfers: [] };
  assert.equal((await b.paste(7, hash)).state, STATE.UNREADABLE);
  assert.deepEqual([w.asked, review.reviewsWaiting(b.db)], [[], 0]);
  w.sees = null;
  // The last five contradict what it has just shown. "pending" counts as unreadable too: a payment that
  // stays there for six hours has to reach a person, and one nobody ever saw does not.
  for (const [said, want] of [[STATE.CONFIRMING, STATE.CONFIRMING], [STATE.REORGED, STATE.REORGED], [STATE.UNREADABLE, STATE.UNREADABLE],
    [STATE.PENDING, STATE.UNREADABLE], [STATE.NO_PAYMENT, STATE.UNREADABLE], [STATE.REVERTED, STATE.UNREADABLE], [STATE.WRONG_CODE, STATE.UNREADABLE], ['new', STATE.UNREADABLE]]) {
    w.says = said;
    const r = await b.paste(7, hash);
    assert.equal(r.state, want, `the verifier says ${said}`);
    assert.ok(!W.FINAL_STATES.has(r.state), 'it is asked again');
  }
  assert.equal(b.got(7), 0);
  w.says = null;
  assert.equal((await b.paste(7, hash)).state, STATE.CREDITED);
  assert.equal(b.got(7), worth('50.00001234'));
});

test('the verifier claimed it but its answer was lost, or does not match what it showed', async () => {
  const w = world();
  const b = bot(w);
  const hash = w.pay(8, '50.00001234');
  await b.svc.client.verify(hash, '7');                 // claimed; the bot never saw the answer
  w.claimsDown = true;
  assert.equal((await b.paste(7, hash)).state, STATE.UNREADABLE, 'its records cannot be read: not "claimed by somebody else"');
  w.claimsDown = false;
  const r = await b.paste(7, hash);
  assert.deepEqual([r.state, r.healed, b.got(7)], [STATE.CREDITED, true, worth('50.00001234')]);

  const odd = w.pay(9, '60.00001234');
  await b.svc.client.verify(odd, '7');
  w.claimed.get(`${odd}:0`).wpcn = 6000.00001234;       // a record of another amount
  assert.equal((await b.paste(7, odd)).state, STATE.UNREADABLE);
  assert.equal(b.got(7), worth('50.00001234'), 'nothing is credited from it');
});

test('a payment with the right code that somebody else had claimed goes to a person', async () => {
  const w = world();
  const b = bot(w);
  const hash = w.pay(10, '50.00001234');
  w.claimOldRule('another-service', 'somebody', hash);
  const r = await b.paste(7, hash);
  assert.deepEqual([r.state, r.review.why, b.got(7)], ['needs_person', 'elsewhere', 0]);
  await b.tellOwner();
  assert.match(b.alerts[0], /this person's own code.*already claimed by somebody else/s);
});

test("the owner's credit by hand ends it: told once, used up everywhere, never credited twice", async () => {
  const w = world();
  const b = bot(w);
  const hash = w.pay(11, '50');
  await b.paste(7, hash);
  await b.paste(9, hash);                               // two people say it is theirs
  adminCredit(b.db, { chatId: 7, microUsd: 1_000_000n, note: 'something else', requestId: 'req-00000' });
  assert.deepEqual(await b.settle(), [], 'a credit that does not name the hash decides nothing');

  adminCredit(b.db, { chatId: 7, microUsd: 1_480_000n, note: `wPCN ${hash.toUpperCase().replace('X', 'x')}`, requestId: 'req-00001' });
  assert.equal((await b.paste(8, hash)).state, STATE.ALREADY_CLAIMED, 'dealt with: a third person is not one more decision');
  w.says = STATE.UNREADABLE;
  assert.deepEqual(await b.settle(), [], 'not claimed yet: asked again');
  w.says = null;
  assert.deepEqual(await b.settle(), [{ chatId: 7, micro: 1_480_000, txhash: hash, taken: null }]);
  assert.deepEqual(await b.settle(), [], 'once');
  assert.equal(review.reviewsWaiting(b.db), 0, 'both pastes are answered');
  assert.equal((await w.client('another-service').verify(hash, 'x')).state, STATE.ALREADY_CLAIMED, 'no other service will take it');

  const before = [b.got(7), b.got(9)];
  assert.equal((await b.paste(7, hash)).yours, true);
  assert.equal((await b.paste(9, hash)).state, STATE.ALREADY_CLAIMED);
  assert.deepEqual([b.got(7), b.got(9)], before);

  // Credited by hand although somebody outside had used it: the owner has to hear that.
  const gone = w.pay(12, '20');
  await b.paste(7, gone);
  await w.client('another-service').verify(gone, 'x');
  adminCredit(b.db, { chatId: 7, microUsd: 590_000n, note: gone, requestId: 'req-00002' });
  assert.equal((await b.settle())[0].taken, 'claimed');
  // Credited by hand to one user, and it carries another one's code: the owner hears that too, and
  // there is no second credit without a person.
  const both = w.pay(13, '50.00040021');
  await b.paste(7, both);
  adminCredit(b.db, { chatId: 7, microUsd: 1_480_000n, note: both, requestId: 'req-00003' });
  assert.equal((await b.settle())[0].taken, 'code');
  const r = await b.paste(9, both);
  assert.deepEqual([r.state, r.review.why, b.got(9)], ['needs_person', 'by_hand', 0]);
  assert.equal(reconcile(b.db).ok, true);
});

test("somebody pasting other people's payments cannot flood the owner or hold up the next customer", async () => {
  const w = world();
  const b = bot(w);
  for (let i = 0; i < 12; i++) await b.paste(8, w.pay(100 + i, `${i + 1}`));
  await b.paste(7, w.pay(200, '50'));
  assert.equal(await b.tellOwner({ alert: async () => false }), 0, 'Telegram took nothing: all of them wait');
  assert.equal(await b.tellOwner(), 4);
  assert.equal(b.alerts.filter((a) => a.includes('chat <code>8</code>, whose')).length, 3, 'three a day for one person');
  assert.ok(b.alerts.some((a) => a.includes(hashOf(200))), 'and the honest one went out with them');
  assert.equal(await b.tellOwner(), 0);
  b.db.prepare('UPDATE wpcn_checks SET alerted_at = alerted_at - 90000 WHERE alerted_at IS NOT NULL').run();
  assert.equal(await b.tellOwner(), 3, 'the next three a day later');
});

test('a payment that nobody could check for six hours goes to a person, not into silence', async () => {
  const w = world();
  const b = bot(w);
  const { db } = b;
  const t0 = nowSec() - W.CHECK_MAX_AGE_SEC - 10;
  W.recordCheck(db, 7, hashOf(20), t0);
  W.noteCheck(db, 7, hashOf(20), STATE.UNREADABLE, t0 + 60);
  W.recordCheck(db, 7, hashOf(21), t0);                 // no node ever saw this one
  W.noteCheck(db, 7, hashOf(21), STATE.PENDING, t0 + 60);
  assert.deepEqual(W.giveUpChecks(db).map((c) => c.txhash), [hashOf(20)]);
  W.dueChecks(db);
  assert.deepEqual(db.prepare('SELECT last_state s FROM wpcn_checks ORDER BY txhash').pluck().all(), ['needs_person', 'expired']);
  assert.deepEqual(W.giveUpChecks(db), []);
  // The chain answers again and the customer pastes it once more: credited, and off the owner's list.
  assert.equal((await b.paste(7, w.pay(20, '50.00001234'))).state, STATE.CREDITED);
  await b.settle();
  assert.deepEqual([review.reviewsWaiting(db), await b.tellOwner()], [0, 0]);

  // Or the owner credits it by hand. It carries that customer's own code, so it is used up in their name.
  const late = w.pay(22, '50.00056789');
  W.recordCheck(db, 8, late, t0);
  W.noteCheck(db, 8, late, STATE.UNREADABLE, t0 + 60);
  W.giveUpChecks(db);
  adminCredit(db, { chatId: 8, microUsd: 1_480_000n, note: late, requestId: 'req-00005' });
  assert.deepEqual(await b.settle(), [{ chatId: 8, micro: 1_480_000, txhash: late, taken: null }]);
  assert.equal(w.claimed.get(`${late}:0`).ref, '8');
  assert.deepEqual(await b.paste(8, late).then((r) => [r.state, r.yours, b.got(8)]), [STATE.ALREADY_CLAIMED, true, 1_480_000], 'once');
});

// ---- the codes -----------------------------------------------------------------------------------

test('the verifier gives out the codes: the same one every time, and a copy is kept here', async () => {
  const w = world();
  const b = bot(w);
  assert.equal(await b.svc.tagOf(7), 1234);
  const fresh = await b.svc.tagOf(500);                 // somebody new
  assert.deepEqual(w.codes.get(fresh), { project: 'pcnaibot', ref: '500' });
  assert.equal(await b.svc.tagOf(500), fresh);
  assert.deepEqual([tags.tagOfChat(b.db, 500), tags.chatOfTag(b.db, fresh)], [fresh, 500]);
  assert.equal(tags.tagExample(77), '50.00000077');

  // It cannot be asked: no code, no payment screen (bot.mjs wpcnScreen).
  w.codesDown = true;
  assert.equal(await b.svc.tagOf(7), null);
  assert.equal(await b.svc.tagOf(501), null);
  assert.equal(tags.tagOfChat(b.db, 7), 1234, 'our copy stays');
  // A paste is still looked at; the texts just cannot name a code they do not know.
  b.db.prepare("INSERT INTO users (chat_id, model, created_at) VALUES (501, 'studio', 0)").run();
  assert.equal((await b.paste(501, w.pay(30, '50'))).review.why, 'untagged');
  await b.tellOwner();
  assert.match(b.alerts[0], /Pasted by chat <code>501<\/code>\./);
  w.codesDown = false;

  // Its records were lost: it is told which code we have shown, and gives the same one again ...
  w.codes.delete(1234);
  assert.equal(await b.svc.tagOf(7), 1234);
  // ... unless somebody else has it by now. Then its answer counts, here too.
  w.codes.set(56789, { project: 'pcnaibot', ref: '9' });
  w.codes.delete(40021);
  assert.equal(await b.svc.tagOf(9), 56789);
  assert.deepEqual([tags.chatOfTag(b.db, 56789), tags.tagOfChat(b.db, 8)], [9, null]);
  const other = await b.svc.tagOf(8);
  assert.ok(other !== 56789 && w.codes.get(other).ref === '8');
});

test('a hash pasted before the payment screen was ever opened: the answer can name the code', async () => {
  const w = world();
  const b = bot(w);
  b.db.prepare("INSERT INTO users (chat_id, model, created_at) VALUES (600, 'studio', 0)").run();
  await b.paste(600, w.pay(32, '50'));
  assert.ok(tags.tagOfChat(b.db, 600) !== null);
});

test('amounts stay integers: the last five digits survive at any size, and dust is readable', async () => {
  // What the verifier prints is a double. Whatever it banks must read back as the chain's integer.
  let x = 12345n;
  for (let i = 0; i < 20000; i++) {
    x = (x * 6364136223846793005n + 1442695040888963407n) % 2n ** 64n;
    const raw = x % 10n ** BigInt(1 + (i % 15)) + 1n;
    const wire = JSON.parse(JSON.stringify({ logIndex: 1, wpcn: Number(raw) / 1e8, usd: (Number(raw) / 1e8) * RATE, rate_usd: RATE }));
    assert.equal(W.creditableRows([wire], null)[0]?.wpcnSat, raw, `${raw} came back as ${wire.wpcn}`);
  }
  // A careful customer tries the code alone first: worth less than a millionth of a dollar.
  const w = world();
  const b = bot(w);
  w.codes.set(99, { project: 'pcnaibot', ref: '7' });
  const r = await b.paste(7, w.pay(31, '0.00000099'));
  assert.deepEqual([r.state, r.duplicate, b.got(7)], [STATE.CREDITED, false, 0]);
  assert.equal(reconcile(b.db).ok, true);
});

test('every language shows the tag and the example amount', () => {
  for (const lang of LANG_CODES) {
    const line = t(lang, 'wpcn.tag', { tag: '01234', example: '50.00001234' });
    assert.ok(/(?<![\d.])01234/.test(line) && line.includes('<code>50.00001234</code>'), `${lang}: ${line}`);
    const told = t(lang, 'wpcn.review', { wpcn: '50.00000000', tag: '01234', example: '50.00001234' });
    assert.ok(/(?<![\d.])01234/.test(told) && told.includes('50.00000000') && told.includes('50.00001234'), `${lang}: ${told}`);
  }
});

// ---- the migration --------------------------------------------------------------------------------

test('migration 019 on a database from before, with payments in it', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'pcnaibot-019-')), 'old.db');
  const old = openDb(path);
  for (const m of pendingMigrations(old).filter((x) => x.version < 18)) applyMigration(old, m);
  old.prepare("INSERT INTO users (chat_id, model, created_at) VALUES (7, 'studio', 0)").run();
  W.recordCheck(old, 7, hashOf(1), nowSec());
  W.recordCheck(old, 7, hashOf(2), nowSec());
  W.noteCheck(old, 7, hashOf(2), STATE.CREDITED);
  old.prepare('INSERT INTO wpcn_claims (txhash, log_index, chat_id, wpcn_sat, usd_micro, rate_e12, bonus_pct, created_at) VALUES (?,0,7,1,1,1,0,1)').run(hashOf(2));
  const before = old.prepare('SELECT * FROM wpcn_claims').all();
  old.close();

  const migrate = () => spawnSync(process.execPath, [join(ROOT, 'migrate.mjs'), '--db', path], { encoding: 'utf8' });
  const first = migrate();
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /applying 019_wpcn_tags\.sql \.\.\. ok/);
  assert.match(first.stdout, /wpcn_tags +UNIQUE \(tag\)/);
  assert.match(first.stdout, /schema assertions: PASS/);

  const db = openDb(path);
  W.recordCheck(db, 7, hashOf(3), nowSec());
  W.recordCheck(db, 7, hashOf(2), nowSec());            // pasted again
  const rules = () => db.prepare('SELECT txhash, untagged_ok FROM wpcn_checks ORDER BY txhash').all().map((r) => r.untagged_ok);
  assert.deepEqual(rules(), [1, 1, 0]);
  const second = migrate();
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /no pending migrations/);
  assert.deepEqual(rules(), [1, 1, 0], 'running it again does not open the new paste to the old rule');
  assert.deepEqual(db.prepare('SELECT * FROM wpcn_claims').all(), before);
  db.close();
});
