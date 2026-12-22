// One BNB Smart Chain transaction, read by the bot itself (2026-12-22).
//
// WHY LOOK BEFORE ASKING THE VERIFIER. /verify CLAIMS every wPCN transfer in the transaction for
// whoever asks, and there is no way to ask without claiming: by the time its answer shows the
// amount, the payment is spent. The amount is what says whose payment it is (lib/wpcn-tags.mjs), so
// it has to be read first.
//
// This read never credits anything. It answers one question -- which transfers to us does this
// transaction carry, and of how much. Confirmations, reorgs, the rate and the claim stay the
// verifier's job, and what it banks must match what was read here (lib/wpcn.mjs).
//
// The public RPCs are tried in turn, as the verifier does. When none gives a usable answer the
// result is UNREADABLE -- "we could not look" -- and never "no payment".

import { STATE } from './vendor/wpcn-pay.mjs';
import { log } from './log.mjs';

export const WPCN_CONTRACT = '0x290A5779a419Cb9cB22fa087CDD1CD16dA2D95F1';
// The verifier's own list (contrib/wpcn-pay/wpcn-pay.example.json). WPCN_RPC_URLS replaces it.
export const BSC_RPC_URLS = [
  'https://bsc-dataseed.binance.org/',
  'https://bsc-dataseed1.defibit.io/',
  'https://bsc-dataseed1.ninicoin.io/',
  'https://rpc.ankr.com/bsc',
];
const BSC_CHAIN_ID = 56n;
// keccak256("Transfer(address,address,uint256)")
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

const lower = (v) => String(v ?? '').toLowerCase();
const addressOf = (topic) => `0x${lower(topic).slice(26)}`;

// The transfers to `payTo` in one receipt. Throws on anything that is not the receipt we asked for:
// a field that cannot be read is a reason to ask somebody else, not a transfer of nothing.
function readReceipt(r, txhash, payTo) {
  if (typeof r !== 'object' || !Array.isArray(r.logs)) throw new Error('not a receipt');
  if (r.transactionHash !== undefined && lower(r.transactionHash) !== txhash) throw new Error('the receipt of another transaction');
  if (r.status === '0x0') return { state: STATE.REVERTED };
  if (r.status !== '0x1') throw new Error('a receipt without a status');
  const logs = [];
  for (const l of r.logs) {
    if (lower(l?.address) !== lower(WPCN_CONTRACT) || lower(l.topics?.[0]) !== TRANSFER_TOPIC || addressOf(l.topics?.[2]) !== payTo) continue;
    if (!/^0x[0-9a-f]{64}$/.test(lower(l.data)) || !/^0x[0-9a-f]{1,8}$/.test(lower(l.logIndex))) throw new Error('a transfer that cannot be read');
    const raw = BigInt(l.data);
    if (raw > 0n) logs.push({ logIndex: Number(BigInt(l.logIndex)), raw, sender: addressOf(l.topics[1]) });
  }
  return logs.length ? { state: 'found', logs } : { state: STATE.NO_PAYMENT };
}

export class WpcnChain {
  constructor({ urls = [], timeoutMs = 8000 } = {}) {
    this.urls = urls.length ? urls : BSC_RPC_URLS;
    // Refused at start, and without printing it: an RPC address can carry an account key.
    if (!this.urls.every((u) => /^https?:\/\/[^/]+/.test(u) && URL.canParse(u))) throw new Error('WPCN_RPC_URLS: every entry must be an http(s) address');
    this.timeoutMs = timeoutMs;
  }

  async #rpc(url, method, params) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const j = await res.json();
    if (j?.error) throw new Error(String(j.error.message ?? 'an error').slice(0, 120));
    if (j?.result === undefined) throw new Error('an answer without a result');
    return j.result;
  }

  // { state: 'found', logs: [{ logIndex, raw, sender }] }, raw a BigInt in 1e-8 wPCN -- or
  // { state } of pending, reverted, no_payment, unreadable.
  async transfers(txhash, payToRaw) {
    const payTo = lower(payToRaw);
    if (!/^0x[0-9a-f]{40}$/.test(payTo)) return { state: STATE.UNREADABLE };
    let why = '-';
    let unknown = 0;
    for (const url of this.urls) {
      try {
        const r = await this.#rpc(url, 'eth_getTransactionReceipt', [txhash]);
        if (r !== null) return readReceipt(r, txhash, payTo);
        // Not mined, dropped, or this node is behind. A second one has to say the same: a first node
        // that is stuck would hide every payment from us.
        if (++unknown === 2) break;
      } catch (e) { why = `${new URL(url).host}: ${e.message}`; }
    }
    if (unknown) return { state: STATE.PENDING };      // not "no payment": it is asked again
    log.warn('wpcn: no BNB Smart Chain RPC could be read', { tx: txhash.slice(0, 12), last: why });
    return { state: STATE.UNREADABLE };
  }

  // How many of the RPCs answer, and for the right chain: one line in the log at start.
  async probe() {
    const answers = await Promise.all(this.urls.map(async (url) => {
      try { return BigInt(await this.#rpc(url, 'eth_chainId', [])) === BSC_CHAIN_ID; } catch { return false; }
    }));
    return { answer: answers.filter(Boolean).length, of: answers.length };
  }
}
