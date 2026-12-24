// The panel's shared rendering vocabulary.
//
// It was duplicated across detail.mjs and would have been duplicated twice more
// by the pages added after it. One copy means one place where "unknown renders
// as an em-dash, never as a zero" is enforced, which is the rule most of these
// helpers exist to keep.
export const esc = s => String(s ?? '').replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export const DASH = '<span class="muted">&mdash;</span>';
export const T = v => (v === null || v === undefined || v === '') ? DASH : esc(v);
export const num = (x, d = 2) => (typeof x === 'number' && isFinite(x))
  ? x.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }) : null;
export const N = (x, d = 2) => { const v = num(x, d); return v === null ? DASH : esc(v); };
export const USD = (x, d = 2) => { const v = num(x, d); return v === null ? DASH : '$' + esc(v); };
export const PCT = (x, d = 2) => { const v = num(x, d); return v === null ? DASH : esc(v) + '%'; };
export const YN = (b, yes = 'yes', no = 'no') => (b === undefined || b === null) ? DASH
  : b ? `<span class="ok">${yes}</span>` : `<span class="muted">${no}</span>`;

export const when = s => s ? esc(String(s).replace('T', ' ').replace(/\.\d+Z?$/, '').slice(0, 19)) +
  ' <span class="muted">UTC</span>' : DASH;

// Durations render in the largest two units that are not zero. A raw "45056 s"
// makes the reader do arithmetic before they can tell whether it is a problem.
export const dur = s => {
  if (typeof s !== 'number' || !isFinite(s)) return DASH;
  const neg = s < 0; s = Math.abs(s);
  const d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600),
        m = Math.floor(s % 3600 / 60), sec = Math.floor(s % 60);
  const out = d ? `${d} d ${h} h` : h ? `${h} h ${m} min`
            : m ? `${m} min ${sec} s` : `${sec} s`;
  return neg ? 'in ' + out : out;
};
export const agoIso = iso => {
  if (!iso) return DASH;
  const t = Date.parse(iso);
  if (!isFinite(t)) return DASH;
  const secs = (Date.now() - t) / 1000;
  return secs < 0 ? 'in ' + dur(-secs) : dur(secs) + ' ago';
};
export const agoEpoch = e => (typeof e === 'number' && isFinite(e))
  ? dur(Date.now() / 1000 - e) + ' ago' : DASH;

export const hash = h => {
  if (typeof h !== 'number' || !isFinite(h)) return DASH;
  return h >= 1e9 ? N(h / 1e9, 2) + ' GH/s' : h >= 1e6 ? N(h / 1e6, 2) + ' MH/s'
       : h >= 1e3 ? N(h / 1e3, 1) + ' kH/s' : N(h, 0) + ' H/s';
};

// Full value in the tooltip, short value on the page. Addresses are 42+ characters
// and a column of them is unreadable; the title attribute keeps them copyable.
export const addr = a => a ? `<code title="${esc(a)}">${esc(String(a).length > 26
  ? String(a).slice(0, 12) + '…' + String(a).slice(-8) : a)}</code>` : DASH;

export const card = (title, inner) => `<div class="card"><h2>${esc(title)}</h2>${inner}</div>`;
export const note = t => `<p class="muted">${t}</p>`;

export const kv = rows => `<table>${rows.filter(Boolean).map(([k, v, n2]) =>
  `<tr><td style="width:32%">${esc(k)}</td><td><b>${v}</b></td>` +
  `<td class="muted">${n2 || ''}</td></tr>`).join('')}</table>`;

export const tbl = (heads, rows, empty = 'Nothing to show.') => rows.length
  ? `<div style="overflow-x:auto"><table><tr>${heads.map(h => `<th>${esc(h)}</th>`).join('')}</tr>` +
    rows.map(r => `<tr>${r.map(c => `<td>${c}</td>`).join('')}</tr>`).join('') + '</table></div>'
  : `<p class="muted">${esc(empty)}</p>`;

export const tiles = items => `<div class="stats-grid" style="margin-bottom:16px">` +
  items.filter(Boolean).map(([label, value, colour]) =>
    `<div class="stat-box"><div class="label">${esc(label)}</div>` +
    `<div class="value"${colour ? ` style="color:var(--${colour})"` : ''}>${value}</div></div>`
  ).join('') + '</div>';

// Forms with settings: fields with a label and a line of help, a row of buttons, a message, a folded part.
// xf-grid.wide: three columns at most on a normal screen, so that a group of two stands under a group of three.
// xf-stack around a table with long texts: on a phone its cells stand below each other, and xf-th in a cell is
// its heading there.
// A page puts it in once, in front of its first card.
export const FORM_CSS = `<style>
.xf-part{margin-top:22px;padding-top:18px;border-top:1px solid var(--border)}
form>.xf-part:first-of-type{margin-top:0;padding-top:0;border-top:0}
form+.muted,.xf-part+.muted{margin-top:14px}
.xf-part h3,.xf-head h3{font-size:15px;font-weight:600}
.xf-part h4{margin:16px 0 0;color:var(--muted);font-size:13px;font-weight:600}
.xf-head{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px 14px;margin-bottom:8px}
.xf-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:14px 18px;margin:12px 0}
.xf-grid.wide{grid-template-columns:repeat(auto-fill,minmax(min(320px,100%),1fr))}
.xf-field{display:flex;flex-direction:column;gap:4px;min-width:0;max-width:440px}
.xf-field label{font-size:13px;font-weight:600}
.xf-field input,.xf-field select{width:100%;background:#0b1220}
.xf-field small{color:var(--muted);font-size:12px;line-height:1.45}
.xf-field small.warn{color:var(--yellow)}
.xf-bar{display:flex;flex-wrap:wrap;align-items:center;gap:10px 14px;margin-top:14px}
.xf-bar button:disabled,.xf-part button:disabled{opacity:.45;cursor:default}
.xf-msg{margin:0 0 14px;padding:10px 14px;border-radius:8px;border:1px solid var(--border);color:var(--text);font-size:13px}
.xf-msg.good{background:rgba(34,197,94,.1);border-color:rgba(34,197,94,.45)}
.xf-msg.warn{background:rgba(234,179,8,.1);border-color:rgba(234,179,8,.45)}
.xf-msg.bad{background:rgba(239,68,68,.12);border-color:rgba(239,68,68,.5)}
.xf-more{margin-top:14px}
.xf-more>summary{display:inline-block;padding:4px 0;color:var(--blue);font-weight:600;cursor:pointer}
.xf-more>summary::before{content:"▸ "}
.xf-more[open]>summary::before{content:"▾ "}
.xf-text{width:100%;min-height:440px;resize:vertical;padding:12px;background:#0b1220;tab-size:2;
font:12px/1.55 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
.xf-words{max-width:34em;min-width:15em;white-space:pre-wrap;overflow-wrap:anywhere}
.xf-th{display:none;color:var(--muted);font-size:11px}
.small{font-size:12px}
@media(max-width:760px){.xf-stack .xf-th{display:block}.xf-stack table,.xf-stack tbody,.xf-stack tr,.xf-stack td{display:block}.xf-stack tr:has(th){display:none}
.xf-stack tr{padding:10px 0;border-bottom:1px solid var(--border)}.xf-stack td{padding:3px 0;border:0}.xf-words{max-width:none;min-width:0}}
</style>`;

// Forms that know when they have changes nobody saved (unsaved.js says how). The script once on a page, the
// mark next to the Save button.
export const unsavedScript = (base) => `<script src="${esc(base)}/unsaved.js" defer></script>`;
export const UNSAVED_MARK = '<span class="warn small" data-unsaved-mark hidden>There are changes that are not saved yet.</span>';

export const failed = (what, err) =>
  card(what + ' — unreadable',
    `<p class="bad">${esc(err || 'no reason given')}</p>` +
    note('This is shown as an error rather than as zeroes. "The number is nought" and ' +
         '"I could not look" must never render as the same pixel.'));
