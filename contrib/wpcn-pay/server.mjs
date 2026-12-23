#!/usr/bin/env node
//
// pcoin-wpcn-pay -- one verifier that lets every PCoin project accept wPCN.
//
// WHAT IT IS
// A project sends a customer's BSC transaction hash here. This service reads
// the transaction receipt off BNB Smart Chain, proves it contains a wPCN
// Transfer into our payment address, records the claim so no two projects can
// bank the same payment, and answers with an amount in USD. The project credits
// its own user. This service never touches user balances and never holds a key.
//
// WHY A TX HASH AND NOT A DEPOSIT ADDRESS PER USER
// The PCN rails give every customer their own address and watch the chain. That
// does not port to BEP-20:
//   * there is no memo field, so one shared address cannot tell payers apart;
//   * a per-user address needs BNB in it before anything can be swept out,
//     which means funding thousands of addresses with gas;
//   * watching would mean eth_getLogs over a range, and the public BSC RPCs now
//     refuse that outright ("limit exceeded") -- measured 2026-09-08.
// eth_getTransactionReceipt for ONE hash is still served by every public RPC.
// So the customer hands us the hash. It is one extra field in a form, and it
// removes the gas problem, the sweeping problem and the indexing problem at
// once.
//
// WHOSE PAYMENT IS IT (2026-12-23)
// A hash is public the moment the payment is made, and all services share one
// address: whoever pasted a hash first, at any of them, got the credit. So every
// customer can have a five-digit code (POST /code) and pays an amount that ends
// in it. A payment with a code in it is credited to that code's owner and to
// nobody else, whichever service asks; a service that says `require_code`
// credits nothing else. See codes.mjs.
//
// THE FOUR RULES, WHICH THIS FILE EXISTS TO ENFORCE
// docs.pc.am states them for PCN; every one has cost money at least once. They
// carry over to wPCN with one change each:
//   1. Key the ledger on (txhash, logIndex). NOT the hash alone -- one
//      transaction can carry several Transfer logs, and keying on the hash
//      silently DROPS the second. This is the BEP-20 shape of the
//      (txid, address) rule that all four original rails shipped wrong.
//   2. Read the rate at credit time and STAMP it on the row.
//   3. A failed, timed-out or stale read resolves NOTHING. Hold, never credit.
//      There is no `?? 0` in this file on any value that decides money.
//   4. Gate on confirmations, and detect reorgs without ever auto-reversing.
//      And believe no single public node: two have to agree (chain.mjs).
//
// AND THE FIFTH, LEARNED THE EXPENSIVE WAY
//   5. Never gate on a cumulative counter. One ordinary reorg set
//      blocks_unwound to 1 on 2026-08-30 and every PCN rail refused to credit
//      anything for three and a half days while exiting clean each tick.
//      Health here is "the node answered and the receipt is buried deep
//      enough", never "nothing has ever gone wrong".

import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { readFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
// The credit-rate rule, pure so it can be tested (rate.mjs, rate-test.mjs).
import { creditRateFromBody } from './rate.mjs';
import { Chain } from './chain.mjs';
import { Codes, codeOfAmount, exampleAmount, isCode } from './codes.mjs';
import { createOnce, readRecord } from './records.mjs';

const CONFIG = process.env.WPCN_PAY_CONFIG || '/etc/pcoin/wpcn-pay.json';

if (!existsSync(CONFIG)) {
  console.error(`no config at ${CONFIG}`);
  process.exit(1);
}
// stripBom: a config edited on Windows arrives with a UTF-8 byte-order mark,
// and JSON.parse rejects it with "Unexpected token" pointing at character one --
// which reads like a corrupt file, not an encoding. Cost a debugging round on
// 2026-09-08. PowerShell's `Set-Content -Encoding utf8` writes one by default.
const cfg = JSON.parse(readFileSync(CONFIG, 'utf8').replace(/^\uFEFF/, ''));

// ---------------------------------------------------------------------------
// Configuration, and refusing to run on a guess.
//
// A script that silently defaults is a different program from the one you
// tested. pcoin-wrapdesk-watch defaulted a height floor to 0 when run outside
// its unit, re-read the reserve's own founding deposit as a customer owed
// 50,000 PCN, and paged the owner at 15:20 UTC with an alert indistinguishable
// from a real one. Nothing below gets a default that could be mistaken for a
// decision.
// ---------------------------------------------------------------------------
const TOKEN      = (cfg.token      || '').toLowerCase();  // wPCN contract
const PAY_TO     = (cfg.payTo      || '').toLowerCase();  // where customers pay
const DECIMALS   = cfg.decimals;                          // wPCN is 8, not 18
const MIN_CONF   = cfg.minConfirmations;
const BONUS_PCT  = cfg.bonusPercent;                      // the wPCN discount
const RPCS       = cfg.rpcUrls || [];
const PRICE_URL  = cfg.priceUrl || 'https://price.pc.am';
const DB_DIR     = cfg.dbDir    || '/var/lib/pcoin-wpcn-pay/claims';
const CODES_DIR  = cfg.codesDir || join(dirname(DB_DIR), 'codes');   // beside the claims, in the same backup
const CLIENTS    = cfg.clients  || {};                    // token -> project name
const PORT       = cfg.port     || 8792;
const BIND       = cfg.bind     || '127.0.0.1';

const missing = [];
if (!/^0x[0-9a-f]{40}$/.test(TOKEN))  missing.push('token (wPCN contract address)');
if (!/^0x[0-9a-f]{40}$/.test(PAY_TO)) missing.push('payTo (the address customers pay)');
if (!Number.isInteger(DECIMALS))      missing.push('decimals');
if (!Number.isInteger(MIN_CONF))      missing.push('minConfirmations');
if (typeof BONUS_PCT !== 'number')    missing.push('bonusPercent');
if (!RPCS.length)                     missing.push('rpcUrls');
if (!Object.keys(CLIENTS).length)     missing.push('clients');
if (missing.length) {
  console.error('refusing to start; these are unset and have no safe default:\n  ' +
    missing.join('\n  '));
  process.exit(1);
}

// Ledger. One JSON file per claim, named for its (txhash, logIndex).
//
// The uniqueness guarantee is the FILESYSTEM's: a file gets its name with
// link(), which either does it or fails with EEXIST, atomically, with no
// read-then-write window (records.mjs). Two projects racing on the same hash,
// or one project retrying after a lost response, both land on the same name and
// exactly one wins. That is the whole anti-double-credit mechanism.
//
// Deliberately NOT node:sqlite. That API is still flagged experimental and
// prints a warning on every start; a financial ledger should not be one node
// upgrade away from behaving differently. It also confined this service to the
// two hosts running node >= 22.5, which is a silly constraint for something
// that needs an append-only set of small records. A directory of files is
// greppable, backs up with rsync, and needs no dependency at all.
mkdirSync(DB_DIR, { recursive: true });

const claimPath = (txhash, logIndex) => join(DB_DIR, txhash + '-' + logIndex + '.json');

/** null when nobody has claimed it. A claim that cannot be READ throws: it is not "free". */
const readClaim = (txhash, logIndex) => readRecord(claimPath(txhash, logIndex));

/** Returns false if this claim already existed. Never overwrites. */
const insertClaim = (rec) => createOnce(claimPath(rec.txhash, rec.log_index), rec);

function claimsFor(project, userRef) {
  return readdirSync(DB_DIR)
    .filter(f => f.endsWith('.json'))
    .map(f => { try { return JSON.parse(readFileSync(join(DB_DIR, f), 'utf8')); } catch { return null; } })
    .filter(c => c && c.project === project && c.user_ref === userRef)
    .sort((a, b) => b.at - a.at)
    .slice(0, 50)
    .map(claimWireShape);
}

// The stored record and the /verify reply had grown DIFFERENT NAMES for the
// same three fields, and /claims returned the stored record verbatim:
//
//            log index    amount         rate
//   /verify  logIndex     usd            rate_usd
//   /claims  log_index    usd_credited   credited_rate_usd
//
// Two endpoints of one service disagreeing about what to call a log index is a
// defect in this service, not in the clients that read it. It was found by an
// integrator whose heal path read the /verify names off a /claims row and got
// undefined for all three — a heal that would have failed even with a correct
// HTTP client, and would have failed SILENTLY, because "no amount here" and
// "amount is zero" look alike once a number goes missing.
//
// Fixed additively: every /claims row now carries BOTH spellings. Adding names
// cannot break a reader; renaming would have broken the one integrator who had
// already coded to the stored names. The stored file is untouched — it is the
// ledger, and its shape is not an API.
function claimWireShape(c) {
  return {
    ...c,
    logIndex: c.log_index,
    usd: c.usd_credited,
    rate_usd: c.credited_rate_usd,
  };
}

const claimCount = () => readdirSync(DB_DIR).filter(f => f.endsWith('.json')).length;

// BNB Smart Chain, and the payment codes.
const chain = new Chain({ urls: RPCS, token: TOKEN, payTo: PAY_TO, ...(cfg.nodeTimeoutMs ? { nodeTimeoutMs: cfg.nodeTimeoutMs } : {}) });
const codes = new Codes(CODES_DIR);

// How many of the nodes can be used, asked every ten minutes and shown by
// /health: rpc.ankr.com had been refusing everybody for months, and nothing
// said so. null until the first answer.
let nodes = null;
async function lookAtNodes() {
  const n = await chain.probe();
  const line = `${n.answer} of ${n.of} BNB nodes can be used, ${n.needed} have to agree${n.down.length ? ` -- not usable: ${n.down.join(', ')}` : ''}`;
  if (nodes?.line !== line) console.log(line);
  nodes = { answer: n.answer, of: n.of, needed: n.needed, at: new Date().toISOString(), line };
}

// ---------------------------------------------------------------------------
// The rate. An unreadable rate is not a rate of zero -- it is a reason to stop.
// pc.am once advertised a stale price for hours and one service credited a batch
// at one fifteenth of value; both were a number standing in for an answer.
// ---------------------------------------------------------------------------
async function usdRate() {
  const r = await fetch(PRICE_URL, { signal: AbortSignal.timeout(12000) });
  if (!r.ok) throw new Error(`price feed HTTP ${r.status}`);

  // `creditRateUsd`, NOT `price`. This read `Number(j.price)` from the day it
  // was written, and `price` is the ladder's marginal rung -- what a BUYER pays
  // us. It is the one number in the feed that must never credit anything.
  //
  // Why that is not a naming quibble: `creditRateUsd` (a.k.a. `serviceRate`)
  // deliberately TRACKS THE PANCAKESWAP POOL DOWN, and the oracle's own header
  // says why -- buy wPCN cheap in the pool, redeem 1:1 into PCN, spend it at a
  // rail crediting above the pool, and every cent of the gap is free money out
  // of market-hot. The rate follows the pool down precisely to close that. The
  // ladder price does not follow it at all. So crediting wPCN at `price` was
  // re-opening, by hand, the exact leak the rate exists to shut -- and then
  // adding BONUS_PCT on top of it.
  //
  // Measured 2026-09-11 before the fix: price $0.037621 vs creditRate $0.035902
  // = 4.79% over, then +10% bonus = 15.3% more credit than the same value paid
  // in PCN. 7 claims, 130 wPCN, roughly $0.60 given away -- small only because
  // almost nobody has used it yet.
  //
  // THE RULE ITSELF IS creditRateFromBody() IN rate.mjs, pure and tested
  // (rate-test.mjs). It moved out of this function on 2026-09-25, when the owner
  // asked for a minimal price.pc.am body ("simplify the price.pc.am json
  // response"): serviceRate and the `ladder` block leave the root, `stale`
  // becomes the one hold flag, and this rail has to read both shapes while the
  // oracle changes over. A rule that decides money and cannot be run outside a
  // configured server is a rule nobody re-tests.
  return creditRateFromBody(await r.json());
}

// ---------------------------------------------------------------------------
// One transaction hash: what is in it, and whose it is.
// ---------------------------------------------------------------------------
const NOTHING = { pending: 'not visible on chain yet; ask again shortly',
                  reverted: 'that transaction failed on chain; nothing was transferred',
                  no_payment: 'that transaction contains no wPCN transfer to the payment address' };
const nothing = (state) => ({ ok: false, state, message: NOTHING[state] });
const badHash = (v) => (/^0x[0-9a-fA-F]{64}$/.test(v) ? null
  : { ok: false, state: 'bad_request', message: 'txhash must be 0x + 64 hex characters' });

const wpcnOf = (raw) => Number(raw) / 10 ** DECIMALS;
// Too shallow, or in a block that is not in the chain any more. null when neither.
function tooEarly(seen) {
  if (seen.confirmations < MIN_CONF) {
    return { ok: false, state: 'confirming', confirmations: seen.confirmations, required: MIN_CONF,
             message: `seen, waiting for confirmations (${seen.confirmations}/${MIN_CONF})` };
  }
  // Detect, refuse, and say so -- never silently accept, never auto-reverse
  // anything already credited (rule 4).
  if (!seen.canonical) {
    return { ok: false, state: 'reorged',
             message: 'the block holding this transaction is no longer canonical; not crediting' };
  }
  return null;
}

// Whose is it, going by its amount: 'you', 'someone_else' or 'nobody'.
function codeOwner(raw, project, userRef) {
  const owner = codes.owner(codeOfAmount(raw));
  if (!owner) return 'nobody';
  return owner.project === project && owner.user_ref === userRef ? 'you' : 'someone_else';
}

// LOOK, WITHOUT CLAIMING. /verify banks what it finds in the same breath, so
// until 2026-12-23 nobody could see an amount before the payment was spent.
async function look(txhash, project, userRef) {
  const bad = badHash(txhash);
  if (bad) return bad;
  txhash = txhash.toLowerCase();
  const seen = await chain.read(txhash);
  if (seen.state !== 'found') return nothing(seen.state);
  if (!seen.transfers.length) return nothing('no_payment');
  const early = tooEarly(seen);
  return {
    ...(early ?? { ok: true, state: 'found', confirmations: seen.confirmations }),
    transfers: seen.transfers.map((t) => {
      const claim = readClaim(txhash, t.logIndex);
      return {
        logIndex: t.logIndex, payer: t.payer, wpcn: wpcnOf(t.raw), wpcn_raw: String(t.raw),
        code: codeOfAmount(t.raw),
        code_owner: codeOwner(t.raw, project, userRef),
        claimed: claim !== null,
        // As below: a claim that is not yours says that much and no more.
        yours: claim !== null && claim.project === project && (userRef === null || claim.user_ref === userRef),
      };
    }),
  };
}

async function verify(txhash, project, userRef, { expectedPayer = null, requireCode = false } = {}) {
  const bad = badHash(txhash);
  if (bad) return bad;
  if (expectedPayer !== null && expectedPayer !== undefined && expectedPayer !== '') {
    if (!/^0x[0-9a-fA-F]{40}$/.test(String(expectedPayer))) {
      return { ok: false, state: 'bad_request', message: 'expected_payer must be 0x + 40 hex characters' };
    }
    expectedPayer = String(expectedPayer).toLowerCase();
  } else {
    expectedPayer = null;
  }
  txhash = txhash.toLowerCase();

  // 'pending' is genuinely ambiguous -- unmined, dropped, or simply not yet
  // visible to the nodes we happened to reach. It is NOT "no payment".
  const seen = await chain.read(txhash);
  if (seen.state !== 'found') return nothing(seen.state);
  // Several transfers in one transaction are legal.
  if (!seen.transfers.length) return nothing('no_payment');

  // Optional: when a project knows which BSC wallet the customer registered
  // (`expected_payer`), a transfer from any other sender is left alone.
  const transfers = expectedPayer
    ? seen.transfers.filter((t) => t.payer === expectedPayer)
    : seen.transfers;

  if (!transfers.length) {
    return { ok: false, state: 'wrong_payer',
             message: 'that transfer did not come from expected_payer; nothing was claimed' };
  }
  const early = tooEarly(seen);
  if (early) return early;

  const results = [];
  const open = [];
  for (const t of transfers) {
    const already = readClaim(txhash, t.logIndex);
    if (already) { results.push(claimedRow(already, txhash, t.logIndex, project, userRef)); continue; }

    // The amount says whose it is (codes.mjs). A code belongs to one customer of
    // one service, and that holds for a service that has never heard of codes
    // too: they all share the address, so one that ignored them would be the way
    // round. Such a caller gets the answer it already knows for "not yours".
    const whose = codeOwner(t.raw, project, userRef);
    if (whose !== 'you' && requireCode) {
      results.push({ state: 'wrong_code', txhash, logIndex: t.logIndex, yours: false,
                     wpcn: wpcnOf(t.raw), wpcn_raw: String(t.raw), payer: t.payer, code: codeOfAmount(t.raw) });
    } else if (whose === 'someone_else') {
      results.push({ state: 'already_claimed', txhash, logIndex: t.logIndex, yours: false, reserved: true });
    } else {
      open.push(t);
      continue;
    }
    console.log(`left alone: ${project} asked for ${txhash.slice(0, 12)} #${t.logIndex}, whose amount carries ${whose === 'nobody' ? 'no code' : 'the code of another customer'}`);
  }

  // Read ONCE, before anything is banked, and stamped on every row. If it
  // throws, nothing is written and the caller retries later; that is much better
  // than a guessed rate. (It used to be read for each transfer: failing at the
  // second one, it left the first banked and nobody told -- the retry then
  // reported only the second.)
  const rate = open.length ? await usdRate() : null;
  for (const t of open) {
    const wpcn = wpcnOf(t.raw);
    const usd = wpcn * rate * (1 + BONUS_PCT / 100);
    const rec = {
      txhash, log_index: t.logIndex,
      block_number: seen.blockNumber,
      block_hash: seen.blockHash,
      payer: t.payer,
      wpcn_raw: t.raw.toString(),
      wpcn,
      credited_rate_usd: rate,       // rule 2: stamped once, never recomputed
      bonus_pct: BONUS_PCT,
      usd_credited: usd,
      project, user_ref: userRef,
      at: Math.floor(Date.now() / 1000),
    };

    // Lost the race. Somebody claimed this between our read above and here --
    // two projects submitting the same hash at once. Report it as claimed
    // rather than crediting, and re-read to say who got it.
    if (!insertClaim(rec)) {
      results.push(claimedRow(readClaim(txhash, t.logIndex), txhash, t.logIndex, project, userRef));
      continue;
    }
    results.push({
      state: 'credited',
      txhash, logIndex: t.logIndex,
      wpcn, wpcn_raw: rec.wpcn_raw,
      rate_usd: rate,
      bonus_pct: BONUS_PCT,
      usd,
      confirmations: seen.confirmations,
    });
  }

  const credited = results.filter(r => r.state === 'credited');
  const wrong = results.some(r => r.state === 'wrong_code');
  return {
    ok: credited.length > 0,
    state: credited.length ? 'credited' : wrong ? 'wrong_code' : 'already_claimed',
    ...(wrong && !credited.length ? { message: 'the amount does not end in this customer\'s code; nothing was claimed' } : {}),
    confirmations: seen.confirmations,
    transfers: results,
    usd_total: credited.reduce((a, r) => a + r.usd, 0),
    wpcn_total: credited.reduce((a, r) => a + r.wpcn, 0),
  };
}

// Idempotent by construction: a retry after a lost response, or a second
// project trying the same hash, both land here instead of double-crediting.
// A claim that is NOT yours tells you one thing and one thing only: do not
// credit it. Who banked it, which of THEIR customers it belongs to and what it
// was worth are another tenant's business -- and user_ref is a customer
// identifier. Answer the question that was asked; do not narrate someone else's
// ledger.
function claimedRow(claim, txhash, logIndex, project, userRef) {
  const mine = claim.project === project && claim.user_ref === userRef;
  return mine
    ? { state: 'already_claimed', txhash, logIndex,
        wpcn: claim.wpcn, wpcn_raw: claim.wpcn_raw, usd: claim.usd_credited,
        project: claim.project, user_ref: claim.user_ref,
        at: claim.at, yours: true }
    : { state: 'already_claimed', txhash, logIndex, yours: false };
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------
const readBody = req => new Promise((res, rej) => {
  let b = ''; let n = 0;
  req.on('data', c => { n += c.length; if (n > 64 * 1024) { rej(new Error('body too large')); req.destroy(); } b += c; });
  req.on('end', () => res(b));
  req.on('error', rej);
});

function safeEq(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

function projectFor(req) {
  const auth = req.headers.authorization || '';
  const m = auth.match(/^Bearer\s+(.+)$/i);
  if (!m) return null;
  // OWN keys only, compared in constant time. CLIENTS is a plain object, so a
  // bare CLIENTS[token] also answers "constructor", "__proto__", "toString" ...
  const token = m[1].trim();
  let matched = null;
  for (const k of Object.keys(CLIENTS)) {
    if (safeEq(token, k)) matched = CLIENTS[k] || null;
  }
  return matched;
}

createServer(async (req, res) => {
  const send = (code, obj) => {
    const body = JSON.stringify(obj, null, 2) + '\n';
    res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  };
  try {
    const url = new URL(req.url, 'http://x');

    if (url.pathname === '/health') {
      // Deliberately NOT a chain call: a health endpoint that depends on a
      // third party goes red when the third party hiccups, and then nobody
      // trusts it. It answers "this process is up and its ledger is writable".
      const n = claimCount();
      return send(200, { ok: true, claims: n, payTo: PAY_TO, bonusPercent: BONUS_PCT,
                         minConfirmations: MIN_CONF,
                         // The last background count, not a question asked now.
                         nodes: nodes && { answer: nodes.answer, of: nodes.of, needed: nodes.needed, at: nodes.at } });
    }

    // Read-only aggregate for the unified admin panel. Its own token, checked
    // BEFORE projectFor(), so a project bearer cannot reach it and this token
    // cannot reach /verify or /claims. Counts and sums only -- `payer` and
    // `user_ref` identify real people and appear nowhere below.
    if (url.pathname === '/stats' && req.method === 'GET') {
      const want = cfg.readToken;
      const m = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
      if (!want || !m || !safeEq(m[1].trim(), want)) {
        return send(401, { ok: false, error: 'stats requires the read-only token' });
      }
      const today = new Date().toISOString().slice(0, 10);
      const byProject = {};
      let wpcn = 0, usd = 0, todayCount = 0, newest = null, unreadable = 0;
      for (const f of readdirSync(DB_DIR)) {
        if (!f.endsWith('.json')) continue;
        let c;
        try { c = JSON.parse(readFileSync(join(DB_DIR, f), 'utf8')); }
        catch { unreadable += 1; continue; }   // a bad file is counted, never skipped silently
        const p = c.project || 'unknown';
        byProject[p] = byProject[p] || { claims: 0, wpcn: 0, usd: 0 };
        byProject[p].claims += 1;
        byProject[p].wpcn += Number(c.wpcn) || 0;
        byProject[p].usd += Number(c.usd_credited) || 0;
        wpcn += Number(c.wpcn) || 0;
        usd += Number(c.usd_credited) || 0;
        const iso = typeof c.at === 'number' ? new Date(c.at * 1000).toISOString()
                  : typeof c.at === 'string' ? c.at : null;
        if (iso) {
          if (iso.slice(0, 10) === today) todayCount += 1;
          if (!newest || iso > newest) newest = iso;
        }
      }
      return send(200, {
        ok: true,
        claims: claimCount(),
        claims_today: todayCount,
        unreadable_records: unreadable,
        wpcn_total: Number(wpcn.toFixed(8)),
        usd_credited_total: Number(usd.toFixed(2)),
        newest_claim_at: newest,
        by_project: byProject,
        projects_configured: Object.keys(CLIENTS).length,
        codes_given_out: codes.used(),
        pay_to: PAY_TO,
        min_confirmations: MIN_CONF,
        bonus_percent: BONUS_PCT,
      });
    }

    const project = projectFor(req);
    if (!project) return send(401, { ok: false, error: 'unknown or missing bearer token' });

    if (req.method === 'POST' && ['/verify', '/look', '/code'].includes(url.pathname)) {
      let body;
      try { body = JSON.parse(await readBody(req) || '{}'); }
      catch { return send(400, { ok: false, error: 'body must be JSON' }); }
      if (body === null || typeof body !== 'object') return send(400, { ok: false, error: 'body must be a JSON object' });

      const { txhash, user_ref, expected_payer, require_code, prefer } = body;
      const ref = user_ref === undefined || user_ref === null || user_ref === '' ? null : String(user_ref);
      if (ref !== null && ref.length > 200) return send(400, { ok: false, error: 'user_ref is too long' });
      try {
        if (url.pathname === '/code') {
          // This customer's payment code: given out the first time, the same ever after.
          if (ref === null) return send(400, { ok: false, error: 'user_ref is required' });
          if (prefer !== undefined && prefer !== null && !isCode(String(prefer))) return send(400, { ok: false, error: 'prefer must be a five-digit code' });
          const code = codes.allot(project, ref, prefer ?? null);
          if (!code) throw new Error('no payment code is left');
          return send(200, { ok: true, code, example: exampleAmount(code), payTo: PAY_TO, minConfirmations: MIN_CONF });
        }
        if (!txhash || (ref === null && url.pathname === '/verify')) {
          return send(400, { ok: false, error: url.pathname === '/verify' ? 'txhash and user_ref are both required' : 'txhash is required' });
        }
        // Anything but true or false is a mistake in the caller, and guessing it
        // to be false would switch the protection off without a word.
        if (require_code !== undefined && typeof require_code !== 'boolean') {
          return send(400, { ok: false, state: 'bad_request', message: 'require_code must be true or false' });
        }
        const out = url.pathname === '/look'
          ? await look(String(txhash), project, ref)
          : await verify(String(txhash), project, ref, { expectedPayer: expected_payer, requireCode: require_code === true });
        // 200 for a definite answer either way; 503 when we could not look.
        return send(out.state === 'bad_request' ? 400 : 200, out);
      } catch (e) {
        // Rule 3, at the outermost edge: we could not read, so we resolve
        // nothing. 503 tells the caller to retry rather than to give up.
        console.error(`${url.pathname}: ${e.message}`);
        return send(503, { ok: false, state: 'unreadable', message: String(e.message) });
      }
    }

    if (url.pathname === '/claims' && req.method === 'GET') {
      const userRef = url.searchParams.get('user_ref');
      if (!userRef) return send(400, { ok: false, error: 'user_ref is required' });
      return send(200, { ok: true, project, claims: claimsFor(project, userRef) });
    }

    return send(404, { ok: false, error: 'no such endpoint' });
  } catch (e) {
    return send(500, { ok: false, error: String(e && e.message) });
  }
}).listen(PORT, BIND, () => {
  console.log(`pcoin-wpcn-pay on ${BIND}:${PORT}`);
  console.log(`  paying to ${PAY_TO}, ${MIN_CONF} confirmations, +${BONUS_PCT}% bonus`);
  console.log(`  ${Object.keys(CLIENTS).length} project token(s) configured, ${codes.used()} payment code(s) given out`);
  // Every ten minutes, and every minute while too few answer, so that the bad news does not outlive the trouble.
  const count = async () => {
    try { await lookAtNodes(); } catch (e) { console.error(`the nodes could not be counted: ${e.message}`); }
    setTimeout(count, (nodes && nodes.answer >= nodes.needed ? 10 : 1) * 60_000);
  };
  count();
});
