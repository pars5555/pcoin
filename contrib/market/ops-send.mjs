// SEND PCN FROM market-hot, for the admin panel's "Send PCN" page. THIS SPENDS.
//
// The owner asked for it on 2026-09-24: "in the admin there should be a sending
// function from my market hot, so I input the address and amount and send" --
// for things like the 500 PCN pool bounty, which until now meant finding a
// wallet by hand. market-hot is already the wallet this process delivers from,
// so this adds no key, no wallet and no host that was not already spending. It
// adds one narrow, capped, separately-credentialled way to ask it to.
//
// THE GUARDS, and why each is here:
//
//   * ITS OWN TOKEN (`sendToken`), not the read token and not the refund token.
//     Unset means sending is OFF, not open.
//   * THE OWNER'S AUTHENTICATOR CODE is checked by the panel before it calls
//     this. A code is not something this host can verify -- it never holds the
//     owner's TOTP secret -- so the token proves "the panel asked", and the caps
//     below bound what a compromised panel could do with it.
//   * NO CAP BY DEFAULT, by the owner's decision (2026-09-24: "capping
//     transactions is ok for market only ... i wanna send manually there should
//     not be cap"). This page is HIS manual send; the market's automatic
//     deliveries keep their own limits in delivery.mjs, untouched. His
//     authenticator code, checked once per send by the panel, is the gate.
//     `sendMaxPcn` / `sendDayMaxPcn` still work if set above 0 -- per send, and
//     per rolling 24 hours counted from the WALLET's own `send:` history so a
//     restart cannot reset them -- but they are not set.
//   * THE BALANCE IS CHECKED BEFORE SENDING, so "not enough in market-hot" is a
//     plain refusal instead of a node error that reads like a lost answer.
//   * If the wallet's history cannot be read, nothing is sent: the duplicate
//     check needs it, and an unanswerable question must not resolve to the
//     answer that spends money.
//   * IDEMPOTENT BY COMMENT, like the refund path and delivery.mjs: the key goes
//     into the transaction's comment, and a key already on a send returns that
//     txid instead of paying twice. The panel mints the key when it draws the
//     form, so a double-click or a retried request is the same key.
//   * An answer that never came back is reported as exactly that -- the send may
//     or may not have gone out -- never as "failed". The codes and `unsent` mean what
//     they mean in ops-refund.mjs, and for the same reason the earlier payment is
//     looked for before the address and the amount are judged.

import { timingSafeEqual } from 'node:crypto';
import { validatePcnAddress, isPqV2Address } from './address.mjs';
import { walletHistory, standingSend, onePerKey, sendFailure, html } from './wallet-history.mjs';

/** Constant-time text compare, on BYTES: 64 accented letters are 128 bytes, and
 *  timingSafeEqual throws when the two sizes differ. */
export const same = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};
const DAY_S = 86400;

/**
 * @returns {{ code: number, obj: object }} -- never throws.
 * `node.wallet(method, params)` is the market-hot wallet RPC, as in delivery.mjs.
 */
export async function opsSendPcn({ auth = '', raw = '', cfg = {}, node, notify = () => {}, now = Date.now(), chainHeight = null }) {
  const want = cfg.sendToken;
  if (!want) {
    return { code: 503, obj: { error: 'no sendToken is configured, so sending from market-hot is '
      + 'switched off here. This is not an authentication failure.' } };
  }
  const m = String(auth).match(/^Bearer\s+(.+)$/i);
  if (!m || !same(m[1], want)) {
    return { code: 401, obj: { error: 'sending needs the send token, which is neither the read '
      + 'token nor the refund token' } };
  }
  let b;
  try { b = JSON.parse(String(raw || '')); } catch { b = null; }
  if (!b || typeof b !== 'object') return { code: 400, obj: { error: 'body must be one JSON object' } };

  const key = String(b.key || '').trim();
  const to = String(b.to || '').trim();
  const pcn = Number(b.pcn);
  const note = String(b.note || '').replace(/[^\x20-\x7e]/g, '').trim().slice(0, 80);
  // 0 or unset = no limit (owner, 2026-09-24). Only a positive value binds.
  const MAX = Number(cfg.sendMaxPcn) > 0 ? Number(cfg.sendMaxPcn) : Infinity;
  const DAY_MAX = Number(cfg.sendDayMaxPcn) > 0 ? Number(cfg.sendDayMaxPcn) : Infinity;

  if (!/^send:[0-9A-Za-z._-]{6,80}$/.test(key)) {
    return { code: 400, obj: { error: 'a send needs its idempotency key (send:...); nothing was sent' } };
  }
  return onePerKey(key, () => sendOnce({ b, key, to, pcn, note, MAX, DAY_MAX, node, notify, now, chainHeight }));
}

async function sendOnce({ b, key, to, pcn, note, MAX, DAY_MAX, node, notify, now, chainHeight }) {
  // Look before anything else: already sent under this key? And how much went out in
  // the last 24 hours? One read answers both, and a read that fails sends nothing.
  let txs;
  try {
    txs = await walletHistory(node);
  } catch (e) {
    return { code: 503, obj: { error: `could not read market-hot's history (${e.message}), so neither `
      + `the duplicate check nor the daily cap can be answered. Nothing was sent.` } };
  }
  const live = txs.filter((t) => standingSend(t) && String(t.comment || '').startsWith('send:'));
  const prior = live.find((t) => t.comment === key);
  if (prior) {
    return { code: 200, obj: { ok: true, already: true, txid: prior.txid, to: prior.address || null,
      pcn: Number.isFinite(Number(prior.amount)) ? Math.abs(Number(prior.amount)) : null,
      note: 'a send carrying this key already went out; nothing new was broadcast' } };
  }

  const unsent = (error) => ({ code: 400, obj: { error, unsent: true } });
  let height = chainHeight;
  if (height === null && isPqV2Address(to) && typeof node?.rpc === 'function') {
    try {
      const h = await node.rpc('getblockcount', []);
      if (Number.isInteger(h) && h >= 0) height = h;
    } catch { /* fail closed: leave height null so pc1z is refused */ }
  }
  const av = validatePcnAddress(to, { chainHeight: height });
  if (!av.valid) return unsent(`${av.error}; nothing was sent`);
  const dest = av.normalized;
  if (!Number.isFinite(pcn) || pcn <= 0) return unsent(`amount must be a number above 0; got ${b.pcn}. Nothing was sent.`);
  if (pcn > MAX) return unsent(`amount must be at most ${MAX} PCN per send (sendMaxPcn); got ${b.pcn}. Nothing was sent.`);
  const amount = Number(pcn.toFixed(8));

  const nowS = Math.floor(now / 1000);
  // Grouped by txid: listtransactions lists a multi-output send once per output.
  const byTx = new Map();
  for (const t of live) {
    if (nowS - Number(t.time || 0) >= DAY_S) continue;
    byTx.set(t.txid, (byTx.get(t.txid) || 0) + Math.abs(Number(t.amount || 0)));
  }
  const sentToday = [...byTx.values()].reduce((s, v) => s + v, 0);
  if (Number.isFinite(DAY_MAX) && sentToday + amount > DAY_MAX + 1e-9) {
    return unsent(`this would take the last 24 hours to ${(sentToday + amount).toFixed(8)} PCN, `
      + `over the ${DAY_MAX} PCN daily limit (${sentToday.toFixed(8)} already sent). Nothing was sent.`);
  }

  // Enough in the wallet? Checked here so a short balance is a plain refusal. A
  // balance that cannot be read does not block: sendtoaddress checks it anyway.
  try {
    const bal = await node.wallet('getbalances', []);
    const have = Number(bal && bal.mine && bal.mine.trusted);
    if (Number.isFinite(have) && amount > have) {
      return unsent(`market-hot holds ${have.toFixed(8)} PCN spendable, less than ${amount} PCN. Nothing was sent.`);
    }
  } catch { /* unreadable balance: let the node decide */ }

  let txid;
  try {
    txid = await node.wallet('sendtoaddress', [dest, amount, key, note, false]);
  } catch (e) {
    return sendFailure(e, key);
  }
  try {
    notify(`\u{1F7E2} <b>${html(amount)} PCN sent from the admin panel</b>\nTo <code>${html(dest)}</code>, from market-hot`
      + `${note ? ` (${html(note)})` : ''}.\ntx <code>${html(txid)}</code>\nWhat to do: nothing, if this was you.`);
  } catch { /* reporting must never break the thing it reports on */ }
  return { code: 200, obj: { ok: true, already: false, txid, pcn: amount, to: dest, sentToday: Number((sentToday + amount).toFixed(8)) } };
}
