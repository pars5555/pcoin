package org.pcoin.miner.wallet

import java.security.MessageDigest

/**
 * Pure-Kotlin NIST FIPS 205 `SLH-DSA-SHA2-128s` implementation for PCoin
 * SegWit v2 post-quantum hybrid addresses (`pc1z…` / `tpc1z…` / `pcrt1z…`).
 *
 * Deliberately free of any Android import so the entire keygen, sign, verify,
 * and address-derivation stack can be verified byte-for-byte on a plain JVM
 * against `doc/pq-v2-test-vectors.json` (C++ consensus vectors).
 */
object SlhDsa {

    // FIPS 205 Table 2 parameters for SLH-DSA-SHA2-128s
    const val N = 16
    const val H = 63
    const val D = 7
    const val HP = 9 // H / D
    const val A = 12
    const val K = 14
    const val W = 16
    const val LEN1 = 32
    const val LEN2 = 3
    const val LEN = 35
    const val M = 30
    const val SEED_SIZE = 3 * N // 48 bytes: SK.seed || SK.prf || PK.seed
    const val PK_SIZE = 2 * N   // 32 bytes: PK.seed || PK.root
    const val SK_SIZE = 4 * N   // 64 bytes: SK.seed || SK.prf || PK.seed || PK.root
    const val SIG_SIZE = 7856   // FIPS 205 Table 2 for SLH-DSA-SHA2-128s
    const val MAX_CTX_SIZE = 255

    // PCoin SegWit v2 PQ domain-separation constants
    const val HKDF_SALT = "PCoin/SLH-DSA-128s/v2/salt"
    const val HKDF_INFO = "PCoin/SLH-DSA-128s/v2/seed"
    const val PROGRAM_TAG = "PCoin/PQ/v2/pk"
    const val SIGHASH_TAG = "PCoin/PQ/v2/sighash"
    const val SIG_CTX = "PCoin/PQ/v2/sig"

    /** Dust threshold at 3000 sat/kvB for 34B pc1z output + ~2,138 vB PQ spend. */
    const val DUST_SAT = 6_252L

    // ADRS type constants (FIPS 205 Table 1)
    private const val ADRS_WOTS_HASH: Byte = 0
    private const val ADRS_WOTS_PK: Byte = 1
    private const val ADRS_TREE: Byte = 2
    private const val ADRS_FORS_TREE: Byte = 3
    private const val ADRS_FORS_ROOTS: Byte = 4
    private const val ADRS_WOTS_PRF: Byte = 5
    private const val ADRS_FORS_PRF: Byte = 6

    private val HKDF_SALT_BYTES = HKDF_SALT.toByteArray(Charsets.US_ASCII)
    private val HKDF_INFO_BYTES = HKDF_INFO.toByteArray(Charsets.US_ASCII)
    val SIG_CTX_BYTES: ByteArray = SIG_CTX.toByteArray(Charsets.US_ASCII)

    data class KeyPair(
        val publicKey: ByteArray,
        val secretKey: ByteArray,
    ) {
        fun wipe() {
            secretKey.fill(0)
        }

        override fun equals(other: Any?): Boolean {
            if (this === other) return true
            if (other !is KeyPair) return false
            return publicKey.contentEquals(other.publicKey) &&
                secretKey.contentEquals(other.secretKey)
        }

        override fun hashCode(): Int =
            31 * publicKey.contentHashCode() + secretKey.contentHashCode()
    }

    /**
     * Derive the 48-byte SLH-DSA-SHA2-128s seed (`SK.seed || SK.prf || PK.seed`)
     * from a 32-byte hardened BIP-32 private key via RFC 5869 HKDF-SHA256.
     */
    fun deriveSeedFromKey(
        ikm: ByteArray,
        info: ByteArray = HKDF_INFO_BYTES,
    ): ByteArray {
        require(ikm.isNotEmpty()) { "ikm must not be empty" }
        return Hashes.hkdfSha256(ikm, HKDF_SALT_BYTES, info, SEED_SIZE)
    }

    /**
     * Compute the 32-byte SegWit v2 PQ witness program:
     *   `TaggedHash("PCoin/PQ/v2/pk", ecdsaPubKey33 || pqPubKey32)`.
     */
    fun computePqV2Program(ecdsaPubKey33: ByteArray, pqPubKey32: ByteArray): ByteArray {
        require(ecdsaPubKey33.size == 33) { "ecdsaPubKey33 must be 33 bytes" }
        require(pqPubKey32.size == PK_SIZE) { "pqPubKey32 must be $PK_SIZE bytes" }
        val buf = ByteArray(33 + PK_SIZE)
        System.arraycopy(ecdsaPubKey33, 0, buf, 0, 33)
        System.arraycopy(pqPubKey32, 0, buf, 33, PK_SIZE)
        return Hashes.taggedHash(PROGRAM_TAG, buf)
    }

    /**
     * FIPS 205 Algorithm 18 (`slh_keygen_internal`).
     * Derives the 32-byte public key and 64-byte secret key deterministically
     * from a 48-byte seed (`SK.seed || SK.prf || PK.seed`).
     */
    fun keygenFromSeed(seed: ByteArray): KeyPair {
        require(seed.size == SEED_SIZE) { "seed must be $SEED_SIZE bytes" }
        val skSeed = seed.copyOfRange(0, N)
        val pkSeed = seed.copyOfRange(2 * N, 3 * N)
        try {
            val ctx = PkSeedCtx(pkSeed)
            val pkRoot = ByteArray(N)
            xmssTreeAndAuth(ctx, skSeed, (D - 1).toByte(), 0L, -1, pkRoot, 0, null, 0)

            val pk = ByteArray(PK_SIZE)
            System.arraycopy(pkSeed, 0, pk, 0, N)
            System.arraycopy(pkRoot, 0, pk, N, N)

            val sk = ByteArray(SK_SIZE)
            System.arraycopy(seed, 0, sk, 0, SEED_SIZE)
            System.arraycopy(pkRoot, 0, sk, SEED_SIZE, N)
            return KeyPair(publicKey = pk, secretKey = sk)
        } finally {
            skSeed.fill(0)
        }
    }

    /**
     * FIPS 205 Algorithm 22 (`slh_sign`, pure SLH-DSA with domain-separation context).
     * When [optRand] is null or empty, signs deterministically using `PK.seed`.
     */
    fun sign(
        msg: ByteArray,
        ctx: ByteArray = SIG_CTX_BYTES,
        sk: ByteArray,
        optRand: ByteArray? = null,
    ): ByteArray {
        require(ctx.size <= MAX_CTX_SIZE) { "context exceeds $MAX_CTX_SIZE bytes" }
        val mPrime = buildPureMessage(msg, ctx)
        return signInternal(mPrime, sk, optRand)
    }

    /**
     * FIPS 205 Algorithm 24 (`slh_verify`, pure SLH-DSA with domain-separation context).
     */
    fun verify(
        msg: ByteArray,
        ctx: ByteArray = SIG_CTX_BYTES,
        sig: ByteArray,
        pk: ByteArray,
    ): Boolean {
        if (ctx.size > MAX_CTX_SIZE) return false
        val mPrime = buildPureMessage(msg, ctx)
        return verifyInternal(mPrime, sig, pk)
    }

    /**
     * FIPS 205 Algorithm 19 (`slh_sign_internal`).
     * When [optRand] is null or empty, uses `PK.seed` as `addrnd` (deterministic).
     */
    fun signInternal(
        msg: ByteArray,
        sk: ByteArray,
        optRand: ByteArray? = null,
    ): ByteArray {
        require(sk.size == SK_SIZE) { "sk must be $SK_SIZE bytes" }
        require(optRand == null || optRand.isEmpty() || optRand.size == N) {
            "optRand must be empty or $N bytes"
        }

        val skSeed = sk.copyOfRange(0, N)
        val skPrf = sk.copyOfRange(N, 2 * N)
        val pkSeed = sk.copyOfRange(2 * N, 3 * N)
        val pkRoot = sk.copyOfRange(3 * N, 4 * N)
        try {
            val addrnd = if (optRand == null || optRand.isEmpty()) pkSeed else optRand
            val r = prfMsg(skPrf, addrnd, msg)
            val digest = hMsg(r, pkSeed, pkRoot, msg)

            val idxTree = extractIdxTree(digest)
            val idxLeaf = extractIdxLeaf(digest)

            val ctx = PkSeedCtx(pkSeed)
            val sig = ByteArray(SIG_SIZE)
            var pos = 0
            System.arraycopy(r, 0, sig, pos, N)
            pos += N

            val curMsg = ByteArray(N)
            pos = forsSign(ctx, digest, skSeed, idxTree, idxLeaf, sig, pos, curMsg)

            var curTree = idxTree
            var curLeaf = idxLeaf
            val nextMsg = ByteArray(N)
            val leafMask = (1 shl HP) - 1
            for (layer in 0 until D) {
                wotsSign(ctx, curMsg, skSeed, layer.toByte(), curTree, curLeaf, sig, pos)
                pos += LEN * N
                xmssTreeAndAuth(ctx, skSeed, layer.toByte(), curTree, curLeaf, nextMsg, 0, sig, pos)
                pos += HP * N

                System.arraycopy(nextMsg, 0, curMsg, 0, N)
                curLeaf = (curTree and leafMask.toLong()).toInt()
                curTree = curTree ushr HP
            }

            check(pos == SIG_SIZE) { "SLH-DSA signature size mismatch: $pos" }
            return sig
        } finally {
            skSeed.fill(0)
            skPrf.fill(0)
        }
    }

    /**
     * FIPS 205 Algorithm 20 (`slh_verify_internal`).
     */
    fun verifyInternal(msg: ByteArray, sig: ByteArray, pk: ByteArray): Boolean {
        if (sig.size != SIG_SIZE || pk.size != PK_SIZE) return false
        val pkSeed = pk.copyOfRange(0, N)
        val pkRoot = pk.copyOfRange(N, 2 * N)

        val r = sig.copyOfRange(0, N)
        val digest = hMsg(r, pkSeed, pkRoot, msg)
        val idxTree = extractIdxTree(digest)
        val idxLeaf = extractIdxLeaf(digest)

        val ctx = PkSeedCtx(pkSeed)
        var pos = N
        val curMsg = ByteArray(N)
        pos = forsPkFromSig(ctx, sig, pos, digest, idxTree, idxLeaf, curMsg)

        var curTree = idxTree
        var curLeaf = idxLeaf
        val nextMsg = ByteArray(N)
        val leafMask = (1 shl HP) - 1
        for (layer in 0 until D) {
            xmssPkFromSig(ctx, curLeaf, sig, pos, curMsg, layer.toByte(), curTree, nextMsg)
            pos += (LEN + HP) * N
            System.arraycopy(nextMsg, 0, curMsg, 0, N)
            curLeaf = (curTree and leafMask.toLong()).toInt()
            curTree = curTree ushr HP
        }

        var diff = 0
        for (i in 0 until N) {
            diff = diff or (curMsg[i].toInt() xor pkRoot[i].toInt())
        }
        return diff == 0
    }

    // -------------------------------------------------------- FIPS 205 helpers

    private fun buildPureMessage(msg: ByteArray, ctx: ByteArray): ByteArray {
        val out = ByteArray(2 + ctx.size + msg.size)
        out[0] = 0
        out[1] = ctx.size.toByte()
        if (ctx.isNotEmpty()) System.arraycopy(ctx, 0, out, 2, ctx.size)
        if (msg.isNotEmpty()) System.arraycopy(msg, 0, out, 2 + ctx.size, msg.size)
        return out
    }

    private fun prfMsg(skPrf: ByteArray, optRand: ByteArray, msg: ByteArray): ByteArray {
        val input = ByteArray(optRand.size + msg.size)
        System.arraycopy(optRand, 0, input, 0, optRand.size)
        System.arraycopy(msg, 0, input, optRand.size, msg.size)
        return Hashes.hmacSha256(skPrf, input).copyOf(N)
    }

    private fun hMsg(r: ByteArray, pkSeed: ByteArray, pkRoot: ByteArray, msg: ByteArray): ByteArray {
        val md = MessageDigest.getInstance("SHA-256")
        md.update(r)
        md.update(pkSeed)
        md.update(pkRoot)
        md.update(msg)
        val inner = md.digest()

        // MGF1-SHA256(R || PK.seed || inner, M=30): fits in a single 32-byte block (ctr=0).
        val seed = ByteArray(N + N + 32 + 4)
        System.arraycopy(r, 0, seed, 0, N)
        System.arraycopy(pkSeed, 0, seed, N, N)
        System.arraycopy(inner, 0, seed, 2 * N, 32)
        // ctr = 0 (last 4 bytes already 0)
        return Hashes.sha256(seed).copyOf(M)
    }

    private fun extractIdxTree(digest: ByteArray): Long {
        var v = 0L
        for (i in 21 until 28) {
            v = (v shl 8) or (digest[i].toLong() and 0xFFL)
        }
        return v and ((1L shl (H - HP)) - 1L)
    }

    private fun extractIdxLeaf(digest: ByteArray): Int {
        val v = ((digest[28].toInt() and 0xFF) shl 8) or (digest[29].toInt() and 0xFF)
        return v and ((1 shl HP) - 1)
    }

    // ------------------------------------------------------------------ WOTS+

    private fun wotsMsgDigits(msg: ByteArray, digits: IntArray) {
        var csum = 0
        for (i in 0 until N) {
            val b = msg[i].toInt() and 0xFF
            val hi = (b ushr 4) and 0xF
            val lo = b and 0xF
            digits[i * 2] = hi
            digits[i * 2 + 1] = lo
            csum += (W - 1 - hi) + (W - 1 - lo)
        }
        // Left-shift checksum by (8 - ((LEN2 * 4) % 8)) = 4 bits, encode 2B big-endian,
        // take the top LEN2 = 3 nibbles.
        val shifted = csum shl 4
        digits[32] = (shifted ushr 12) and 0xF
        digits[33] = (shifted ushr 8) and 0xF
        digits[34] = (shifted ushr 4) and 0xF
    }

    private fun chainInPlace(
        ctx: PkSeedCtx,
        adrs: ByteArray,
        buf: ByteArray,
        bufOff: Int,
        start: Int,
        steps: Int,
        chainIdx: Int,
    ) {
        adrs[9] = ADRS_WOTS_HASH
        writeBE32(adrs, 14, chainIdx)
        for (s in start until start + steps) {
            writeBE32(adrs, 18, s)
            ctx.hashN16(adrs, buf, bufOff, buf, bufOff)
        }
    }

    private fun wotsPkGen(
        ctx: PkSeedCtx,
        skSeed: ByteArray,
        layer: Byte,
        tree: Long,
        kp: Int,
        dst: ByteArray,
        dstOff: Int,
    ) {
        val adrs = ctx.adrs
        val parts = ctx.wotsParts
        setAdrsBase(adrs, layer, tree, kp)
        for (i in 0 until LEN) {
            adrs[9] = ADRS_WOTS_PRF
            writeBE32(adrs, 14, i)
            writeBE32(adrs, 18, 0)
            ctx.hashN16(adrs, skSeed, 0, parts, i * N)
            chainInPlace(ctx, adrs, parts, i * N, 0, W - 1, i)
        }
        adrs[9] = ADRS_WOTS_PK
        writeBE32(adrs, 14, 0)
        writeBE32(adrs, 18, 0)
        ctx.hashN(adrs, parts, 0, LEN * N, dst, dstOff)
    }

    private fun wotsSign(
        ctx: PkSeedCtx,
        msg: ByteArray,
        skSeed: ByteArray,
        layer: Byte,
        tree: Long,
        kp: Int,
        sigDst: ByteArray,
        sigOff: Int,
    ) {
        val digits = ctx.wotsDigits
        wotsMsgDigits(msg, digits)
        val adrs = ctx.adrs
        setAdrsBase(adrs, layer, tree, kp)
        for (i in 0 until LEN) {
            val outOff = sigOff + i * N
            adrs[9] = ADRS_WOTS_PRF
            writeBE32(adrs, 14, i)
            writeBE32(adrs, 18, 0)
            ctx.hashN16(adrs, skSeed, 0, sigDst, outOff)
            val d = digits[i]
            if (d > 0) {
                chainInPlace(ctx, adrs, sigDst, outOff, 0, d, i)
            }
        }
    }

    private fun wotsPkFromSig(
        ctx: PkSeedCtx,
        sig: ByteArray,
        sigOff: Int,
        msg: ByteArray,
        layer: Byte,
        tree: Long,
        kp: Int,
        dst: ByteArray,
        dstOff: Int,
    ) {
        val digits = ctx.wotsDigits
        wotsMsgDigits(msg, digits)
        val adrs = ctx.adrs
        val parts = ctx.wotsParts
        setAdrsBase(adrs, layer, tree, kp)
        for (i in 0 until LEN) {
            System.arraycopy(sig, sigOff + i * N, parts, i * N, N)
            val d = digits[i]
            val steps = (W - 1) - d
            if (steps > 0) {
                chainInPlace(ctx, adrs, parts, i * N, d, steps, i)
            }
        }
        adrs[9] = ADRS_WOTS_PK
        writeBE32(adrs, 14, 0)
        writeBE32(adrs, 18, 0)
        ctx.hashN(adrs, parts, 0, LEN * N, dst, dstOff)
    }

    // ------------------------------------------------------------------- XMSS

    private fun xmssTreeAndAuth(
        ctx: PkSeedCtx,
        skSeed: ByteArray,
        layer: Byte,
        tree: Long,
        targetLeaf: Int,
        rootDst: ByteArray,
        rootOff: Int,
        authDst: ByteArray?,
        authOff: Int,
    ) {
        val numLeaves = 1 shl HP
        val nodes = ByteArray(numLeaves * N)
        for (i in 0 until numLeaves) {
            wotsPkGen(ctx, skSeed, layer, tree, i, nodes, i * N)
        }

        val adrs = ctx.adrs
        setAdrsBase(adrs, layer, tree, 0)
        adrs[9] = ADRS_TREE

        var count = numLeaves
        var idx = targetLeaf
        for (h in 0 until HP) {
            if (targetLeaf >= 0 && authDst != null) {
                System.arraycopy(nodes, (idx xor 1) * N, authDst, authOff + h * N, N)
                idx = idx ushr 1
            }
            writeBE32(adrs, 14, h + 1)
            val half = count ushr 1
            for (i in 0 until half) {
                writeBE32(adrs, 18, i)
                ctx.hashN32(adrs, nodes, (i * 2) * N, nodes, i * N)
            }
            count = half
        }
        System.arraycopy(nodes, 0, rootDst, rootOff, N)
    }

    private fun xmssPkFromSig(
        ctx: PkSeedCtx,
        leafIdx: Int,
        sig: ByteArray,
        sigOff: Int,
        msg: ByteArray,
        layer: Byte,
        tree: Long,
        dst: ByteArray,
    ) {
        val node = ByteArray(N)
        wotsPkFromSig(ctx, sig, sigOff, msg, layer, tree, leafIdx, node, 0)

        val pair = ByteArray(2 * N)
        val adrs = ctx.adrs
        setAdrsBase(adrs, layer, tree, 0)
        adrs[9] = ADRS_TREE

        val authOff = sigOff + LEN * N
        var idx = leafIdx
        for (h in 0 until HP) {
            val sibOff = authOff + h * N
            if ((idx and 1) == 0) {
                System.arraycopy(node, 0, pair, 0, N)
                System.arraycopy(sig, sibOff, pair, N, N)
            } else {
                System.arraycopy(sig, sibOff, pair, 0, N)
                System.arraycopy(node, 0, pair, N, N)
            }
            idx = idx ushr 1
            writeBE32(adrs, 14, h + 1)
            writeBE32(adrs, 18, idx)
            ctx.hashN32(adrs, pair, 0, node, 0)
        }
        System.arraycopy(node, 0, dst, 0, N)
    }

    // ------------------------------------------------------------------- FORS

    private fun forsIndices(md: ByteArray, indices: IntArray) {
        var bits = 0
        var total = 0
        var pos = 0
        val mask = (1 shl A) - 1
        for (i in 0 until K) {
            while (bits < A) {
                total = (total shl 8) or (md[pos++].toInt() and 0xFF)
                bits += 8
            }
            bits -= A
            indices[i] = (total ushr bits) and mask
        }
    }

    private fun forsSign(
        ctx: PkSeedCtx,
        md: ByteArray,
        skSeed: ByteArray,
        tree: Long,
        kp: Int,
        sigDst: ByteArray,
        sigStart: Int,
        pkDst: ByteArray,
    ): Int {
        val indices = IntArray(K)
        forsIndices(md, indices)

        val tSize = 1 shl A
        val nodes = ByteArray(tSize * N)
        val roots = ByteArray(K * N)
        val tmpSk = ByteArray(N)
        val adrs = ctx.adrs
        var sigPos = sigStart

        setAdrsBase(adrs, 0, tree, kp)
        try {
            for (i in 0 until K) {
                val idx = indices[i]
                val baseIdx = i * tSize

                adrs[9] = ADRS_FORS_PRF
                writeBE32(adrs, 14, 0)
                writeBE32(adrs, 18, baseIdx + idx)
                ctx.hashN16(adrs, skSeed, 0, sigDst, sigPos)
                sigPos += N

                for (j in 0 until tSize) {
                    adrs[9] = ADRS_FORS_PRF
                    writeBE32(adrs, 14, 0)
                    writeBE32(adrs, 18, baseIdx + j)
                    ctx.hashN16(adrs, skSeed, 0, tmpSk, 0)

                    adrs[9] = ADRS_FORS_TREE
                    writeBE32(adrs, 14, 0)
                    writeBE32(adrs, 18, baseIdx + j)
                    ctx.hashN16(adrs, tmpSk, 0, nodes, j * N)
                }

                var count = tSize
                var cur = idx
                adrs[9] = ADRS_FORS_TREE
                for (h in 0 until A) {
                    System.arraycopy(nodes, (cur xor 1) * N, sigDst, sigPos, N)
                    sigPos += N
                    cur = cur ushr 1
                    writeBE32(adrs, 14, h + 1)
                    val shiftedBase = baseIdx ushr (h + 1)
                    val half = count ushr 1
                    for (j in 0 until half) {
                        writeBE32(adrs, 18, shiftedBase + j)
                        ctx.hashN32(adrs, nodes, (j * 2) * N, nodes, j * N)
                    }
                    count = half
                }
                System.arraycopy(nodes, 0, roots, i * N, N)
            }

            adrs[9] = ADRS_FORS_ROOTS
            writeBE32(adrs, 14, 0)
            writeBE32(adrs, 18, 0)
            ctx.hashN(adrs, roots, 0, K * N, pkDst, 0)
            return sigPos
        } finally {
            tmpSk.fill(0)
        }
    }

    private fun forsPkFromSig(
        ctx: PkSeedCtx,
        sig: ByteArray,
        sigStart: Int,
        md: ByteArray,
        tree: Long,
        kp: Int,
        pkDst: ByteArray,
    ): Int {
        val indices = IntArray(K)
        forsIndices(md, indices)

        val tSize = 1 shl A
        val roots = ByteArray(K * N)
        val node = ByteArray(N)
        val pair = ByteArray(2 * N)
        val adrs = ctx.adrs
        var sigPos = sigStart

        setAdrsBase(adrs, 0, tree, kp)
        for (i in 0 until K) {
            val idx = indices[i]
            val baseIdx = i * tSize

            adrs[9] = ADRS_FORS_TREE
            writeBE32(adrs, 14, 0)
            writeBE32(adrs, 18, baseIdx + idx)
            ctx.hashN16(adrs, sig, sigPos, node, 0)
            sigPos += N

            var cur = idx
            for (h in 0 until A) {
                if ((cur and 1) == 0) {
                    System.arraycopy(node, 0, pair, 0, N)
                    System.arraycopy(sig, sigPos, pair, N, N)
                } else {
                    System.arraycopy(sig, sigPos, pair, 0, N)
                    System.arraycopy(node, 0, pair, N, N)
                }
                sigPos += N
                cur = cur ushr 1
                writeBE32(adrs, 14, h + 1)
                writeBE32(adrs, 18, (baseIdx ushr (h + 1)) + cur)
                ctx.hashN32(adrs, pair, 0, node, 0)
            }
            System.arraycopy(node, 0, roots, i * N, N)
        }

        adrs[9] = ADRS_FORS_ROOTS
        writeBE32(adrs, 14, 0)
        writeBE32(adrs, 18, 0)
        ctx.hashN(adrs, roots, 0, K * N, pkDst, 0)
        return sigPos
    }

    // --------------------------------------------------- ADRS^c (22 bytes)

    private fun setAdrsBase(adrs: ByteArray, layer: Byte, tree: Long, kp: Int) {
        adrs[0] = layer
        adrs[1] = (tree ushr 56).toByte()
        adrs[2] = (tree ushr 48).toByte()
        adrs[3] = (tree ushr 40).toByte()
        adrs[4] = (tree ushr 32).toByte()
        adrs[5] = (tree ushr 24).toByte()
        adrs[6] = (tree ushr 16).toByte()
        adrs[7] = (tree ushr 8).toByte()
        adrs[8] = tree.toByte()
        adrs[9] = 0
        writeBE32(adrs, 10, kp)
        writeBE32(adrs, 14, 0)
        writeBE32(adrs, 18, 0)
    }

    private fun writeBE32(buf: ByteArray, off: Int, v: Int) {
        buf[off] = (v ushr 24).toByte()
        buf[off + 1] = (v ushr 16).toByte()
        buf[off + 2] = (v ushr 8).toByte()
        buf[off + 3] = v.toByte()
    }

    // ------------------------------------ Precomputed SHA-256 midstate context

    /**
     * Precomputed SHA-256 midstate for `PK.seed(16B) || zeros(48B)` with
     * zero-allocation single-block fast paths for 16B and 32B inputs.
     *
     * Keygen executes ~288k SHA-256 compressions and signing executes ~2.18M;
     * reusing the midstate and scratch buffers avoids millions of allocations
     * and JCA round trips on both JVM and Android ART.
     */
    private class PkSeedCtx(pkSeed: ByteArray) {
        private val mid = IntArray(8)
        private val st = IntArray(8)
        private val w = IntArray(64)
        private val blk = ByteArray(64)

        val adrs = ByteArray(22)
        val wotsParts = ByteArray(LEN * N)
        val wotsDigits = IntArray(LEN)

        init {
            mid[0] = 0x6a09e667L.toInt()
            mid[1] = 0xbb67ae85L.toInt()
            mid[2] = 0x3c6ef372L.toInt()
            mid[3] = 0xa54ff53aL.toInt()
            mid[4] = 0x510e527fL.toInt()
            mid[5] = 0x9b05688cL.toInt()
            mid[6] = 0x1f83d9abL.toInt()
            mid[7] = 0x5be0cd19L.toInt()

            blk.fill(0)
            System.arraycopy(pkSeed, 0, blk, 0, N)
            compress(blk, mid)
        }

        /** Fast path: 22B ADRS^c + 16B input = 38B (total 102B = 816 bits = 0x0330). */
        fun hashN16(adrs: ByteArray, data: ByteArray, dataOff: Int, dst: ByteArray, dstOff: Int) {
            val b = blk
            System.arraycopy(adrs, 0, b, 0, 22)
            System.arraycopy(data, dataOff, b, 22, 16)
            b[38] = 0x80.toByte()
            for (i in 39 until 62) b[i] = 0
            b[62] = 0x03
            b[63] = 0x30

            resetState()
            compress(b, st)
            writeDigest16(dst, dstOff)
        }

        /** Fast path: 22B ADRS^c + 32B input = 54B (total 118B = 944 bits = 0x03B0). */
        fun hashN32(adrs: ByteArray, data: ByteArray, dataOff: Int, dst: ByteArray, dstOff: Int) {
            val b = blk
            System.arraycopy(adrs, 0, b, 0, 22)
            System.arraycopy(data, dataOff, b, 22, 32)
            b[54] = 0x80.toByte()
            for (i in 55 until 62) b[i] = 0
            b[62] = 0x03
            b[63] = 0xB0.toByte()

            resetState()
            compress(b, st)
            writeDigest16(dst, dstOff)
        }

        /** General path: 22B ADRS^c + arbitrary-length input. */
        fun hashN(adrs: ByteArray, data: ByteArray, dataOff: Int, dataLen: Int, dst: ByteArray, dstOff: Int) {
            resetState()
            val b = blk
            System.arraycopy(adrs, 0, b, 0, 22)
            var fill = 22
            var srcPos = dataOff
            var rem = dataLen

            while (rem > 0) {
                val space = 64 - fill
                val take = if (rem < space) rem else space
                System.arraycopy(data, srcPos, b, fill, take)
                srcPos += take
                rem -= take
                fill += take
                if (fill == 64) {
                    compress(b, st)
                    fill = 0
                }
            }

            b[fill++] = 0x80.toByte()
            if (fill > 56) {
                for (i in fill until 64) b[i] = 0
                compress(b, st)
                fill = 0
            }
            for (i in fill until 56) b[i] = 0

            val totalBits = (64L + 22L + dataLen.toLong()) * 8L
            b[56] = (totalBits ushr 56).toByte()
            b[57] = (totalBits ushr 48).toByte()
            b[58] = (totalBits ushr 40).toByte()
            b[59] = (totalBits ushr 32).toByte()
            b[60] = (totalBits ushr 24).toByte()
            b[61] = (totalBits ushr 16).toByte()
            b[62] = (totalBits ushr 8).toByte()
            b[63] = totalBits.toByte()

            compress(b, st)
            writeDigest16(dst, dstOff)
        }

        private fun resetState() {
            st[0] = mid[0]; st[1] = mid[1]; st[2] = mid[2]; st[3] = mid[3]
            st[4] = mid[4]; st[5] = mid[5]; st[6] = mid[6]; st[7] = mid[7]
        }

        private fun writeDigest16(dst: ByteArray, dstOff: Int) {
            writeBE32(dst, dstOff, st[0])
            writeBE32(dst, dstOff + 4, st[1])
            writeBE32(dst, dstOff + 8, st[2])
            writeBE32(dst, dstOff + 12, st[3])
        }

        private fun compress(b: ByteArray, s: IntArray) {
            val w = this.w
            for (i in 0 until 16) {
                val o = i * 4
                w[i] = ((b[o].toInt() and 0xFF) shl 24) or
                    ((b[o + 1].toInt() and 0xFF) shl 16) or
                    ((b[o + 2].toInt() and 0xFF) shl 8) or
                    (b[o + 3].toInt() and 0xFF)
            }
            for (i in 16 until 64) {
                val x = w[i - 15]
                val s0 = ((x ushr 7) or (x shl 25)) xor ((x ushr 18) or (x shl 14)) xor (x ushr 3)
                val y = w[i - 2]
                val s1 = ((y ushr 17) or (y shl 15)) xor ((y ushr 19) or (y shl 13)) xor (y ushr 10)
                w[i] = w[i - 16] + s0 + w[i - 7] + s1
            }

            var a = s[0]; var b0 = s[1]; var c = s[2]; var d = s[3]
            var e = s[4]; var f = s[5]; var g = s[6]; var h = s[7]

            for (i in 0 until 64) {
                val s1 = ((e ushr 6) or (e shl 26)) xor ((e ushr 11) or (e shl 21)) xor ((e ushr 25) or (e shl 7))
                val ch = (e and f) xor (e.inv() and g)
                val t1 = h + s1 + ch + SHA256_K[i] + w[i]
                val s0 = ((a ushr 2) or (a shl 30)) xor ((a ushr 13) or (a shl 19)) xor ((a ushr 22) or (a shl 10))
                val maj = (a and b0) xor (a and c) xor (b0 and c)
                val t2 = s0 + maj

                h = g; g = f; f = e; e = d + t1
                d = c; c = b0; b0 = a; a = t1 + t2
            }

            s[0] += a; s[1] += b0; s[2] += c; s[3] += d
            s[4] += e; s[5] += f; s[6] += g; s[7] += h
        }

        companion object {
            private val SHA256_K = intArrayOf(
                0x428a2f98L.toInt(), 0x71374491L.toInt(), 0xb5c0fbcfL.toInt(), 0xe9b5dba5L.toInt(),
                0x3956c25bL.toInt(), 0x59f111f1L.toInt(), 0x923f82a4L.toInt(), 0xab1c5ed5L.toInt(),
                0xd807aa98L.toInt(), 0x12835b01L.toInt(), 0x243185beL.toInt(), 0x550c7dc3L.toInt(),
                0x72be5d74L.toInt(), 0x80deb1feL.toInt(), 0x9bdc06a7L.toInt(), 0xc19bf174L.toInt(),
                0xe49b69c1L.toInt(), 0xefbe4786L.toInt(), 0x0fc19dc6L.toInt(), 0x240ca1ccL.toInt(),
                0x2de92c6fL.toInt(), 0x4a7484aaL.toInt(), 0x5cb0a9dcL.toInt(), 0x76f988daL.toInt(),
                0x983e5152L.toInt(), 0xa831c66dL.toInt(), 0xb00327c8L.toInt(), 0xbf597fc7L.toInt(),
                0xc6e00bf3L.toInt(), 0xd5a79147L.toInt(), 0x06ca6351L.toInt(), 0x14292967L.toInt(),
                0x27b70a85L.toInt(), 0x2e1b2138L.toInt(), 0x4d2c6dfcL.toInt(), 0x53380d13L.toInt(),
                0x650a7354L.toInt(), 0x766a0abbL.toInt(), 0x81c2c92eL.toInt(), 0x92722c85L.toInt(),
                0xa2bfe8a1L.toInt(), 0xa81a664bL.toInt(), 0xc24b8b70L.toInt(), 0xc76c51a3L.toInt(),
                0xd192e819L.toInt(), 0xd6990624L.toInt(), 0xf40e3585L.toInt(), 0x106aa070L.toInt(),
                0x19a4c116L.toInt(), 0x1e376c08L.toInt(), 0x2748774cL.toInt(), 0x34b0bcb5L.toInt(),
                0x391c0cb3L.toInt(), 0x4ed8aa4aL.toInt(), 0x5b9cca4fL.toInt(), 0x682e6ff3L.toInt(),
                0x748f82eeL.toInt(), 0x78a5636fL.toInt(), 0x84c87814L.toInt(), 0x8cc70208L.toInt(),
                0x90befffaL.toInt(), 0xa4506cebL.toInt(), 0xbef9a3f7L.toInt(), 0xc67178f2L.toInt(),
            )
        }
    }
}
