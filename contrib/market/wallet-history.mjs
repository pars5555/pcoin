// EVERYTHING market-hot has sent and received, for the one question that must
// never be answered wrongly: "was this already paid?". The key of a payment is the
// comment on its transaction, so the wallet itself is the record.
//
// listtransactions returns the newest N entries. A fixed N slowly turns "already
// sent" into "send it again" as the wallet grows, so this reads page after page to
// the beginning. A payment made while it reads pushes entries towards later pages:
// one may be seen twice, none is missed. Any error is thrown, never an empty list.
const PAGE = 1000;

export async function walletHistory(node) {
  const all = [];
  for (let skip = 0; skip < 1_000_000; skip += PAGE) {
    const page = await node.wallet('listtransactions', ['*', PAGE, skip, true]);
    if (!Array.isArray(page)) throw new Error('the wallet answered something that is not a list');
    all.push(...page);
    if (page.length < PAGE) return all;
  }
  throw new Error('the wallet history has more than a million entries');
}

/** A payment that went out and still stands (not abandoned, not conflicted away). */
export const standingSend = (t) => t.category === 'send' && t.abandoned !== true && Number(t.confirmations) > -1;

/** ONE REQUEST PER KEY AT A TIME. Looking for an earlier payment and then sending
 *  are two steps; two requests with one key inside that gap would both find nothing
 *  and both pay. */
const busy = new Set();
export async function onePerKey(key, run) {
  if (busy.has(key)) {
    return { code: 409, obj: { error: `${key} is being sent right now by another request. `
      + 'Wait a minute, then press again: it finds that payment and cannot pay twice.' } };
  }
  busy.add(key);
  try { return await run(); } finally { busy.delete(key); }
}

/** The answer when sendtoaddress did not return a txid. If the NODE answered with an
 *  error, it built nothing and broadcast nothing: a plain refusal, and `unsent`, as
 *  every caller has just read the whole history. Anything else (timeout, broken
 *  connection) says nothing about whether the coins left. */
export function sendFailure(e, key) {
  if (Number.isInteger(e && e.rpcCode)) {
    return { code: 400, obj: { error: `the node refused: ${e.message}. Nothing was sent.`, unsent: true } };
  }
  return { code: 502, obj: { error: `the send failed or its answer was lost: ${e && e.message}. `
    + `Check market-hot for a transaction with comment ${key} BEFORE trying again.` } };
}

/** For the ops channel, whose messages are HTML. */
export const html = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
