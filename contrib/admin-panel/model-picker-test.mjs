// node contrib/admin-panel/model-picker-test.mjs [--browser] [--shots <folder>]
//
// The model picker (model-picker.mjs, model-picker.js) and the pages that use it.
//
// Always: the HTML the server draws, and that every script of the panel can be read by a browser.
// With --browser: the real server.mjs, with data and a bot API made up here, in a headless Edge of its own
// (a profile that exists only for this run). The picker is used there the way a person does it: with the
// mouse, with the keyboard, by drag and drop, and then the form is saved. About a minute.
// With --shots <folder>: also a picture of each page, 1400 and 420 pixels wide.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { modelPicker, modelPickerAssets, chatEntries, chatPriceText, makerOf } from './model-picker.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SHOTS = process.argv.includes('--shots') ? process.argv[process.argv.indexOf('--shots') + 1] : null;
const BROWSER = process.argv.includes('--browser') || !!SHOTS;
const BROWSER_EXE = process.env.PANEL_TEST_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let n = 0, bad = 0;
const check = async (name, fn) => {
  try { await fn(); n += 1; console.log('  ok  ', name); }
  catch (e) { bad += 1; console.log('  FAIL', name, '\n      ', String(e.message).split('\n').slice(0, 8).join('\n       ')); }
};
const unesc = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
const fieldOf = (html, name) => unesc((html.match(new RegExp(`<input type="hidden" name="${name}" value="([^"]*)" data-mp-value>`)) || [])[1] ?? 'no such field');

// ---- the HTML ---------------------------------------------------------------------------------------

const CHAT = [
  { id: 'alpha-1', label: 'Alpha One', available: true, vision: true, pricing: { input_per_mtok: 0.4, output_per_mtok: 2 } },
  { id: 'gpt-7-test', label: 'GPT-7 Test', available: true, vision: true, pricing: { input_per_mtok: 1.25, output_per_mtok: 10 } },
  { id: 'gpt-7-mini', label: 'GPT-7 Mini', available: true, vision: false, pricing: { input_per_mtok: 0.1, output_per_mtok: 0.4 } },
  { id: 'deepseek-v9', label: 'DeepSeek V9', available: true, vision: false, pricing: { input_per_mtok: 0.27, output_per_mtok: 1.1 } },
  { id: 'deepseek-v9-fast', label: 'DeepSeek V9 Fast', available: true, vision: false, pricing: { input_per_mtok: 0.05, output_per_mtok: 0.2 } },
  { id: 'qwen9-max', label: 'Qwen9 Max', available: true, vision: false, pricing: { input_per_mtok: 0.8, output_per_mtok: 3.2 } },
  { id: 'glm-9', label: 'GLM 9', available: true, vision: false, pricing: { input_per_mtok: 0.6, output_per_mtok: 2.2 } },
  { id: 'kimi-k9', label: 'Kimi K9', available: true, vision: false, pricing: { input_per_mtok: 0.6, output_per_mtok: 2.5 } },
  { id: 'grok-9', label: 'Grok 9', available: false, vision: true, pricing: { input_per_mtok: 2, output_per_mtok: 10 } },
  { id: 'copilot-free', label: 'Copilot Free', available: true, vision: false, pricing: { input_per_mtok: 0, output_per_mtok: 0 } },
  { id: 'mimo-v9', label: 'MiMo V9', available: true, vision: false },
];
const EVIL = '"><img src=x onerror=alert(1)></script><script>alert(2)</script>';

await check('what comes from outside is escaped, in the HTML and in the data for the script', () => {
  const html = modelPicker({ name: 'm', title: EVIL, textName: 't', selected: [EVIL, 'a'], options: [{ id: 'a', label: EVIL, group: EVIL, price: EVIL }],
    table: { heads: [EVIL], cells: (e) => [e.typed ? '' : 'x'] } });
  assert.doesNotMatch(html, /<img|<script>/);
  assert.equal((html.match(/<\/script>/g) || []).length, 1, 'only the end of our own data');
  const data = JSON.parse(html.match(/data-mp-data>([\s\S]*?)<\/script>/)[1]);
  assert.equal(data.options[0].label, EVIL, 'and the script still reads the real text');
});
await check('no fixed ids and no handlers inside the HTML, so several fit on one page', () => {
  const html = modelPicker({ name: 'm', title: 'T', options: chatEntries(CHAT), selected: ['alpha-1'], textName: 't', table: { heads: ['x'], cells: () => ['y'] } });
  assert.doesNotMatch(html, /\sid="|\son[a-z]+="/);
});
await check('the hidden field holds what is saved: a list in its order, or one plain id', () => {
  assert.equal(fieldOf(modelPicker({ name: 'm', title: 'T', options: chatEntries(CHAT), selected: ['qwen9-max', 'alpha-1'] }), 'm'), '["qwen9-max","alpha-1"]');
  assert.equal(fieldOf(modelPicker({ name: 'm', title: 'T', single: true, options: chatEntries(CHAT), selected: ['qwen9-max'] }), 'm'), 'qwen9-max');
  assert.equal(fieldOf(modelPicker({ name: 'm', title: 'T', single: true, none: 'Off', options: chatEntries(CHAT), selected: [''] }), 'm'), '');
});
await check('without JavaScript there is a plain field to change the choice', () => {
  const html = (o) => modelPicker({ name: 'm', title: 'T', textName: 'm_text', options: chatEntries(CHAT), ...o }).match(/<noscript>[\s\S]*<\/noscript>/)[0];
  assert.match(html({ selected: ['qwen9-max', 'alpha-1'] }), /<input type="text" name="m_text" value="qwen9-max, alpha-1">/);
  const one = html({ single: true, custom: false, none: 'Off', selected: ['old-model'] });
  assert.match(one, /<select name="m"><option value="">Off<\/option><option value="old-model" selected>/, 'a saved model stays in the list, or the next Save changes it');
  assert.match(html({ single: true, selected: ['qwen9-max'] }), /<input type="text" name="m" value="qwen9-max">/);
});
await check('a chosen model that is gone is marked; a list that could not be read says nothing about it', () => {
  const lost = modelPicker({ name: 'm', title: 'T', options: chatEntries(CHAT), selected: ['old-model', 'grok-9'] });
  assert.match(lost, /old-model<\/span><span class="mp-tag">not in the live list/);
  assert.match(lost, /Grok 9<\/span><span class="mp-tag">not available now/);
  assert.match(lost, /\(10 available\)/);
  const unread = modelPicker({ name: 'm', title: 'T', options: [], selected: ['old-model'] });
  assert.doesNotMatch(unread, /class="mp-tag"/); assert.match(unread, /\(the live list could not be read\)/);
  assert.match(modelPicker({ name: 'm', title: 'T', options: [], selected: ['old-model'], read: true }), /class="mp-tag">not in the live list/);
});
await check('makers and prices: an unknown price stays empty, and is never 0', () => {
  assert.deepEqual(['gpt-7', 'o5-mini', 'claude-x', 'deepseek-v9', 'something-else'].map(makerOf), ['OpenAI (GPT)', 'OpenAI (GPT)', 'Anthropic (Claude)', 'DeepSeek', 'Other']);
  assert.equal(chatPriceText({ input_per_mtok: 0.4, output_per_mtok: 2 }), '$0.40 / $2.00');
  assert.equal(chatPriceText({ input_per_mtok: 0.0375, output_per_mtok: 12.5 }), '$0.0375 / $12.50');
  assert.equal(chatPriceText({ input_per_mtok: 0, output_per_mtok: 0 }), '$0.00 / $0.00');
  for (const p of [undefined, null, {}, { input_per_mtok: 1 }, { input_per_mtok: null, output_per_mtok: 2 }]) assert.equal(chatPriceText(p), '');
  assert.deepEqual(chatEntries([null, { id: '' }, { id: 5 }, { id: 'a' }]).map((e) => e.id), ['a'], 'a broken row costs one row');
  assert.deepEqual(chatEntries(undefined), []);
});
await check('every script the panel sends can be read by a browser, and is asked for by a page that exists', () => {
  const server = readFileSync(join(HERE, 'server.mjs'), 'utf8');
  const names = server.match(/PAGE_SCRIPTS = Object\.fromEntries\(\[([^\]]+)\]/)[1].match(/[a-z-]+\.js/g);
  assert.ok(names.includes('model-picker.js') && names.length >= 4, names.join());
  const pages = readdirSync(HERE).filter((f) => f.endsWith('.mjs') && !f.endsWith('-test.mjs')).map((f) => readFileSync(join(HERE, f), 'utf8')).join('\n');
  for (const f of names) {
    new Function(readFileSync(join(HERE, f), 'utf8'));                     // compiles, never runs
    assert.ok(pages.includes(`/${f}" defer></script>`), f + ' is used nowhere');
  }
  assert.match(modelPickerAssets('/x"y'), /src="\/x&quot;y\/model-picker\.js" defer/);
});

// ---- in a browser -----------------------------------------------------------------------------------

if (BROWSER) {
  if (existsSync(BROWSER_EXE)) await inTheBrowser();
  else { bad += 1; console.log('  FAIL no browser at', BROWSER_EXE, '(set PANEL_TEST_BROWSER)'); }
} else console.log('  (not run: the picker in a real browser. Add --browser.)');

console.log(bad ? `\n${bad} FAILED, ${n} passed` : `\nALL ${n} PASSED`);
process.exit(bad ? 1 : 0);

async function inTheBrowser() {
  const TMP = mkdtempSync(join(tmpdir(), 'picker-'));
  const DATA = join(TMP, 'data');
  mkdirSync(DATA);
  const HOST = '178.105.178.27';
  const readJson = (f) => JSON.parse(readFileSync(join(DATA, f), 'utf8'));
  const now = () => new Date().toISOString();

  // What the server of @PCoinPCNBot reported. `report` changes it, as the next report would.
  const agent = {
    key: 'group-answer', model: 'gpt-7-test', fallback: 'deepseek-v9,old-model', models: ['gpt-7-test', 'deepseek-v9', 'old-model'], live: true, mode: 'live',
    disabled: false, timer_active: true, available_models: CHAT, models_at: now(), prompt_truncated: false, prompt_at: now(), prompt_sha256: 'c0ffee',
    prompt: 'You are the PCoin Assistant.\nAnswer in the language of the question.\n' + 'Never promise anything.\n'.repeat(20),
    settings: { mode: 'live', second_after: 25, wait_private: 0, wait_direct: 600, wait_group: 900, private_per_user_hour: 20, private_cooldown: 0,
      per_user_hour: 6, user_cooldown: 30, per_hour: 30, max_per_run: 3, max_age_seconds: 21600, max_tokens: 10000 },
    speed: { days: 7, all: { n: 41, draft_p50: 22, draft_p90: 60, answer_p50: 625, answer_p90: 860 },
      private: { n: 12, draft_p50: 9, draft_p90: 31, answer_p50: 11, answer_p90: 40 }, group: { n: 29, draft_p50: 25, draft_p90: 66, answer_p50: 641, answer_p90: null } },
    sync: { config_rev: 'r0', prompt_rev: 'p0', refresh_id: 'f0', last_test: { id: 't0', model: 'deepseek-v9', ok: false, error: 'HTTP 400', latency_ms: 812, at: now() } },
    last_run: Math.floor(Date.now() / 1000) - 12, queued: 521, held: 243,
    actions: [
      { at: Math.floor(Date.now() / 1000) - 90000, action: 'something-new', who: 'old bot', asked: 'An action this page does not know' },
      { at: Math.floor(Date.now() / 1000) - 7200, action: 'queued-for-approval', where: 'group', took: 24, wait: 600, who: '@somebody', asked: 'How do I mine PCN on Windows?', answer: 'Install the PCoin app and press Start. It mines with your processor.', model: 'gpt-7-test', confidence: 'high' },
      { at: Math.floor(Date.now() / 1000) - 3600, action: 'queued-for-approval', where: 'discord', took: 31, wait: null, hold: 'asking for money, refund, or missing payout', who: 'someone', asked: 'Where is my payout?', answer: 'Please tell us your payout address, the team will check it.', model: 'deepseek-v9', confidence: 'low' },
      { at: Math.floor(Date.now() / 1000) - 3500, action: 'passed-to-owner', where: 'private', reason: 'asking for money, refund, or missing payout', who: 'a person', asked: 'I sent PCN to a wrong address' },
      { at: Math.floor(Date.now() / 1000) - 300, action: 'queued-for-approval', where: 'private', took: 8, wait: 0, who: 'a person', asked: 'What is the block time?', answer: '600 seconds, ten minutes.', model: 'gpt-7-test', confidence: 'high' },
    ],
  };
  const report = (change = () => {}) => { change(agent); writeFileSync(join(DATA, 'ai.json'), JSON.stringify({ [HOST]: { at: now(), hostname: 'x', agents: [agent] } })); };
  report();
  writeFileSync(join(DATA, 'controls.json'), JSON.stringify({ group_answer_config: { rev: 'r0', at: now(), by: 'admin-panel', applied: true } }));

  // The admin API of @PcoinAiBot. It takes what is saved, the way the bot does.
  const DEFAULTS = { chatModel: 'copilot-free', chatModelFallbacks: ['mimo-v9', 'glm-9'], userChatModels: ['gpt-7-test', 'qwen9-max', 'gone-model'], chatPrompt: 'My own instructions.',
    chatPerHour: 30, chatDailyBudget: 2000, chatMaxChars: 4000, historyMax: 30, pictureModel: 'pic-a', videoModel: 'vid-a', videoSeconds: 9, videoResolution: '720P', videoEditModel: 'edit-a', margin: 1, cardTtlHours: 24 };
  const settings = { ...DEFAULTS };
  const got = [];                                                          // every POST: [path, body]
  const choices = {
    chatCatalog: CHAT, chatSource: 'live', listingFresh: true,
    picture: [{ id: 'pic-a', label: 'Picture A', price: '$0.02', editPrice: '$0.03' }, { id: 'pic-b', label: 'Picture B', price: '$0.05', editPrice: null }],
    video: [{ id: 'vid-a', label: 'Video A', durations: { min: 1, max: 15 }, resolutions: [{ id: '480P', perSecond: '$0.04' }, { id: '720P', perSecond: '$0.07' }], fromPhoto: true },
      { id: 'vid-b', label: 'Video B', durations: { min: 4, max: 8 }, resolutions: [{ id: '1080P', perSecond: '$0.2' }], fromPhoto: false }],
    videoEdit: [{ id: 'edit-a', label: 'Edit A', resolutions: [{ id: '720P', perSecond: '$0.09', addedPerSecond: '$0.07', readPerSecond: '$0.02' }] }],
  };
  const bot = createServer((q, a) => {
    let b = '';
    q.on('data', (c) => { b += c; });
    q.on('end', () => {
      const path = q.url.split('?')[0];
      if (q.method === 'POST') {
        const body = JSON.parse(b);
        got.push([path, body]);
        if (path === '/admin/settings') {
          for (const k of Object.keys(DEFAULTS)) if (body[k] !== undefined) settings[k] = body[k];
          if (body.chatModels) { settings.chatModel = body.chatModels[0]; settings.chatModelFallbacks = body.chatModels.slice(1); }
        }
      }
      a.setHeader('content-type', 'application/json');
      a.end(JSON.stringify({
        '/admin/settings': { settings, defaults: DEFAULTS, choices, chatHealth: { model: 'copilot-free', ok: true, why: null, at: Math.floor(Date.now() / 1000) }, stats: {} },
        '/admin/users': { users: [{ chat_id: 1, name: 'A user' }] }, '/admin/jobs': { jobs: [] }, '/admin/test-chat': { ok: true },
        '/admin/chat-models': { ok: true, source: 'live', fetchedAt: now(), error: null, models: CHAT },
      }[path] || {}));
    });
  });
  await new Promise((r) => bot.listen(0, '127.0.0.1', r));
  const freePort = () => new Promise((r) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

  // The panel itself, with a session that exists already.
  const sid = randomBytes(32).toString('base64url'), port = await freePort(), SITE = `http://127.0.0.1:${port}`;
  writeFileSync(join(TMP, 'sessions.json'), JSON.stringify({ [sid]: { at: Date.now(), ip: '127.0.0.1' } }));
  writeFileSync(join(TMP, 'upstream.json'), JSON.stringify({ pcnaibot: { url: `http://127.0.0.1:${bot.address().port}`, token: 't' } }));
  const panel = spawn(process.execPath, [join(HERE, 'server.mjs')], { cwd: HERE, stdio: ['ignore', 'pipe', 'pipe'], env: {
    ...process.env, ADMIN_PORT: String(port), ADMIN_ROOT: '1', ADMIN_PREFIX: '', ADMIN_DATA: DATA, ADMIN_CRED: join(TMP, 'credential.json'),
    ADMIN_SESSION_FILE: join(TMP, 'sessions.json'), ADMIN_ALLOW_FILE: join(TMP, 'allowed-ips.json'), ADMIN_INGEST: join(TMP, 'ingest.json'),
    ADMIN_UPSTREAM: join(TMP, 'upstream.json'), PCOIN_NOTIFY: 'no-such-notifier' } });
  let log = '';
  panel.stdout.on('data', (d) => { log += d; }); panel.stderr.on('data', (d) => { log += d; });

  const PROFILE = join(TMP, 'profile');
  mkdirSync(PROFILE);
  const browser = spawn(BROWSER_EXE, ['--headless=new', '--remote-debugging-port=0', '--user-data-dir=' + PROFILE, '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--disable-sync', '--disable-background-networking', '--disable-component-update', '--window-size=1400,1000', 'about:blank'], { stdio: 'ignore' });
  let ws = null;
  try {
    let url = null;
    for (let i = 0; i < 80 && !(url && /pcoin-admin on/.test(log)); i++) {
      await sleep(250);
      try { const [p, path] = readFileSync(join(PROFILE, 'DevToolsActivePort'), 'utf8').split(/\r?\n/); if (path) url = `ws://127.0.0.1:${p}${path}`; } catch { /* not yet */ }
    }
    assert.ok(url, 'the browser did not start'); assert.match(log, /pcoin-admin on/);
    ws = new WebSocket(url);
    await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });

    // ---- a small driver over the DevTools protocol
    let seq = 0, S;
    const calls = new Map(), problems = [], drags = [];
    ws.onmessage = (m) => {
      const x = JSON.parse(m.data);
      if (x.id) { const c = calls.get(x.id); calls.delete(x.id); if (x.error) c?.j(new Error(x.error.message)); else c?.r(x.result); return; }
      if (x.method === 'Input.dragIntercepted') drags.push(x.params.data);
      if (x.method === 'Runtime.exceptionThrown') problems.push(x.params.exceptionDetails.exception?.description || x.params.exceptionDetails.text);
      if (x.method === 'Log.entryAdded' && x.params.entry.level === 'error') problems.push(`${x.params.entry.text} ${x.params.entry.url || ''}`);
      if (x.method === 'Page.javascriptDialogOpening') problems.push('a dialog of the browser: ' + x.params.message);
    };
    const cdp = (method, params = {}) => new Promise((r, j) => { const id = ++seq; calls.set(id, { r, j }); ws.send(JSON.stringify({ id, method, params, ...(S ? { sessionId: S } : {}) })); });
    const { targetId } = await cdp('Target.createTarget', { url: 'about:blank' });
    S = (await cdp('Target.attachToTarget', { targetId, flatten: true })).sessionId;
    for (const d of ['Network', 'Runtime', 'Log', 'Page']) await cdp(`${d}.enable`);
    await cdp('Network.setCookie', { name: 'pcadm', value: sid, url: SITE, path: '/', httpOnly: true });
    const HELP = `var P = (name) => document.querySelector('[data-mp-value][name="' + name + '"]').closest('[data-mp]');
      var chips = (name) => [...P(name).querySelectorAll('[data-mp-chip]')].map((c) => c.dataset.mpChip);
      var act = (name, id, what) => [...P(name).querySelectorAll('[data-mp-chip]')].find((c) => c.dataset.mpChip === id).querySelector('[data-mp-act=' + what + ']');
      var item = (name, id) => [...P(name).querySelectorAll('[data-mp-item]')].find((c) => c.dataset.mpItem === id);
      var seen = (e) => !!e && e.checkVisibility();`;
    const js = async (code) => {
      const r = await cdp('Runtime.evaluate', { expression: `${HELP} ${code}`, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error('in the page: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text) + '\n' + code);
      return r.result.value;
    };
    // Only in a page that is there completely: the text comes before the scripts of the page have run.
    const until = async (code, what = code, ms = 12000) => {
      for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(60)) { try { if (await js(`document.readyState === 'complete' && !!(${code})`)) return; } catch { /* the page is loading */ } }
      throw new Error('did not happen: ' + what);
    };
    const go = async (path) => { await cdp('Page.navigate', { url: 'about:blank' }); await cdp('Page.navigate', { url: SITE + path }); await until(`location.pathname + location.hash === ${JSON.stringify(path)} && !!document.querySelector('.layout')`, path); };
    const place = async (what) => {
      const r = await js(`(() => { const e = ${what}; e.scrollIntoView({ block: 'center' }); const b = e.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2, w: b.width }; })()`);
      assert.ok(r.w > 0, 'not to be seen: ' + what);
      return r;
    };
    const mouse = (type, { x, y }, more = {}) => cdp('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1, ...more });
    const click = async (what) => { const at = await place(what); await mouse('mousePressed', at); await mouse('mouseReleased', at); };
    const KEYS = { Enter: 13, Escape: 27, Tab: 9, ArrowDown: 40, ArrowUp: 38, End: 35, Home: 36, ' ': 32 };
    const press = async (key, modifiers = 0) => {
      const k = { key, code: key === ' ' ? 'Space' : key, windowsVirtualKeyCode: KEYS[key], modifiers };
      await cdp('Input.dispatchKeyEvent', { type: 'keyDown', ...k, ...(key === 'Enter' ? { text: '\r' } : key === ' ' ? { text: ' ' } : {}) });
      await cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...k });
    };
    const type = (text) => cdp('Input.insertText', { text });
    const value = (name) => js(`P('${name}').querySelector('[data-mp-value]').value`);
    const list = async (name) => { const v = JSON.parse(await value(name)); assert.deepEqual(await js(`chips('${name}')`), v, 'the chips and the hidden field say the same'); return v; };
    const status = (name) => js(`P('${name}').querySelector('[data-mp-status]').textContent`);
    const isOpen = (name) => js(`seen(P('${name}').querySelector('[data-mp-panel]'))`);
    const focus = () => js(`(document.activeElement.dataset.mpAct || '') + '|' + (document.activeElement.closest('[data-mp-chip]')?.dataset.mpChip || document.activeElement.name || document.activeElement.className)`);
    const OPEN = (name) => `P('${name}').querySelector('[data-mp-open]')`;
    const M = 'models_json';

    // ---- /pcoinbot: a list with a table under it
    await go('/pcoinbot');
    await check('the page opens with the saved models, in their order', async () => {
      assert.deepEqual(await list(M), ['gpt-7-test', 'deepseek-v9', 'old-model']);
      assert.match(await js(`${OPEN(M)}.textContent`), /3 chosen, 10 available/);
      assert.equal(await js(`act('${M}', 'gpt-7-test', 'first')`), null, 'number 1 has no "make first"');
      assert.equal(await isOpen(M), false);
    });
    await check('open: the list is grouped by maker, a lost model has its own group on top, the search has the focus', async () => {
      await click(OPEN(M));
      assert.equal(await isOpen(M), true);
      assert.equal(await js(`document.activeElement.hasAttribute('data-mp-search')`), true);
      const groups = await js(`[...P('${M}').querySelectorAll('.mp-group')].map((g) => g.textContent)`);
      assert.equal(groups[0], 'Saved, but not in the live list (1)'); assert.equal(groups.at(-1), 'Other (1)', 'a model of an unknown maker comes last');
      assert.ok(groups.includes('DeepSeek (2)') && groups.includes('OpenAI (GPT) (2)'), groups.join());
      assert.deepEqual(await js(`[...P('${M}').querySelectorAll('.mp-item.on')].map((r) => [r.dataset.mpItem, r.querySelector('.mp-num').textContent])`), [['old-model', '3'], ['gpt-7-test', '1'], ['deepseek-v9', '2']]);
      assert.match(await js(`item('${M}', 'qwen9-max').textContent`), /Qwen9 Max qwen9-max\$0\.80 \/ \$3\.20/);
    });
    await check('search finds by name, id and maker', async () => {
      const found = () => js(`[...P('${M}').querySelectorAll('[data-mp-item]')].map((r) => r.dataset.mpItem)`);
      await type('deepseek fast'); assert.deepEqual(await found(), ['deepseek-v9-fast']);
      await js(`P('${M}').querySelector('[data-mp-search]').select()`); await type('alibaba'); assert.deepEqual(await found(), ['qwen9-max']);
      await js(`P('${M}').querySelector('[data-mp-search]').select()`); await type('nothing like it'); assert.deepEqual(await found(), []);
      assert.match(await js(`P('${M}').querySelector('[data-mp-list]').textContent`), /No model fits this search/);
      await js(`P('${M}').querySelector('[data-mp-search]').select()`); await type('qwen');
    });
    await check('add with the mouse: the last place, the list stays open, the table gets its row', async () => {
      assert.equal(await js(`seen([...P('${M}').querySelectorAll('[data-mp-row]')].find((r) => r.dataset.id === 'qwen9-max'))`), false);
      await click(`item('${M}', 'qwen9-max')`);
      assert.deepEqual(await list(M), ['gpt-7-test', 'deepseek-v9', 'old-model', 'qwen9-max']);
      assert.equal(await isOpen(M), true); assert.equal(await status(M), 'Qwen9 Max is now number 4.');
      assert.equal(await js(`seen([...P('${M}').querySelectorAll('[data-mp-row]')].find((r) => r.dataset.id === 'qwen9-max'))`), true);
      assert.equal(await js(`seen(P('${M}').querySelector('[data-mp-dirty]'))`), true, '"changed, not saved yet"');
      assert.equal(await js(`seen(document.querySelector('[data-unsaved="the settings"] [data-unsaved-mark]'))`), true, 'and next to Save');
    });
    await check('take the tick away: it is removed', async () => {
      await click(`item('${M}', 'qwen9-max')`);
      assert.deepEqual(await list(M), ['gpt-7-test', 'deepseek-v9', 'old-model']);
      assert.equal(await js(`seen(P('${M}').querySelector('[data-mp-dirty]'))`), false, 'the choice is the saved one again');
    });
    await check('keyboard: Enter goes into the list and ticks, arrows move, Escape closes and gives the focus back', async () => {
      await js(`(() => { const s = P('${M}').querySelector('[data-mp-search]'); s.focus(); s.select(); })()`); await type('gpt');
      await press('Enter'); assert.equal(await js(`document.activeElement.value`), 'gpt-7-test');
      await press('ArrowDown'); assert.equal(await js(`document.activeElement.value`), 'gpt-7-mini');
      await press('Enter'); assert.deepEqual(await list(M), ['gpt-7-test', 'deepseek-v9', 'old-model', 'gpt-7-mini']);
      await press(' '); assert.deepEqual(await list(M), ['gpt-7-test', 'deepseek-v9', 'old-model']);
      assert.equal(await js(`location.pathname`), '/pcoinbot', 'Enter did not send the form');
      await press('Escape'); assert.equal(await isOpen(M), false);
      assert.equal(await js(`document.activeElement === ${OPEN(M)}`), true);
      await press('Enter'); assert.equal(await isOpen(M), true, 'and Enter opens it again');
      assert.equal(await js(`P('${M}').querySelectorAll('[data-mp-item]').length`), 12, 'with an empty search');
    });
    await check('a click outside closes the list; so does leaving it with the Tab key', async () => {
      await click(`document.querySelector('.main h1')`); assert.equal(await isOpen(M), false);
      await click(OPEN(M)); await js(`P('${M}').querySelector('[data-mp-add]').focus()`); await press('Tab'); assert.equal(await isOpen(M), false);
    });
    await check('the buttons on the chips: later, earlier, make first, remove. The focus stays with the model', async () => {
      await click(`act('${M}', 'gpt-7-test', 'right')`); assert.deepEqual(await list(M), ['deepseek-v9', 'gpt-7-test', 'old-model']);
      assert.equal(await focus(), 'right|gpt-7-test');
      await press('Enter'); assert.deepEqual(await list(M), ['deepseek-v9', 'old-model', 'gpt-7-test'], 'and again with the keyboard');
      assert.equal(await focus(), 'first|gpt-7-test', 'the last one has no "later"');
      await click(`act('${M}', 'gpt-7-test', 'left')`); assert.deepEqual(await list(M), ['deepseek-v9', 'gpt-7-test', 'old-model']);
      await click(`act('${M}', 'old-model', 'first')`); assert.deepEqual(await list(M), ['old-model', 'deepseek-v9', 'gpt-7-test']);
      await click(`act('${M}', 'old-model', 'remove')`); assert.deepEqual(await list(M), ['deepseek-v9', 'gpt-7-test']);
    });
    await check('drag and drop: the last one onto the first one', async () => {
      await cdp('Input.setInterceptDrags', { enabled: true });
      const chip = (id) => `[...P('${M}').querySelectorAll('[data-mp-chip]')].find((c) => c.dataset.mpChip === '${id}').querySelector('.mp-name')`;
      const from = await place(chip('gpt-7-test')), to = await place(chip('deepseek-v9')), at = await place(chip('gpt-7-test'));
      assert.ok(Math.abs(from.x - at.x) < 2);
      await mouse('mousePressed', at); await mouse('mouseMoved', { x: at.x - 8, y: at.y }, { buttons: 1 }); await mouse('mouseMoved', { x: at.x - 20, y: at.y }, { buttons: 1 });
      for (let i = 0; i < 40 && !drags.length; i++) await sleep(50);
      assert.equal(drags.length, 1, 'the browser started a drag');
      const target = await js(`(() => { const b = ${chip('deepseek-v9')}.getBoundingClientRect(); return { x: b.x + 5, y: b.y + b.height / 2 }; })()`);
      assert.ok(to.x > 0);
      for (const step of ['dragEnter', 'dragOver']) await cdp('Input.dispatchDragEvent', { type: step, ...target, data: drags[0] });
      assert.equal(await js(`document.querySelectorAll('.mp-chip.drag-over').length`), 1, 'the place is marked');
      await cdp('Input.dispatchDragEvent', { type: 'drop', ...target, data: drags[0] });
      await mouse('mouseReleased', target); await cdp('Input.setInterceptDrags', { enabled: false });
      assert.deepEqual(await list(M), ['gpt-7-test', 'deepseek-v9']);
      assert.equal(await js(`document.querySelectorAll('.drag-over, .dragging').length`), 0);
    });
    await check('a model by its id: a wrong one is refused, a right one is added and marked, twice is refused', async () => {
      await click(OPEN(M));
      const byHand = async (id) => { await js(`(() => { const f = P('${M}').querySelector('[data-mp-custom]'); f.focus(); f.select(); })()`); await type(id); await press('Enter'); };
      await byHand('not a model'); assert.match(await status(M), /not a model id/);
      await byHand('hand-made/1.0'); assert.deepEqual(await list(M), ['gpt-7-test', 'deepseek-v9', 'hand-made/1.0']);
      assert.match(await status(M), /The live list does not have it/);
      assert.equal(await js(`item('${M}', 'hand-made/1.0').classList.contains('on')`), true, 'it is in the open list too');
      const row = await js(`(() => { const r = [...P('${M}').querySelectorAll('[data-mp-row]')].find((x) => x.dataset.id === 'hand-made/1.0'); return [seen(r), r.querySelector('code').textContent, r.querySelector('[data-pb-test]').value]; })()`);
      assert.deepEqual(row, [true, 'hand-made/1.0', 'hand-made/1.0']);
      await byHand('gpt-7-test'); assert.match(await status(M), /chosen already/);
    });
    await check('at least 1, at most 9', async () => {
      for (const id of ['alpha-1', 'gpt-7-mini', 'deepseek-v9-fast', 'qwen9-max', 'glm-9', 'kimi-k9']) await click(`item('${M}', '${id}')`);
      assert.equal((await list(M)).length, 9);
      await click(`item('${M}', 'mimo-v9')`);
      assert.match(await status(M), /At most 9 models/); assert.equal((await list(M)).length, 9);
      assert.equal(await js(`item('${M}', 'mimo-v9').querySelector('input').checked`), false, 'the tick is gone again');
      for (const id of (await list(M)).slice(1)) await click(`act('${M}', '${id}', 'remove')`);
      assert.deepEqual(await list(M), ['gpt-7-test']); assert.equal(await isOpen(M), true, 'the list stays open while the chips are used');
      await click(`act('${M}', 'gpt-7-test', 'remove')`); assert.match(await status(M), /One model has to stay/); assert.deepEqual(await list(M), ['gpt-7-test']);
    });
    await check('test a model without leaving the page: nothing that was changed is lost, the answer appears', async () => {
      const row = (id) => `[...P('${M}').querySelectorAll('[data-mp-row]')].find((r) => r.dataset.id === '${id}')`;
      await press('Escape');
      await click(`${row('gpt-7-test')}.querySelector('[data-pb-test]')`);
      await until(`${row('gpt-7-test')}.querySelector('[data-pb-result]').textContent.startsWith('asked for')`);
      for (let i = 0; i < 40 && !readJson('controls.json').group_answer_test; i++) await sleep(50);
      const want = readJson('controls.json').group_answer_test;
      assert.equal(want.model, 'gpt-7-test'); assert.equal(want.applied, false);
      report((a) => { a.sync.last_test = { id: want.id, model: 'gpt-7-test', ok: true, latency_ms: 2140, reply: 'OK', at: now() }; });
      await until(`/^answered in 2\\.1 s/.test(${row('gpt-7-test')}.querySelector('[data-pb-result]').textContent)`, 'the result');
      assert.deepEqual(await list(M), ['gpt-7-test'], 'the change is still there');
      assert.equal(await js(`${row('gpt-7-test')}.querySelector('[data-pb-test]').disabled`), false);
    });
    await check('leaving with unsaved changes asks first, in the page', async () => {
      const asks = `document.querySelector('.xconfirm-msg')`;
      await click(`document.querySelector('.sidebar a[href="/approvals"]')`);
      await until(`!!${asks}`); assert.match(await js(`${asks}.textContent`), /You changed the settings and did not save it\. Leave this page anyway\?/);
      await click(`document.querySelector('.xconfirm-cancel')`); assert.equal(await js(`location.pathname`), '/pcoinbot');
      await click(`document.querySelector('button[form="pb-refresh"]')`);
      await until(`!!${asks}`); assert.match(await js(`${asks}.textContent`), /If you go on, that change is lost/);
      await press('Escape'); await until(`!${asks}`); assert.equal('group_answer_refresh_models' in readJson('controls.json'), false, 'nothing was asked for');
    });
    await check('save: exactly the chosen order and the waiting times in seconds, shown as not yet confirmed', async () => {
      await click(OPEN(M)); await click(`item('${M}', 'kimi-k9')`); await press('Escape');
      await click(`act('${M}', 'kimi-k9', 'first')`);
      await js(`(() => { const f = document.querySelector('[name=wait_direct_min]'); f.focus(); f.select(); })()`); await type('2.5');
      await click(`document.querySelector('[data-unsaved="the settings"] .xf-bar button')`);
      await until(`location.hash === '#settings' && /Asked for, not yet confirmed/.test(document.querySelector('#settings').textContent)`);
      const c = readJson('controls.json').group_answer_config;
      assert.deepEqual([c.models, c.wait_private, c.wait_direct, c.wait_group, c.mode, c.applied], [['kimi-k9', 'gpt-7-test'], 0, 150, 900, 'live', false]);
      assert.deepEqual(await list(M), ['kimi-k9', 'gpt-7-test'], 'the form shows what was asked for');
    });
    await check('as soon as the server confirms it, the page says so by itself', async () => {
      report((a) => { a.models = ['kimi-k9', 'gpt-7-test']; a.settings.wait_direct = 150; a.sync.config_rev = readJson('controls.json').group_answer_config.rev; a.sync.config_applied_at = now(); });
      await until(`/Confirmed: the bot uses these settings since/.test(document.querySelector('#settings').textContent)`);
      assert.equal(await js(`document.querySelectorAll('[data-pb-asked]').length`), 0);
    });
    await check('instructions: find, and undo', async () => {
      await js(`document.querySelector('[data-pb-find]').focus()`); await type('language'); await press('Enter');
      assert.equal(await js(`(() => { const t = document.querySelector('[data-pb-text]'); return t.value.slice(t.selectionStart, t.selectionEnd); })()`), 'language');
      await type('tongue'); assert.match(await js(`document.querySelector('[data-pb-text]').value`), /in the tongue of the question/);
      await until(`seen(document.querySelector('[data-unsaved="the instructions"] [data-unsaved-mark]'))`);
      await click(`document.querySelector('[data-pb-undo]')`); assert.match(await js(`document.querySelector('[data-pb-text]').value`), /in the language of the question/);
      await until(`!seen(document.querySelector('[data-unsaved="the instructions"] [data-unsaved-mark]'))`);
    });
    if (SHOTS) await shots('pcoinbot', '/pcoinbot', M);

    // ---- /pcnaibot/chat: three pickers on one page
    await go('/pcnaibot/chat');
    await check('three pickers on one page: opening one closes the other, and each keeps its own choice', async () => {
      await click(OPEN('model')); assert.equal(await isOpen('model'), true); await click(OPEN('paid_json'));
      assert.deepEqual([await isOpen(M), await isOpen('paid_json'), await isOpen('model')], [false, true, false]);
      await click(`item('paid_json', 'deepseek-v9')`);
      assert.deepEqual(await list('paid_json'), ['gpt-7-test', 'qwen9-max', 'gone-model', 'deepseek-v9']);
      assert.deepEqual(await list(M), ['copilot-free', 'mimo-v9', 'glm-9']); assert.equal(await value('model'), 'copilot-free');
    });
    await check('a paid model needs a price, and the free one cannot be sold: neither can be added', async () => {
      for (const [id, why] of [['mimo-v9', 'OonaCode gives no price'], ['copilot-free', 'it is the free model'], ['grok-9', 'not served right now']]) {
        assert.match(await js(`item('paid_json', '${id}').textContent`), new RegExp(why));
        assert.equal(await js(`item('paid_json', '${id}').querySelector('input').disabled`), true);
        await click(`item('paid_json', '${id}')`);
      }
      assert.equal((await list('paid_json')).length, 4);
      assert.match(await js(`P('paid_json').querySelector('.mp-table').textContent`), /gone-model\s*users do not see it: not in OonaCode's list/);
    });
    await check('one model: choosing another replaces it and closes the list', async () => {
      await click(OPEN('model')); await click(`item('model', 'glm-9')`);
      assert.equal(await value('model'), 'glm-9'); assert.equal(await isOpen('model'), false); assert.deepEqual(await js(`chips('model')`), ['glm-9']);
      assert.equal(await js(`document.activeElement === ${OPEN('model')}`), true);
      await click(OPEN('model')); await click(`item('model', 'glm-9')`); assert.equal(await isOpen('model'), false, 'the same one again only closes it');
      assert.equal(await js(`seen(P('model').querySelector('[data-mp-dirty]'))`), false, 'a test is never saved');
    });
    await check('save: the bot gets the same fields as before, in the new order', async () => {
      await click(`act('paid_json', 'gone-model', 'remove')`); await click(`act('paid_json', 'deepseek-v9', 'first')`); await click(`act('${M}', 'glm-9', 'left')`);
      await click(`document.querySelector('[data-unsaved="the models and limits"] .xf-bar button')`);
      await until(`/Chat agent settings saved/.test(document.body.textContent)`);
      assert.deepEqual(got.pop(), ['/admin/settings', { chatModels: ['copilot-free', 'glm-9', 'mimo-v9'], chatModel: 'copilot-free', chatModelFallback: 'glm-9',
        chatPerHour: '30', chatDailyBudget: '2000', chatMaxChars: '4000', historyMax: '30', userChatModels: ['deepseek-v9', 'gpt-7-test', 'qwen9-max'] }]);
      assert.deepEqual(await list('paid_json'), ['deepseek-v9', 'gpt-7-test', 'qwen9-max']);
    });
    await check('the test asks the chosen model; the instructions and their reset send no paid list', async () => {
      await click(OPEN('model')); await click(`item('model', 'kimi-k9')`); await click(`[...document.querySelectorAll('button')].find((b) => b.textContent === 'Test this model')`);
      await until(`/kimi-k9 answered with a tool call/.test(document.body.textContent)`); assert.deepEqual(got.pop(), ['/admin/test-chat', { model: 'kimi-k9' }]);
      await js(`(() => { const t = document.querySelector('[name=chatPrompt]'); t.focus(); t.select(); })()`); await type('Other words.');
      await click(`[...document.querySelectorAll('button')].find((b) => b.textContent === 'Save instructions')`);
      await until(`/Chat agent settings saved/.test(document.body.textContent)`);
      const chat = { chatModels: ['copilot-free', 'glm-9', 'mimo-v9'], chatModel: 'copilot-free', chatModelFallback: 'glm-9', chatPerHour: '30', chatDailyBudget: '2000', chatMaxChars: '4000', historyMax: '30' };
      assert.deepEqual(got.pop(), ['/admin/settings', { ...chat, chatPrompt: 'Other words.' }]);
      await click(`[...document.querySelectorAll('button')].find((b) => b.textContent === 'Reset to the built-in ones')`);
      await until(`!!document.querySelector('.xconfirm-ok')`); await click(`document.querySelector('.xconfirm-ok')`);
      await until(`/The instructions were reset/.test(document.body.textContent)`); assert.deepEqual(got.pop(), ['/admin/settings', { ...chat, chatPromptReset: true }]);
    });
    if (SHOTS) await shots('pcnaibot-chat', '/pcnaibot/chat', 'paid_json');

    // ---- /pcnaibot/studio: one model each
    await go('/pcnaibot/studio');
    await check('another video model brings its own resolutions and lengths', async () => {
      await click(OPEN('videoModel')); assert.match(await js(`item('videoModel', 'vid-a').textContent`), /\$0\.04 at 480P, \$0\.07 at 720P/);
      assert.equal(await js(`P('videoModel').querySelectorAll('.mp-group').length`), 0, 'only unknown makers: no heading "Other"');
      await click(`item('videoModel', 'vid-b')`); assert.equal(await value('videoModel'), 'vid-b');
      assert.deepEqual(await js(`(() => { const s = document.querySelector('[name=videoSeconds]'), r = document.querySelector('[name=videoResolution]'); return [r.value, r.options.length, s.value, s.min, s.max]; })()`), ['1080P', 1, '8', '4', '8']);
    });
    await check('"off" is a choice of its own, with the button on the chip or from the list', async () => {
      await click(`act('videoEditModel', 'edit-a', 'remove')`); assert.equal(await value('videoEditModel'), '');
      assert.match(await js(`P('videoEditModel').querySelector('[data-mp-chips]').textContent`), /Off: a clip can only be made again/);
      await click(OPEN('videoEditModel')); await click(`item('videoEditModel', 'edit-a')`); assert.equal(await value('videoEditModel'), 'edit-a');
      await click(OPEN('videoEditModel')); await click(`item('videoEditModel', '')`); assert.equal(await value('videoEditModel'), ''); assert.equal(await isOpen('videoEditModel'), false);
      assert.equal(await js(`P('pictureModel').querySelector('[data-mp-act]')`), null, 'a picture model can only be replaced');
    });
    await check('save: the bot gets the same fields as before', async () => {
      await click(OPEN('pictureModel')); await click(`item('pictureModel', 'pic-b')`);
      await click(`document.querySelector('[data-unsaved="the settings"] .xf-bar button')`);
      await until(`/Pictures & video settings saved/.test(document.body.textContent)`);
      assert.deepEqual(got.pop(), ['/admin/settings', { pictureModel: 'pic-b', videoModel: 'vid-b', videoSeconds: '8', videoResolution: '1080P', videoEditModel: '', margin: '1', cardTtlHours: '24' }]);
      assert.equal(await value('videoEditModel'), ''); assert.equal(await js(`document.querySelector('[name=videoResolution]').value`), '1080P');
    });
    if (SHOTS) { Object.assign(settings, DEFAULTS); await shots('pcnaibot-studio', '/pcnaibot/studio', 'videoModel'); }

    // ---- /ai
    await go('/ai#ga-models');
    await check('an old link to the settings ends at the link that took over; the switch works from here', async () => {
      assert.equal(await js(`document.querySelector(':target').getAttribute('href')`), '/pcoinbot#models');
      await click(`[...document.querySelectorAll('button')].find((b) => b.textContent === 'Turn off')`);
      await until(`/ASKED FOR, NOT YET CONFIRMED/.test(document.body.textContent)`); assert.equal(readJson('controls.json').agents['group-answer'].enabled, false);
      assert.equal(await js(`location.pathname`), '/ai');
      report((a) => { a.disabled = true; });
      await until(`!!document.querySelector('.layout') && !/ASKED FOR, NOT YET CONFIRMED/.test(document.body.textContent) && [...document.querySelectorAll('button')].some((b) => b.textContent === 'Turn on')`, 'the new state, by itself');
    });
    if (SHOTS) { report((a) => { a.disabled = false; }); writeFileSync(join(DATA, 'controls.json'), '{}'); await shots('ai', '/ai'); }

    await check('no error in any page, and no box of the browser', () => assert.deepEqual(problems, []));

    // A picture of a whole page, and one with the list of a picker open.
    async function shots(name, path, open) {
      mkdirSync(SHOTS, { recursive: true });
      for (const width of [1400, 420]) {
        const mobile = width < 700;
        await cdp('Emulation.setDeviceMetricsOverride', { width, height: mobile ? 900 : 1000, deviceScaleFactor: 1, mobile });
        await go(path);
        await sleep(300);
        const wide = await js(`document.documentElement.scrollWidth`);
        await check(`${path} fits into ${width} pixels`, () => assert.ok(wide <= width, `it is ${wide} wide`));
        const picture = async (file, clip) => writeFileSync(join(SHOTS, file), Buffer.from((await cdp('Page.captureScreenshot', { format: 'png', ...clip })).data, 'base64'));
        if (open) {
          await click(OPEN(open));
          await js(`P('${open}').scrollIntoView({ block: 'start' })`);
          await sleep(150);
          assert.equal(await isOpen(open), true);
          await picture(`${name}-${width}-open.png`);
          await press('Escape');
          await js(`document.activeElement.blur()`);          // no focus ring in the next picture
        }
        const { cssContentSize: size } = await cdp('Page.getLayoutMetrics');
        await picture(`${name}-${width}.png`, { captureBeyondViewport: true, clip: { x: 0, y: 0, width, height: Math.min(size.height, 12000), scale: 1 } });
      }
      await cdp('Emulation.clearDeviceMetricsOverride');
    }
  } catch (e) {
    bad += 1;
    console.log('  FAIL the browser run stopped:', (e && e.stack) || e, '\n', log.slice(-1500));
  } finally {
    // Our own browser: closed, and killed if it does not go, before its profile is deleted.
    try { ws?.send(JSON.stringify({ id: 1e9, method: 'Browser.close' })); } catch { /* already gone */ }
    for (let i = 0; i < 60 && browser.exitCode === null; i++) await sleep(150);
    if (browser.exitCode === null) { if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(browser.pid), '/T', '/F']); else browser.kill('SIGKILL'); }
    panel.kill();
    bot.close(); bot.closeAllConnections();
    try { rmSync(TMP, { recursive: true, force: true, maxRetries: 20, retryDelay: 300 }); } catch (e) { console.log(`  (${TMP} could not be deleted: ${e.code})`); }
  }
}
