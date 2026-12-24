// /ai — what the automatic AI in this estate is actually doing, plus full
// operator configuration for the PCoin group auto-reply agent (models, fallback
// priority, posting mode, rate limits, live model testing, and system prompt).
//
// THE QUESTION THIS PAGE EXISTS TO ANSWER, asked 2026-09-13: "is the admin
// automatic ai working for monitoring everything like you?"
//
// The honest answer is NO, and the page says so at the top rather than burying
// it. Every monitor in this estate is deterministic shell or Python on a systemd
// timer -- pcoin-deposit-watch, pcoin-seed-watch, pcoin-fork-watch,
// pcoin-payment-report, pcoin-solvency-watch and the rest. None of them calls a
// model. That is a design choice and worth defending: a check that asks a model
// "does this look wrong" cannot be reasoned about, cannot be proven to FIRE
// against known-bad input, and can answer differently twice on the same input.
//
// Control changes from this page are stored in controls.json (no secrets on the
// panel host) and pulled every ~15s by pcoin-approve controls on 178.105.178.27,
// which validates and applies them atomically and immediately posts a fresh
// pcoin-ai-report back to /ingest/ai.
import { esc, DASH, tbl, tiles, card, note, kv, when, agoIso, agoEpoch } from './ui.mjs';

export const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$/;

// ── the registry ───────────────────────────────────────────────────────────
// Descriptive facts live here because they are DECISIONS, not measurements: a
// host cannot report what it is forbidden to do, only what it did. Anything a
// host can measure comes from the feed and is never duplicated here.
const REGISTRY = [
  {
    key: 'group-answer',
    name: 'PCoin group answer bot',
    what: 'Answers questions asked in the public PCoin Chat group (Telegram & Discord).',
    host: '178.105.178.27',
    unit: 'pcoin-group-answer.timer',
    gateway: 'OonaCode (Anthropic-compatible)',
    reads: 'a spool written by pcoin-group-watch & pcoin-discord-watch',
    may: [
      'post one reply per question into @PCoinPCNChat (and Discord)',
      'file a bug or a to-do into /user-reports',
      'say that it does not know',
    ],
    mayNot: [
      'state a live figure from memory - rate, supply, height, balance',
      'ask for or accept a recovery phrase, under any framing',
      'give financial advice, or predict a price',
      'promise anything that has not shipped',
      'execute or claim to execute any user moderation/admin command (mute, ban, kick, pin)',
      'print an IP, a server path, a server command, or anything credential-shaped',
    ],
    guard: 'Every draft passes a deterministic output filter before it can be queued or posted. '
         + 'Drafts in high-risk categories (low confidence, scam/fraud/compromise reports, '
         + 'money/refund/overdue payout requests, hostility/legal/disputes) are HELD with --hold '
         + 'for explicit owner confirmation and never auto-published.',
    why: 'It never calls Telegram getUpdates. getUpdates is exclusive - two '
       + 'consumers each see half a conversation - so pcoin-group-watch is the '
       + 'only poller in the estate and this bot reads what that wrote.',
  },
  {
    key: 'pcnaibot',
    name: '@PcoinAiBot',
    what: 'A product, not a monitor: an AI assistant in Telegram. It answers what people write or say '
        + 'to it (one model is free, the stronger ones are paid by use), makes and changes pictures, '
        + 'and makes, changes and lengthens short videos, also from a photo. '
        + 'Paid with PCN, wPCN or Telegram Stars. It is the seventh PCN rail.',
    host: '178.105.3.51',
    unit: 'pcnaibot.service, plus pcnaibot-watch.timer and pcnaibot-heartbeat.timer',
    gateway: 'OonaCode',
    reads: 'its own users, in its own Telegram conversation',
    may: ['answer its own users on whatever they ask about',
      'charge a user for a picture or video they confirmed, and for answers of a paid model they chose'],
    mayNot: [
      'speak for PCoin, or post in the PCoin group',
      'read or write anything in the PCoin admin',
    ],
    guard: 'Out of PCoin scope by the owner\u2019s own instruction - "PcoinAiBot is '
         + 'separate ai bot, not related to pcoin itself". It is listed here '
         + 'because it runs automatically on a PCoin host and takes PCN, so a '
         + 'page called "every AI running by itself" that omitted it would be wrong.',
    why: 'Its watch and heartbeat timers are monitored like any other rail.',
  },
  {
    key: 'webai',
    name: 'webai.pc.am',
    what: 'A product: an in-browser AI assistant that takes PCN. Sixth PCN rail.',
    host: '35.239.156.16, containers webai and webai-sandbox',
    unit: 'docker - not a timer; it answers requests as they arrive',
    gateway: 'runs the Claude agent stack inside its container',
    reads: 'its own users, in the browser',
    may: ['answer its own users'],
    mayNot: ['speak for PCoin', 'touch the PCoin admin, or any PCoin wallet'],
    guard: 'No model is named anywhere in its configuration, so this page does '
         + 'not name one. A guessed model would render exactly like a measured one.',
    why: 'Its deposit rail is watched from its own host.',
  },
];

// ── shared helpers & validators ────────────────────────────────────────────
function findAgent(feed, key) {
  feed = feed || {};
  for (const h of Object.keys(feed)) {
    for (const a of (feed[h].agents || [])) {
      if (a && a.key === key) return { ...a, host: h, at: feed[h].at };
    }
  }
  return null;
}

export function orderedModelsOf(live) {
  if (!live) return [];
  if (Array.isArray(live.models) && live.models.length) {
    return live.models.map(m => String(m || '').trim()).filter(Boolean);
  }
  const out = [];
  for (const src of [live.model, live.fallback]) {
    for (const part of String(src || '').split(',')) {
      const m = part.trim();
      if (m && !out.includes(m)) out.push(m);
    }
  }
  return out;
}

function clampInt(raw, fallback, lo, hi, label) {
  const s = String(raw ?? '').trim();
  if (!s) return { ok: true, value: fallback };
  if (!/^-?\d+$/.test(s)) return { ok: false, error: `${label} must be a whole number.` };
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n < lo || n > hi) {
    return { ok: false, error: `${label} must be between ${lo} and ${hi}.` };
  }
  return { ok: true, value: n };
}

export function parseGroupAnswerConfigForm(form) {
  let rawModels = [];
  const mj = String(form.get('models_json') || '').trim();
  if (mj) {
    try {
      const parsed = JSON.parse(mj);
      if (Array.isArray(parsed)) rawModels = parsed;
    } catch {
      return { ok: false, error: 'Malformed models_json payload.' };
    }
  } else {
    // Plain HTML no-JS fallback (comma/newline separated list).
    const plain = String(form.get('models_text') || '').trim();
    if (plain) rawModels = plain.split(/[\s,]+/);
  }
  const models = [];
  for (const item of rawModels) {
    const id = String(item || '').trim();
    if (!id) continue;
    if (!MODEL_ID_RE.test(id)) {
      return { ok: false, error: `Invalid model ID: "${id.slice(0, 40)}".` };
    }
    if (!models.includes(id) && models.length < 9) models.push(id);
  }
  if (!models.length) {
    return { ok: false, error: 'Select at least one primary model.' };
  }

  const mode = String(form.get('mode') || 'shadow').trim().toLowerCase();
  if (mode !== 'live' && mode !== 'shadow') {
    return { ok: false, error: 'Posting mode must be "live" or "shadow".' };
  }

  const maxPerRun = clampInt(form.get('max_per_run'), 3, 1, 20, 'Max replies per run');
  if (!maxPerRun.ok) return maxPerRun;
  const perHour = clampInt(form.get('per_hour'), 10, 1, 100, 'Group cap per hour');
  if (!perHour.ok) return perHour;
  const perUserHour = clampInt(form.get('per_user_hour'), 2, 1, 30, 'Per-user cap per hour');
  if (!perUserHour.ok) return perUserHour;
  const cooldown = clampInt(form.get('user_cooldown'), 300, 0, 86400, 'Per-user cooldown');
  if (!cooldown.ok) return cooldown;
  const maxAgeHours = clampInt(form.get('max_age_hours'), 6, 1, 72, 'Max message age (hours)');
  if (!maxAgeHours.ok) return maxAgeHours;
  const maxTokens = clampInt(form.get('max_tokens'), 3000, 200, 16000, 'Max output tokens');
  if (!maxTokens.ok) return maxTokens;

  return {
    ok: true,
    config: {
      models,
      mode,
      max_per_run: maxPerRun.value,
      per_hour: perHour.value,
      per_user_hour: perUserHour.value,
      user_cooldown: cooldown.value,
      max_age_seconds: maxAgeHours.value * 3600,
      max_tokens: maxTokens.value,
    },
  };
}

export function parseGroupAnswerPromptForm(form) {
  let text = String(form.get('prompt') || '');
  text = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (text.trim().length < 200) {
    return { ok: false, error: 'Refusing to save a prompt shorter than 200 characters.' };
  }
  if (text.length > 450000) {
    return { ok: false, error: 'Prompt exceeds the 450,000-character limit.' };
  }
  if (text.slice(-100).includes('[TRUNCATED at ')) {
    return { ok: false, error: 'Refusing to save a truncated prompt.' };
  }
  return { ok: true, prompt: text };
}

export function aiPendingStatus(feed, controls) {
  const live = findAgent(feed, 'group-answer');
  const sync = (live && live.sync && typeof live.sync === 'object') ? live.sync : {};
  controls = controls || {};

  const wantAgent = (controls.agents || {})['group-answer'];
  const reportedEnabled = live && typeof live.disabled === 'boolean'
    ? (!live.disabled && live.timer_active !== false)
    : null;
  const wantEnabled = wantAgent && typeof wantAgent.enabled === 'boolean' ? wantAgent.enabled : null;
  const togglePending = reportedEnabled !== null && wantEnabled !== null && reportedEnabled !== wantEnabled;

  const isRecent = ts => {
    const ms = Date.parse(ts || '');
    return Number.isFinite(ms) && (Date.now() - ms) < 10 * 60 * 1000;
  };
  const stillWaiting = (reqObj, syncedVal, wantVal) => {
    if (!reqObj || !wantVal) return false;
    if (syncedVal === wantVal) return false;
    if (!reqObj.applied) return true;
    return !!(live && isRecent(reqObj.at));
  };

  const cfgReq = controls.group_answer_config;
  const configPending = stillWaiting(cfgReq, sync.config_rev, cfgReq && cfgReq.rev);

  const promptReq = controls.group_answer_prompt;
  const promptPending = stillWaiting(promptReq, sync.prompt_rev, promptReq && promptReq.rev);

  const testReq = controls.group_answer_test;
  const testPending = stillWaiting(testReq, (sync.last_test || {}).id, testReq && testReq.id);

  const refReq = controls.group_answer_refresh_models;
  const refreshPending = stillWaiting(refReq, sync.refresh_id, refReq && refReq.id);

  return {
    pending: togglePending || configPending || promptPending || testPending || refreshPending,
    togglePending,
    configPending,
    promptPending,
    testPending,
    refreshPending,
    sync,
    reported_at: live ? live.at : null,
  };
}

export function safeJsonScript(obj) {
  return JSON.stringify(obj)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026');
}

export const AI_PAGE_CSS = `<style>
.ga-nav{display:flex;flex-wrap:wrap;gap:8px;margin:0 0 14px}
.ga-nav a{padding:5px 12px;border-radius:999px;border:1px solid var(--border);font-size:12px;
text-decoration:none;color:var(--muted);background:var(--panel-2)}
.ga-nav a:hover{color:var(--text);border-color:var(--blue)}
.ga-section{border:1px solid var(--border);border-radius:10px;padding:16px;margin:14px 0;background:var(--panel-2)}
.ga-section-head{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:10px}
.ga-section-head h3{font-size:13px;text-transform:uppercase;letter-spacing:.7px;color:var(--blue);margin:0}
.model-picker{display:flex;flex-direction:column;gap:10px;margin:10px 0 14px;padding:14px;
background:#0f172a;border:1px solid var(--border);border-radius:10px}
.model-order-chips{display:flex;flex-wrap:wrap;gap:8px;margin:2px 0;min-height:32px;align-items:center}
.model-order-chip{display:inline-flex;align-items:center;gap:7px;padding:5px 11px;border-radius:999px;
background:rgba(96,165,250,.12);border:1px solid rgba(96,165,250,.38);color:var(--text);font-size:12px;font-weight:600}
.model-order-chip.primary{background:rgba(34,197,94,.14);border-color:rgba(34,197,94,.45);color:#bbf7d0}
.model-order-chip.stale{background:rgba(234,179,8,.14);border:1px dashed rgba(234,179,8,.65);color:#fde68a}
.model-order-chip .prio-num{background:var(--blue);color:#061318;border-radius:999px;padding:1px 7px;font-size:10px;font-weight:800}
.model-order-chip.primary .prio-num{background:var(--green)}
.model-order-chip.stale .prio-num{background:var(--yellow)}
.model-order-chip button{background:transparent;border:0;color:var(--muted);cursor:pointer;padding:0 3px;font-size:13px;line-height:1;font-weight:700}
.model-order-chip button:hover{color:#fff;filter:none}
.model-multiselect{width:100%;min-height:220px;padding:6px;border-radius:8px;background:#0b1220;color:var(--text);
border:1px solid var(--border);font:12px/1.45 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
.model-multiselect optgroup{font-style:normal;color:var(--blue);font-weight:700;padding:6px 4px 2px}
.model-multiselect option{padding:5px 8px;border-radius:5px;margin-bottom:2px;cursor:pointer;color:var(--text)}
.model-multiselect option:checked{background:rgba(96,165,250,.28);color:#fff;font-weight:600}
.model-picker input[type=search]{width:100%;background:#0b1220;border-radius:8px;padding:9px 12px;font-size:13px}
.model-picker-custom{display:flex;gap:8px;margin-top:2px}
.model-picker-custom input{flex:1;min-width:0;background:#0b1220}
.ga-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:12px;margin:12px 0}
.ga-field{display:flex;flex-direction:column;gap:4px}
.ga-field label{font-size:11px;text-transform:uppercase;letter-spacing:.5px;color:var(--muted);font-weight:600}
.ga-field input,.ga-field select{width:100%;background:#0b1220}
.ga-field small{font-size:11px;color:var(--muted)}
.ga-actions-bar{display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin-top:12px}
.ga-test-bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:10px;padding-top:10px;border-top:1px solid var(--border)}
.ga-test-bar input{min-width:220px;flex:1;max-width:340px;background:#0b1220}
.ga-test-result{margin-top:8px;padding:8px 12px;border-radius:6px;font-size:12px;border:1px solid var(--border);background:#0b1220}
.ga-test-result.ok-box{border-color:rgba(34,197,94,.45);color:#bbf7d0}
.ga-test-result.bad-box{border-color:rgba(239,68,68,.45);color:#fecaca}
.ga-prompt-toolbar{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:8px}
.ga-prompt-toolbar input[type=search]{flex:1;min-width:200px;background:#0b1220}
.ga-prompt-area{width:100%;min-height:420px;resize:vertical;background:#0b1220;color:var(--text);
border:1px solid var(--border);border-radius:8px;padding:12px;
font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;tab-size:2}
.ga-flash{padding:10px 14px;border-radius:8px;margin-bottom:14px;font-size:13px;border:1px solid var(--border)}
.ga-flash.ok-f{background:rgba(34,197,94,.12);border-color:rgba(34,197,94,.45);color:#bbf7d0}
.ga-flash.warn-f{background:rgba(234,179,8,.12);border-color:rgba(234,179,8,.45);color:#fef08a}
.ga-flash.bad-f{background:rgba(239,68,68,.12);border-color:rgba(239,68,68,.45);color:#fecaca}
.small{font-size:12px}
</style>`;

// ── the page ───────────────────────────────────────────────────────────────
export function aiPage(feed, jobsFile, controls, opts = {}) {
  feed = feed || {};
  controls = controls || {};
  const base = opts.base || '';
  const flash = opts.flash || null; // { kind: 'ok'|'warn'|'bad', text: '...' }

  const hosts = Object.keys(feed);
  const byKey = new Map();
  for (const h of hosts) {
    for (const a of (feed[h].agents || [])) byKey.set(a.key, { ...a, host: h, at: feed[h].at });
  }

  // How many monitors are NOT AI. Counted from the jobs feed rather than typed,
  // because a number typed into a page is a number that rots.
  let monitorCount = null, monitorHosts = 0;
  try {
    const j = jobsFile || {};
    let n = 0;
    for (const h of Object.keys(j)) {
      const timers = (j[h].timers || []).filter(t =>
        /watch|report|heartbeat|solvency|concentration|fork|seed|disk|prune/i.test(t.unit || ''));
      if (timers.length) monitorHosts++;
      n += timers.length;
    }
    monitorCount = n;
  } catch { monitorCount = null; }

  const countLine = monitorCount !== null
    ? 'There are <b>' + esc(String(monitorCount)) + '</b> such checks across <b>'
      + esc(String(monitorHosts)) + '</b> hosts right now'
    : 'The count is unavailable because the jobs feed could not be read, which is '
      + 'shown as unknown rather than as zero';

  const banner = '<div class="card" style="border-left:4px solid var(--green)">'
    + '<h2>No AI monitors this estate</h2>'
    + '<p>Every check that watches the chain, the rails, the pool, the wrap desk '
    + 'and the disks is <b>deterministic shell or Python on a systemd timer</b>. '
    + 'None of them calls a model. ' + countLine + ', and '
    + '<a href="' + esc(base) + '/jobs">Scheduled jobs</a> lists every one.</p>'
    + '<p class="muted">The AI below talks to people. None of it decides whether '
    + 'anything is healthy.</p></div>';

  const rows = REGISTRY.map(r => {
    const live = byKey.get(r.key);
    const mods = orderedModelsOf(live);
    return [
      '<b>' + esc(r.name) + '</b><br><span class="muted">' + esc(r.what) + '</span>',
      '<code>' + esc(r.host) + '</code>',
      mods.length
        ? '<code>' + esc(mods[0]) + '</code>'
          + (mods.length > 1
              ? '<br><span class="muted">fallbacks: <code>' + esc(mods.slice(1).join(', ')) + '</code></span>'
              : '')
        : (live && live.model
            ? '<code>' + esc(live.model) + '</code>'
            : '<span class="muted">not reported</span>'),
      live ? agoEpoch(live.last_run) : '<span class="bad">NOT REPORTING</span>',
      live && typeof live.answered === 'number'
        ? esc(String(live.answered)) + ' posted / ' + esc(String(live.held ?? 0)) + ' held'
        : DASH,
    ];
  });

  const wanted = (controls && controls.agents) || {};
  const pend = aiPendingStatus(feed, controls);

  const flashHtml = flash && flash.text
    ? `<div class="ga-flash ${flash.kind === 'bad' ? 'bad-f' : flash.kind === 'warn' ? 'warn-f' : 'ok-f'}">${esc(flash.text)}</div>`
    : '';

  const cards = REGISTRY.map(r => {
    const live = byKey.get(r.key) || null;
    const counters = live ? tiles([
      ['Last run', live.last_run ? agoEpoch(live.last_run) : DASH],
      ['Answers posted', typeof live.answered === 'number' ? esc(String(live.answered)) : DASH, 'green'],
      ['Queued', typeof live.queued === 'number' ? esc(String(live.queued)) : DASH],
      ['Held, not posted', typeof live.held === 'number' ? esc(String(live.held)) : DASH, 'yellow'],
      ['Messages seen', typeof live.handled === 'number' ? esc(String(live.handled)) : DASH],
      ['Posting mode', live.live === undefined ? DASH
        : (live.live ? '<span class="ok">live</span>' : '<span class="warn">shadow</span>')],
    ]) : '<p class="bad">This agent is not reporting, so none of its counters are '
       + 'shown. An agent that cannot be read is not an agent that did nothing.</p>';

    // ---- ON/OFF switch (group-answer) -----------------------------------
    const reported = live && typeof live.disabled === 'boolean'
      ? (!live.disabled && live.timer_active !== false)
      : null;
    const want = wanted[r.key] ? !!wanted[r.key].enabled : null;
    const disagree = reported !== null && want !== null && reported !== want;

    const pill = (txt, colour) =>
      `<span style="display:inline-block;padding:4px 12px;border-radius:999px;`
      + `font-weight:700;font-size:12px;letter-spacing:.5px;`
      + `background:var(--${colour});color:#0b1020">${esc(txt)}</span>`;

    let control = '';
    let groupConfigHtml = '';
    let promptSectionHtml = '';

    if (r.key === 'group-answer') {
      let statusPill, button, explain;
      if (reported === null) {
        statusPill = pill('UNKNOWN', 'yellow');
        button = '';
        explain = 'This agent is not reporting, so its real state cannot be read. '
          + 'No switch is offered rather than one that might do the opposite of what it says.';
      } else if (disagree) {
        statusPill = pill(reported ? 'RUNNING' : 'STOPPED', reported ? 'green' : 'red')
          + ' ' + pill('SYNCING (~15s)', 'yellow');
        button = '';
        explain = `You asked for it to be turned ${want ? 'ON' : 'OFF'} and it still reports `
          + `itself as ${reported ? 'RUNNING' : 'STOPPED'}. Applied by pcoin-approve every ~15s; `
          + `this page will refresh automatically once confirmed.`;
      } else {
        statusPill = pill(reported ? 'RUNNING' : 'STOPPED', reported ? 'green' : 'red');
        button = '<form method="post" style="display:inline">'
          + '<input type="hidden" name="action" value="toggle">'
          + `<input type="hidden" name="agent" value="${esc(r.key)}">`
          + `<input type="hidden" name="state" value="${reported ? 'off' : 'on'}">`
          + `<button style="background:${reported ? 'var(--red)' : 'var(--green)'};`
          + `color:#0b1020;border:0;border-radius:999px;padding:8px 20px;cursor:pointer;`
          + `font-weight:700">${reported ? 'Turn OFF' : 'Turn ON'}</button></form>`;
        explain = reported
          ? 'Enabled: reads @PCoinPCNChat & Discord spool and replies per mode & guardrails below.'
          : 'Stopped: reads nothing, calls no model, and answers nobody (flag file survives reboot).';
      }

      const timerWarn = live && live.timer_active === false
        ? ' ' + pill('SYSTEMD TIMER PAUSED', 'yellow')
        : '';

      control = '<div class="ga-nav">'
        + '<a href="#ga-models">Models &amp; Priority</a>'
        + '<a href="#ga-settings">Mode &amp; Rate Limits</a>'
        + '<a href="#ga-prompt">System Prompt</a>'
        + '<a href="#ga-rules">Safety Rules</a>'
        + '<a href="#ga-actions">Recent Activity</a>'
        + `<a href="${esc(base)}/approvals">Approval Queue &rarr;</a>`
        + `<a href="${esc(base)}/user-reports">User Reports &rarr;</a>`
        + '</div>'
        + '<div class="ga-section">'
        + '<div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap">'
        + button + statusPill + timerWarn + '</div>'
        + '<p class="muted" style="margin-top:10px">' + explain + '</p>'
        + (live && live.timer_active === false
            ? '<p class="warn small"><b>Note:</b> <code>pcoin-group-answer.timer</code> is currently stopped on <code>178.105.178.27</code> (independent of the ON/OFF flag).</p>'
            : '')
        + '</div>';

      // ---- Model Priority Picker + Auto-Reply Settings ------------------
      const sync = (live && live.sync && typeof live.sync === 'object') ? live.sync : {};
      const liveModels = orderedModelsOf(live);
      const pendingCfg = pend.configPending ? controls.group_answer_config : null;
      const shownModels = (pendingCfg && Array.isArray(pendingCfg.models) && pendingCfg.models.length)
        ? pendingCfg.models
        : (liveModels.length ? liveModels : ['mimo-v2.6-flash']);

      const liveSet = (live && live.settings && typeof live.settings === 'object') ? live.settings : {};
      const effSet = pendingCfg ? {
        mode: pendingCfg.mode,
        max_per_run: pendingCfg.max_per_run,
        per_hour: pendingCfg.per_hour,
        per_user_hour: pendingCfg.per_user_hour,
        user_cooldown: pendingCfg.user_cooldown,
        max_age_seconds: pendingCfg.max_age_seconds,
        max_tokens: pendingCfg.max_tokens,
      } : {
        mode: liveSet.mode || (live && live.live ? 'live' : 'shadow'),
        max_per_run: liveSet.max_per_run ?? 3,
        per_hour: liveSet.per_hour ?? 10,
        per_user_hour: liveSet.per_user_hour ?? 2,
        user_cooldown: liveSet.user_cooldown ?? 300,
        max_age_seconds: liveSet.max_age_seconds ?? 21600,
        max_tokens: liveSet.max_tokens ?? 3000,
      };
      const maxAgeHours = Math.max(1, Math.round(Number(effSet.max_age_seconds || 21600) / 3600));

      const freshCat = opts.liveCatalog && Array.isArray(opts.liveCatalog.models) && opts.liveCatalog.models.length
        ? opts.liveCatalog : null;
      const catalog = freshCat
        ? freshCat.models
        : ((live && Array.isArray(live.available_models) && live.available_models.length)
            ? live.available_models
            : []);
      const catalogSource = freshCat
        ? `Live OonaCode API (${freshCat.models.length} chat/text models · fetched fresh on load)`
        : (catalog.length
            ? `OonaCode API via 178.105.178.27 (${catalog.length} chat/text models`
              + (live && live.models_at ? `, fetched ${agoIso(live.models_at)}` : '') + ')'
            : 'No models returned by OonaCode API yet — click Refresh live models');

      const syncBannerParts = [];
      if (pend.configPending) syncBannerParts.push('Model & settings update queued \u2014 applying on 178.105.178.27 within ~15s\u2026');
      if (pend.refreshPending) syncBannerParts.push('Refreshing live OonaCode model catalog on 178.105.178.27 (~15s)\u2026');
      if (pend.testPending) syncBannerParts.push(`Testing model "${esc((controls.group_answer_test || {}).model || '')}" live on 178.105.178.27 (~15s)\u2026`);
      const syncBanner = syncBannerParts.length
        ? `<div class="ga-flash warn-f">${syncBannerParts.join('<br>')} <span class="muted">(auto-refreshing)</span></div>`
        : (sync.config_error
            ? `<div class="ga-flash bad-f">Last config update refused on host: ${esc(sync.config_error)}</div>`
            : '');

      const lt = sync.last_test && typeof sync.last_test === 'object' ? sync.last_test : null;
      const testResultHtml = lt
        ? `<div class="ga-test-result ${lt.ok ? 'ok-box' : 'bad-box'}">`
          + `<b>Last live test (${esc(lt.model || '?')}):</b> `
          + (lt.ok
              ? `OK \u00B7 HTTP ${esc(String(lt.status || 200))} \u00B7 ${esc(String(lt.latency_ms ?? '?'))} ms \u00B7 reply: <code>${esc(lt.reply || '')}</code>`
              : `FAILED \u00B7 ${esc(lt.error || 'unknown error')} (${esc(String(lt.latency_ms ?? '?'))} ms)`)
          + (lt.at ? ` <span class="muted">(${agoIso(lt.at)})</span>` : '')
          + '</div>'
        : '';

      const pickerState = {
        catalog,
        selected: shownModels,
        pending: pend.pending,
        statusUrl: `${base}/ai/status`,
      };

      groupConfigHtml = `
        <div class="ga-section" id="ga-models">
          <div class="ga-section-head">
            <h3>Auto-Reply Models &amp; Fallback Priority</h3>
            <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
              <span class="muted small">${esc(catalogSource)}</span>
              <form method="post" style="display:inline">
                <input type="hidden" name="action" value="refresh_models">
                <button type="submit" class="ghost small" style="padding:5px 11px">\u21BB Refresh live models</button>
              </form>
            </div>
          </div>
          ${syncBanner}
          ${live && live.models_error ? `<p class="warn small">Catalog refresh warning: ${esc(live.models_error)}</p>` : ''}

          <form method="post" id="ga-config-form">
            <input type="hidden" name="action" value="save_config">
            <input type="hidden" name="models_json" id="ga-models-json" value="${esc(JSON.stringify(shownModels))}">

            <div class="model-picker">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
                <strong>Auto-reply models priority</strong>
                <span id="ga-model-count" class="muted small"></span>
              </div>
              <div id="ga-model-chips" class="model-order-chips" aria-label="Auto-reply model execution order"></div>
              <input type="search" id="ga-model-search" placeholder="Search models: id, name, provider\u2026" autocomplete="off">
              <select id="ga-model-select" multiple size="8" class="model-multiselect"></select>
              <div class="model-picker-custom">
                <input id="ga-model-custom" type="text" placeholder="Add custom model ID\u2026">
                <button type="button" id="ga-model-add" class="ghost" style="padding:6px 14px">Add</button>
              </div>
              <div id="ga-model-status" class="muted small"></div>
              <small class="muted">#1 is Primary. Subsequent models are tried in order if the primary fails or is rate-limited. Click any model in the list to add or remove it. Use \u2190 \u2192 to change priority.</small>
              <noscript>
                <label class="small muted">Ordered models (comma-separated, primary first):
                  <input type="text" name="models_text" value="${esc(shownModels.join(', '))}" style="width:100%;margin-top:4px">
                </label>
              </noscript>
            </div>

            <div id="ga-settings" style="margin-top:16px">
              <h3 style="font-size:13px;text-transform:uppercase;letter-spacing:.7px;color:var(--blue);margin:0 0 8px">Behaviour &amp; Rate Limits</h3>
              <div class="ga-grid">
                <div class="ga-field">
                  <label for="ga-mode">Posting mode</label>
                  <select id="ga-mode" name="mode">
                    <option value="live"${effSet.mode === 'live' ? ' selected' : ''}>live \u2014 reply via approval gate</option>
                    <option value="shadow"${effSet.mode !== 'live' ? ' selected' : ''}>shadow \u2014 draft &amp; log only (post nothing)</option>
                  </select>
                  <small>Shadow drafts to User Reports without posting.</small>
                </div>
                <div class="ga-field">
                  <label for="ga-max-run">Max replies / run</label>
                  <input id="ga-max-run" name="max_per_run" type="number" min="1" max="20" value="${esc(String(effSet.max_per_run))}">
                  <small>Per 2-minute pass (default 3)</small>
                </div>
                <div class="ga-field">
                  <label for="ga-per-hour">Group cap / hour</label>
                  <input id="ga-per-hour" name="per_hour" type="number" min="1" max="100" value="${esc(String(effSet.per_hour))}">
                  <small>Whole group sliding hour (default 10)</small>
                </div>
                <div class="ga-field">
                  <label for="ga-per-user">Per-user cap / hour</label>
                  <input id="ga-per-user" name="per_user_hour" type="number" min="1" max="30" value="${esc(String(effSet.per_user_hour))}">
                  <small>Max replies to same user/hr (default 2)</small>
                </div>
                <div class="ga-field">
                  <label for="ga-cooldown">Per-user cooldown (s)</label>
                  <input id="ga-cooldown" name="user_cooldown" type="number" min="0" max="86400" value="${esc(String(effSet.user_cooldown))}">
                  <small>Seconds between replies to same user (default 300)</small>
                </div>
                <div class="ga-field">
                  <label for="ga-max-age">Ignore msgs older than (h)</label>
                  <input id="ga-max-age" name="max_age_hours" type="number" min="1" max="72" value="${esc(String(maxAgeHours))}">
                  <small>Hours before spool message expires (default 6)</small>
                </div>
                <div class="ga-field">
                  <label for="ga-max-tokens">Max output tokens</label>
                  <input id="ga-max-tokens" name="max_tokens" type="number" min="200" max="16000" value="${esc(String(effSet.max_tokens))}">
                  <small>Reasoning + JSON output budget (default 3000)</small>
                </div>
              </div>
            </div>

            <div class="ga-actions-bar">
              <button type="submit">Save Models &amp; Auto-Reply Settings</button>
              <span id="ga-config-dirty" class="warn small" style="display:none">Unsaved model order changes</span>
              <span class="muted small">Writes non-secret settings to <code>/etc/pcoin/group-answer.conf</code> via pcoin-approve (~15s); API key never leaves <code>178.105.178.27</code>.</span>
            </div>
          </form>

          <form method="post" class="ga-test-bar">
            <input type="hidden" name="action" value="test_model">
            <label for="ga-test-model" class="small muted" style="font-weight:600">Live test a model:</label>
            <input id="ga-test-model" name="test_model" type="text" value="${esc(shownModels[0] || '')}" placeholder="model id (e.g. gpt-6.2-sol)">
            <button type="submit" class="ghost">Test model live</button>
            <span class="muted small">Sends one tiny probe via <code>group-answer</code>\u2019s real OonaCode API key to verify it answers (not HTTP 400).</span>
          </form>
          ${testResultHtml}
        </div>
        <script type="application/json" id="ga-picker-data">${safeJsonScript(pickerState)}</script>
        <script src="${esc(base)}/ai-ui.js" defer></script>
      `;

      // ---- Full System Prompt Editor ------------------------------------
      const pendingPrompt = pend.promptPending ? controls.group_answer_prompt : null;
      const promptText = pendingPrompt && typeof pendingPrompt.prompt === 'string'
        ? pendingPrompt.prompt
        : (live && typeof live.prompt === 'string' ? live.prompt : null);
      const isTruncated = !!(live && live.prompt_truncated && !pendingPrompt);

      const promptSyncBanner = pend.promptPending
        ? '<div class="ga-flash warn-f">Prompt update queued \u2014 applying to <code>/opt/pcoin-answer/prompt.md</code> on 178.105.178.27 within ~15s\u2026</div>'
        : (sync.prompt_error
            ? `<div class="ga-flash bad-f">Last prompt update refused on host: ${esc(sync.prompt_error)}</div>`
            : '');

      if (promptText !== null) {
        promptSectionHtml = `
          <div class="ga-section" id="ga-prompt">
            <div class="ga-section-head">
              <h3>System Prompt (<code>/opt/pcoin-answer/prompt.md</code>)</h3>
              <span id="ga-prompt-meta" class="muted small">${esc(promptText.length.toLocaleString())} chars${live && live.prompt_at ? ' \u00B7 last changed ' + esc(when(live.prompt_at)) : ''}</span>
            </div>
            ${promptSyncBanner}
            ${isTruncated
              ? '<div class="ga-flash bad-f">Prompt was reported truncated; saving is disabled until the full file is reported so nothing can be lost.</div>'
              : ''}
            <p class="muted small" style="margin-bottom:10px">Live chain, exchange, market, and price facts from <code>pcoin-facts</code> are appended automatically below this prompt on every run. Every save creates a timestamped backup (<code>prompt.md.bak-admin-*</code>) before replacing atomically.</p>
            <form method="post" id="ga-prompt-form">
              <input type="hidden" name="action" value="save_prompt">
              <div class="ga-prompt-toolbar">
                <input type="search" id="ga-prompt-search" placeholder="Search inside prompt\u2026" autocomplete="off">
                <button type="button" id="ga-prompt-find" class="ghost small">Find next</button>
                <button type="button" id="ga-prompt-copy" class="ghost small">Copy prompt</button>
                <button type="button" id="ga-prompt-reset" class="ghost small">Reset edits</button>
              </div>
              <textarea id="ga-prompt-textarea" name="prompt" class="ga-prompt-area" spellcheck="false">${esc(promptText)}</textarea>
              <div class="ga-actions-bar">
                <button type="submit"${isTruncated ? ' disabled' : ''} data-confirm="Save updated system prompt to /opt/pcoin-answer/prompt.md? A timestamped backup will be created first.">Save System Prompt</button>
                <span class="muted small">${live && live.prompt_sha256 ? 'Live SHA-256: <code>' + esc(live.prompt_sha256) + '</code> \u00B7 ' : ''}Takes effect on the very next auto-reply pass (no restart needed).</span>
              </div>
            </form>
          </div>`;
      } else {
        promptSectionHtml = `<div class="ga-section" id="ga-prompt"><h3>System Prompt</h3>${note('This agent has not reported its prompt yet.')}</div>`;
      }
    }

    // ---- what it actually did ------------------------------------------
    const acts = (live && Array.isArray(live.actions)) ? live.actions.slice().reverse() : null;
    const actionBlock = acts === null
      ? note('This agent reports no action log. That is not the same as having done '
           + 'nothing &mdash; it means the log could not be read.')
      : acts.length === 0
        ? note('No actions recorded yet.')
        : tbl(['When', 'What it did', 'Who asked', 'They said', 'What it drafted', 'Model'],
            acts.slice(0, 60).map(a => [
              a.at ? agoEpoch(a.at) : DASH,
              a.action === 'queued-for-approval'
                ? '<span class="ok">queued for approval</span>'
                  + (a.hold ? '<br><span class="warn small">HOLD: ' + esc(String(a.hold)) + '</span>' : '')
                : a.action === 'held'
                  ? '<span style="color:var(--yellow)">HELD &mdash; not queued</span>'
                    + (a.reason ? '<br><span class="muted">' + esc(a.reason) + '</span>' : '')
                  : esc(String(a.action || ''))
                    + (a.reason ? '<br><span class="muted small">' + esc(String(a.reason)) + '</span>' : ''),
              esc(String(a.who || '')),
              '<div style="max-width:22em;white-space:pre-wrap">' + esc(String(a.asked || '')) + '</div>',
              '<div style="max-width:26em;white-space:pre-wrap">' + esc(String(a.answer || '')) + '</div>',
              esc(String(a.model || '')) + (a.confidence ? '<br><span class="muted">'
                + esc(String(a.confidence)) + ' confidence</span>' : ''),
            ]));

    // ---- non-group-answer prompt viewer ---------------------------------
    const fallbackPromptBlock = r.key === 'group-answer'
      ? promptSectionHtml
      : ((live && live.prompt)
          ? '<h3 style="margin-top:16px">The prompt it works from</h3>'
            + '<details style="margin-top:10px"><summary style="cursor:pointer;color:var(--blue)">'
            + `Show the full prompt this agent works from (${esc(String(live.prompt.length))} `
            + 'characters' + (live.prompt_at ? ', last changed ' + when(live.prompt_at) : '')
            + ')</summary>'
            + '<pre style="white-space:pre-wrap;background:var(--panel-2);padding:12px;'
            + 'border-radius:4px;margin-top:8px;max-height:34em;overflow:auto;font-size:12px">'
            + esc(live.prompt) + '</pre></details>'
          : '');

    const mods = orderedModelsOf(live);
    const rulesSection = `
      <details id="${r.key === 'group-answer' ? 'ga-rules' : ''}" style="margin-top:14px" ${r.key === 'group-answer' ? '' : 'open'}>
        <summary style="cursor:pointer;color:var(--blue);font-weight:600;padding:6px 0">
          ${r.key === 'group-answer' ? '\u25B8 Safety rules, guardrails &amp; agent details' : 'Details &amp; boundaries'}
        </summary>
        <div style="margin-top:10px">
          ${kv([
            ['What it is', esc(r.what)],
            ['Host', '<code>' + esc(r.host) + '</code>'],
            ['Runs as', '<code>' + esc(r.unit) + '</code>'],
            ['Model gateway', esc(r.gateway)],
            ['Input', esc(r.reads)],
            mods.length
              ? ['Model chain (live)', mods.map((m, idx) =>
                  `<code>#${idx + 1} ${esc(m)}</code>`).join(' &rarr; ')]
              : (live && live.model
                  ? ['Model in use', '<code>' + esc(live.model) + '</code>']
                  : null),
            live && live.allowlist ? ['Models it may offer', '<code>' + esc(live.allowlist) + '</code>'] : null,
            live && live.config_at ? ['Config last changed', when(live.config_at)] : null,
          ])}
          <p style="margin-top:10px"><b>It may:</b></p><ul>${r.may.map(x => '<li>' + esc(x) + '</li>').join('')}</ul>
          <p style="margin-top:8px"><b>It may never:</b></p><ul>${r.mayNot.map(x => '<li class="bad">' + esc(x) + '</li>').join('')}</ul>
          ${note(esc(r.guard))}${note(esc(r.why))}
        </div>
      </details>`;

    return card(r.name,
      control
      + counters
      + groupConfigHtml
      + fallbackPromptBlock
      + rulesSection
      + `<h3 id="${r.key === 'group-answer' ? 'ga-actions' : ''}" style="margin-top:16px">What it actually did</h3>`
      + actionBlock);
  }).join('');

  const feedTable = hosts.length ? tbl(
    ['Host', 'Reported', 'Agents'],
    hosts.sort().map(h => [
      '<code>' + esc(h) + '</code>',
      when(feed[h].at) + ' <span class="muted">(' + agoIso(feed[h].at) + ')</span>',
      esc((feed[h].agents || []).map(a => a.key).join(', ') || 'none'),
    ]))
    : '<p class="bad">No host has ever posted to /ingest/ai, so everything above '
      + 'is the written registry only - what these agents are ALLOWED to do - '
      + 'with no live counters behind it.</p>';

  return AI_PAGE_CSS
    + '<h1>AI &amp; Auto-reply settings</h1>'
    + '<p class="muted">Configure the PCoin group auto-reply agent (models, fallback priority, rate limits, system prompt) and inspect every automatic AI in the estate.</p>'
    + flashHtml
    + banner
    + card('Every AI that runs automatically',
        tbl(['Agent', 'Host', 'Model &amp; fallbacks', 'Last run', 'Answers'], rows))
    + cards
    + card('Where these numbers come from', feedTable
        + note('Each host posts only its own entry, with its own token, exactly like '
             + 'the scheduled-jobs feed. Config and prompt edits are saved as control requests '
             + 'and pulled by 178.105.178.27 every ~15 seconds.'));
}
