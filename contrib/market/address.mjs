// ═══════════════════════════════════════════════════════════════════════════
// PCoin address validation — SegWit v0 (pc1q), v1 (pc1p), and block-24,000-
// gated SegWit v2 post-quantum (pc1z).
// ═══════════════════════════════════════════════════════════════════════════
//
// Validated locally rather than by asking the explorer or widening the hot
// wallet's rpcwhitelist: an integration that trusts a remote service to reject
// bad input is one outage from accepting money for an address that cannot
// safely receive it.
//
// CRITICAL SAFETY RULE FOR SEGWIT V2 (pc1z...):
//   Before mainnet block 24,000, SegWit v2 outputs are anyone-can-spend under
//   legacy consensus rules. Never accept a pc1z... address unless the local
//   node confirms chain height >= 24,000. Unknown height ALWAYS fails closed.

export const PQ_V2_ACTIVATION_HEIGHT = 24000;

const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
const BECH32_CONST = 1;
const BECH32M_CONST = 0x2bc830a3;

function polymod(values) {
  let chk = 1;
  for (const x of values) {
    const b = chk >> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ x;
    for (let i = 0; i < 5; i++) if ((b >> i) & 1) chk ^= GEN[i];
  }
  return chk >>> 0;
}

function hrpExpand(h) {
  const a = [];
  const b = [];
  for (const c of h) {
    a.push(c.charCodeAt(0) >> 5);
    b.push(c.charCodeAt(0) & 31);
  }
  return [...a, 0, ...b];
}

function convertBits(data, fromBits, toBits) {
  let acc = 0;
  let bits = 0;
  const out = [];
  const maxv = (1 << toBits) - 1;
  for (const v of data) {
    if (v < 0 || (v >> fromBits) !== 0) return null;
    acc = (acc << fromBits) | v;
    bits += fromBits;
    while (bits >= toBits) {
      bits -= toBits;
      out.push((acc >> bits) & maxv);
    }
  }
  if (bits >= fromBits || ((acc << (toBits - bits)) & maxv) !== 0) return null;
  return out;
}

/** Strips whitespace and the invisible characters that survive a copy-paste
 *  from a chat window, spreadsheet or PDF. A zero-width space inside an address
 *  is impossible to see and rejects a perfectly good address, leaving the
 *  customer staring at a field that looks exactly right. */
export function cleanAddress(s) {
  return String(s ?? '').replace(/[\s\u200B-\u200F\u2060\uFEFF]/g, '');
}

/** True only when a confirmed integer block height is at or past mainnet
 *  block 24,000. Unknown, null, NaN, or non-integer heights ALWAYS fail closed. */
export function isPqV2Active(chainHeight) {
  if (typeof chainHeight === 'bigint') return chainHeight >= BigInt(PQ_V2_ACTIVATION_HEIGHT);
  return Number.isInteger(chainHeight) && chainHeight >= PQ_V2_ACTIVATION_HEIGHT;
}

/** Decodes a PCoin mainnet SegWit address (bech32 / bech32m, hrp "pc").
 *  Returns null if not syntactically valid bech32/bech32m with hrp "pc". */
export function decodeSegwitAddress(addr) {
  if (typeof addr !== 'string') return null;
  const s = cleanAddress(addr);
  if (s.length < 14 || s.length > 90) return null;
  if (s !== s.toLowerCase() && s !== s.toUpperCase()) return null;
  const normalized = s.toLowerCase();
  const pos = normalized.lastIndexOf('1');
  if (pos < 1 || pos + 7 > normalized.length) return null;
  const hrp = normalized.slice(0, pos);
  if (hrp !== 'pc') return null;
  const data = [];
  for (const c of normalized.slice(pos + 1)) {
    const i = CHARSET.indexOf(c);
    if (i < 0) return null;
    data.push(i);
  }
  if (data.length < 7) return null;
  const chk = polymod([...hrpExpand(hrp), ...data]);
  const encoding = chk === BECH32_CONST ? 'bech32' : chk === BECH32M_CONST ? 'bech32m' : null;
  if (!encoding) return null;
  const version = data[0];
  if (version > 16) return null;
  const program = convertBits(data.slice(1, -6), 5, 8);
  if (!program || program.length < 2 || program.length > 40) return null;
  return { hrp, version, program, encoding, normalized };
}

/** True when `addr` is a SegWit v2 (pc1z...) address — either valid bech32m v2
 *  or an unmistakable pc1z prefix that must be checked against activation. */
export function isPqV2Address(addr) {
  if (typeof addr !== 'string') return false;
  const dec = decodeSegwitAddress(addr);
  if (dec) return dec.version === 2;
  return cleanAddress(addr).toLowerCase().startsWith('pc1z');
}

/** Validates a PCoin mainnet bech32/bech32m destination address.
 *  - v0 (pc1q): bech32, 20-byte P2WPKH or 32-byte P2WSH — always allowed
 *  - v1 (pc1p): bech32m, 32-byte P2TR — always allowed (active since block 1)
 *  - v2 (pc1z): bech32m, 32-byte PQ SegWit v2 — allowed ONLY when
 *    pqV2Active === true or chainHeight >= 24,000 (fails closed when unknown)
 *  - v3..v16: refused (unallocated anyone-can-spend witness versions) */
export function validatePcnAddress(addr, { pqV2Active = false, chainHeight = null } = {}) {
  if (typeof addr !== 'string') {
    return { valid: false, code: 'bad_format', error: 'that is not a valid PCN address (must start pc1)' };
  }
  const s = cleanAddress(addr);
  if (!s) {
    return { valid: false, code: 'empty', error: 'that is not a valid PCN address (must start pc1)' };
  }
  if (s.length < 14 || s.length > 90) {
    return { valid: false, code: 'bad_length', error: 'that is not a valid PCN address (must start pc1)' };
  }
  if (s !== s.toLowerCase() && s !== s.toUpperCase()) {
    return { valid: false, code: 'mixed_case', error: 'a PCN address cannot mix upper and lower case' };
  }
  const l = s.toLowerCase();
  const pos = l.lastIndexOf('1');
  if (pos < 1 || l.slice(0, pos) !== 'pc') {
    return { valid: false, code: 'bad_prefix', error: 'that is not a valid PCN address (must start pc1)' };
  }
  const dec = decodeSegwitAddress(l);
  if (!dec) {
    return { valid: false, code: 'bad_checksum', error: 'that PCN address fails its checksum — check for a mistyped character' };
  }

  const { version, program, encoding, normalized } = dec;
  if (version === 0) {
    if (encoding !== 'bech32') {
      return { valid: false, code: 'bad_encoding', error: 'pc1q addresses must use bech32 encoding' };
    }
    if (program.length !== 20 && program.length !== 32) {
      return { valid: false, code: 'bad_program', error: 'invalid pc1q witness program length' };
    }
    return {
      valid: true,
      normalized,
      version: 0,
      programLength: program.length,
      kind: program.length === 20 ? 'p2wpkh' : 'p2wsh',
    };
  }

  if (version === 1) {
    if (encoding !== 'bech32m') {
      return { valid: false, code: 'bad_encoding', error: 'pc1p addresses must use bech32m encoding' };
    }
    if (program.length !== 32) {
      return { valid: false, code: 'bad_program', error: 'invalid pc1p witness program length' };
    }
    return { valid: true, normalized, version: 1, programLength: 32, kind: 'p2tr' };
  }

  if (version === 2) {
    if (encoding !== 'bech32m') {
      return { valid: false, code: 'bad_encoding', error: 'pc1z addresses must use bech32m encoding' };
    }
    if (program.length !== 32) {
      return { valid: false, code: 'bad_program', error: 'invalid pc1z witness program length (must be 32 bytes)' };
    }
    const active = pqV2Active === true || isPqV2Active(chainHeight);
    if (!active) {
      return {
        valid: false,
        code: 'pq_v2_not_active',
        version: 2,
        error: `quantum-resistant pc1z addresses activate at mainnet block ${PQ_V2_ACTIVATION_HEIGHT.toLocaleString('en-US')} — please use a standard pc1q address until then`,
      };
    }
    return { valid: true, normalized, version: 2, programLength: 32, kind: 'pq_v2' };
  }

  return {
    valid: false,
    code: 'unsupported_version',
    version,
    error: 'unsupported PCN address version — use a pc1q, pc1p, or (from block 24,000) pc1z address',
  };
}
