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

const REGION_NAMES = (() => {
  try { return new Intl.DisplayNames(['en'], { type: 'region' }); }
  catch { return null; }
})();

// Compact inline SVG flags (21x14 viewBox) so flags render in full color on
// Windows browsers (where Unicode regional-indicator emoji render as plain
// two-letter text) with zero external CDN requests from the private admin.
const H3 = (a, b, c) =>
  `<rect width="21" height="4.67" fill="${a}"/><rect y="4.67" width="21" height="4.67" fill="${b}"/><rect y="9.33" width="21" height="4.67" fill="${c}"/>`;
const H2 = (a, b) =>
  `<rect width="21" height="7" fill="${a}"/><rect y="7" width="21" height="7" fill="${b}"/>`;
const V3 = (a, b, c) =>
  `<rect width="7" height="14" fill="${a}"/><rect x="7" width="7" height="14" fill="${b}"/><rect x="14" width="7" height="14" fill="${c}"/>`;

const FLAG_SVG_BODY = {
  AM: H3('#D90012', '#0033A0', '#F2A800'),
  RU: H3('#FFFFFF', '#0039A6', '#D52B1E'),
  DE: H3('#000000', '#DD0000', '#FFCE00'),
  NL: H3('#AE1C28', '#FFFFFF', '#21468B'),
  AT: H3('#ED2939', '#FFFFFF', '#ED2939'),
  BG: H3('#FFFFFF', '#00966E', '#D62612'),
  HU: H3('#CD2A3E', '#FFFFFF', '#436F4D'),
  EE: H3('#0072CE', '#000000', '#FFFFFF'),
  LT: H3('#FDB913', '#006A44', '#C1272D'),
  LV: '<rect width="21" height="14" fill="#9E3039"/><rect y="5.6" width="21" height="2.8" fill="#FFFFFF"/>',
  UA: H2('#0057B7', '#FFD700'),
  PL: H2('#FFFFFF', '#DC143C'),
  ID: H2('#CE1126', '#FFFFFF'),
  SG: '<rect width="21" height="7" fill="#EF3340"/><rect y="7" width="21" height="7" fill="#FFFFFF"/><circle cx="5.2" cy="3.5" r="2.2" fill="#FFFFFF"/><circle cx="6.2" cy="3.5" r="1.9" fill="#EF3340"/>',
  FR: V3('#002395', '#FFFFFF', '#ED2939'),
  IT: V3('#009246', '#FFFFFF', '#CE2B37'),
  BE: V3('#000000', '#FAE042', '#ED2939'),
  RO: V3('#002B7F', '#FCD116', '#CE1126'),
  IE: V3('#169B62', '#FFFFFF', '#FF883E'),
  NG: V3('#008751', '#FFFFFF', '#008751'),
  MX: V3('#006847', '#FFFFFF', '#CE1126') + '<circle cx="10.5" cy="7" r="1.4" fill="#8B5A2B"/>',
  IN: H3('#FF9933', '#FFFFFF', '#138808') + '<circle cx="10.5" cy="7" r="1.6" fill="none" stroke="#000080" stroke-width="0.6"/>',
  IR: H3('#239F40', '#FFFFFF', '#DA0000') + '<circle cx="10.5" cy="7" r="1.3" fill="#DA0000"/>',
  AR: H3('#74ACDF', '#FFFFFF', '#74ACDF') + '<circle cx="10.5" cy="7" r="1.4" fill="#F6B40E"/>',
  ES: '<rect width="21" height="14" fill="#AA151B"/><rect y="3.5" width="21" height="7" fill="#F1BF00"/>',
  US: '<rect width="21" height="14" fill="#B22234"/>'
    + '<rect y="1.08" width="21" height="1.08" fill="#FFF"/><rect y="3.23" width="21" height="1.08" fill="#FFF"/>'
    + '<rect y="5.38" width="21" height="1.08" fill="#FFF"/><rect y="7.54" width="21" height="1.08" fill="#FFF"/>'
    + '<rect y="9.69" width="21" height="1.08" fill="#FFF"/><rect y="11.85" width="21" height="1.08" fill="#FFF"/>'
    + '<rect width="9" height="7.54" fill="#3C3B6E"/>',
  GB: '<rect width="21" height="14" fill="#012169"/>'
    + '<path d="M0,0 L21,14 M21,0 L0,14" stroke="#FFF" stroke-width="2.6"/>'
    + '<path d="M0,0 L21,14 M21,0 L0,14" stroke="#C8102E" stroke-width="1.2"/>'
    + '<path d="M10.5,0 V14 M0,7 H21" stroke="#FFF" stroke-width="4"/>'
    + '<path d="M10.5,0 V14 M0,7 H21" stroke="#C8102E" stroke-width="2.4"/>',
  CA: '<rect width="21" height="14" fill="#FF0000"/><rect x="5.25" width="10.5" height="14" fill="#FFF"/>'
    + '<polygon points="10.5,3.2 11.4,6 13.4,5.4 12.2,7.5 13.2,8.5 11,8.5 10.8,10.8 10.2,10.8 10,8.5 7.8,8.5 8.8,7.5 7.6,5.4 9.6,6" fill="#FF0000"/>',
  AU: '<rect width="21" height="14" fill="#00008B"/><rect width="10" height="7" fill="#012169"/>'
    + '<path d="M0,0 L10,7 M10,0 L0,7" stroke="#FFF" stroke-width="1.2"/>'
    + '<path d="M5,0 V7 M0,3.5 H10" stroke="#FFF" stroke-width="2"/><path d="M5,0 V7 M0,3.5 H10" stroke="#C8102E" stroke-width="1.1"/>'
    + '<circle cx="15.5" cy="4" r="0.9" fill="#FFF"/><circle cx="17.5" cy="6.5" r="0.8" fill="#FFF"/><circle cx="15" cy="9.5" r="1" fill="#FFF"/><circle cx="5" cy="10.5" r="1.2" fill="#FFF"/>',
  CN: '<rect width="21" height="14" fill="#DE2910"/><circle cx="4.5" cy="4.2" r="1.8" fill="#FFDE00"/><circle cx="7.8" cy="2.5" r="0.55" fill="#FFDE00"/><circle cx="8.6" cy="4.1" r="0.55" fill="#FFDE00"/><circle cx="8.2" cy="5.8" r="0.55" fill="#FFDE00"/><circle cx="7" cy="7" r="0.55" fill="#FFDE00"/>',
  JP: '<rect width="21" height="14" fill="#FFFFFF"/><circle cx="10.5" cy="7" r="4" fill="#BC002D"/>',
  KR: '<rect width="21" height="14" fill="#FFFFFF"/><circle cx="10.5" cy="7" r="3.4" fill="#CD2E3A"/><path d="M7.1,7 A3.4,3.4 0 0,0 13.9,7 A1.7,1.7 0 0,1 10.5,7 A1.7,1.7 0 0,0 7.1,7 Z" fill="#0047A0"/>',
  TR: '<rect width="21" height="14" fill="#E30A17"/><circle cx="8.5" cy="7" r="3.3" fill="#FFF"/><circle cx="9.4" cy="7" r="2.6" fill="#E30A17"/><circle cx="12.6" cy="7" r="1" fill="#FFF"/>',
  BR: '<rect width="21" height="14" fill="#009C3B"/><polygon points="10.5,1.8 18.8,7 10.5,12.2 2.2,7" fill="#FFDF00"/><circle cx="10.5" cy="7" r="2.8" fill="#002776"/>',
  CH: '<rect width="21" height="14" fill="#D52B1E"/><rect x="9.1" y="3" width="2.8" height="8" fill="#FFF"/><rect x="6.5" y="5.6" width="8" height="2.8" fill="#FFF"/>',
  SE: '<rect width="21" height="14" fill="#006AA7"/><rect x="6" width="2.8" height="14" fill="#FECC00"/><rect y="5.6" width="21" height="2.8" fill="#FECC00"/>',
  NO: '<rect width="21" height="14" fill="#BA0C2F"/><rect x="5.5" width="3.8" height="14" fill="#FFF"/><rect y="5.1" width="21" height="3.8" fill="#FFF"/><rect x="6.4" width="2" height="14" fill="#00205B"/><rect y="6" width="21" height="2" fill="#00205B"/>',
  FI: '<rect width="21" height="14" fill="#FFFFFF"/><rect x="6" width="3" height="14" fill="#003580"/><rect y="5.5" width="21" height="3" fill="#003580"/>',
  CZ: '<rect width="21" height="7" fill="#FFFFFF"/><rect y="7" width="21" height="7" fill="#D7141A"/><polygon points="0,0 10.5,7 0,14" fill="#11457E"/>',
  GE: '<rect width="21" height="14" fill="#FFFFFF"/><rect x="9" width="3" height="14" fill="#FF0000"/><rect y="5.5" width="21" height="3" fill="#FF0000"/>'
    + '<circle cx="4.5" cy="2.8" r="1" fill="#FF0000"/><circle cx="16.5" cy="2.8" r="1" fill="#FF0000"/><circle cx="4.5" cy="11.2" r="1" fill="#FF0000"/><circle cx="16.5" cy="11.2" r="1" fill="#FF0000"/>',
  VN: '<rect width="21" height="14" fill="#DA251D"/><polygon points="10.5,3 11.4,5.8 14.3,5.8 12,7.5 12.9,10.3 10.5,8.6 8.1,10.3 9,7.5 6.7,5.8 9.6,5.8" fill="#FFFF00"/>',
  PK: '<rect width="5.5" height="14" fill="#FFFFFF"/><rect x="5.5" width="15.5" height="14" fill="#01411C"/><circle cx="13.2" cy="7" r="3" fill="#FFF"/><circle cx="14.2" cy="6.4" r="2.5" fill="#01411C"/>',
  PH: '<rect width="21" height="7" fill="#0038A8"/><rect y="7" width="21" height="7" fill="#CE1126"/><polygon points="0,0 9,7 0,14" fill="#FFF"/><circle cx="3.3" cy="7" r="1.5" fill="#FCD116"/>',
  ZA: '<rect width="21" height="7" fill="#E03C31"/><rect y="7" width="21" height="7" fill="#001489"/><path d="M0,0 L9,7 L0,14 M9,7 H21" fill="none" stroke="#FFF" stroke-width="4.2"/><path d="M0,0 L9,7 L0,14 M9,7 H21" fill="none" stroke="#007749" stroke-width="2.6"/><polygon points="0,2.5 5.6,7 0,11.5" fill="#000"/>',
  HK: '<rect width="21" height="14" fill="#DE2910"/><circle cx="10.5" cy="7" r="2.7" fill="#FFF"/>',
  TW: '<rect width="21" height="14" fill="#FE0000"/><rect width="10.5" height="7" fill="#000095"/><circle cx="5.25" cy="3.5" r="2" fill="#FFF"/>',
};

export function countryName(cc) {
  const c = String(cc || '').trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(c)) return '';
  try { return REGION_NAMES ? (REGION_NAMES.of(c) || c) : c; }
  catch { return c; }
}

export function flagHtml(cc) {
  const c = String(cc || '').trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(c)) return '';
  const name = countryName(c);
  const body = FLAG_SVG_BODY[c];
  if (body) {
    return `<svg viewBox="0 0 21 14" width="18" height="12" aria-label="${esc(name)}" role="img" style="vertical-align:-1px;border-radius:2px;box-shadow:0 0 0 1px rgba(128,128,128,.35);flex-shrink:0"><title>${esc(name)} (${esc(c)})</title>${body}</svg>`;
  }
  const emoji = String.fromCodePoint(...[...c].map(ch => 0x1f1e6 + ch.charCodeAt(0) - 65));
  return `<span title="${esc(name)} (${esc(c)})" style="font-size:14px;line-height:1">${emoji}</span>`;
}

export function renderOrigin(ip, cc) {
  const c = String(cc || '').trim().toUpperCase();
  const cleanIp = String(ip || '').trim();
  const hasCc = /^[A-Z]{2}$/.test(c);
  if (!hasCc && !cleanIp) return '';
  const name = hasCc ? countryName(c) : '';
  const flag = hasCc ? flagHtml(c) : '';
  const loc = hasCc
    ? `<span style="display:inline-flex;align-items:center;gap:5px" title="${esc(name)} (${esc(c)})">${flag}<span>${esc(name)}</span></span>`
    : '';
  const ipPart = cleanIp ? `<span class="muted" style="font-size:12px">${esc(cleanIp)}</span>` : '';
  return [loc, ipPart].filter(Boolean).join(' &middot; ');
}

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
    const hay = [r.id, r.topic, r.topicLabel, r.name, r.replyTo, r.message, r.ip, r.country, countryName(r.country)].join('\n').toLowerCase();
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
    const originHtml = renderOrigin(r.ip, r.country);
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
         ${originHtml ? `<div style="font-size:12px;margin-top:5px">${originHtml}</div>` : ''}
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
            `<div style="font-size:12px">${renderOrigin(s.ip, s.country) || DASH}</div>`,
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
