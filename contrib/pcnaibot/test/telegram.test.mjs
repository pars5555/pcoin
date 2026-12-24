// Sending to Telegram (lib/telegram.mjs): a long answer in parts that each stand on their own, and plain text when
// Telegram does not take the markup. Until 2026-12-24 a long code block was cut through its tags, so Telegram
// refused every part of it; the plain copy that went out instead said "&lt;" where the user should read "<".

import test from 'node:test';
import assert from 'node:assert/strict';

import { TelegramClient, escapeHtml, plainText, sendPatiently, splitMessage, telegramLength } from '../lib/telegram.mjs';
import { mdToHtml } from '../lib/markdown.mjs';

// Every tag of a part is closed in it, in the right order.
function balanced(part) {
  const open = [];
  for (const [, end, name] of part.matchAll(/<(\/?)([a-z][\w-]*)[^>]*>/gi)) {
    if (!end) open.push(name);
    else if (open.pop() !== name) return false;
  }
  return open.length === 0;
}
const letters = (s) => s.replace(/\s+/g, '');
// Splits, and checks what must hold for every text: whole tags, no part too long or empty, nothing lost or doubled.
function split(html, target) {
  const parts = splitMessage(html, target);
  for (const p of parts) {
    assert.ok(balanced(p), `not a text of its own: ${p.slice(0, 160)}`);
    assert.ok(telegramLength(p) <= (target ?? 3500), `${telegramLength(p)} characters`);
    assert.notEqual(plainText(p).trim(), '');
    assert.doesNotMatch(p, /<(\w+)[^>]*><\/\1>/, 'an empty tag');
  }
  assert.equal(letters(parts.map(plainText).join('')), letters(plainText(html)));
  return parts;
}

test('a long code block arrives as code, in every part', () => {
  const code = Array.from({ length: 300 }, (_, i) => `if (a[${i}] < b && c > ${i}) { run(${i}); }`).join('\n');
  const parts = split(mdToHtml(`Here it is:\n\n\`\`\`js\n${code}\n\`\`\`\n\nThat is all.`));
  assert.ok(parts.length >= 3, `${parts.length} parts`);
  assert.match(parts[0], /^Here it is:\n\n<pre><code class="language-js">if \(a\[0\] &lt; b/);
  for (const p of parts.slice(1)) assert.match(p, /^<pre><code class="language-js">if \(a\[/, 'begins with a whole line of code');
  assert.match(parts.at(-1), /<\/code><\/pre>\n\nThat is all\.$/);
});

test('the cut goes where a reader would make it', () => {
  const short = '<b>Hello</b>';
  assert.deepEqual(split(short, 100), [short]);
  // After a blank line when that is past the middle, else at the end of a line, else after a word.
  const first = 'The first paragraph is a little longer than half.';
  assert.deepEqual(split(`${first}\n\nThe second one.\nWith two lines of its own.`, 80), [first, 'The second one.\nWith two lines of its own.']);
  assert.deepEqual(split(`Short.\n\n${'word '.repeat(30)}end`, 80).map((p) => p.endsWith('word') || p.endsWith('end')), [true, true, true]);
  // A single line that has no spaces is cut where it must be.
  assert.deepEqual(split('x'.repeat(250), 100).map((p) => p.length), [100, 100, 50]);
});

test('never through a tag, an entity or an emoji', () => {
  assert.deepEqual(split(`<b>bold <i>${'both '.repeat(30)}</i>bold</b> plain`, 60).map((p) => /^<b>(bold )?<i>both/.test(p) || /plain$/.test(p)), [true, true, true]);
  const link = split(`<a href="https://e.com/?a=1&amp;b=2">${'link '.repeat(40)}</a>`, 90);
  assert.ok(link.length >= 2 && link.every((p) => p.startsWith('<a href="https://e.com/?a=1&amp;b=2">')), link[1]);
  for (const p of split('&lt;'.repeat(500), 99)) assert.match(p, /^(&lt;)+$/);
  // Every emoji counts as two, and 101 is odd.
  for (const p of split('👍'.repeat(400), 101)) assert.match(p, /^(👍)+$/u);
  assert.equal(telegramLength('<b>👍</b> &amp;'), 4);
  // A tag closed in the first part is not opened again in the next.
  const [one, two] = split(`<pre>x = 1</pre>\n${'word '.repeat(30)}`, 100);
  assert.match(one, /^<pre>x = 1<\/pre>\nword/);
  assert.match(two, /^word/);
});

test('without its markup a text reads as it was meant', () => {
  const said = 'if (a < b && c > d) "x" &lt; &amp;';
  assert.equal(plainText(`<b>${escapeHtml(said)}</b>`), said);
});

test('a long text arrives whole, or the caller learns that it did not', async () => {
  const LINES = Array.from({ length: 300 }, (_, i) => `line ${i + 1} ${'.'.repeat(30)}`).join('\n');
  const parts = splitMessage(LINES);
  assert.ok(parts.length >= 3);
  // `go` answers the n-th request: 'ok', 'lost' (nobody knows whether it arrived) or 'no'.
  const send = async (html, go) => {
    const sent = [];
    const fetchImpl = async (url, init) => {
      const what = go[sent.push(JSON.parse(init.body).text) - 1] ?? 'ok';
      if (what === 'lost') throw new TypeError('fetch failed');
      return new Response(JSON.stringify(what === 'no' ? { ok: false, error_code: 400, description: 'Bad Request' } : { ok: true, result: { message_id: sent.length } }));
    };
    return { sent, results: await new TelegramClient('1:test', { fetchImpl }).sendLong(7, html) };
  };
  const fine = (r) => r.ok || r.unknown;

  const once = await send(LINES, ['ok', 'lost']);
  assert.deepEqual(once.sent, [parts[0], parts[1], parts[1], ...parts.slice(2)], 'the unclear part once more, then the rest');
  assert.ok(once.results.every((r) => r.ok));
  const twice = await send(LINES, ['ok', 'lost', 'lost']);
  assert.deepEqual(twice.sent, [parts[0], parts[1], parts[1], ...parts.slice(2)], 'still unclear: the rest goes out all the same');
  assert.ok(twice.results.every(fine) && !twice.results.every((r) => r.ok));
  const refused = await send(LINES, ['ok', 'no']);
  assert.deepEqual(refused.sent, parts.slice(0, 2), 'a definite no ends it');
  assert.equal(refused.results.every(fine), false);
  // A short answer that never comes is as bad as a hole in a long one.
  assert.deepEqual((await send('Hello', ['lost'])).sent, ['Hello', 'Hello']);
});

test('"too many messages" is waited for, once, as long as Telegram says', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const answers = [{ ok: false, rateLimited: true, retryAfter: 3 }, { ok: true, result: { message_id: 9 } }];
  const sent = [];
  const tg = { sendMessage: async (...a) => { sent.push(a); return answers.shift(); } };
  const r = sendPatiently(tg, 7, 'Hello', { x: 1 });
  await Promise.resolve();
  await Promise.resolve();
  t.mock.timers.tick(3999);
  assert.equal(sent.length, 1);
  t.mock.timers.tick(1);
  assert.equal((await r).ok, true);
  assert.deepEqual(sent, [[7, 'Hello', { x: 1 }], [7, 'Hello', { x: 1 }]]);

  // Trouble on Telegram's side: after a moment, also when all it sends is a page of its web server.
  for (const answer of [() => Response.json({ ok: false, error_code: 500, description: 'Internal Server Error' }, { status: 500 }), () => new Response('<html>', { status: 502 })]) {
    const asked = [];
    const client = new TelegramClient('1:test', { fetchImpl: async () => (asked.push(1) === 1 ? answer() : Response.json({ ok: true, result: { message_id: 9 } })) });
    const again = client.sendLong(7, 'Hello');
    for (let i = 0; i < 200 && asked.length < 2; i++) { t.mock.timers.tick(100); await new Promise((go) => setImmediate(go)); }
    assert.deepEqual([(await again).map((x) => x.ok), asked.length], [[true], 2]);
  }

  // Not told for how long, or for very long: that answer stands.
  for (const retryAfter of [null, 61]) {
    const vague = { ok: false, rateLimited: true, retryAfter };
    assert.equal(await sendPatiently({ sendMessage: async () => vague }, 7, 'Hello'), vague);
  }
});

test('Telegram does not take the markup: the same words go out plain, with the same buttons, once', async () => {
  const sent = [];
  const answers = [
    { ok: false, error_code: 400, description: "Bad Request: can't parse entities: Unexpected end tag at byte offset 5" },
    { ok: true, result: { message_id: 5 } },
  ];
  const fetchImpl = async (url, init) => { sent.push(JSON.parse(init.body)); return new Response(JSON.stringify(answers.shift())); };
  const keyboard = { inline_keyboard: [[{ text: 'OK', callback_data: 'x' }]] };
  const r = await new TelegramClient('1:test', { fetchImpl }).sendMessage(7, 'a &lt; b</b>', { reply_markup: keyboard });
  assert.equal(r.result.message_id, 5);
  assert.deepEqual(sent.map((m) => [m.text, m.parse_mode]), [['a &lt; b</b>', 'HTML'], ['a < b', undefined]]);
  assert.deepEqual(sent[1].reply_markup, keyboard);

  // No answer at all: it may have arrived, so it is not sent again.
  let tries = 0;
  const lost = await new TelegramClient('1:test', { fetchImpl: async () => { tries++; throw new TypeError('fetch failed'); } }).sendMessage(7, 'Hello');
  assert.deepEqual([lost.ok, lost.unknown, tries], [false, true, 1]);
});
