// A wPCN payment is credited to whoever's tag its amount carries, not to whoever pastes its hash
// first (migration 019, lib/wpcn.mjs #claimTagged).
//
// Pinned (found 2026-12-22): every payment is public on BscScan, and the first account to paste a
// hash got the credit. A stranger watching the payment address could take anybody's money.
//
// The verifier here is a fake that behaves like contrib/wpcn-pay/server.mjs where it matters: ASKING
// IS CLAIMING, for every transfer in the transaction at once. wpcn-e2e.test.mjs drives the real one.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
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
import { freshDb, user } from './fixtures.mjs';

const { WpcnService, STATE } = W;
// Absent before 2026-12-22. Loaded this way so the money tests below still run on the old code, and
// show what it did.
const tags = await import('../lib/wpcn-tags.mjs').catch(() => null);
const review = await import('../lib/wpcn-review.mjs').catch(() => null);
const reader = await import('../lib/wpcn-chain.mjs').catch(() => null);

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

// BNB Smart Chain and the shared verifier.
function world() {
  const txs = new Map();
  const claimed = new Map();
  const w = { claimed, asked: [], chain: null, verifier: null, claimsDown: false, health: true };
  w.pay = (n, ...amounts) => {
    txs.set(hashOf(n), amounts.map((a, i) => ({ logIndex: i * 3, raw: sat(a), sender: SENDER })));
    return hashOf(n);
  };
  w.reader = { transfers: async (hash) => (w.chain ? { state: w.chain } : txs.has(hash) ? { state: 'found', logs: txs.get(hash) } : { state: STATE.PENDING }) };
  w.client = (project) => ({
    verify: async (hash, ref) => {
      w.asked.push(`${project}:${ref}`);
      if (w.verifier) return { ok: false, state: w.verifier };
      const transfers = txs.get(hash).map((l) => {
        const key = `${hash}:${l.logIndex}`;
        const had = claimed.get(key);
        if (had) return { state: STATE.ALREADY_CLAIMED, logIndex: l.logIndex, yours: had.project === project && had.ref === ref };
        const wpcn = Number(l.raw) / 1e8;
        claimed.set(key, { project, ref, txhash: hash, log_index: l.logIndex, wpcn, credited_rate_usd: RATE, usd_credited: wpcn * RATE, bonus_pct: 0 });
        return { state: STATE.CREDITED, logIndex: l.logIndex, wpcn, rate_usd: RATE, bonus_pct: 0, usd: wpcn * RATE };
      });
      const paid = transfers.filter((x) => x.state === STATE.CREDITED);
      return JSON.parse(JSON.stringify({ state: paid.length ? STATE.CREDITED : STATE.ALREADY_CLAIMED, transfers, usd_total: paid.reduce((a, x) => a + x.usd, 0) }));
    },
    claims: async (ref) => (w.claimsDown ? { state: STATE.UNREADABLE }
      : JSON.parse(JSON.stringify({ ok: true, claims: [...claimed.values()].filter((c) => c.project === project && c.ref === ref) }))),
  });
  return w;
}

// The bot: chats 7, 8 and 9 with $1 each and their tags above.
function bot(w) {
  const db = freshDb({ balanceMicro: START, chats: [7, 8, 9] });
  if (tags) for (const [chat, tag] of Object.entries(TAG)) db.prepare('INSERT INTO wpcn_tags (chat_id, tag, created_at) VALUES (?,?,?)').run(Number(chat), tag, nowSec());
  const alerts = [];
  const svc = new WpcnService(db, { token: 'x', enabled: true, chain: w.reader, alert: async (html) => { alerts.push(html); return true; } });
  svc.client = w.client('pcnaibot');
  svc.paymentInfo = async () => (w.health ? { payTo: PAY_TO, bonusPct: 0, minConfirmations: 3 } : null);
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
    tellOwner: (o = {}) => review.alertReviews(db, { alert: svc.alert, rate: async () => RATE_E12, ...o }),
  };
}

test('a stranger who pastes the hash first gets nothing, and the payer still gets the payment', async () => {
  const w = world();
  const b = bot(w);
  const hash = w.pay(1, '50.00001234');                 // chat 7 paid; the hash is public
  const stranger = await b.paste(8, hash);
  assert.equal(b.got(8), 0, "somebody else's payment");
  assert.equal(stranger.state, 'needs_person');
  assert.deepEqual(w.asked, [], 'and it was not claimed: asking the verifier is claiming');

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

test('a payment that ends in the tag of another user: the alert says whose it is, and they still get it', async () => {
  const w = world();
  const b = bot(w);
  const hash = w.pay(3, '12.50056789');
  await b.paste(7, hash);
  await b.tellOwner();
  assert.match(b.alerts[0], /the code of <b>another user<\/b>, chat <code>8<\/code>/);
  assert.match(b.alerts[0], /Do not credit it to chat 7/);
  assert.equal(review.reviewsWaiting(b.db), 1);
  await b.paste(8, hash);
  assert.equal(b.got(8), worth('12.50056789'));
  assert.deepEqual(await review.settleReviews(b.db, b.svc.client), []);
  assert.equal(review.reviewsWaiting(b.db), 0, 'nothing is left to decide');
  assert.equal(b.got(7), 0);
});

test('several transfers in one transaction: each is judged by its own amount', async () => {
  const w = world();
  const b = bot(w);
  const hash = w.pay(4, '10.00001234', '20.00056789', '5.5', '1.00001234');
  const r = await b.paste(7, hash);
  assert.equal(r.state, STATE.CREDITED);
  assert.equal(b.got(7), Number((satsToNanoUsd(sat('10.00001234'), RATE_E12) + satsToNanoUsd(sat('1.00001234'), RATE_E12)) / 1000n), 'both of its own, and no more');
  assert.deepEqual(r.review.logs.map((l) => l.raw), [sat('5.5')], 'only the one without a tag needs a person');

  // The verifier gave the whole transaction to chat 7. Chat 8 is credited from its records.
  const other = await b.paste(8, hash);
  assert.equal(other.state, STATE.CREDITED);
  assert.equal(b.got(8), worth('20.00056789'));
  for (const chat of [7, 8, 9]) await b.paste(chat, hash);
  assert.equal(b.got(8), worth('20.00056789'));
  assert.equal(b.got(9), 0);
  assert.deepEqual(b.db.prepare('SELECT log_index, chat_id FROM wpcn_claims ORDER BY log_index').all(),
    [{ log_index: 0, chat_id: 7 }, { log_index: 3, chat_id: 8 }, { log_index: 9, chat_id: 7 }]);
  assert.equal(reconcile(b.db).ok, true);
});

test('what was pasted before tags existed is still valid', async () => {
  const w = world();
  const b = bot(w);
  const waiting = w.pay(5, '30');
  W.recordCheck(b.db, 7, waiting);
  if (tags) b.db.prepare('UPDATE wpcn_checks SET untagged_ok = 1').run(); // what migration 019 does
  assert.equal((await b.paste(7, waiting)).state, STATE.CREDITED);
  assert.equal(b.got(7), worth('30'));
  // Credited by the old code: still theirs, and nobody is asked about it.
  const done = w.pay(6, '40');
  b.db.prepare('INSERT INTO wpcn_claims (txhash, log_index, chat_id, wpcn_sat, usd_micro, rate_e12, bonus_pct, created_at) VALUES (?,0,9,?,?,?,0,?)')
    .run(done, Number(sat('40')), worth('40'), Number(RATE_E12), nowSec());
  const asked = w.asked.length;
  const again = await b.paste(9, done);
  assert.deepEqual([again.state, again.yours, w.asked.length], [STATE.ALREADY_CLAIMED, true, asked]);
  const thief = await b.paste(8, done);
  assert.deepEqual([thief.state, thief.yours, b.got(8)], [STATE.ALREADY_CLAIMED, false, 0], 'used, and nothing for a person to do');
});

test('what cannot be read resolves nothing, and is not claimed either', async () => {
  const w = world();
  const b = bot(w);
  const hash = w.pay(7, '50.00001234');
  w.chain = STATE.UNREADABLE;
  assert.equal((await b.paste(7, hash)).state, STATE.UNREADABLE);
  w.chain = STATE.PENDING;
  assert.equal((await b.paste(7, hash)).state, STATE.PENDING);
  w.chain = null;
  w.health = false;
  assert.equal((await b.paste(7, hash)).state, STATE.UNREADABLE, 'the payment address is not known');
  assert.deepEqual(w.asked, []);
  w.health = true;
  // The last three contradict what was just read on the chain. "pending" counts as unreadable too: a
  // payment that stays there for six hours has to reach a person, and one nobody ever saw does not.
  for (const [said, want] of [[STATE.CONFIRMING, STATE.CONFIRMING], [STATE.UNREADABLE, STATE.UNREADABLE],
    [STATE.PENDING, STATE.UNREADABLE], [STATE.NO_PAYMENT, STATE.UNREADABLE], [STATE.REVERTED, STATE.UNREADABLE]]) {
    w.verifier = said;
    const r = await b.paste(7, hash);
    assert.equal(r.state, want, `the verifier says ${said}`);
    assert.ok(!W.FINAL_STATES.has(r.state), 'it is asked again');
  }
  assert.equal(b.got(7), 0);
  w.verifier = null;
  assert.equal((await b.paste(7, hash)).state, STATE.CREDITED);
  assert.equal(b.got(7), worth('50.00001234'));
});

test('the verifier claimed it but its answer was lost, or does not match the chain', async () => {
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
  w.claimed.get(`${odd}:0`).wpcn = 6000.00001234;       // a record that is not what the chain shows
  assert.equal((await b.paste(7, odd)).state, STATE.UNREADABLE);
  assert.equal(b.got(7), worth('50.00001234'), 'nothing is credited from it');
});

test('a tagged payment that another PCoin service already claimed goes to a person', async () => {
  const w = world();
  const b = bot(w);
  const hash = w.pay(10, '50.00001234');
  await w.client('another-service').verify(hash, 'somebody');
  const r = await b.paste(7, hash);
  assert.deepEqual([r.state, r.review.why, b.got(7)], ['needs_person', 'elsewhere', 0]);
  await b.tellOwner();
  assert.match(b.alerts[0], /already claimed outside this bot/);
});

test("the owner's credit by hand ends it: told once, used up everywhere, never credited twice", async () => {
  const w = world();
  const b = bot(w);
  const hash = w.pay(11, '50');
  await b.paste(7, hash);
  await b.paste(9, hash);                               // two people say it is theirs
  adminCredit(b.db, { chatId: 7, microUsd: 1_000_000n, note: 'something else', requestId: 'req-00000' });
  assert.deepEqual(await review.settleReviews(b.db, b.svc.client), [], 'a credit that does not name the hash decides nothing');

  adminCredit(b.db, { chatId: 7, microUsd: 1_480_000n, note: `wPCN ${hash.toUpperCase().replace('X', 'x')}`, requestId: 'req-00001' });
  w.verifier = STATE.UNREADABLE;
  assert.deepEqual(await review.settleReviews(b.db, b.svc.client), [], 'not claimed yet: asked again');
  w.verifier = null;
  assert.deepEqual(await review.settleReviews(b.db, b.svc.client), [{ chatId: 7, micro: 1_480_000, txhash: hash, elsewhere: false }]);
  assert.deepEqual(await review.settleReviews(b.db, b.svc.client), [], 'once');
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
  assert.equal((await review.settleReviews(b.db, b.svc.client))[0].elsewhere, true);
  // Credited by hand to one user, and tagged for another: no second credit without a person.
  const both = w.pay(13, '50.00040021');
  await b.paste(7, both);
  adminCredit(b.db, { chatId: 7, microUsd: 1_480_000n, note: both, requestId: 'req-00003' });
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
  await review.settleReviews(db, b.svc.client);
  assert.deepEqual([review.reviewsWaiting(db), await b.tellOwner()], [0, 0]);
});

// ---- the tags ------------------------------------------------------------------------------------

test('a tag is five digits, one per user, the same for ever, and never an ordinary amount', () => {
  const db = freshDb({ chats: [7] });
  const other = openDb(db.name);                        // a second process
  const seen = new Set();
  for (let chat = 1000; chat < 1400; chat++) {
    const tag = tags.tagFor(chat % 2 ? db : other, chat);
    assert.ok(Number.isInteger(tag) && tag >= 1 && tag <= 99999 && tag % 100 !== 0, String(tag));
    assert.equal(tags.tagFor(chat % 2 ? other : db, chat), tag);
    seen.add(tag);
  }
  assert.equal(seen.size, 400, 'no two users share one');
  assert.throws(() => db.prepare('INSERT INTO wpcn_tags (chat_id, tag, created_at) VALUES (1, ?, 0)').run([...seen][0]), /UNIQUE/);
  assert.equal(tags.tagExample(77), '50.00000077');
  assert.equal(tags.tagOfAmount(sat(tags.tagExample(77))), 77);
});

test('the tags run out: the owner hears early, once a day, and nothing crashes', async () => {
  const w = world();
  const b = bot(w);
  const fill = b.db.prepare('INSERT OR IGNORE INTO wpcn_tags (chat_id, tag, created_at) VALUES (?,?,0)');
  const give = (from, to) => b.db.transaction(() => { for (let n = from; n < to; n++) if (n % 100) fill.run(1e6 + n, n); })();
  give(1, 80000);
  assert.equal(b.svc.tagOf(7), 1234);
  assert.equal(b.alerts.length, 0);
  give(80000, 99999);                                   // everything but 99999
  assert.equal(b.svc.tagOf(501), 99999, 'the last one is still given out');
  assert.equal(b.svc.tagOf(502), null);
  assert.equal(b.svc.tagOf(7), 1234, 'everybody keeps theirs');
  assert.equal(b.alerts.length, 1);
  assert.match(b.alerts[0], /99000 of 99000 payment codes/);

  b.db.prepare("INSERT INTO users (chat_id, model, created_at) VALUES (502, 'studio', 0)").run();
  const r = await b.paste(502, w.pay(30, '50.00001234'));
  assert.deepEqual([r.state, r.review.why], ['needs_person', 'no_tag']);
  await b.tellOwner();
  assert.match(b.alerts[1], /Every payment code has been given out/);
});

test('amounts stay integers: the last five digits survive at any size, and dust is readable', async () => {
  assert.equal(tags.tagOfAmount(2n ** 53n + 4321n), Number((2n ** 53n + 4321n) % 100000n));
  // What the verifier prints is a double. Whatever it banks must read back as the chain's integer.
  let x = 12345n;
  for (let i = 0; i < 20000; i++) {
    x = (x * 6364136223846793005n + 1442695040888963407n) % 2n ** 64n;
    const raw = x % 10n ** BigInt(1 + (i % 15)) + 1n;
    const wire = JSON.parse(JSON.stringify({ logIndex: 1, wpcn: Number(raw) / 1e8, usd: (Number(raw) / 1e8) * RATE, rate_usd: RATE }));
    assert.equal(W.creditableRows([wire], null)[0]?.wpcnSat, raw, `${raw} came back as ${wire.wpcn}`);
  }
  // A careful customer tries the tag alone first: worth less than a millionth of a dollar.
  const w = world();
  const b = bot(w);
  b.db.prepare('UPDATE wpcn_tags SET tag = 99 WHERE chat_id = 7').run();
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

// ---- reading the chain ----------------------------------------------------------------------------

const topic = (address) => `0x${address.slice(2).padStart(64, '0')}`;
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const word = (raw) => `0x${raw.toString(16).padStart(64, '0')}`;

test('the chain is read from whichever RPC gives a usable answer; none is "unreadable", never "no payment"', async (t) => {
  const { WpcnChain, WPCN_CONTRACT } = reader;
  const hash = hashOf(40);
  const transfer = (over = {}) => ({ address: WPCN_CONTRACT, topics: [TRANSFER, topic(SENDER), topic(PAY_TO)], data: word(sat('50.00001234')), logIndex: '0x1f', ...over });
  const receipt = (over = {}) => ({ transactionHash: hash, status: '0x1', logs: [transfer()], ...over });
  const urls = [];
  const rpc = (answer) => new Promise((done) => {
    const s = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const a = answer(JSON.parse(body));
        res.writeHead(a.http ?? 200, { 'content-type': 'application/json' });
        res.end(a.text ?? JSON.stringify({ jsonrpc: '2.0', id: 1, ...a }));
      });
    });
    t.after(() => { s.closeAllConnections(); s.close(); });
    s.listen(0, '127.0.0.1', () => done(`http://127.0.0.1:${s.address().port}/`));
  });
  const read = async (...answers) => {
    urls.length = 0;
    for (const a of answers) urls.push(await rpc(typeof a === 'function' ? a : () => a));
    return new WpcnChain({ urls, timeoutMs: 1000 }).transfers(hash, PAY_TO.toUpperCase().replace('X', 'x'));
  };
  const found = { state: 'found', logs: [{ logIndex: 31, raw: sat('50.00001234'), sender: SENDER }] };

  assert.deepEqual(await read({ result: receipt() }), found);
  // Everything an unwell RPC does, then a well one.
  assert.deepEqual(await read(
    { http: 502, text: '<html>Bad Gateway</html>' }, { text: '<html>' }, { error: { message: 'limit exceeded' } }, {},
    { result: receipt({ transactionHash: hashOf(41) }) }, { result: receipt({ status: undefined }) }, { result: receipt({ logs: null }) },
    { result: receipt({ logs: [transfer({ data: '0x' })] }) }, { result: receipt() },
  ), found);
  assert.deepEqual(await read({ text: '<html>' }, { http: 500 }), { state: STATE.UNREADABLE });
  // "Unknown transaction" from one node may only mean that node is behind. Two of them settle it.
  assert.deepEqual(await read({ result: null }, { result: receipt() }), found);
  assert.deepEqual(await read({ result: null }, { http: 500 }, { result: null }, { http: 500 }), { state: STATE.PENDING });
  assert.deepEqual(await read({ result: null }), { state: STATE.PENDING });
  assert.deepEqual(await read({ result: receipt({ status: '0x0' }) }), { state: STATE.REVERTED });
  // Another token, another recipient, another event, and a transfer of nothing are not payments.
  assert.deepEqual(await read({ result: receipt({ logs: [
    transfer({ address: `0x${'cc'.repeat(20)}` }), transfer({ topics: [TRANSFER, topic(PAY_TO), topic(SENDER)] }),
    transfer({ topics: [`0x${'11'.repeat(32)}`, topic(SENDER), topic(PAY_TO)] }), transfer({ data: word(0n) }),
  ] }) }), { state: STATE.NO_PAYMENT });

  const eth = await rpc(() => ({ result: '0x1' }));
  const bsc = await rpc(() => ({ result: '0x38' }));
  assert.deepEqual(await new WpcnChain({ urls: [eth, bsc, 'http://127.0.0.1:1/'], timeoutMs: 1000 }).probe(), { answer: 1, of: 3 }, 'another chain does not count');
  assert.throws(() => new WpcnChain({ urls: ['bsc.example/secret-key'] }), (e) => /WPCN_RPC_URLS/.test(e.message) && !/secret-key/.test(e.message));
  assert.equal(new WpcnChain({ urls: [] }).urls.length, 4, 'nothing configured: the public list');
});

// ---- the migration --------------------------------------------------------------------------------

test('migration 019 on a database from before: old pastes keep the old rule, new ones need a tag', () => {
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
