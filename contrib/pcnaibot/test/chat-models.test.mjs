// The chat models a user can choose, and what a message costs (lib/chat-models.mjs).
//
// Pinned: the price is OonaCode's per token x our margin, on the tokens the model reports; a use that
// cannot be read is no number at all, never $0 or a guess; what is reserved always covers the longest
// answer that is allowed; a model without a price is never offered.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MAX_ANSWER_TOKENS, MIN_ANSWER_TOKENS, extractChatModels, modelName, priceRow, usageMicro, estimateTokens, answerBudget,
  smallMoney, typicalMicro, paidChoices, freeModelName, seesPictures,
} from '../lib/chat-models.mjs';
import { LIVE_LISTING, CATALOG, SETTINGS, MARGIN_E6 } from './fixtures.mjs';

const LIVE = extractChatModels(LIVE_LISTING);
const row = (id) => LIVE.find((m) => m.id === id);
const OPUS = priceRow(row('claude-opus-5-6'));
const use = (input_tokens, output_tokens, more = {}) => ({ input_tokens, output_tokens, ...more });
const ask = (text) => ({ model: 'claude-opus-5-6', max_tokens: 8000, system: 'Be kind.', messages: [{ role: 'user', content: text }] });

test('a message costs what it used: 4,000 tokens in and 400 out on Claude Opus 5.6', () => {
  // (4000 x $0.48 + 400 x $2.40) / 1M = $0.00288, x 3
  assert.equal(usageMicro(use(4000, 400), OPUS, MARGIN_E6), 8640n);
  assert.equal(smallMoney(8640n), '$0.0087', 'rounded up: nobody pays more than they were told');
  assert.equal(typicalMicro(OPUS, MARGIN_E6), 8640n, 'the figure in the menu is this very message');
  assert.equal(usageMicro(use(0, 0), OPUS, MARGIN_E6), 0n);
  assert.equal(usageMicro(use(1, 0), OPUS, MARGIN_E6), 2n, 'rounded up to a whole micro-dollar');
});

test('text the provider kept from an earlier message has its own price, beside the rest', () => {
  // 10,000 read at $0.024 and 2,000 written at $0.60 per 1M, x 3, on top of the message itself.
  assert.equal(usageMicro(use(4000, 400, { cache_read_input_tokens: 10000, cache_creation_input_tokens: 2000 }), OPUS, MARGIN_E6), 8640n + 720n + 3600n);
  assert.equal(usageMicro(use(4000, 400, { cache_read_input_tokens: null }), OPUS, MARGIN_E6), 8640n);
  // A model that names no such price: that text costs the ordinary one.
  const grok = priceRow(row('grok-4.7'));
  assert.equal(grok.write, grok.input);
  const luna = priceRow(row('gpt-6-luna'));
  assert.deepEqual([luna.read, luna.write], [luna.input, luna.input]);
});

test('a use that cannot be read is not a number', () => {
  for (const bad of [undefined, null, {}, { input_tokens: 5 }, { output_tokens: 5 }, use('4000', 400), use(4000, -1), use(1.5, 1), use(NaN, 1),
    use(1, 1, { cache_read_input_tokens: 'x' }), use(1, 1, { cache_creation_input_tokens: -3 })]) {
    assert.equal(usageMicro(bad, OPUS, MARGIN_E6), null, JSON.stringify(bad));
  }
});

test('the budget: the longest answer when the balance allows it, a shorter one, or none', () => {
  const body = ask('Tell me about foxes.');
  const budget = (balanceMicro) => answerBudget({ body, price: OPUS, marginE6: MARGIN_E6, balanceMicro });
  const full = budget(3_000_000n);
  assert.equal(full.maxTokens, MAX_ANSWER_TOKENS);
  assert.deepEqual(budget(full.microUsd), full, 'exactly enough is enough');

  const less = budget(full.microUsd - 1n);
  assert.ok(less.maxTokens < MAX_ANSWER_TOKENS);
  for (const balance of [full.microUsd - 1n, 40_000n, 20_000n, 16_000n]) {
    const b = budget(balance);
    assert.ok(b.microUsd <= balance, `${balance}: no more is reserved than there is`);
    assert.ok(b.maxTokens >= MIN_ANSWER_TOKENS && b.maxTokens < MAX_ANSWER_TOKENS);
  }
  // The shortest answer worth giving costs 2,000 x $2.40/1M x 3 = $0.0144, and the question comes on top.
  const least = full.microUsd - 57_600n + 14_400n;
  assert.deepEqual(budget(least), { maxTokens: 2000, microUsd: least });
  for (const balance of [least - 1n, 14_400n, 9_000n, 100n, 0n, -500_000n]) assert.equal(budget(balance), null, String(balance));
});

test('what is reserved covers the worst case: every token of the request and the longest answer', () => {
  for (const text of ['hi', 'Բարեւ, ինչպե՞ս ես', '你好，你今天怎么样', '🦊🦊🦊', 'x'.repeat(20000), 'a "quoted"\nline '.repeat(500)]) {
    const body = ask(text);
    const b = answerBudget({ body, price: OPUS, marginE6: MARGIN_E6, balanceMicro: 10_000_000n });
    // One token a character is more than any of these models counts for ordinary text; a CJK or Armenian
    // character can be two or three. estimateTokens allows half a token for every byte.
    const tokens = Math.ceil(Buffer.byteLength(text) / 2);
    assert.ok(estimateTokens(body) >= tokens);
    for (const usage of [use(tokens, b.maxTokens), use(0, b.maxTokens, { cache_creation_input_tokens: tokens }), use(0, b.maxTokens, { cache_read_input_tokens: tokens })]) {
      assert.ok(usageMicro(usage, OPUS, MARGIN_E6) <= b.microUsd, text.slice(0, 20));
    }
  }
});

test('a picture is counted as a picture, not by the size of its file', () => {
  const picture = (bytes) => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(bytes) } });
  const body = (...pictures) => ({ messages: [{ role: 'user', content: [...pictures, { type: 'text', text: 'what is it?' }] }] });
  assert.equal(estimateTokens(body(picture(10))), estimateTokens(body(picture(3_000_000))));
  const one = estimateTokens(body(picture(10))) - estimateTokens(body());
  assert.ok(one >= 3000 && one < 3100, String(one));
});

test('only a model with a price can be paid for', () => {
  const priced = (pricing) => priceRow({ id: 'x', pricing });
  assert.equal(priced(undefined), null);
  assert.equal(priced({ input_per_mtok: 1, output_per_mtok: null }), null);
  assert.equal(priced({ input_per_mtok: '1', output_per_mtok: 2 }), null, 'a word is not a price');
  assert.equal(priced({ input_per_mtok: -1, output_per_mtok: 2 }), null);
  assert.equal(priced({ input_per_mtok: 0, output_per_mtok: 0 }), null, 'nothing is given away by a missing price');
  assert.equal(priced({ input_per_mtok: 0, output_per_mtok: 2 }).input, 0n);
});

test('the menu: the admin\'s list in its order, less what is free, gone, unpriced or not served', () => {
  const s = { ...SETTINGS, userChatModels: ['grok-4.7', 'copilot-auto', 'retired-model', 'deepseek-v4-pro', 'claude-opus-5-6'] };
  assert.deepEqual(paidChoices(CATALOG, s).map((m) => [m.id, m.name, m.vision]),
    [['grok-4.7', 'Grok 4.7', true], ['deepseek-v4-pro', 'DeepSeek V4 Pro', false], ['claude-opus-5-6', 'Claude Opus 5.6', true]]);
  const altered = CATALOG.map((m) => (m.id === 'grok-4.7' ? { ...m, available: false } : m.id === 'claude-opus-5-6' ? { ...m, pricing: undefined } : m));
  assert.deepEqual(paidChoices(altered, s).map((m) => m.id), ['deepseek-v4-pro']);
  assert.deepEqual(paidChoices([], s), [], 'nothing known, nothing sold');
  assert.deepEqual(paidChoices(null, s), []);
  assert.deepEqual(paidChoices(CATALOG, {}), []);
});

test('OonaCode\'s list: chat models by their own kind, once each, with prices and sight', () => {
  const got = extractChatModels([
    { id: ' a ', modality: 'chat', display_name: 'A (beta)', capabilities: { vision: { supported: true } }, pricing: { input_per_mtok: 1, output_per_mtok: 2 } },
    { id: 'a', modality: 'chat' }, { id: 'b', modality: 'Text', name: 'Bee', available: false, capabilities: { image_input: { supported: true } } },
    { id: 'c', modality: 'image' }, { id: 'claude-looking' }, { modality: 'chat' }, null, 'x',
  ]);
  assert.deepEqual(got, [
    { id: 'a', label: 'A (beta)', available: true, modality: 'chat', vision: true,
      pricing: { input_per_mtok: 1, output_per_mtok: 2, cache_read_per_mtok: null, cache_write_per_mtok: null } },
    { id: 'b', label: 'Bee', available: false, modality: 'text', vision: true },
  ]);
  assert.deepEqual(extractChatModels({ data: [] }), []);
  assert.equal(modelName(got[0]), 'A');
  assert.equal(modelName({ id: 'x' }), 'x');
  assert.equal(modelName({ id: 'x', label: '(preview)' }), 'x');
});

test('names and sight, also of a model the list does not have', () => {
  assert.equal(freeModelName(CATALOG, SETTINGS), 'Copilot Auto');
  assert.equal(freeModelName([], SETTINGS), 'copilot-auto');
  assert.equal(freeModelName(null, SETTINGS), 'copilot-auto');
  assert.equal(seesPictures(CATALOG, 'claude-opus-5-6'), true);
  assert.equal(seesPictures(CATALOG, 'deepseek-v4-pro'), false);
  assert.equal(seesPictures(null, 'claude-opus-5-6'), false, 'not known is not yes');
});

test('small money is never shown as nothing', () => {
  assert.equal(smallMoney(0n), '$0.00');
  assert.equal(smallMoney(1n), '<$0.0001');
  assert.equal(smallMoney(99n), '<$0.0001');
  assert.equal(smallMoney(100n), '$0.0001');
  assert.equal(smallMoney(180000n), '$0.18');
});
