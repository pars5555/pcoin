#!/usr/bin/env node
// Regression tests for /ai auto-reply model picker, config/prompt validation,
// pending status state machine, XSS escaping, and server.mjs ingest/controls roundtrip.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import {
  aiPage, aiPendingStatus, orderedModelsOf,
  parseGroupAnswerConfigForm, parseGroupAnswerPromptForm,
} from './ai.mjs';
import { hashPassword } from './auth.mjs';

function params(obj) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(obj)) p.set(k, String(v));
  return p;
}

// 1. parseGroupAnswerConfigForm
{
  const ok = parseGroupAnswerConfigForm(params({
    models_json: JSON.stringify(['gpt-6.2-sol', 'deepseek-v4-pro', 'gpt-6.2-sol', 'qwen4-max']),
    mode: 'live',
    max_per_run: '5',
    per_hour: '15',
    per_user_hour: '3',
    user_cooldown: '180',
    max_age_hours: '12',
    max_tokens: '4000',
  }));
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.config.models, ['gpt-6.2-sol', 'deepseek-v4-pro', 'qwen4-max']);
  assert.equal(ok.config.mode, 'live');
  assert.equal(ok.config.max_age_seconds, 12 * 3600);
  assert.equal(ok.config.max_tokens, 4000);

  // Plain no-JS fallback
  const nojs = parseGroupAnswerConfigForm(params({
    models_text: 'grok-4.7, kimi-k3.1-pro\nmimo-v2.6-pro',
    mode: 'shadow',
  }));
  assert.equal(nojs.ok, true);
  assert.deepEqual(nojs.config.models, ['grok-4.7', 'kimi-k3.1-pro', 'mimo-v2.6-pro']);
  assert.equal(nojs.config.mode, 'shadow');

  // Bad model id rejected
  const badId = parseGroupAnswerConfigForm(params({
    models_json: JSON.stringify(['gpt-6.2-sol', 'bad model; rm -rf /']),
    mode: 'live',
  }));
  assert.equal(badId.ok, false);

  // Empty models rejected
  const empty = parseGroupAnswerConfigForm(params({ models_json: '[]', mode: 'live' }));
  assert.equal(empty.ok, false);

  // Bad mode rejected
  const badMode = parseGroupAnswerConfigForm(params({ models_json: '["gpt-6.2-sol"]', mode: 'yolo' }));
  assert.equal(badMode.ok, false);

  // Bounds rejected
  const badTokens = parseGroupAnswerConfigForm(params({
    models_json: '["gpt-6.2-sol"]', mode: 'live', max_tokens: '999999',
  }));
  assert.equal(badTokens.ok, false);
  console.log('  ok   parseGroupAnswerConfigForm validations');
}

// 2. parseGroupAnswerPromptForm
{
  assert.equal(parseGroupAnswerPromptForm(params({ prompt: 'too short' })).ok, false);
  assert.equal(parseGroupAnswerPromptForm(params({ prompt: 'x'.repeat(500) + '\n[TRUNCATED at 60000 chars]' })).ok, false);
  assert.equal(parseGroupAnswerPromptForm(params({ prompt: 'x'.repeat(450001) })).ok, false);
  const good = parseGroupAnswerPromptForm(params({ prompt: 'Line 1\r\nLine 2\r\n' + 'a'.repeat(250) }));
  assert.equal(good.ok, true);
  assert.equal(good.prompt.includes('\r'), false);
  console.log('  ok   parseGroupAnswerPromptForm validations');
}

// 3. aiPendingStatus state machine
{
  const nowIso = new Date().toISOString();
  const oldIso = new Date(Date.now() - 3600_000).toISOString();
  const baseFeed = {
    '178.105.178.27': {
      at: nowIso,
      agents: [{ key: 'group-answer', disabled: false, sync: { config_rev: 'oldrev', prompt_rev: 'p1', last_test: { id: 't1' }, refresh_id: 'r1' } }],
    },
  };

  // Unapplied config -> pending
  let st = aiPendingStatus(baseFeed, { group_answer_config: { rev: 'newrev', at: nowIso, applied: false } });
  assert.equal(st.pending, true);
  assert.equal(st.configPending, true);

  // Applied, recent, but ai.json not yet updated -> STILL pending (no race!)
  st = aiPendingStatus(baseFeed, { group_answer_config: { rev: 'newrev', at: nowIso, applied: true } });
  assert.equal(st.pending, true);
  assert.equal(st.configPending, true);

  // Applied, stale (>10 min) -> stops polling
  st = aiPendingStatus(baseFeed, { group_answer_config: { rev: 'newrev', at: oldIso, applied: true } });
  assert.equal(st.pending, false);

  // Synced in ai.json -> NOT pending
  const syncedFeed = structuredClone(baseFeed);
  syncedFeed['178.105.178.27'].agents[0].sync.config_rev = 'newrev';
  st = aiPendingStatus(syncedFeed, { group_answer_config: { rev: 'newrev', at: nowIso, applied: true } });
  assert.equal(st.pending, false);
  console.log('  ok   aiPendingStatus race-free state transitions');
}

// 4. aiPage rendering + XSS safety + truncation lock + timer warning
{
  const feed = {
    '178.105.178.27': {
      at: new Date().toISOString(),
      agents: [{
        key: 'group-answer',
        disabled: false,
        timer_active: false,
        mode: 'live',
        model: 'gpt-6.2-sol',
        fallback: 'deepseek-v4-pro',
        models: ['gpt-6.2-sol', 'deepseek-v4-pro'],
        settings: { max_per_run: 3, per_hour: 10, per_user_hour: 2, user_cooldown: 300, max_age_seconds: 21600, max_tokens: 3000 },
        available_models: [
          { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol </script><script>alert(1)</script>' },
          { id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro' },
        ],
        prompt: 'Full prompt </textarea><script>alert(2)</script> ' + 'x'.repeat(300),
        prompt_truncated: true,
        prompt_sha256: 'deadbeef1234',
        sync: { last_test: { id: 't1', model: 'gpt-6.2-sol', ok: true, status: 200, latency_ms: 420, reply: 'OK', at: new Date().toISOString() } },
        actions: [],
        counts: { total: 5, queued: 3, held: 1, ignored: 1, errors: 0 },
      }],
    },
  };
  const html = aiPage(feed, {}, {}, { base: '' });
  assert.equal(html.includes('SYSTEMD TIMER PAUSED'), true);
  assert.equal(html.includes('alert(1)</script>'), false);
  assert.equal(html.includes('</textarea><script>'), false);
  assert.equal(html.includes('<script src="/ai-ui.js" defer>'), true);
  assert.equal(html.includes('Save System Prompt</button>'), true);
  assert.equal(html.includes('disabled data-confirm="Save updated system prompt'), true);
  assert.equal(html.includes('Last live test (gpt-6.2-sol):'), true);
  assert.deepEqual(orderedModelsOf(feed['178.105.178.27'].agents[0]), ['gpt-6.2-sol', 'deepseek-v4-pro']);
  console.log('  ok   aiPage rendering, XSS escaping, truncation lock, timer warning');
}

// 5. End-to-end live server.mjs ingest/controls + authenticated /ai roundtrip (130 KB UTF-8 prompt)
{
  const tmp = mkdtempSync(join(tmpdir(), 'pcoin-admin-ai-test-'));
  const port = 18795 + Math.floor(Math.random() * 1000);
  const tok = 'test-ingest-token-0123456789abcdef';
  const ingestFile = join(tmp, 'ingest.json');
  const credFile = join(tmp, 'auth.json');
  writeFileSync(ingestFile, JSON.stringify({ tokens: { '178.105.178.27': tok } }));      // a token speaks for the host it is named after
  writeFileSync(join(tmp, 'allowed-ips.txt'), '127.0.0.1\n::1\n');

  // Seed test credential file directly (auth.mjs reads ADMIN_CRED at import time)
  writeFileSync(credFile, JSON.stringify({ username: 'tester', ...hashPassword('test-password-12345') }));

  const child = spawn(process.execPath, [join(import.meta.dirname, 'server.mjs')], {
    env: {
      ...process.env,
      ADMIN_PORT: String(port),
      ADMIN_ROOT: '1',
      ADMIN_DATA: tmp,
      ADMIN_INGEST: ingestFile,
      ADMIN_CRED: credFile,
      ADMIN_SESSION_FILE: join(tmp, 'sessions.json'),
      ADMIN_ALLOWED_IPS: join(tmp, 'allowed-ips.txt'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const base = `http://127.0.0.1:${port}`;
  try {
    // Wait for server listen
    let ready = false;
    for (let i = 0; i < 40; i++) {
      try {
        const r = await fetch(`${base}/`);
        if (r.status === 200) { ready = true; break; }
      } catch {}
      await new Promise(r => setTimeout(r, 100));
    }
    assert.equal(ready, true, 'server did not start');

    // A) /ingest/ai accepts a 130 KB untruncated UTF-8 prompt (well above old 60KB cap)
    const bigPrompt = '# PCoin Prompt\n' + 'Line of verified facts — UTF8 ✓\n'.repeat(4200);
    assert.ok(bigPrompt.length > 130000);
    const aiRes = await fetch(`${base}/ingest/ai`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        host: '178.105.178.27',
        hostname: 'test-host',
        agents: [{
          key: 'group-answer',
          model: 'mimo-v2.6-flash',
          models: ['mimo-v2.6-flash', 'deepseek-v4.1-flash'],
          prompt: bigPrompt,
          prompt_truncated: false,
          available_models: [{ id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol' }],
        }],
      }),
    });
    assert.equal(aiRes.status, 200, await aiRes.text());
    const storedAi = JSON.parse(readFileSync(join(tmp, 'ai.json'), 'utf8'));
    assert.equal(storedAi['178.105.178.27'].agents[0].prompt.length, bigPrompt.length);

    // B) Log in to authenticated panel
    const loginRes = await fetch(`${base}/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ username: 'tester', password: 'test-password-12345' }),
    });
    assert.equal(loginRes.status, 303);
    const setCookie = loginRes.headers.get('set-cookie') || '';
    const cookie = setCookie.split(';')[0];
    assert.ok(cookie.startsWith('pcadm='), setCookie);

    // C) GET /ai, GET /ai-ui.js, GET /ai/status all work
    const aiGet = await fetch(`${base}/ai`, { headers: { cookie } });
    assert.equal(aiGet.status, 200);
    const aiHtml = await aiGet.text();
    assert.ok(aiHtml.includes('id="ga-picker-data"'));
    assert.ok(aiHtml.includes('src="/ai-ui.js"'));

    const uiJs = await fetch(`${base}/ai-ui.js`, { headers: { cookie } });
    assert.equal(uiJs.status, 200);
    assert.ok((uiJs.headers.get('content-type') || '').includes('javascript'));
    assert.ok((await uiJs.text()).includes('ga-model-chips'));

    // D) Authenticated POST /ai: save_config, save_prompt (130KB UTF-8!), test_model, refresh_models
    const rCfg = await fetch(`${base}/ai`, {
      method: 'POST',
      redirect: 'manual',
      headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        action: 'save_config',
        models_json: JSON.stringify(['gpt-6.2-sol', 'deepseek-v4-pro']),
        mode: 'live',
        max_per_run: '4',
        per_hour: '12',
        per_user_hour: '3',
        user_cooldown: '240',
        max_age_hours: '8',
        max_tokens: '3500',
      }),
    });
    assert.equal(rCfg.status, 303);
    assert.equal(rCfg.headers.get('location'), '/ai?saved=config#ga-models');

    const rPrompt = await fetch(`${base}/ai`, {
      method: 'POST',
      redirect: 'manual',
      headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ action: 'save_prompt', prompt: bigPrompt }),
    });
    assert.equal(rPrompt.status, 303);

    const rTest = await fetch(`${base}/ai`, {
      method: 'POST',
      redirect: 'manual',
      headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ action: 'test_model', test_model: 'gpt-6.2-sol' }),
    });
    assert.equal(rTest.status, 303);

    const rRef = await fetch(`${base}/ai`, {
      method: 'POST',
      redirect: 'manual',
      headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ action: 'refresh_models' }),
    });
    assert.equal(rRef.status, 303);

    // GET /ai/status reports pending=true for all 4
    const statusJson = await (await fetch(`${base}/ai/status`, { headers: { cookie } })).json();
    assert.equal(statusJson.pending, true);
    assert.equal(statusJson.configPending, true);
    assert.equal(statusJson.promptPending, true);
    assert.equal(statusJson.testPending, true);
    assert.equal(statusJson.refreshPending, true);

    // E) Pull /ingest/controls returns all 4 unapplied intents with intact UTF-8 prompt (no \uFFFD!)
    const pull1 = await (await fetch(`${base}/ingest/controls`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' },
      body: '{}',
    })).json();
    assert.deepEqual(pull1.group_answer_config.models, ['gpt-6.2-sol', 'deepseek-v4-pro']);
    assert.equal(pull1.group_answer_prompt.prompt, bigPrompt);
    assert.equal(pull1.group_answer_prompt.prompt.includes('\uFFFD'), false);
    assert.equal(pull1.group_answer_test.model, 'gpt-6.2-sol');
    assert.ok(pull1.group_answer_refresh_models.id);

    // F) Ack via ai_acks marks applied and drops 130KB prompt copy from controls.json
    const ackRes = await fetch(`${base}/ingest/controls`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        ack: [],
        announced: [],
        ai_acks: {
          config_rev: pull1.group_answer_config.rev,
          prompt_rev: pull1.group_answer_prompt.rev,
          test_id: pull1.group_answer_test.id,
          refresh_id: pull1.group_answer_refresh_models.id,
        },
      }),
    });
    assert.equal(ackRes.status, 200);
    const ackTxt = await ackRes.text();
    assert.ok(ackTxt.includes('ai_acks 4'), ackTxt);

    const ctlAfter = JSON.parse(readFileSync(join(tmp, 'controls.json'), 'utf8'));
    assert.equal(ctlAfter.group_answer_config.applied, true);
    assert.equal(ctlAfter.group_answer_prompt.applied, true);
    assert.equal('prompt' in ctlAfter.group_answer_prompt, false);
    assert.equal(ctlAfter.group_answer_test.applied, true);
    assert.equal(ctlAfter.group_answer_refresh_models.applied, true);

    // G) Next pull returns null for all 4 applied intents (tiny payload!)
    const pull2 = await (await fetch(`${base}/ingest/controls`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' },
      body: '{}',
    })).json();
    assert.equal(pull2.group_answer_config, null);
    assert.equal(pull2.group_answer_prompt, null);
    assert.equal(pull2.group_answer_test, null);
    assert.equal(pull2.group_answer_refresh_models, null);

    console.log('  ok   server.mjs authenticated /ai + /ingest/ai (130KB UTF-8) + /ingest/controls ai_acks roundtrip');
  } finally {
    child.kill();
    rmSync(tmp, { recursive: true, force: true });
  }
}

console.log('ALL AI CONFIG TESTS PASSED');
