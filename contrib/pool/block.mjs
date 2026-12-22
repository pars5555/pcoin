// Block assembly for the PCoin pool.
//
// Turns a getblocktemplate into (a) the 80-byte header a miner grinds and
// (b) the full serialized block to submit when someone solves it.
//
// This is the part that is easy to get subtly wrong and hard to notice: a
// header that is one byte off still hashes, still looks like work, and is
// rejected by the network with a terse error long after the miner was told
// "share accepted". So the test for this file is not a unit test -- it is
// getting a regtest node to ACCEPT a block we assembled here. Nothing less
// proves the serialization.
//
// Byte-order rules that cause most of the bugs:
//   * hashes arrive from RPC in DISPLAY order (big-endian) and go into the
//     header in INTERNAL order (little-endian). Reverse them exactly once.
//   * everything else in the header is little-endian.

import { createHash } from 'node:crypto';

const sha256 = (b) => createHash('sha256').update(b).digest();
export const sha256d = (b) => sha256(sha256(b));

/** RPC hex (display order) -> internal little-endian bytes. */
export const hexToLE = (hex) => Buffer.from(hex, 'hex').reverse();

export function varint(n) {
  if (n < 0xfd) return Buffer.from([n]);
  if (n <= 0xffff) { const b = Buffer.alloc(3); b[0] = 0xfd; b.writeUInt16LE(n, 1); return b; }
  if (n <= 0xffffffff) { const b = Buffer.alloc(5); b[0] = 0xfe; b.writeUInt32LE(n, 1); return b; }
  const b = Buffer.alloc(9); b[0] = 0xff; b.writeBigUInt64LE(BigInt(n), 1); return b;
}

/**
 * Encode an integer exactly as Bitcoin's `CScript() << n` does, INCLUDING the
 * push opcode. BIP34 is checked by rebuilding that script and comparing bytes,
 * so "a minimal push of the number" is not enough -- it has to be the same
 * encoding CScript would have produced.
 *
 * The trap: for 1..16 CScript emits a single OP_N opcode (0x51..0x60), NOT a
 * length-prefixed push. Encoding height 2 as [0x01][0x02] instead of [0x52]
 * gives bad-cb-height. Mainnet is long past height 16 so this would never have
 * shown up in production -- regtest at height 2 is the only place it surfaces,
 * which is exactly why block assembly is tested there.
 */
function pushInt(n) {
  if (n === 0) return Buffer.from([0x00]);                 // OP_0
  if (n >= 1 && n <= 16) return Buffer.from([0x50 + n]);   // OP_1 .. OP_16
  const out = [];
  let v = n;
  while (v > 0) { out.push(v & 0xff); v >>= 8; }
  // A high bit in the top byte would read as negative; pad it.
  if (out[out.length - 1] & 0x80) out.push(0x00);
  return Buffer.concat([Buffer.from([out.length]), Buffer.from(out)]);
}

/**
 * bech32 pc1... -> the P2WPKH scriptPubKey (OP_0 <20-byte program>).
 * Only v0/20-byte is accepted on purpose: that is what the pool pays itself to,
 * and silently accepting a taproot or a decode error would send a block reward
 * to a script nobody can spend.
 */
/**
 * Refuse an address whose bech32 CHECKSUM is wrong. Throws; returns nothing.
 *
 * addressToScript() below checks the hrp and the witness version but has always
 * DROPPED the checksum unread (`data.slice(0, -6)`). A one-character typo in
 * the program part therefore decoded to a DIFFERENT 20-byte program -- a valid
 * P2WPKH script whose key nobody holds -- and the pool paid it. Found
 * 2026-09-23: a miner logged in as
 *   pc1qrgase7g8zvvrepxmh8kgnmf09freyquakka8ej   (checksum FAILS)
 * one character off their real address ...09fr3yqu..., and the pool had paid
 *   pc1qrgase7g8zvvrepxmh8kgnmf09freyqual7y7c6
 * 712.15 PCN over 1,110 coinbases from height 7494, all of it unspendable.
 * The hrp check above exists precisely because "the reward would be
 * unspendable"; a bad checksum is the same failure and was not covered.
 *
 * WHY THIS IS A SEPARATE FUNCTION AND NOT A CHANGE TO addressToScript:
 * addressToScript is ALSO the payout path (pool.mjs, scriptOf in
 * buildPayoutOutputs). Addresses already in the PPLNS window were accepted
 * before this check existed. Throwing there makes buildPayoutOutputs fail, the
 * pool then keeps REUSING its previous payout set -- a silent freeze for as long
 * as the bad address stays in the window. So the check goes at the DOOR (login,
 * and the pool's own address at startup), and shares already recorded age out
 * of the window on their own.
 *
 * Witness v0 uses bech32 (constant 1, BIP-173); witness v2 (`pc1z…` PQ v2)
 * uses bech32m (constant 0x2bc830a3, BIP-350).
 */
export function assertBech32Checksum(addr) {
  const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
  const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  // Mixed case is invalid bech32 (BIP173), and silently lowercasing it would
  // accept a string the user never typed.
  if (addr !== addr.toLowerCase() && addr !== addr.toUpperCase()) {
    throw new Error('mixed-case bech32 address');
  }
  const a = addr.toLowerCase();
  const pos = a.lastIndexOf('1');
  if (pos < 1 || pos + 7 > a.length) throw new Error(`not a bech32 address: ${addr}`);
  const hrp = a.slice(0, pos);
  const values = [];
  for (const c of hrp) values.push(c.charCodeAt(0) >> 5);
  values.push(0);
  for (const c of hrp) values.push(c.charCodeAt(0) & 31);
  const data = [];
  for (const ch of a.slice(pos + 1)) {
    const v = CHARSET.indexOf(ch);
    if (v < 0) throw new Error(`bad bech32 character '${ch}'`);
    data.push(v);
    values.push(v);
  }
  const version = data[0];
  const want = version === 0 ? 1 : 0x2bc830a3;
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = (((chk & 0x1ffffff) << 5) ^ v) >>> 0;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk = (chk ^ GEN[i]) >>> 0;
  }
  if (chk !== want) {
    throw new Error('the address checksum is wrong -- it has a typo. Coins sent to it could '
      + 'never be spent, so the pool refuses it. Copy the address again from your wallet.');
  }
}

export const PQ_V2_DUST_SAT = 6252n;
/** From this block on the network checks who spends a pc1z… output (mainnet). */
export const PQ_V2_ACTIVATION_HEIGHT = 24000;

export function isPqV2Script(script) {
  return Buffer.isBuffer(script) && script.length === 34 && script[0] === 0x52 && script[1] === 0x20;
}

export function isPqV2Address(addr) {
  if (typeof addr !== 'string') return false;
  const lower = addr.toLowerCase();
  const pos = lower.lastIndexOf('1');
  return pos >= 1 && pos + 1 < lower.length && lower[pos + 1] === 'z';
}

export function dustLimitForAddress(addr, baseDust = 294n) {
  const base = BigInt(baseDust);
  if (isPqV2Address(addr)) return base > PQ_V2_DUST_SAT ? base : PQ_V2_DUST_SAT;
  return base;
}

export function addressToScript(addr, expectHrp = 'pc') {
  const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
  const lower = addr.toLowerCase();
  const pos = lower.lastIndexOf('1');
  if (pos < 1) throw new Error(`not a bech32 address: ${addr}`);
  const hrp = lower.slice(0, pos);
  // The hrp is per network -- pc mainnet, pcrt regtest, tpc testnet. It is
  // checked rather than ignored because the failure it prevents is permanent:
  // a Bitcoin bc1 address here would send the block reward to a script nobody
  // involved can spend, and nothing downstream would notice.
  if (hrp !== expectHrp) {
    throw new Error(`wrong hrp '${hrp}' -- expected '${expectHrp}'. A mainnet pool must never pay a `
      + `regtest or Bitcoin address; the reward would be unspendable.`);
  }
  const data = [];
  for (const ch of lower.slice(pos + 1)) {
    const v = CHARSET.indexOf(ch);
    if (v < 0) throw new Error(`bad bech32 character '${ch}'`);
    data.push(v);
  }
  if (data.length < 7) throw new Error('bech32 payload too short');
  const payload = data.slice(0, -6);          // drop the checksum
  const version = payload[0];
  if (version !== 0 && version !== 2) {
    throw new Error(`witness v${version} not supported; pool pays pc1q… (P2WPKH) and pc1z… (PQ v2) only`);
  }

  // 5-bit groups -> 8-bit bytes
  let acc = 0, bits = 0;
  const prog = [];
  for (const v of payload.slice(1)) {
    acc = (acc << 5) | v; bits += 5;
    while (bits >= 8) { bits -= 8; prog.push((acc >> bits) & 0xff); }
  }
  if (version === 0) {
    if (prog.length !== 20) throw new Error(`witness program is ${prog.length} bytes, expected 20`);
    return Buffer.concat([Buffer.from([0x00, 0x14]), Buffer.from(prog)]);
  }
  // Witness v2 (SegWit v2 PQ, OP_2 <32-byte program>, Bech32m pc1z…)
  if (bits >= 5 || ((acc << (8 - bits)) & 0xff) !== 0) {
    throw new Error('invalid bech32m witness program padding');
  }
  if (prog.length !== 32) throw new Error(`witness v2 program is ${prog.length} bytes, expected 32`);
  return Buffer.concat([Buffer.from([0x52, 0x20]), Buffer.from(prog)]);
}

/**
 * Build the coinbase transaction.
 *
 * extranonce is what makes two miners search different spaces: it changes the
 * coinbase, which changes its txid, which changes the merkle root, which
 * changes the header. Without it every miner would grind identical work.
 */
export function buildCoinbase({ height, value, script, pays, extranonce, witnessCommitment }) {
  const en = Buffer.from(extranonce, 'hex');
  const scriptSig = Buffer.concat([
    pushInt(height),                                // BIP34: height first, always
    Buffer.from([en.length]), en,
  ]);
  if (scriptSig.length > 100) throw new Error('coinbase scriptSig over the 100-byte consensus limit');

  // `pays` is the pool's payout set: one output per miner, so the CHAIN pays
  // them and the pool never holds anyone's money. `script`+`value` is the
  // single-output form, kept for the block-assembly tests and for a pool with
  // no miners in its window yet.
  //
  // The coinbase is committed to by the merkle root, so this set is fixed when
  // the TEMPLATE is built and cannot change once a miner starts hashing it.
  // That is the whole reason the payout window is snapshotted per template
  // rather than at the instant a nonce is found.
  const spend = pays && pays.length
    ? pays
    : [{ script, value: BigInt(value) }];

  const outputs = [];
  let total = 0n;
  for (const o of spend) {
    const v = BigInt(o.value);
    if (v < 0n) throw new Error('negative coinbase output');
    total += v;
    const val = Buffer.alloc(8); val.writeBigUInt64LE(v);
    outputs.push(Buffer.concat([val, varint(o.script.length), o.script]));
  }
  // Consensus caps the coinbase at subsidy + fees. Paying a satoshi more makes
  // the block invalid -- found, submitted, rejected, and the work thrown away.
  if (value !== undefined && total > BigInt(value)) {
    throw new Error(`coinbase pays ${total} but only ${value} is available`);
  }

  // Every PCoin block's coinbase carries the zero-value OP_RETURN witness
  // commitment. getblocktemplate hands us the exact scriptPubKey; use it
  // verbatim rather than recomputing it.
  if (witnessCommitment) {
    const wc = Buffer.from(witnessCommitment, 'hex');
    const zero = Buffer.alloc(8);
    outputs.push(Buffer.concat([zero, varint(wc.length), wc]));
  }

  const version = Buffer.alloc(4); version.writeInt32LE(2);
  const prevout = Buffer.concat([Buffer.alloc(32), Buffer.from([0xff, 0xff, 0xff, 0xff])]);
  const sequence = Buffer.from([0xff, 0xff, 0xff, 0xff]);
  const locktime = Buffer.alloc(4);

  // Two serializations of the same transaction:
  //   legacy  -> hashed for the txid, which feeds the merkle root
  //   witness -> what goes in the block
  const legacy = Buffer.concat([
    version, varint(1), prevout, varint(scriptSig.length), scriptSig, sequence,
    varint(outputs.length), ...outputs, locktime,
  ]);
  const witness = Buffer.concat([
    version, Buffer.from([0x00, 0x01]),             // segwit marker + flag
    varint(1), prevout, varint(scriptSig.length), scriptSig, sequence,
    varint(outputs.length), ...outputs,
    varint(1), varint(32), Buffer.alloc(32),        // one witness item: the reserved value
    locktime,
  ]);
  return {
    legacy, witness, txid: sha256d(legacy),
    // BIP141: the non-witness bytes count four times, the witness bytes once.
    weight: legacy.length * 3 + witness.length,
  };
}

/**
 * The witness commitment output script for these transactions (BIP141):
 * OP_RETURN, 36 bytes, aa21a9ed, sha256d(witness merkle root || 32 zero bytes).
 * `txs` are getblocktemplate entries; `hash` is the wtxid.
 */
export function witnessCommitmentFor(txs) {
  const leaves = [Buffer.alloc(32), ...txs.map((x) => hexToLE(x.hash))];
  const root = sha256d(Buffer.concat([merkleRoot(leaves), Buffer.alloc(32)]));
  return '6a24aa21a9ed' + root.toString('hex');
}

/**
 * The template, with as many of its transactions as fit beside a coinbase that
 * weighs `coinbaseWeight`.
 *
 * getblocktemplate leaves 8,000 weight units for the header and the coinbase
 * (-blockreservedweight). That is about 57 pc1q outputs, or 41 pc1z ones -- and
 * this coinbase has an output for EVERY miner. With more miners than that and a
 * mempool big enough to fill a block, the finished block was over the limit:
 * found, submitted, refused, and the work of every miner in it thrown away.
 * Filling a block costs about 0.01 PCN in fees, so anyone could make it happen.
 *
 * Transactions are dropped from the END. The node lists parents before children,
 * so nothing that stays can depend on something that went. Their fees go with
 * them, and the witness commitment is recomputed for what is left.
 *
 * Returns the same object when everything fits, which is every block so far.
 */
export function fitTemplate(t, coinbaseWeight) {
  const txs = t.transactions || [];
  const limit = Number(t.weightlimit) || 4000000;
  const fixed = (n) => 4 * (80 + varint(1 + n).length) + coinbaseWeight;
  let used = 0;
  let n = 0;
  while (n < txs.length) {
    const w = Number(txs[n].weight);
    if (!(w > 0)) throw new Error('the template does not say what a transaction weighs');
    if (fixed(n + 1) + used + w > limit) break;
    used += w;
    n++;
  }
  if (n === txs.length) return t;
  // Prove the recomputation against the node's own commitment before relying on
  // it: a wrong commitment is a refused block, which is what this prevents.
  if (witnessCommitmentFor(txs) !== t.default_witness_commitment) {
    throw new Error("cannot reproduce the node's witness commitment; not trimming the block");
  }
  const kept = txs.slice(0, n);
  let value = BigInt(t.coinbasevalue);
  for (const x of txs.slice(n)) value -= BigInt(x.fee);
  return {
    ...t,
    transactions: kept,
    coinbasevalue: Number(value),
    default_witness_commitment: witnessCommitmentFor(kept),
    trimmed: txs.length - n,
  };
}

/** Merkle root over txids already in internal byte order. */
export function merkleRoot(txids) {
  if (txids.length === 0) throw new Error('a block always has at least a coinbase');
  let layer = txids.slice();
  while (layer.length > 1) {
    if (layer.length % 2) layer.push(layer[layer.length - 1]);  // duplicate the odd tail
    const next = [];
    for (let i = 0; i < layer.length; i += 2) next.push(sha256d(Buffer.concat([layer[i], layer[i + 1]])));
    layer = next;
  }
  return layer[0];
}

/** The 80 bytes RandomX hashes. nonce is written by the miner. */
export function buildHeader({ version, prevhash, merkle, time, bits, nonce = 0 }) {
  const h = Buffer.alloc(80);
  h.writeInt32LE(version, 0);
  hexToLE(prevhash).copy(h, 4);
  merkle.copy(h, 36);
  h.writeUInt32LE(time, 68);
  h.writeUInt32LE(parseInt(bits, 16), 72);
  h.writeUInt32LE(nonce >>> 0, 76);
  return h;
}

/** Header + txcount + transactions, ready for submitblock. */
export function serializeBlock(header, coinbaseWitness, otherTxHex = []) {
  return Buffer.concat([
    header,
    varint(1 + otherTxHex.length),
    coinbaseWitness,
    ...otherTxHex.map((h) => Buffer.from(h, 'hex')),
  ]).toString('hex');
}

/** nBits -> 32-byte big-endian target, matching the C++ validator exactly. */
export function bitsToTarget(bitsHex) {
  const bits = parseInt(bitsHex, 16);
  const exponent = bits >>> 24;
  const mantissa = bits & 0x007fffff;
  const t = Buffer.alloc(32);
  if (exponent <= 3) {
    const m = mantissa >>> (8 * (3 - exponent));
    t[31] = m & 0xff;
    if (exponent >= 2) t[30] = (m >>> 8) & 0xff;
    if (exponent >= 3) t[29] = (m >>> 16) & 0xff;
  } else {
    const i = 32 - exponent;
    if (i >= 0 && i + 2 < 32) {
      t[i] = (mantissa >>> 16) & 0xff;
      t[i + 1] = (mantissa >>> 8) & 0xff;
      t[i + 2] = mantissa & 0xff;
    }
  }
  return t;
}

/**
 * Network target -> the EASIER share target, `factor` times easier.
 *
 * Difficulty is inversely proportional to target, so an easier target is a
 * LARGER number: share_target = net_target * factor. The first version of this
 * divided, which made every share HARDER than a block -- so every share a miner
 * found was also a block, the tip moved, and the job cache cleared. The pool
 * appeared to work perfectly; it was simply solo mining with extra steps, and
 * the duplicate-share check could never even be reached.
 *
 * Capped at 2^256-1. A factor large enough to overflow means the operator asked
 * for a share target easier than "any hash at all", which is not a share.
 */
/**
 * Vardiff: the next share-difficulty factor for a miner observed submitting at
 * `rate` shares/sec when we want one every `targetSeconds`.
 *
 *     next = factor * (want / rate)
 *
 * WANT/RATE, NOT RATE/WANT. `factor` multiplies the target (see scaleTarget),
 * so a BIGGER factor is an EASIER share and therefore MORE of them. A miner
 * that is too slow needs its factor to go UP.
 *
 * Shipped the other way round it does not merely mistune, it RUNS AWAY: too
 * slow makes the target harder, which makes it slower, which makes it harder,
 * down to minFactor -- where the share target equals the network target and the
 * miner only ever submits real blocks, so its recorded work silently becomes
 * zero while it hashes at full speed. Both fleet PCs were on that slope within
 * minutes of connecting.
 *
 * Returned unchanged inside the dead band, so a miner is not retuned forever.
 */
export function nextDiffFactor(factor, rate, targetSeconds, minFactor, maxFactor) {
  if (!(rate > 0) || !(factor > 0)) return factor;
  const want = 1 / targetSeconds;
  let ratio = want / rate;
  if (ratio <= 1.5 && ratio >= 0.67) return factor;
  // CLAMP THE STEP. Without this a miner measured at a tenth of the target rate
  // gets its factor multiplied by ten IN ONE GO, and if the measurement is
  // stale it does it again the next minute: 1000 -> 9000 -> 81000 -> maxFactor
  // in about five minutes. That happened in production, to two miners, in the
  // opposite direction to the bug it replaced -- an unclamped controller does
  // not converge, it just picks a rail to slam into.
  ratio = Math.max(0.25, Math.min(4, ratio));
  return Math.max(minFactor, Math.min(maxFactor, Math.round(factor * ratio)));
}

/**
 * The largest factor whose shares are still worth measuring, given the current
 * network target.
 *
 * A share must represent real work. Push the factor high enough and the share
 * target exceeds 2^256, scaleTarget caps it, and EVERY HASH becomes a share
 * worth one hash of credit -- the pool then spends 21.7 ms validating each of
 * them for nothing. In production one miner logged 516 consecutive shares of
 * weight 1 that way.
 *
 * Derived from the chain rather than hardcoded, because the honest bound is
 * "a share is at least `minWeight` hashes of work", and what that means in
 * factor terms moves with difficulty. A fixed maxFactor is a number that rots.
 */
export function maxFactorForWeight(netTargetBE, minWeight = 256) {
  const t = BigInt('0x' + Buffer.from(netTargetBE).toString('hex'));
  if (t <= 0n) return 1;
  const blockWork = (1n << 256n) / t;
  const cap = blockWork / BigInt(minWeight);
  return cap < 1n ? 1 : Number(cap);
}

export function scaleTarget(targetBE, factor) {
  let v = BigInt('0x' + targetBE.toString('hex')) * BigInt(factor);
  const max = (1n << 256n) - 1n;
  if (v > max) v = max;
  return Buffer.from(v.toString(16).padStart(64, '0'), 'hex');
}
