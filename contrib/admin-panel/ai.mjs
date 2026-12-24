// /ai — every AI that runs by itself in this estate: what each one may do, what it may never do, and if it is on.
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
// The settings of @PCoinPCNBot were here until 2026-12-24. They are in pcoinbot.mjs now,
// on a page of their own, because the owner looked for them and did not find them.
import { esc, DASH, FORM_CSS, tbl, card, note, kv, when, agoIso, agoEpoch } from './ui.mjs';
import { findAgent, orderedModelsOf, aiPendingStatus, agentSwitch, waitingScript } from './pcoinbot.mjs';

// ── the registry ───────────────────────────────────────────────────────────
// Descriptive facts live here because they are DECISIONS, not measurements: a
// host cannot report what it is forbidden to do, only what it did. Anything a
// host can measure comes from the feed and is never duplicated here.
const REGISTRY = [
  {
    key: 'group-answer',
    name: '@PCoinPCNBot',
    page: 'pcoinbot',
    what: 'The official PCoin bot. It answers questions about PCoin in the Telegram group @PCoinPCNChat, '
        + 'in private chats with the bot, and on Discord as "PCoin Assistant".',
    host: '178.105.178.27',
    unit: 'pcoin-group-answer.timer',
    gateway: 'OonaCode',
    reads: 'new messages, as pcoin-group-watch (Telegram) and pcoin-discord-watch (Discord) wrote them down',
    may: [
      'answer a question about PCoin where it was asked',
      'write a bug or a to-do into User reports',
      'say that it does not know',
      'tell somebody in a private chat that a person has to answer',
    ],
    mayNot: [
      'state a live number from memory: rate, supply, height, balance',
      'ask for or accept a recovery phrase, for whatever reason',
      'give financial advice, or predict a price',
      'promise anything that has not shipped',
      'mute, ban, kick or pin, or say that it did',
      'print an IP, a server path, a server command, or anything that looks like a password',
    ],
    guard: 'A fixed filter, not an AI, reads every draft before it can go out. Doubtful drafts never go out '
         + 'by themselves, they wait for you: money and refunds, scams, disputes and threats, and everything '
         + 'the bot is not sure of.',
    why: 'It does not ask Telegram for new messages itself. Telegram gives each message to one program only, '
       + 'so with two of them each would see half of a conversation. pcoin-group-watch is the only one that '
       + 'asks, and the bot reads what that one wrote down.',
  },
  {
    key: 'pcnaibot',
    name: '@PcoinAiBot',
    page: 'pcnaibot',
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

// ── the page ───────────────────────────────────────────────────────────────

/** How many checks run without any AI. Counted from the jobs feed: a number typed into a page rots. */
function monitors(jobsFile) {
  let count = 0, hosts = 0;
  for (const h of Object.values(jobsFile || {})) {
    const n = ((h && h.timers) || []).filter((t) =>
      /watch|report|heartbeat|solvency|concentration|fork|seed|disk|prune/i.test((t && t.unit) || '')).length;
    count += n;
    if (n) hosts++;
  }
  return { count, hosts };
}

export function aiPage(feed, jobsFile, controls, { base = '' } = {}) {
  const to = (path) => `${esc(base)}/${path}`;
  const live = new Map(REGISTRY.map((r) => [r.key, findAgent(feed, r.key)]));
  const m = monitors(jobsFile);

  // Old links end here (/ai#ga-models, /ai#ga-prompt and so on). The browser scrolls to the link that took
  // over and :target marks it.
  const moved = `<div class="card ga-moved"><h2>Settings of @PCoinPCNBot</h2>
    <p>They have a page of their own now: <a href="${to('pcoinbot')}"><b>@PCoinPCNBot</b></a>.</p>
    <p>${[['ga-models', 'models', 'Models and fallbacks'], ['ga-settings', 'waiting', 'Waiting time and limits'],
      ['ga-prompt', 'prompt', 'Instructions (the prompt)'], ['ga-actions', 'answers', 'Last questions and answers']]
      .map(([id, part, text]) => `<a class="xchip" id="${id}" href="${to(`pcoinbot#${part}`)}">${text}</a>`).join(' ')}</p></div>`;

  const banner = '<div class="card" style="border-left:4px solid var(--green)">'
    + '<h2>No AI monitors this estate</h2>'
    + '<p>Every check that watches the chain, the rails, the pool, the wrap desk '
    + 'and the disks is <b>deterministic shell or Python on a systemd timer</b>. '
    + 'None of them calls a model. '
    + (m.count ? `There are <b>${m.count}</b> such checks on <b>${m.hosts}</b> hosts right now.`
      : 'How many there are is not known, because no host reported its jobs.')
    + ` <a href="${to('jobs')}">Scheduled jobs</a> lists every one.</p>`
    + '<p class="muted">The AI below talks to people. None of it decides whether '
    + 'anything is healthy.</p></div>';

  const HEADS = ['Agent', 'Host', 'Model & fallbacks', 'Last run', 'Drafts'];
  const rows = REGISTRY.map((r) => {
    const a = live.get(r.key);
    const models = orderedModelsOf(a);
    return [
      `<b>${r.page ? `<a href="${to(r.page)}">${esc(r.name)}</a>` : esc(r.name)}</b><br><span class="muted">${esc(r.what)}</span>`,
      esc(r.host),
      // Wide enough for one id: `code` may break anywhere, and half an id is hard to read.
      models.length ? `<div style="min-width:225px">${models.map((id) => `<code>${esc(id)}</code>`).join('<br><span class="muted">then</span> ')}</div>`
        : '<span class="muted">not reported</span>',
      a ? agoEpoch(a.last_run) : '<span class="bad">NOT REPORTING</span>',
      a && typeof a.queued === 'number'
        ? `${esc(a.queued.toLocaleString('en-US'))} written${typeof a.held === 'number' ? `<br>${esc(a.held.toLocaleString('en-US'))} held back` : ''}` : DASH,
    ].map((cell, i) => (i ? `<span class="xf-th">${esc(HEADS[i])}</span>` : '') + cell);
  });

  const cards = REGISTRY.map((r) => {
    const a = live.get(r.key);
    const list = (items, bad) => `<ul style="margin:0 0 10px 20px">${items.map((x) => `<li${bad ? ' class="bad"' : ''}>${esc(x)}</li>`).join('')}</ul>`;
    return `<div id="${r.key === 'group-answer' ? 'ga-rules' : `agent-${esc(r.key)}`}">${card(r.name,
      (r.key === 'group-answer' ? agentSwitch(a, controls, `${base}/ai`) : '')
      + (r.page ? `<p><a href="${to(r.page)}">All settings of ${esc(r.name)}</a></p>` : '')
      + kv([
        ['Host', esc(r.host)],
        ['Runs as', esc(r.unit)],
        ['Model gateway', esc(r.gateway)],
        ['Input', esc(r.reads)],
        a && a.allowlist ? ['Models it may offer', String(a.allowlist).split(/[\s,]+/).filter(Boolean).map((id) => `<code>${esc(id)}</code>`).join(', ')] : null,
        a && a.config_at ? ['Settings last changed', when(a.config_at)] : null,
      ])
      + `<p style="margin-top:14px"><b>It may:</b></p>${list(r.may)}<p><b>It may never:</b></p>${list(r.mayNot, true)}`
      + note(esc(r.guard)) + note(esc(r.why)))}</div>`;
  }).join('');

  const hosts = Object.keys(feed || {}).sort();
  const sources = hosts.length ? tbl(['Host', 'Reported', 'Agents'], hosts.map((h) => [
    esc(h),
    `${when(feed[h].at)} <span class="muted">(${agoIso(feed[h].at)})</span>`,
    esc((feed[h].agents || []).map((a) => a.key).join(', ') || 'none'),
  ])) : '<p class="bad">No host has ever posted to /ingest/ai, so everything above '
      + 'is the written registry only - what these agents are ALLOWED to do - '
      + 'with no live counters behind it.</p>';

  return `${FORM_CSS}<style>.ga-moved{border-left:4px solid var(--blue)}.ga-moved .xchip{display:inline-block;margin:0 4px 6px 0}
.ga-moved .xchip:target{background:var(--blue);border-color:var(--blue);color:#0b1220;font-weight:700}</style>`
    + waitingScript(base, aiPendingStatus(feed, controls))
    + moved
    + banner
    + `<div class="xf-stack">${card('Every AI that runs automatically', tbl(HEADS, rows))}</div>`
    + cards
    + card('Where these numbers come from', sources
        + '<p class="muted" style="margin-top:12px">Each host posts only its own entry, with its own token, exactly like the scheduled-jobs feed.</p>');
}
