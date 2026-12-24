import { reportSettled } from './reports.mjs';
// "Needs you" — everything across the estate that is waiting on the owner,
// gathered into one list and rendered at the top of the dashboard.
//
// WHY THIS EXISTS. The dashboard already had an "Open tasks" number, but it
// counted only tasks somebody had TYPED IN by hand. Meanwhile a withdrawal
// could sit in the exchange queue, a deposit could be held, the address pool
// could be running dry, and the wrap desk could be holding something — and none
// of it appeared anywhere on the front page. The owner's words for this: "so i
// enter the admin and see all pending tasks in dashboard".
//
// AND THE OTHER HALF OF THAT INSTRUCTION: only things that are actually a
// FAULT belong here. A check that fires on the intended configuration teaches
// people to ignore the panel, which costs more than the check was ever worth.
// See the market section for one that was removed for exactly that reason.
//
// THE RULE THIS FILE KEEPS, AND IT IS THE WHOLE POINT:
//
//   AN UNREADABLE SOURCE PRODUCES AN ITEM, NEVER SILENCE.
//
// A "what needs doing" list is read as "if this is empty, nothing needs doing".
// So a source that could not be reached must say so IN THE LIST, loudly. The
// alternative — swallowing the error and rendering an empty panel — turns an
// outage into a clean bill of health, which is the single most dangerous thing
// a page like this can do. Every catch below emits an item.
//
// Nothing here writes. Every call is a GET against a read-only token.

const SEV = { action: 0, warn: 1, info: 2 };

const n2 = (x, d = 2) => (typeof x === 'number' && isFinite(x))
  ? x.toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d })
  : null;

// The exchange stores its amounts as integer satoshi STRINGS (a BigInt through
// JSON), so this never goes through a float.
const satPcn = (v) => {
  const s = String(v ?? '');
  if (!/^-?\d+$/.test(s)) return '? PCN';
  const neg = s.startsWith('-');
  const d = (neg ? s.slice(1) : s).padStart(9, '0');
  const whole = d.slice(0, -8).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${neg ? '-' : ''}${whole}.${d.slice(-8)} PCN`;
};

const hours = (s) => (typeof s === 'number' && isFinite(s))
  ? (s < 3600 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`)
  : '?';

/** Collect everything waiting on a human.
 *
 *  @param svcs    the array from services.collect() — already fetched by the
 *                 dashboard, so this costs no extra upstream calls.
 *  @param tasks   the hand-written task list.
 *  @param exOver  {readable, json} from the exchange /admin/api/overview, or a
 *                 failure shape. Never null-and-ignored.
 *  @param wrap    wrapdeskState().
 *  @param reports user-submitted reports, if the panel has them.
 */
export function needsYou({ svcs = [], tasks = [], exOver = null, wrap = null, work = undefined,
                           reqNos = () => '', reports = [], answeredIds = new Set(), base = '' } = {}) {
  const items = [];
  // `extra` carries optional fields for owner-actions, the Telegram copy of this list:
  //   settle  how many runs in a row must see an item before it is pushed
  //   key     what the item IS, when its title carries a number that moves every run.
  //           Without one, "No new block for 62 minutes" and "... 77 minutes" are two
  //           items, each seen once, and `settle: 2` never came true
  //   unread  this item says "a source did not answer", so whatever that source (`src`)
  //           said before is not finished, only out of sight
  // The dashboard shows every item at once regardless.
  let src = '';
  const add = (sev, title, detail, href, extra = {}) =>
    items.push({ sev, title, detail, href, src, ...extra });

  // ── the chain ────────────────────────────────────────────────────────────
  // 2026-09-24: 2 h 19 min without a block (9378 -> 9379) showed up only in the
  // ops heartbeat and in a user's question in the group. The tip's age is
  // already on the explorer row; at a 600 s target P(gap > t) = e^(-t/10 min),
  // so 60 min is about 1 gap in 400 and 90 min about 1 in 8,000.
  src = 'explorer';
  const exp = svcs.find(x => x.slug === 'explorer');
  const tipRow = exp && (exp.rows || []).find(r => r[0] === 'Tip age');
  const tipMin = tipRow ? parseFloat(String(tipRow[1]).replace(/,/g, '')) : NaN;
  if (isFinite(tipMin) && tipMin >= 60) {
    add(tipMin >= 90 ? 'action' : 'warn', `No new block for ${Math.round(tipMin)} minutes`,
      tipMin >= 90
        ? 'At a 10-minute target a gap this long happens by chance about once in 8,000 blocks. '
          + 'Check that the pools are recording shares on the right height, and that the nodes agree on the tip.'
        : 'Long for a 10-minute target (about once in 400 blocks). Keep an eye on it; at 90 minutes treat it as a fault.',
      `${base}/services/explorer`, { settle: 2, key: 'no-new-block' });
  }

  // ── market ───────────────────────────────────────────────────────────────
  src = 'market';
  const mkt = svcs.find(x => x.slug === 'market');
  if (!mkt || mkt.status === 'unreadable') {
    add('warn', 'market.pc.am could not be read',
      'This is not "nothing to do" — the ladder, the backing and the order queue '
      + 'are all unknown right now.', `${base}/services/market`, { unread: true });
  } else {
    const f = mkt.facts || {};

    // THE BOOK-VS-DELIVERABLE CHECK IS GONE ON PURPOSE.
    //
    // It used to fire because the ladder held more PCN than the market could
    // deliver. That is no longer a fault, it is the POLICY: the market now
    // backs sales with the hot wallet alone (backingFloatOnly), read live, and
    // the ladder is deliberately larger than the till. Owner, 2026-09-18:
    // "we dont sell more than that ... there should not be any todo for market".
    //
    // The hand-set-cap warning is gone for the same reason -- there is no cap
    // to keep honest any more, because nothing is hand-set. An alarm that fires
    // on the intended configuration is how people learn to ignore the panel.
    //
    // What is still checked below is anything that would actually STOP a sale
    // or lose money: a degraded backing read, a closed gate, orders needing
    // review. Those are faults, not policy.
    if (f.backingDegraded) {
      add('action', 'Market is selling on a cached backing figure',
        'The backing read is failing and sales are continuing on a stale number. '
        + 'When the cache expires, sales stop.', `${base}/services/market`);
    }
    // Direct buying on market.pc.am was intentionally merged into exchange.pc.am
    // (market.pc.am stays online for shared SSO and past order history). Only
    // alert if the gate closes unexpectedly rather than for the merged state.
    if (f.gateOpen === false && !f.gateMerged) {
      add('action', 'Market sale gate is CLOSED — nobody can buy',
        `Divergence ${n2(f.divergencePct)}% against a ${f.maxDivergencePct}% limit.`,
        `${base}/services/market`);
    }
    const pend = f.orders && f.orders.pending ? f.orders.pending.count : 0;
    if (pend > 0) {
      add('info', `${pend} market order${pend === 1 ? '' : 's'} awaiting payment`,
        'Pending orders hold stock until they expire.', `${base}/services/market`);
    }
    const nr = f.orders && f.orders.needs_review ? f.orders.needs_review.count : 0;
    if (nr > 0) {
      add('action', `${nr} market order${nr === 1 ? '' : 's'} need review`,
        'A delivery did not complete cleanly. These do not resolve themselves.',
        `${base}/services/market`);
    }
  }

  // ── exchange ─────────────────────────────────────────────────────────────
  src = 'exchange';
  if (!exOver) {
    add('warn', 'exchange.pc.am was not checked',
      'No exchange credential is configured in upstream.json, so pending withdrawals '
      + 'cannot be seen from here.', `${base}/exchange`, { unread: true });
  } else if (!exOver.readable || exOver.status !== 200) {
    add('action', 'exchange.pc.am could not be read',
      `${exOver.reason || 'HTTP ' + exOver.status}. Withdrawals may be queued and `
      + 'unseen — this is UNKNOWN, not an empty queue.', `${base}/exchange`, { unread: true });
  } else {
    const o = exOver.json || {};
    const q = o.queue || {};

    if (q.open > 0) {
      // Payouts are sent by hand in weekend batches (Sat-Sun UTC).
      const late = typeof q.oldestAgeSeconds === 'number' && (() => {
        const nowSec = Math.floor(Date.now() / 1000);
        const created = nowSec - q.oldestAgeSeconds;
        const wd = (new Date(created * 1000).getUTCDay() + 6) % 7;
        const deadline = Math.floor(created / 86400) * 86400 + ((7 - wd) + (wd >= 5 ? 7 : 0)) * 86400;
        return nowSec >= deadline;
      })();
      add('action',
        `${q.open} withdrawal${q.open === 1 ? '' : 's'} waiting for you to pay`,
        `Oldest has been waiting ${hours(q.oldestAgeSeconds)}`
        + (late ? ' — PAST the weekend payout batch.' : ' — due in the weekend payout batch.')
        + ' The exchange holds no spending key; only you can send this.',
        `${base}/exchange?view=withdrawals`);
    }
    if (o.halted) {
      add('action', 'The exchange is HALTED',
        String(o.halted).slice(0, 200), `${base}/exchange`);
    }
    if (Array.isArray(o.invariants) && o.invariants.length) {
      add('action', `${o.invariants.length} exchange invariant(s) failing`,
        o.invariants.map(x => (typeof x === 'string' ? x : JSON.stringify(x))).join('; ').slice(0, 300),
        `${base}/exchange`);
    }
    if (o.exchangeOpen === false) {
      add('warn', 'The exchange is closed to trading', 'exchangeOpen is false.',
        `${base}/exchange?view=settings`);
    }
    const dep = o.deposits || {};
    if (dep.held > 0) {
      add('action', `${dep.held} exchange deposit(s) held`,
        'Held deposits are not credited to anyone until you look at them.',
        `${base}/exchange?view=deposits`);
    }
    if (dep.reorgSuspects > 0) {
      add('action', `${dep.reorgSuspects} deposit(s) flagged as reorg suspects`,
        'A credit may rest on a block that was unwound. Credits are never auto-reversed, '
        + 'by design — so this needs a person.', `${base}/exchange?view=deposits`);
    }
    // THE BALANCE CHECK. Every 5 minutes the exchange compares the PCN that
    // arrived at its deposit addresses with the deposits it recorded, and keeps
    // the last result. Four states, and only ONE of them is a disagreement:
    //
    //   balanced    they match.
    //   mismatch    they do not. The real alarm; the exchange halts itself when
    //               two checks in a row agree, which raises its own item above.
    //   unreadable  the check could not read the chain, so it has NO answer.
    //   in_flight   a deposit is still waiting for its block and the check waits
    //               for it. That is the design working, so it raises nothing.
    //
    // Until 2026-09-23 every state but `balanced` became an ACTION, and
    // owner-actions explained it as "on-chain and recorded balances disagree".
    // A three-minute network blip on the exchange host (16:46-16:49 UTC) paged
    // the owner that the books did not balance; the next check matched to the
    // satoshi. The detail also compared the wrong pair: `onchain` is what is
    // still UNSPENT at the addresses, informational only, while the check is
    // `received` against `recorded`. Unknown is its own state -- it must not
    // read as a mismatch, and it must not read as fine either.
    const rec = o.lastReconcile || {};
    const recAt = Number(rec.at);           // unix seconds, stored as a string
    const recAge = Number.isFinite(recAt) && recAt > 0
      ? Math.floor(Date.now() / 1000) - recAt : null;
    if (rec.state === 'mismatch') {
      add('action', 'Exchange PCN deposits do not match the chain',
        `Received at the deposit addresses ${satPcn(rec.received)}; recorded as deposits `
        + `${satPcn(rec.recorded)}; difference ${satPcn(rec.diff)}. The exchange halts `
        + 'itself if the next check agrees.', `${base}/exchange`);
    } else if (rec.state === 'unreadable') {
      // settle 2: pushed only when two owner-actions runs in a row, a quarter of
      // an hour apart, both see it -- a blip clears long before that.
      add('warn', 'Exchange balance check could not read the chain',
        `${String(rec.reason || 'no reason recorded').slice(0, 160)}. Last attempt `
        + `${hours(recAge)} ago; it retries every 5 minutes. This is no answer, `
        + 'not a mismatch.', `${base}/exchange`, { settle: 2, unread: true });
    }
    // A result that has stopped being refreshed is a stale read, not a current
    // one. The check runs every 5 minutes, so 20 minutes without a new result
    // means it has stopped, and a `balanced` from before then proves nothing.
    if (recAge !== null && recAge > 20 * 60) {
      add('warn', 'Exchange balance check has stopped running',
        `Its last result (${rec.state || 'none'}) is ${hours(recAge)} old; a new one `
        + 'should appear every 5 minutes.', `${base}/exchange`);
    }
    const pool = o.pool || {};
    if (typeof pool.free === 'number' && pool.free < 50) {
      add('warn', `Only ${pool.free} deposit addresses left in the pool`,
        'When the pool runs out, new users cannot be given a deposit address. '
        + 'Refilling it is an offline vault job.', `${base}/exchange?view=pool`);
    }
  }

  // ── wrap desk ────────────────────────────────────────────────────────────
  src = 'wrapdesk';
  if (wrap && wrap.open === null) {
    add('warn', 'Wrap desk state is unreadable',
      wrap.error || 'Could not tell whether the desk is open.', `${base}/wrapdesk`);
  }
  // PAYABLE WRAPS WERE MISSING FROM THIS LIST UNTIL 2026-09-29. At 08:11 UTC
  // that day owner-actions sent "nothing needs you now" while three customers
  // (#79, #80, #81) had waited up to 17 hours for their wPCN. `work` is the wrap
  // watcher's own dry-run (wrapdeskWork); undefined means the caller did not ask,
  // and a failed run is an item, never silence.
  if (work !== undefined) {
    if (!work || !work.ok) {
      add('warn', 'Wrap desk watcher could not be run',
        `${(work && work.why) || 'no result'}. Wraps may be payable and unseen -- this is UNKNOWN, `
        + 'not an empty queue.', `${base}/wrapdesk`, { settle: 2, unread: true });
    } else {
      const items = work.items || [];
      const label = (list) => {
        const nos = list.map(reqNos).filter(Boolean);
        return nos.length ? ` (${nos.join(', ')})` : '';
      };
      const send = items.filter(i => i.kind === 'send');
      if (send.length) {
        const wpcn = send.reduce((a, i) => a + (Number((i.title.match(/send ([\d.]+) wPCN/) || [])[1]) || 0), 0);
        add('action', `${send.length} wrap${send.length === 1 ? '' : 's'} ready for you to send${label(send)}`,
          `${n2(wpcn)} wPCN in total. Each customer has paid PCN and passed 100 confirmations; `
          + 'press Send on the Wrap desk page.', `${base}/wrapdesk`);
      }
      // PCN that has to go back: it arrived after the desk closed, or a refund was
      // started and its answer never came. Not a limit to weigh -- one button each.
      const all = items.filter(i => i.kind === 'withheld');
      const back = all.filter(i => i.why === 'closed' || i.why === 'refunding');
      if (back.length) {
        add('action', `${back.length} wrap deposit${back.length === 1 ? '' : 's'} to refund${label(back)}`,
          'No wPCN is owed for these: the PCN arrived after the desk closed, or its refund was started and never '
          + 'confirmed. Press Refund on the Wrap desk page; it cannot pay twice.', `${base}/wrapdesk`);
      }
      const held = all.filter(i => !back.includes(i));
      if (held.length) {
        add('action', `${held.length} wrap${held.length === 1 ? '' : 's'} withheld${label(held)}`,
          'Over a limit, so the watcher will not pay it on its own. Decide each on the Wrap desk page.',
          `${base}/wrapdesk`);
      }
    }
  }

  // ── services ─────────────────────────────────────────────────────────────
  for (const s of svcs) {
    src = s.slug;
    if (s.status === 'bad') {
      add('action', `${s.name} is reporting a fault`,
        (s.notes || []).join('; ') || `on ${s.host}`, `${base}/services`);
    } else if (s.status === 'unreadable' && s.slug !== 'market') {
      add('warn', `${s.name} could not be read`,
        (s.notes || []).join('; ') || `on ${s.host}`, `${base}/services`, { unread: true });
    }
  }

  // ── user reports ─────────────────────────────────────────────────────────
  // TWO BUGS LIVED IN THIS LINE. It counted `done`/`resolved`, which this data
  // has never carried -- the file stores `status: 'open' | 'done'` -- so
  // pressing "done" on a report did not reduce the count, and nothing ever
  // could. And it counted reports that had already been ANSWERED in the group,
  // which was 41 of the first 66. What needs a person is a report that is still
  // open AND has neither a published answer nor somebody's decision to send none.
  src = 'panel';
  const openReports = (reports || [])
    .filter(r => r && r.status !== 'done' && !r.done && !r.resolved && !reportSettled(r, answeredIds))
    .length;
  if (openReports > 0) {
    add('info', `${openReports} user report${openReports === 1 ? '' : 's'} unresolved`,
      'Somebody wrote in and has not been answered.', `${base}/user-reports`);
  }

  // ── the hand-written list ────────────────────────────────────────────────
  for (const t of (tasks || []).filter(t => !t.done)) {
    // String(): tasks.json is written by hand and by scripts, and on 2026-09-19
    // four rows arrived with `at` as a Unix NUMBER. `.slice` on a number threw,
    // and because nothing above caught it, the whole panel crash-looped with
    // 502 Bad Gateway. A malformed row must degrade one line, not the service.
    add('info', t.text, `Added ${String(t.at || '').slice(0, 10)}`, `${base}/tasks`);
  }

  items.sort((a, b) => SEV[a.sev] - SEV[b.sev]);
  return items;
}

/** Render the panel. `esc` is passed in so this file needs no import from ui. */
export function needsYouCard(items, esc) {
  const colour = s => s === 'action' ? 'var(--red)' : s === 'warn' ? 'var(--yellow)' : 'var(--muted)';
  const label = s => s === 'action' ? 'ACTION' : s === 'warn' ? 'CHECK' : 'TODO';
  const nAction = items.filter(i => i.sev === 'action').length;

  if (!items.length) {
    return `<div class="card"><h2>Needs you</h2>
      <p class="ok">Nothing is waiting on you right now.</p>
      <p class="muted">This line means every source was READ and each said it had nothing —
      not that nothing was checked. A source that cannot be reached appears above as an
      item, never as silence.</p></div>`;
  }

  return `<div class="card" style="border-left:3px solid ${nAction ? 'var(--red)' : 'var(--yellow)'}">
    <h2>Needs you (${items.length}${nAction ? `, ${nAction} needing action` : ''})</h2>
    <table>${items.map(i => `<tr>
      <td style="width:76px;white-space:nowrap;color:${colour(i.sev)};font-weight:700;font-size:11px">
        ${label(i.sev)}</td>
      <td><a href="${esc(i.href)}">${esc(i.title)}</a>
        <div class="muted" style="font-size:12px">${esc(i.detail)}</div></td>
    </tr>`).join('')}</table>
  </div>`;
}
