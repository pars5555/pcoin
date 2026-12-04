#!/usr/bin/env node
// Unit tests for SegWit v2 post-quantum (pc1z… / tpc1z… / pcrt1z…) support in
// contrib/pool/block.mjs and contrib/pool/store.mjs.
//
//   node contrib/pool/pqv2test.mjs

import assert from 'node:assert/strict';
import {
  addressToScript,
  assertBech32Checksum,
  buildCoinbase,
  dustLimitForAddress,
  isPqV2Address,
  isPqV2Script,
  PQ_V2_DUST_SAT,
} from './block.mjs';
import { buildPayoutOutputs } from './store.mjs';

const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

function polymod(values) {
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = (((chk & 0x1ffffff) << 5) ^ v) >>> 0;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk = (chk ^ GEN[i]) >>> 0;
  }
  return chk;
}

function hrpExpand(hrp) {
  const out = [];
  for (const c of hrp) out.push(c.charCodeAt(0) >> 5);
  out.push(0);
  for (const c of hrp) out.push(c.charCodeAt(0) & 31);
  return out;
}

function toWords(bytes) {
  let acc = 0, bits = 0;
  const out = [];
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out.push((acc >> bits) & 31);
    }
  }
  if (bits > 0) out.push((acc << (5 - bits)) & 31);
  return out;
}

function encodeSegwit(hrp, ver, progBytes, spec = ver === 0 ? 'bech32' : 'bech32m') {
  const constant = spec === 'bech32' ? 1 : 0x2bc830a3;
  const data = [ver, ...toWords(progBytes)];
  const mod = polymod([...hrpExpand(hrp), ...data, 0, 0, 0, 0, 0, 0]) ^ constant;
  const chk = [];
  for (let i = 0; i < 6; i++) chk.push((mod >>> (5 * (5 - i))) & 31);
  return `${hrp}1${[...data, ...chk].map((x) => CHARSET[x]).join('')}`;
}

const p2wpkhProg = Buffer.alloc(20, 0x11);
const pqv2Prog = Buffer.alloc(32, 0x22);
const p2trProg = Buffer.alloc(32, 0x33);

const mainV0 = encodeSegwit('pc', 0, p2wpkhProg, 'bech32');
const mainV2 = encodeSegwit('pc', 2, pqv2Prog, 'bech32m');
const testV2 = encodeSegwit('tpc', 2, pqv2Prog, 'bech32m');
const regV2 = encodeSegwit('pcrt', 2, pqv2Prog, 'bech32m');
const mainV1 = encodeSegwit('pc', 1, p2trProg, 'bech32m');

assert.ok(mainV0.startsWith('pc1q'));
assert.ok(mainV2.startsWith('pc1z'));
assert.ok(testV2.startsWith('tpc1z'));
assert.ok(regV2.startsWith('pcrt1z'));

// 1. Valid v0 and v2 decode & checksum verification
assertBech32Checksum(mainV0);
assertBech32Checksum(mainV2);
assertBech32Checksum(mainV2.toUpperCase());
assertBech32Checksum(testV2);
assertBech32Checksum(regV2);

const sV0 = addressToScript(mainV0, 'pc');
assert.equal(sV0.toString('hex'), '0014' + p2wpkhProg.toString('hex'));
assert.equal(isPqV2Script(sV0), false);
assert.equal(isPqV2Address(mainV0), false);
assert.equal(dustLimitForAddress(mainV0), 294n);

const sV2 = addressToScript(mainV2, 'pc');
assert.equal(sV2.toString('hex'), '5220' + pqv2Prog.toString('hex'));
assert.equal(isPqV2Script(sV2), true);
assert.equal(isPqV2Address(mainV2), true);
assert.equal(dustLimitForAddress(mainV2), PQ_V2_DUST_SAT);
assert.equal(PQ_V2_DUST_SAT, 6252n);

assert.equal(addressToScript(testV2, 'tpc').toString('hex'), '5220' + pqv2Prog.toString('hex'));
assert.equal(addressToScript(regV2, 'pcrt').toString('hex'), '5220' + pqv2Prog.toString('hex'));

// 2. Reject wrong spec (bech32 constant on v2, bech32m constant on v0)
const v2BadSpec = encodeSegwit('pc', 2, pqv2Prog, 'bech32');
const v0BadSpec = encodeSegwit('pc', 0, p2wpkhProg, 'bech32m');
assert.throws(() => assertBech32Checksum(v2BadSpec), /checksum is wrong/);
assert.throws(() => assertBech32Checksum(v0BadSpec), /checksum is wrong/);

// 3. Reject single-character typo, mixed case, wrong HRP, Taproot v1, wrong v2 program length
const typoV2 = mainV2.slice(0, -1) + (mainV2.endsWith('q') ? 'p' : 'q');
assert.throws(() => assertBech32Checksum(typoV2), /checksum is wrong/);
assert.throws(() => assertBech32Checksum(mainV2.slice(0, 6).toUpperCase() + mainV2.slice(6)), /mixed-case/);
assert.throws(() => addressToScript(testV2, 'pc'), /wrong hrp/);
assert.throws(() => addressToScript(mainV1, 'pc'), /witness v1 not supported/);
const v2Short = encodeSegwit('pc', 2, Buffer.alloc(20, 0x44), 'bech32m');
assert.throws(() => addressToScript(v2Short, 'pc'), /witness v2 program is 20 bytes, expected 32/);

// 4. Mixed v0 + v2 PPLNS payout split with per-address dust limits (294 vs 6252 sat)
const poolAddr = encodeSegwit('pc', 0, Buffer.alloc(20, 0x99), 'bech32');
const minerV0Tiny = encodeSegwit('pc', 0, Buffer.alloc(20, 0x01), 'bech32');
const minerV2Dust = encodeSegwit('pc', 2, Buffer.alloc(32, 0x02), 'bech32m');
const minerV2Big = encodeSegwit('pc', 2, Buffer.alloc(32, 0x03), 'bech32m');

const payout = buildPayoutOutputs({
  value: 100000n,
  feeBasisPoints: 100, // 1% = 1000 sat fee, pot = 99000 sat
  entries: [
    { miner: minerV0Tiny, weight: 500n },  // ~500 sat >= 294 -> KEPT
    { miner: minerV2Dust, weight: 5000n }, // ~4950 sat < 6252 -> DROPPED (PQ v2 dust!)
    { miner: minerV2Big, weight: 94500n }, // ~93550 sat >= 6252 -> KEPT
  ],
  scriptOf: (a) => addressToScript(a, 'pc'),
  poolScript: addressToScript(poolAddr, 'pc'),
  dustLimit: 294n,
  dustLimitOf: (a) => dustLimitForAddress(a, 294n),
});

assert.equal(payout.dropped.length, 1);
assert.equal(payout.dropped[0].miner, minerV2Dust);
assert.equal(payout.outputs.length, 3); // minerV0Tiny + minerV2Big + poolScript
const outV2 = payout.outputs.find((o) => o.miner === minerV2Big);
assert.ok(outV2 && isPqV2Script(outV2.script));
assert.equal(payout.outputs.reduce((s, o) => s + o.value, 0n), 100000n);

// 5. Coinbase serialization accepts mixed v0 + v2 outputs cleanly
const cb = buildCoinbase({
  height: 12345,
  value: 100000n,
  script: addressToScript(poolAddr, 'pc'),
  pays: payout.outputs,
  extranonce: '01020304',
  witnessCommitment: '6a24aa21a9ed' + '00'.repeat(32),
});
assert.equal(cb.txid.length, 32);
assert.ok(cb.legacy.includes(outV2.script));

console.log('ALL pool PQ v2 tests passed');
