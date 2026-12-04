#!/usr/bin/env node
// Unit tests for contrib/contact/server.mjs — pure local, zero external network.
// Run: node contrib/contact/server.test.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createContactServer, solveChallengeForTest } from './server.mjs';

let pass = 0;
let fail = 0;

async function test(name, fn) {
  try {
    await fn();
    pass++;
    console.log(`  ok    ${name}`);
  } catch (err) {
    fail++;
    console.error(`  FAIL  ${name}\n        ${err.stack || err.message}`);
  }
}

async function withServer(opts, fn) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcoin-contact-test-'));
  const sent = [];
  let tgBehavior = async (token, chatId, text) => {
    sent.push({ token, chatId, text });
    return { ok: true, status: 200 };
  };
  let nowMs = 1_795_300_000_000;
  const server = createContactServer({
    telegramToken: 'TEST_TOKEN',
    telegramChats: ['-1004340510788', '508669931'],
    dataDir: tmpDir,
    now: () => nowMs,
    minCooldownMs: 0,
    sendTelegram: (...args) => tgBehavior(...args),
    ...opts,
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const getProof = async (dwellMs = 4000) => {
    const r = await fetch(`${base}/api/contact/challenge`);
    const j = await r.json();
    const form_proof = solveChallengeForTest(j.token, j.difficulty);
    nowMs += dwellMs;
    return { form_token: j.token, form_proof };
  };
  try {
    await fn({
      base,
      sent,
      logPath: path.join(tmpDir, 'submissions.jsonl'),
      spamPath: path.join(tmpDir, 'spam.jsonl'),
      setTg: (f) => { tgBehavior = f; },
      advanceMs: (ms) => { nowMs += ms; },
      getProof,
    });
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

await withServer({}, async ({ base, sent, logPath, spamPath, getProof }) => {
  await test('GET /api/contact/health returns 200 ok', async () => {
    const r = await fetch(`${base}/api/contact/health`);
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.ok, true);
    assert.equal(j.chats, 2);
  });

  await test('POST without security challenge fails with 400', async () => {
    const r = await fetch(`${base}/api/contact`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.9' },
      body: JSON.stringify({
        topic: 'other',
        name: 'Bot',
        reply_to: 'bot@example.com',
        message: 'Direct HTTP POST trying to skip challenge token.',
      }),
    });
    assert.equal(r.status, 400);
    assert.equal(sent.length, 0);
  });

  await test('POST too fast (< 3s dwell) fails with 400', async () => {
    const ch = await getProof(500);
    const r = await fetch(`${base}/api/contact`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.9' },
      body: JSON.stringify({
        topic: 'other',
        name: 'FastBot',
        reply_to: 'fast@example.com',
        message: 'Submitting immediately without human dwell time.',
        ...ch,
      }),
    });
    assert.equal(r.status, 400);
    assert.equal(sent.length, 0);
  });

  await test('POST valid JSON forwards to both Telegram chats and persists JSONL', async () => {
    const ch = await getProof();
    const r = await fetch(`${base}/api/contact`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'CF-Connecting-IP': '198.51.100.10',
        'CF-IPCountry': 'US',
      },
      body: JSON.stringify({
        topic: 'promotion',
        name: '100x Founder',
        reply_to: '@Founder100X',
        message: 'We have 10+ TG channels and want to discuss a campaign for PCoin.',
        ...ch,
      }),
    });
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.ok, true);
    assert.match(j.id, /^C-\d{8}-[0-9a-f]{6}$/);
    assert.equal(sent.length, 2);
    assert.equal(sent[0].chatId, '-1004340510788');
    assert.equal(sent[1].chatId, '508669931');
    assert.match(sent[0].text, /Promotion \/ Marketing offer/);
    assert.match(sent[0].text, /@Founder100X/);
    assert.match(sent[0].text, /198\.51\.100\.10 \(US\)/);

    const lines = fs.readFileSync(logPath, 'utf8').trim().split('\n');
    assert.equal(lines.length, 1);
    const rec = JSON.parse(lines[0]);
    assert.equal(rec.id, j.id);
    assert.equal(rec.deliveredCount, 2);

    // Reusing the same challenge token fails
    const replay = await fetch(`${base}/api/contact`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.10' },
      body: JSON.stringify({
        topic: 'other',
        name: 'Replay',
        reply_to: '@replay',
        message: 'Trying to replay the exact same token again.',
        ...ch,
      }),
    });
    assert.equal(replay.status, 400);
  });

  await test('POST honeypot returns 200 ok silently without sending to Telegram', async () => {
    const before = sent.length;
    const r = await fetch(`${base}/api/contact`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.11' },
      body: JSON.stringify({
        topic: 'other',
        name: 'Bot',
        reply_to: 'bot@example.com',
        message: 'Buy cheap followers right now!',
        company: 'SpamCorp LLC',
      }),
    });
    assert.equal(r.status, 200);
    assert.equal(sent.length, before);
    assert.match(fs.readFileSync(spamPath, 'utf8'), /honeypot:company/);
  });

  await test('POST spam patterns (adult obfuscation, shorteners, bot mashups, unsubscribe, dupes) drop silently', async () => {
    const before = sent.length;
    const cases = [
      { name: 'k.m. fdac', reply_to: 'ehn@hqtjlxi.whf mw @ftmoaoli', message: 'Check out our product demo right now!' },
      { name: 'Spam1', reply_to: 'a@b.com', message: 'uncountable lo**li po^^rn https://in.mt/CH5' },
      { name: 'Spam2', reply_to: 'sales@leadgen.com', message: 'Book demo now. Unsubscribe here: https://example.com/unsub' },
      { name: 'Spam3', reply_to: 'promo@x.com', message: 'Great deal at https://tumy.cc/RocketToons today!' },
      { name: 'Dupe', reply_to: '@Founder100X', message: 'We have 10+ TG channels and want to discuss a campaign for PCoin.' },
    ];
    for (const c of cases) {
      const ch = await getProof();
      const r = await fetch(`${base}/api/contact`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.55' },
        body: JSON.stringify({ topic: 'other', ...c, ...ch }),
      });
      assert.equal(r.status, 200);
      assert.equal((await r.json()).id, 'ok');
    }
    assert.equal(sent.length, before);
  });

  await test('POST legitimate bug report passes anti-spam filters', async () => {
    const before = sent.length;
    const ch = await getProof();
    const r = await fetch(`${base}/api/contact`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.77' },
      body: JSON.stringify({
        topic: 'bug',
        name: 'Nastyasiwannabe',
        reply_to: 'kurplooey@gmail.com',
        message: 'Reviewing installers: linux.sh grants sudo under $HOME/.local/share/aicontrol and install.ps1 skips missing sha256.',
        ...ch,
      }),
    });
    assert.equal(r.status, 200);
    assert.match((await r.json()).id, /^C-/);
    assert.equal(sent.length, before + 2);
  });

  await test('POST missing/short message returns 400 validation error', async () => {
    const r = await fetch(`${base}/api/contact`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.12' },
      body: JSON.stringify({ topic: 'bug', name: 'Alice', reply_to: 'a@b.c', message: 'hi' }),
    });
    assert.equal(r.status, 400);
    const j = await r.json();
    assert.equal(j.ok, false);
    assert.match(j.error, /10 characters/i);
  });

  await test('POST form-urlencoded from browser with proof redirects 303 to /contact/?sent=1', async () => {
    const ch = await getProof();
    const body = new URLSearchParams({
      topic: 'partnership',
      name: 'Bob',
      reply_to: 'bob@example.org',
      message: 'Hello team, interested in integrating PCN payments on our site.',
      ...ch,
    });
    const r = await fetch(`${base}/api/contact`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'text/html,application/xhtml+xml',
        'CF-Connecting-IP': '198.51.100.13',
      },
      body,
    });
    assert.equal(r.status, 303);
    assert.match(r.headers.get('location') || '', /^\/contact\/\?sent=1&id=C-/);
  });
});

await withServer({ maxPerIpPerHour: 2 }, async ({ base, getProof }) => {
  await test('Per-IP rate limit blocks after threshold with 429', async () => {
    const makeReq = async (idx) => fetch(`${base}/api/contact`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.5' },
      body: JSON.stringify({
        topic: 'other',
        name: 'Tester',
        reply_to: 't@example.com',
        message: `Testing rate limit with a unique valid length message #${idx}.`,
        ...(await getProof()),
      }),
    });
    assert.equal((await makeReq(1)).status, 200);
    assert.equal((await makeReq(2)).status, 200);
    assert.equal((await makeReq(3)).status, 429);
  });
});

await withServer({}, async ({ base, setTg, logPath, getProof }) => {
  await test('Partial Telegram delivery failure still succeeds (200)', async () => {
    setTg(async (_tok, chatId) => chatId === '508669931' ? { ok: true } : { ok: false, error: 'HTTP 500' });
    const r = await fetch(`${base}/api/contact`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.7' },
      body: JSON.stringify({
        topic: 'support',
        name: 'Carol',
        reply_to: '@carol',
        message: 'Need help with my deposit confirmation status please.',
        ...(await getProof()),
      }),
    });
    assert.equal(r.status, 200);
    const rec = JSON.parse(fs.readFileSync(logPath, 'utf8').trim());
    assert.equal(rec.deliveredCount, 1);
  });

  await test('Total Telegram delivery failure still logs to disk and returns 503', async () => {
    setTg(async () => ({ ok: false, error: 'timeout' }));
    const r = await fetch(`${base}/api/contact`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.8' },
      body: JSON.stringify({
        topic: 'other',
        name: 'Dave',
        reply_to: 'dave@example.com',
        message: 'Important message that must still be logged locally on outage.',
        ...(await getProof()),
      }),
    });
    assert.equal(r.status, 503);
    const lines = fs.readFileSync(logPath, 'utf8').trim().split('\n');
    assert.equal(lines.length, 2);
    assert.equal(JSON.parse(lines[1]).deliveredCount, 0);
  });
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exitCode = fail ? 1 : 0;
