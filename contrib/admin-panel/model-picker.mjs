// One way to choose AI models, for every page of this panel that asks for one.
//
// Owner, 2026-12-24: "please use multifunction selectbox like oonabuilder in pcoin admin
// everywhere need to select model and fallbacks". Until then three pages had three different
// ones: a list box, a table with arrows, and plain selects.
//
// This file draws the HTML on the server. model-picker.js is the half in the browser: it opens
// the list, searches, adds, removes and reorders. One script serves every picker on a page, so
// nothing here has a fixed id; the two halves find each other through data-mp-... attributes.
//
// THE HIDDEN FIELD IS THE VALUE OF THE PICKER. The server fills it with what is saved and the
// script only rewrites it. A browser without JavaScript, or one where the script did not load,
// therefore still sends what was chosen before, and <noscript> adds a plain field to change it.
//
// AN EMPTY LIVE LIST MEANS "I COULD NOT READ IT", not "these models are gone": then no chosen
// model is marked as missing. A page that knows better says so with `read: true`.
import { esc } from './ui.mjs';

export const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$/;

/** JSON that may stand inside a <script> element: without "<" there is no "</script>" in it. */
export const safeJsonScript = (obj) => JSON.stringify(obj)
  .replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');

const MAKERS = [
  [/^oonacode-/, 'OonaCode'],
  [/^claude-/, 'Anthropic (Claude)'],
  [/^(gpt-|o\d)/, 'OpenAI (GPT)'],
  [/^gemini-/, 'Google (Gemini)'],
  [/^grok-/, 'xAI (Grok)'],
  [/^deepseek-/, 'DeepSeek'],
  [/^qwen/, 'Alibaba (Qwen)'],
  [/^kimi-/, 'Moonshot (Kimi)'],
  [/^glm-/, 'Zhipu (GLM)'],
  [/^mimo-/, 'Xiaomi (MiMo)'],
  [/^muse-/, 'Muse'],
  [/^copilot-/, 'GitHub (Copilot)'],
];
export const makerOf = (id) => (MAKERS.find(([re]) => re.test(String(id ?? ''))) || [null, 'Other'])[1];

const perM = (v) => (typeof v === 'number' && isFinite(v) && v >= 0 ? v : null);
const usd = (n) => '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 });

/** OonaCode's price for a million tokens, in / out: "$0.40 / $2.00". Empty when it gives none. */
export function chatPriceText(pricing) {
  const input = perM(pricing?.input_per_mtok), output = perM(pricing?.output_per_mtok);
  return input === null || output === null ? '' : `${usd(input)} / ${usd(output)}`;
}
export const CHAT_PRICE_HELP = 'Price: US dollars for 1 million tokens, in / out.';

/** OonaCode's list of chat models, as the picker wants it. */
export const chatEntries = (catalog) => (Array.isArray(catalog) ? catalog : [])
  .filter((m) => m && typeof m.id === 'string' && m.id.trim())
  .map((m) => ({
    id: m.id.trim(), label: String(m.label || m.id).trim(), group: makerOf(m.id.trim()),
    price: chatPriceText(m.pricing), down: m.available === false,
  }));

/**
 * The HTML of one picker.
 *
 *   name      the form field that carries the choice: a JSON list, or with `single` one plain id
 *   title     what is chosen here
 *   options   [{ id, label, group, price, down, cannot }]
 *               down    it is not available now (it can still be chosen, and is marked)
 *               cannot  why it cannot be added; one that is chosen already can always be removed
 *   selected  the ids that are saved, in order
 *   min, max  how many may be chosen
 *   single    one model instead of a list: choosing another one replaces it
 *   none      with `single`: the text of an entry that chooses no model at all
 *   custom    a field to add a model by its id
 *   textName  the plain field for a browser without JavaScript (a list, separated by commas)
 *   help      one line of HTML under the picker
 *   mark      say "changed, not saved yet" (off for a choice that is never saved)
 *   read      the live list was read (default: it is not empty)
 *   lost      { group, tag } the words for a chosen model that is not in the live list
 *   table     { heads, cells(entry), empty } a table whose rows follow the choice. `cells` gives the
 *             HTML of every column after the number. With `custom` it is also called once with
 *             { id: '', typed: true }, for models added by hand: there an element with data-mp-rowid gets the id as its text,
 *             and one with data-mp-rowval gets it as its value
 */
export function modelPicker({
  name, title, options = [], selected = [], min = 1, max = 9, single = false, none = '',
  custom = true, textName = '', help = '', mark = true, read = options.length > 0, lost = {}, table = null,
}) {
  const byId = new Map(options.map((o) => [o.id, o]));
  const words = { group: 'Saved, but not in the live list', tag: 'not in the live list', ...lost };
  const entry = (id) => byId.get(id) || { id, label: id, group: words.group, price: '', missing: read };
  const chosen = (single ? selected.slice(0, 1) : selected).filter(Boolean);
  const value = single ? (chosen[0] || '') : JSON.stringify(chosen);
  const free = options.filter((o) => !o.down && !o.cannot).length;
  const data = { single, min, max, none, mark, read, lost: words, options, saved: chosen };

  // The script draws the chips again, with their buttons. These are for the moment before it runs, and
  // for a browser where it never does.
  const chip = (e, i) => `<li class="mp-chip${i === 0 && !single ? ' first' : ''}${e.missing || e.down ? ' warn' : ''}">`
    + (single ? '' : `<span class="mp-num">${i + 1}</span>`)
    + `<span class="mp-name">${esc(e.label)}</span>`
    + (single && e.price ? `<span class="mp-price">${esc(e.price)}</span>` : '')
    + (e.missing ? `<span class="mp-tag">${esc(words.tag)}</span>` : e.down ? '<span class="mp-tag">not available now</span>' : '')
    + '</li>';
  const row = (e, i) => `<tr data-mp-row data-id="${esc(e.id)}"${i === null ? ' hidden' : ''}><td data-mp-rownum>${i === null ? '' : i + 1}</td>`
    + table.cells(e).map((c) => `<td>${c}</td>`).join('') + '</tr>';

  const nojs = single
    ? (custom
      ? `<input type="text" name="${esc(name)}" value="${esc(value)}">`
      : `<select name="${esc(name)}">${none ? `<option value="">${esc(none)}</option>` : ''}${
        [...chosen.filter((id) => !byId.has(id)).map(entry), ...options].map((o) =>
          `<option value="${esc(o.id)}"${o.id === value ? ' selected' : ''}>${esc(o.label)}${o.price ? ` (${esc(o.price)})` : ''}</option>`).join('')}</select>`)
    : `<input type="text" name="${esc(textName)}" value="${esc(chosen.join(', '))}">`;

  return `<div class="mp" data-mp>
    <div class="mp-head"><strong>${esc(title)}</strong>
      <span class="small"><span class="warn" data-mp-dirty hidden>changed, not saved yet</span>
        <span class="muted" data-mp-count>${single ? '' : `${chosen.length} chosen, at most ${esc(max)}`}</span></span></div>
    <noscript><style>.mp-ms{display:none}</style><label class="small">${single ? 'Model' : 'Models in order, separated by commas'}: ${nojs}</label></noscript>
    <input type="hidden" name="${esc(name)}" value="${esc(value)}" data-mp-value>
    <ol class="mp-chips" data-mp-chips aria-label="${esc(title)}">${chosen.map((id, i) => chip(entry(id), i)).join('')
      || `<li class="muted small">${esc((single && none) || 'None chosen.')}</li>`}</ol>
    <div class="mp-ms">
      <button type="button" class="mp-open" data-mp-open aria-expanded="false" disabled><span data-mp-opentext>${
        single ? 'Choose another model' : '+ Add or remove models'} (${read ? `${free} available` : 'the live list could not be read'})</span><span aria-hidden="true">▾</span></button>
      <div class="mp-panel" data-mp-panel role="group" aria-label="${esc(title)}: all models" hidden>
        <input type="search" data-mp-search placeholder="Search by name, id or maker" aria-label="Search the models" autocomplete="off" spellcheck="false">
        <div class="mp-list" data-mp-list></div>
        ${custom ? `<div class="mp-custom"><input type="text" data-mp-custom placeholder="A model id that is not in the list" aria-label="A model id that is not in the list" maxlength="80" autocomplete="off" autocapitalize="none" spellcheck="false">
          <button type="button" class="ghost" data-mp-add>Add</button></div>` : ''}
      </div>
    </div>
    <p class="mp-status small" data-mp-status role="status"></p>
    ${help ? `<p class="muted small" style="margin-top:8px">${help}</p>` : ''}
    ${table ? `<div class="mp-table"><table><thead><tr><th>#</th>${table.heads.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead>
      <tbody data-mp-rows>${chosen.map((id, i) => row(entry(id), i)).join('')}${options.filter((o) => !chosen.includes(o.id)).map((o) => row(o, null)).join('')}</tbody></table></div>
      ${custom ? `<template data-mp-rowtpl><table><tbody>${row({ id: '', label: '', typed: true }, null)}</tbody></table></template>` : ''}
      ${table.empty ? `<p class="muted small" data-mp-norows${chosen.length ? ' hidden' : ''}>${esc(table.empty)}</p>` : ''}` : ''}
    <script type="application/json" data-mp-data>${safeJsonScript(data)}</script>
  </div>`;
}

const CSS = `
.mp{margin:12px 0 18px;padding:14px;background:#0f172a;border:1px solid var(--border);border-radius:12px}
.mp-head{display:flex;justify-content:space-between;align-items:baseline;gap:4px 12px;flex-wrap:wrap;margin-bottom:10px}
.mp-head .warn{margin-right:8px}
.mp-chips{display:flex;flex-wrap:wrap;gap:6px;list-style:none;margin:0 0 10px;padding:0}
.mp-chip{display:inline-flex;align-items:center;gap:5px;max-width:100%;padding:3px 6px 3px 5px;border-radius:999px;
background:rgba(96,165,250,.12);border:1px solid rgba(96,165,250,.38);color:var(--text);font-size:12px;user-select:none;
transition:border-color .12s ease,opacity .12s ease}
.mp-chip.first{background:rgba(34,197,94,.13);border-color:rgba(34,197,94,.45)}
.mp-chip.warn{background:rgba(234,179,8,.11);border:1px dashed rgba(234,179,8,.65)}
.mp-chip[draggable=true]{cursor:grab}
.mp-chip.dragging{opacity:.45;cursor:grabbing}
.mp-chip.drag-over{outline:2px dashed var(--blue);outline-offset:1px}
.mp-num{flex-shrink:0;padding:1px 6px;border-radius:99px;background:var(--blue);color:#061318;font-size:10px;font-weight:800}
.mp-chip.first .mp-num{background:var(--green)}
.mp-name{font-weight:600;max-width:240px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding-left:3px}
.mp-chip .mp-price{white-space:normal}
.mp-tag{color:var(--yellow);font-size:11px;font-weight:400}
.mp-chip button{display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;min-width:20px;height:20px;padding:0 5px;
border-radius:999px;background:rgba(15,23,42,.72);border:1px solid var(--border);color:var(--text);font-size:11px;font-weight:700;line-height:1}
.mp-chip button:hover{background:var(--blue);border-color:var(--blue);color:#061318}
.mp-chip button[data-mp-act=remove]:hover{background:var(--red);border-color:var(--red);color:#fff}
.mp-ms{position:relative}
.mp-open{display:flex;justify-content:space-between;align-items:center;gap:8px;width:100%;padding:9px 12px;border-radius:9px;
background:#0b1220;border:1px solid #475569;color:var(--text);font-weight:500;font-size:13px;text-align:left}
.mp-open:hover:not(:disabled){border-color:var(--blue)}
.mp-open:disabled{opacity:.55;cursor:default}
.mp-panel{position:absolute;left:0;right:0;top:calc(100% + 4px);z-index:60;padding:8px;background:#111a2e;border:1px solid #475569;
border-radius:12px;box-shadow:0 16px 40px rgba(0,0,0,.55)}
.mp-panel[hidden]{display:none}
.mp-panel input[type=search],.mp-custom input{width:100%;min-width:0;background:#0b1220}
.mp-list{max-height:290px;overflow-y:auto;margin:6px 0;scrollbar-color:#475569 transparent;scrollbar-width:thin}
.mp-group{padding:8px 6px 2px;color:var(--blue);font-size:11px;font-weight:700;letter-spacing:.04em;text-transform:uppercase}
.mp-item{display:flex;flex-wrap:wrap;align-items:center;gap:2px 8px;padding:6px;border-radius:6px;font-size:13px;cursor:pointer}
.mp-item:hover,.mp-item:focus-within{background:rgba(96,165,250,.1)}
.mp-item.on{background:rgba(96,165,250,.17)}
.mp-item.off{cursor:default;opacity:.6}
.mp-item input{flex-shrink:0;width:auto;margin:0;accent-color:var(--blue)}
.mp-text{flex:1 1 190px;min-width:0;overflow-wrap:anywhere}
.mp-id{color:var(--muted);font-size:11px}
.mp-price{color:var(--muted);font-size:12px}
.mp-custom{display:flex;gap:6px;padding-top:8px;border-top:1px solid var(--border)}
.mp-status{margin:8px 0 2px;color:var(--muted)}
.mp-status:empty{margin:0}
.mp-status.bad{color:#fca5a5}
.mp-table{overflow-x:auto}
.mp-table code{word-break:normal;overflow-wrap:anywhere}
.mp button:focus-visible,.mp input:focus-visible{outline:2px solid var(--blue);outline-offset:1px}
@media(max-width:760px){.mp-table th,.mp-table td{padding-left:4px;padding-right:4px}}
@media(pointer:coarse){.mp-chip{padding:5px 8px}.mp-chip button{min-width:30px;height:30px}.mp-item{padding:9px 6px}}
`;

/** The styles and the script. Once on a page, however many pickers it has. */
export const modelPickerAssets = (base) => `<style>${CSS}</style><script src="${esc(base)}/model-picker.js" defer></script>`;
