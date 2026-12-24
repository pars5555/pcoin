// The chat models a user can choose, and what a message costs them.
//
// ONE IS FREE, THE OTHERS ARE PAID BY USE (owner, 2026-12-23: "good models to chose by users, all paid
// and copilot free", "all should be charged with api prices"). Paid means: OonaCode's price per token x
// our margin (1: nothing on top), on the tokens the model itself reports for the answer.
//
// HOW A PAID MESSAGE IS CHARGED (bot.mjs runChat):
//   * before the call the worst case is reserved -- the text we send plus the longest answer we allow --
//     so nobody can spend more than they have; a small balance shortens the longest answer instead of
//     refusing, down to MIN_ANSWER_TOKENS;
//   * after it, what was really used is taken and the rest goes back at once;
//   * no answer, no charge: a model that is down, times out or returns nothing costs the user nothing.

import { ceilDiv, parseScaled, tokensToMicroUsd } from './money.mjs';
import { moneyLabel } from './media.mjs';

export const MAX_ANSWER_TOKENS = 8000;
export const MIN_ANSWER_TOKENS = 2000;        // several models think first, and that counts too
// The free model's longest answer, which the house pays for.
export const FREE_ANSWER_TOKENS = 4096;
// An ordinary message, for the "about $X a message" in the menu: the instructions, some conversation
// and a few paragraphs back.
const TYPICAL = { input: 4000, output: 400 };
const PICTURE_TOKENS = 3000;

// Every chat model in OonaCode's list (by its own `modality` field, never by name), as the bot keeps it.
export function extractChatModels(all) {
  const out = [];
  const seen = new Set();
  for (const m of (Array.isArray(all) ? all : [])) {
    if (!m || typeof m.id !== 'string') continue;
    const id = m.id.trim();
    const mod = String(m.modality || '').trim().toLowerCase();
    if (!id || seen.has(id) || (mod !== 'chat' && mod !== 'text')) continue;
    seen.add(id);
    const cap = m.capabilities ?? {};
    const row = {
      id,
      label: String(m.display_name || m.name || id).trim() || id,
      available: m.available !== false,
      modality: mod,
      vision: cap.vision?.supported === true || cap.image_input?.supported === true,
    };
    const p = m.pricing;
    if (p && typeof p === 'object' && (p.input_per_mtok !== undefined || p.output_per_mtok !== undefined)) {
      row.pricing = {
        input_per_mtok: p.input_per_mtok ?? null, output_per_mtok: p.output_per_mtok ?? null,
        cache_read_per_mtok: p.cache_read_per_mtok ?? null, cache_write_per_mtok: p.cache_write_per_mtok ?? null,
      };
    }
    out.push(row);
  }
  return out;
}

// "DeepSeek V4 Pro (preview)" -> "DeepSeek V4 Pro": the name on a button.
export const modelName = (row) => String(row?.label ?? row?.id ?? '').replace(/\s*\([^)]*\)/g, '').trim() || String(row?.id ?? '');

// Prices per million tokens as whole numbers (x 1e9), or null when the model has none -- then it cannot
// be sold. Text the provider kept from an earlier message (cache) has a lower price of its own; where a
// model names none, that text costs the ordinary one.
export function priceRow(row) {
  const p = row?.pricing;
  const e9 = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? parseScaled(v, 9) : null);
  const input = e9(p?.input_per_mtok);
  const output = e9(p?.output_per_mtok);
  if (input === null || output === null || (input === 0n && output === 0n)) return null;
  return { input, output, read: e9(p.cache_read_per_mtok) ?? input, write: e9(p.cache_write_per_mtok) ?? input };
}

// What an answer really cost, from the usage the model reported, in micro-USD with our margin. null when
// it cannot be read. Measured 2026-12-23 on every model here: `input_tokens` does NOT include the cached
// ones, which are counted beside it.
export function usageMicro(usage, price, marginE6) {
  const n = (v, missing = null) => (Number.isInteger(v) && v >= 0 ? v : v === undefined || v === null ? missing : null);
  const parts = [[n(usage?.input_tokens), price.input], [n(usage?.output_tokens), price.output],
    [n(usage?.cache_read_input_tokens, 0), price.read], [n(usage?.cache_creation_input_tokens, 0), price.write]];
  if (parts.some(([t]) => t === null)) return null;
  return parts.reduce((sum, [t, p]) => sum + tokensToMicroUsd(t, p, marginE6), 0n);
}

// How many tokens a request is, on the safe side. A picture is counted by itself, not by its base64.
export function estimateTokens(body) {
  let pictures = 0;
  const json = JSON.stringify(body, (k, v) => {
    if (v && v.type === 'image' && v.source) { pictures++; return undefined; }
    return v;
  });
  return Math.ceil(Buffer.byteLength(json ?? '', 'utf8') / 2) + pictures * PICTURE_TOKENS + 300;
}

// The longest answer this balance allows, and what to reserve for it; null when not even a short one.
export function answerBudget({ body, price, marginE6, balanceMicro }) {
  const dearest = price.write > price.input ? price.write : price.input;
  const inMicro = tokensToMicroUsd(estimateTokens(body), dearest, marginE6);
  const left = BigInt(balanceMicro) - inMicro;
  const cost = (n) => tokensToMicroUsd(n, price.output, marginE6);
  let maxTokens = MAX_ANSWER_TOKENS;
  if (cost(maxTokens) > left) {
    if (left <= 0n) return null;
    maxTokens = Number((left * BigInt(MAX_ANSWER_TOKENS)) / cost(MAX_ANSWER_TOKENS));
    while (maxTokens > 0 && cost(maxTokens) > left) maxTokens--;
    if (maxTokens < MIN_ANSWER_TOKENS) return null;
  }
  return { maxTokens, microUsd: inMicro + cost(maxTokens) };
}

// What a message costs: $0.0043 · $0.18 · under $0.0001. Rounded UP, as every price here is.
export const smallMoney = (micro, dp = 4) => {
  const least = 10n ** BigInt(6 - dp);
  const m = BigInt(micro);
  return m > 0n && m < least ? `<${moneyLabel(least, dp)}` : moneyLabel(ceilDiv(m, least) * least, dp);
};

export const typicalMicro = (price, marginE6) => tokensToMicroUsd(TYPICAL.input, price.input, marginE6) + tokensToMicroUsd(TYPICAL.output, price.output, marginE6);

// The paid models a user may choose right now: on the admin's list, served, and with a price.
export function paidChoices(catalog, settings) {
  const byId = new Map((Array.isArray(catalog) ? catalog : []).map((m) => [m.id, m]));
  return (settings.userChatModels ?? []).filter((id) => id !== settings.chatModel).map((id) => byId.get(id))
    .filter((row) => row && row.available !== false && priceRow(row))
    .map((row) => ({ id: row.id, name: modelName(row), vision: row.vision === true, price: priceRow(row) }));
}

export const freeModelName = (catalog, settings) => modelName((catalog ?? []).find((m) => m.id === settings.chatModel) ?? { id: settings.chatModel });
export const seesPictures = (catalog, id) => (catalog ?? []).find((m) => m.id === id)?.vision === true;
