// Copyright (c) 2026 The PCoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

#include <crypto/slh_dsa.h>

#include <crypto/common.h>
#include <crypto/hmac_sha256.h>
#include <crypto/sha256.h>
#include <support/cleanse.h>

#include <array>
#include <cassert>
#include <cstring>

namespace slh_dsa {
namespace {

// FIPS 205 Table 2 parameters for SLH-DSA-SHA2-128s.
static constexpr uint32_t H_TOTAL = 63;
static constexpr uint32_t D_LAYERS = 7;
static constexpr uint32_t H_PRIME = 9;    // H_TOTAL / D_LAYERS
static constexpr uint32_t XMSS_LEAVES = 1U << H_PRIME; // 512
static constexpr uint32_t FORS_A = 12;
static constexpr uint32_t FORS_LEAVES = 1U << FORS_A;  // 4096
static constexpr uint32_t FORS_K = 14;
static constexpr uint32_t WOTS_LG_W = 4;
static constexpr uint32_t WOTS_W = 16;
static constexpr uint32_t WOTS_LEN1 = 32; // 8 * N / WOTS_LG_W
static constexpr uint32_t WOTS_LEN2 = 3;
static constexpr uint32_t WOTS_LEN = WOTS_LEN1 + WOTS_LEN2; // 35

static constexpr size_t MD_BYTES = 21;       // ceil(FORS_K * FORS_A / 8)
static constexpr size_t IDX_TREE_BYTES = 7;  // ceil((H_TOTAL - H_PRIME) / 8)
static constexpr size_t IDX_LEAF_BYTES = 2;  // ceil(H_PRIME / 8)
static constexpr size_t M_DIGEST = MD_BYTES + IDX_TREE_BYTES + IDX_LEAF_BYTES; // 30

static_assert(N == 16);
static_assert(M_DIGEST == 30);
static_assert((1 + FORS_K * (1 + FORS_A) + H_TOTAL + D_LAYERS * WOTS_LEN) * N == SIG_SIZE);

// ADRS types (FIPS 205 Table 3).
static constexpr uint8_t ADRS_WOTS_HASH = 0;
static constexpr uint8_t ADRS_WOTS_PK = 1;
static constexpr uint8_t ADRS_TREE = 2;
static constexpr uint8_t ADRS_FORS_TREE = 3;
static constexpr uint8_t ADRS_FORS_ROOTS = 4;
static constexpr uint8_t ADRS_WOTS_PRF = 5;
static constexpr uint8_t ADRS_FORS_PRF = 6;

// Compressed 22-byte ADRS^c for SHA2 parameter sets (FIPS 205 Section 11.2).
// Layout: [0]=layer, [1..8]=tree (BE64), [9]=type, [10..13]=word5, [14..17]=word6, [18..21]=word7.
struct AdrsC {
    uint8_t b[22]{};

    void SetLayer(uint32_t layer) { b[0] = static_cast<uint8_t>(layer); }
    void SetTree(uint64_t tree) { WriteBE64(b + 1, tree); }
    void SetTypeAndClear(uint8_t type)
    {
        b[9] = type;
        std::memset(b + 10, 0, 12);
    }
    void SetKeyPair(uint32_t kp) { WriteBE32(b + 10, kp); }
    void CopyKeyPairFrom(const AdrsC& other) { std::memcpy(b + 10, other.b + 10, 4); }
    void SetChain(uint32_t chain) { WriteBE32(b + 14, chain); }
    void SetTreeHeight(uint32_t height) { WriteBE32(b + 14, height); }
    void SetHash(uint32_t hash) { WriteBE32(b + 18, hash); }
    void SetTreeIndex(uint32_t idx) { WriteBE32(b + 18, idx); }
    uint32_t GetTreeIndex() const { return ReadBE32(b + 18); }
};

// Precomputed SHA-256 midstate after absorbing PK.seed (16 B) || zeros (48 B) = 64 B block.
CSHA256 MakePkSeedState(const uint8_t* pk_seed)
{
    uint8_t block[64]{};
    std::memcpy(block, pk_seed, N);
    CSHA256 ctx;
    ctx.Write(block, sizeof(block));
    return ctx;
}

void HashWithPkSeed(const CSHA256& pk_state, const AdrsC& adrs,
                    const uint8_t* in, size_t in_len, uint8_t out[N])
{
    uint8_t digest[CSHA256::OUTPUT_SIZE];
    CSHA256 ctx = pk_state;
    ctx.Write(adrs.b, sizeof(adrs.b));
    ctx.Write(in, in_len);
    ctx.Finalize(digest);
    std::memcpy(out, digest, N);
}

void HashPairWithPkSeed(const CSHA256& pk_state, const AdrsC& adrs,
                        const uint8_t left[N], const uint8_t right[N], uint8_t out[N])
{
    uint8_t digest[CSHA256::OUTPUT_SIZE];
    CSHA256 ctx = pk_state;
    ctx.Write(adrs.b, sizeof(adrs.b));
    ctx.Write(left, N);
    ctx.Write(right, N);
    ctx.Finalize(digest);
    std::memcpy(out, digest, N);
}

// FIPS 205 Section 11.2.1: PRF_msg(SK.prf, opt_rand, M') = Trunc_n(HMAC-SHA256(SK.prf, opt_rand || M')).
void PrfMsg(const uint8_t sk_prf[N], const uint8_t opt_rand[N],
            Span<const uint8_t> prefix, Span<const uint8_t> msg, uint8_t out[N])
{
    uint8_t mac[CHMAC_SHA256::OUTPUT_SIZE];
    CHMAC_SHA256 hmac(sk_prf, N);
    hmac.Write(opt_rand, N);
    if (!prefix.empty()) hmac.Write(prefix.data(), prefix.size());
    if (!msg.empty()) hmac.Write(msg.data(), msg.size());
    hmac.Finalize(mac);
    std::memcpy(out, mac, N);
    memory_cleanse(mac, sizeof(mac));
}

// FIPS 205 Section 11.2.1: H_msg(R, PK.seed, PK.root, M') = MGF1-SHA256(R || PK.seed || SHA256(R || PK.seed || PK.root || M'), m).
// Since m = 30 <= 32, MGF1-SHA256 requires exactly one SHA-256 block (counter = 0x00000000).
void HMsg(const uint8_t R[N], const uint8_t pk_seed[N], const uint8_t pk_root[N],
          Span<const uint8_t> prefix, Span<const uint8_t> msg, uint8_t out[M_DIGEST])
{
    uint8_t inner_hash[CSHA256::OUTPUT_SIZE];
    CSHA256 inner;
    inner.Write(R, N);
    inner.Write(pk_seed, N);
    inner.Write(pk_root, N);
    if (!prefix.empty()) inner.Write(prefix.data(), prefix.size());
    if (!msg.empty()) inner.Write(msg.data(), msg.size());
    inner.Finalize(inner_hash);

    uint8_t mgf_block[CSHA256::OUTPUT_SIZE];
    const uint8_t counter[4] = {0, 0, 0, 0};
    CSHA256 mgf;
    mgf.Write(R, N);
    mgf.Write(pk_seed, N);
    mgf.Write(inner_hash, sizeof(inner_hash));
    mgf.Write(counter, sizeof(counter));
    mgf.Finalize(mgf_block);
    std::memcpy(out, mgf_block, M_DIGEST);
}

// FIPS 205 Algorithm 4: base_2b(X, b, out_len).
void Base2b(const uint8_t* X, uint32_t b, uint32_t* out, size_t out_len)
{
    size_t in = 0;
    uint32_t bits = 0;
    uint32_t total = 0;
    const uint32_t mask = (1U << b) - 1U;
    for (size_t i = 0; i < out_len; ++i) {
        while (bits < b) {
            total = (total << 8) | X[in++];
            bits += 8;
        }
        bits -= b;
        out[i] = (total >> bits) & mask;
    }
}

// FIPS 205 Algorithm 5: chain(X, i, s, PK.seed, ADRS).
void WotsChain(uint8_t tmp[N], uint32_t start, uint32_t steps,
               const CSHA256& pk_state, AdrsC& adrs)
{
    for (uint32_t j = start; j < start + steps; ++j) {
        adrs.SetHash(j);
        HashWithPkSeed(pk_state, adrs, tmp, N, tmp);
    }
}

void WotsMessageToLengths(const uint8_t msg[N], uint32_t lengths[WOTS_LEN])
{
    Base2b(msg, WOTS_LG_W, lengths, WOTS_LEN1);
    uint32_t csum = 0;
    for (uint32_t i = 0; i < WOTS_LEN1; ++i) {
        csum += (WOTS_W - 1) - lengths[i];
    }
    // Shift left by (8 - ((len2 * lg_w) mod 8)) mod 8 = 4 bits, encode as 2 BE bytes.
    csum <<= 4;
    uint8_t csum_bytes[2] = {
        static_cast<uint8_t>((csum >> 8) & 0xFF),
        static_cast<uint8_t>(csum & 0xFF),
    };
    Base2b(csum_bytes, WOTS_LG_W, lengths + WOTS_LEN1, WOTS_LEN2);
}

// FIPS 205 Algorithm 6: wots_pkGen(SK.seed, PK.seed, ADRS).
void WotsPkGen(const uint8_t sk_seed[N], const CSHA256& pk_state,
               const AdrsC& adrs, uint8_t pk_out[N])
{
    AdrsC sk_adrs = adrs;
    sk_adrs.SetTypeAndClear(ADRS_WOTS_PRF);
    sk_adrs.CopyKeyPairFrom(adrs);

    AdrsC chain_adrs = adrs;
    uint8_t tmp[WOTS_LEN * N];
    uint8_t sk_i[N];
    for (uint32_t i = 0; i < WOTS_LEN; ++i) {
        sk_adrs.SetChain(i);
        sk_adrs.SetHash(0);
        HashWithPkSeed(pk_state, sk_adrs, sk_seed, N, sk_i);

        chain_adrs.SetChain(i);
        std::memcpy(tmp + i * N, sk_i, N);
        WotsChain(tmp + i * N, 0, WOTS_W - 1, pk_state, chain_adrs);
    }
    memory_cleanse(sk_i, sizeof(sk_i));

    AdrsC pk_adrs = adrs;
    pk_adrs.SetTypeAndClear(ADRS_WOTS_PK);
    pk_adrs.CopyKeyPairFrom(adrs);
    HashWithPkSeed(pk_state, pk_adrs, tmp, sizeof(tmp), pk_out);
}

// FIPS 205 Algorithm 7: wots_sign(M, SK.seed, PK.seed, ADRS).
void WotsSign(const uint8_t msg[N], const uint8_t sk_seed[N],
              const CSHA256& pk_state, const AdrsC& adrs, uint8_t* sig_out)
{
    uint32_t lengths[WOTS_LEN];
    WotsMessageToLengths(msg, lengths);

    AdrsC sk_adrs = adrs;
    sk_adrs.SetTypeAndClear(ADRS_WOTS_PRF);
    sk_adrs.CopyKeyPairFrom(adrs);

    AdrsC chain_adrs = adrs;
    uint8_t sk_i[N];
    for (uint32_t i = 0; i < WOTS_LEN; ++i) {
        sk_adrs.SetChain(i);
        sk_adrs.SetHash(0);
        HashWithPkSeed(pk_state, sk_adrs, sk_seed, N, sk_i);

        chain_adrs.SetChain(i);
        std::memcpy(sig_out + i * N, sk_i, N);
        WotsChain(sig_out + i * N, 0, lengths[i], pk_state, chain_adrs);
    }
    memory_cleanse(sk_i, sizeof(sk_i));
}

// FIPS 205 Algorithm 8: wots_pkFromSig(sig, M, PK.seed, ADRS).
void WotsPkFromSig(const uint8_t* sig, const uint8_t msg[N],
                   const CSHA256& pk_state, const AdrsC& adrs, uint8_t pk_out[N])
{
    uint32_t lengths[WOTS_LEN];
    WotsMessageToLengths(msg, lengths);

    AdrsC chain_adrs = adrs;
    uint8_t tmp[WOTS_LEN * N];
    for (uint32_t i = 0; i < WOTS_LEN; ++i) {
        chain_adrs.SetChain(i);
        std::memcpy(tmp + i * N, sig + i * N, N);
        WotsChain(tmp + i * N, lengths[i], (WOTS_W - 1) - lengths[i], pk_state, chain_adrs);
    }

    AdrsC pk_adrs = adrs;
    pk_adrs.SetTypeAndClear(ADRS_WOTS_PK);
    pk_adrs.CopyKeyPairFrom(adrs);
    HashWithPkSeed(pk_state, pk_adrs, tmp, sizeof(tmp), pk_out);
}

// Single-pass Merkle treehash over 2^height leaves, producing root and optional auth path for target_leaf.
template <typename LeafFn>
void TreeHash(uint32_t height, uint32_t tree_index_offset, uint32_t target_leaf,
              bool want_auth, uint8_t tree_adrs_type, const CSHA256& pk_state,
              const AdrsC& base_adrs, LeafFn&& gen_leaf,
              uint8_t root_out[N], uint8_t* auth_out)
{
    // Stack holds at most height + 1 nodes.
    std::array<uint8_t, (FORS_A + 1) * N> stack{};
    std::array<uint32_t, FORS_A + 1> heights{};
    size_t sp = 0;

    AdrsC tree_adrs = base_adrs;
    tree_adrs.SetTypeAndClear(tree_adrs_type);
    if (tree_adrs_type == ADRS_FORS_TREE) {
        tree_adrs.CopyKeyPairFrom(base_adrs);
    }

    const uint32_t num_leaves = 1U << height;
    for (uint32_t idx = 0; idx < num_leaves; ++idx) {
        uint8_t node[N];
        gen_leaf(idx, node);
        uint32_t cur_h = 0;
        uint32_t cur_idx = tree_index_offset + idx;

        if (want_auth && (idx ^ 1U) == target_leaf) {
            std::memcpy(auth_out, node, N);
        }

        while (sp > 0 && heights[sp - 1] == cur_h) {
            cur_idx >>= 1;
            ++cur_h;
            tree_adrs.SetTreeHeight(cur_h);
            tree_adrs.SetTreeIndex(cur_idx);
            uint8_t parent[N];
            HashPairWithPkSeed(pk_state, tree_adrs, &stack[(sp - 1) * N], node, parent);
            std::memcpy(node, parent, N);
            --sp;

            if (want_auth && cur_h < height && ((idx >> cur_h) ^ 1U) == (target_leaf >> cur_h)) {
                std::memcpy(auth_out + cur_h * N, node, N);
            }
        }
        std::memcpy(&stack[sp * N], node, N);
        heights[sp] = cur_h;
        ++sp;
    }
    assert(sp == 1 && heights[0] == height);
    std::memcpy(root_out, stack.data(), N);
}

// Compute XMSS root (and optionally auth path for target_leaf) in one pass over all 512 WOTS+ leaves.
void XmssRootAndAuth(const uint8_t sk_seed[N], const CSHA256& pk_state,
                     const AdrsC& base_adrs, uint32_t target_leaf, bool want_auth,
                     uint8_t root_out[N], uint8_t* auth_out)
{
    TreeHash(
        H_PRIME, 0, target_leaf, want_auth, ADRS_TREE, pk_state, base_adrs,
        [&](uint32_t leaf_idx, uint8_t leaf_out[N]) {
            AdrsC wots_adrs = base_adrs;
            wots_adrs.SetTypeAndClear(ADRS_WOTS_HASH);
            wots_adrs.SetKeyPair(leaf_idx);
            WotsPkGen(sk_seed, pk_state, wots_adrs, leaf_out);
        },
        root_out, auth_out);
}

// FIPS 205 Algorithm 10: xmss_sign(M, SK.seed, idx, PK.seed, ADRS) + returns computed XMSS root.
void XmssSign(const uint8_t msg[N], const uint8_t sk_seed[N], uint32_t idx,
              const CSHA256& pk_state, const AdrsC& base_adrs,
              uint8_t* sig_out, uint8_t root_out[N])
{
    AdrsC wots_adrs = base_adrs;
    wots_adrs.SetTypeAndClear(ADRS_WOTS_HASH);
    wots_adrs.SetKeyPair(idx);
    WotsSign(msg, sk_seed, pk_state, wots_adrs, sig_out);
    XmssRootAndAuth(sk_seed, pk_state, base_adrs, idx, /*want_auth=*/true,
                    root_out, sig_out + WOTS_LEN * N);
}

// FIPS 205 Algorithm 11: xmss_pkFromSig(idx, SIG_XMSS, M, PK.seed, ADRS).
void XmssPkFromSig(uint32_t idx, const uint8_t* sig_xmss, const uint8_t msg[N],
                   const CSHA256& pk_state, const AdrsC& base_adrs, uint8_t root_out[N])
{
    AdrsC wots_adrs = base_adrs;
    wots_adrs.SetTypeAndClear(ADRS_WOTS_HASH);
    wots_adrs.SetKeyPair(idx);

    uint8_t node[N];
    WotsPkFromSig(sig_xmss, msg, pk_state, wots_adrs, node);

    const uint8_t* auth = sig_xmss + WOTS_LEN * N;
    AdrsC tree_adrs = base_adrs;
    tree_adrs.SetTypeAndClear(ADRS_TREE);

    uint32_t cur_idx = idx;
    for (uint32_t k = 0; k < H_PRIME; ++k) {
        tree_adrs.SetTreeHeight(k + 1);
        const bool is_right = ((cur_idx & 1U) != 0);
        cur_idx >>= 1;
        tree_adrs.SetTreeIndex(cur_idx);
        uint8_t parent[N];
        if (!is_right) {
            HashPairWithPkSeed(pk_state, tree_adrs, node, auth + k * N, parent);
        } else {
            HashPairWithPkSeed(pk_state, tree_adrs, auth + k * N, node, parent);
        }
        std::memcpy(node, parent, N);
    }
    std::memcpy(root_out, node, N);
}

// FIPS 205 Algorithm 14: fors_skGen(SK.seed, PK.seed, ADRS, idx).
void ForsSkGen(const uint8_t sk_seed[N], const CSHA256& pk_state,
               const AdrsC& adrs, uint32_t idx, uint8_t out[N])
{
    AdrsC sk_adrs = adrs;
    sk_adrs.SetTypeAndClear(ADRS_FORS_PRF);
    sk_adrs.CopyKeyPairFrom(adrs);
    sk_adrs.SetTreeHeight(0);
    sk_adrs.SetTreeIndex(idx);
    HashWithPkSeed(pk_state, sk_adrs, sk_seed, N, out);
}

// FIPS 205 Algorithm 16: fors_sign(md, SK.seed, PK.seed, ADRS) + computes FORS public key in same pass.
void ForsSignAndPk(const uint8_t md[MD_BYTES], const uint8_t sk_seed[N],
                   const CSHA256& pk_state, const AdrsC& base_adrs,
                   uint8_t* sig_out, uint8_t pk_fors_out[N])
{
    uint32_t indices[FORS_K];
    Base2b(md, FORS_A, indices, FORS_K);

    uint8_t roots[FORS_K * N];
    uint8_t* sig_ptr = sig_out;

    for (uint32_t i = 0; i < FORS_K; ++i) {
        const uint32_t offset = i * FORS_LEAVES;
        const uint32_t target = indices[i];

        // Emit FORS secret key value for leaf target.
        ForsSkGen(sk_seed, pk_state, base_adrs, offset + target, sig_ptr);
        sig_ptr += N;

        // Compute FORS subtree i root + auth path of length FORS_A in one pass.
        TreeHash(
            FORS_A, offset, target, /*want_auth=*/true, ADRS_FORS_TREE, pk_state, base_adrs,
            [&](uint32_t leaf_idx, uint8_t leaf_out[N]) {
                uint8_t sk[N];
                ForsSkGen(sk_seed, pk_state, base_adrs, offset + leaf_idx, sk);
                AdrsC leaf_adrs = base_adrs;
                leaf_adrs.SetTypeAndClear(ADRS_FORS_TREE);
                leaf_adrs.CopyKeyPairFrom(base_adrs);
                leaf_adrs.SetTreeHeight(0);
                leaf_adrs.SetTreeIndex(offset + leaf_idx);
                HashWithPkSeed(pk_state, leaf_adrs, sk, N, leaf_out);
                memory_cleanse(sk, sizeof(sk));
            },
            roots + i * N, sig_ptr);
        sig_ptr += FORS_A * N;
    }

    AdrsC pk_adrs = base_adrs;
    pk_adrs.SetTypeAndClear(ADRS_FORS_ROOTS);
    pk_adrs.CopyKeyPairFrom(base_adrs);
    HashWithPkSeed(pk_state, pk_adrs, roots, sizeof(roots), pk_fors_out);
}

// FIPS 205 Algorithm 17: fors_pkFromSig(SIG_FORS, md, PK.seed, ADRS).
void ForsPkFromSig(const uint8_t* sig_fors, const uint8_t md[MD_BYTES],
                   const CSHA256& pk_state, const AdrsC& base_adrs, uint8_t pk_fors_out[N])
{
    uint32_t indices[FORS_K];
    Base2b(md, FORS_A, indices, FORS_K);

    uint8_t roots[FORS_K * N];
    const uint8_t* ptr = sig_fors;

    AdrsC tree_adrs = base_adrs;
    tree_adrs.SetTypeAndClear(ADRS_FORS_TREE);
    tree_adrs.CopyKeyPairFrom(base_adrs);

    for (uint32_t i = 0; i < FORS_K; ++i) {
        const uint8_t* sk = ptr;
        ptr += N;
        const uint8_t* auth = ptr;
        ptr += FORS_A * N;

        uint32_t cur_idx = i * FORS_LEAVES + indices[i];
        tree_adrs.SetTreeHeight(0);
        tree_adrs.SetTreeIndex(cur_idx);

        uint8_t node[N];
        HashWithPkSeed(pk_state, tree_adrs, sk, N, node);

        for (uint32_t j = 0; j < FORS_A; ++j) {
            tree_adrs.SetTreeHeight(j + 1);
            const bool is_right = (((indices[i] >> j) & 1U) != 0);
            cur_idx >>= 1;
            tree_adrs.SetTreeIndex(cur_idx);
            uint8_t parent[N];
            if (!is_right) {
                HashPairWithPkSeed(pk_state, tree_adrs, node, auth + j * N, parent);
            } else {
                HashPairWithPkSeed(pk_state, tree_adrs, auth + j * N, node, parent);
            }
            std::memcpy(node, parent, N);
        }
        std::memcpy(roots + i * N, node, N);
    }

    AdrsC pk_adrs = base_adrs;
    pk_adrs.SetTypeAndClear(ADRS_FORS_ROOTS);
    pk_adrs.CopyKeyPairFrom(base_adrs);
    HashWithPkSeed(pk_state, pk_adrs, roots, sizeof(roots), pk_fors_out);
}

void ParseDigest(const uint8_t digest[M_DIGEST], uint64_t& idx_tree, uint32_t& idx_leaf)
{
    // tmp_idx_tree: 7 big-endian bytes -> mod 2^54.
    uint64_t t = 0;
    for (size_t i = 0; i < IDX_TREE_BYTES; ++i) {
        t = (t << 8) | digest[MD_BYTES + i];
    }
    idx_tree = t & ((uint64_t{1} << (H_TOTAL - H_PRIME)) - 1U);

    // tmp_idx_leaf: 2 big-endian bytes -> mod 2^9.
    const uint32_t l = (uint32_t{digest[MD_BYTES + IDX_TREE_BYTES]} << 8) |
                       uint32_t{digest[MD_BYTES + IDX_TREE_BYTES + 1]};
    idx_leaf = l & ((1U << H_PRIME) - 1U);
}

bool SignCore(Span<const uint8_t> prefix, Span<const uint8_t> msg,
              const SecretKey& sk, Span<const uint8_t> opt_rand, Signature& sig_out)
{
    if (!opt_rand.empty() && opt_rand.size() != N) {
        return false;
    }

    const uint8_t* sk_seed = sk.data();
    const uint8_t* sk_prf = sk.data() + N;
    const uint8_t* pk_seed = sk.data() + 2 * N;
    const uint8_t* pk_root = sk.data() + 3 * N;
    const uint8_t* addrnd = opt_rand.empty() ? pk_seed : opt_rand.data();

    const CSHA256 pk_state = MakePkSeedState(pk_seed);

    // 1. Randomizer R = PRF_msg(SK.prf, addrnd, M').
    uint8_t* ptr = sig_out.data();
    PrfMsg(sk_prf, addrnd, prefix, msg, ptr);
    const uint8_t* R = ptr;
    ptr += N;

    // 2. Message digest -> (md, idx_tree, idx_leaf).
    uint8_t digest[M_DIGEST];
    HMsg(R, pk_seed, pk_root, prefix, msg, digest);
    uint64_t idx_tree = 0;
    uint32_t idx_leaf = 0;
    ParseDigest(digest, idx_tree, idx_leaf);

    // 3. FORS signature and FORS public key.
    AdrsC adrs;
    adrs.SetLayer(0);
    adrs.SetTree(idx_tree);
    adrs.SetTypeAndClear(ADRS_FORS_TREE);
    adrs.SetKeyPair(idx_leaf);

    uint8_t root[N];
    ForsSignAndPk(digest, sk_seed, pk_state, adrs, ptr, root);
    ptr += FORS_K * (1 + FORS_A) * N;

    // 4. Hypertree signature across D_LAYERS XMSS layers.
    for (uint32_t j = 0; j < D_LAYERS; ++j) {
        AdrsC layer_adrs;
        layer_adrs.SetLayer(j);
        layer_adrs.SetTree(idx_tree);

        uint8_t next_root[N];
        XmssSign(root, sk_seed, idx_leaf, pk_state, layer_adrs, ptr, next_root);
        ptr += (WOTS_LEN + H_PRIME) * N;
        std::memcpy(root, next_root, N);

        idx_leaf = static_cast<uint32_t>(idx_tree & ((1U << H_PRIME) - 1U));
        idx_tree >>= H_PRIME;
    }

    assert(static_cast<size_t>(ptr - sig_out.data()) == SIG_SIZE);
    return true;
}

bool VerifyCore(Span<const uint8_t> prefix, Span<const uint8_t> msg,
                Span<const uint8_t> sig, Span<const uint8_t> pk)
{
    if (sig.size() != SIG_SIZE || pk.size() != PK_SIZE) {
        return false;
    }

    const uint8_t* pk_seed = pk.data();
    const uint8_t* pk_root = pk.data() + N;
    const CSHA256 pk_state = MakePkSeedState(pk_seed);

    const uint8_t* ptr = sig.data();
    const uint8_t* R = ptr;
    ptr += N;

    uint8_t digest[M_DIGEST];
    HMsg(R, pk_seed, pk_root, prefix, msg, digest);
    uint64_t idx_tree = 0;
    uint32_t idx_leaf = 0;
    ParseDigest(digest, idx_tree, idx_leaf);

    AdrsC adrs;
    adrs.SetLayer(0);
    adrs.SetTree(idx_tree);
    adrs.SetTypeAndClear(ADRS_FORS_TREE);
    adrs.SetKeyPair(idx_leaf);

    uint8_t node[N];
    ForsPkFromSig(ptr, digest, pk_state, adrs, node);
    ptr += FORS_K * (1 + FORS_A) * N;

    for (uint32_t j = 0; j < D_LAYERS; ++j) {
        AdrsC layer_adrs;
        layer_adrs.SetLayer(j);
        layer_adrs.SetTree(idx_tree);

        uint8_t next_node[N];
        XmssPkFromSig(idx_leaf, ptr, node, pk_state, layer_adrs, next_node);
        ptr += (WOTS_LEN + H_PRIME) * N;
        std::memcpy(node, next_node, N);

        idx_leaf = static_cast<uint32_t>(idx_tree & ((1U << H_PRIME) - 1U));
        idx_tree >>= H_PRIME;
    }

    assert(static_cast<size_t>(ptr - sig.data()) == SIG_SIZE);

    uint8_t diff = 0;
    for (size_t i = 0; i < N; ++i) {
        diff |= static_cast<uint8_t>(node[i] ^ pk_root[i]);
    }
    return diff == 0;
}

} // namespace

void KeyGenFromSeed(const Seed& seed, PublicKey& pk_out, SecretKey& sk_out)
{
    const uint8_t* sk_seed = seed.data();
    const uint8_t* sk_prf = seed.data() + N;
    const uint8_t* pk_seed = seed.data() + 2 * N;

    const CSHA256 pk_state = MakePkSeedState(pk_seed);

    AdrsC adrs;
    adrs.SetLayer(D_LAYERS - 1);
    adrs.SetTree(0);

    uint8_t root[N];
    XmssRootAndAuth(sk_seed, pk_state, adrs, /*target_leaf=*/0, /*want_auth=*/false,
                    root, /*auth_out=*/nullptr);

    std::memcpy(pk_out.data(), pk_seed, N);
    std::memcpy(pk_out.data() + N, root, N);

    std::memcpy(sk_out.data(), sk_seed, N);
    std::memcpy(sk_out.data() + N, sk_prf, N);
    std::memcpy(sk_out.data() + 2 * N, pk_seed, N);
    std::memcpy(sk_out.data() + 3 * N, root, N);
}

bool SignInternal(Span<const uint8_t> msg,
                  const SecretKey& sk,
                  Span<const uint8_t> opt_rand,
                  Signature& sig_out)
{
    return SignCore({}, msg, sk, opt_rand, sig_out);
}

bool VerifyInternal(Span<const uint8_t> msg,
                    Span<const uint8_t> sig,
                    Span<const uint8_t> pk)
{
    return VerifyCore({}, msg, sig, pk);
}

bool Sign(Span<const uint8_t> msg,
          Span<const uint8_t> ctx,
          const SecretKey& sk,
          Span<const uint8_t> opt_rand,
          Signature& sig_out)
{
    if (ctx.size() > MAX_CTX_SIZE) {
        return false;
    }
    uint8_t prefix[2 + MAX_CTX_SIZE];
    prefix[0] = 0x00;
    prefix[1] = static_cast<uint8_t>(ctx.size());
    if (!ctx.empty()) {
        std::memcpy(prefix + 2, ctx.data(), ctx.size());
    }
    return SignCore(Span<const uint8_t>(prefix, 2 + ctx.size()), msg, sk, opt_rand, sig_out);
}

bool Verify(Span<const uint8_t> msg,
            Span<const uint8_t> ctx,
            Span<const uint8_t> sig,
            Span<const uint8_t> pk)
{
    if (ctx.size() > MAX_CTX_SIZE) {
        return false;
    }
    uint8_t prefix[2 + MAX_CTX_SIZE];
    prefix[0] = 0x00;
    prefix[1] = static_cast<uint8_t>(ctx.size());
    if (!ctx.empty()) {
        std::memcpy(prefix + 2, ctx.data(), ctx.size());
    }
    return VerifyCore(Span<const uint8_t>(prefix, 2 + ctx.size()), msg, sig, pk);
}

void DeriveSeedFromKey(Span<const uint8_t> ikm, Span<const uint8_t> info, Seed& seed_out)
{
    static constexpr const char SALT[] = "PCoin/SLH-DSA-128s/v2/salt";
    // HKDF-Extract: PRK = HMAC-SHA256(salt, ikm)
    uint8_t prk[CHMAC_SHA256::OUTPUT_SIZE];
    CHMAC_SHA256(reinterpret_cast<const uint8_t*>(SALT), sizeof(SALT) - 1)
        .Write(ikm.data(), ikm.size())
        .Finalize(prk);

    // HKDF-Expand to 48 bytes: T(1) (32B) || T(2)[0..15] (16B)
    uint8_t t1[CHMAC_SHA256::OUTPUT_SIZE];
    uint8_t t2[CHMAC_SHA256::OUTPUT_SIZE];
    const uint8_t ctr1 = 0x01;
    const uint8_t ctr2 = 0x02;

    CHMAC_SHA256(prk, sizeof(prk))
        .Write(info.data(), info.size())
        .Write(&ctr1, 1)
        .Finalize(t1);

    CHMAC_SHA256(prk, sizeof(prk))
        .Write(t1, sizeof(t1))
        .Write(info.data(), info.size())
        .Write(&ctr2, 1)
        .Finalize(t2);

    std::memcpy(seed_out.data(), t1, 32);
    std::memcpy(seed_out.data() + 32, t2, 16);

    memory_cleanse(prk, sizeof(prk));
    memory_cleanse(t1, sizeof(t1));
    memory_cleanse(t2, sizeof(t2));
}

} // namespace slh_dsa
