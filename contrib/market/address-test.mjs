#!/usr/bin/env node
// Pure unit tests for contrib/market/address.mjs (SegWit v0/v1 + block-24,000-gated v2 pc1z).
// Run: node contrib/market/address-test.mjs
import assert from 'node:assert/strict';
import {
  PQ_V2_ACTIVATION_HEIGHT,
  isPqV2Active,
  cleanAddress,
  decodeSegwitAddress,
  isPqV2Address,
  validatePcnAddress,
} from './address.mjs';

const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
function polymod(values) {
  let chk = 1;
  for (const v of values) {
    const top = chk >> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >> i) & 1) chk ^= GEN[i];
  }
  return chk >>> 0;
}
const hrpExpand = (hrp) => [...[...hrp].map((c) => c.charCodeAt(0) >> 5), 0, ...[...hrp].map((c) => c.charCodeAt(0) & 31)];
function to5(bytes) {
  let acc = 0, bits = 0;
  const out = [];
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) { bits -= 5; out.push((acc >> bits) & 31); }
  }
  if (bits > 0) out.push((acc << (5 - bits)) & 31);
  return out;
}
function encodeSegwit(hrp, version, programBytes, { forceConst = null } = {}) {
  const data = [version, ...to5(programBytes)];
  const c = forceConst ?? (version === 0 ? 1 : 0x2bc830a3);
  const mod = polymod([...hrpExpand(hrp), ...data, 0, 0, 0, 0, 0, 0]) ^ c;
  const chk = [];
  for (let p = 0; p < 6; p++) chk.push((mod >>> (5 * (5 - p))) & 31);
  return `${hrp}1${[...data, ...chk].map((d) => CHARSET[d]).join('')}`;
}

const PROG20 = Buffer.alloc(20, 0x11);
const PROG32 = Buffer.alloc(32, 0x22);
const PROG31 = Buffer.alloc(31, 0x33);
const PROG33 = Buffer.alloc(33, 0x44);

const V0_20 = 'pc1qclkpmsdklwehq54fztw5qw8ssnuwmee3szaz2e';
const V0_32 = encodeSegwit('pc', 0, PROG32);
const V1_32 = encodeSegwit('pc', 1, PROG32);
const V2_32 = encodeSegwit('pc', 2, PROG32);
const V2_20 = encodeSegwit('pc', 2, PROG20);
const V2_31 = encodeSegwit('pc', 2, PROG31);
const V2_33 = encodeSegwit('pc', 2, PROG33);
const V2_BECH32 = encodeSegwit('pc', 2, PROG32, { forceConst: 1 });
const V0_BECH32M = encodeSegwit('pc', 0, PROG20, { forceConst: 0x2bc830a3 });
const V1_20 = encodeSegwit('pc', 1, PROG20);
const V1_BECH32 = encodeSegwit('pc', 1, PROG32, { forceConst: 1 });
const V3_32 = encodeSegwit('pc', 3, PROG32);
const V16_32 = encodeSegwit('pc', 16, PROG32);
const TESTNET_V2 = encodeSegwit('tpc', 2, PROG32);
const BTC_V0 = encodeSegwit('bc', 0, PROG20);

assert.ok(V2_32.startsWith('pc1z'), `expected pc1z prefix, got ${V2_32}`);
assert.equal(V2_32.length, 62);

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log('  PASS ', name);
}

check('isPqV2Active enforces block 24,000 and fails closed on unknown height', () => {
  assert.equal(PQ_V2_ACTIVATION_HEIGHT, 24000);
  for (const h of [null, undefined, NaN, Infinity, '', '24000', -1, 0, 19700, 23999, 23999.9, 23999n]) {
    assert.equal(isPqV2Active(h), false, `should be inactive for ${String(h)}`);
  }
  for (const h of [24000, 24001, 100000, 24000n, 25000n]) {
    assert.equal(isPqV2Active(h), true, `should be active for ${String(h)}`);
  }
});

check('v0 pc1q (20B and 32B) and v1 pc1p (32B) work regardless of chain height', () => {
  for (const opts of [{}, { chainHeight: null }, { chainHeight: 19700 }, { chainHeight: 24000 }]) {
    const r0 = validatePcnAddress(V0_20, opts);
    assert.equal(r0.valid, true);
    assert.equal(r0.version, 0);
    assert.equal(r0.kind, 'p2wpkh');

    const r0wsh = validatePcnAddress(V0_32, opts);
    assert.equal(r0wsh.valid, true);
    assert.equal(r0wsh.kind, 'p2wsh');

    const r1 = validatePcnAddress(V1_32, opts);
    assert.equal(r1.valid, true);
    assert.equal(r1.version, 1);
    assert.equal(r1.kind, 'p2tr');
  }
});

check('uppercase normalization and zero-width character stripping', () => {
  const dirty = `  \u200B${V0_20.toUpperCase()}\uFEFF  `;
  assert.equal(cleanAddress(dirty), V0_20.toUpperCase());
  const r = validatePcnAddress(dirty, { chainHeight: 19700 });
  assert.equal(r.valid, true);
  assert.equal(r.normalized, V0_20);

  const dirtyV2 = `\u200B${V2_32.toUpperCase()} `;
  const r2 = validatePcnAddress(dirtyV2, { chainHeight: 24000 });
  assert.equal(r2.valid, true);
  assert.equal(r2.normalized, V2_32);
});

check('v2 pc1z is REFUSED before block 24,000 and when height is unknown (fail closed)', () => {
  for (const opts of [undefined, {}, { chainHeight: null }, { chainHeight: 0 }, { chainHeight: 19700 }, { chainHeight: 23999 }]) {
    const r = validatePcnAddress(V2_32, opts);
    assert.equal(r.valid, false, `must refuse pre-activation for ${JSON.stringify(opts)}`);
    assert.equal(r.code, 'pq_v2_not_active');
    assert.match(r.error, /24,000/);
    assert.match(r.error, /pc1q/);
  }
  assert.equal(isPqV2Address(V2_32), true);
  assert.equal(isPqV2Address(V0_20), false);
});

check('v2 pc1z is ACCEPTED at and after block 24,000 (or explicit pqV2Active)', () => {
  for (const opts of [{ chainHeight: 24000 }, { chainHeight: 24001 }, { chainHeight: 24000n }, { pqV2Active: true }]) {
    const r = validatePcnAddress(V2_32, opts);
    assert.equal(r.valid, true, `must accept post-activation for ${String(opts.chainHeight ?? opts.pqV2Active)}`);
    assert.equal(r.version, 2);
    assert.equal(r.programLength, 32);
    assert.equal(r.kind, 'pq_v2');
    assert.equal(r.normalized, V2_32);
  }
});

check('malformed v2 pc1z (wrong program length or bech32 instead of bech32m) is ALWAYS refused', () => {
  for (const bad of [V2_20, V2_31, V2_33, V2_BECH32]) {
    const r = validatePcnAddress(bad, { chainHeight: 25000, pqV2Active: true });
    assert.equal(r.valid, false, `must reject malformed v2: ${bad}`);
  }
});

check('malformed v0/v1, unsupported v3..v16, bad checksum, mixed case, wrong HRP are refused', () => {
  const flipped = V2_32.slice(0, -1) + (V2_32.endsWith('q') ? 'p' : 'q');
  for (const bad of [V0_BECH32M, V1_20, V1_BECH32, V3_32, V16_32, TESTNET_V2, BTC_V0, flipped,
    V0_20.slice(0, 5).toUpperCase() + V0_20.slice(5), '', 'not-an-address', 'P5LegacyBase58NotAllowedOnMarket']) {
    const r = validatePcnAddress(bad, { chainHeight: 30000, pqV2Active: true });
    assert.equal(r.valid, false, `must reject ${bad}`);
  }
  assert.equal(decodeSegwitAddress(flipped), null);
});

console.log(`ALL ${passed} CHECKS PASSED`);
