// GIVE PCN BACK FROM market-hot, for the wrap desk on another host. THIS SPENDS.
//
// The wrap desk holds no PCN it can spend: deposit addresses and the reserve are
// deliberately unspendable from any server, so a refund comes from a different pot.
// `market-hot` is that pot -- it is already the wallet this process delivers from,
// so this adds no key, no wallet and no host that was not already spending.
//
//   * ITS OWN TOKEN (`refundToken`), not the read token. A read credential must
//     never authorise a spend. Unset means refunds are OFF, not open.
//   * IDEMPOTENT BY COMMENT, as in delivery.mjs: the wrap key goes into the
//     transaction's comment, and a key already on a payment returns that payment.
//     A lookup that fails sends nothing.
//   * CAPPED per refund (`refundMaxPcn`, 600): the largest real one is a single
//     over-limit deposit, a few hundred PCN.
//   * NEVER BACK TO OURSELVES. A customer who withdraws from the exchange straight
//     to their wrap address is paid by THIS wallet, so "back to the sender" would
//     return the coins to us and tell the customer they were refunded. The caller
//     must then say that a person typed the address.
//   * NO validateaddress first: this wallet's RPC identity may not call it, and
//     sendtoaddress refuses a bad address itself without moving anything.
//
// THE ANSWER IS PART OF THE CONTRACT (the admin panel acts on it):
//   200                      sent, now or earlier (`already`)
//   `unsent: true`           the whole wallet history was read and holds no payment
//                            with this key, and none was made now
//   400, 401, 503 without it this request sent nothing; it says nothing about an
//                            earlier one with the same key
//   409, 502, or no answer   not known -- ask again with the same key
// That is why the earlier payment is looked for BEFORE the address and the amount are
// judged: a second try that is refused must not read as "the first one did not pay".
import { validatePcnAddress } from './address.mjs';
import { same } from './ops-send.mjs';
import { walletHistory, standingSend, onePerKey, sendFailure, html } from './wallet-history.mjs';

export async function opsRefundPcn({ auth = '', raw = '', cfg = {}, node, notify = () => {}, chainHeight = null }) {
  const no = (code, error) => ({ code, obj: { error } });
  const want = cfg.refundToken;
  if (!want) return no(503, 'no refundToken is configured, so refunds are switched off here. This is not an authentication failure.');
  const m = String(auth).match(/^Bearer\s+(.+)$/i);
  if (!m || !same(m[1], want)) return no(401, 'refunds need the refund token, which is not the read token');
  let b;
  try { b = JSON.parse(String(raw || '')); } catch { b = null; }
  if (!b || typeof b !== 'object' || Array.isArray(b)) return no(400, 'body must be one JSON object; nothing was sent');

  const key = String(b.key || '').trim();
  if (!/^[0-9a-zA-Z:._-]{4,160}$/.test(key)) return no(400, 'a refund needs an idempotency key (the wrap key); nothing was sent');

  return onePerKey(key, async () => {
    let txs;
    try { txs = await walletHistory(node); }
    catch (e) {
      return no(503, `could not check whether ${key} was already refunded (${e.message}). Nothing was sent -- `
        + 'an unanswerable question must not resolve to the answer that spends money.');
    }
    const prior = txs.find((t) => t.comment === key && standingSend(t));
    if (prior) {
      return { code: 200, obj: { ok: true, already: true, txid: prior.txid, to: prior.address || null,
        pcn: Number.isFinite(Number(prior.amount)) ? Math.abs(Number(prior.amount)) : null,
        note: 'a refund carrying this key was already sent; nothing new was broadcast' } };
    }

    const unsent = (error) => ({ code: 400, obj: { error, unsent: true } });
    const pcn = Number(b.pcn);
    const max = Number(cfg.refundMaxPcn || 600);
    const av = validatePcnAddress(String(b.to || '').trim(), { chainHeight });
    if (!av.valid) return unsent(`${av.error}; nothing was sent`);
    if (!Number.isFinite(pcn) || pcn <= 0 || pcn > max) return unsent(`amount must be above 0 and at most ${max} PCN; got ${b.pcn}. Nothing was sent.`);
    const amount = Number(pcn.toFixed(8));
    const deposit = key.split(':')[0];
    if (b.typed !== true && txs.some((t) => t.txid === deposit && t.category === 'send')) {
      return unsent('this deposit was paid by market-hot itself (a customer withdrew from the exchange straight to '
        + 'their wrap address), so its sender is us. Type the address the customer gives you. Nothing was sent.');
    }
    let txid;
    try { txid = await node.wallet('sendtoaddress', [av.normalized, amount, key, '', false]); }   // we pay the fee
    catch (e) { return sendFailure(e, key); }
    try {
      notify(`\u{1F7E2} <b>Wrap desk: ${html(amount)} PCN refunded</b>\nTo <code>${html(av.normalized)}</code>, from market-hot.\n`
        + `Deposit ${html(key.slice(0, 16))}…\ntx <code>${html(txid)}</code>\nWhat to do: nothing.`);
    } catch { /* reporting must never break the thing it reports on */ }
    return { code: 200, obj: { ok: true, already: false, txid, pcn: amount, to: av.normalized } };
  });
}
