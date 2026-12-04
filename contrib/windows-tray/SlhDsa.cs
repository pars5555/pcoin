// Copyright (c) 2026 The PCoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.
//
// Pure-C# NIST FIPS 205 SLH-DSA-SHA2-128s implementation for PCoin SegWit v2
// post-quantum hybrid addresses (pc1z / tpc1z / pcrt1z).
//
// Written against .NET Framework 4.0 (C# 5, zero external NuGet dependencies)
// so both PCoinWallet.exe and PCoinTray.exe stay single self-contained binaries
// built with the in-box csc.exe. Verified byte-for-byte in SeedSelfTest.cs
// against doc/pq-v2-test-vectors.json (C++ consensus vectors).

using System;
using System.Security.Cryptography;
using System.Text;

namespace PCoinTray
{
    static class SlhDsa
    {
        // FIPS 205 Table 2 parameters for SLH-DSA-SHA2-128s
        public const int N = 16;
        public const int H = 63;
        public const int D = 7;
        public const int HP = 9;           // H / D
        public const int A = 12;
        public const int K = 14;
        public const int W = 16;
        public const int LEN1 = 32;
        public const int LEN2 = 3;
        public const int LEN = 35;
        public const int M = 30;
        public const int SEED_SIZE = 3 * N;  // 48 bytes: SK.seed || SK.prf || PK.seed
        public const int PK_SIZE = 2 * N;    // 32 bytes: PK.seed || PK.root
        public const int SK_SIZE = 4 * N;    // 64 bytes: SK.seed || SK.prf || PK.seed || PK.root
        public const int SIG_SIZE = 7856;    // FIPS 205 Table 2 for SLH-DSA-SHA2-128s
        public const int MAX_CTX_SIZE = 255;

        // PCoin SegWit v2 PQ domain-separation constants
        public const string HKDF_SALT = "PCoin/SLH-DSA-128s/v2/salt";
        public const string HKDF_INFO = "PCoin/SLH-DSA-128s/v2/seed";
        public const string PROGRAM_TAG = "PCoin/PQ/v2/pk";
        public const string SIGHASH_TAG = "PCoin/PQ/v2/sighash";
        public const string SIG_CTX = "PCoin/PQ/v2/sig";
        public const long DUST_SAT = 6252L;  // dust floor at 3000 sat/kvB for 34B output + PQ witness

        // ADRS type constants (FIPS 205 Table 3)
        const byte ADRS_WOTS_HASH = 0;
        const byte ADRS_WOTS_PK = 1;
        const byte ADRS_TREE = 2;
        const byte ADRS_FORS_TREE = 3;
        const byte ADRS_FORS_ROOTS = 4;
        const byte ADRS_WOTS_PRF = 5;
        const byte ADRS_FORS_PRF = 6;

        static readonly byte[] SALT_BYTES = Encoding.ASCII.GetBytes(HKDF_SALT);
        static readonly byte[] DEFAULT_INFO_BYTES = Encoding.ASCII.GetBytes(HKDF_INFO);

        /**
         * Derive a 48-byte SLH-DSA-SHA2-128s seed from a 32-byte hardened BIP-32
         * private key using RFC 5869 HKDF-SHA256.
         */
        public static byte[] DeriveSeedFromKey(byte[] ikm, byte[] info = null)
        {
            if (ikm == null || ikm.Length == 0) throw new ArgumentException("ikm must not be empty");
            return Hashes.HkdfSha256(ikm, SALT_BYTES, info ?? DEFAULT_INFO_BYTES, SEED_SIZE);
        }

        /**
         * Compute the 32-byte SegWit v2 PQ witness program:
         *   TaggedHash("PCoin/PQ/v2/pk", ecdsa_pk(33B) || pq_pk(32B)).
         */
        public static byte[] ComputePqV2Program(byte[] ecdsaPubKey33, byte[] pqPubKey32)
        {
            if (ecdsaPubKey33 == null || ecdsaPubKey33.Length != 33)
                throw new ArgumentException("ecdsaPubKey33 must be 33 bytes");
            if (pqPubKey32 == null || pqPubKey32.Length != PK_SIZE)
                throw new ArgumentException("pqPubKey32 must be 32 bytes");
            var buf = new byte[33 + PK_SIZE];
            Buffer.BlockCopy(ecdsaPubKey33, 0, buf, 0, 33);
            Buffer.BlockCopy(pqPubKey32, 0, buf, 33, PK_SIZE);
            return Hashes.TaggedHash(PROGRAM_TAG, buf);
        }

        /**
         * FIPS 205 Algorithm 18 (slh_keygen_internal).
         * Derives 32-byte PK and 64-byte SK deterministically from a 48-byte seed.
         */
        public static void KeyGenFromSeed(byte[] seed, out byte[] pk, out byte[] sk)
        {
            if (seed == null || seed.Length != SEED_SIZE)
                throw new ArgumentException("seed must be 48 bytes");

            var skSeed = new byte[N];
            var pkSeed = new byte[N];
            try
            {
                Buffer.BlockCopy(seed, 0, skSeed, 0, N);
                Buffer.BlockCopy(seed, 2 * N, pkSeed, 0, N);

                var ctx = new PkSeedCtx(pkSeed);
                var pkRoot = new byte[N];
                XmssTreeAndAuth(ctx, skSeed, D - 1, 0UL, -1, pkRoot, 0, null, 0);

                pk = new byte[PK_SIZE];
                Buffer.BlockCopy(pkSeed, 0, pk, 0, N);
                Buffer.BlockCopy(pkRoot, 0, pk, N, N);

                sk = new byte[SK_SIZE];
                Buffer.BlockCopy(seed, 0, sk, 0, SEED_SIZE);
                Buffer.BlockCopy(pkRoot, 0, sk, SEED_SIZE, N);
            }
            finally
            {
                Hashes.Wipe(skSeed);
            }
        }

        /**
         * FIPS 205 Algorithm 22 (slh_sign, pure SLH-DSA with domain-separation context).
         * If optRand is null or empty, signs deterministically using PK.seed.
         */
        public static byte[] Sign(byte[] msg, byte[] ctx, byte[] sk, byte[] optRand = null)
        {
            if (msg == null) throw new ArgumentNullException("msg");
            if (ctx == null) ctx = new byte[0];
            if (ctx.Length > MAX_CTX_SIZE) throw new ArgumentException("context exceeds 255 bytes");
            byte[] mPrime = BuildPureMessage(msg, ctx);
            return SignInternal(mPrime, sk, optRand);
        }

        /**
         * FIPS 205 Algorithm 24 (slh_verify, pure SLH-DSA with domain-separation context).
         */
        public static bool Verify(byte[] msg, byte[] ctx, byte[] sig, byte[] pk)
        {
            if (msg == null || sig == null || pk == null) return false;
            if (ctx == null) ctx = new byte[0];
            if (ctx.Length > MAX_CTX_SIZE) return false;
            byte[] mPrime = BuildPureMessage(msg, ctx);
            return VerifyInternal(mPrime, sig, pk);
        }

        /**
         * FIPS 205 Algorithm 19 (slh_sign_internal).
         * If optRand is null or empty, uses PK.seed as addrnd (deterministic).
         */
        public static byte[] SignInternal(byte[] msg, byte[] sk, byte[] optRand = null)
        {
            if (msg == null) throw new ArgumentNullException("msg");
            if (sk == null || sk.Length != SK_SIZE) throw new ArgumentException("sk must be 64 bytes");
            if (optRand != null && optRand.Length != 0 && optRand.Length != N)
                throw new ArgumentException("optRand must be empty or 16 bytes");

            var skSeed = new byte[N];
            var skPrf = new byte[N];
            var pkSeed = new byte[N];
            var pkRoot = new byte[N];
            try
            {
                Buffer.BlockCopy(sk, 0, skSeed, 0, N);
                Buffer.BlockCopy(sk, N, skPrf, 0, N);
                Buffer.BlockCopy(sk, 2 * N, pkSeed, 0, N);
                Buffer.BlockCopy(sk, 3 * N, pkRoot, 0, N);

                byte[] addrnd = (optRand == null || optRand.Length == 0) ? pkSeed : optRand;
                byte[] r = PrfMsg(skPrf, addrnd, msg);
                byte[] digest = HMsg(r, pkSeed, pkRoot, msg);

                ulong idxTree;
                uint idxLeaf;
                SplitDigest(digest, out idxTree, out idxLeaf);

                var ctx = new PkSeedCtx(pkSeed);
                var sig = new byte[SIG_SIZE];
                int pos = 0;
                Buffer.BlockCopy(r, 0, sig, pos, N);
                pos += N;

                var curMsg = new byte[N];
                ForsSign(ctx, digest, skSeed, idxTree, idxLeaf, sig, ref pos, curMsg);

                ulong curTree = idxTree;
                uint curLeaf = idxLeaf;
                var nextMsg = new byte[N];
                for (int layer = 0; layer < D; layer++)
                {
                    WotsSign(ctx, curMsg, skSeed, (byte)layer, curTree, curLeaf, sig, pos);
                    pos += LEN * N;
                    XmssTreeAndAuth(ctx, skSeed, (byte)layer, curTree, (int)curLeaf, nextMsg, 0, sig, pos);
                    pos += HP * N;

                    Buffer.BlockCopy(nextMsg, 0, curMsg, 0, N);
                    curLeaf = (uint)(curTree & ((1UL << HP) - 1UL));
                    curTree >>= HP;
                }

                if (pos != SIG_SIZE) throw new InvalidOperationException("SLH-DSA signature size mismatch");
                return sig;
            }
            finally
            {
                Hashes.Wipe(skSeed);
                Hashes.Wipe(skPrf);
            }
        }

        /**
         * FIPS 205 Algorithm 20 (slh_verify_internal).
         */
        public static bool VerifyInternal(byte[] msg, byte[] sig, byte[] pk)
        {
            if (msg == null || sig == null || pk == null) return false;
            if (sig.Length != SIG_SIZE || pk.Length != PK_SIZE) return false;

            var pkSeed = new byte[N];
            var pkRoot = new byte[N];
            Buffer.BlockCopy(pk, 0, pkSeed, 0, N);
            Buffer.BlockCopy(pk, N, pkRoot, 0, N);

            var r = new byte[N];
            Buffer.BlockCopy(sig, 0, r, 0, N);

            byte[] digest = HMsg(r, pkSeed, pkRoot, msg);
            ulong idxTree;
            uint idxLeaf;
            SplitDigest(digest, out idxTree, out idxLeaf);

            var ctx = new PkSeedCtx(pkSeed);
            var curMsg = new byte[N];
            int pos = N;
            ForsPkFromSig(ctx, sig, ref pos, digest, idxTree, idxLeaf, curMsg);

            ulong curTree = idxTree;
            uint curLeaf = idxLeaf;
            var nextMsg = new byte[N];
            for (int layer = 0; layer < D; layer++)
            {
                XmssPkFromSig(ctx, curLeaf, sig, pos, curMsg, (byte)layer, curTree, nextMsg);
                pos += (LEN + HP) * N;
                Buffer.BlockCopy(nextMsg, 0, curMsg, 0, N);
                curLeaf = (uint)(curTree & ((1UL << HP) - 1UL));
                curTree >>= HP;
            }

            return Hashes.Equal(curMsg, pkRoot);
        }

        // ---- helpers ----

        static byte[] BuildPureMessage(byte[] msg, byte[] ctx)
        {
            var mPrime = new byte[2 + ctx.Length + msg.Length];
            mPrime[0] = 0x00;
            mPrime[1] = (byte)ctx.Length;
            if (ctx.Length > 0) Buffer.BlockCopy(ctx, 0, mPrime, 2, ctx.Length);
            if (msg.Length > 0) Buffer.BlockCopy(msg, 0, mPrime, 2 + ctx.Length, msg.Length);
            return mPrime;
        }

        static void SplitDigest(byte[] digest, out ulong idxTree, out uint idxLeaf)
        {
            // md = digest[0..20] (21B), idx_tree = digest[21..27] (7B, masked to 54b), idx_leaf = digest[28..29] (2B, masked to 9b)
            ulong t = 0;
            for (int i = 21; i < 28; i++) t = (t << 8) | digest[i];
            idxTree = t & ((1UL << (H - HP)) - 1UL);
            uint l = (uint)((digest[28] << 8) | digest[29]);
            idxLeaf = l & ((1U << HP) - 1U);
        }

        static byte[] PrfMsg(byte[] skPrf, byte[] optRand, byte[] msg)
        {
            var data = new byte[optRand.Length + msg.Length];
            Buffer.BlockCopy(optRand, 0, data, 0, optRand.Length);
            if (msg.Length > 0) Buffer.BlockCopy(msg, 0, data, optRand.Length, msg.Length);
            byte[] full = Hashes.HmacSha256(skPrf, data);
            var outN = new byte[N];
            Buffer.BlockCopy(full, 0, outN, 0, N);
            return outN;
        }

        static byte[] HMsg(byte[] r, byte[] pkSeed, byte[] pkRoot, byte[] msg)
        {
            var innerIn = new byte[N + N + N + msg.Length];
            Buffer.BlockCopy(r, 0, innerIn, 0, N);
            Buffer.BlockCopy(pkSeed, 0, innerIn, N, N);
            Buffer.BlockCopy(pkRoot, 0, innerIn, 2 * N, N);
            if (msg.Length > 0) Buffer.BlockCopy(msg, 0, innerIn, 3 * N, msg.Length);
            byte[] inner = Hashes.Sha256(innerIn);

            var mgfSeed = new byte[N + N + 32];
            Buffer.BlockCopy(r, 0, mgfSeed, 0, N);
            Buffer.BlockCopy(pkSeed, 0, mgfSeed, N, N);
            Buffer.BlockCopy(inner, 0, mgfSeed, 2 * N, 32);
            return Mgf1Sha256(mgfSeed, M);
        }

        static byte[] Mgf1Sha256(byte[] seed, int length)
        {
            var output = new byte[length];
            var buf = new byte[seed.Length + 4];
            Buffer.BlockCopy(seed, 0, buf, 0, seed.Length);
            int offset = 0;
            uint ctr = 0;
            using (var sha = new SHA256Managed())
            {
                while (offset < length)
                {
                    buf[seed.Length + 0] = (byte)(ctr >> 24);
                    buf[seed.Length + 1] = (byte)(ctr >> 16);
                    buf[seed.Length + 2] = (byte)(ctr >> 8);
                    buf[seed.Length + 3] = (byte)ctr;
                    byte[] h = sha.ComputeHash(buf);
                    int take = Math.Min(h.Length, length - offset);
                    Buffer.BlockCopy(h, 0, output, offset, take);
                    offset += take;
                    ctr++;
                }
            }
            return output;
        }

        // ---- WOTS+ ----

        static void WotsMsgDigits(byte[] msg, int[] digits)
        {
            int csum = 0;
            for (int i = 0; i < N; i++)
            {
                int hi = (msg[i] >> 4) & 0xF;
                int lo = msg[i] & 0xF;
                digits[i * 2] = hi;
                digits[i * 2 + 1] = lo;
                csum += (W - 1 - hi) + (W - 1 - lo);
            }
            // csum <= 32 * 15 = 480 (12 bits); left-shifted by 4 -> top 3 nibbles of 16-bit BE
            digits[32] = (csum >> 8) & 0xF;
            digits[33] = (csum >> 4) & 0xF;
            digits[34] = csum & 0xF;
        }

        static void Chain(PkSeedCtx ctx, byte[] adrs, byte[] tmp, int start, int steps, uint chainIdx)
        {
            adrs[9] = ADRS_WOTS_HASH;
            WriteBE32(adrs, 14, chainIdx);
            for (int i = start; i < start + steps; i++)
            {
                WriteBE32(adrs, 18, (uint)i);
                ctx.HashN16(adrs, tmp, 0, tmp, 0);
            }
        }

        static void WotsPkGen(PkSeedCtx ctx, byte[] skSeed, byte layer, ulong tree, uint kp,
                              byte[] parts, byte[] dst, int dstOff)
        {
            var adrs = ctx.Adrs;
            SetAdrsBase(adrs, layer, tree, kp);
            var tmp = ctx.Tmp16;
            for (uint i = 0; i < LEN; i++)
            {
                adrs[9] = ADRS_WOTS_PRF;
                WriteBE32(adrs, 14, i);
                WriteBE32(adrs, 18, 0U);
                ctx.HashN16(adrs, skSeed, 0, tmp, 0);
                Chain(ctx, adrs, tmp, 0, W - 1, i);
                Buffer.BlockCopy(tmp, 0, parts, (int)(i * N), N);
            }
            adrs[9] = ADRS_WOTS_PK;
            WriteBE32(adrs, 14, 0U);
            WriteBE32(adrs, 18, 0U);
            ctx.HashN(adrs, parts, 0, LEN * N, dst, dstOff);
        }

        static void WotsSign(PkSeedCtx ctx, byte[] msg, byte[] skSeed, byte layer, ulong tree, uint kp,
                             byte[] sigDst, int sigOff)
        {
            var digits = new int[LEN];
            WotsMsgDigits(msg, digits);
            var adrs = ctx.Adrs;
            SetAdrsBase(adrs, layer, tree, kp);
            var tmp = ctx.Tmp16;
            for (uint i = 0; i < LEN; i++)
            {
                adrs[9] = ADRS_WOTS_PRF;
                WriteBE32(adrs, 14, i);
                WriteBE32(adrs, 18, 0U);
                ctx.HashN16(adrs, skSeed, 0, tmp, 0);
                Chain(ctx, adrs, tmp, 0, digits[i], i);
                Buffer.BlockCopy(tmp, 0, sigDst, sigOff + (int)(i * N), N);
            }
        }

        static void WotsPkFromSig(PkSeedCtx ctx, byte[] sig, int sigOff, byte[] msg,
                                  byte layer, ulong tree, uint kp, byte[] dst)
        {
            var digits = new int[LEN];
            WotsMsgDigits(msg, digits);
            var adrs = ctx.Adrs;
            SetAdrsBase(adrs, layer, tree, kp);
            var parts = new byte[LEN * N];
            var tmp = ctx.Tmp16;
            for (uint i = 0; i < LEN; i++)
            {
                int d = digits[i];
                Buffer.BlockCopy(sig, sigOff + (int)(i * N), tmp, 0, N);
                Chain(ctx, adrs, tmp, d, W - 1 - d, i);
                Buffer.BlockCopy(tmp, 0, parts, (int)(i * N), N);
            }
            adrs[9] = ADRS_WOTS_PK;
            WriteBE32(adrs, 14, 0U);
            WriteBE32(adrs, 18, 0U);
            ctx.HashN(adrs, parts, 0, LEN * N, dst, 0);
        }

        // ---- XMSS ----

        static void XmssTreeAndAuth(PkSeedCtx ctx, byte[] skSeed, byte layer, ulong tree, int targetLeaf,
                                    byte[] rootDst, int rootOff, byte[] authDst, int authOff)
        {
            int numLeaves = 1 << HP;
            var nodes = new byte[numLeaves * N];
            var parts = new byte[LEN * N];
            for (uint i = 0; i < (uint)numLeaves; i++)
                WotsPkGen(ctx, skSeed, layer, tree, i, parts, nodes, (int)(i * N));

            var adrs = ctx.Adrs;
            SetAdrsBase(adrs, layer, tree, 0U);
            adrs[9] = ADRS_TREE;

            int count = numLeaves;
            int idx = targetLeaf;
            for (int h = 0; h < HP; h++)
            {
                if (targetLeaf >= 0 && authDst != null)
                {
                    Buffer.BlockCopy(nodes, (idx ^ 1) * N, authDst, authOff + h * N, N);
                    idx >>= 1;
                }
                WriteBE32(adrs, 14, (uint)(h + 1));
                int half = count >> 1;
                for (int i = 0; i < half; i++)
                {
                    WriteBE32(adrs, 18, (uint)i);
                    // nodes[2*i*N .. (2*i+2)*N - 1] is contiguous; safe to write in place at i*N because i <= 2*i
                    ctx.HashN32(adrs, nodes, (i * 2) * N, nodes, i * N);
                }
                count = half;
            }
            Buffer.BlockCopy(nodes, 0, rootDst, rootOff, N);
        }

        static void XmssPkFromSig(PkSeedCtx ctx, uint leafIdx, byte[] sig, int sigOff, byte[] msg,
                                  byte layer, ulong tree, byte[] rootDst)
        {
            var node = new byte[N];
            WotsPkFromSig(ctx, sig, sigOff, msg, layer, tree, leafIdx, node);

            int authOff = sigOff + LEN * N;
            var adrs = ctx.Adrs;
            SetAdrsBase(adrs, layer, tree, 0U);
            adrs[9] = ADRS_TREE;

            var pair = new byte[2 * N];
            uint idx = leafIdx;
            for (int h = 0; h < HP; h++)
            {
                if ((idx & 1U) == 0U)
                {
                    Buffer.BlockCopy(node, 0, pair, 0, N);
                    Buffer.BlockCopy(sig, authOff + h * N, pair, N, N);
                }
                else
                {
                    Buffer.BlockCopy(sig, authOff + h * N, pair, 0, N);
                    Buffer.BlockCopy(node, 0, pair, N, N);
                }
                idx >>= 1;
                WriteBE32(adrs, 14, (uint)(h + 1));
                WriteBE32(adrs, 18, idx);
                ctx.HashN32(adrs, pair, 0, node, 0);
            }
            Buffer.BlockCopy(node, 0, rootDst, 0, N);
        }

        // ---- FORS ----

        static void ForsIndices(byte[] md, int[] indices)
        {
            // 21 bytes = 168 bits = 14 * 12 bits, MSB-first
            for (int g = 0; g < K / 2; g++)
            {
                int b0 = md[g * 3];
                int b1 = md[g * 3 + 1];
                int b2 = md[g * 3 + 2];
                indices[g * 2] = ((b0 << 4) | (b1 >> 4)) & 0xFFF;
                indices[g * 2 + 1] = (((b1 & 0xF) << 8) | b2) & 0xFFF;
            }
        }

        static void ForsSign(PkSeedCtx ctx, byte[] md, byte[] skSeed, ulong tree, uint kp,
                             byte[] sigDst, ref int sigPos, byte[] pkDst)
        {
            var indices = new int[K];
            ForsIndices(md, indices);

            int tSize = 1 << A;
            var nodes = new byte[tSize * N];
            var roots = new byte[K * N];
            var adrs = ctx.Adrs;
            var tmp = ctx.Tmp16;

            SetAdrsBase(adrs, 0, tree, kp);

            for (int i = 0; i < K; i++)
            {
                int idx = indices[i];
                uint baseIdx = (uint)(i * tSize);

                // Secret value at selected leaf
                adrs[9] = ADRS_FORS_PRF;
                WriteBE32(adrs, 14, 0U);
                WriteBE32(adrs, 18, baseIdx + (uint)idx);
                ctx.HashN16(adrs, skSeed, 0, sigDst, sigPos);
                sigPos += N;

                // All 2^A leaves of subtree i
                for (int j = 0; j < tSize; j++)
                {
                    adrs[9] = ADRS_FORS_PRF;
                    WriteBE32(adrs, 14, 0U);
                    WriteBE32(adrs, 18, baseIdx + (uint)j);
                    ctx.HashN16(adrs, skSeed, 0, tmp, 0);

                    adrs[9] = ADRS_FORS_TREE;
                    ctx.HashN16(adrs, tmp, 0, nodes, j * N);
                }

                // Bottom-up Merkle pass collecting auth path
                adrs[9] = ADRS_FORS_TREE;
                int count = tSize;
                int cur = idx;
                for (int h = 0; h < A; h++)
                {
                    Buffer.BlockCopy(nodes, (cur ^ 1) * N, sigDst, sigPos, N);
                    sigPos += N;
                    cur >>= 1;

                    WriteBE32(adrs, 14, (uint)(h + 1));
                    uint shiftedBase = baseIdx >> (h + 1);
                    int half = count >> 1;
                    for (int j = 0; j < half; j++)
                    {
                        WriteBE32(adrs, 18, shiftedBase + (uint)j);
                        ctx.HashN32(adrs, nodes, (j * 2) * N, nodes, j * N);
                    }
                    count = half;
                }
                Buffer.BlockCopy(nodes, 0, roots, i * N, N);
            }

            adrs[9] = ADRS_FORS_ROOTS;
            WriteBE32(adrs, 14, 0U);
            WriteBE32(adrs, 18, 0U);
            ctx.HashN(adrs, roots, 0, K * N, pkDst, 0);
        }

        static void ForsPkFromSig(PkSeedCtx ctx, byte[] sig, ref int sigPos, byte[] md,
                                  ulong tree, uint kp, byte[] pkDst)
        {
            var indices = new int[K];
            ForsIndices(md, indices);

            int tSize = 1 << A;
            var roots = new byte[K * N];
            var node = new byte[N];
            var pair = new byte[2 * N];
            var adrs = ctx.Adrs;

            SetAdrsBase(adrs, 0, tree, kp);

            for (int i = 0; i < K; i++)
            {
                int idx = indices[i];
                uint baseIdx = (uint)(i * tSize);

                adrs[9] = ADRS_FORS_TREE;
                WriteBE32(adrs, 14, 0U);
                WriteBE32(adrs, 18, baseIdx + (uint)idx);
                ctx.HashN16(adrs, sig, sigPos, node, 0);
                sigPos += N;

                int cur = idx;
                for (int h = 0; h < A; h++)
                {
                    if ((cur & 1) == 0)
                    {
                        Buffer.BlockCopy(node, 0, pair, 0, N);
                        Buffer.BlockCopy(sig, sigPos, pair, N, N);
                    }
                    else
                    {
                        Buffer.BlockCopy(sig, sigPos, pair, 0, N);
                        Buffer.BlockCopy(node, 0, pair, N, N);
                    }
                    sigPos += N;
                    cur >>= 1;
                    WriteBE32(adrs, 14, (uint)(h + 1));
                    WriteBE32(adrs, 18, (baseIdx >> (h + 1)) + (uint)cur);
                    ctx.HashN32(adrs, pair, 0, node, 0);
                }
                Buffer.BlockCopy(node, 0, roots, i * N, N);
            }

            adrs[9] = ADRS_FORS_ROOTS;
            WriteBE32(adrs, 14, 0U);
            WriteBE32(adrs, 18, 0U);
            ctx.HashN(adrs, roots, 0, K * N, pkDst, 0);
        }

        // ---- ADRS^c packing (22 bytes, FIPS 205 Section 11.2) ----

        static void SetAdrsBase(byte[] adrs, byte layer, ulong tree, uint kp)
        {
            adrs[0] = layer;
            adrs[1] = (byte)(tree >> 56);
            adrs[2] = (byte)(tree >> 48);
            adrs[3] = (byte)(tree >> 40);
            adrs[4] = (byte)(tree >> 32);
            adrs[5] = (byte)(tree >> 24);
            adrs[6] = (byte)(tree >> 16);
            adrs[7] = (byte)(tree >> 8);
            adrs[8] = (byte)tree;
            adrs[9] = 0;
            WriteBE32(adrs, 10, kp);
            WriteBE32(adrs, 14, 0U);
            WriteBE32(adrs, 18, 0U);
        }

        static void WriteBE32(byte[] buf, int off, uint v)
        {
            buf[off + 0] = (byte)(v >> 24);
            buf[off + 1] = (byte)(v >> 16);
            buf[off + 2] = (byte)(v >> 8);
            buf[off + 3] = (byte)v;
        }

        /**
         * Precomputed SHA-256 midstate for PK.seed(16B) || zeros(48B) with
         * zero-allocation single-block fast paths for 16B and 32B inputs.
         *
         * KeyGen runs ~288K SHA-256 calls and Sign runs ~2.18M calls; avoiding
         * per-call SHA256Managed allocations keeps KeyGen under ~50 ms and Sign
         * under ~400 ms on .NET Framework 4.0.
         */
        sealed class PkSeedCtx
        {
            static readonly uint[] SHA256_K =
            {
                0x428a2f98u, 0x71374491u, 0xb5c0fbcfu, 0xe9b5dba5u,
                0x3956c25bu, 0x59f111f1u, 0x923f82a4u, 0xab1c5ed5u,
                0xd807aa98u, 0x12835b01u, 0x243185beu, 0x550c7dc3u,
                0x72be5d74u, 0x80deb1feu, 0x9bdc06a7u, 0xc19bf174u,
                0xe49b69c1u, 0xefbe4786u, 0x0fc19dc6u, 0x240ca1ccu,
                0x2de92c6fu, 0x4a7484aau, 0x5cb0a9dcu, 0x76f988dau,
                0x983e5152u, 0xa831c66du, 0xb00327c8u, 0xbf597fc7u,
                0xc6e00bf3u, 0xd5a79147u, 0x06ca6351u, 0x14292967u,
                0x27b70a85u, 0x2e1b2138u, 0x4d2c6dfcu, 0x53380d13u,
                0x650a7354u, 0x766a0abbu, 0x81c2c92eu, 0x92722c85u,
                0xa2bfe8a1u, 0xa81a664bu, 0xc24b8b70u, 0xc76c51a3u,
                0xd192e819u, 0xd6990624u, 0xf40e3585u, 0x106aa070u,
                0x19a4c116u, 0x1e376c08u, 0x2748774cu, 0x34b0bcb5u,
                0x391c0cb3u, 0x4ed8aa4au, 0x5b9cca4fu, 0x682e6ff3u,
                0x748f82eeu, 0x78a5636fu, 0x84c87814u, 0x8cc70208u,
                0x90befffau, 0xa4506cebu, 0xbef9a3f7u, 0xc67178f2u
            };

            readonly uint _m0, _m1, _m2, _m3, _m4, _m5, _m6, _m7;
            readonly uint[] _w = new uint[64];
            readonly byte[] _blk = new byte[64];
            public readonly byte[] Adrs = new byte[22];
            public readonly byte[] Tmp16 = new byte[N];

            public PkSeedCtx(byte[] pkSeed)
            {
                uint s0 = 0x6a09e667u, s1 = 0xbb67ae85u, s2 = 0x3c6ef372u, s3 = 0xa54ff53au;
                uint s4 = 0x510e527fu, s5 = 0x9b05688cu, s6 = 0x1f83d9abu, s7 = 0x5be0cd19u;

                Array.Clear(_blk, 0, 64);
                Buffer.BlockCopy(pkSeed, 0, _blk, 0, N);
                Compress(_blk, ref s0, ref s1, ref s2, ref s3, ref s4, ref s5, ref s6, ref s7);

                _m0 = s0; _m1 = s1; _m2 = s2; _m3 = s3;
                _m4 = s4; _m5 = s5; _m6 = s6; _m7 = s7;
            }

            // Fast path: 22-byte ADRS^c + 16-byte input = 38 bytes (single SHA-256 block, total 102 bytes = 816 bits).
            public void HashN16(byte[] adrs, byte[] data, int dataOff, byte[] dst, int dstOff)
            {
                byte[] b = _blk;
                Buffer.BlockCopy(adrs, 0, b, 0, 22);
                Buffer.BlockCopy(data, dataOff, b, 22, 16);
                b[38] = 0x80;
                for (int i = 39; i < 62; i++) b[i] = 0;
                // (64 + 38) * 8 = 816 = 0x0330
                b[62] = 0x03;
                b[63] = 0x30;

                uint s0 = _m0, s1 = _m1, s2 = _m2, s3 = _m3;
                uint s4 = _m4, s5 = _m5, s6 = _m6, s7 = _m7;
                Compress(b, ref s0, ref s1, ref s2, ref s3, ref s4, ref s5, ref s6, ref s7);
                WriteBE32(dst, dstOff + 0, s0);
                WriteBE32(dst, dstOff + 4, s1);
                WriteBE32(dst, dstOff + 8, s2);
                WriteBE32(dst, dstOff + 12, s3);
            }

            // Fast path: 22-byte ADRS^c + 32-byte input = 54 bytes (single SHA-256 block, total 118 bytes = 944 bits).
            public void HashN32(byte[] adrs, byte[] data, int dataOff, byte[] dst, int dstOff)
            {
                byte[] b = _blk;
                Buffer.BlockCopy(adrs, 0, b, 0, 22);
                Buffer.BlockCopy(data, dataOff, b, 22, 32);
                b[54] = 0x80;
                for (int i = 55; i < 62; i++) b[i] = 0;
                // (64 + 54) * 8 = 944 = 0x03B0
                b[62] = 0x03;
                b[63] = 0xB0;

                uint s0 = _m0, s1 = _m1, s2 = _m2, s3 = _m3;
                uint s4 = _m4, s5 = _m5, s6 = _m6, s7 = _m7;
                Compress(b, ref s0, ref s1, ref s2, ref s3, ref s4, ref s5, ref s6, ref s7);
                WriteBE32(dst, dstOff + 0, s0);
                WriteBE32(dst, dstOff + 4, s1);
                WriteBE32(dst, dstOff + 8, s2);
                WriteBE32(dst, dstOff + 12, s3);
            }

            // General path for arbitrary length (used for WOTS_PK 560B and FORS_ROOTS 224B).
            public void HashN(byte[] adrs, byte[] data, int dataOff, int dataLen, byte[] dst, int dstOff)
            {
                uint s0 = _m0, s1 = _m1, s2 = _m2, s3 = _m3;
                uint s4 = _m4, s5 = _m5, s6 = _m6, s7 = _m7;
                byte[] b = _blk;

                Buffer.BlockCopy(adrs, 0, b, 0, 22);
                int fill = 22;
                int rem = dataLen;
                int src = dataOff;

                while (rem > 0)
                {
                    int take = Math.Min(64 - fill, rem);
                    Buffer.BlockCopy(data, src, b, fill, take);
                    fill += take;
                    src += take;
                    rem -= take;
                    if (fill == 64)
                    {
                        Compress(b, ref s0, ref s1, ref s2, ref s3, ref s4, ref s5, ref s6, ref s7);
                        fill = 0;
                    }
                }

                b[fill++] = 0x80;
                if (fill > 56)
                {
                    Array.Clear(b, fill, 64 - fill);
                    Compress(b, ref s0, ref s1, ref s2, ref s3, ref s4, ref s5, ref s6, ref s7);
                    fill = 0;
                }
                Array.Clear(b, fill, 56 - fill);

                ulong totalBits = (ulong)(64 + 22 + dataLen) * 8UL;
                b[56] = (byte)(totalBits >> 56);
                b[57] = (byte)(totalBits >> 48);
                b[58] = (byte)(totalBits >> 40);
                b[59] = (byte)(totalBits >> 32);
                b[60] = (byte)(totalBits >> 24);
                b[61] = (byte)(totalBits >> 16);
                b[62] = (byte)(totalBits >> 8);
                b[63] = (byte)totalBits;
                Compress(b, ref s0, ref s1, ref s2, ref s3, ref s4, ref s5, ref s6, ref s7);

                WriteBE32(dst, dstOff + 0, s0);
                WriteBE32(dst, dstOff + 4, s1);
                WriteBE32(dst, dstOff + 8, s2);
                WriteBE32(dst, dstOff + 12, s3);
            }

            void Compress(byte[] blk,
                          ref uint s0, ref uint s1, ref uint s2, ref uint s3,
                          ref uint s4, ref uint s5, ref uint s6, ref uint s7)
            {
                uint[] w = _w;
                uint[] k = SHA256_K;

                for (int i = 0; i < 16; i++)
                {
                    int j = i << 2;
                    w[i] = ((uint)blk[j] << 24) | ((uint)blk[j + 1] << 16) | ((uint)blk[j + 2] << 8) | blk[j + 3];
                }
                for (int i = 16; i < 64; i++)
                {
                    uint v15 = w[i - 15];
                    uint v2 = w[i - 2];
                    uint sig0 = ((v15 >> 7) | (v15 << 25)) ^ ((v15 >> 18) | (v15 << 14)) ^ (v15 >> 3);
                    uint sig1 = ((v2 >> 17) | (v2 << 15)) ^ ((v2 >> 19) | (v2 << 13)) ^ (v2 >> 10);
                    w[i] = w[i - 16] + sig0 + w[i - 7] + sig1;
                }

                uint a = s0, b = s1, c = s2, d = s3;
                uint e = s4, f = s5, g = s6, h = s7;

                for (int i = 0; i < 64; i++)
                {
                    uint S1 = ((e >> 6) | (e << 26)) ^ ((e >> 11) | (e << 21)) ^ ((e >> 25) | (e << 7));
                    uint ch = (e & f) ^ (~e & g);
                    uint t1 = h + S1 + ch + k[i] + w[i];
                    uint S0 = ((a >> 2) | (a << 30)) ^ ((a >> 13) | (a << 19)) ^ ((a >> 22) | (a << 10));
                    uint maj = (a & b) ^ (a & c) ^ (b & c);
                    uint t2 = S0 + maj;

                    h = g;
                    g = f;
                    f = e;
                    e = d + t1;
                    d = c;
                    c = b;
                    b = a;
                    a = t1 + t2;
                }

                s0 += a; s1 += b; s2 += c; s3 += d;
                s4 += e; s5 += f; s6 += g; s7 += h;
            }
        }
    }
}
