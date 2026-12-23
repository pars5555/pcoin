// One BNB Smart Chain transaction, read from more than one node.
//
// The verifier used to believe the first public node that answered. Measured on 2026-12-23 with a real
// old payment: rpc.ankr.com refuses everybody without a key, bsc-rpc.publicnode.com refuses old
// transactions, and bsc.drpc.org answers `null` for it -- "there is no such transaction" -- because it
// has thrown it away. And whoever answers can say anything. So a payment counts only when TWO nodes
// tell the same story about it: same block, same outcome, same transfers.
//
// Nothing here decides who is credited. When the question stays open this throws, and the caller says
// "we could not look" -- never "no payment".

const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'; // keccak256("Transfer(address,address,uint256)")
const BSC_CHAIN_ID = 56;
const NEEDED = 2;
const SECOND = 1000;

const lower = (v) => String(v ?? '').toLowerCase();
const addressOf = (topic) => `0x${lower(topic).slice(26)}`;
const isHash = (v) => /^0x[0-9a-f]{64}$/.test(lower(v));
const quantity = (v, what) => {
  if (!/^0x[0-9a-f]{1,12}$/.test(lower(v))) throw new Error(`${what} that cannot be read`);
  return Number(v);
};
const hostOf = (url) => { try { return new URL(url).host; } catch { return 'an address that is no URL'; } };   // the address itself may carry a key

export class Chain {
  constructor({ urls, token, payTo, nodeTimeoutMs = 15 * SECOND }) {
    this.urls = urls;
    this.token = lower(token);
    this.payTo = lower(payTo);
    this.nodeTimeoutMs = nodeTimeoutMs;
    this.needed = Math.min(NEEDED, urls.length);
  }

  async #rpc(url, method, params, signal) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const j = await res.json();
    if (j?.error) throw new Error(String(j.error.message ?? 'an error').slice(0, 100));
    if (j?.result === undefined) throw new Error('an answer without a result');
    return j.result;
  }

  // Everything one node says about one transaction. Anything that is not the receipt we asked for is a
  // reason to ask somebody else, not a transfer of nothing.
  async #ask(url, txhash) {
    const signal = AbortSignal.timeout(this.nodeTimeoutMs);     // for all three questions together
    const r = await this.#rpc(url, 'eth_getTransactionReceipt', [txhash], signal);
    if (r === null) return { unknown: true };
    if (typeof r !== 'object' || lower(r.transactionHash) !== txhash) throw new Error('the receipt of another transaction');
    if (r.status !== '0x0' && r.status !== '0x1') throw new Error('a receipt without an outcome');
    if (!isHash(r.blockHash) || !Array.isArray(r.logs)) throw new Error('a receipt that cannot be read');
    const blockNumber = quantity(r.blockNumber, 'a block number');
    const transfers = [];
    if (r.status === '0x1') {
      for (const l of r.logs) {
        if (lower(l?.address) !== this.token || lower(l.topics?.[0]) !== TRANSFER_TOPIC || addressOf(l.topics?.[2]) !== this.payTo) continue;
        if (l.removed === true || !isHash(l.data)) throw new Error('a transfer that cannot be read');
        const raw = BigInt(l.data);
        if (raw > 0n) transfers.push({ logIndex: quantity(l.logIndex, 'a log index'), payer: addressOf(l.topics[1]), raw });
      }
    }
    const head = quantity(await this.#rpc(url, 'eth_blockNumber', [], signal), 'a block number');
    const block = await this.#rpc(url, 'eth_getBlockByNumber', ['0x' + blockNumber.toString(16), false], signal);
    return {
      reverted: r.status === '0x0', blockNumber, blockHash: lower(r.blockHash), transfers, head,
      canonical: lower(block?.hash) === lower(r.blockHash),
      story: JSON.stringify([r.status, blockNumber, lower(r.blockHash), transfers.map((t) => [t.logIndex, t.payer, String(t.raw)])]),
    };
  }

  // { state: 'pending', seen } -- not on the chain as far as we can tell; ask again
  // { state: 'reverted' }
  // { state: 'found', blockNumber, blockHash, confirmations, canonical, transfers: [{ logIndex, payer, raw }] }
  // The transfers are the ones to our address, `raw` a BigInt in 1e-8 wPCN; there may be none.
  async read(txhashRaw) {
    const txhash = lower(txhashRaw);
    const answers = [];
    const failed = [];
    const ask = (urls) => Promise.all(urls.map(async (url) => {
      try { answers.push(await this.#ask(url, txhash)); } catch (e) { failed.push(`${hostOf(url)}: ${e.name === 'TimeoutError' ? 'no answer' : e.message}`); }
    }));
    const agreed = () => {
      const by = new Map();
      for (const a of answers) if (a.story) by.set(a.story, [...(by.get(a.story) ?? []), a]);
      return [...by.values()].filter((same) => same.length >= this.needed);
    };

    await ask(this.urls.slice(0, this.needed));
    if (!agreed().length) await ask(this.urls.slice(this.needed));

    const same = agreed();
    if (same.length === 1) {
      const [one] = same[0];
      if (one.reverted) return { state: 'reverted' };
      return {
        state: 'found', blockNumber: one.blockNumber, blockHash: one.blockHash, transfers: one.transfers,
        // The slower of the nodes counts, and every one of them has to have the block in its chain.
        confirmations: Math.max(0, Math.min(...same[0].map((a) => a.head)) - one.blockNumber + 1),
        canonical: same[0].every((a) => a.canonical),
      };
    }
    const receipts = answers.filter((a) => a.story).length;
    if (receipts > 1) throw new Error('the BNB Smart Chain nodes do not agree about this transaction');
    // One node has it and another does not: usually it is seconds old. Asked again, never credited.
    if (receipts < answers.length) return { state: 'pending', seen: receipts };
    if (receipts === 1) throw new Error(`only one BNB Smart Chain node could be read (${failed.join('; ')})`);
    throw new Error(`no BNB Smart Chain node could be read (${failed.join('; ')})`);
  }

  // How many nodes could take part in a decision right now: right chain, and not stuck behind the others.
  async probe() {
    const heads = await Promise.all(this.urls.map(async (url) => {
      const signal = AbortSignal.timeout(this.nodeTimeoutMs);
      try {
        if (Number(await this.#rpc(url, 'eth_chainId', [], signal)) !== BSC_CHAIN_ID) return null;
        return quantity(await this.#rpc(url, 'eth_blockNumber', [], signal), 'a block number');
      } catch { return null; }
    }));
    const best = Math.max(0, ...heads.map((h) => h ?? 0));
    const good = heads.map((h) => h !== null && best - h < 400);      // about three minutes of blocks
    return { answer: good.filter(Boolean).length, of: heads.length, needed: this.needed, down: this.urls.filter((_, i) => !good[i]).map(hostOf) };
  }
}
