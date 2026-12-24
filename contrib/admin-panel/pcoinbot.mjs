// /pcoinbot — @PCoinPCNBot, the official PCoin bot, on one page: what it is, how fast it answers, which
// models it asks, how long an answer waits, its limits, its instructions, and what it said last.
//
// Owner, 2026-12-24: "what is @PCoinPCNBot bot and why it reply very very slow, where is the admin setting
// for that bot to set the models and fallabck models nad see the prompt?" All of that existed inside the
// page /ai, "AI & Auto-replies", where nobody would look for it. It moved here; /ai keeps the list of every
// AI agent and what each one may do.
//
// THIS PAGE CHANGES NOTHING ITSELF. Save writes a request into controls.json. pcoin-approve on the bot's
// server fetches it within about 15 seconds, checks it again, applies it, and reports back to /ingest/ai.
// So a change has three states here and each one looks different: asked for, confirmed, refused.
//
// WHAT THE SERVER DID NOT REPORT IS "NOT REPORTED", never 0 and never the standard value. The form has to
// hold some number, so there the standard value stands, and the line under it says that nothing is reported.
import { randomBytes } from 'node:crypto';
import { esc, DASH, FORM_CSS, UNSAVED_MARK, unsavedScript, card, note, tbl, tiles, when, agoIso, agoEpoch } from './ui.mjs';
import { modelPicker, modelPickerAssets, chatEntries, CHAT_PRICE_HELP, MODEL_ID_RE } from './model-picker.mjs';

const KEY = 'group-answer';                     // the agent's name in the reports and in controls.json
const HOST = '178.105.178.27';

// ---- the numbers of the form ----------------------------------------------------------------------
// Keys, standard values and ranges are the contract with pcoin-approve, which refuses what is outside.
// `unit` is what the form uses; stored are always seconds, or a plain count.
const PER = { s: 1, min: 60, h: 3600 };
const NUMBERS = {
  second_after: { def: 25, lo: 5, hi: 110, unit: 's', label: 'Ask the next model after (seconds)',
    help: 'When a model has not answered after this time, the next one is asked too. The first good answer is used.' },
  wait_private: { def: 0, lo: 0, hi: 3600, unit: 'min', field: 'wait_private_min', zero: 'at once', label: 'Private chat (minutes)',
    help: 'Somebody writes to the bot in a private chat.' },
  wait_direct: { def: 600, lo: 0, hi: 3600, unit: 'min', field: 'wait_direct_min', zero: 'at once', label: 'Group or Discord, the bot itself is asked (minutes)',
    help: 'Somebody replies to the bot or writes @PCoinPCNBot.' },
  wait_group: { def: 600, lo: 0, hi: 3600, unit: 'min', field: 'wait_group_min', zero: 'at once', label: 'Group or Discord, every other question (minutes)',
    help: 'Somebody asks the group, and the bot has an answer.' },
  per_user_hour: { def: 6, lo: 1, hi: 30, label: 'Answers to one person in an hour' },
  user_cooldown: { def: 30, lo: 0, hi: 86400, unit: 's', zero: 'no pause', label: 'Pause between two answers to one person (seconds)' },
  per_hour: { def: 30, lo: 1, hi: 100, label: 'Answers to all people together in an hour' },
  private_per_user_hour: { def: 20, lo: 1, hi: 60, label: 'Answers to one person in an hour' },
  private_cooldown: { def: 0, lo: 0, hi: 3600, unit: 's', zero: 'no pause', label: 'Pause between two answers to one person (seconds)' },
  max_per_run: { def: 3, lo: 1, hi: 20, label: 'Answers in one go',
    help: 'The most the bot writes each time it looks for new questions. The rest is next.' },
  max_age_seconds: { def: 21600, lo: 3600, hi: 72 * 3600, unit: 'h', field: 'max_age_hours', label: 'Forget a question after (hours)',
    help: 'An older question gets no answer any more.' },
  max_tokens: { def: 10000, lo: 200, hi: 16000, label: 'Longest reply of a model (tokens)',
    help: 'What the model thinks counts too. With a small number the end of an answer can be missing.' },
};
for (const [key, f] of Object.entries(NUMBERS)) { f.field ||= key; f.per = PER[f.unit] || 1; }

const inForm = (f, v) => String(Number((v / f.per).toFixed(2)));

// 625 is "10 min 25 s", 600 is "10 min".
const span = (s) => {
  const t = Math.round(s), h = Math.floor(t / 3600), m = Math.floor(t % 3600 / 60), x = t % 60;
  return [h && `${h} h`, m && `${m} min`, x && `${x} s`].filter(Boolean).join(' ') || '0 s';
};
const inWords = (f, v) => (v === 0 && f.zero ? f.zero : f.unit ? span(v) : v.toLocaleString('en-US'));
const isNum = (v) => typeof v === 'number' && isFinite(v) && v >= 0;

// ---- what the bot's server reported ------------------------------------------------------------------

export function findAgent(feed, key = KEY) {
  for (const [host, h] of Object.entries(feed || {})) {
    for (const a of (h && h.agents) || []) if (a && a.key === key) return { ...a, host, at: h.at };
  }
  return null;
}

/** First the model that is asked first, then the others in their order. */
export function orderedModelsOf(live) {
  if (!live) return [];
  const list = Array.isArray(live.models) && live.models.length ? live.models : [live.model, live.fallback].join(',').split(',');
  return [...new Set(list.map((m) => String(m ?? '').trim()).filter(Boolean))];
}

/** Only what was really reported: a number that is missing here is not known. */
function reportedSettings(live) {
  const s = live && live.settings && typeof live.settings === 'object' ? live.settings : {};
  const out = {};
  for (const key of Object.keys(NUMBERS)) if (Number.isInteger(s[key])) out[key] = s[key];
  if (live && typeof live.live === 'boolean') out.mode = live.live ? 'live' : 'shadow';
  else if (s.mode === 'live' || s.mode === 'shadow') out.mode = s.mode;
  return out;
}

/** The instructions: the text that was saved here and is on its way, else the one the server reported.
 *  `cut` = the server sent only a part of it. Such a text may be read, never saved. */
function promptOf(live, controls, st) {
  const req = controls?.group_answer_prompt;
  if (st.promptPending && typeof req.prompt === 'string') return { text: req.prompt, cut: false };
  return { text: live && typeof live.prompt === 'string' ? live.prompt : null, cut: !!(live && live.prompt_truncated) };
}

/** What was asked for and is not confirmed yet. The page asks for this every 3 seconds while it waits. */
export function aiPendingStatus(feed, controls) {
  const live = findAgent(feed);
  const sync = live && live.sync && typeof live.sync === 'object' ? live.sync : {};
  const c = controls || {};
  const sw = switchState(live, c);

  // "Applied" is the server's word that it took the request; its report with the new values follows a moment
  // later. Until then it still counts as waiting, but not for ever: a report without it ends the wait.
  const waits = (req, want, got) => {
    if (!req || !want || got === want) return false;
    if (!req.applied) return true;
    const at = Date.parse(req.at || '');
    return !!live && Number.isFinite(at) && Date.now() - at < 10 * 60 * 1000;
  };
  const cfg = c.group_answer_config, prompt = c.group_answer_prompt, test = c.group_answer_test, ref = c.group_answer_refresh_models;
  const configPending = waits(cfg, cfg?.rev, sync.config_rev);
  const promptPending = waits(prompt, prompt?.rev, sync.prompt_rev);
  const testPending = waits(test, test?.id, sync.last_test?.id);
  const refreshPending = waits(ref, ref?.id, sync.refresh_id);
  const open = [sw.waiting && sw.req, configPending && cfg, promptPending && prompt, testPending && test, refreshPending && ref].filter(Boolean);
  return {
    pending: open.length > 0, late: open.length > 0 && open.every(isLate),
    togglePending: sw.waiting, configPending, promptPending, testPending, refreshPending,
    sync, test: testWords(sync.last_test), reported_at: live ? live.at : null,
  };
}

/** The last live test of a model, in words. The page and its script show the same ones. */
function testWords(t) {
  if (!t || typeof t !== 'object' || !t.model) return null;
  const took = isNum(t.latency_ms) ? ` in ${(t.latency_ms / 1000).toFixed(1)} s` : '';
  const at = String(t.at || '').slice(0, 16).replace('T', ' ');
  return { id: String(t.id ?? ''), model: String(t.model), ok: !!t.ok,
    text: (t.ok ? `answered${took}` : `did not answer: ${t.error || 'no reason given'}`) + (at ? ` (${at} UTC)` : '') };
}

// ---- the on/off switch ----------------------------------------------------------------------------------

// Twelve times what the server normally takes to fetch a change.
const isLate = (req) => !(Date.now() - Date.parse((req && req.at) || '') < 3 * 60 * 1000);

// Silent for this long, the server may be down: what it said last is old news then, not a fact about now.
// The same limit as on the page Scheduled jobs (jobs.mjs, STALE_SECONDS).
const isQuiet = (live) => !!live && !(Date.now() - Date.parse(live.at || '') < 3900 * 1000);

function switchState(live, controls) {
  const reported = live && typeof live.disabled === 'boolean' ? !live.disabled && live.timer_active !== false : null;
  const wish = controls?.agents?.[KEY];
  const want = wish && typeof wish.enabled === 'boolean' ? wish.enabled : null;
  const waiting = reported !== null && want !== null && reported !== want;
  return { reported, want, waiting, req: wish };
}

const pill = (text, colour) => `<span style="display:inline-block;padding:4px 12px;border-radius:999px;font-weight:700;`
  + `font-size:12px;letter-spacing:.5px;background:var(--${colour});color:#0b1020">${esc(text)}</span>`;

/** The switch, the same on this page and on /ai. It says what the server reports, not what was pressed. */
export function agentSwitch(live, controls, action) {
  const { reported, want, waiting, req } = switchState(live, controls);
  const old = waiting && isLate(req);                      // then the button comes back, to ask for it again
  const quiet = isQuiet(live);
  const stopped = !!live && live.timer_active === false && !live.disabled;
  const button = (on) => `<form method="post" action="${esc(action)}">
      <input type="hidden" name="action" value="toggle"><input type="hidden" name="agent" value="${KEY}">
      <input type="hidden" name="state" value="${on ? 'on' : 'off'}">
      <button type="submit" style="border:0;border-radius:999px;padding:8px 20px;color:#0b1020;background:var(--${on ? 'green' : 'red'})">Turn ${on ? 'on' : 'off'}</button></form>`;
  const state = reported === null ? pill('NOT KNOWN', 'yellow')
    : quiet ? pill(reported ? 'WAS ON' : 'WAS OFF', 'yellow') : pill(reported ? 'ON' : 'OFF', reported ? 'green' : 'red');
  const words = reported === null
    ? 'The bot\'s server does not report, so nobody can say if the bot is on. There is no button here: it could do the opposite of what it says.'
    : waiting
      ? `You asked to turn it <b>${want ? 'on' : 'off'}</b> ${agoIso(req.at)}, and the last report of the server still says <b>${reported ? 'on' : 'off'}</b>. `
        + (old ? 'Normally this takes 15 seconds. Press again, and if nothing changes look at the bot\'s server.' : 'This takes about 15 seconds. The page updates by itself.')
      : quiet ? `The bot's server said this ${agoIso(live.at)} and is silent since then. Nobody can say if it is still true.`
      : reported ? 'It reads new questions and answers them.'
        : stopped ? 'It reads nothing and answers nobody.' : 'It reads nothing and answers nobody. It stays off after a restart too.';
  return `<div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin:14px 0 8px">${state}${
      waiting ? pill('ASKED FOR, NOT YET CONFIRMED', 'yellow') : ''}${reported === null || (waiting && !old) ? '' : button(waiting ? want : !reported)}</div>
    <p class="muted"${waiting ? ' data-pb-asked="toggle"' : ''}>${words}</p>`
    + (stopped ? `<p class="warn">Nobody switched it off here: its timer (pcoin-group-answer.timer) is stopped on ${HOST}. "Turn on" starts it again.</p>` : '');
}

// ---- what the buttons send ----------------------------------------------------------------------------

/** `now`: what is in force, for a field the form does not have (a tab that was open before a new field came). */
export function parseGroupAnswerConfigForm(form, now = {}) {
  let ids;
  // The text field is only there in a browser without JavaScript; the hidden list then still holds the old choice.
  if (form.has('models_text')) ids = String(form.get('models_text')).split(/[\s,]+/);
  else {
    try { ids = JSON.parse(String(form.get('models_json') || '[]')); } catch { ids = null; }
    if (!Array.isArray(ids)) return { ok: false, error: 'The list of models could not be read.' };
  }
  const models = [...new Set(ids.map((x) => String(x ?? '').trim()).filter(Boolean))];
  const wrong = models.find((id) => !MODEL_ID_RE.test(id));
  if (wrong) return { ok: false, error: `"${wrong.slice(0, 40)}" is not a model id.` };
  if (!models.length) return { ok: false, error: 'Choose at least one model.' };
  if (models.length > 9) return { ok: false, error: 'At most 9 models.' };

  const mode = String(form.get('mode') || '').trim().toLowerCase();
  if (mode !== 'live' && mode !== 'shadow') return { ok: false, error: 'Choose what happens with a finished answer: live or shadow.' };

  const config = { models, mode };
  for (const [key, f] of Object.entries(NUMBERS)) {
    if (!form.has(f.field)) { config[key] = Number.isInteger(now[key]) ? now[key] : f.def; continue; }
    const raw = String(form.get(f.field)).trim().replace(',', '.');
    const value = (f.per === 1 ? /^\d{1,6}$/ : /^\d{1,4}(\.\d{1,6})?$/).test(raw) ? Math.round(Number(raw) * f.per) : NaN;
    if (!(value >= f.lo && value <= f.hi)) {
      return { ok: false, error: `${f.label}: a ${f.per === 1 ? 'whole ' : ''}number from ${(f.lo / f.per).toLocaleString('en-US')} to ${(f.hi / f.per).toLocaleString('en-US')}.` };
    }
    config[key] = value;
  }
  return { ok: true, config };
}

export function parseGroupAnswerPromptForm(form) {
  const text = String(form.get('prompt') || '').replace(/\r\n?/g, '\n');
  if (text.trim().length < 200) return { ok: false, error: 'The instructions are shorter than 200 characters. That looks like a mistake.' };
  if (text.length > 450000) return { ok: false, error: 'The instructions are longer than 450,000 characters.' };
  if (text.slice(-100).includes('[TRUNCATED at ')) return { ok: false, error: 'The end of this text is missing ("[TRUNCATED at ..."). Saving it would lose the rest.' };
  return { ok: true, prompt: text };
}

/**
 * One pressed button. Writes the request into `controls` (the caller saves it) and says where to go next.
 * `part` is the place on the page the answer belongs to.
 */
export function pcoinbotAction(form, controls, feed) {
  const action = String(form.get('action') || 'toggle').trim();
  const live = findAgent(feed);
  const id = randomBytes(6).toString('hex');
  const stamp = { at: new Date().toISOString(), by: 'admin-panel', applied: false };

  if (action === 'save_config') {
    // A saved change that is still on its way counts as "now", so a second one does not undo it.
    const pending = aiPendingStatus(feed, controls).configPending;
    const p = parseGroupAnswerConfigForm(form, pending ? controls.group_answer_config : reportedSettings(live));
    if (!p.ok) return { ok: false, error: p.error, part: 'settings' };
    controls.group_answer_config = { rev: id, ...stamp, ...p.config };
    return { ok: true, id, part: 'settings' };
  }
  if (action === 'save_prompt') {
    if (promptOf(live, controls, aiPendingStatus(feed, controls)).cut) return { ok: false, error: 'The server sent only a part of the instructions. Saving them would lose the rest.', part: 'prompt' };
    const p = parseGroupAnswerPromptForm(form);
    if (!p.ok) return { ok: false, error: p.error, part: 'prompt' };
    controls.group_answer_prompt = { rev: id, ...stamp, prompt: p.prompt };
    return { ok: true, id, part: 'prompt' };
  }
  if (action === 'test_model') {
    const model = String(form.get('test_model') || '').trim();
    if (!MODEL_ID_RE.test(model)) return { ok: false, error: `"${model.slice(0, 40)}" is not a model id, so it was not tested.`, part: 'models' };
    controls.group_answer_test = { id, ...stamp, model };
    return { ok: true, id, part: 'models' };
  }
  if (action === 'refresh_models') {
    controls.group_answer_refresh_models = { id, ...stamp };
    return { ok: true, id, part: 'models' };
  }
  const state = String(form.get('state') || '');
  if (action !== 'toggle' || form.get('agent') !== KEY || (state !== 'on' && state !== 'off')) {
    return { ok: false, error: 'This button is not known here. Reload the page and press it again.', part: 'top' };
  }
  // A WISH, not a state. An off switch that shows OFF before the bot is off would be the worst lie this page could tell.
  controls.agents = controls.agents || {};
  controls.agents[KEY] = { enabled: state === 'on', at: stamp.at, by: stamp.by };
  return { ok: true, id, part: 'top' };
}

// ---- the page --------------------------------------------------------------------------------------------

const msg = (kind, html) => `<div class="xf-msg ${kind}">${html}</div>`;

// A request on its way. Late is said plainly: a yellow line that never ends looks like everything is fine.
const asked = (key, what, req) => {
  const late = !req.applied && isLate(req);
  return `<div class="xf-msg ${late ? 'bad' : 'warn'}" data-pb-asked="${key}">` + (`<b>Asked for, not yet confirmed:</b> ${what} (${agoIso(req.at)}). `
    + (late ? `Normally the bot's server takes a change after 15 seconds. Something is wrong there: ${HOST}, pcoin-approve.`
      : 'The bot\'s server looks for changes every 15 seconds. This page updates by itself.')) + '</div>';
};

/** Shows a change as soon as the bot's server confirms it. For a page that has `agentSwitch` on it. */
export const waitingScript = (base, st) => `<div data-pb-page data-pb-status="${esc(base)}/pcoinbot/status" data-pb-waiting="${
  ['toggle', 'config', 'prompt', 'test', 'refresh'].filter((k) => st[`${k}Pending`]).join(' ')}" data-pb-every="${st.late ? 30 : 3}" hidden></div>`
  + `<script src="${esc(base)}/pcoinbot.js" defer></script>`;

export function pcoinbotPage(feed, controls, { base = '', result = null, entered = null, liveCatalog = null } = {}) {
  const c = controls || {};
  const live = findAgent(feed);
  const st = aiPendingStatus(feed, c);
  const here = `${esc(base)}/pcoinbot`;
  // A refusal is shown on top: the page starts there, and what was typed stands in the form again.
  const flash = result && !result.ok ? msg('bad', `<b>Nothing was changed.</b> ${esc(result.error)}`) : '';

  return FORM_CSS + modelPickerAssets(base) + unsavedScript(base)
    + waitingScript(base, st)
    + flash
    + (isQuiet(live) ? msg('bad', `<b>The bot's server is silent.</b> Its last report came ${agoIso(live.at)}. What stands on this page was true then and may be wrong now. `
      + 'A change you save here waits until the server comes back.') : '')
    + `<div class="xtabs sub">${[['speed', 'Speed'], ['models', 'Models and fallbacks'], ['waiting', 'Waiting time'], ['limits', 'Limits'],
      ['prompt', 'Instructions'], ['answers', 'Last answers']].map(([id, text]) => `<a href="#${id}">${text}</a>`).join('')}<a href="${esc(base)}/approvals">Approvals</a></div>`
    + aboutCard({ live, c, base, here })
    + speedCard(live)
    + settingsCard({ live, c, st, base, here, entered: result?.part === 'settings' ? entered : null, liveCatalog })
    + promptCard({ live, c, st, here, entered: result?.part === 'prompt' ? entered : null })
    + answersCard({ live, base })
    + `<form method="post" action="${here}" id="pb-test"><input type="hidden" name="action" value="test_model"></form>`
    + `<form method="post" action="${here}" id="pb-refresh"><input type="hidden" name="action" value="refresh_models"></form>`;
}

function aboutCard({ live, c, base, here }) {
  const mode = reportedSettings(live).mode;
  return card('What it is', `
    <p>@PCoinPCNBot is the official PCoin bot. It answers questions about PCoin in the Telegram group @PCoinPCNChat, in private chats with the bot, and on Discord, where its name is "PCoin Assistant".</p>
    <p class="muted">It is not <a href="${esc(base)}/pcnaibot">@PcoinAiBot</a>. That one is our paid AI assistant for every subject. What this bot may do and may never do stands under <a href="${esc(base)}/ai">All AI agents</a>.</p>
    ${agentSwitch(live, c, here)}`
    + tiles([
      ['Its answers', mode === 'live' ? '<span class="ok">live</span>' : mode === 'shadow' ? '<span class="warn">shadow</span>' : '<span class="muted">not reported</span>'],
      ['Last looked for questions', live && live.last_run ? agoEpoch(live.last_run) : '<span class="muted">not reported</span>'],
      ['Last report', live ? `<span${isQuiet(live) ? ' class="bad"' : ''}>${agoIso(live.at)}</span>` : '<span class="bad">never</span>'],
    ])
    + note(mode === 'shadow' ? 'Shadow: it only writes drafts. Nobody outside sees an answer.'
      : mode === 'live' ? 'Live: its answers go out, after the waiting time below.' : 'The bot\'s server did not say if the answers go out.'));
}

function speedCard(live) {
  const sp = live && live.speed && typeof live.speed === 'object' ? live.speed : null;
  if (!sp) {
    return `<div id="speed">${card('How fast it answers', '<p class="warn">Not reported yet.</p>'
      + note('The bot\'s server does not send times yet. They appear here after its next update.'))}</div>`;
  }
  const days = isNum(sp.days) && sp.days > 0 ? `the last ${esc(sp.days)} days` : 'the last days';
  const t = (v) => (isNum(v) ? `<b>${esc(span(v))}</b>` : '<span class="muted">(not known)</span>');
  const some = (...list) => list.some(isNum);
  const box = (title, s) => `<div class="stat-box"><div class="label">${title}</div>${!s || typeof s !== 'object'
    ? `<p class="muted" style="margin-top:8px">No times are known for ${days}.</p>`
    : `<div class="value">${isNum(s.answer_p50) ? esc(span(s.answer_p50)) : '<span class="muted">not known</span>'}</div>
      ${some(s.answer_p50, s.answer_p90) ? `<p>Half of the answers came within ${t(s.answer_p50)}, nine of ten within ${t(s.answer_p90)}.</p>`
        : '<p>How long people waited for an answer is not known.</p>'}
      ${some(s.draft_p50, s.draft_p90) ? `<p class="muted">The text itself was ready after ${t(s.draft_p50)} (half of them) and ${t(s.draft_p90)} (nine of ten). The rest is waiting time.</p>` : ''}
      <p class="muted">${isNum(s.n) ? `Measured: ${esc(s.n.toLocaleString('en-US'))} ${s.n === 1 ? 'answer' : 'answers'}.` : 'How many answers were measured is not known.'}</p>`}</div>`;
  const boxes = [box('Private chats', sp.private), box('Group and Discord', sp.group)];
  if (!sp.private && !sp.group && sp.all) boxes.push(box('All together', sp.all));
  return `<div id="speed">${card(`How fast it answers, ${days.replace(/^the /, '')}`, `<div class="stats-grid" style="grid-template-columns:repeat(auto-fit,minmax(260px,1fr))">${boxes.join('')}</div>`
    + '<p class="muted" style="margin-top:12px">From the question to the answer everybody can see. Slow answers have two reasons: the waiting time before an answer goes out, and a model that takes long. Both are set below.</p>')}</div>`;
}

function catalogOf(live, fresh) {
  const n = (list) => `${list.length} models`;
  if (fresh && Array.isArray(fresh.models) && fresh.models.length) {
    return { list: fresh.models, words: fresh.source === 'cached' ? `${n(fresh.models)}. OonaCode did not answer just now, this is the last list it gave.` : `${n(fresh.models)}, read from OonaCode just now.` };
  }
  const own = live && Array.isArray(live.available_models) ? live.available_models : [];
  return own.length ? { list: own, words: `${n(own)}, as the bot's server read them ${live.models_at ? agoIso(live.models_at) : 'some time ago'}.` }
    : { list: [], words: 'The live list could not be read.' };
}

function settingsCard({ live, c, st, base, here, entered, liveCatalog }) {
  const req = c.group_answer_config, sync = st.sync;
  const now = reportedSettings(live);
  const want = st.configPending ? req : null;                       // asked for, not confirmed: the form shows that

  let models = want && Array.isArray(want.models) ? want.models : orderedModelsOf(live);
  if (entered) {
    try { models = entered.has('models_text') ? String(entered.get('models_text')).split(/[\s,]+/).filter(Boolean) : JSON.parse(entered.get('models_json')).map(String); }
    catch { /* not a list: the one before stays */ }
  }
  const mode = entered?.get('mode') || want?.mode || now.mode || '';

  const field = (key) => {
    const f = NUMBERS[key];
    // A request that was written before a field was new does not have it.
    const asks = want && Number.isInteger(want[key]) ? want[key] : null;
    const v = asks ?? now[key] ?? f.def;
    const value = entered && entered.has(f.field) ? entered.get(f.field) : inForm(f, v);
    const range = `Standard ${inForm(f, f.def)}, allowed ${(f.lo / f.per).toLocaleString('en-US')} to ${(f.hi / f.per).toLocaleString('en-US')}.`;
    const known = key in now;
    return `<div class="xf-field"><label for="pb-${key}">${f.label}</label>
      <input id="pb-${key}" name="${f.field}" type="number" min="${f.lo / f.per}" max="${f.hi / f.per}" step="${f.per === 1 ? 1 : 'any'}" value="${esc(value)}" required>
      ${f.help ? `<small>${f.help}</small>` : ''}
      <small${known ? '' : ' class="warn"'}>Now: ${known ? esc(inWords(f, now[key])) : 'not reported yet'}${known && asks !== null && asks !== now[key] ? ` (asked for: ${esc(inWords(f, asks))})` : ''}. ${range}</small></div>`;
  };
  const grid = (...keys) => `<div class="xf-grid wide">${keys.map(field).join('')}</div>`;

  const cat = catalogOf(live, liveCatalog);
  const entries = chatEntries(cat.list);
  const testing = st.testPending ? String(c.group_answer_test.model) : '';
  const last = st.test;
  const result = (id) => (testing && testing === id ? '<span class="warn">asked for, not yet confirmed</span>'
    : last && last.model === id ? `<span class="${last.ok ? 'ok' : 'bad'}">${esc(last.text)}</span>` : '<span class="muted">not tested lately</span>');
  const picker = modelPicker({
    name: 'models_json', textName: 'models_text', title: 'Models, in the order they are asked',
    options: entries, selected: models, min: 1, max: 9,
    help: `Number 1 is asked first. The others are its fallbacks: they are asked in this order when the one before fails or is slow. ${CHAT_PRICE_HELP}`,
    table: {
      heads: ['Model', 'Price, in / out', '', 'Last test'],
      cells: (e) => [
        e.typed ? '<code data-mp-rowid></code>' : `<b>${esc(e.label)}</b>${e.label === e.id ? '' : `<br><code>${esc(e.id)}</code>`}`,
        e.price ? esc(e.price) : DASH,
        `<button type="submit" class="ghost small" form="pb-test" name="test_model" value="${esc(e.id)}" data-pb-test data-mp-rowval>Test</button>`,
        `<span class="small" data-pb-result>${result(e.id)}</span>`,
      ],
    },
  });

  const state = st.configPending ? asked('config', 'models, waiting times and limits', req)
    : sync.config_error ? msg('bad', `<b>The bot's server refused the last change:</b> ${esc(sync.config_error)}. The values below are the ones it still uses.`)
    : req && req.rev && sync.config_rev === req.rev ? msg('good', `Confirmed: the bot uses these settings since ${when(sync.config_applied_at)}.`) : '';

  return `<div id="settings">${card('Models, waiting time and limits', `${state}
    <form method="post" action="${here}" autocomplete="off" data-unsaved="the settings"${entered ? ' data-unsaved-now' : ''}>
      <input type="hidden" name="action" value="save_config">

      <section class="xf-part" id="models">
        <div class="xf-head"><h3>Models and fallbacks</h3>
          <span class="muted small">${cat.words} <button type="submit" class="ghost small" form="pb-refresh">Read the list again</button></span></div>
        ${st.refreshPending ? asked('refresh', 'a fresh list of models', c.group_answer_refresh_models) : ''}
        ${live && live.models_error ? `<p class="warn small">The bot's server could not read the list last time: ${esc(live.models_error)}</p>` : ''}
        ${models.length ? '' : '<p class="warn">The bot\'s server did not report its models. Choose at least one before you save.</p>'}
        ${picker}
        ${testing && !models.includes(testing) ? `<p class="small warn">Test of ${esc(testing)}: asked for, not yet confirmed.</p>`
          : last && !models.includes(last.model) ? `<p class="small muted">Last test of ${esc(last.model)}: ${esc(last.text)}</p>` : ''}
        <p class="muted small">"Test" sends one short question to that model with the bot's own access. It changes nothing and nobody sees it.</p>
        ${grid('second_after')}
      </section>

      <section class="xf-part" id="waiting">
        <div class="xf-head"><h3>Waiting time before an answer goes out by itself</h3><a class="small" href="${esc(base)}/approvals">Answers that wait now: Approvals</a></div>
        <p class="muted">In this time you can read a finished answer, stop it, or send it at once: on the page Approvals or in Telegram. 0 = it goes out at once.</p>
        ${grid('wait_private', 'wait_direct', 'wait_group')}
        <p><b>Doubtful answers always wait for you, whatever these numbers say.</b> Doubtful is: money, refunds, scams, a dispute, an answer the bot is not sure of, and every answer that promises "a person will look at it".</p>
        <p class="muted">An answer that went out at once comes to you in Telegram, with a button that deletes it again. Your own questions in a private chat are always answered at once.</p>
        <div class="xf-grid wide"><div class="xf-field"><label for="pb-mode">What happens with a finished answer</label>
          <select id="pb-mode" name="mode" required>${mode ? '' : '<option value="">not reported, please choose</option>'}
            <option value="live"${mode === 'live' ? ' selected' : ''}>live: it goes out</option>
            <option value="shadow"${mode === 'shadow' ? ' selected' : ''}>shadow: only a draft, nothing goes out</option></select>
          <small${now.mode ? '' : ' class="warn"'}>Now: ${now.mode || 'not reported yet'}. Standard: live.</small></div></div>
      </section>

      <section class="xf-part" id="limits">
        <div class="xf-head"><h3>Limits against spam</h3></div>
        <h4>In the group and on Discord</h4>${grid('per_user_hour', 'user_cooldown', 'per_hour')}
        <h4>In private chats</h4>${grid('private_per_user_hour', 'private_cooldown')}
        <details class="xf-more"><summary>Advanced</summary>${grid('max_per_run', 'max_age_seconds', 'max_tokens')}</details>
      </section>

      <div class="xf-bar"><button type="submit">Save models, waiting time and limits</button>
        ${UNSAVED_MARK}</div>
    </form>`)}</div>`;
}

function promptCard({ live, c, st, here, entered }) {
  const req = c.group_answer_prompt, sync = st.sync;
  const { text: saved, cut } = promptOf(live, c, st);
  const text = entered && !cut ? String(entered.get('prompt') || '') : saved;
  const state = st.promptPending ? asked('prompt', 'new instructions', req)
    : sync.prompt_error ? msg('bad', `<b>The bot's server refused the last change:</b> ${esc(sync.prompt_error)}. The text below is the one it still uses.`)
    : req && req.rev && sync.prompt_rev === req.rev ? msg('good', `Confirmed: the bot uses this text since ${when(sync.prompt_applied_at)}.`) : '';
  if (text === null) {
    return `<div id="prompt">${card('The instructions (system prompt)', state + '<p class="warn">Not reported yet. The bot\'s server did not send the text.</p>')}</div>`;
  }
  return `<div id="prompt">${card('The instructions (system prompt)', `${state}
    ${cut ? msg('bad', '<b>The server sent only a part of this text.</b> Saving is off, so that the rest cannot get lost.') : ''}
    <p>This is what the bot is told before every question: who it is, what it knows about PCoin, and what it may never say.</p>
    <p class="muted">The live numbers are not in it. The server adds them by itself to every question: price, blocks, exchange and market.</p>
    <form method="post" action="${here}" autocomplete="off" data-unsaved="the instructions"${entered ? ' data-unsaved-now' : ''}
      data-confirm="Save the new instructions? The bot uses them from its next answer on. The server keeps a copy of the old text." data-confirm-ok="Save">
      <input type="hidden" name="action" value="save_prompt">
      <div class="xf-bar" style="margin:0 0 8px" data-pb-tools hidden>
        <input type="search" data-pb-find placeholder="Find in the text" aria-label="Find in the text" style="flex:1;min-width:180px" autocomplete="off">
        <button type="button" class="ghost" data-pb-next>Find next</button>
        <button type="button" class="ghost" data-pb-copy>Copy all</button>
        <button type="button" class="ghost" data-pb-undo>Undo my changes</button></div>
      <textarea name="prompt" class="xf-text" spellcheck="false" aria-label="The instructions" data-pb-text${cut ? ' readonly' : ''}>
${esc(text)}</textarea>
      <div class="xf-bar"><button type="submit"${cut ? ' disabled' : ''}>Save the instructions</button>
        ${UNSAVED_MARK}
        <span class="muted small"><span data-pb-size>${esc(text.length.toLocaleString('en-US'))} characters</span>${
          live && live.prompt_at ? `, last changed ${when(live.prompt_at)}` : ''}${live && live.prompt_sha256 ? `, checksum <code>${esc(live.prompt_sha256)}</code>` : ''}</span></div>
    </form>`)}</div>`;
}

// What the bot did, in plain words. An action that is not in this list is shown by its name.
const DID = {
  'queued-for-approval': 'Answer written',
  'passed-to-owner': 'Passed to you: it needs a person, and the user was told so',
  held: 'Held back, not sent',
  merged: 'Answered together with a later message of the same person',
  'already-answered': 'An earlier reply had answered it already',
  superseded: 'No answer: this person was over the limit and asked something newer',
  deferred: 'Waits: this person is over the limit',
  'listing-offer-reported': 'An offer to list PCN, reported to you',
  'ignored-dm-spam': 'Advertising in a private chat, ignored',
  'removed-advert': 'Advertising, removed',
  'advert-not-removed': 'Advertising, could NOT be removed',
};
const WHERE = { private: 'private chat', group: 'group', discord: 'Discord' };

function answersCard({ live, base }) {
  const rows = live && Array.isArray(live.actions) ? live.actions.filter((a) => a && typeof a === 'object').slice(-60).reverse() : null;
  const what = (a) => {
    const name = String(a.action ?? '');
    const lines = [esc(Object.hasOwn(DID, name) ? DID[name] : name || 'not named')];
    if (isNum(a.took)) lines.push(`<span class="muted">Text ready after ${esc(span(a.took))}</span>`);
    if (a.hold) lines.push(`<span class="warn">Waits for you: ${esc(a.hold)}</span>`);
    else if (a.wait === null) lines.push('<span class="warn">Waits for you</span>');
    else if (isNum(a.wait)) lines.push(`<span class="muted">Goes out ${a.wait === 0 ? 'at once' : `by itself after ${esc(span(a.wait))}`}</span>`);
    if (a.reason) lines.push(`<span class="muted">${esc(a.reason)}</span>`);
    return `<div class="xf-words small" style="min-width:12em;max-width:22em">${lines.join('<br>')}</div>`;
  };
  const body = rows === null
    ? '<p class="warn">Not reported. The bot\'s server could not read its own record, or it sent none.</p>'
    : tbl(['When', 'Question', 'Answer', 'What happened'], rows.map((a) => [
      `<span class="small" style="white-space:nowrap">${isNum(a.at) ? agoEpoch(a.at) : DASH}</span>`,
      `<b>${esc(a.who || 'somebody')}</b>${a.where ? ` <span class="muted small">${esc(Object.hasOwn(WHERE, a.where) ? WHERE[a.where] : a.where)}</span>` : ''}<div class="xf-words">${esc(a.asked || '')}</div>`,
      a.answer ? `<div class="xf-words">${esc(a.answer)}</div><span class="muted small">${[a.model, a.confidence && `${a.confidence} confidence`].filter(Boolean).map(esc).join(', ')}</span>` : DASH,
      what(a),
    ]), 'Nothing yet.');
  return `<div id="answers" class="xf-stack">${card('The last questions and answers', body
    + `<p class="muted" style="margin-top:12px">${rows && rows.length ? 'The newest stands on top. ' : ''}What became of an answer, sent or stopped, stands under <a href="${esc(base)}/approvals">Approvals</a>.</p>`)}</div>`;
}
