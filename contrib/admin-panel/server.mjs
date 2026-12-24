// The unified PCoin admin.
//
// WHAT THIS IS FOR. PCoin's own operational surface is spread across panels
// on two hosts — market.pc.am/admin, explorer.pc.am/admin
// and wpcnpay.pc.am/admin — plus control that has no panel at all: the price
// oracle (an admin token, no page), the wrap desk (CLI only), the keeper (systemd
// environment), and the Telegram bot. This gathers the SEEING of all of it into
// one page.
//
// IT IS READ-ONLY ACROSS SERVICES, DELIBERATELY. The existing panels keep their
// own authentication and keep doing the acting. That is not timidity: one panel
// with full control over the market, the wrap desk, the oracle and the rails
// means one stolen session loses all four at once, and two-factor authentication
// protects the login, not the session that follows it. Unify the reading, leave
// the writing distributed. The only things this panel owns outright are its own
// task list and its own release-scan view — neither of which can move money.
//
// PancakeSwap is absent and always will be: it needs a private key, and that key
// belongs in the owner's wallet, not in a web service.
import { createServer } from 'node:http';
import { readFileSync, writeFileSync, existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  loadCredential, saveCredential, checkPassword, checkTotp, totpRequired, makeCodeGate,
  newTotpSecret,
  newSession, checkSession, dropSession, dropAllSessions, SESSION_SECONDS,
  throttleMs, noteFailure, clearFailures,
} from './auth.mjs';
import { execFile, execFileSync } from 'node:child_process';
import { collect, upstreamCreds, upstreamGet } from './services.mjs';
import { detailFor } from './detail.mjs';
import { telegramPage } from './telegram.mjs';
import { jobsPage, loadJobs, EXPECTED } from './jobs.mjs';
import { overviewPage } from './overview.mjs';
import { dependenciesPage, loadDependencies } from './dependencies.mjs';
import { reserveMovesPage, reserveMovesAction } from './reserve-moves.mjs';
import { pcnaibotPage, pcnaibotAction, PCNAIBOT_SECTIONS, fetchLiveOonaChatModels } from './pcnaibot.mjs';
import {
  aiPage, aiPendingStatus, parseGroupAnswerConfigForm,
  parseGroupAnswerPromptForm, MODEL_ID_RE,
} from './ai.mjs';
import { exchangesPage } from './exchanges.mjs';
import { approvalsPage } from './approvals.mjs';
import { wrapdeskPage, wrapdeskState, wrapdeskWork, wrapReqNoFn, markReleased, sendWrap, refundWrap, CLOSED_FILE } from './wrapdesk.mjs';
import { announceFeed, markAnnounced, BACKLOG_LOUD_AT } from './wrapdesk-announce.mjs';
import { keeperPage, keeperData, validate as keeperValidate, writeTuning } from './keeper.mjs';
import { minersPage, minersData } from './miners.mjs';
import { pricingPage, pricingData } from './pricing.mjs';
import { pcnIndexPage, pcnIndexData } from './pcn-index.mjs';
import { readPrice } from './price-feed.mjs';
import { vaultPage } from './vault.mjs';
import { sendPage, sendAction, readLog, hotBalance } from './send.mjs';
import { transferRoute } from './transfer.mjs';
import { exchangeSection, exchangeCall } from './exchange.mjs';
import { needsYou, needsYouCard } from './needs-you.mjs';
import { programsPage, programsData, programsAction } from './programs.mjs';
import { reportsPage, loadReports, saveReports, answeredReplies } from './reports.mjs';
import { contactsPage, loadContacts, saveContacts, mergeContacts, applyContactAction } from './contacts.mjs';
import { cachedVerdicts, verdictCell, vtKey } from './virustotal.mjs';
import { CONFIRM_CSS, CONFIRM_JS } from './confirm-modal.mjs';

const PORT   = Number(process.env.ADMIN_PORT || 8795);
const PREFIX = (process.env.ADMIN_PREFIX || '').replace(/^\/*|\/*$/g, '');
const DATA   = process.env.ADMIN_DATA || '/opt/pcoin-admin/data';
// ADMIN_ROOT=1: the panel owns its whole hostname (admin.pc.am, since
// 2026-09-24) and answers at /. That is only safe because the hostname is
// locked to the owner's addresses -- in Caddy AND below in allowedClient() --
// so the unguessable path is no longer what keeps scanners away.
const ROOT   = process.env.ADMIN_ROOT === '1';

if (!PREFIX && !ROOT) {
  console.error('ADMIN_PREFIX is not set. Refusing to start: without it every route ' +
                'would answer at /, which is exactly what the unguessable path exists to avoid. ' +
                'Set ADMIN_ROOT=1 only for a hostname that is IP-locked to the owner.');
  process.exit(2);
}
mkdirSync(DATA, { recursive: true });

const BASE = ROOT ? '' : '/' + PREFIX;
// A cookie with an empty Path is scoped to the directory of the page that set
// it, i.e. it would silently stop being sent to every other page.
const COOKIE_PATH = BASE || '/';
const HOSTLABEL = process.env.ADMIN_HOSTLABEL || (ROOT ? 'admin.pc.am' : 'explorer.pc.am');

// \u2500\u2500 who may reach this panel at all \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500
// Owner, 2026-09-24: "only my ip addresses should have access to that page".
// The list is /opt/pcoin-admin/allowed-ips.json, managed with
// `pcoin-admin-allow` (which also rewrites Caddy's copy -- the two are checked
// independently, so a mistake in one is still stopped by the other).
//
// The client address is X-Forwarded-For ONLY when the TCP peer is loopback,
// i.e. Caddy, which sets it from CF-Connecting-IP -- a header Cloudflare
// overwrites and a client cannot choose. From any other peer the header is
// ignored. An unreadable list refuses everyone: a broken lock stays locked.
// /ingest/ is exempt: hosts post their reports with a bearer token from
// server addresses, and those were never going to be on this list.
const ALLOW_FILE = process.env.ADMIN_ALLOW_FILE || '/opt/pcoin-admin/allowed-ips.json';
let allowCache = { at: 0, set: null };
function allowedSet() {
  if (Date.now() - allowCache.at < 10_000) return allowCache.set;
  let set = null;
  try {
    const j = JSON.parse(readFileSync(ALLOW_FILE, 'utf8'));
    const ips = (Array.isArray(j.ips) ? j.ips : []).map(x => String((x && x.ip) || '').trim()).filter(Boolean);
    set = new Set(ips);
  } catch (e) {
    console.error('[pcoin-admin] allow-list unreadable, refusing every remote client:', e.message);
    set = null;
  }
  allowCache = { at: Date.now(), set };
  return set;
}
const isLoopback = a => a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
function clientOf(req) {
  const peer = req.socket.remoteAddress || '';
  const fwd = isLoopback(peer) ? (req.headers['x-forwarded-for'] || '').split(',')[0].trim() : '';
  return { ip: fwd || peer || 'unknown', direct: !fwd && isLoopback(peer) };
}
function allowedClient(c) {
  if (c.direct) return true;                       // a tool on this box, not the internet
  const set = allowedSet();
  return !!set && set.has(c.ip.replace(/^::ffff:/, ''));
}
const esc = s => String(s ?? '').replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ── a button here may only be pressed from here ────────────────────────────
// The session cookie is SameSite=Strict, but to a browser every *.pc.am is the
// SAME SITE: a page on any other pc.am hostname could submit a form to this panel
// and the cookie would travel with it. Browsers say where a request came from in
// Sec-Fetch-Site, which a page cannot set. An old browser that does not send it is
// judged by Origin -- "null" there is normal, because this panel's own pages carry
// referrer-policy: no-referrer -- and a tool on this machine sends neither.
function fromAnotherSite(req) {
  const site = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (site) return site !== 'same-origin' && site !== 'none';
  const origin = String(req.headers.origin || '');
  if (!origin || origin === 'null') return false;
  try { return new URL(origin).host !== String(req.headers.host || ''); } catch { return true; }
}

// ── the owner's authenticator code ─────────────────────────────────────────
// One gate for the whole panel (auth.mjs, makeCodeGate). codeFor() gives a page
// its checker: (code) => { ok, state, why }.
const NOTIFY = process.env.PCOIN_NOTIFY || '/usr/local/bin/pcoin-notify';
// Never awaited: a slow or dead Telegram must not hold up a page.
function alertOps(subject, body) {
  execFile(NOTIFY, [subject, body], { timeout: 60_000 }, (e, _out, err) => {
    if (e) console.error('[pcoin-admin] alert not delivered:', subject, '--', String(err || e.message).trim().slice(0, 200));
  });
}
const useCode = makeCodeGate();
const codeFor = (ip, where) => (code) => {
  const cred = loadCredential();
  const r = useCode(code, totpRequired(cred) ? cred.totp : null);
  if (!r.ok && r.state !== 'missing') console.error(`[pcoin-admin] code refused (${r.state}) on "${where}" from ${ip}`);
  if (r.justLocked) {
    alertOps('\u{1F534} PCoin admin: 5 wrong authenticator codes',
      `Somebody entered five wrong codes within 15 minutes. The last one was on "${where}", from ${ip}, `
      + `${new Date().toISOString().slice(11, 16)} UTC. No code is accepted for the next 15 minutes, so nothing can be sent or changed.\n`
      + 'What to do: if this was you, wait 15 minutes. If it was not, somebody has your password: open admin.pc.am, '
      + 'Security, press "Sign out everywhere", then change the password on the server (setup.mjs).');
  }
  return r;
};

// ── tasks: the one thing this panel owns ───────────────────────────────────
// Open work has been living in chat replies, which means it is lost the moment a
// session ends. A file the panel reads and writes makes it outlast the session.
// Pending 2FA secrets: in memory only, one per session, never written to disk
// until a code confirms the authenticator holds it.
const pendingTotp = new Map();
// Half-finished logins: password accepted, code still owed. Random, in memory,
// single-use, 5 minutes. Not a session -- it buys one thing, the code prompt.
const pendingLogin = new Map();

// The ingest tokens. NOT the login: a token can file a report in the panel's own
// data directory (its own host's jobs, or what INGEST_MAY below names for it), and
// the approval gate's token also gets back the decisions made here. A stolen one
// writes nonsense onto a page; it cannot reach a service, a wallet or a session.
const INGEST = process.env.ADMIN_INGEST || '/opt/pcoin-admin/ingest.json';
const ingestTokens = () => {
  try { return JSON.parse(readFileSync(INGEST, 'utf8')).tokens || {}; }
  catch { return {}; }
};
// Compared in constant time, and only against tokens of the same length, so the
// comparison itself cannot be used to learn one.
const ingestWho = tok => {
  if (!tok || tok.length < 24) return null;
  const buf = Buffer.from(tok);
  for (const [who, want] of Object.entries(ingestTokens())) {
    const w = Buffer.from(String(want));
    if (w.length === buf.length && timingSafeEqual(w, buf)) return who;
  }
  return null;
};
// A TOKEN IS NAMED AFTER THE HOST THAT HOLDS IT, AND SPEAKS FOR THAT HOST ONLY.
// Until 2026-12-22 any token could do all of it: read the queued answer-bot prompt,
// mark the owner's "cancel this post" as already handled so that the post went out
// anyway, or file another host's report. These are the tokens of nine machines,
// some shared with other projects; one taken over must not reach the rest.
// GATE is the host that runs the approval gate and the answer bot.
const GATE = process.env.ADMIN_GATE_HOST || '178.105.178.27';
const INGEST_MAY = {
  approvals: [GATE],
  controls: [GATE],
  reports: ['group-bot'],
  contacts: ['35.239.156.16'],
  jobs: null,                 // any host, but only its own entry (checked below)
  ai: null,
};

// Bodies are capped. An ingest route that will read whatever it is sent is a way
// to fill the disk of the host the panel runs on.
const readJson = (req, limit = 512 * 1024) => new Promise((resolve, reject) => {
  let n = 0; const chunks = [];
  req.on('data', c => {
    n += c.length;
    if (n > limit) { reject(new Error('body too large')); req.destroy(); return; }
    chunks.push(c);
  });
  req.on('end', () => {
    try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
    catch (e) { reject(e); }
  });
  req.on('error', reject);
});

const JOBS = `${DATA}/jobs.json`;
const CH10 = String.fromCharCode(10);
const AI = `${DATA}/ai.json`;
const EXCH = `${DATA}/exchanges.json`;
const APPR = `${DATA}/approvals.json`;
const CTRL = `${DATA}/controls.json`;
const loadJobsFile = () => { try { return JSON.parse(readFileSync(JOBS, 'utf8')); } catch { return {}; } };
// Unreadable and empty collapse to the same object here ONLY because aiPage
// renders a host that never reported as NOT REPORTING rather than as zero.
// If that ever stops being true, this has to distinguish them.
const loadAiFile = () => { try { return JSON.parse(readFileSync(AI, 'utf8')); } catch { return {}; } };
// Returns null, not {}, when it cannot be read: the exchanges page must show
// an error there rather than an empty history. 'No conversations happened' and
// 'I could not read the record' are very different things to tell someone whose
// only copy of that correspondence is this file.
const loadExchanges = () => { try { return JSON.parse(readFileSync(EXCH, 'utf8')); } catch { return null; } };
const loadApprovals = () => { try { return JSON.parse(readFileSync(APPR, 'utf8')); } catch { return {}; } };
// Controls are INTENTS, not state. `decisions` are approvals recorded here and
// not yet applied by the gate; `agents` is the desired on/off of each AI. The
// gate is the only thing that turns an intent into an effect, and it
// acknowledges what it applied -- so this file can never disagree with reality
// for longer than one tick.
const loadControls = () => { try { return JSON.parse(readFileSync(CTRL, 'utf8')); } catch { return { decisions: [], agents: {} }; } };
const saveControls = c => writeFileSync(CTRL, JSON.stringify(c, null, 2));

const TASKS = `${DATA}/tasks.json`;
const loadTasks = () => { try { return JSON.parse(readFileSync(TASKS, 'utf8')); } catch { return []; } };
const saveTasks = t => writeFileSync(TASKS, JSON.stringify(t, null, 2));

// ── release scans ──────────────────────────────────────────────────────────
// The published checksum list is the source of truth for what we ship. The panel
// fetches it, and links each artifact to its VirusTotal report so a malware claim
// can be checked in one click instead of argued about.
//
// Cached for an hour: these change at release time, not continuously, and a
// dashboard that refetches an external list on every page load is a way to get
// rate-limited at the worst moment.
let scanCache = { at: 0, rows: [] };
async function releaseScans() {
  if (Date.now() - scanCache.at < 3600e3 && scanCache.rows.length) return scanCache.rows;
  const rows = [];
  try {
    const txt = await (await fetch('https://pc.am/dl/SHA256SUMS.txt',
      { signal: AbortSignal.timeout(20000) })).text();
    let tag = '';
    for (const line of txt.split('\n')) {
      const t = line.match(/^#\s*from release\s+(\S+)/);
      if (t) { tag = t[1]; continue; }
      const m = line.match(/^([0-9a-f]{64})\s+(\S+)\s*$/);
      if (m) rows.push({ sha: m[1], file: m[2], tag });
    }
    scanCache = { at: Date.now(), rows };
  } catch (e) {
    // An unreadable list is not an empty list. Keep the last good copy and say so.
    return scanCache.rows.length ? scanCache.rows : [{ error: e.message }];
  }
  return rows;
}

// ── pages ──────────────────────────────────────────────────────────────────
const AI_UI_JS = (() => {
  try { return readFileSync(new URL('./ai-ui.js', import.meta.url), 'utf8'); }
  catch { return ''; }
})();
const NAV = [
  // Grouped by what the owner is looking after, not by which host runs it
  // (admin.pc.am, 2026-09-24). Every subsystem is one click from here, and
  // the Overview summarises all of them on one screen.
  ['Overview',      [['', '\u{1F4CA} Overview']]],
  ['Money & price', [['pricing', '\u{1F4B2} Price'],
                     ['pcn-index', '\u{1F4C8} PCN index', 'sub'],
                     ['services/market', '\u{1F6D2} Market'],
                     ['exchange', '\u{1F3E6} Exchange'],
                     ['wrapdesk', '\u{1F504} Wrap desk'],
                     ['keeper', '\u2696\uFE0F wPCN keeper'],
                     ['reserve-moves', '\u{1F6E1}\uFE0F Reserve moves'],
                     ['services/wpcnpay', '\u{1F4B3} wPCN payments'],
                     ['pcnaibot', '\u{1F916} PcoinAiBot'],
                     ['pcnaibot/chat', 'Chat agent', 'sub'],
                     ['pcnaibot/studio', 'Pictures & video', 'sub'],
                     ['pcnaibot/payments', 'Payments & Stars', 'sub'],
                     ['pcnaibot/gifts', 'Gifts & invites', 'sub'],
                     ['send', '\u{1F4E4} Send PCN (market-hot)'],
                     ['transfer', '\u{1F4B8} Move PCN']]],
  ['Network',       [['miners', '\u26CF\uFE0F Miners & pools'],
                     ['services/explorer', '\u26D3\uFE0F Chain & explorer'],
                     ['services', '\u{1F9E9} All services'],
                     ['releases', '\u{1F4E6} Releases & scans']]],
  ['Operations',    [['jobs', '\u{1F553} Scheduled jobs'],
                     ['approvals', '\u2705 Approvals'],
                     ['ai', '\u{1F916} AI & Auto-replies'],
                     ['telegram', '\u{1F4AC} Telegram'],
                     ['exchanges', '\u{1F4B1} Exchange listings'],
                     ['dependencies', '\u{1F517} Dependencies']]],
  ['Work',          [['programs', '\u{1F381} Programs'],
                     ['tasks', '\u{1F4CB} Tasks'],
                     ['contacts', '\u{1F4E9} Contacts'],
                     ['user-reports', '\u{1F41E} User reports']]],
  ['Settings',      [['security', '\u{1F512} Security (2FA)'],
                     ['vault', '\u{1F511} Vault commands']]],
];

// The watcher is an external process. If it hangs or throws, the page must
// still render and must say it could not look -- a wrap desk page that 500s is
// a wrap desk page nobody checks.
const safeWrapdeskWork = () => {
  try { return wrapdeskWork(); }
  catch (e) { return { ok: false, why: String((e && e.message) || e) }; }
};

// The Overview refreshes every minute and the watcher runs SYNCHRONOUSLY for
// 2-3 s, blocking every other request to this panel while it does. So the
// Overview reuses a result up to five minutes old; the Wrap desk page itself
// still runs it fresh on every load, which is where a decision gets made.
let wrapWorkCache = { at: 0, v: null };
const cachedWrapdeskWork = () => {
  if (wrapWorkCache.v && Date.now() - wrapWorkCache.at < 300_000) return wrapWorkCache.v;
  wrapWorkCache = { at: Date.now(), v: safeWrapdeskWork() };
  return wrapWorkCache.v;
};

const shell2 = (page, title, body) => shell(title, body, page);
const shell = (title, body, page = null) => `<!doctype html><html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow,noarchive">
<link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><text y='.9em' font-size='90'>&#9889;</text></svg>">
<title>${esc(title)} — PCoin admin</title><style>
:root{--bg:#0f0f23;--panel:#1e293b;--panel-2:#15233b;--border:#334155;
--text:#e2e8f0;--muted:#94a3b8;--blue:#60a5fa;--green:#22c55e;--yellow:#eab308;
--red:#ef4444;--purple:#a78bfa}
*{box-sizing:border-box;margin:0;padding:0}
body{background:var(--bg);color:var(--text);
font:14px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
a{color:var(--blue)}
.layout{display:flex;min-height:100vh}
.sidebar{width:240px;background:var(--panel);border-right:1px solid var(--border);
padding:20px 0;flex-shrink:0;overflow-y:auto}
.sidebar-logo{padding:0 20px 16px;border-bottom:1px solid var(--border)}
.sidebar-logo h2{color:var(--blue);font-size:16px;margin-bottom:2px}
.sidebar-logo small{color:var(--muted);font-size:11px}
.sidebar nav{padding:16px 0}
.sidebar-section{padding:10px 20px 4px;color:var(--muted);font-size:10px;
text-transform:uppercase;letter-spacing:.8px}
.sidebar a{display:block;padding:8px 20px;color:var(--text);text-decoration:none;
font-size:13px;border-left:3px solid transparent}
.sidebar a:hover{background:rgba(96,165,250,.05)}
.sidebar a.active{background:rgba(96,165,250,.1);border-left-color:var(--blue);color:var(--blue)}
.sidebar a.sub{padding:5px 20px 5px 38px;font-size:12px;color:var(--muted)}
.sidebar a.sub.active{color:var(--blue)}
.main{flex:1;padding:24px 32px;overflow-y:auto;position:relative}
.logout-btn{position:absolute;top:24px;right:32px;font-size:12px;color:var(--muted);
text-decoration:none;border:1px solid var(--border);padding:6px 12px;border-radius:6px}
.logout-btn:hover{color:var(--text);border-color:var(--muted)}
h1{font-size:20px;margin-bottom:18px;font-weight:600}
.card{background:var(--panel);border:1px solid var(--border);border-radius:10px;
padding:20px;margin-bottom:16px}
.card h2{font-size:12px;color:var(--muted);text-transform:uppercase;
letter-spacing:.8px;font-weight:600;margin-bottom:12px}
.stats-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:12px}
.stat-box{background:var(--panel);border:1px solid var(--border);border-radius:10px;padding:16px}
.stat-box .label{color:var(--muted);font-size:11px;text-transform:uppercase}
.stat-box .value{font-size:24px;font-weight:600;color:var(--blue);margin-top:4px}
table{width:100%;border-collapse:collapse;font-size:13px}
table th,table td{padding:8px 12px;border-bottom:1px solid var(--border);
text-align:left;vertical-align:top}
table th{color:var(--muted);font-weight:500;font-size:11px;text-transform:uppercase}
table tr:hover{background:rgba(255,255,255,.02)}
code{font:12px Menlo,Consolas,monospace;color:var(--purple);word-break:break-all}
input,select,textarea,button{background:#0f172a;border:1px solid var(--border);
color:var(--text);padding:8px 10px;border-radius:6px;font-size:13px;font-family:inherit}
input:focus,select:focus{outline:none;border-color:var(--blue)}
button{background:var(--blue);border-color:var(--blue);color:#0b1220;cursor:pointer;font-weight:600}
button:hover{filter:brightness(1.08)}
button.ghost{background:transparent;color:var(--muted);border-color:var(--border);font-weight:400}
button.ghost:hover{color:var(--text);border-color:var(--muted)}
p{margin-bottom:10px}p:last-child{margin-bottom:0}
.muted{color:var(--muted)}.bad{color:var(--red)}.ok{color:var(--green)}.warn{color:var(--yellow)}
.done td{opacity:.45;text-decoration:line-through}
form.inline{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
form.inline input[type=text]{flex:1;min-width:240px}
.good{color:var(--green)}.dim{color:var(--muted);opacity:.8}
.xtabs{display:flex;flex-wrap:wrap;gap:6px;padding:10px 12px}
.xtabs a{padding:6px 13px;border-radius:999px;text-decoration:none;color:var(--muted);border:1px solid var(--border);font-size:13px}
.xtabs a:hover{color:var(--text);border-color:var(--muted)}
.xtabs a.on{background:rgba(96,165,250,.12);border-color:var(--blue);color:var(--blue);font-weight:600}
.xtabs.sub{padding:0 2px 14px}
.xfilters{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.xfilters input[type=search]{flex:1;min-width:240px}
.xfilters select{max-width:220px}
.xfilters label{color:var(--muted);font-size:12px;display:flex;gap:6px;align-items:center}
.xfilters input[type=date]{color-scheme:dark;padding:7px 8px}
.xfilters a.reset{color:var(--muted);font-size:13px;text-decoration:none;padding:8px 6px}
.xfilters a.reset:hover{color:var(--text)}
.xchips{display:flex;flex-wrap:wrap;gap:6px;margin-top:12px}
.xchip{background:rgba(96,165,250,.1);border:1px solid rgba(96,165,250,.35);color:var(--text);border-radius:999px;
padding:3px 11px;font-size:12px;text-decoration:none}
.xchip b{color:var(--blue);font-weight:600}.xchip:hover{border-color:var(--red)}
.xsummary{display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;color:var(--muted);
font-size:12px;margin:0 2px 8px}
.xsummary b{color:var(--text)}
.xpager{display:flex;flex-wrap:wrap;gap:4px;align-items:center}
.xpager a,.xpager span{min-width:32px;text-align:center;padding:4px 9px;border-radius:6px;border:1px solid var(--border);
font-size:12px;text-decoration:none;color:var(--text)}
.xpager a:hover{border-color:var(--blue);color:var(--blue)}
.xpager .cur{background:var(--blue);border-color:var(--blue);color:#0b1220;font-weight:700}
.xpager .gap,.xpager .off{border-color:transparent;color:var(--muted)}
table th a.xsort{color:var(--muted);text-decoration:none}
table th a.xsort:hover,table th a.xsort.on{color:var(--blue)}
.xpill{display:inline-block;padding:1px 9px;border-radius:999px;font-size:11px;border:1px solid var(--border);
color:var(--muted);white-space:nowrap}
.xpill.good{border-color:rgba(34,197,94,.45);color:var(--green);background:rgba(34,197,94,.07)}
.xpill.warn{border-color:rgba(234,179,8,.45);color:var(--yellow);background:rgba(234,179,8,.07)}
.xpill.bad{border-color:rgba(239,68,68,.45);color:var(--red);background:rgba(239,68,68,.07)}
details>summary{list-style:none}details>summary::-webkit-details-marker{display:none}
@media(max-width:760px){.layout{flex-direction:column}.sidebar{width:100%}
.main{padding:20px 16px}.logout-btn{top:20px;right:16px}}
${CONFIRM_CSS}
</style>
<script>${CONFIRM_JS}</script>
<script>
/* LIVE FILTERING. Owner, 2026-09-20: "when i change the sorting it should sort
   instantly i should not click on filter button ... even search no need".

   It refetches THIS PAGE with the form's values and swaps only #xres -- the
   results -- so the search box keeps the caret and the half-typed word. The
   Filter button is the no-JS fallback and is hidden only once this runs; if
   anything here throws, the form is an ordinary GET form and still works.

   Typing is debounced and each keystroke ABORTS the request before it: at one
   request per keystroke a slow answer can arrive after a faster later one and
   paint stale rows over fresh ones, which is worse than waiting. */
(function () {
/* This script is in <head>, so the body does not exist yet: without waiting for
   DOMContentLoaded the form lookup returns null and live filtering silently
   never happens -- the page would look exactly as it does now, minus the
   feature. The defer attribute does not apply to inline scripts. */
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
function init() {
  var f = document.querySelector('form.xfilters');
  var res = document.getElementById('xres');
  if (!f || !res || !window.fetch || !window.DOMParser) return;
  var go = f.querySelector('button.xgo');
  if (go) go.style.display = 'none';

  var timer = 0, ctl = null, seq = 0;

  /* CLOUDFLARE EMAIL OBFUSCATION. The panel is served through Cloudflare, which
     rewrites every address in the HTML into a placeholder reading
     "[email protected]" and relies on its OWN script to put the real one back at
     page load. Rows fetched afterwards are never seen by that script, so a
     sorted or searched list showed the placeholder for every email -- which is
     what the owner hit the moment he changed the sort.

     Decoding it here is the fix that does not depend on a Cloudflare setting:
     the cipher is a byte-wise XOR with the first byte, and the data is in the
     element. If the attribute is missing or malformed the element is left
     exactly as it is -- a wrong address is far worse than an obvious one. */
  function cfDecode(hex) {
    var key = parseInt(hex.substr(0, 2), 16);
    if (!(key >= 0)) return null;
    var bytes = [];
    for (var i = 2; i < hex.length; i += 2) {
      var b = parseInt(hex.substr(i, 2), 16);
      if (!(b >= 0)) return null;
      bytes.push(b ^ key);
    }
    try {
      return new TextDecoder('utf-8').decode(new Uint8Array(bytes));
    } catch (e) {
      return bytes.map(function (c) { return String.fromCharCode(c); }).join('');
    }
  }
  function decodeEmails(root) {
    root.querySelectorAll('[data-cfemail]').forEach(function (el) {
      var out = cfDecode(el.getAttribute('data-cfemail') || '');
      if (out) el.parentNode.replaceChild(document.createTextNode(out), el);
    });
    root.querySelectorAll('a[href*="/cdn-cgi/l/email-protection"]').forEach(function (a) {
      var out = cfDecode((a.getAttribute('href') || '').split('#')[1] || '');
      /* indexOf, not a regex: this script lives inside a TEMPLATE LITERAL, which
         eats backslashes -- /\[email/ was served as an unterminated character
         class and killed the whole script, so the filters stopped applying and
         the Filter button reappeared. No backslash may appear in here. */
      if (out) { a.setAttribute('href', 'mailto:' + out); if (a.textContent.indexOf('[email') !== -1) a.textContent = out; }
    });
  }

  function urlFor() {
    var p = new URLSearchParams(new FormData(f));
    var out = new URLSearchParams();
    p.forEach(function (v, k) { if (v !== '') out.append(k, v); });
    /* An all-empty form must not fall back to the view's default filter -- the
       owner cleared it on purpose. Same flag the Reset link uses. */
    var onlyView = true;
    out.forEach(function (v, k) { if (k !== 'view' && k !== 'kind') onlyView = false; });
    if (onlyView) out.append('reset', '1');
    return location.pathname + '?' + out.toString();
  }

  function load(url, push) {
    var mine = ++seq;
    if (ctl) { try { ctl.abort(); } catch (e) {} }
    ctl = (window.AbortController ? new AbortController() : null);
    res.style.opacity = '.5';
    fetch(url, ctl ? { signal: ctl.signal, credentials: 'same-origin' } : { credentials: 'same-origin' })
      .then(function (r) { return r.text(); })
      .then(function (html) {
        if (mine !== seq) return;                    /* a newer keystroke won */
        var nu = new DOMParser().parseFromString(html, 'text/html').querySelector('#xres');
        if (!nu) { location.href = url; return; }    /* logged out, or an error page */
        res.innerHTML = nu.innerHTML;
        decodeEmails(res);
        res.style.opacity = '1';
        try { history[push ? 'pushState' : 'replaceState']({}, '', url); } catch (e) {}
      })
      .catch(function (e) {
        if (e && e.name === 'AbortError') return;
        res.style.opacity = '1';
        location.href = url;                          /* never leave it stale */
      });
  }

  f.addEventListener('change', function (e) {
    if (e.target.matches('select, input[type=date], input[type=checkbox]')) load(urlFor(), false);
  });
  f.addEventListener('input', function (e) {
    if (!e.target.matches('input[type=search], input[type=text]')) return;
    clearTimeout(timer);
    timer = setTimeout(function () { load(urlFor(), false); }, 100);   /* owner asked for 100ms */
  });
  /* Enter in the search box should not reload the whole page. */
  f.addEventListener('submit', function (e) { e.preventDefault(); clearTimeout(timer); load(urlFor(), false); });

  /* Sort headers, pager and the chips' remove links live INSIDE #xres and are
     replaced on every load, so they are handled by delegation rather than bound. */
  res.addEventListener('click', function (e) {
    var a = e.target.closest('a');
    if (!a || e.metaKey || e.ctrlKey || e.shiftKey || a.target === '_blank') return;
    if (!a.matches('.xsort, .xpager a, .xchip')) return;
    e.preventDefault();
    load(a.getAttribute('href'), true);
  });
  window.addEventListener('popstate', function () { location.reload(); });
}
})();
</script></head><body>
${page === null ? `<div style="padding:24px">${body}</div>` : `<div class="layout">
<div class="sidebar">
  <div class="sidebar-logo"><h2>&#9889; PCoin admin</h2><small>${esc(HOSTLABEL)}</small></div>
  <nav>${NAV.map(([sec, items]) => `<div class="sidebar-section">${esc(sec)}</div>` +
    items.map(([slug, label, cls]) =>
      `<a href="${BASE}/${slug}" class="${cls || ''}${page === slug ? ' active' : ''}">${label}</a>`).join('')
  ).join('')}</nav>
</div>
<div class="main">
  <a href="${BASE}/logout" class="logout-btn">Sign out</a>
  <h1>${esc(title)}</h1>
  ${body}
</div></div>`}
</body></html>`;

const loginPage = (msg = '') => {
  const need2fa = totpRequired(loadCredential());
  return shell('Sign in', `
<div class="card" style="max-width:380px;margin:8vh auto">
  <h2>PCoin admin</h2>
  ${msg ? `<p class="bad">${esc(msg)}</p>` : ''}
  <form method="POST" action="${BASE}/login">
    <p><input name="username" type="text" placeholder="Username" autocomplete="username"
       style="width:100%" autofocus required></p>
    <p><input name="password" type="password" placeholder="Password" autocomplete="current-password"
       style="width:100%" required></p>
    <p><button type="submit" style="width:100%">Sign in</button></p>
  </form>
  ${need2fa ? '' : `<p class="warn" style="margin:12px 0 0;font-size:13px">
    Two-factor is not enabled. Turn it on from Security once you are in.</p>`}
</div>`, null);
};

const codePage = (ticket, msg = '') => shell('Two-factor', `
<div class="card" style="max-width:380px;margin:8vh auto">
  <h2>Two-factor</h2>
  ${msg ? `<p class="bad">${esc(msg)}</p>` : ''}
  <p class="muted">Enter the 6-digit code from your authenticator app.</p>
  <form method="POST" action="${BASE}/login/2fa">
    <input type="hidden" name="ticket" value="${esc(ticket)}">
    <p><input name="code" type="text" inputmode="numeric" pattern="[0-9]{6}" maxlength="6"
       placeholder="6-digit code" autocomplete="one-time-code" style="width:100%" autofocus required></p>
    <p><button type="submit" style="width:100%">Continue</button></p>
  </form>
</div>`, null);

// ── request handling ───────────────────────────────────────────────────────
const readBody = (req, limit = 1e5) => new Promise((resolve, reject) => {
  let n = 0;
  let over = false;
  const chunks = [];
  req.on('data', c => {
    if (over) return;
    n += c.length;
    if (n > limit) {
      over = true;
      reject(new Error('request body too large'));
      req.destroy();
      return;
    }
    chunks.push(c);
  });
  req.on('end', () => {
    if (!over) resolve(new URLSearchParams(Buffer.concat(chunks).toString('utf8')));
  });
  req.on('error', e => { if (!over) reject(e); });
});

const cookies = req => Object.fromEntries(
  (req.headers.cookie || '').split(/;\s*/).filter(Boolean)
    .map(p => { const i = p.indexOf('='); return [p.slice(0, i), p.slice(i + 1)]; }));

const send = (res, code, body, extra = {}) => {
  res.writeHead(code, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',            // keeps the secret path out of Referer
    'x-frame-options': 'DENY',
    ...extra,
  });
  res.end(body);
};

// A THROWING PAGE MUST COST ONE PAGE, NOT THE PANEL.
//
// This handler used to be the createServer callback itself, async and with no
// catch. Any exception in any page therefore became an unhandled rejection,
// Node exited, systemd restarted it, and the next load of that page did it
// again: on 2026-09-19 one malformed row in tasks.json put the whole admin in a
// crash loop that the owner saw as "bad gateway when i login". The wrapper
// below answers 500 for the one request and keeps serving everything else;
// the error still goes to the journal with its stack, so it is not hidden.
const server = createServer((req, res) => {
  handle(req, res).catch((e) => {
    console.error('[pcoin-admin] page failed:', req.method, (req.url || '').split('?')[0],
                  (e && e.stack) || e);
    try {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
        res.end('This page failed to render. The error is in the pcoin-admin journal; every other page still works.');
      } else {
        res.end();
      }
    } catch { /* the socket is already gone */ }
  });
});

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const path = url.pathname.replace(/\/+$/, '') || '/';

  // Anything outside the prefix does not exist. Not 403 — 404, so a scanner that
  // stumbles onto the host learns nothing about whether a panel is here at all.
  if (path !== BASE && !path.startsWith(BASE + '/')) {
    res.writeHead(404, { 'content-type': 'text/plain' });
    return res.end('not found\n');
  }
  const sub = path.slice(BASE.length) || '/';
  const client = clientOf(req);
  const ip = client.ip;

  // Before anything else, including the login page: an address that is not
  // on the list learns nothing, not even that a panel is here.
  const isIngest = sub.startsWith('/ingest/') && req.method === 'POST';
  if (!isIngest && !allowedClient(client)) {
    res.writeHead(404, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
    return res.end('not found\n');
  }
  if (!isIngest && req.method !== 'GET' && req.method !== 'HEAD' && fromAnotherSite(req)) {
    console.error(`[pcoin-admin] refused a ${req.method} ${sub} that another site submitted, from ${ip}`);
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    return res.end('This request came from another site, so nothing was done. Open the panel and press the button there.\n');
  }

  // ── ingest ───────────────────────────────────────────────────────────────
  // Token-authenticated rather than session-authenticated, and placed before the
  // login routes because a host reporting its own cron table has no session and
  // should never be handed a login page. A bad token answers 404, the same as a
  // route that does not exist: a prober learns nothing about whether it is here.
  if (isIngest) {
    const kind = sub.slice('/ingest/'.length);
    const who = ingestWho((req.headers.authorization || '').replace(/^Bearer\s+/i, ''));
    if (!who) {
      noteFailure(ip);
      res.writeHead(404, { 'content-type': 'text/plain' });
      return res.end('not found\n');
    }
    const refuse = (why) => {
      console.error(`[pcoin-admin] ingest refused: the token of ${who} ${why}`);
      res.writeHead(403, { 'content-type': 'text/plain' });
      return res.end(`refused: this token ${why}\n`);
    };
    const may = Object.hasOwn(INGEST_MAY, kind) ? INGEST_MAY[kind] : [];
    if (may && !may.includes(who)) return refuse(`may not use /ingest/${kind.slice(0, 40)}`);
    let payload;
    try {
      payload = await readJson(req, kind === 'ai' ? 2 * 1024 * 1024 : 512 * 1024);
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('not a JSON object');
    } catch (e) {
      res.writeHead(400, { 'content-type': 'text/plain' });
      return res.end('bad payload: ' + e.message + '\n');
    }
    // A host writes its own entry and no other. The name it gives must be its token's.
    if (['approvals', 'jobs', 'ai'].includes(kind) && String(payload.host || '').trim() !== who) {
      return refuse(`speaks for ${who}, not for "${String(payload.host || '').trim().slice(0, 60)}"`);
    }
    const ok = (msg) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end(msg + '\n'); };

    if (kind === 'approvals') {
      // The gate pushing its whole queue, into its own entry.
      const host = who;
      const all = loadApprovals();
      all[host] = {
        at: new Date().toISOString(),
        items: Array.isArray(payload.items) ? payload.items.slice(0, 300) : [],
        dests: payload.dests && typeof payload.dests === 'object' ? payload.dests : {},
      };
      writeFileSync(APPR, JSON.stringify(all, null, 2));
      return ok(`stored ${all[host].items.length} approval item(s)`);
    }

    if (kind === 'controls') {
      // The gate FETCHING what the owner decided here, and acknowledging what it
      // applied. Read-then-ack rather than a push, so the panel never needs to
      // reach the gate host and the gate never accepts an inbound connection.
      const c = loadControls();
      if ((payload.ack && Array.isArray(payload.ack))
          || (payload.announced && Array.isArray(payload.announced))
          || (payload.ai_acks && typeof payload.ai_acks === 'object')) {
        for (const d of (c.decisions || [])) {
          if (Array.isArray(payload.ack) && payload.ack.includes(d.id)) d.applied = true;
        }
        // A wrap the gate has published. Recorded so the next pull does not
        // offer it again -- see markAnnounced() for why this is the second
        // guard rather than the only one.
        const n = Array.isArray(payload.announced) ? markAnnounced(c, payload.announced) : 0;
        let aiAckCount = 0;
        if (payload.ai_acks && typeof payload.ai_acks === 'object') {
          const aa = payload.ai_acks;
          const nowIso = new Date().toISOString();
          if (aa.config_rev && c.group_answer_config && c.group_answer_config.rev === String(aa.config_rev)) {
            c.group_answer_config.applied = true;
            c.group_answer_config.applied_at = nowIso;
            aiAckCount++;
          }
          if (aa.prompt_rev && c.group_answer_prompt && c.group_answer_prompt.rev === String(aa.prompt_rev)) {
            c.group_answer_prompt.applied = true;
            c.group_answer_prompt.applied_at = nowIso;
            // Drop the 100KB+ prompt copy from controls.json once applied; the host
            // already pushed the updated prompt into ai.json before sending ai_acks.
            delete c.group_answer_prompt.prompt;
            aiAckCount++;
          }
          if (aa.test_id && c.group_answer_test && c.group_answer_test.id === String(aa.test_id)) {
            c.group_answer_test.applied = true;
            c.group_answer_test.applied_at = nowIso;
            aiAckCount++;
          }
          if (aa.refresh_id && c.group_answer_refresh_models && c.group_answer_refresh_models.id === String(aa.refresh_id)) {
            c.group_answer_refresh_models.applied = true;
            c.group_answer_refresh_models.applied_at = nowIso;
            aiAckCount++;
          }
        }
        saveControls(c);
        return ok(`acknowledged ${(payload.ack || []).length}, announced ${n}, ai_acks ${aiAckCount}`);
      }
      // THE WRAP DESK'S ANNOUNCEMENTS RIDE ON THIS EXISTING PULL. There is no
      // SSH between this host and the gate in either direction, so a response
      // the gate already asks for every tick is the only transport available --
      // and it keeps the property that matters: this panel hands over FACTS (a
      // transaction id, an address, an amount) and the gate renders the fixed
      // template in its own code. Nothing here can put a sentence on @PCoinPCN.
      //
      // announceFeed() fails CLOSED. If the floor file, the wrap ledger or the
      // redeem ledger cannot be read it returns an empty list and an error
      // string, never a guess -- the accident this guards against is publishing
      // thirty-six historical wraps, one a minute, to a public channel.
      let announce = { items: [], backlog: 0, held: true, error: 'not evaluated' };
      try { announce = announceFeed(c); }
      catch (e) { announce = { items: [], backlog: 0, held: true, error: `announce feed: ${e.message}` }; }
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({
        decisions: (c.decisions || []).filter(d => !d.applied),
        agents: c.agents || {},
        group_answer_config: (c.group_answer_config && !c.group_answer_config.applied)
          ? c.group_answer_config : null,
        group_answer_prompt: (c.group_answer_prompt && !c.group_answer_prompt.applied)
          ? c.group_answer_prompt : null,
        group_answer_test: (c.group_answer_test && !c.group_answer_test.applied)
          ? c.group_answer_test : null,
        group_answer_refresh_models: (c.group_answer_refresh_models && !c.group_answer_refresh_models.applied)
          ? c.group_answer_refresh_models : null,
        announce: announce.items,
        announce_backlog: announce.backlog,
        announce_loud_at: BACKLOG_LOUD_AT,
        announce_excluded: announce.excluded || {},
        announce_error: announce.error || '',
      }));
    }

    if (kind === 'ai') {
      // Same contract as jobs: a host may only write its OWN entry, keyed by
      // the host it names. The descriptive half of that page -- what an agent
      // is FORBIDDEN to do -- is deliberately not accepted here. A host may
      // report what it did; it must not be able to redefine what it is
      // allowed to do by posting a different answer.
      const host = who;
      const all = loadAiFile();
      all[host] = {
        at: new Date().toISOString(),
        hostname: String(payload.hostname || ''),
        agents: Array.isArray(payload.agents) ? payload.agents.slice(0, 40) : [],
      };
      writeFileSync(AI, JSON.stringify(all, null, 2));
      return ok(`stored ${all[host].agents.length} agent(s)`);
    }

    if (kind === 'jobs') {
      // A host may only write its OWN entry.
      const host = who;
      const all = loadJobsFile();
      all[host] = {
        at: new Date().toISOString(),
        hostname: String(payload.hostname || ''),
        timers: Array.isArray(payload.timers) ? payload.timers.slice(0, 400) : [],
        cron: Array.isArray(payload.cron) ? payload.cron.slice(0, 400) : [],
        other_count: Number.isFinite(payload.other_count) ? payload.other_count : null,
        skipped_cron_files: Array.isArray(payload.skipped_cron_files)
          ? payload.skipped_cron_files.slice(0, 50) : [],
        // Added after the 2026-09-13 audit found that six of the seven live PCN
        // credit paths were invisible here. A timer list answers "what will run
        // later"; most of what matters on this estate is a daemon that is
        // running NOW, a container a restart policy brings back, or a
        // setInterval inside a Node process.
        services: Array.isArray(payload.services) ? payload.services.slice(0, 200) : [],
        docker: Array.isArray(payload.docker) ? payload.docker.slice(0, 150) : [],
        // null, NOT []. null means this host has never declared its in-process
        // timers; [] means it declared none. The page renders those differently
        // on purpose -- "nothing declared" and "nothing running" are not the
        // same fact, and conflating them is how the six rails went missing.
        inprocess: Array.isArray(payload.inprocess) ? payload.inprocess.slice(0, 80)
                 : (payload.inprocess === null || payload.inprocess === undefined ? null : []),
      };
      writeFileSync(JOBS, JSON.stringify(all, null, 2));
      return ok(`stored ${all[host].timers.length} timers, ${all[host].cron.length} cron`);
    }

    if (kind === 'reports') {
      // Keyed on the report's own id so a retry after a lost response cannot file
      // the same bug twice -- the transport can drop a reply, and this route will
      // be called again when it does.
      const incoming = Array.isArray(payload.reports) ? payload.reports
                     : payload.id ? [payload] : [];
      const rows = loadReports(DATA);
      const have = new Set(rows.map(r => r.id));
      let added = 0;
      for (const r of incoming.slice(0, 100)) {
        const id = String(r.id || '').trim();
        if (!id || have.has(id)) continue;
        rows.push({
          id,
          at: r.at || new Date().toISOString(),
          kind: ['bug', 'todo', 'question', 'feature'].includes(r.kind) ? r.kind : 'question',
          summary: String(r.summary || '').slice(0, 300),
          detail: String(r.detail || '').slice(0, 4000),
          from: String(r.from || '').slice(0, 100),
          link: /^https:\/\/t\.me\//.test(String(r.link || '')) ? r.link : '',
          answered: !!r.answered,
          status: 'open',
          source: who,
        });
        have.add(id);
        added++;
      }
      saveReports(DATA, rows);
      return ok(`filed ${added} new, ${incoming.length - added} already known`);
    }

    if (kind === 'contacts') {
      const existing = loadContacts(DATA);
      const { state, added, updated } = mergeContacts(existing, payload, who);
      saveContacts(DATA, state);
      return ok(`contacts synced: ${added} new, ${updated} updated, ${state.items.length} total, spamCount=${state.spamCount ?? 'unknown'}`);
    }

    res.writeHead(404, { 'content-type': 'text/plain' });
    return res.end('unknown ingest kind\n');
  }

  const sid = cookies(req).pcadm;
  const session = checkSession(sid);

  if (sub === '/login' && req.method === 'POST') {
    const wait = throttleMs(ip);
    if (wait > 0) return send(res, 429, loginPage(`Too many attempts. Wait ${Math.ceil(wait / 1000)}s.`));
    const form = await readBody(req);
    const cred = loadCredential();
    // Both factors are checked before either verdict is returned, and the failure
    // message never says WHICH was wrong — that distinction is free information.
    if (!cred) return send(res, 500, loginPage('No credential is configured. Run setup.mjs on the host.'));

    const wantUser = (cred.username || 'admin').trim().toLowerCase();
    const gotUser = String(form.get('username') || '').trim().toLowerCase();
    const okPw = checkPassword(form.get('password') || '', cred);
    // One message for both fields. Saying which was wrong hands an attacker a free
    // oracle for enumerating usernames.
    if (gotUser !== wantUser || !okPw) {
      noteFailure(ip);
      return send(res, 401, loginPage('Wrong username or password.'));
    }

    // Password proven. If no second factor is enrolled, that is the whole login.
    if (!totpRequired(cred)) {
      clearFailures(ip);
      const id = newSession({ ip });
      return send(res, 303, '', {
        location: BASE + '/',
        'set-cookie': `pcadm=${id}; HttpOnly; Secure; SameSite=Strict; Path=${COOKIE_PATH}; Max-Age=${SESSION_SECONDS}`,
      });
    }

    // Otherwise ask for the code as a second step. The ticket is not a session.
    const ticket = randomBytes(24).toString('base64url');
    pendingLogin.set(ticket, { ip, at: Date.now() });
    return send(res, 200, codePage(ticket));
  }

  if (sub === '/login/2fa' && req.method === 'POST') {
    const wait = throttleMs(ip);
    if (wait > 0) return send(res, 429, loginPage(`Too many attempts. Wait ${Math.ceil(wait / 1000)}s.`));
    const form = await readBody(req);
    const ticket = form.get('ticket') || '';
    const p = pendingLogin.get(ticket);
    // Five minutes, and bound to the address that proved the password. An expired
    // or unknown ticket goes back to the start rather than hinting at why.
    if (!p || Date.now() - p.at > 5 * 60000 || p.ip !== ip) {
      pendingLogin.delete(ticket);
      return send(res, 401, loginPage('That sign-in expired. Start again.'));
    }
    const c = codeFor(ip, 'Sign in')(form.get('code'));
    if (!c.ok) {
      noteFailure(ip);                      // the code step shares the password backoff
      return send(res, 401, codePage(ticket, c.why));
    }
    pendingLogin.delete(ticket);            // single use
    clearFailures(ip);
    const id = newSession({ ip });
    return send(res, 303, '', {
      location: BASE + '/',
      'set-cookie': `pcadm=${id}; HttpOnly; Secure; SameSite=Strict; Path=${COOKIE_PATH}; Max-Age=${SESSION_SECONDS}`,
    });
  }

  if (sub === '/logout') {
    dropSession(sid);
    return send(res, 303, '', {
      location: BASE + '/',
      'set-cookie': `pcadm=; HttpOnly; Secure; SameSite=Strict; Path=${COOKIE_PATH}; Max-Age=0`,
    });
  }

  if (!session) return send(res, 200, loginPage());

  // ── authenticated ────────────────────────────────────────────────────────
  if (sub === '/tasks' && req.method === 'POST') {
    const form = await readBody(req);
    const tasks = loadTasks();
    const act = form.get('action');
    if (act === 'add' && (form.get('text') || '').trim()) {
      tasks.push({ id: randomBytes(6).toString('hex'), text: form.get('text').trim(),
                   done: false, at: new Date().toISOString() });
    } else if (act === 'toggle') {
      const t = tasks.find(x => x.id === form.get('id'));
      if (t) t.done = !t.done;
    } else if (act === 'delete') {
      const i = tasks.findIndex(x => x.id === form.get('id'));
      if (i >= 0) tasks.splice(i, 1);
    }
    saveTasks(tasks);
    return send(res, 303, '', { location: BASE + '/tasks' });
  }

  if (sub === '/tasks') {
    const tasks = loadTasks();
    const open = tasks.filter(t => !t.done), done = tasks.filter(t => t.done);
    const row = t => `<tr class="${t.done ? 'done' : ''}">
      <td>${esc(t.text)}</td>
      <td class="muted" style="white-space:nowrap">${esc(String(t.at || '').slice(0, 10))}</td>
      <td style="white-space:nowrap">
        <form method="POST" style="display:inline"><input type="hidden" name="action" value="toggle">
          <input type="hidden" name="id" value="${esc(t.id)}">
          <button class="ghost" type="submit">${t.done ? 'reopen' : 'done'}</button></form>
        <form method="POST" style="display:inline"><input type="hidden" name="action" value="delete">
          <input type="hidden" name="id" value="${esc(t.id)}">
          <button class="ghost" type="submit">delete</button></form>
      </td></tr>`;
    return send(res, 200, shell2('tasks', 'Tasks', `
      <div class="card"><h2>Open (${open.length})</h2>
        <form class="inline" method="POST"><input type="hidden" name="action" value="add">
          <input type="text" name="text" placeholder="What still needs doing?" required>
          <button type="submit">Add</button></form>
        ${open.length ? `<table>${open.map(row).join('')}</table>`
                      : '<p class="muted">Nothing open.</p>'}
      </div>
      ${done.length ? `<div class="card"><h2>Done (${done.length})</h2>
        <table>${done.map(row).join('')}</table></div>` : ''}`));
  }

  // -- security: enrol or remove the second factor ---------------------------
  if (sub === '/security' && req.method === 'POST') {
    const form = await readBody(req);
    const act = form.get('action');
    const cred = loadCredential();
    if (!cred) return send(res, 500, shell('Security', '<p class="bad">No credential configured.</p>', 'security'));

    if (act === 'enable') {
      const pending = pendingTotp.get(sid);
      if (!pending || Date.now() - pending.at > 15 * 60000) {
        pendingTotp.delete(sid);
        return send(res, 303, '', { location: BASE + '/security?e=expired' });
      }
      // Written ONLY after a code proves the app really holds this secret. Not the
      // shared gate: this secret is printed on the page, so there is nothing to guess.
      if (!checkTotp(form.get('code') || '', pending.secret)) {
        return send(res, 303, '', { location: BASE + '/security?e=badcode' });
      }
      try {
        saveCredential({ ...cred, totp: pending.secret, totpEnabled: true,
                         totpSetAt: new Date().toISOString() });
      } catch (e) {
        return send(res, 303, '', { location: BASE + '/security?e=save' });
      }
      pendingTotp.delete(sid);
      return send(res, 303, '', { location: BASE + '/security?ok=on' });
    }

    if (act === 'disable') {
      // Turning it off still needs a working code. Whoever is here already holds a
      // session, so this is a speed bump rather than a wall -- but it stops a
      // borrowed session quietly weakening the account.
      if (totpRequired(cred)) {
        const c = codeFor(ip, 'Security: turn the authenticator off')(form.get('code'));
        if (!c.ok) return send(res, 303, '', { location: `${BASE}/security?e=${c.state === 'used' || c.state === 'locked' ? c.state : 'badcode'}` });
      }
      try { saveCredential({ ...cred, totpEnabled: false }); }
      catch (e) { return send(res, 303, '', { location: BASE + '/security?e=save' }); }
      return send(res, 303, '', { location: BASE + '/security?ok=off' });
    }
    if (act === 'logout-all') {
      dropAllSessions();
      return send(res, 303, '', {
        location: BASE + '/',
        'set-cookie': `pcadm=; HttpOnly; Secure; SameSite=Strict; Path=${COOKIE_PATH}; Max-Age=0`,
      });
    }
    return send(res, 303, '', { location: BASE + '/security' });
  }

  if (sub === '/security') {
    const cred = loadCredential();
    const on = totpRequired(cred);
    const q = url.searchParams;
    const note =
        q.get('ok') === 'on'  ? '<p class="ok">Two-factor is now ON. Keep the key somewhere offline.</p>'
      : q.get('ok') === 'off' ? '<p class="warn">Two-factor is now OFF. The password is the only thing protecting this panel.</p>'
      : q.get('e') === 'badcode' ? '<p class="bad">That code was not right. Check the phone clock is set automatically, then use the code showing now.</p>'
      : q.get('e') === 'used' ? '<p class="bad">That code was already used. Wait for the next one (30 seconds at most).</p>'
      : q.get('e') === 'locked' ? '<p class="bad">Too many wrong codes. No code is accepted for 15 minutes.</p>'
      : q.get('e') === 'expired' ? '<p class="bad">That setup expired. Reload to start again.</p>'
      : q.get('e') === 'save' ? '<p class="bad">Could not write the credential file. The service may not have permission to write it &mdash; check ReadWritePaths in pcoin-admin.service.</p>' : '';

    let body;
    if (on) {
      body = '<div class="card"><h2>Two-factor: <span class="ok">ON</span></h2>' + note +
        '<p class="muted">Enrolled ' + esc((cred.totpSetAt || '').slice(0, 19).replace('T', ' ') || 'earlier') +
        '. Sign-in asks for your password and a 6-digit code.</p>' +
        '<form method="POST" class="inline" style="margin-top:12px">' +
        '<input type="hidden" name="action" value="disable">' +
        '<input type="text" name="code" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" ' +
        'placeholder="current 6-digit code" required>' +
        '<button class="ghost" type="submit">Turn off</button></form>' +
        '<p class="muted" style="margin-top:10px">Lost the phone? On the host: ' +
        '<code>node /opt/pcoin-admin/setup.mjs --rotate-2fa</code></p></div>';
    } else {
      // One pending secret per session, kept across refreshes so reloading does not
      // invalidate the QR somebody is halfway through scanning.
      let pending = pendingTotp.get(sid);
      if (!pending || Date.now() - pending.at > 15 * 60000) {
        pending = { secret: newTotpSecret(), at: Date.now() };
        pendingTotp.set(sid, pending);
      }
      const uri = 'otpauth://totp/' + encodeURIComponent('PCoin admin') +
                  '?secret=' + pending.secret + '&issuer=' + encodeURIComponent('pc.am') +
                  '&digits=6&period=30';
      let svg = '';
      try {
        svg = execFileSync('qrencode', ['-t', 'SVG', '-o', '-', '-m', '1'],
                           { input: uri, maxBuffer: 1 << 20 }).toString()
              .replace(/<\?xml[^>]*\?>/, '').replace(/<!--[\s\S]*?-->/g, '');
      } catch (e) { svg = ''; }
      const grouped = pending.secret.replace(/(.{4})/g, '$1 ').trim();

      body = '<div class="card"><h2>Two-factor: <span class="bad">OFF</span></h2>' + note +
        '<p>Right now your password is the only thing protecting this panel. Scan this with an ' +
        'authenticator app, then enter the code it shows to switch it on.</p>' +
        '<div style="display:flex;gap:24px;flex-wrap:wrap;align-items:flex-start;margin:14px 0">' +
        '<div style="background:#fff;padding:10px;border-radius:8px;width:210px">' +
        (svg || '<p style="color:#a00">QR could not be generated &mdash; use the key.</p>') + '</div>' +
        '<div style="flex:1;min-width:260px">' +
        '<p class="muted" style="margin:0 0 6px">Or type it in by hand:</p>' +
        '<p><code style="font-size:15px;letter-spacing:.06em">' + esc(grouped) + '</code></p>' +
        '<p class="muted">Account <b>PCoin admin</b> &middot; time-based &middot; 6 digits &middot; 30 seconds</p>' +
        '<form method="POST" class="inline" style="margin-top:14px">' +
        '<input type="hidden" name="action" value="enable">' +
        '<input type="text" name="code" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" ' +
        'placeholder="code from the app" required autofocus>' +
        '<button type="submit">Turn on</button></form>' +
        '<p class="muted" style="margin-top:10px">It is only switched on once a working code proves ' +
        'your app really has the key &mdash; so this cannot lock you out.</p>' +
        '</div></div>' +
        '<p class="muted">Google Authenticator, Microsoft Authenticator, Aegis, 1Password and Bitwarden ' +
        'all work. Write the key down offline too: it is how you re-enrol if the phone is lost.</p></div>';
    }
    body += '<div class="card"><h2>Signed-in browsers</h2>'
      + '<p class="muted">A sign-in lasts 24 hours. This signs out every browser, this one included. Press it if somebody else may be signed in.</p>'
      + '<form method="POST"><input type="hidden" name="action" value="logout-all">'
      + '<button class="ghost" type="submit">Sign out everywhere</button></form></div>';
    return send(res, 200, shell('Security', body, 'security'));
  }

  if (sub === '/telegram') {
    return send(res, 200, shell2('telegram', 'Telegram', telegramPage()));
  }

  // A reference page: it renders command TEXT and runs nothing. The keys these
  // commands use exist only on the owner's machine, which is the whole point.
  if (sub === '/vault') {
    return send(res, 200, shell2('vault', 'Vault commands', vaultPage()));
  }

  // Send PCN from market-hot: preview, then the owner's authenticator code. The caps
  // live on the market host (contrib/market/ops-send.mjs), not here. See send.mjs.
  // Reserve moves: tell the solvency watcher about a transfer before making it.
  // Adding a plan weakens an alarm, so it takes the authenticator code, once.
  if (sub === '/reserve-moves') {
    let result = null;
    if (req.method === 'POST') {
      result = reserveMovesAction(await readBody(req), { verifyCode: codeFor(ip, 'Reserve moves') });
    }
    return send(res, 200, shell2('reserve-moves', 'Reserve moves', reserveMovesPage({ base: BASE, result })));
  }

  // @PcoinAiBot, an AI chat that also makes and changes pictures and videos: users and hand credits, and one
  // sub-page each for the chat agent, pictures & video, payments & Stars, and gifts & invites -- all through the
  // bot's loopback admin API. Money (a credit, a refund, the Stars packages, the gifts) takes the authenticator code.
  if (sub === '/pcnaibot' || sub.startsWith('/pcnaibot/')) {
    const section = sub === '/pcnaibot' ? '' : sub.slice('/pcnaibot/'.length);
    const found = PCNAIBOT_SECTIONS.find(([slug]) => slug === section);
    if (!found) return send(res, 404, shell2('pcnaibot', 'PcoinAiBot', '<div class="card"><p class="bad">No such PcoinAiBot page.</p></div>'));
    let result = null;
    if (req.method === 'POST') {
      result = await pcnaibotAction(await readBody(req), { verifyCode: codeFor(ip, 'PcoinAiBot'), creds: upstreamCreds() });
    }
    const chat = url.searchParams.get('chat');
    return send(res, 200, shell2(section ? `pcnaibot/${section}` : 'pcnaibot', section ? `PcoinAiBot — ${found[1]}` : 'PcoinAiBot',
      await pcnaibotPage({ base: BASE, creds: upstreamCreds(), result, section, query: url.searchParams,
        chat: chat && /^-?\d+$/.test(chat) ? chat : null })));
  }

  if (sub === '/send') {
    const logPath = DATA + '/sends.json';
    let result = null;
    if (req.method === 'POST') {
      result = await sendAction(await readBody(req), { verifyCode: codeFor(ip, 'Send PCN'), creds: upstreamCreds(), logPath });
    }
    const hb = await hotBalance(upstreamCreds());
    return send(res, 200, shell2('send', 'Send PCN', sendPage({ base: BASE, result, hotPcn: hb.hotPcn, hotError: hb.hotError, log: readLog(logPath) })));
  }

  // Move PCN: the one page that signs, and it signs IN THE OWNER'S BROWSER.
  // Every route under /transfer is GET-only and never reads a request body, so
  // no passphrase, phrase, key or seed file can arrive here -- see transfer.mjs.
  if (sub === '/transfer' || sub.startsWith('/transfer/')) {
    return transferRoute(sub, req, res, { base: BASE, shell: shell2 });
  }

  if (sub === '/pricing') {
    return send(res, 200, shell2('pricing', 'How the PCN price works',
                                 pricingPage(await pricingData())));
  }
  if (sub === '/dependencies') {
    return send(res, 200, shell2('dependencies', 'Dependencies', dependenciesPage(loadDependencies())));
  }
  if (sub === '/pcn-index') {
    return send(res, 200, shell2('pcn-index', 'PCN index',
                                 pcnIndexPage(await pcnIndexData({ creds: upstreamCreds() }))));
  }
  if (sub === '/miners') {
    return send(res, 200, shell2('miners', 'Miners', minersPage(await minersData())));
  }

  // exchange.pc.am. This panel holds only the exchange's READ token (upstream.json);
  // every write carries the owner's exchange-admin 2FA code, which the exchange
  // itself checks. See exchange.mjs.
  if (sub === '/exchange' && req.method === 'POST') {
    const form = await readBody(req);
    const cred = loadCredential();
    const section = exchangeSection({ base: BASE, creds: upstreamCreds(), actor: String((cred && cred.username) || 'owner'), sendLogPath: DATA + '/sends.json' });
    const r = await section.action(form, url);
    return send(res, 200, shell2('exchange', 'exchange.pc.am', await section.page(r.url, r.flash)));
  }
  if (sub === '/exchange') {
    const section = exchangeSection({ base: BASE, creds: upstreamCreds(), actor: 'owner', sendLogPath: DATA + '/sends.json' });
    return send(res, 200, shell2('exchange', 'exchange.pc.am', await section.page(url)));
  }

  if (sub === '/keeper' && req.method === 'POST') {
    const form = await readBody(req);
    const d = keeperData();
    let flash = '', bad = false;
    // The knobs decide what the keeper's own money does, so they need a code like every
    // other money button (until 2026-12-22 a signed-in session was enough).
    const c = codeFor(ip, 'Keeper settings')(form.get('code'));
    if (!c.ok) {
      flash = `${c.why} Nothing was changed.`;
      bad = true;
    } else if (d.eff.state !== 'ok') {
      flash = 'The keeper has not published its settings yet, so there is nothing to '
            + 'validate against and nothing was written. Run it once first.';
      bad = true;
    } else {
      // Validate against the KEEPER's bounds, never a copy of them here, and
      // write nothing at all unless every field passes. A partial write would
      // leave the bot running half of what was intended.
      const { values, errors } = keeperValidate(form, d.eff.data);
      if (errors.length) {
        flash = 'Nothing was changed. ' + errors.join('; ');
        bad = true;
      } else {
        try {
          const old = d.eff.data.values || {};
          const moved = Object.keys(values).filter((k) => String(values[k]) !== String(old[k]))
            .map((k) => `${k}: ${old[k]} -> ${values[k]}`);
          writeTuning(values, 'the admin panel');
          console.log(`[pcoin-admin] keeper settings saved from ${ip}: ${moved.join(', ') || 'no value changed'}`);
          if (moved.length) {
            alertOps('\u{1F7E1} Keeper settings changed',
              `Changed on admin.pc.am from ${ip}:\n${moved.join('\n')}\n`
              + 'What to do: nothing if this was you. If not, open the Keeper page and put the old values back.');
          }
          flash = 'Saved. The keeper picks these up on its next run, within a minute or two, '
                + 'with no restart. Reload after it runs to confirm every value reads '
                + '"this page".';
        } catch (e) {
          flash = 'Could not write the settings file: ' + e.message + ' -- nothing changed.';
          bad = true;
        }
      }
    }
    return send(res, 200, shell2('keeper', 'wPCN keeper',
      keeperPage(keeperData(), flash, bad)));
  }

  if (sub === '/keeper') {
    return send(res, 200, shell2('keeper', 'wPCN keeper', keeperPage(keeperData())));
  }

  if (sub === '/wrapdesk' && req.method === 'POST') {
    const form = await readBody(req);
    const action = String(form.get('action') || '');
    let flash = '', code = null;
    try {
      if (action === 'close') {
        // The reason is written WITH the flag. A switch with no note on it is a
        // switch somebody flips back in six months without knowing what it cost.
        writeFileSync(CLOSED_FILE,
          'Closed from the admin panel at ' + new Date().toISOString() + '.' + CH10 +
          'Delete this file, or press Reopen in the panel, to take requests again.' + CH10);
        flash = 'The wrap desk is now CLOSED. New requests get HTTP 503 with an explanation; '
              + 'wraps already in flight are unaffected and will still be paid.';
      } else if (action === 'open') {
        try { unlinkSync(CLOSED_FILE); } catch { /* already open */ }
        flash = 'The wrap desk is now OPEN and accepting new requests.';
      } else if (action === 'released') {
        // THE PANEL DECIDES NOTHING HERE. It hands the hash to the watcher, which
        // reads the receipt off BNB Smart Chain and refuses anything that does not
        // show the right amount of wPCN reaching the right address. So a mistyped
        // hash, a reverted send, or the hash of the PREVIOUS customer's payment all
        // come back as a refusal with the reason, and the state file is untouched.
        // An RPC that could not be read comes back as "could not check", which is
        // its own answer and is not a no (CLAUDE.md 7.1).
        const r = markReleased(String(form.get('key') || ''), String(form.get('txhash') || ''));
        flash = r.ok
          ? 'Recorded as sent. ' + r.out.split(CH10).filter(Boolean).join(' ')
          : 'NOT recorded, nothing was changed: ' + r.out.split(CH10).filter(Boolean).join(' ');
      } else if ((action === 'send' || action === 'refund')
          && !(code = codeFor(ip, `Wrap desk, ${action}`)(form.get('code'))).ok) {
        // A FRESH AUTHENTICATOR CODE, checked HERE, before sendWrap/refundWrap are
        // even called (owner, 2026-09-25). A wrong, missing or already used code moves
        // nothing. With no authenticator enrolled there is no code to check, and that
        // is a refusal too -- never a free pass.
        flash = `NOT sent: ${code.why} Nothing moved.`;
      } else if (action === 'send') {
        // PAY IT, from the keeper, and close it in the same step.
        //
        // Every guard is in the watcher, not here: the per-address ceiling
        // INCLUDING previous runs, the daily cap, the refusal to re-broadcast
        // anything whose receipt was never recorded, and the same chain
        // verification 'released' performs once the receipt is in. The panel
        // only passes the key through and shows whatever came back -- so a
        // refusal arrives with its reason and nothing has moved.
        const r = sendWrap(String(form.get('key') || ''));
        flash = r.ok
          ? 'SENT and closed. ' + r.out.split(CH10).filter(Boolean).join(' ')
          : 'NOT sent: ' + r.out.split(CH10).filter(Boolean).join(' ');
      } else if (action === 'refund') {
        // GIVE THE PCN BACK. The market host sends it -- it holds the only
        // spendable PCN wallet, because deposit addresses and the reserve are
        // deliberately unspendable from any server -- and only once a txid
        // exists is the wrap recorded as refunded. The destination defaults to
        // the deposit transaction's own sender, because the desk never records
        // who paid; if that cannot be read, nothing is sent and it says so.
        // `unknown` is the third answer: the PCN may have left. It must not be
        // shown as "not refunded".
        const r = await refundWrap(String(form.get('key') || ''),
          String(form.get('pcn') || ''), String(form.get('to') || ''), { creds: upstreamCreds() });
        flash = (r.ok ? 'REFUNDED. ' : r.unknown ? 'NOT FINISHED: ' : 'NOT refunded: ')
          + r.out.split(CH10).filter(Boolean).join(' ');
      }
    } catch (e) {
      flash = action === 'send' || action === 'refund'
        ? `NOT FINISHED: ${e.message}. It is not known whether anything was sent. Reload this page and look before pressing again.`
        : 'Could not change it: ' + e.message + ' -- nothing was altered.';
    }
    return send(res, 200, shell2('wrapdesk', 'Wrap desk',
      wrapdeskPage(wrapdeskState(), flash, safeWrapdeskWork())));
  }

  if (sub === '/wrapdesk') {
    return send(res, 200, shell2('wrapdesk', 'Wrap desk',
      wrapdeskPage(wrapdeskState(), null, safeWrapdeskWork())));
  }

  if (sub === '/programs' && req.method === 'POST') {
    programsAction(await readBody(req));
    res.writeHead(302, { location: 'programs' });
    return res.end();
  }
  if (sub === '/programs') {
    return send(res, 200, shell2('programs', 'Programs', programsPage(programsData())));
  }

  if (sub === '/approvals' && req.method === 'POST') {
    const form = await readBody(req);
    const id = String(form.get('id') || '').slice(0, 40);
    const action = String(form.get('action') || '');
    if (id && (action === 'confirm' || action === 'cancel')) {
      const c = loadControls();
      c.decisions = (c.decisions || []).filter(d => d.id !== id || d.applied);
      c.decisions.push({
        id, decision: action, at: new Date().toISOString(),
        by: 'admin-panel', applied: false,
      });
      // Keep the tail bounded; applied decisions are history the gate already has.
      c.decisions = c.decisions.slice(-200);
      saveControls(c);
    }
    res.writeHead(302, { location: 'approvals' });
    return res.end();
  }

  if (sub === '/approvals') {
    return send(res, 200, shell2('approvals', 'Approvals',
      approvalsPage(loadApprovals(), loadControls())));
  }

  if (sub === '/ai-ui.js' && req.method === 'GET') {
    res.writeHead(200, {
      'content-type': 'application/javascript; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    return res.end(AI_UI_JS);
  }

  if (sub === '/ai/status' && req.method === 'GET') {
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    return res.end(JSON.stringify(aiPendingStatus(loadAiFile(), loadControls())));
  }

  if (sub === '/ai' && req.method === 'POST') {
    const form = await readBody(req, 1024 * 1024);
    const action = String(form.get('action') || '').trim();
    const c = loadControls();

    if (action === 'save_config') {
      const parsed = parseGroupAnswerConfigForm(form);
      if (!parsed.ok) {
        return send(res, 400, shell2('ai', 'AI & Auto-replies',
          aiPage(loadAiFile(), loadJobsFile(), c, { base: BASE, flash: { kind: 'bad', text: parsed.error } })));
      }
      c.group_answer_config = {
        rev: randomBytes(6).toString('hex'),
        at: new Date().toISOString(),
        by: 'admin-panel',
        applied: false,
        ...parsed.config,
      };
      saveControls(c);
      return send(res, 303, '', { location: BASE + '/ai?saved=config#ga-models' });
    }

    if (action === 'save_prompt') {
      const parsed = parseGroupAnswerPromptForm(form);
      if (!parsed.ok) {
        return send(res, 400, shell2('ai', 'AI & Auto-replies',
          aiPage(loadAiFile(), loadJobsFile(), c, { base: BASE, flash: { kind: 'bad', text: parsed.error } })));
      }
      c.group_answer_prompt = {
        rev: randomBytes(6).toString('hex'),
        at: new Date().toISOString(),
        by: 'admin-panel',
        applied: false,
        prompt: parsed.prompt,
      };
      saveControls(c);
      return send(res, 303, '', { location: BASE + '/ai?saved=prompt#ga-prompt' });
    }

    if (action === 'test_model') {
      const model = String(form.get('test_model') || '').trim();
      if (!model || !MODEL_ID_RE.test(model)) {
        return send(res, 400, shell2('ai', 'AI & Auto-replies',
          aiPage(loadAiFile(), loadJobsFile(), c, { base: BASE, flash: { kind: 'bad', text: 'Invalid model ID to test.' } })));
      }
      c.group_answer_test = {
        id: randomBytes(6).toString('hex'),
        at: new Date().toISOString(),
        by: 'admin-panel',
        applied: false,
        model,
      };
      saveControls(c);
      return send(res, 303, '', { location: BASE + '/ai?saved=test#ga-models' });
    }

    if (action === 'refresh_models') {
      c.group_answer_refresh_models = {
        id: randomBytes(6).toString('hex'),
        at: new Date().toISOString(),
        by: 'admin-panel',
        applied: false,
      };
      saveControls(c);
      return send(res, 303, '', { location: BASE + '/ai?saved=refresh#ga-models' });
    }

    const key = String(form.get('agent') || '').slice(0, 40);
    const want = String(form.get('state') || '');
    if (key && (want === 'on' || want === 'off')) {
      c.agents = c.agents || {};
      // Recorded as a WISH. The page renders it as "requested" until the agent's
      // own report says the change actually took -- an off switch that shows OFF
      // before the thing is off is the worst possible lie for this control.
      c.agents[key] = { enabled: want === 'on', at: new Date().toISOString(), by: 'admin-panel' };
      saveControls(c);
    }
    return send(res, 303, '', { location: BASE + '/ai' });
  }

  if (sub === '/exchanges') {
    return send(res, 200, shell2('exchanges', 'Exchange listings',
      exchangesPage(loadExchanges())));
  }

  if (sub === '/ai') {
    const saved = url.searchParams.get('saved');
    const savedMsg = {
      config: 'Models & auto-reply settings queued — applying to 178.105.178.27 within ~15 seconds.',
      prompt: 'System prompt update queued — backing up and writing /opt/pcoin-answer/prompt.md within ~15 seconds.',
      test: 'Live model probe queued — running against OonaCode on 178.105.178.27 (~15 seconds).',
      refresh: 'Live model catalog refresh queued — fetching /v1/models on 178.105.178.27 (~15 seconds).',
    }[saved];
    const flash = savedMsg ? { kind: 'ok', text: savedMsg } : null;
    // Fetch fresh OonaCode chat/text models on every page load (non-fatal fallback to 178.105.178.27 feed).
    const liveCatalog = await fetchLiveOonaChatModels(upstreamCreds()).catch(() => null);
    return send(res, 200, shell2('ai', 'AI & Auto-replies',
      aiPage(loadAiFile(), loadJobsFile(), loadControls(), { base: BASE, flash, liveCatalog })));
  }

  if (sub === '/jobs') {
    return send(res, 200, shell2('jobs', 'Scheduled jobs',
      jobsPage(DATA)));
  }

  if (sub === '/contacts' && req.method === 'POST') {
    const form = await readBody(req);
    const id = form.get('id');
    const action = form.get('action');
    const ret = String(form.get('return') || '');
    const safeRet = ret.startsWith(BASE + '/contacts') && !ret.startsWith('//') ? ret : (BASE + '/contacts');
    const state = loadContacts(DATA);
    if (!state.unreadable) {
      saveContacts(DATA, applyContactAction(state, { id, action }));
    }
    return send(res, 303, '', { location: safeRet });
  }

  if (sub === '/contacts') {
    return send(res, 200, shell2('contacts', 'Contacts',
      contactsPage(DATA, BASE, {
        filter: url.searchParams.get('filter') || 'all',
        q: url.searchParams.get('q') || '',
        showSpam: url.searchParams.get('spam') === '1',
      })));
  }

  if (sub === '/user-reports' && req.method === 'POST') {
    const form = await readBody(req);
    const id = form.get('id'), action = form.get('action');
    const rows = loadReports(DATA);
    if (action === 'delete') saveReports(DATA, rows.filter(r => r.id !== id));
    else {
      for (const r of rows) if (r.id === id) r.status = action === 'reopen' ? 'open' : 'done';
      saveReports(DATA, rows);
    }
    return send(res, 303, '', { location: BASE + '/user-reports' });
  }

  if (sub === '/user-reports') {
    return send(res, 200, shell2('user-reports', 'User reports',
      reportsPage(DATA, BASE, url.searchParams.get('all') === '1', answeredReplies(loadApprovals()))));
  }

  if (sub.startsWith('/services/')) {
    const slug = sub.slice('/services/'.length);
    const d = await detailFor(slug, BASE);
    if (!d) return send(res, 404, shell2('services', 'Unknown service',
      `<div class="card"><p class="bad">There is no service by that name.</p>
       <p><a href="${BASE}/services">Back to all services</a></p></div>`));
    return send(res, 200, shell2('services/' + slug, d.name, d.body));
  }

  if (sub === '/services') {
    const svcs = await collect();
    const dot = st => st === 'ok' ? '<span class="ok">&#9679;</span>'
                    : st === 'bad' ? '<span class="bad">&#9679;</span>'
                                   : '<span class="warn">&#9679;</span>';
    return send(res, 200, shell2('services', 'Services', svcs.map(s => `
      <div class="card">
        <h2>${dot(s.status)} <a href="${BASE}/services/${esc(s.slug)}"
          style="text-transform:none;font-size:14px;letter-spacing:0">${esc(s.name)}</a>
          <span class="muted" style="text-transform:none;
          font-weight:400">&nbsp;${esc(s.host)}</span></h2>
        ${(s.notes || []).map(x => `<p class="bad">${esc(x)}</p>`).join('')}
        ${s.rows.length ? `<table>${s.rows.map(r => `<tr><td>${esc(r[0])}</td>
          <td><b>${esc(r[1])}</b></td><td class="muted">${esc(r[2] || '')}</td></tr>`).join('')}</table>` : ''}
        <p style="margin-top:12px"><a href="${BASE}/services/${esc(s.slug)}">Everything about
          ${esc(s.name)} &rarr;</a></p>
      </div>`).join('') + `
      <div class="card"><h2>How this is read</h2>
        <p class="muted">All four now answer in JSON through read-only endpoints, each with its own
        narrowly-scoped token. Every token was tested to open exactly the route it is for and
        nothing else: the ops token cannot reach /fleet or /wrap, the wpcnpay token cannot reach
        /verify or /claims, and the market token cannot reach /admin. Nothing here can write.</p>
        <p class="muted">A service that cannot be read shows as <b>unreadable</b>, never as zero
        and never as healthy. Readings are cached for 60 seconds.</p>
      </div>`));
  }

  if (sub === '/releases') {
    const rows = await releaseScans();
    const err = rows.find(r => r.error);
    // Cache only. A page render must never make rate-limited network calls.
    const vt = err ? { results: {}, fresh: 0, stale: 0, missing: 0 } : cachedVerdicts(rows);
    const vtOn = !!vtKey(upstreamCreds());
    const body = err
      ? `<p class="bad">Could not read the published checksum list: ${esc(err.error)}</p>
         <p class="muted">This is shown as an error rather than an empty table on purpose —
         "no releases" and "could not ask" must never look the same.</p>`
      : `<table><tr><th>Artifact</th><th>Release</th><th>VirusTotal</th><th>SHA-256</th></tr>
         ${rows.map(r => `<tr>
           <td>${esc(r.file)}</td>
           <td class="muted">${esc(r.tag || '—')}</td>
           <td>${verdictCell(vt.results[r.sha])}
               <a href="https://www.virustotal.com/gui/file/${esc(r.sha)}"
                  target="_blank" rel="noopener" style="font-size:11px">open &rarr;</a></td>
           <td><code style="font-size:11px">${esc(r.sha)}</code></td>
         </tr>`).join('')}</table>`;
    return send(res, 200, shell2('releases', 'Releases & scans', `
      <div class="card"><h2>Published artifacts</h2>
        <p class="muted">Read live from
        <a href="https://pc.am/dl/SHA256SUMS.txt" target="_blank" rel="noopener">pc.am/dl/SHA256SUMS.txt</a>,
        cached for an hour. Every row links to its VirusTotal report by hash, so a
        malware claim can be checked against the file we actually publish rather
        than against whatever build someone else scanned.</p>
        ${body}
        ${vtOn
          ? `<p class="muted" style="margin-top:12px">Verdicts are read from the VirusTotal
              API by hash and cached for six hours: ${vt.fresh} fresh, ${vt.stale} stale,
              ${vt.missing} never fetched. <b>Nothing is ever uploaded</b> &mdash; a hash lookup
              tells us what VirusTotal already knows, and a file it has never seen shows as
              <span class="warn">never scanned</span> rather than as clean.
              Refresh with <code>node /opt/pcoin-admin/vt-refresh.mjs</code>.</p>`
          : `<p class="warn" style="margin-top:12px">No VirusTotal API key is configured, so
              these are links only &mdash; the panel cannot tell you a verdict without you
              clicking each one. Add a free key to <code>/opt/pcoin-admin/upstream.json</code>
              as <code>{"virustotal": {"apiKey": "..."}}</code> and the detection ratio
              appears in this table.</p>`}
      </div>
      <div class="card"><h2>Reading a scan</h2>
        <p class="muted">A handful of engines flagging an unsigned mining wallet is
        expected and is not a finding. Read the labels, not the count: a verdict ending
        <code>!ml</code>, or containing <code>MachineLearning</code>,
        <code>Anomalous</code> or <code>confidence_NN%</code>, is a guess rather than an
        identification, and a label beginning <code>Not-a-virus:</code> says so outright.
        What matters is whether any engine names a real malware family, and whether the
        signature-based majors — Kaspersky, ESET, Bitdefender, Sophos, Symantec — are
        clean. The permanent fix is a code-signing certificate.</p>
      </div>`));
  }

  // ── overview ─────────────────────────────────────────────────────────────
  // Every subsystem on one screen (overview.mjs). The reads run in parallel and
  // each failure is passed on as a VALUE, so a dead source greys out its own
  // card instead of taking the page down with it.
  const tasks = loadTasks();
  const exCreds = upstreamCreds();
  const [svcs, exOver, price, exPub] = await Promise.all([
    collect().catch(() => []),
    exCreds && exCreds.exchange
      ? exchangeCall(exCreds.exchange, 'dashboard', 'GET', '/admin/api/overview')
          .catch(e => ({ readable: false, status: 0, json: null, reason: e.message }))
      : Promise.resolve(null),
    // /detail first, the root as fallback, either body shape (price-feed.mjs):
    // the Price and PCN index cards show the evidence behind the price, which
    // leaves the root body in the 2026-09-25 simplification.
    readPrice().then(r => (r.ok ? r.data : null)).catch(() => null),
    // The exchange's public book, for the bid/ask on the Prices card. The same
    // cached getter every service read uses (60 s).
    upstreamGet('https://exchange.pc.am/api/public').then(r => (r.ok ? r.data : null)).catch(() => null),
  ]);
  let reports = [];
  try { reports = loadReports(DATA); } catch { reports = []; }
  const wrap = wrapdeskState();
  const work = cachedWrapdeskWork();
  let reqNos = () => '';
  try { reqNos = wrapReqNoFn(); } catch { /* no numbers rather than wrong ones */ }
  // The BSC snapshot (pcoin-bsc-snapshot.timer, every 5 min): keeper balances
  // and the pool. Missing or unparsable is null, which the cards show as unknown.
  let snap = null;
  try { snap = JSON.parse(readFileSync(process.env.BSC_SNAPSHOT || '/var/lib/pcoin-bsc-snapshot/snapshot.json', 'utf8')); }
  catch { snap = null; }
  const needs = needsYou({
    svcs, tasks, exOver, wrap, work, reqNos, reports,
    answeredIds: answeredReplies(loadApprovals()), base: BASE,
  });
  let keeper = null;
  try { keeper = keeperData(); } catch { keeper = null; }

  return send(res, 200, shell2('', 'Overview', overviewPage({
    base: BASE, svcs, ex: exOver, exPublic: exPub, price, snap, wrap, work, reqNos, keeper,
    // 3900 s: twice the collector's half-hourly cadence, the same threshold the
    // Scheduled jobs page uses (jobs.mjs STALE_SECONDS).
    jobs: loadJobs(DATA), expected: EXPECTED, staleSeconds: 3900,
    sends: readLog(DATA + '/sends.json'),
    needs, needsCard: items => needsYouCard(items, esc),
  })));
}

server.listen(PORT, '127.0.0.1', () =>
  console.log(`pcoin-admin on 127.0.0.1:${PORT} at ${BASE}/  (credential ` +
              `${loadCredential() ? 'present' : 'NOT SET — every login will be refused'})`));
