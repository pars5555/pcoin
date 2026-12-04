#!/usr/bin/env python3
# Copyright (c) 2026 The PCoin developers
# Distributed under the MIT software license, see the accompanying
# file COPYING or http://www.opensource.org/licenses/mit-license.php.
"""Pure-Python NIST FIPS 205 SLH-DSA-SHA2-128s reference signer/verifier for functional tests.

WARNING: Test-only code (not constant-time, not hardened). Do not use for production keys.
"""

import hashlib
import hmac
import struct

# FIPS 205 Table 2 parameters for SLH-DSA-SHA2-128s
N = 16
H = 63
D = 7
HP = 9           # H // D
A = 12
K = 14
W = 16
LEN1 = 32
LEN2 = 3
LEN = 35
M = 30
SEED_SIZE = 3 * N
PK_SIZE = 2 * N
SK_SIZE = 4 * N
SIG_SIZE = 7856
MAX_CTX_SIZE = 255

# ADRS type constants (FIPS 205 Table 1)
WOTS_HASH = 0
WOTS_PK = 1
TREE = 2
FORS_TREE = 3
FORS_ROOTS = 4
WOTS_PRF = 5
FORS_PRF = 6


def _adrs_c(layer: int, tree: int, typ: int, kp: int = 0, a1: int = 0, a2: int = 0) -> bytes:
    """22-byte compressed ADRS for SHA2 parameter sets (FIPS 205 Section 11.2)."""
    return struct.pack(">BQBIII", layer, tree, typ, kp, a1, a2)


def _mgf1_sha256(seed: bytes, length: int) -> bytes:
    out = bytearray()
    ctr = 0
    while len(out) < length:
        out.extend(hashlib.sha256(seed + struct.pack(">I", ctr)).digest())
        ctr += 1
    return bytes(out[:length])


class _Ctx:
    """Precomputed SHA-256 midstate for PK.seed || zeros(48)."""

    def __init__(self, pk_seed: bytes):
        assert len(pk_seed) == N
        self.pk_seed = pk_seed
        self._mid = hashlib.sha256(pk_seed + bytes(64 - N))

    def hash_n(self, adrs_c: bytes, data: bytes) -> bytes:
        h = self._mid.copy()
        h.update(adrs_c)
        h.update(data)
        return h.digest()[:N]

    def prf(self, sk_seed: bytes, layer: int, tree: int, typ: int, kp: int, chain: int, hidx: int) -> bytes:
        return self.hash_n(_adrs_c(layer, tree, typ, kp, chain, hidx), sk_seed)


def _prf_msg(sk_prf: bytes, opt_rand: bytes, msg: bytes) -> bytes:
    return hmac.new(sk_prf, opt_rand + msg, hashlib.sha256).digest()[:N]


def _h_msg(r: bytes, pk_seed: bytes, pk_root: bytes, msg: bytes) -> bytes:
    inner = hashlib.sha256(r + pk_seed + pk_root + msg).digest()
    return _mgf1_sha256(r + pk_seed + inner, M)


def _base_2b_w4(data: bytes, out_len: int) -> list[int]:
    out = []
    for b in data:
        out.append((b >> 4) & 0xF)
        if len(out) == out_len:
            break
        out.append(b & 0xF)
        if len(out) == out_len:
            break
    return out


def _wots_msg_digits(msg: bytes) -> list[int]:
    digits = _base_2b_w4(msg, LEN1)
    csum = sum(W - 1 - d for d in digits)
    # Left-shift checksum by (8 - ((LEN2 * 4) % 8)) = 4 bits, encode in 2 bytes big-endian
    csum_bytes = struct.pack(">H", csum << 4)
    digits.extend(_base_2b_w4(csum_bytes, LEN2))
    return digits


def _chain(ctx: _Ctx, x: bytes, start: int, steps: int, layer: int, tree: int, kp: int, chain_idx: int) -> bytes:
    tmp = x
    for i in range(start, start + steps):
        tmp = ctx.hash_n(_adrs_c(layer, tree, WOTS_HASH, kp, chain_idx, i), tmp)
    return tmp


def _wots_pk_gen(ctx: _Ctx, sk_seed: bytes, layer: int, tree: int, kp: int) -> bytes:
    parts = bytearray()
    for i in range(LEN):
        sk_i = ctx.prf(sk_seed, layer, tree, WOTS_PRF, kp, i, 0)
        parts.extend(_chain(ctx, sk_i, 0, W - 1, layer, tree, kp, i))
    return ctx.hash_n(_adrs_c(layer, tree, WOTS_PK, kp, 0, 0), bytes(parts))


def _wots_sign(ctx: _Ctx, msg: bytes, sk_seed: bytes, layer: int, tree: int, kp: int) -> bytes:
    digits = _wots_msg_digits(msg)
    sig = bytearray()
    for i, d in enumerate(digits):
        sk_i = ctx.prf(sk_seed, layer, tree, WOTS_PRF, kp, i, 0)
        sig.extend(_chain(ctx, sk_i, 0, d, layer, tree, kp, i))
    return bytes(sig)


def _wots_pk_from_sig(ctx: _Ctx, sig: bytes, msg: bytes, layer: int, tree: int, kp: int) -> bytes:
    digits = _wots_msg_digits(msg)
    parts = bytearray()
    for i, d in enumerate(digits):
        s_i = sig[i * N : (i + 1) * N]
        parts.extend(_chain(ctx, s_i, d, W - 1 - d, layer, tree, kp, i))
    return ctx.hash_n(_adrs_c(layer, tree, WOTS_PK, kp, 0, 0), bytes(parts))


def _xmss_tree_and_auth(ctx: _Ctx, sk_seed: bytes, layer: int, tree: int, target_leaf: int = -1) -> tuple[bytes, bytes]:
    """Single-pass XMSS tree computation (returns root and optional auth path)."""
    num_leaves = 1 << HP
    nodes = [_wots_pk_gen(ctx, sk_seed, layer, tree, i) for i in range(num_leaves)]
    auth = bytearray()
    idx = target_leaf
    for h in range(HP):
        if target_leaf >= 0:
            auth.extend(nodes[idx ^ 1])
            idx >>= 1
        nxt = []
        for i in range(0, len(nodes), 2):
            nxt.append(ctx.hash_n(_adrs_c(layer, tree, TREE, 0, h + 1, i // 2), nodes[i] + nodes[i + 1]))
        nodes = nxt
    return nodes[0], bytes(auth)


def _xmss_pk_from_sig(ctx: _Ctx, leaf_idx: int, sig_xmss: bytes, msg: bytes, layer: int, tree: int) -> bytes:
    wots_len = LEN * N
    node = _wots_pk_from_sig(ctx, sig_xmss[:wots_len], msg, layer, tree, leaf_idx)
    auth = sig_xmss[wots_len:]
    idx = leaf_idx
    for h in range(HP):
        sib = auth[h * N : (h + 1) * N]
        if (idx & 1) == 0:
            pair = node + sib
        else:
            pair = sib + node
        idx >>= 1
        node = ctx.hash_n(_adrs_c(layer, tree, TREE, 0, h + 1, idx), pair)
    return node


def _fors_indices(md: bytes) -> list[int]:
    """Extract K=14 12-bit indices from 21-byte md (FIPS 205 base_2b)."""
    indices = []
    bits = 0
    total = 0
    pos = 0
    mask = (1 << A) - 1
    for _ in range(K):
        while bits < A:
            total = (total << 8) | md[pos]
            pos += 1
            bits += 8
        bits -= A
        indices.append((total >> bits) & mask)
    return indices


def _fors_sign(ctx: _Ctx, md: bytes, sk_seed: bytes, tree: int, kp: int) -> tuple[bytes, bytes]:
    indices = _fors_indices(md)
    sig = bytearray()
    roots = bytearray()
    t_size = 1 << A
    for i, idx in enumerate(indices):
        base = i * t_size
        sk_val = ctx.prf(sk_seed, 0, tree, FORS_PRF, kp, 0, base + idx)
        sig.extend(sk_val)
        # Compute full FORS subtree i in one bottom-up pass
        nodes = [
            ctx.hash_n(
                _adrs_c(0, tree, FORS_TREE, kp, 0, base + j),
                ctx.prf(sk_seed, 0, tree, FORS_PRF, kp, 0, base + j),
            )
            for j in range(t_size)
        ]
        cur = idx
        for h in range(A):
            sig.extend(nodes[cur ^ 1])
            cur >>= 1
            nxt = []
            for j in range(0, len(nodes), 2):
                nxt.append(ctx.hash_n(_adrs_c(0, tree, FORS_TREE, kp, h + 1, (base >> (h + 1)) + j // 2), nodes[j] + nodes[j + 1]))
            nodes = nxt
        roots.extend(nodes[0])
    pk = ctx.hash_n(_adrs_c(0, tree, FORS_ROOTS, kp, 0, 0), bytes(roots))
    return bytes(sig), pk


def _fors_pk_from_sig(ctx: _Ctx, sig_fors: bytes, md: bytes, tree: int, kp: int) -> bytes:
    indices = _fors_indices(md)
    roots = bytearray()
    t_size = 1 << A
    pos = 0
    for i, idx in enumerate(indices):
        base = i * t_size
        sk_val = sig_fors[pos : pos + N]
        pos += N
        node = ctx.hash_n(_adrs_c(0, tree, FORS_TREE, kp, 0, base + idx), sk_val)
        cur = idx
        for h in range(A):
            sib = sig_fors[pos : pos + N]
            pos += N
            if (cur & 1) == 0:
                pair = node + sib
            else:
                pair = sib + node
            cur >>= 1
            node = ctx.hash_n(_adrs_c(0, tree, FORS_TREE, kp, h + 1, (base >> (h + 1)) + cur), pair)
        roots.extend(node)
    return ctx.hash_n(_adrs_c(0, tree, FORS_ROOTS, kp, 0, 0), bytes(roots))


def keygen_from_seed(seed: bytes) -> tuple[bytes, bytes]:
    """FIPS 205 Algorithm 18 (slh_keygen_internal). Returns (pk, sk)."""
    assert len(seed) == SEED_SIZE
    sk_seed = seed[:N]
    sk_prf = seed[N : 2 * N]
    pk_seed = seed[2 * N : 3 * N]
    ctx = _Ctx(pk_seed)
    pk_root, _ = _xmss_tree_and_auth(ctx, sk_seed, D - 1, 0, -1)
    pk = pk_seed + pk_root
    sk = sk_seed + sk_prf + pk_seed + pk_root
    return pk, sk


def sign_internal(msg: bytes, sk: bytes, opt_rand: bytes = b"") -> bytes:
    """FIPS 205 Algorithm 19 (slh_sign_internal)."""
    assert len(sk) == SK_SIZE
    sk_seed = sk[:N]
    sk_prf = sk[N : 2 * N]
    pk_seed = sk[2 * N : 3 * N]
    pk_root = sk[3 * N : 4 * N]
    addrnd = pk_seed if not opt_rand else opt_rand
    assert len(addrnd) == N

    ctx = _Ctx(pk_seed)
    r = _prf_msg(sk_prf, addrnd, msg)
    digest = _h_msg(r, pk_seed, pk_root, msg)

    md = digest[:21]
    idx_tree = int.from_bytes(digest[21:28], "big") & ((1 << (H - HP)) - 1)
    idx_leaf = int.from_bytes(digest[28:30], "big") & ((1 << HP) - 1)

    sig = bytearray(r)
    sig_fors, pk_fors = _fors_sign(ctx, md, sk_seed, idx_tree, idx_leaf)
    sig.extend(sig_fors)

    cur_msg = pk_fors
    cur_tree = idx_tree
    cur_leaf = idx_leaf
    for layer in range(D):
        sig.extend(_wots_sign(ctx, cur_msg, sk_seed, layer, cur_tree, cur_leaf))
        root, auth = _xmss_tree_and_auth(ctx, sk_seed, layer, cur_tree, cur_leaf)
        sig.extend(auth)
        cur_msg = root
        cur_leaf = cur_tree & ((1 << HP) - 1)
        cur_tree >>= HP

    assert len(sig) == SIG_SIZE
    return bytes(sig)


def verify_internal(msg: bytes, sig: bytes, pk: bytes) -> bool:
    """FIPS 205 Algorithm 20 (slh_verify_internal)."""
    if len(sig) != SIG_SIZE or len(pk) != PK_SIZE:
        return False
    pk_seed = pk[:N]
    pk_root = pk[N : 2 * N]
    ctx = _Ctx(pk_seed)

    r = sig[:N]
    fors_len = K * (1 + A) * N
    sig_fors = sig[N : N + fors_len]
    sig_ht = sig[N + fors_len :]

    digest = _h_msg(r, pk_seed, pk_root, msg)
    md = digest[:21]
    idx_tree = int.from_bytes(digest[21:28], "big") & ((1 << (H - HP)) - 1)
    idx_leaf = int.from_bytes(digest[28:30], "big") & ((1 << HP) - 1)

    cur_msg = _fors_pk_from_sig(ctx, sig_fors, md, idx_tree, idx_leaf)
    xmss_len = (LEN + HP) * N
    cur_tree = idx_tree
    cur_leaf = idx_leaf
    for layer in range(D):
        sig_xmss = sig_ht[layer * xmss_len : (layer + 1) * xmss_len]
        cur_msg = _xmss_pk_from_sig(ctx, cur_leaf, sig_xmss, cur_msg, layer, cur_tree)
        cur_leaf = cur_tree & ((1 << HP) - 1)
        cur_tree >>= HP

    return cur_msg == pk_root


def sign(msg: bytes, ctx_bytes: bytes, sk: bytes, opt_rand: bytes = b"") -> bytes:
    """FIPS 205 Algorithm 22 (pure SLH-DSA with domain-separation context)."""
    assert len(ctx_bytes) <= MAX_CTX_SIZE
    m_prime = b"\x00" + bytes([len(ctx_bytes)]) + ctx_bytes + msg
    return sign_internal(m_prime, sk, opt_rand)


def verify(msg: bytes, ctx_bytes: bytes, sig: bytes, pk: bytes) -> bool:
    """FIPS 205 Algorithm 24 (pure SLH-DSA with domain-separation context)."""
    if len(ctx_bytes) > MAX_CTX_SIZE:
        return False
    m_prime = b"\x00" + bytes([len(ctx_bytes)]) + ctx_bytes + msg
    return verify_internal(m_prime, sig, pk)
