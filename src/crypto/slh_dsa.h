// Copyright (c) 2026 The PCoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

#ifndef BITCOIN_CRYPTO_SLH_DSA_H
#define BITCOIN_CRYPTO_SLH_DSA_H

#include <span.h>

#include <array>
#include <cstddef>
#include <cstdint>

namespace slh_dsa {

/**
 * NIST FIPS 205 SLH-DSA-SHA2-128s (stateless hash-based signatures, Category 1).
 *
 * Security depends strictly on SHA-256 (no elliptic curves, no lattices) and
 * requires no mutable signing state.
 */
static constexpr size_t N = 16;
static constexpr size_t SEED_SIZE = 3 * N;   // 48 bytes: SK.seed || SK.prf || PK.seed
static constexpr size_t PK_SIZE = 2 * N;     // 32 bytes: PK.seed || PK.root
static constexpr size_t SK_SIZE = 4 * N;     // 64 bytes: SK.seed || SK.prf || PK.seed || PK.root
static constexpr size_t SIG_SIZE = 7856;     // FIPS 205 Table 2 for SLH-DSA-SHA2-128s
static constexpr size_t MAX_CTX_SIZE = 255;

using PublicKey = std::array<uint8_t, PK_SIZE>;
using SecretKey = std::array<uint8_t, SK_SIZE>;
using Signature = std::array<uint8_t, SIG_SIZE>;
using Seed = std::array<uint8_t, SEED_SIZE>;

/**
 * FIPS 205 Algorithm 18 (slh_keygen_internal).
 * Derives PK and SK deterministically from 48-byte seed (SK.seed || SK.prf || PK.seed).
 */
void KeyGenFromSeed(const Seed& seed, PublicKey& pk_out, SecretKey& sk_out);

/**
 * Deterministic RFC 5869 HKDF-SHA256 derivation of a 48-byte SLH-DSA-SHA2-128s seed
 * from input keying material (ikm, e.g. a dedicated hardened BIP-32 private key whose
 * secp256k1 pubkey is never exposed) and domain-separation info string.
 * Salt is fixed to "PCoin/SLH-DSA-128s/v2/salt".
 */
void DeriveSeedFromKey(Span<const uint8_t> ikm, Span<const uint8_t> info, Seed& seed_out);

/**
 * FIPS 205 Algorithm 19 (slh_sign_internal).
 * If opt_rand is empty, signs deterministically using PK.seed as addrnd.
 * If opt_rand is provided, it must be exactly N (16) bytes.
 */
bool SignInternal(Span<const uint8_t> msg,
                  const SecretKey& sk,
                  Span<const uint8_t> opt_rand,
                  Signature& sig_out);

/**
 * FIPS 205 Algorithm 20 (slh_verify_internal).
 */
bool VerifyInternal(Span<const uint8_t> msg,
                    Span<const uint8_t> sig,
                    Span<const uint8_t> pk);

/**
 * FIPS 205 Algorithm 22 (slh_sign, pure SLH-DSA with domain-separation context).
 * Rejects ctx.size() > 255. If opt_rand is empty, signs deterministically.
 */
bool Sign(Span<const uint8_t> msg,
          Span<const uint8_t> ctx,
          const SecretKey& sk,
          Span<const uint8_t> opt_rand,
          Signature& sig_out);

/**
 * FIPS 205 Algorithm 24 (slh_verify, pure SLH-DSA with domain-separation context).
 * Rejects ctx.size() > 255, sig.size() != SIG_SIZE, or pk.size() != PK_SIZE.
 */
bool Verify(Span<const uint8_t> msg,
            Span<const uint8_t> ctx,
            Span<const uint8_t> sig,
            Span<const uint8_t> pk);

} // namespace slh_dsa

#endif // BITCOIN_CRYPTO_SLH_DSA_H
