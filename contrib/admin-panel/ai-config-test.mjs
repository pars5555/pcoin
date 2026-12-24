#!/usr/bin/env node
// node contrib/admin-panel/ai-config-test.mjs
//
// The settings of @PCoinPCNBot: what the form of /pcoinbot takes and refuses, what is asked for, confirmed or
// late, what the pages /pcoinbot and /ai show, and the whole way through the real server.mjs: the bot's server
// reports, the owner saves, the bot's server fetches and acknowledges it.
// The picker itself, in a real browser, is in model-picker-test.mjs.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { aiPage } from './ai.mjs';
import { approvalsPage } from './approvals.mjs';
import { settleReports, reportSettled, answeredReplies, reportsPage, saveReports } from './reports.mjs';
import { needsYou } from './needs-you.mjs';
import {
  pcoinbotPage, pcoinbotAction, aiPendingStatus, orderedModelsOf,
  parseGroupAnswerConfigForm, parseGroupAnswerPromptForm,
} from './pcoinbot.mjs';
import { hashPassword } from './auth.mjs';

let n = 0, bad = 0;
const check = async (name, fn) => {
  try { await fn(); n += 1; console.log('  ok  ', name); }
  catch (e) { bad += 1; console.log('  FAIL', name, '\n      ', String((e && e.stack) || e).split('\n').slice(0, 9).join('\n       ')); }
};
const params = (obj) => new URLSearchParams(Object.entries(obj).map(([k, v]) => [k, String(v)]));
const HOST = '178.105.178.27';
const iso = (secondsAgo = 0) => new Date(Date.now() - secondsAgo * 1000).toISOString();
const epoch = (secondsAgo = 0) => Math.floor(Date.now() / 1000) - secondsAgo;
const PROMPT = 'You are the PCoin Assistant.\n' + 'Never promise anything.\n'.repeat(20);

// What the bot's server reports. `more` replaces parts of it.
const agent = (more = {}) => ({
  key: 'group-answer', model: 'gpt-7-test', fallback: 'deepseek-v9', models: ['gpt-7-test', 'deepseek-v9'], mode: 'live', live: true,
  disabled: false, timer_active: true, last_run: epoch(12), queued: 521, held: 243, prompt: PROMPT, prompt_at: iso(9000), prompt_sha256: 'c0ffee', prompt_truncated: false,
  settings: { mode: 'live', second_after: 25, wait_private: 0, wait_direct: 600, wait_group: 900, private_per_user_hour: 20, private_cooldown: 0,
    per_user_hour: 6, user_cooldown: 30, per_hour: 30, max_per_run: 3, max_age_seconds: 21600, max_tokens: 10000 },
  available_models: [{ id: 'gpt-7-test', label: 'GPT-7 Test' }, { id: 'deepseek-v9', label: 'DeepSeek V9' }],
  sync: { config_rev: 'r0', prompt_rev: 'p0', refresh_id: 'f0', last_test: { id: 't0', model: 'gpt-7-test', ok: true, latency_ms: 420, reply: 'OK', at: iso(60) } },
  actions: [], ...more,
});
const feedOf = (a, at = iso()) => ({ [HOST]: { at, agents: [a] } });

// The whole form, as /pcoinbot sends it.
const FORM = { action: 'save_config', models_json: '["gpt-7-test","deepseek-v9"]', mode: 'live', second_after: 25, wait_private_min: 0, wait_direct_min: 10, wait_group_min: 15,
  per_user_hour: 6, user_cooldown: 30, per_hour: 30, private_per_user_hour: 20, private_cooldown: 0, max_per_run: 3, max_age_hours: 6, max_tokens: 10000 };
const form = (more = {}) => params({ ...FORM, ...more });

// ---- what the form takes ------------------------------------------------------------------------------

await check('the form becomes exactly the fields of the contract, every number a whole one', () => {
  const p = parseGroupAnswerConfigForm(form());
  assert.deepEqual(p, { ok: true, config: { models: ['gpt-7-test', 'deepseek-v9'], mode: 'live', second_after: 25, wait_private: 0, wait_direct: 600, wait_group: 900,
    per_user_hour: 6, user_cooldown: 30, per_hour: 30, private_per_user_hour: 20, private_cooldown: 0, max_per_run: 3, max_age_seconds: 21600, max_tokens: 10000 } });
});
await check('minutes become seconds, also with a comma, and never a part of a second', () => {
  const wait = (v) => parseGroupAnswerConfigForm(form({ wait_direct_min: v })).config.wait_direct;
  assert.deepEqual(['0', '1', '2.5', '2,5', '0.33', '60'].map(wait), [0, 60, 150, 150, 20, 3600]);
  assert.equal(parseGroupAnswerConfigForm(form({ max_age_hours: '1.5' })).config.max_age_seconds, 5400);
});
await check('each number: its lowest and highest value are taken, one step beyond is refused by its name', () => {
  // field, lowest, highest, stored as, factor
  for (const [field, lo, hi, key, per] of [['second_after', 5, 110, 'second_after', 1], ['wait_private_min', 0, 60, 'wait_private', 60], ['wait_direct_min', 0, 60, 'wait_direct', 60],
    ['wait_group_min', 0, 60, 'wait_group', 60], ['per_user_hour', 1, 30, 'per_user_hour', 1], ['user_cooldown', 0, 86400, 'user_cooldown', 1], ['per_hour', 1, 100, 'per_hour', 1],
    ['private_per_user_hour', 1, 60, 'private_per_user_hour', 1], ['private_cooldown', 0, 3600, 'private_cooldown', 1], ['max_per_run', 1, 20, 'max_per_run', 1],
    ['max_age_hours', 1, 72, 'max_age_seconds', 3600], ['max_tokens', 200, 16000, 'max_tokens', 1]]) {
    for (const v of [lo, hi]) assert.equal(parseGroupAnswerConfigForm(form({ [field]: v })).config?.[key], v * per, `${field} ${v}`);
    for (const v of [lo - 1, hi + 1, '', 'abc', '1e2', '5 min']) {
      const p = parseGroupAnswerConfigForm(form({ [field]: v }));
      assert.equal(p.ok, false, `${field} "${v}"`); assert.match(p.error, /number from [\d,]+ to [\d,]+\.$/);
    }
  }
  assert.match(parseGroupAnswerConfigForm(form({ per_hour: '3.5' })).error, /^Answers to all people together in an hour: a whole number from 1 to 100\.$/);
});
await check('a field this form does not have keeps what is in force; the standard only when nothing is known', () => {
  const old = { models_json: '["gpt-7-test"]', mode: 'live', per_hour: 12 };                 // a tab from before the new fields
  assert.deepEqual(parseGroupAnswerConfigForm(params(old), { wait_group: 1200, second_after: 40 }).config, { models: ['gpt-7-test'], mode: 'live', per_hour: 12, wait_group: 1200, second_after: 40,
    wait_private: 0, wait_direct: 600, per_user_hour: 6, user_cooldown: 30, private_per_user_hour: 20, private_cooldown: 0, max_per_run: 3, max_age_seconds: 21600, max_tokens: 10000 });
});
await check('models: each one once, in their order, 1 to 9, and real ids only', () => {
  const models = (list) => parseGroupAnswerConfigForm(form({ models_json: JSON.stringify(list) }));
  assert.deepEqual(models(['gpt-6.2-sol', 'deepseek-v4-pro', 'gpt-6.2-sol', 'qwen4-max']).config.models, ['gpt-6.2-sol', 'deepseek-v4-pro', 'qwen4-max']);
  assert.equal(models(Array.from({ length: 9 }, (_, i) => `m-${i}`)).ok, true);
  assert.equal(models(Array.from({ length: 10 }, (_, i) => `m-${i}`)).error, 'At most 9 models.');
  assert.equal(models([]).error, 'Choose at least one model.');
  assert.match(models(['gpt-6.2-sol', 'bad model; rm -rf /']).error, /is not a model id/);
  for (const broken of ['{', '"gpt-7"', 'null']) assert.equal(parseGroupAnswerConfigForm(form({ models_json: broken })).ok, false, broken);
});
await check('without JavaScript the typed list counts, not the hidden one', () => {
  const p = parseGroupAnswerConfigForm(form({ models_text: 'grok-4.7, kimi-k3.1-pro\nmimo-v2.6-pro', mode: 'shadow' }));
  assert.deepEqual([p.config.models, p.config.mode], [['grok-4.7', 'kimi-k3.1-pro', 'mimo-v2.6-pro'], 'shadow']);
});
await check('live or shadow has to be chosen: a missing or unknown word is never taken as live', () => {
  for (const mode of ['yolo', '']) assert.equal(parseGroupAnswerConfigForm(form({ mode })).ok, false);
});
await check('instructions: too short, too long and cut ones are refused; line ends are made the same', () => {
  const text = (prompt) => parseGroupAnswerPromptForm(params({ prompt }));
  assert.equal(text('too short').ok, false);
  assert.equal(text(' '.repeat(500)).ok, false);
  assert.equal(text('x'.repeat(500) + '\n[TRUNCATED at 60000 chars]').ok, false);
  assert.equal(text('x'.repeat(450001)).ok, false);
  assert.equal(text('Line 1\r\nLine 2\r' + 'a'.repeat(250)).prompt, 'Line 1\nLine 2\n' + 'a'.repeat(250));
});

// ---- what is asked for ----------------------------------------------------------------------------------

const act = (more, controls = {}, feed = feedOf(agent())) => { const c = structuredClone(controls); return { r: pcoinbotAction(params(more), c, feed), c }; };

await check('each button writes its own request and nothing else; a refused one writes nothing', () => {
  const stamp = (x) => { assert.match(x.at, /^\d{4}-\d\d-\d\dT/); assert.equal(x.by, 'admin-panel'); assert.equal(x.applied, false); };
  let { r, c } = act(FORM);
  assert.equal(r.part, 'settings'); assert.deepEqual(Object.keys(c), ['group_answer_config']); stamp(c.group_answer_config);
  assert.match(c.group_answer_config.rev, /^[0-9a-f]{12}$/); assert.equal(c.group_answer_config.wait_group, 900);
  ({ r, c } = act({ action: 'save_prompt', prompt: PROMPT }));
  assert.equal(r.part, 'prompt'); assert.deepEqual(Object.keys(c), ['group_answer_prompt']); stamp(c.group_answer_prompt); assert.equal(c.group_answer_prompt.prompt, PROMPT);
  ({ r, c } = act({ action: 'test_model', test_model: 'kimi-k9' }));
  assert.deepEqual(Object.keys(c), ['group_answer_test']); stamp(c.group_answer_test); assert.equal(c.group_answer_test.model, 'kimi-k9'); assert.equal(c.group_answer_test.id, r.id);
  ({ r, c } = act({ action: 'refresh_models' })); assert.deepEqual(Object.keys(c), ['group_answer_refresh_models']); stamp(c.group_answer_refresh_models);
  ({ r, c } = act({ action: 'toggle', agent: 'group-answer', state: 'off' })); assert.equal(c.agents['group-answer'].enabled, false);
  ({ r, c } = act({ agent: 'group-answer', state: 'on' })); assert.equal(c.agents['group-answer'].enabled, true, 'the old form had no "action"');
  for (const wrong of [{ ...FORM, mode: '' }, { action: 'save_prompt', prompt: 'short' }, { action: 'test_model', test_model: 'a b' }, { action: 'something' },
    { action: 'toggle', agent: 'group-answer', state: 'maybe' }, { action: 'toggle', agent: 'something-else', state: 'off' }, {}]) {
    ({ r, c } = act(wrong)); assert.equal(r.ok, false, JSON.stringify(wrong)); assert.ok(r.error && r.part); assert.deepEqual(c, {});
  }
});
await check('a second save does not undo the first one that is still on its way', () => {
  const { c } = act(FORM, {}); c.group_answer_config.second_after = 77;
  const old = { action: 'save_config', models_json: '["gpt-7-test"]', mode: 'live' };        // without the field second_after
  assert.equal(act(old, c).c.group_answer_config.second_after, 77, 'the pending one');
  c.group_answer_config.applied = true;
  assert.equal(act(old, c, feedOf(agent({ sync: { config_rev: c.group_answer_config.rev } }))).c.group_answer_config.second_after, 25, 'the reported one, once it is confirmed');
});
await check('instructions that came only in part can never be saved, not even by a form that was changed by hand', () => {
  const { r, c } = act({ action: 'save_prompt', prompt: PROMPT }, {}, feedOf(agent({ prompt_truncated: true })));
  assert.match(r.error, /only a part of the instructions/); assert.deepEqual(c, {});
});

// ---- asked for, confirmed, late ---------------------------------------------------------------------------

await check('waiting ends when the bot\'s server reports the new number, not when it takes the request', () => {
  const cfg = (at, applied) => ({ group_answer_config: { rev: 'new', at, applied } });
  const waits = (c, feed = feedOf(agent())) => { const s = aiPendingStatus(feed, c); assert.equal(s.pending, s.configPending); return s.configPending; };
  assert.equal(waits(cfg(iso(), false)), true, 'not fetched yet');
  assert.equal(waits(cfg(iso(), true)), true, 'fetched, but its report is still the old one');
  assert.equal(waits(cfg(iso(3600), true)), false, 'fetched long ago: it does not wait for ever');
  assert.equal(waits(cfg(iso(3600), false)), true, 'never fetched: this stays visible');
  assert.equal(waits(cfg(iso(), true), feedOf(agent({ sync: { config_rev: 'new' } }))), false, 'confirmed');
  assert.equal(waits({}), false);
});
await check('every kind of request waits for itself, and late is said after three minutes', () => {
  const s = (c, feed = feedOf(agent())) => { const x = aiPendingStatus(feed, c); return [x.togglePending, x.configPending, x.promptPending, x.testPending, x.refreshPending, x.late].map(Number).join(''); };
  assert.equal(s({ agents: { 'group-answer': { enabled: false, at: iso() } } }), '100000');
  assert.equal(s({ agents: { 'group-answer': { enabled: true, at: iso() } } }), '000000', 'it is on already');
  assert.equal(s({ group_answer_prompt: { rev: 'x', at: iso() } }), '001000');
  assert.equal(s({ group_answer_test: { id: 'x', at: iso() } }), '000100');
  assert.equal(s({ group_answer_refresh_models: { id: 'x', at: iso(200) } }), '000011');
  assert.equal(s({ group_answer_refresh_models: { id: 'x', at: iso(200) }, group_answer_test: { id: 'x', at: iso() } }), '000110', 'one is fresh: not late');
  assert.equal(aiPendingStatus({}, { group_answer_config: { rev: 'x', at: iso() } }).configPending, true, 'without any report');
  assert.equal(aiPendingStatus(null, null).pending, false);
});

// ---- the page /pcoinbot --------------------------------------------------------------------------------------

const page = (a, controls = {}, more = {}) => pcoinbotPage(a ? feedOf(a) : {}, controls, more);
// What a person reads: without scripts, styles, tags and the big text field.
const textOf = (html) => html.replace(/<(script|style|textarea|noscript|template)\b[\s\S]*?<\/\1>/g, ' ').replace(/<[^>]+>/g, ' ')
  .replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&mdash;/g, '-').replace(/&amp;/g, '&').replace(/\s+/g, ' ');
const inputOf = (html, name) => (html.match(new RegExp(`<input[^>]* name="${name}"[^>]*? value="([^"]*)"`)) || [])[1];
const NUMBERS = Object.keys(FORM).filter((k) => !['action', 'models_json', 'mode'].includes(k));
const SPEED = { days: 7, all: { n: 41, draft_p50: 22, draft_p90: 60, answer_p50: 625, answer_p90: 860 },
  private: { n: 12, draft_p50: 9, draft_p90: 31, answer_p50: 11, answer_p90: 40 }, group: { n: 29, draft_p50: 25, draft_p90: 66, answer_p50: 641, answer_p90: 1201 } };

await check('the form shows what is in force, in minutes and hours', () => {
  const html = page(agent({ speed: SPEED })), text = textOf(html);
  for (const name of NUMBERS) assert.equal(inputOf(html, name), String(FORM[name]), name);
  assert.equal(inputOf(html, 'models_json'), '[&quot;gpt-7-test&quot;,&quot;deepseek-v9&quot;]');
  assert.match(html, /<option value="live" selected>/);
  assert.match(text, /Now: 15 min\. Standard 10, allowed 0 to 60\./); assert.match(text, /Now: at once\. Standard 0, allowed 0 to 60\./);
  assert.match(text, /Doubtful answers always wait for you, whatever these numbers say\./);
  assert.doesNotMatch(text, /not reported|not known|undefined|NaN/i);
});
await check('a number the server does not report is "not reported yet"; only the form holds the standard value', () => {
  const old = agent();
  const fresh = ['second_after', 'wait_private', 'wait_direct', 'wait_group', 'private_per_user_hour', 'private_cooldown'];
  for (const k of fresh) delete old.settings[k];
  const html = page(old), text = textOf(html);
  assert.equal((text.match(/Now: not reported yet\./g) || []).length, fresh.length);
  assert.deepEqual(['second_after', 'wait_private_min', 'wait_direct_min', 'wait_group_min', 'private_per_user_hour', 'private_cooldown'].map((k) => inputOf(html, k)), ['25', '0', '10', '10', '20', '0']);
  assert.match(text, /Now: 30 s\. Standard 30/, 'the ones it does report stay as they are');
});
await check('without any report nothing is said that nobody knows, and there is no switch', () => {
  const html = page(null), text = textOf(html);
  assert.match(text, /NOT KNOWN/); assert.match(text, /Last report never/); assert.doesNotMatch(text, /Turn (on|off)\b/); assert.doesNotMatch(html, /value="toggle"/);
  assert.equal((text.match(/Now: not reported yet\./g) || []).length, NUMBERS.length + 1);
  assert.match(html, /<option value="">not reported, please choose<\/option>/); assert.doesNotMatch(html, /<option value="(live|shadow)" selected>/);
  assert.equal(inputOf(html, 'models_json'), '[]'); assert.match(text, /did not report its models\. Choose at least one/);
  assert.doesNotMatch(html, /name="prompt"/, 'no empty field that somebody could save');
  assert.doesNotMatch(text, /undefined|NaN|null/);
});
await check('a server that is silent for more than 65 minutes: its last word is no fact any more, on both pages', () => {
  const pages = (a, seconds, c = {}) => [pcoinbotPage(feedOf(a, iso(seconds)), c), aiPage(feedOf(a, iso(seconds)), {}, c)].map(textOf);
  for (const text of pages(agent(), 64 * 60)) { assert.match(text, /It reads new questions and answers them\./); assert.doesNotMatch(text, /silent|WAS O/); }
  for (const text of pages(agent(), 2 * 3600)) {
    assert.match(text, /WAS ON Turn off The bot's server said this 2 h 0 min ago and is silent since then\. Nobody can say/); assert.doesNotMatch(text, /It reads new questions/);
  }
  assert.match(pages(agent(), 2 * 3600)[0], /The bot's server is silent\. Its last report came 2 h 0 min ago\./);
  assert.match(pages(agent({ disabled: true }), 2 * 3600)[0], /WAS OFF Turn on/);
  assert.match(pages(agent(), 2 * 3600, { agents: { 'group-answer': { enabled: false, at: iso(5) } } })[0], /WAS ON ASKED FOR, NOT YET CONFIRMED You asked to turn it off/);
});
await check('speed: in words; what is not known is never a zero', () => {
  const text = (speed) => textOf(page(agent({ speed })));
  assert.match(text(SPEED), /Private chats 11 s Half of the answers came within 11 s , nine of ten within 40 s \. The text itself was ready after 9 s \(half of them\) and 31 s \(nine of ten\)/);
  assert.match(text(SPEED), /Group and Discord 10 min 41 s Half of the answers came within 10 min 41 s , nine of ten within 20 min 1 s \..*Measured: 29 answers\./);
  assert.match(text(undefined), /How fast it answers Not reported yet\./);
  const some = text({ days: 7, all: null, private: { n: 1, draft_p50: 9, draft_p90: null, answer_p50: null, answer_p90: null }, group: null });
  assert.match(some, /Private chats not known How long people waited for an answer is not known\. The text itself was ready after 9 s \(half of them\) and \(not known\) \(nine of ten\)\..*Measured: 1 answer\./);
  assert.match(some, /Group and Discord No times are known for the last 7 days\./);
  for (const odd of [{}, { private: {}, group: 'x' }, { days: null, private: { n: null, answer_p50: 'fast' } }]) {
    assert.doesNotMatch(text(odd).split('Models, waiting time and limits')[0].split('How fast it answers')[1], /\b0 s\b|undefined|NaN|null/, JSON.stringify(odd));
  }
});
await check('the last questions and answers: every row is shown, also one with an action nobody knows', () => {
  const text = textOf(page(agent({ actions: [
    { at: epoch(900), action: 'brand-new-action', who: 'one', asked: 'first question' },
    { at: epoch(800), action: 'queued-for-approval', where: 'group', took: 24, wait: 600, who: '@two', asked: 'second', answer: 'an answer', model: 'gpt-7-test', confidence: 'high' },
    { at: epoch(700), action: 'queued-for-approval', where: 'private', took: 8, wait: 0, who: 'three', asked: 'third', answer: 'x' },
    { at: epoch(600), action: 'queued-for-approval', where: 'discord', took: 31, wait: null, who: 'four', asked: 'fourth', answer: 'x' },
    { at: epoch(500), action: 'passed-to-owner', where: 'private', reason: 'asking for money', who: 'five', asked: 'fifth' },
    { at: epoch(400), action: 'queued-for-approval', who: 'six', asked: 'sixth, from before the new fields', answer: 'x', hold: 'a refund' },
    null, 'broken', {}, { at: 'yesterday', action: 'constructor', where: 'toString' },
  ] })));
  const rows = text.slice(text.indexOf('The last questions and answers'));
  for (const words of [/one first question - brand-new-action/, /@two group second an answer gpt-7-test, high confidence Answer written Text ready after 24 s Goes out by itself after 10 min/,
    /three private chat third x Answer written Text ready after 8 s Goes out at once/, /four Discord fourth x Answer written Text ready after 31 s Waits for you/,
    /five private chat fifth - Passed to you: it needs a person, and the user was told so asking for money/, /six sixth, from before the new fields x Answer written Waits for you: a refund/,
    /somebody toString - constructor/, /not named/]) assert.match(rows, words);
  assert.doesNotMatch(rows, /undefined|NaN|\bnull\b|native code/);
  assert.ok(rows.indexOf('fifth') < rows.indexOf('second'), 'the newest is on top');
  assert.match(textOf(page(agent({ actions: undefined }))), /The last questions and answers Not reported\./); assert.match(textOf(page(agent())), /The last questions and answers Nothing yet\./);
});
const EVIL = '"><img src=x onerror=alert(1)></textarea></script><script>alert(2)</script>';
await check('everything from outside is escaped', () => {
  const a = agent({ model: EVIL, models: [EVIL], prompt: EVIL + PROMPT, prompt_sha256: EVIL, prompt_at: EVIL, models_error: EVIL, models_at: EVIL, available_models: [{ id: EVIL, label: EVIL }],
    sync: { config_rev: EVIL, config_error: EVIL, prompt_error: EVIL, last_test: { id: EVIL, model: EVIL, ok: false, error: EVIL, at: EVIL } }, speed: { days: EVIL, private: { n: EVIL, answer_p50: EVIL } },
    actions: [{ at: EVIL, action: EVIL, who: EVIL, asked: EVIL, answer: EVIL, model: EVIL, confidence: EVIL, hold: EVIL, reason: EVIL, where: EVIL, took: EVIL, wait: EVIL }] });
  const controls = { group_answer_config: { rev: 'n', at: iso(), models: [EVIL], mode: EVIL }, group_answer_test: { id: 'n', at: iso(), model: EVIL }, group_answer_prompt: { rev: 'n', at: iso(), prompt: EVIL + PROMPT } };
  for (const html of [page(a), page(a, controls), page(a, {}, { result: { ok: false, error: EVIL, part: 'settings' }, entered: form({ models_text: EVIL, mode: EVIL, per_hour: EVIL }) }),
    aiPage({ [EVIL]: { at: EVIL, agents: [a] }, [HOST]: { at: iso(), agents: [a, { key: 'pcnaibot', allowlist: EVIL, model: EVIL }] } }, {}, controls)]) {
    assert.doesNotMatch(html, /<img|<script>/); assert.doesNotMatch(html, /\son[a-z]+=(?!x|alert)/);
    assert.equal((html.match(/<textarea/g) || []).length, (html.match(/<\/textarea/g) || []).length);
  }
});
await check('a refused save: the reason on top, and what was typed is still there and marked as not saved', () => {
  const typed = form({ per_hour: '999', wait_group_min: '7', models_json: '["kimi-k9"]', mode: 'shadow' });
  const result = pcoinbotAction(typed, {}, feedOf(agent()));
  const html = page(agent(), {}, { result, entered: typed });
  assert.match(textOf(html), /Nothing was changed\. Answers to all people together in an hour: a whole number from 1 to 100\./);
  assert.deepEqual([inputOf(html, 'per_hour'), inputOf(html, 'wait_group_min'), inputOf(html, 'models_json')], ['999', '7', '[&quot;kimi-k9&quot;]']);
  assert.match(html, /<option value="shadow" selected>/); assert.match(html, /data-unsaved="the settings" data-unsaved-now/); assert.doesNotMatch(html, /data-unsaved="the instructions" data-unsaved-now/);
  const words = params({ action: 'save_prompt', prompt: 'My half of a text' });
  const second = page(agent(), {}, { result: pcoinbotAction(words, {}, feedOf(agent())), entered: words });
  assert.match(second, /data-pb-text>\nMy half of a text<\/textarea>/); assert.match(second, /data-unsaved="the instructions" data-unsaved-now/);
  assert.equal(inputOf(second, 'per_hour'), '30', 'the other form is as it was');
});
await check('asked for, confirmed, refused and late are four different sentences', () => {
  const { c } = act({ ...FORM, wait_group_min: 2, models_json: '["kimi-k9"]' });
  const rev = c.group_answer_config.rev, asked = page(agent(), c);
  assert.match(textOf(asked), /Asked for, not yet confirmed: models, waiting times and limits/); assert.match(asked, /data-pb-waiting="config" data-pb-every="3"/);
  assert.equal(inputOf(asked, 'wait_group_min'), '2'); assert.match(textOf(asked), /Now: 15 min \(asked for: 2 min\)\./); assert.equal(inputOf(asked, 'models_json'), '[&quot;kimi-k9&quot;]');
  c.group_answer_config.applied = true;
  const sync = (more) => agent({ sync: { config_rev: rev, config_applied_at: iso(), ...more } });
  assert.match(textOf(page(sync({}), c)), /Confirmed: the bot uses these settings since/);
  const refused = page(sync({ config_error: 'mode must be live or shadow' }), c);
  assert.match(textOf(refused), /The bot's server refused the last change: mode must be live or shadow\. The values below are the ones it still uses\./); assert.equal(inputOf(refused, 'wait_group_min'), '15');
  // The panel before this page wrote requests without the new fields.
  const old = { group_answer_config: { rev: 'n', at: iso(), applied: false, models: ['kimi-k9'], mode: 'live', per_hour: 12 } };
  assert.equal(inputOf(page(agent(), old), 'wait_group_min'), '15'); assert.match(textOf(page(agent(), old)), /Now: 30 \(asked for: 12\)\./); assert.doesNotMatch(textOf(page(agent(), old)), /NaN|undefined/);
  Object.assign(c.group_answer_config, { applied: false, at: iso(600) });
  assert.match(textOf(page(agent(), c)), /Normally the bot's server takes a change after 15 seconds\. Something is wrong there/); assert.match(page(agent(), c), /data-pb-every="30"/);
});
await check('the switch says what the server reports, and offers no button while it waits', () => {
  const wish = (enabled, ago) => ({ agents: { 'group-answer': { enabled, at: iso(ago) } } });
  const about = (a, c) => { const t = textOf(page(a, c)); return t.slice(t.indexOf('What it is'), t.indexOf('Its answers')); };
  assert.match(about(agent()), /ON Turn off It reads new questions/); assert.match(about(agent({ disabled: true })), /OFF Turn on It reads nothing and answers nobody\. It stays off/);
  assert.match(about(agent(), wish(false, 5)), /ON ASKED FOR, NOT YET CONFIRMED You asked to turn it off 5 s ago, and the last report of the server still says on/);
  assert.match(about(agent(), wish(false, 600)), /ASKED FOR, NOT YET CONFIRMED Turn off .*Press again/, 'late: it can be asked for again');
  assert.match(about(agent({ timer_active: false })), /OFF Turn on It reads nothing and answers nobody\. Nobody switched it off here: its timer .* is stopped/);
});
await check('a test: the result stands at its model, or below when the model is not in the list', () => {
  const t = { id: 't1', model: 'deepseek-v9', ok: false, latency_ms: 812, error: 'HTTP 400', at: '2026-12-24T01:02:03Z' };
  assert.match(textOf(page(agent({ sync: { last_test: t } }))), /DeepSeek V9 deepseek-v9 - Test did not answer: HTTP 400 \(2026-12-24 01:02 UTC\)/);
  assert.match(textOf(page(agent({ sync: { last_test: { ...t, model: 'kimi-k9', ok: true } } }))), /Last test of kimi-k9: answered in 0\.8 s/);
  const c = { group_answer_test: { id: 'new', at: iso(), model: 'gpt-7-test' } };
  assert.match(textOf(page(agent(), c)), /gpt-7-test - Test asked for, not yet confirmed/); c.group_answer_test.model = 'kimi-k9'; assert.match(textOf(page(agent(), c)), /Test of kimi-k9: asked for, not yet confirmed/);
});
await check('the instructions: whole, with their first empty line; cut ones can be read and not saved', () => {
  assert.ok(page(agent({ prompt: '\n' + PROMPT })).includes(`data-pb-text>\n\n${PROMPT}</textarea>`), 'a browser drops the first line end after the tag');
  const cut = page(agent({ prompt_truncated: true }));
  assert.match(cut, /data-pb-text readonly>/); assert.match(cut, /<button type="submit" disabled>Save the instructions<\/button>/); assert.match(textOf(cut), /The server sent only a part of this text\. Saving is off/);
  assert.match(page(agent()), /<button type="submit">Save the instructions<\/button>/);
});
await check('the list of models: fresh from OonaCode, else the one the bot\'s server read, else nothing is guessed', () => {
  const words = (more, a = agent({ models_at: iso(120) })) => textOf(page(a, {}, more));
  assert.match(words({ liveCatalog: { source: 'live', models: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] } }), /3 models, read from OonaCode just now\./);
  assert.match(words({ liveCatalog: { source: 'cached', models: [{ id: 'a' }] } }), /OonaCode did not answer just now, this is the last list it gave/);
  for (const none of [null, undefined, { models: [] }, { error: 'x' }]) assert.match(words({ liveCatalog: none }), /2 models, as the bot's server read them 2 min 0 s ago\./);
  assert.match(words({}, agent({ available_models: undefined })), /The live list could not be read\./);
  assert.deepEqual(orderedModelsOf({ model: 'a', fallback: 'b, c,a' }), ['a', 'b', 'c'], 'an old report without the list');
});

// ---- the page /ai -----------------------------------------------------------------------------------------------

await check('/ai: old links end at the new place, the switch is here, the settings are not', () => {
  const html = aiPage(feedOf(agent()), {}, {}, { base: '/x' });
  for (const [id, to] of [['ga-models', 'models'], ['ga-settings', 'waiting'], ['ga-prompt', 'prompt'], ['ga-actions', 'answers']]) {
    assert.ok(html.includes(`id="${id}" href="/x/pcoinbot#${to}"`), id);
    assert.ok(page(agent(), {}, { base: '/x' }).includes(`id="${to}"`), `the page has the place #${to}`);
  }
  assert.ok(html.indexOf('id="ga-models"') < html.indexOf('Every AI that runs automatically'), 'on top');
  assert.match(html, /<form method="post" action="\/x\/ai">\s*<input type="hidden" name="action" value="toggle"><input type="hidden" name="agent" value="group-answer">/);
  assert.doesNotMatch(html, /save_config|save_prompt|<textarea/);
  for (const words of [/It may:/, /It may never:/, /webai\.pc\.am/, /521 written 243 held back/, /gpt-7-test then deepseek-v9/]) assert.match(textOf(html), words);
  const none = textOf(aiPage({}, {}, {}));
  assert.match(none, /NOT REPORTING/); assert.match(none, /NOT KNOWN/); assert.doesNotMatch(none, /Turn (on|off)\b|undefined|NaN/);
});

// ---- the page /approvals --------------------------------------------------------------------------------------------

await check('every place the gate can publish to says on /approvals how far it reaches, the public ones in red', () => {
  const gate = readFileSync(new URL('../seed-monitoring/pcoin-approve', import.meta.url), 'utf8');
  const dests = gate.slice(gate.indexOf('\nDESTS = {'), gate.indexOf('\n}', gate.indexOf('\nDESTS = {')));
  const places = [...dests.matchAll(/^    "([a-z]+)": \{/gm)].map((m) => m[1]);
  assert.ok(places.length >= 7 && places.includes('dcchat'), String(places));
  const cell = (dest) => {
    const html = approvalsPage({ [HOST]: { at: iso(), dests: {}, items: [{ id: 'a1', state: 'awaiting', dest, source: 'pcoin-group-answer', created: epoch(60), text: 'An answer' }] } }, {}, '');
    return html.match(/<b style="color:var\(--(\w+)\)">([^<]+)<\/b>/).slice(1).join(' ');
  };
  assert.deepEqual(['channel', 'group', 'dcchat', 'dc:123'].map(cell), Array(4).fill('red PUBLIC'));
  for (const dest of [...places, 'dc:123', 'tgdm:55']) assert.doesNotMatch(cell(dest), /unknown/, dest);
  assert.match(cell('something-new'), /unknown reach/);
});

// ---- the page /user-reports ------------------------------------------------------------------------------------------

await check('a question stays answered after its answer has left the log; one nobody dealt with stays open', () => {
  const rows = ['11', '12', '13', '14', '15', 'tgdm:55:16'].map((id) => ({ id: `tg-${id}`, status: 'open', kind: 'question', summary: `q${id}`, answered: false, at: iso(90) }));
  const log = [{ reply_to: '11', state: 'published' }, { reply_to: 12, state: 'cancelled' }, { reply_to: '12', state: 'cancelled' }, { reply_to: '13', state: 'cancelled' }, { reply_to: '13', state: 'awaiting' },
    { reply_to: '14', state: 'failed' }, { reply_to: 'tgdm:55:16', state: 'published' }, { state: 'published' }, null];
  assert.equal(settleReports(rows, log), 3);
  assert.deepEqual(rows.map((r) => r.outcome), ['answered', 'declined', undefined, undefined, undefined, 'answered']);
  assert.equal(settleReports(rows, log), 0, 'nothing is written twice');
  const settled = () => rows.map((r) => reportSettled(r, new Set()));
  assert.deepEqual(settled(), [true, true, false, false, false, true]);
  // The answer written by hand in place of the cancelled one, then the one that was waiting; and never back.
  assert.equal(settleReports(rows, [{ reply_to: '12', state: 'published' }, { reply_to: '13', state: 'published' }, { reply_to: '11', state: 'cancelled' }]), 2);
  assert.deepEqual(settled(), [true, true, true, false, false, true]); assert.equal(rows[0].outcome, 'answered');
  const mine = (list) => needsYou({ reports: rows, answeredIds: answeredReplies({ [HOST]: { items: list } }) }).find((i) => /user report/.test(i.title));
  assert.match(mine([]).title, /^2 user reports unresolved/); assert.match(mine([{ reply_to: '15', state: 'published' }]).title, /^1 user report unresolved/);
  const dir = mkdtempSync(join(tmpdir(), 'pcoin-reports-test-'));
  try {
    rows[1].outcome = 'declined'; rows[1].answered = false; saveReports(dir, rows);
    const text = textOf(reportsPage(dir, '', false));
    assert.match(text, /Needs an answer 2/); assert.equal((text.match(/looked at, no answer sent/g) || []).length, 1); assert.equal((text.match(/not answered/g) || []).length, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- through the real server ---------------------------------------------------------------------------------------

{
  const tmp = mkdtempSync(join(tmpdir(), 'pcoin-admin-ai-test-'));
  const port = 18795 + Math.floor(Math.random() * 1000);
  const tok = 'test-ingest-token-0123456789abcdef', botTok = 'test-group-bot-token-0123456789';
  const ingestFile = join(tmp, 'ingest.json');
  const credFile = join(tmp, 'auth.json');
  writeFileSync(ingestFile, JSON.stringify({ tokens: { [HOST]: tok, 'group-bot': botTok } }));      // a token speaks for the host it is named after
  // Seed test credential file directly (auth.mjs reads ADMIN_CRED at import time)
  writeFileSync(credFile, JSON.stringify({ username: 'tester', ...hashPassword('test-password-12345') }));

  const child = spawn(process.execPath, [join(import.meta.dirname, 'server.mjs')], {
    env: {
      ...process.env, ADMIN_PORT: String(port), ADMIN_ROOT: '1', ADMIN_PREFIX: '', ADMIN_DATA: tmp, ADMIN_INGEST: ingestFile, ADMIN_CRED: credFile,
      ADMIN_SESSION_FILE: join(tmp, 'sessions.json'), ADMIN_ALLOW_FILE: join(tmp, 'allowed-ips.json'), ADMIN_UPSTREAM: join(tmp, 'upstream.json'), PCOIN_NOTIFY: 'no-such-notifier',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => { log += d; }); child.stderr.on('data', (d) => { log += d; });

  const base = `http://127.0.0.1:${port}`;
  let cookie = '';
  const get = (path, headers = {}) => fetch(base + path, { redirect: 'manual', headers: { cookie, ...headers } });
  const post = (path, fields, headers = {}) => fetch(base + path, { method: 'POST', redirect: 'manual', headers: { cookie, ...headers }, body: new URLSearchParams(fields) });
  const host = async (path, body, token = tok) => {
    const r = await fetch(base + path, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const text = await r.text();
    assert.equal(r.status, 200, text);
    return text;
  };
  const controls = () => JSON.parse(readFileSync(join(tmp, 'controls.json'), 'utf8'));
  // A real long text: 130,000 characters, and signs that take three bytes.
  const bigPrompt = '# PCoin Prompt\n' + 'Line of verified facts — UTF8 ✓\n'.repeat(4200);
  assert.ok(bigPrompt.length > 130000);

  try {
    let ready = false;
    for (let i = 0; i < 80 && !ready; i++) {
      try { ready = (await fetch(`${base}/`)).status === 200; } catch { /* not yet */ }
      if (!ready) await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(ready, true, 'server did not start: ' + log.slice(-600));

    await check('the report of the bot\'s server is stored whole, with 130,000 characters of instructions', async () => {
      await host('/ingest/ai', { host: HOST, hostname: 'test-host', agents: [agent({ prompt: bigPrompt, speed: SPEED })] });
      const stored = JSON.parse(readFileSync(join(tmp, 'ai.json'), 'utf8'))[HOST].agents[0];
      assert.equal(stored.prompt, bigPrompt); assert.deepEqual(stored.speed, SPEED); assert.equal(stored.settings.wait_group, 900);
    });
    await check('the gate reports its queue: what became of a question is written into its report', async () => {
      const at = (id) => JSON.parse(readFileSync(join(tmp, 'reports.json'), 'utf8')).find((r) => r.id === id);
      await host('/ingest/reports', { reports: ['tg-1', 'tg-2'].map((id) => ({ id, kind: 'question', summary: 'q', detail: 'They said: q' })) }, botTok);
      const queue = (items) => host('/ingest/approvals', { host: HOST, items, dests: {} });
      assert.match(await queue([{ id: 'a', reply_to: '1', state: 'awaiting' }]), /stored 1/); assert.equal(at('tg-1').outcome, undefined);
      await queue([{ id: 'a', reply_to: '1', state: 'published' }, { id: 'b', reply_to: '2', state: 'cancelled' }]);
      await queue([]);
      assert.deepEqual([at('tg-1').answered, at('tg-1').outcome, at('tg-2').answered, at('tg-2').outcome], [true, 'answered', false, 'declined']);
    });
    await check('without signing in: no page, no script, no status, no button', async () => {
      for (const path of ['/pcoinbot', '/ai', '/pcoinbot.js', '/model-picker.js', '/pcoinbot/status', '/ai/status']) {
        const text = await (await get(path)).text();
        assert.match(text, /name="password"/, path); assert.doesNotMatch(text, /PCoin Prompt|model-picker:change|configPending/, path);
      }
      await post('/pcoinbot', { action: 'toggle', agent: 'group-answer', state: 'off' });
      assert.throws(controls, 'nothing was asked for');
    });
    await check('sign in', async () => {
      const r = await post('/login', { username: 'tester', password: 'test-password-12345' });
      assert.equal(r.status, 303);
      cookie = (r.headers.get('set-cookie') || '').split(';')[0];
      assert.ok(cookie.startsWith('pcadm='), cookie);
    });
    await check('the menu: Bots directly under Overview, both bots with their pages, then all AI agents', async () => {
      const html = await (await get('/pcoinbot')).text();
      const menu = html.slice(html.indexOf('class="sidebar"'), html.indexOf('class="main"'));
      const links = [...menu.matchAll(/<a[^>]* href="([^"]*)"[^>]*>([^<]*)/g)].map((m) => m[1]);
      const at = links.indexOf('/pcoinbot');
      assert.deepEqual(links.slice(at - 1, at + 8), ['/', '/pcoinbot', '/pcnaibot', '/pcnaibot/chat', '/pcnaibot/studio', '/pcnaibot/payments', '/pcnaibot/gifts', '/ai', '/pricing'], links.join(' '));
      assert.equal(new Set(links).size, links.length, 'no entry twice');
      assert.match(textOf(menu), /Overview .*Overview Bots .*@PCoinPCNBot .*@PcoinAiBot .*All AI agents Money & price/); assert.doesNotMatch(menu, /Auto-replies/);
    });
    await check('the pages and their scripts are there; the old picker is gone', async () => {
      const bot = await (await get('/pcoinbot')).text(), all = await (await get('/ai')).text();
      assert.match(bot, /name="models_json"/); assert.ok(bot.includes(bigPrompt.slice(0, 2000)));
      for (const [html, list] of [[bot, ['model-picker.js', 'unsaved.js', 'pcoinbot.js']], [all, ['pcoinbot.js']]]) {
        for (const name of list) {
          assert.ok(html.includes(`<script src="/${name}" defer></script>`), name);
          const js = await get('/' + name);
          assert.equal(js.status, 200); assert.match(js.headers.get('content-type'), /javascript/); assert.equal(js.headers.get('x-content-type-options'), 'nosniff');
          assert.equal(await js.text(), readFileSync(join(import.meta.dirname, name), 'utf8'), name);
        }
      }
      assert.doesNotMatch(bot + all + readFileSync(join(import.meta.dirname, 'server.mjs'), 'utf8'), /ai-ui\.js/);
      assert.match(textOf(all), /Settings of @PCoinPCNBot They have a page of their own now/);
    });
    await check('a refused save answers 400, shows the page with what was typed, and asks for nothing', async () => {
      const r = await post('/pcoinbot', { ...FORM, per_hour: '999' });
      const html = await r.text();
      assert.equal(r.status, 400); assert.match(textOf(html), /Nothing was changed\./); assert.equal(inputOf(html, 'per_hour'), '999');
      const js = await post('/pcoinbot', { action: 'test_model', test_model: 'not an id' }, { accept: 'application/json' });
      assert.equal(js.status, 400); assert.equal((await js.json()).ok, false);
      assert.throws(controls);
    });
    await check('each button asks for its change and goes to the part of the page it belongs to', async () => {
      const to = async (path, fields) => { const r = await post(path, fields); assert.equal(r.status, 303); return r.headers.get('location'); };
      assert.equal(await to('/pcoinbot', { ...FORM, models_json: '["kimi-k9","deepseek-v9"]', wait_group_min: '2,5' }), '/pcoinbot#settings');
      assert.equal(await to('/pcoinbot', { action: 'save_prompt', prompt: bigPrompt }), '/pcoinbot#prompt');
      assert.equal(await to('/pcoinbot', { action: 'refresh_models' }), '/pcoinbot#models');
      assert.equal(await to('/pcoinbot', { action: 'toggle', agent: 'group-answer', state: 'off' }), '/pcoinbot');
      assert.equal(await to('/ai', { agent: 'group-answer', state: 'off' }), '/ai', 'the switch on the list of all agents');
      assert.equal(await to('/ai', { action: 'save_config', models_json: '["kimi-k9","deepseek-v9"]', mode: 'live', per_hour: '12' }), '/pcoinbot#settings', 'a tab that was open before the page moved');
      assert.deepEqual([controls().group_answer_config.per_hour, controls().group_answer_config.wait_group], [12, 150], 'and it keeps what that tab did not know');
      const js = await post('/pcoinbot', { action: 'test_model', test_model: 'gpt-7-test' }, { accept: 'application/json' });
      assert.equal(js.status, 200); assert.equal((await js.json()).id, controls().group_answer_test.id);
      for (const path of ['/pcoinbot/status', '/ai/status']) {
        const s = await (await get(path)).json();
        assert.deepEqual([s.pending, s.late, s.togglePending, s.configPending, s.promptPending, s.testPending, s.refreshPending], [true, false, true, true, true, true, true], path);
      }
      assert.match(textOf(await (await get('/pcoinbot')).text()), /ASKED FOR, NOT YET CONFIRMED .*Asked for, not yet confirmed: models, waiting times and limits/);
    });
    await check('the bot\'s server fetches it, acknowledges it, and is not asked a second time', async () => {
      const pull = JSON.parse(await host('/ingest/controls', {}));
      const { rev, at, by, applied, ...config } = pull.group_answer_config;
      assert.deepEqual(config, { models: ['kimi-k9', 'deepseek-v9'], mode: 'live', second_after: 25, wait_private: 0, wait_direct: 600, wait_group: 150, per_user_hour: 6, user_cooldown: 30, per_hour: 12,
        private_per_user_hour: 20, private_cooldown: 0, max_per_run: 3, max_age_seconds: 21600, max_tokens: 10000 });
      assert.ok(rev && at && by === 'admin-panel' && applied === false);
      assert.equal(pull.group_answer_prompt.prompt, bigPrompt, 'every sign of it'); assert.equal(pull.group_answer_test.model, 'gpt-7-test'); assert.equal(pull.agents['group-answer'].enabled, false);
      const ack = await host('/ingest/controls', { ack: [], announced: [], ai_acks: { config_rev: rev, prompt_rev: pull.group_answer_prompt.rev, test_id: pull.group_answer_test.id, refresh_id: pull.group_answer_refresh_models.id } });
      assert.match(ack, /ai_acks 4/);
      const c = controls();
      for (const k of ['group_answer_config', 'group_answer_prompt', 'group_answer_test', 'group_answer_refresh_models']) assert.equal(c[k].applied, true, k);
      assert.equal('prompt' in c.group_answer_prompt, false, 'the long text is not kept twice');
      const again = JSON.parse(await host('/ingest/controls', {}));
      for (const k of ['group_answer_config', 'group_answer_prompt', 'group_answer_test', 'group_answer_refresh_models']) assert.equal(again[k], null, k);
    });
    await check('its next report confirms everything, and the page says so', async () => {
      const c = controls();
      await host('/ingest/ai', { host: HOST, hostname: 'test-host', agents: [agent({ disabled: true, models: ['kimi-k9', 'deepseek-v9'], prompt: bigPrompt, settings: { ...agent().settings, wait_group: 150, per_hour: 12 },
        sync: { config_rev: c.group_answer_config.rev, config_applied_at: iso(), prompt_rev: c.group_answer_prompt.rev, prompt_applied_at: iso(), refresh_id: c.group_answer_refresh_models.id,
          last_test: { id: c.group_answer_test.id, model: 'gpt-7-test', ok: true, latency_ms: 900, at: iso() } } })] });
      const s = await (await get('/pcoinbot/status')).json();
      assert.equal(s.pending, false); assert.equal(s.test.text.startsWith('answered in 0.9 s'), true);
      const html = await (await get('/pcoinbot')).text(), text = textOf(html);
      assert.match(text, /Confirmed: the bot uses these settings since/); assert.match(text, /Confirmed: the bot uses this text since/); assert.match(text, /OFF Turn on/);
      assert.equal(inputOf(html, 'wait_group_min'), '2.5'); assert.match(html, /data-pb-waiting=""/);
    });
  } catch (e) {
    bad += 1;
    console.log('  FAIL the server run stopped:', (e && e.stack) || e, '\n', log.slice(-1500));
  } finally {
    child.kill();
    await new Promise((r) => { if (child.exitCode !== null || child.signalCode) r(); else child.once('exit', r); });
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

console.log(bad ? `\n${bad} FAILED, ${n} passed` : `\nALL ${n} AI CONFIG TESTS PASSED`);
process.exit(bad ? 1 : 0);
