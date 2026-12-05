// Contact form submissions from https://pc.am/contact/ (35.239.156.16).
//
// Submissions are pushed here over /ingest/contacts (real-time via systemd path
// watch + 5-minute backup timer on 35.239.156.16) so every contact is readable
// in one browser page alongside Telegram DM / ops-channel notifications.
//
// Full message text is kept verbatim and HTML-escaped. Marking a contact done,
// spam, or deleted here only updates this panel's view -- it never deletes the
// append-only record on 35.239.156.16.
import { readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { esc, card, tbl, note, tiles, DASH, agoIso, when } from './ui.mjs';

export const contactsFile = dataDir => `${dataDir}/contacts.json`;

const VALID_STATUS = new Set(['open', 'done', 'spam']);
const EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;
const STALE_MS = 20 * 60 * 1000;

export function loadContacts(dataDir) {
  const f = contactsFile(dataDir);
  if (!existsSync(f)) {
    return {
      syncedAt: null,
      host: null,
      spamCount: null,
      spamRecent: [],
      deletedIds: [],
      items: [],
    };
  }
  try {
    const d = JSON.parse(readFileSync(f, 'utf8'));
    if (!d || typeof d !== 'object') throw new Error('contacts.json is not an object');
    return {
      syncedAt: typeof d.syncedAt === 'string' ? d.syncedAt : null,
      host: typeof d.host === 'string' ? d.host : null,
      spamCount: Number.isInteger(d.spamCount) ? d.spamCount : null,
      spamRecent: Array.isArray(d.spamRecent) ? d.spamRecent : [],
      deletedIds: Array.isArray(d.deletedIds) ? d.deletedIds.map(String) : [],
      items: Array.isArray(d.items) ? d.items : [],
    };
  } catch (e) {
    return {
      unreadable: true,
      error: e.message || 'could not parse contacts.json',
      syncedAt: null,
      host: null,
      spamCount: null,
      spamRecent: [],
      deletedIds: [],
      items: [],
    };
  }
}

export function saveContacts(dataDir, state) {
  const f = contactsFile(dataDir);
  const tmp = f + '.tmp';
  writeFileSync(tmp, JSON.stringify({
    syncedAt: state.syncedAt || null,
    host: state.host || null,
    spamCount: Number.isInteger(state.spamCount) ? state.spamCount : null,
    spamRecent: Array.isArray(state.spamRecent) ? state.spamRecent.slice(0, 50) : [],
    deletedIds: Array.isArray(state.deletedIds) ? [...new Set(state.deletedIds.map(String))].slice(-500) : [],
    items: Array.isArray(state.items) ? state.items : [],
  }, null, 2));
  renameSync(tmp, f);
}

/** Idempotent merge of pushed contact submissions into stored panel state.
 *  Preserves owner-set status (open/done/spam) and deleted tombstones. */
export function mergeContacts(existing, payload, source = '') {
  const base = existing && !existing.unreadable ? existing : {
    syncedAt: null, host: null, spamCount: null, spamRecent: [], deletedIds: [], items: [],
  };
  const deleted = new Set((base.deletedIds || []).map(String));
  const byId = new Map();
  for (const it of (base.items || [])) {
    if (it && it.id) byId.set(String(it.id), { ...it });
  }

  const incoming = Array.isArray(payload?.submissions)
    ? payload.submissions
    : Array.isArray(payload?.items)
      ? payload.items
      : payload?.id
        ? [payload]
        : [];

  let added = 0;
  let updated = 0;
  for (const raw of incoming.slice(0, 500)) {
    if (!raw || typeof raw !== 'object') continue;
    const id = String(raw.id || '').trim().slice(0, 64);
    if (!id || deleted.has(id)) continue;

    const prev = byId.get(id);
    const clean = {
      id,
      at: String(raw.at || prev?.at || new Date().toISOString()).slice(0, 40),
      topic: String(raw.topic || prev?.topic || 'other').slice(0, 40),
      topicLabel: String(raw.topicLabel || raw.topic || prev?.topicLabel || 'General / Other').slice(0, 80),
      name: String(raw.name || prev?.name || '').slice(0, 120),
      replyTo: String(raw.replyTo || prev?.replyTo || '').slice(0, 200),
      message: String(raw.message || prev?.message || '').slice(0, 8000),
      ip: String(raw.ip || prev?.ip || '').slice(0, 64),
      country: String(raw.country || prev?.country || '').slice(0, 16),
      deliveredCount: Number.isInteger(raw.deliveredCount)
        ? raw.deliveredCount
        : (Number.isInteger(prev?.deliveredCount) ? prev.deliveredCount : null),
      status: prev && VALID_STATUS.has(prev.status) ? prev.status : 'open',
      source: prev?.source || String(source || '').slice(0, 64),
    };
    if (!prev) added++;
    else updated++;
    byId.set(id, clean);
  }

  const spamRecent = Array.isArray(payload?.spamRecent)
    ? payload.spamRecent.slice(-50).reverse().map(s => ({
        at: String(s?.at || '').slice(0, 40),
        ip: String(s?.ip || '').slice(0, 64),
        country: String(s?.country || '').slice(0, 16),
        reason: String(s?.reason || '').slice(0, 80),
        topic: String(s?.topic || '').slice(0, 40),
        name: String(s?.name || '').slice(0, 100),
        replyTo: String(s?.replyTo || '').slice(0, 160),
        messageSnippet: String(s?.messageSnippet || '').slice(0, 300),
      }))
    : (base.spamRecent || []);

  const items = [...byId.values()].sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));

  return {
    state: {
      syncedAt: new Date().toISOString(),
      host: String(payload?.host || source || base.host || '').slice(0, 80) || null,
      spamCount: Number.isInteger(payload?.spamCount) ? payload.spamCount : base.spamCount,
      spamRecent,
      deletedIds: [...deleted],
      items,
    },
    added,
    updated,
  };
}

export function applyContactAction(state, { id, action }) {
  const target = String(id || '').trim();
  if (!target) return state;
  const deleted = new Set((state.deletedIds || []).map(String));
  let items = (state.items || []).map(it => ({ ...it }));
  if (action === 'delete') {
    items = items.filter(it => it.id !== target);
    deleted.add(target);
  } else if (VALID_STATUS.has(action)) {
    for (const it of items) {
      if (it.id === target) it.status = action;
    }
  }
  return { ...state, deletedIds: [...deleted], items };
}

function renderReplyTo(raw) {
  const s = String(raw || '').trim();
  if (!s) return DASH;
  if (EMAIL_RE.test(s)) {
    return `<a href="mailto:${esc(s)}">${esc(s)}</a>`;
  }
  return `<code>${esc(s)}</code>`;
}

function statusPill(st) {
  if (st === 'done') return '<span class="ok">done</span>';
  if (st === 'spam') return '<span class="bad">spam</span>';
  return '<span class="warn">open</span>';
}

function topicPill(topic, label) {
  const cls = topic === 'bug' ? 'bad'
            : topic === 'promo' || topic === 'listing' ? 'warn'
            : 'muted';
  return `<span class="${cls}">${esc(label || topic || 'Other')}</span>`;
}

export function contactsPage(dataDir, BASE, { filter = 'all', q = '', showSpam = false } = {}) {
  const state = loadContacts(dataDir);
  if (state.unreadable) {
    return card('Contacts — unreadable',
      `<p class="bad">${esc(state.error)}</p>` +
      note('Could not read contacts.json. Nothing was overwritten.'));
  }

  const all = state.items || [];
  const openCount = all.filter(r => (r.status || 'open') === 'open').length;
  const doneCount = all.filter(r => r.status === 'done').length;
  const spamMarked = all.filter(r => r.status === 'spam').length;

  const syncMs = state.syncedAt ? Date.parse(state.syncedAt) : NaN;
  const syncStale = !isFinite(syncMs) || (Date.now() - syncMs) > STALE_MS;

  const activeFilter = ['all', 'open', 'done', 'spam'].includes(filter) ? filter : 'all';
  const needle = String(q || '').trim().toLowerCase();

  const filtered = all.filter(r => {
    const st = r.status || 'open';
    if (activeFilter !== 'all' && st !== activeFilter) return false;
    if (!needle) return true;
    const hay = [r.id, r.topic, r.topicLabel, r.name, r.replyTo, r.message, r.ip, r.country].join('\n').toLowerCase();
    return hay.includes(needle);
  });

  const qs = (params) => {
    const sp = new URLSearchParams();
    if (params.filter && params.filter !== 'all') sp.set('filter', params.filter);
    if (params.q) sp.set('q', params.q);
    if (params.spam) sp.set('spam', '1');
    const str = sp.toString();
    return str ? '?' + str : '';
  };

  const tabLink = (key, label, cnt) => {
    const active = activeFilter === key;
    const href = `${BASE}/contacts${qs({ filter: key, q: needle, spam: showSpam })}`;
    return active
      ? `<b style="margin-right:12px">${esc(label)} (${cnt})</b>`
      : `<a href="${esc(href)}" style="margin-right:12px">${esc(label)} (${cnt})</a>`;
  };

  const controls = `
    <div style="display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between;margin-bottom:14px">
      <div>
        ${tabLink('all', 'All', all.length)}
        ${tabLink('open', 'Open', openCount)}
        ${tabLink('done', 'Done', doneCount)}
        ${tabLink('spam', 'Spam', spamMarked)}
      </div>
      <form method="GET" action="${BASE}/contacts" class="inline" style="gap:6px">
        ${activeFilter !== 'all' ? `<input type="hidden" name="filter" value="${esc(activeFilter)}">` : ''}
        ${showSpam ? `<input type="hidden" name="spam" value="1">` : ''}
        <input type="text" name="q" value="${esc(q || '')}" placeholder="Search name, email, id, text…" style="min-width:220px">
        <button class="ghost" type="submit">Search</button>
        ${needle ? `<a href="${esc(BASE + '/contacts' + qs({ filter: activeFilter, spam: showSpam }))}" style="font-size:12px">clear</a>` : ''}
      </form>
    </div>`;

  const rowsHtml = filtered.map(r => {
    const st = r.status || 'open';
    const dimmed = st === 'done' || st === 'spam' ? ' style="opacity:.62"' : '';
    const origin = [r.ip, r.country ? `(${r.country})` : ''].filter(Boolean).join(' ');
    const deliv = Number.isInteger(r.deliveredCount)
      ? (r.deliveredCount > 0
          ? `<span class="ok">TG delivered (${r.deliveredCount})</span>`
          : '<span class="bad">TG delivery failed</span>')
      : '';
    const returnTo = BASE + '/contacts' + qs({ filter: activeFilter, q: needle, spam: showSpam });
    const btns = st === 'open'
      ? `<button class="ghost" name="action" value="done" type="submit">Done</button>
         <button class="ghost" name="action" value="spam" type="submit">Spam</button>`
      : st === 'done'
        ? `<button class="ghost" name="action" value="open" type="submit">Reopen</button>
           <button class="ghost" name="action" value="spam" type="submit">Spam</button>`
        : `<button class="ghost" name="action" value="open" type="submit">Not spam</button>
           <button class="ghost" name="action" value="delete" type="submit">Delete</button>`;

    return [
      `<div${dimmed}>
         <div><code>${esc(r.id)}</code></div>
         <div class="muted" style="font-size:12px;margin-top:4px">${when(r.at)}</div>
         <div class="muted" style="font-size:12px">${agoIso(r.at)}</div>
         <div style="margin-top:4px">${statusPill(st)}</div>
       </div>`,
      `<div${dimmed}>${topicPill(r.topic, r.topicLabel)}</div>`,
      `<div${dimmed}>
         <div><b>${esc(r.name || '(no name)')}</b></div>
         <div style="margin-top:4px">${renderReplyTo(r.replyTo)}</div>
         ${origin ? `<div class="muted" style="font-size:12px;margin-top:4px">${esc(origin)}</div>` : ''}
         ${deliv ? `<div style="font-size:12px;margin-top:4px">${deliv}</div>` : ''}
       </div>`,
      `<div${dimmed}><div style="white-space:pre-wrap;word-break:break-word;max-width:560px">${esc(r.message || '(empty)')}</div></div>`,
      `<form method="POST" action="${BASE}/contacts" class="inline" style="flex-direction:column;align-items:stretch;gap:6px">
         <input type="hidden" name="id" value="${esc(r.id)}">
         <input type="hidden" name="return" value="${esc(returnTo)}">
         ${btns}
       </form>`,
    ];
  });

  const spamToggleHref = BASE + '/contacts' + qs({ filter: activeFilter, q: needle, spam: !showSpam });
  const spamCard = showSpam
    ? card(`Blocked spam log (latest ${(state.spamRecent || []).length} of ${state.spamCount ?? '?'})`,
        tbl(['When', 'Reason', 'From / Reply-to', 'Origin', 'Snippet'],
          (state.spamRecent || []).map(s => [
            `${when(s.at)}<div class="muted" style="font-size:12px">${agoIso(s.at)}</div>`,
            `<span class="bad">${esc(s.reason || '?')}</span>`,
            `<b>${esc(s.name || '—')}</b><div class="muted" style="font-size:12px">${esc(s.replyTo || '')}</div>`,
            `<span class="muted">${esc([s.ip, s.country ? `(${s.country})` : ''].filter(Boolean).join(' '))}</span>`,
            `<div class="muted" style="white-space:pre-wrap;word-break:break-word;max-width:420px">${esc(s.messageSnippet || '')}</div>`,
          ]),
          'No blocked spam records synced yet.') +
        `<p style="margin-top:12px"><a href="${esc(spamToggleHref)}">Hide blocked spam log</a></p>`)
    : '';

  return tiles([
    ['Open', String(openCount), openCount ? 'yellow' : 'green'],
    ['Total', String(all.length)],
    ['Done', String(doneCount), 'green'],
    ['Marked spam', String(spamMarked)],
    ['Blocked at form', state.spamCount === null ? DASH : String(state.spamCount)],
    ['Last sync', state.syncedAt ? agoIso(state.syncedAt) : 'never', syncStale ? 'red' : 'green'],
  ]) +

  card(`pc.am/contact/ submissions (${filtered.length}${filtered.length !== all.length ? ` of ${all.length}` : ''})`,
    controls +
    tbl(['ID / When', 'Topic', 'From & Reply-to', 'Message', ''],
      rowsHtml,
      all.length ? 'No contacts match that filter.' : 'No contact submissions synced yet.') +
    `<p style="margin-top:14px"><a href="${esc(spamToggleHref)}">${showSpam ? 'Hide blocked spam log' : `Inspect blocked spam log (${state.spamCount ?? 0} blocked)`}</a></p>`) +

  spamCard +

  card('How this inbox works', `
    <p class="muted">Every submission from <a href="https://pc.am/contact/" target="_blank" rel="noopener">https://pc.am/contact/</a>
    is delivered to Telegram AND synced here in real time from <code>35.239.156.16</code> (with a 5-minute backup sync).
    Marking an entry Done, Spam, or Deleted only updates this panel's view &mdash; the append-only log on disk is never modified.</p>`);
}
