#!/usr/bin/env node
// The deposit watcher.
//
// ITS OWN PROCESS AND ITS OWN TIMER, deliberately. Run as a setInterval inside
// the bot it would share one MemoryMax=, so a conversation-history spike would
// OOM-kill the credit path, Restart=always would hide that behind
// `active (running)`, and OnFailure= could never fire for a dead interval.
// Separate processes also mean this one never needs the OonaCode key, and the
// Telegram-facing one never needs the explorer or the rate oracle.
//
// THE ORDER OF THE TICK IS LOAD-BEARING. Each step's comment says which
// incident it comes from.

import { appendFileSync, writeFileSync, renameSync, openSync, fsyncSync, closeSync } from 'node:fs';
import { dirname } from 'node:path';

import { loadConfig } from './lib/config.mjs';
import { log, errFields, addrTag, chatTag, installCrashHandlers, setLevel } from './lib/log.mjs';
import { openDb, assertSchema, pendingMigrations, kvGet, kvSet, kvGetJson, kvSetJson } from './lib/db.mjs';
import { nowSec } from './lib/time.mjs';
import { ExplorerClient, indexHealth, addressTouched, BudgetExhausted, explorerUrls, corroboratorIndependence } from './lib/explorer.mjs';
import { readRate, floorParity } from './lib/rate.mjs';
import { issuedAddresses, poolStats } from './lib/pool.mjs';
import { recordHistory } from './lib/pcn-history.mjs';
import { checkPcnBooks, pcnBooksNow } from './lib/pcn-books.mjs';
import { creditDepositSafe, reconcile, creditedUsdLast30Days, CreditResult, configureRebate, openDeposits, REDRIVE_FROM } from './lib/deposits.mjs';
import { TelegramClient, escapeHtml } from './lib/telegram.mjs';
import { t, langOf } from './lib/i18n.mjs';
import { satsToPcnString, microUsdToString, satsToNanoUsd, splitNano } from './lib/money.mjs';

const cfg = loadConfig();
const RAIL = cfg.strOr('RAIL_NAME', 'pcnaibot');
const DB_PATH = cfg.str('DB_PATH');
const HEARTBEAT_FILE = cfg.strOr('HEARTBEAT_FILE', '/var/lib/pcnaibot/heartbeat.json');
const WATCHER_LOG = cfg.strOr('WATCHER_LOG', '/var/log/pcnaibot/watcher.log');

const MIN_CONF = cfg.int('MIN_CONF', 3);
const MIN_CONF_COINBASE = cfg.int('MIN_CONF_COINBASE', 100);
const MIN_BLOCK_HEIGHT = cfg.int('MIN_BLOCK_HEIGHT', 2800);
const MIN_DEPOSIT_SAT = BigInt(cfg.int('MIN_DEPOSIT_PCN', 1)) * 100000000n;
const CORROBORATE_ABOVE_MICRO = BigInt(Math.round(cfg.num('CORROBORATE_ABOVE_USD', 250) * 1e6));
const CAP_USER_MICRO = BigInt(Math.round(cfg.num('CAP_30D_USD_PER_USER', 2000) * 1e6));
const CAP_GLOBAL_MICRO = BigInt(Math.round(cfg.num('CAP_30D_USD_GLOBAL', 20000) * 1e6));
const MARGIN = cfg.num('MARGIN', 3.0);

const DROP_AFTER_KNOWN_TICKS = 60; // ~1h of ticks in which the mempool WAS readable

// Accumulated by redriveDeposit(), reset at the top of each tick. A module
// scalar rather than a return value because credits happen on two code paths.
let creditedThisTick = 0n;

installCrashHandlers();
// A tick that cannot explain itself is a tick you debug by guesswork.
setLevel(cfg.strOr('LOG_LEVEL', 'info'));

// The P3 rebate, from the config file rather than the environment.
//
// This unit passes no environment variables at all -- config is a read-only
// bind mount so `docker inspect` cannot print secrets -- so the env-only switch
// could never be set in production. The result: the bounty page advertised
// "10% back", the code was correct, and it had paid out zero times.
//
// Logged EVERY start, on or off. A money switch nobody can see the state of is
// how this one stayed off for days without anybody noticing.
{
  const r = configureRebate({
    ppm: cfg.strOr('REBATE_PPM', null),
    capSat: cfg.strOr('REBATE_CAP_SAT', null),
    from: cfg.strOr('REBATE_FROM', null),
  });
  if (r.ppm > 0n && r.from > 0n) {
    log.info('P3 rebate is ON', {
      percent: Number(r.ppm) / 10000, cap_pcn: Number(r.capSat) / 1e8,
      from: new Date(Number(r.from) * 1000).toISOString(),
    });
  } else {
    log.info('P3 rebate is OFF', {
      why: r.ppm <= 0n ? 'REBATE_PPM is 0' : 'REBATE_FROM is unset, so no deposit qualifies',
    });
  }
}

// ---------------------------------------------------------------------------
// Heartbeat.
//
// STAMPED ONLY AFTER A TICK COMPLETES, and STAMPED ON THE DISABLED PATH TOO.
// A disabled tick that stamps nothing produces a misattributed "No tick for 15
// min" DOWN alert; a disabled tick that stamps ok:true with no `skipped` reads
// as perfectly healthy while deposits land on chain uncredited.
//
// `at` in SECONDS. webai wrote milliseconds and its staleness alert could not
// fire at all.
//
// `pcn_books` is the chain-against-rows check (lib/pcn-books.mjs), carried on
// EVERY path so that a day of failing ticks ages into 'unknown' instead of
// repeating the last good answer. It is never an `ok: false`: the monitor reads
// that as "every run fails", and the run did not.
// ---------------------------------------------------------------------------
function writeHeartbeat({ ok, lastError, summary }) {
  const payload = JSON.stringify({
    at: nowSec(),
    ok: !!ok,
    last_error: lastError ?? null,
    summary: summary ?? {},
    pcn_books: pcnBooksNow(db),
  });
  // tmp + fsync + rename + fsync(dir): an interrupted write must never leave a
  // truncated heartbeat, which would read as a corrupt rail rather than a
  // healthy one.
  const tmp = `${HEARTBEAT_FILE}.tmp`;
  writeFileSync(tmp, payload);
  const fd = openSync(tmp, 'r');
  fsyncSync(fd);
  closeSync(fd);
  renameSync(tmp, HEARTBEAT_FILE);
  try {
    const dfd = openSync(dirname(HEARTBEAT_FILE), 'r');
    fsyncSync(dfd);
    closeSync(dfd);
  } catch { /* directory fsync is best effort on some filesystems */ }
}

// The tick summary line the monitor greps. It MUST contain `seen=` (that is how
// pcoin-deposit-watch counts a tick) and `skipped=<reason>` when the tick
// credits nothing -- check_holding is file-based and reads exactly this.
function writeSummaryLine(fields) {
  const parts = Object.entries(fields).map(([k, v]) => `${k}=${v}`);
  const line = `${new Date().toISOString()} ${RAIL} ${parts.join(' ')}\n`;
  try { appendFileSync(WATCHER_LOG, line); }
  catch (e) { log.warn('could not append to watcher log', errFields(e)); }
  process.stdout.write(line);
}

// ---------------------------------------------------------------------------

const db = openDb(DB_PATH);
const pend = pendingMigrations(db);
if (pend.length) {
  // Refuse rather than run against a schema we have not migrated. A watcher
  // that credits against the wrong schema is worse than one that does not run.
  log.error('refusing to start: pending migrations', { count: pend.length, first: pend[0].name });
  writeHeartbeat({ ok: false, lastError: 'pending migrations', summary: { skipped: ['migrations_pending'] } });
  process.exit(1);
}
assertSchema(db);

const kvStore = {
  getJson: (k) => kvGetJson(db, k),
  setJson: (k, v) => kvSetJson(db, k, v),
};

// Reads go to EXPLORER_API_URL (loopback on the explorer's own host), falling
// back to EXPLORER_URL. See explorerUrls() for why the two are kept apart.
const EXPLORER = explorerUrls(cfg);
const explorer = new ExplorerClient(EXPLORER.apiUrl, {
  budget: cfg.int('EXPLORER_REQ_BUDGET', 40),
});

// D11. Configured or not, this is resolved ONCE at startup and compared by
// HOSTNAME -- HTTPS://, :443, //api and a trailing dot all slip past a string
// compare and make the oracle corroborate itself.
// Checked against BOTH explorer URLs -- see corroboratorIndependence().
const corroborateUrl = cfg.strOr('EXPLORER_CORROBORATE_URL', null);
let corroborator = null;
if (corroborateUrl) {
  const ind = corroboratorIndependence(EXPLORER, corroborateUrl);
  if (!ind.independent) {
    log.error('EXPLORER_CORROBORATE_URL is NOT an independent host; refusing to use it', { reason: ind.reason });
  } else {
    corroborator = new ExplorerClient(corroborateUrl, { budget: 10 });
  }
}

const tg = (() => {
  try { return new TelegramClient(cfg.str('TELEGRAM_TOKEN')); }
  catch { log.warn('no Telegram token configured; user notifications disabled'); return null; }
})();

// Best effort, never fatal, and ALWAYS after the money is committed. One after another BESIDE the deposits, never
// in front of them: Telegram being slow or away must not hold up a credit.
let outgoing = Promise.resolve();
function notify(chatId, html) {
  if (!tg || chatId === null || chatId === undefined) return;
  outgoing = outgoing.then(async () => {
    const r = await tg.sendMessage(chatId, html);
    if (!r.ok) log.warn('Telegram did not take a user notification', { chat: chatTag(chatId), why: r.description });
  }).catch((e) => log.warn('user notification failed', errFields(e)));
}

// A notice in the user's own language (users.lang, set by the bot).
function say(chatId, key, vars = {}) {
  if (chatId === null || chatId === undefined) return '';
  return t(langOf(db, chatId), key, vars);
}

// "Payment is in a block", by deposit id: { dep, conf }. It waits for the end of the tick, because a payment that is
// credited in the same tick gets only the credit message.
const inBlock = new Map();

// The end of a tick, however it went. A message that hangs gives up after 30 s by itself. After 45 s the rest is
// dropped, never sent later: the next tick is due a minute after this one, and must not wait for Telegram either.
const NOTICE_WAIT_MS = 45_000;
async function sendNotices() {
  for (const { dep, conf } of inBlock.values()) {
    notify(dep.chat_id, say(dep.chat_id, 'dep.confirming', { pcn: escapeHtml(satsToPcnString(dep.amount_sat)), conf }));
  }
  const late = new Promise((r) => setTimeout(r, NOTICE_WAIT_MS, 'late'));
  if (await Promise.race([outgoing, late]) === 'late') log.warn('Telegram is too slow; the rest of the user notifications are dropped');
}

// ---------------------------------------------------------------------------
// The tick.
// ---------------------------------------------------------------------------
async function tick() {
  explorer.resetBudget();
  if (corroborator) corroborator.resetBudget();
  creditedThisTick = 0n;
  checkPcnBooks(db, null); // starts the check's clock on the very first tick, whatever happens next

  const skipped = [];
  let seen = 0;
  let credited = 0;
  let held = 0;

  // --- step 1: the enabled master switch --------------------------------
  const enabled = (kvGet(db, 'enabled') ?? (cfg.bool('ENABLED', true) ? '1' : '0')) === '1';
  if (!enabled) {
    // webai's branch, copied deliberately: whether this is a fault depends on
    // whether an address has ever been ISSUED. If one has, anything the user
    // sends is landing on chain and is NOT being credited.
    const stats = poolStats(db);
    skipped.push('disabled');
    writeSummaryLine({ seen: 0, credited: 0, skipped: 'disabled', issued: stats.issued });
    writeHeartbeat({ ok: true, lastError: null, summary: { skipped, issued_addresses: stats.issued } });
    return;
  }

  // --- step 2: watch every ISSUED address -------------------------------
  // `assigned_at IS NOT NULL`, NOT `chat_id IS NOT NULL`. An address shown to a
  // human can receive coin forever; a deleted user nulls chat_id.
  const watched = issuedAddresses(db);
  seen = watched.length;

  // --- step 3: /api/status ----------------------------------------------
  const status = await explorer.status();
  if (!status.readable) {
    // Unreachable. RETURN, CREDIT NOTHING. An errored explorer call is not
    // "no payment".
    skipped.push('explorer_unreadable');
    writeSummaryLine({ seen, credited: 0, skipped: `explorer_unreadable:${status.reason}` });
    writeHeartbeat({ ok: true, lastError: status.reason, summary: { skipped } });
    return;
  }

  // --- step 4: index health, three fields and nothing else --------------
  if (!status.health.healthy) {
    skipped.push('index_unhealthy');
    writeSummaryLine({ seen, credited: 0, skipped: `index_unhealthy:${status.health.reason}` });
    writeHeartbeat({ ok: true, lastError: status.health.reason, summary: { skipped } });
    return;
  }
  const tipHeight = status.health.indexedHeight;

  // A real mid-reorg signal is the CHANGE between two reads, never the value of
  // a lifetime counter.
  const prevCounters = kvGetJson(db, 'watch:index_counters');
  const nowCounters = { reorgCount: status.health.reorgCount, blocksUnwound: status.health.blocksUnwound };
  const reorgMoved = prevCounters
    && (prevCounters.reorgCount !== nowCounters.reorgCount
        || prevCounters.blocksUnwound !== nowCounters.blocksUnwound);
  kvSetJson(db, 'watch:index_counters', nowCounters);
  if (reorgMoved) {
    log.warn('index reorg counters MOVED since last tick (a real signal, unlike their value)', {
      from_reorg: prevCounters.reorgCount, to_reorg: nowCounters.reorgCount,
      from_unwound: prevCounters.blocksUnwound, to_unwound: nowCounters.blocksUnwound,
    });
  }

  // --- the rate, read ONCE per tick -------------------------------------
  const rate = await readRate(kvStore, cfg);
  if (!rate.usable) {
    // Not fatal to the tick -- we still want to RECORD sightings and
    // confirmations. It is fatal to CREDITING, which is gated below.
    log.warn('rate not usable this tick; nothing will be credited', { reason: rate.reason });
  } else if (rate.source === 'cache') {
    log.warn('crediting from a CACHED rate', { ageSeconds: rate.cacheAgeSeconds, reason: rate.reason });
  }

  // Floor parity is a TIMER CHECK, not a credit gate: at credit time we CREDIT
  // AND FLAG. Refusing here would keep coins that are already ours and give
  // nothing back.
  let floorFlag = null;
  if (rate.usable && rate.rateFloorUsd !== null) {
    const fp = floorParity(rate.rate, rate.rateFloorUsd, MARGIN);
    if (fp.evaluable && !fp.ok) {
      floorFlag = `floor_parity ratio=${fp.ratio.toFixed(3)} > M=${MARGIN}`;
      log.warn('floor parity breached -- credit and flag, do NOT stop crediting', { ratio: fp.ratio, margin: MARGIN });
    }
  }

  const byAddress = new Map(watched.map((w) => [w.address, w]));
  let touchedCount = 0;
  const totals = new Map();   // address -> { txCount, received }, as read THIS tick
  const unread = new Set();   // touched addresses whose history has not been read yet this tick
  let unsettled = 0;

  try {
    // --- step 5/6: batch balances, detect touched --------------------------
    const touched = [];
    for (let i = 0; i < watched.length; i += 500) {
      const chunk = watched.slice(i, i + 500).map((w) => w.address);
      const res = await explorer.addresses(chunk);
      if (!res.readable) {
        // On a throw, fall back to "CHECK THEM ALL", never "assume none".
        log.warn('address batch unreadable; falling back to checking all', { reason: res.reason });
        for (const a of chunk) touched.push(a);
        continue;
      }
      const entries = Array.isArray(res.json?.addresses) ? res.json.addresses : null;
      if (!entries) {
        log.warn('address batch had an unrecognised body shape; treating all as touched');
        for (const a of chunk) touched.push(a);
        continue;
      }
      const answered = new Set();
      for (const entry of entries) {
        const row = byAddress.get(String(entry?.address ?? '').toLowerCase());
        if (!row) continue;
        answered.add(row.address);
        const prev = row.last_tx_count === null || row.last_tx_count === undefined
          ? null
          : { txCount: row.last_tx_count, received: row.last_received_sat };
        const t = addressTouched(entry, prev);
        if (Number.isInteger(t.txCount) && Number.isInteger(t.received)) {
          totals.set(row.address, { txCount: t.txCount, received: t.received });
        }
        if (t.touched) {
          // THE NEW TOTALS ARE NOT SAVED HERE. They were until 2026-12-22, before the history was
          // read, and a history that then failed left a payment with no row and an address that
          // looked unchanged: missed for good, silently. recordHistory() saves them, with the rows.
          touched.push(row.address);
          log.debug('address touched', { addr: addrTag(row.address), reason: t.reason });
        } else {
          db.prepare('UPDATE pcn_addresses SET last_observed_at=? WHERE address=?').run(nowSec(), row.address);
        }
      }
      // An address the reply left out is unknown, not unchanged.
      const missing = chunk.filter((a) => !answered.has(a));
      if (missing.length) {
        log.warn('address batch left out some addresses; treating them as touched', { count: missing.length });
        touched.push(...missing);
      }
    }

    touchedCount = touched.length;
    for (const a of touched) unread.add(a);
    log.debug('touched set', { count: touched.length, first: touched[0] ? addrTag(touched[0]) : '-' });

    // --- step 7/8/10/11: per touched address ------------------------------
    for (const addr of touched) {
      const txs = await explorer.addressTxs(addr, { limit: 200 });
      if (!txs.readable) { skipped.push('txs_unreadable'); continue; }

      // Re-check index health PER RESPONSE: a reorg can start mid-cycle.
      const h = indexHealth(txs.json);
      if (!h.healthy) { skipped.push('index_unhealthy_midcycle'); break; }

      const row = byAddress.get(addr);
      if (!row) {
        // touched named an address we are not watching. Impossible by
        // construction, so say so rather than skipping quietly.
        log.error('touched address is not in the watch map', { addr: addrTag(addr) });
        continue;
      }

      // --- steps 10 and 11: the mempool pass and the confirmed pass --------
      // Rows first, and the totals with them (lib/pcn-history.mjs). Everything
      // below this line may fail without losing a payment.
      log.debug('mempool pass', {
        addr: addrTag(addr), known: String(txs.json?.unconfirmed?.known),
        items: Array.isArray(txs.json?.unconfirmed?.items) ? txs.json.unconfirmed.items.length : 'not-an-array',
      });
      const hist = recordHistory(db, { address: addr, chatId: row.chat_id, totals: totals.get(addr) ?? null, txs: txs.json });
      unread.delete(addr);
      if (!hist.settled && totals.has(addr)) {
        unsettled++;
        log.warn('address history does not cover its totals; reading it again next tick', { addr: addrTag(addr), why: hist.why });
      }

      // Message the user ONCE, on the transition only. That a payment is in a block they hear from redriveDeposit(),
      // which knows whether it was mined. One outside a block never was, so MIN_CONF is right here.
      for (const sat of hist.seen) {
        notify(row.chat_id, say(row.chat_id, 'dep.seen', { pcn: escapeHtml(satsToPcnString(sat)), conf: MIN_CONF }));
      }
      // New rows are credited on a LATER pass, deliberately: one thing per pass
      // keeps the ordering auditable. Rows already open are re-driven now.
      for (const dep of hist.open) {
        const r = await redriveIsolated({ dep, tipHeight, rate, floorFlag });
        if (r === 'credited') credited++;
        else if (r === 'held') held++;
      }
    }

    // --- step 9: RE-DRIVE HELD ROWS FROM OUR OWN TABLE, EVERY TICK --------
    //
    // The single most valuable thing to do differently from webbuilderbot.
    // Addresses are reused forever, so a held deposit eventually falls out of
    // the 200-tx window -- and from that moment it is money received, recorded,
    // and never credited again, with nothing alerting. Its author documented
    // the cliff and did not remove it.
    const { moving, waiting } = openDeposits(db);
    for (const dep of [...moving, ...waiting]) {
      const r = await redriveIsolated({ dep, tipHeight, rate, floorFlag });
      if (r === 'credited') credited++;
      else if (r === 'held') held++;
      // After it was asked about, not before: the budget may run out on any of them.
      if (waiting.includes(dep)) kvSet(db, REDRIVE_FROM, String(dep.id));
    }

    // --- step 12: the reorg re-check -------------------------------------
    await reorgRecheck(tipHeight);
  } catch (e) {
    if (e instanceof BudgetExhausted) {
      // Carry the unfinished work to the next tick rather than bursting past
      // the shared 20/s bucket and 429ing the iOS wallet's broadcasts.
      skipped.push('request_budget');
      log.warn('per-tick explorer budget exhausted; carrying work to next tick', { spent: explorer.spent });
    } else {
      log.error('tick failed', errFields(e));
      writeSummaryLine({ seen, credited, skipped: `error:${String(e.message).slice(0, 80)}` });
      writeHeartbeat({ ok: false, lastError: String(e.message).slice(0, 200), summary: { skipped } });
      return;
    }
  }

  if (!rate.usable) skipped.push('rate_unusable');

  // The safety net: what the chain says each address received against our rows.
  // No requests -- it uses the totals this tick already read. It never credits.
  const books = checkPcnBooks(db, { watched, totals, unread });
  const booksView = pcnBooksNow(db);
  if (booksView.state === 'mismatch') {
    log.error('PCN BOOKS DO NOT MATCH THE CHAIN -- a person must look', {
      addresses: booksView.problems.length, first: booksView.problems[0].text, compared: books.compared,
    });
  }

  // The reconciliation invariant, every tick.
  const rec = reconcile(db);
  if (!rec.ok) {
    log.error('RECONCILIATION DRIFT', { drifts: rec.drifts.length, first: JSON.stringify(rec.drifts[0]).slice(0, 200) });
    skipped.push('reconcile_drift');
  }

  const summaryFields = {
    seen,
    touched: touchedCount,
    credited,
    held,
    credited_usd: microUsdToString(creditedThisTick, 6),
    reqs: explorer.spent,
  };
  // Not `skipped=`: the monitor reads that as a tick that credits nothing.
  if (unsettled) summaryFields.unsettled = unsettled;
  if (skipped.length) summaryFields.skipped = skipped.join(',');
  writeSummaryLine(summaryFields);
  writeHeartbeat({
    ok: true,
    lastError: null,
    summary: { seen, credited, held, skipped, reconcile_ok: rec.ok, requests: explorer.spent },
  });
}

// ---------------------------------------------------------------------------
// ONE BAD DEPOSIT MUST NOT STOP THE OTHERS.
//
// Without this, a throw here escapes to the tick-level catch, which RETURNS --
// so the whole tick dies and nothing after it runs. The condition that caused
// the throw is usually persistent (a deposit to an address whose user row is
// gone throws `no users row for chat` every time), so the rail stops crediting
// for EVERY user, permanently, on account of one row. Measured 2026-09-16 with
// §8 test 6.
//
// `held` is the state that already exists for "we cannot resolve this one": it
// is not credited, not rejected, and a human is told. So the bad row is held
// and the loop carries on. This is §7.13 -- isolate every step that runs before
// money moves.
// ---------------------------------------------------------------------------
async function redriveIsolated(args) {
  try {
    return await redriveDeposit(args);
  } catch (e) {
    if (e instanceof BudgetExhausted) throw e;   // a tick-wide condition, not this deposit's
    log.error('deposit could not be processed; holding it and continuing', {
      deposit: args.dep.id, ...errFields(e),
    });
    db.prepare(`UPDATE pcn_deposits SET status='held', flagged_reason=? WHERE id=?`)
      .run(`redrive threw: ${String(e.message).slice(0, 160)}`, args.dep.id);
    return 'held';
  }
}

// ---------------------------------------------------------------------------
// Re-check one open deposit directly, by txid, against the authoritative
// record. This is what makes a held row recoverable forever.
// ---------------------------------------------------------------------------
async function redriveDeposit({ dep, tipHeight, rate, floorFlag }) {
  const hold = (reason) => {
    db.prepare('UPDATE pcn_deposits SET status=?, note=? WHERE id=?').run('held', reason.slice(0, 300), dep.id);
    return 'held';
  };

  const txr = await explorer.tx(dep.txid);
  if (!txr.readable) {
    // Unreadable resolves NOTHING. Not dropped, not rejected.
    return 'unreadable';
  }
  const tx = txr.tx;

  const status = tx.status;
  const height = tx.height;
  const confirmations = tx.confirmations;

  // Mempool / unconfirmed.
  if (!Number.isInteger(height) || height <= 0) {
    // AGEING TO `dropped` IS GATED ON A READABLE MEMPOOL. Increment the counter
    // only on ticks where the mempool was actually observed, and age on THAT --
    // never on wall-clock ticks. Otherwise an explorer whose node link drops for
    // N ticks ages every in-flight deposit to `dropped`, and an unreadable
    // mempool has become a definite "it is gone".
    const mempoolReadable = txr.index && txr.index.node_reachable === true;
    if (mempoolReadable) {
      const ticks = dep.unconfirmed_known_ticks + 1;
      db.prepare('UPDATE pcn_deposits SET unconfirmed_known_ticks=? WHERE id=?').run(ticks, dep.id);
      if (ticks > DROP_AFTER_KNOWN_TICKS && dep.status !== 'dropped') {
        // `dropped` is NOT terminal: step 9 keeps re-driving it and the monitor
        // block queries the same set.
        db.prepare('UPDATE pcn_deposits SET status=? WHERE id=?').run('dropped', dep.id);
      }
    }
    return 'pending';
  }

  // GATE 1: the deposit's OWN block height >= 2800. Not the tip -- a tip gate
  // credits a pre-2800 deposit the instant the tip is high enough, which is
  // exactly wrong. Below 2800 difficulty was frozen under the legacy retarget,
  // so those blocks stay cheap to rewrite FOREVER.
  if (height < MIN_BLOCK_HEIGHT) {
    db.prepare(`UPDATE pcn_deposits SET status='rejected', block_height=?, note=? WHERE id=?`)
      .run(height, `below the ${MIN_BLOCK_HEIGHT} consensus floor (height ${height})`, dep.id);
    notify(dep.chat_id, say(dep.chat_id, 'dep.below_floor', { height, floor: MIN_BLOCK_HEIGHT }));
    return 'rejected';
  }

  // Two readings must name the same block before anything is credited. When
  // they do not, a reorganisation has moved the payment -- small
  // ones are routine on this chain -- and it starts again from the block it is
  // in now. It used to be held, with the OLD height kept, so the same two
  // numbers disagreed on every later tick and the deposit waited for ever.
  if (Number.isInteger(dep.block_height) && dep.block_height !== height) {
    db.prepare("UPDATE pcn_deposits SET status='confirming', block_height=?, block_hash=?, note=? WHERE id=?")
      .run(height, typeof tx.block_hash === 'string' ? tx.block_hash : null, `moved from block ${dep.block_height} to ${height}`, dep.id);
    log.warn('a deposit is in another block than before; starting again from there', { deposit: dep.id, was: dep.block_height, now: height });
    return 'confirming';
  }
  // GATE 1 asserted a SECOND time from the authoritative record.
  if (height < MIN_BLOCK_HEIGHT) return hold('height below floor on re-assert');

  // GATE 3: coinbase maturity. is_coinbase comes from the AUTHORITATIVE /api/tx
  // and is NOT in the address summary. AN ABSENT KEY IS REFUSED, NOT READ AS
  // FALSE -- a coinbase read as non-coinbase matures 100 blocks early, and
  // `startmining "<address>"` needs no wallet, so a user can point a miner
  // straight at their deposit address.
  if (typeof tx.is_coinbase !== 'boolean') {
    return hold('is_coinbase absent from /api/tx (unknown, not false)');
  }
  const needed = tx.is_coinbase ? Math.max(MIN_CONF, MIN_CONF_COINBASE) : MIN_CONF;

  // The user is told from here, because nothing before this line knows which of the two numbers applies: until
  // 2026-12-24 a miner read 3 and then waited for 17 hours. is_coinbase is empty until now, so filling it in is also
  // the mark that this payment has had its notice, and no later tick or reorganisation brings a second one.
  if (db.prepare('UPDATE pcn_deposits SET is_coinbase=? WHERE id=? AND is_coinbase IS NULL').run(tx.is_coinbase ? 1 : 0, dep.id).changes === 1) {
    inBlock.set(dep.id, { dep, conf: needed });
  }

  // GATE 2: confirmations.
  if (!Number.isInteger(confirmations)) {
    return hold('confirmations absent or non-integer');
  }
  if (confirmations < needed) {
    db.prepare('UPDATE pcn_deposits SET status=?, block_height=?, block_hash=?, is_coinbase=? WHERE id=?')
      .run('confirming', height, typeof tx.block_hash === 'string' ? tx.block_hash : null,
           tx.is_coinbase ? 1 : 0, dep.id);
    return 'confirming';
  }

  if (status && status !== 'confirmed') {
    return hold(`/tx status is ${JSON.stringify(String(status).slice(0, 40))}`);
  }

  // An orphaned address: money arrived somewhere we issued, for a user who is
  // gone. RECORD IT, HOLD IT, AND ALERT LOUDLY.
  if (dep.chat_id === null || dep.chat_id === undefined) {
    log.error('MONEY ARRIVED AT AN ORPHANED ADDRESS', {
      addr: addrTag(dep.address), txid: dep.txid, sat: dep.amount_sat,
    });
    return hold('orphaned address: no chat_id bound');
  }

  // THE RATE GATE. If the rate is not usable, HOLD. This was documented and not
  // enforced once, and a 21,601-second-old cache produced a full credit.
  if (!rate.usable) {
    db.prepare('UPDATE pcn_deposits SET status=?, block_height=?, block_hash=?, is_coinbase=?, confirmations_at_credit=? WHERE id=?')
      .run('confirming', height, typeof tx.block_hash === 'string' ? tx.block_hash : null,
           tx.is_coinbase ? 1 : 0, confirmations, dep.id);
    return 'held_rate';
  }

  // What is this worth, for the threshold checks below?
  const nano = satsToNanoUsd(BigInt(dep.amount_sat), BigInt(rate.rateE12));
  const valueMicro = splitNano(nano).micro;

  // CORROBORATION above a USD threshold, against a source on a DIFFERENT HOST.
  // Failure HOLDS. If no independent source is configured, a deposit above the
  // threshold is held with flagged_reason='uncorroborated' AND ALERTED FOR A
  // HUMAN -- it does not auto-credit on one source, and it does not sit
  // silently.
  const flags = [];
  if (valueMicro >= CORROBORATE_ABOVE_MICRO) {
    if (!corroborator) {
      db.prepare('UPDATE pcn_deposits SET status=?, flagged_reason=?, note=? WHERE id=?')
        .run('held', 'uncorroborated',
             `worth $${microUsdToString(valueMicro, 2)}, above the $${microUsdToString(CORROBORATE_ABOVE_MICRO, 2)} threshold, and no independent source is configured`,
             dep.id);
      log.error('LARGE DEPOSIT HELD, NO INDEPENDENT SOURCE CONFIGURED -- a human must review', {
        txid: dep.txid, usd: microUsdToString(valueMicro, 2),
      });
      return 'held';
    }
    const second = await corroborator.tx(dep.txid);
    if (!second.readable) return hold(`corroboration unreadable: ${second.reason}`);
    if (second.tx.height !== height || second.tx.block_hash !== tx.block_hash) {
      return hold(`corroboration disagrees: heights ${height}/${second.tx.height}`);
    }
  }

  // 30-DAY CAPS. A deposit that arrives over a cap is CREDITED AND FLAGGED,
  // never kept-and-refused. The coins are already ours; refusing the credit is
  // the worst of both outcomes -- `rejected` is unalerted, and `hold` pages
  // every five minutes forever with no resolution, because there are no refunds
  // and the server holds no key. Caps are enforced BEFORE the money moves, on
  // the deposit screen.
  const userSoFar = creditedUsdLast30Days(db, dep.chat_id);
  const globalSoFar = creditedUsdLast30Days(db, null);
  if (userSoFar + valueMicro > CAP_USER_MICRO) flags.push('over_cap_user');
  if (globalSoFar + valueMicro > CAP_GLOBAL_MICRO) flags.push('over_cap_global');
  if (floorFlag) flags.push('floor_parity');

  const res = creditDepositSafe(db, dep.id, rate, {
    minDepositSat: MIN_DEPOSIT_SAT,
    observed: {
      confirmations,
      isCoinbase: tx.is_coinbase,
      blockHash: typeof tx.block_hash === 'string' ? tx.block_hash : null,
    },
  });

  inBlock.delete(dep.id);   // the credit message says it all

  if (flags.length) {
    db.prepare('UPDATE pcn_deposits SET flagged_reason=COALESCE(flagged_reason,?) WHERE id=?')
      .run(flags.join(','), dep.id);
    log.error('deposit CREDITED AND FLAGGED', { txid: dep.txid, flags: flags.join(','), usd: microUsdToString(valueMicro, 2) });
  }

  if (res.result === CreditResult.CREDITED) {
    creditedThisTick += res.microUsd;
    // Notifications run AFTER the money is committed, and are never fatal.
    if (res.dust) {
      notify(dep.chat_id, say(dep.chat_id, 'dep.dust', { pcn: escapeHtml(satsToPcnString(dep.amount_sat)), min: cfg.int('MIN_DEPOSIT_PCN', 1) }));
    } else {
      // The balance is read AFTER the credit (and any rebate) committed -- display only.
      const bal = dep.chat_id === null ? null : db.prepare('SELECT balance_micro_usd b FROM users WHERE chat_id = ?').get(dep.chat_id)?.b;
      const granted = res.rebate?.granted ?? 0n;
      notify(dep.chat_id, [
        say(dep.chat_id, 'dep.credited', {
          pcn: escapeHtml(satsToPcnString(dep.amount_sat)),
          usd: escapeHtml(microUsdToString(res.microUsd, 4)),
          rate: escapeHtml(rate.rateText),
        }),
        granted > 0n ? say(dep.chat_id, 'dep.rebate', { usd: escapeHtml(microUsdToString(granted, 4)) }) : null,
        bal === null || bal === undefined ? null : say(dep.chat_id, 'dep.balance', { balance: `$${escapeHtml(microUsdToString(bal, 4))}` }),
      ].filter(Boolean).join('\n'));
    }
    return 'credited';
  }
  return res.result;
}

// ---------------------------------------------------------------------------
// Step 12: the reorg re-check.
//
// FLAG AND ALERT; NEVER AUTO-REVERSE. Never judge on an unreachable or
// unhealthy index. Never flag on a TRUNCATED history -- if the fetch hit its
// row limit, an absent transaction may simply be older than the window.
// ---------------------------------------------------------------------------
async function reorgRecheck(tipHeight) {
  const since = nowSec() - 7 * 86400;
  const rows = db.prepare(
    `SELECT id, txid, block_hash, block_height, chat_id FROM pcn_deposits
      WHERE status='credited' AND credited_at >= ? AND block_hash IS NOT NULL
        AND reorg_flagged_at IS NULL
      ORDER BY credited_at DESC LIMIT 25`
  ).all(since);

  for (const r of rows) {
    let res;
    try { res = await explorer.tx(r.txid); }
    catch (e) { if (e instanceof BudgetExhausted) return; throw e; }
    if (!res.readable) continue; // unreadable resolves nothing

    const h = res.tx.block_hash;
    if (typeof h !== 'string') continue;
    if (h !== r.block_hash) {
      db.prepare('UPDATE pcn_deposits SET reorg_flagged_at=?, flagged_reason=COALESCE(flagged_reason,?) WHERE id=?')
        .run(nowSec(), 'reorg', r.id);
      log.error('REORG: a credited deposit now sits in a different block. FLAGGED, NOT REVERSED.', {
        txid: r.txid, was: r.block_hash.slice(0, 16), now: h.slice(0, 16),
      });
    }
  }
}

// ---------------------------------------------------------------------------

tick()
  .finally(sendNotices)
  .then(() => { db.close(); process.exit(0); })
  .catch((e) => {
    log.error('watcher tick threw at top level', errFields(e));
    try {
      writeSummaryLine({ seen: 0, credited: 0, skipped: `fatal:${String(e.message).slice(0, 80)}` });
      writeHeartbeat({ ok: false, lastError: String(e.message).slice(0, 200), summary: { skipped: ['fatal'] } });
    } catch { /* nothing left to do */ }
    process.exit(1);
  });
