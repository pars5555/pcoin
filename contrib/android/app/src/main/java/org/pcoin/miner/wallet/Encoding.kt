package org.pcoin.miner.wallet

import java.math.BigInteger

/** Base58Check, as used for extended keys (xprv/xpub). */
object Base58 {

    private const val ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"

    fun encodeCheck(payload: ByteArray): String {
        val checksum = Hashes.doubleSha256(payload).copyOfRange(0, 4)
        return encode(payload + checksum)
    }

    fun encode(input: ByteArray): String {
        if (input.isEmpty()) return ""
        var value = BigInteger(1, input)
        val fiftyEight = BigInteger.valueOf(58)
        val sb = StringBuilder()
        while (value.signum() > 0) {
            val divRem = value.divideAndRemainder(fiftyEight)
            sb.append(ALPHABET[divRem[1].toInt()])
            value = divRem[0]
        }
        // Every leading zero byte is one leading '1'.
        for (b in input) {
            if (b.toInt() != 0) break
            sb.append(ALPHABET[0])
        }
        return sb.reverse().toString()
    }
}

/**
 * Bech32 (BIP173, witness v0) and Bech32m (BIP350, witness v1..v16) SegWit
 * address encoding and strict decoding.
 *
 * PCoin uses:
 *  - witness v0 (Bech32, const 1): P2WPKH (20B) / P2WSH (32B), `pc1q…`
 *  - witness v2 (Bech32m, const 0x2bc830a3): hybrid Post-Quantum (32B), `pc1z…`
 */
object Bech32 {

    private const val CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l"

    private val CHARSET_REV = IntArray(128) { -1 }.apply {
        for (i in CHARSET.indices) {
            this[CHARSET[i].code] = i
        }
    }

    /** BIP-173 Bech32 checksum constant (witness version 0). */
    const val BECH32_CONST = 1

    /** BIP-350 Bech32m checksum constant (witness versions 1..16, including PQ v2). */
    const val BECH32M_CONST = 0x2bc830a3

    /** PCoin SegWit v2 post-quantum witness version (`pc1z…`). */
    const val WITNESS_VERSION_PQ_V2 = 2

    /** PCoin mainnet HRP, from chainparams.cpp: bech32_hrp = "pc". */
    const val HRP_MAINNET = "pc"

    /** PCoin testnet HRP, from chainparams.cpp: bech32_hrp = "tpc". */
    const val HRP_TESTNET = "tpc"

    /** PCoin regtest HRP, from chainparams.cpp: bech32_hrp = "pcrt". */
    const val HRP_REGTEST = "pcrt"

    /** All valid PCoin SegWit human-readable parts. */
    val PCOIN_HRPS: Set<String> = setOf(HRP_MAINNET, HRP_TESTNET, HRP_REGTEST)

    enum class Encoding { BECH32, BECH32M }

    data class SegwitAddress(
        val hrp: String,
        val version: Int,
        val program: ByteArray,
        val encoding: Encoding,
    ) {
        override fun equals(other: Any?): Boolean {
            if (this === other) return true
            if (other !is SegwitAddress) return false
            return hrp == other.hrp &&
                version == other.version &&
                encoding == other.encoding &&
                program.contentEquals(other.program)
        }

        override fun hashCode(): Int {
            var result = hrp.hashCode()
            result = 31 * result + version
            result = 31 * result + program.contentHashCode()
            result = 31 * result + encoding.hashCode()
            return result
        }
    }

    fun encodeP2wpkh(hrp: String, pubKeyHash: ByteArray): String {
        require(pubKeyHash.size == 20) { "P2WPKH program must be 20 bytes" }
        return encodeSegwit(hrp, 0, pubKeyHash)
    }

    /**
     * Encode a SegWit address using Bech32 (version 0) or Bech32m (versions 1..16).
     */
    fun encodeSegwit(hrp: String, version: Int, program: ByteArray): String {
        require(hrp.isNotEmpty() && hrp.all { it.code in 33..126 && it !in 'A'..'Z' }) {
            "invalid lowercase HRP: \"$hrp\""
        }
        require(version in 0..16) { "witness version out of range: $version" }
        require(program.size in 2..40) { "witness program length out of range: ${program.size}" }
        if (version == 0) {
            require(program.size == 20 || program.size == 32) {
                "witness v0 program must be 20 or 32 bytes"
            }
        }
        if (version == WITNESS_VERSION_PQ_V2) {
            require(program.size == 32) { "witness v2 PQ program must be 32 bytes" }
        }
        val specConst = if (version == 0) BECH32_CONST else BECH32M_CONST
        val converted = convertBits(program, 8, 5, pad = true)
        val data = ByteArray(1 + converted.size)
        data[0] = version.toByte()
        System.arraycopy(converted, 0, data, 1, converted.size)
        return encode(hrp, data, specConst)
    }

    /** Encode a PCoin SegWit v2 post-quantum address (`pc1z…` / `tpc1z…` / `pcrt1z…`). */
    fun encodePqV2(hrp: String, program32: ByteArray): String {
        require(program32.size == 32) { "PQ v2 witness program must be 32 bytes" }
        return encodeSegwit(hrp, WITNESS_VERSION_PQ_V2, program32)
    }

    /**
     * Strictly decode and validate a Bech32 (v0) or Bech32m (v1..v16) SegWit address.
     *
     * Enforces:
     *  - length 8..90, printable ASCII only, no mixed case
     *  - exact Bech32 checksum (1) for witness v0 and 20B or 32B program
     *  - exact Bech32m checksum (0x2bc830a3) for witness v1..v16 (and exactly 32B for v2)
     *  - strict zero-padding in 5-to-8 bit conversion
     */
    fun decodeSegwit(addr: String): SegwitAddress? {
        if (addr.length !in 8..90) return null
        var hasLower = false
        var hasUpper = false
        for (c in addr) {
            if (c.code !in 33..126) return null
            if (c in 'a'..'z') hasLower = true
            else if (c in 'A'..'Z') hasUpper = true
        }
        if (hasLower && hasUpper) return null

        val lower = addr.lowercase()
        val sep = lower.lastIndexOf('1')
        if (sep < 1 || sep + 7 > lower.length) return null

        val hrp = lower.substring(0, sep)
        val dataLen = lower.length - sep - 1
        val values = IntArray(dataLen)
        for (i in 0 until dataLen) {
            val ch = lower[sep + 1 + i].code
            val v = if (ch < CHARSET_REV.size) CHARSET_REV[ch] else -1
            if (v < 0) return null
            values[i] = v
        }

        val chk = polymod(hrpExpand(hrp) + values)
        val encoding = when (chk) {
            BECH32_CONST -> Encoding.BECH32
            BECH32M_CONST -> Encoding.BECH32M
            else -> return null
        }

        val payloadLen = dataLen - 6
        if (payloadLen < 1) return null
        val version = values[0]
        if (version !in 0..16) return null
        if (version == 0 && encoding != Encoding.BECH32) return null
        if (version != 0 && encoding != Encoding.BECH32M) return null

        val program = convertBits5To8Strict(values, 1, payloadLen - 1) ?: return null
        if (program.size !in 2..40) return null
        if (version == 0 && program.size != 20 && program.size != 32) return null
        if (version == WITNESS_VERSION_PQ_V2 && program.size != 32) return null

        return SegwitAddress(hrp, version, program, encoding)
    }

    /** True iff [addr] is a valid PCoin SegWit v2 PQ address (`pc1z…` / `tpc1z…` / `pcrt1z…`). */
    fun isPqV2Address(addr: String, allowedHrps: Set<String> = PCOIN_HRPS): Boolean {
        val d = decodeSegwit(addr) ?: return false
        return d.hrp in allowedHrps &&
            d.version == WITNESS_VERSION_PQ_V2 &&
            d.program.size == 32 &&
            d.encoding == Encoding.BECH32M
    }

    /**
     * True iff [addr] is a valid PCoin SegWit address with HRP in [allowedHrps]
     * and an allowed witness version (v0, v2 PQ, and optionally v1 Taproot).
     */
    fun isPcoinSegwitAddress(
        addr: String,
        allowedHrps: Set<String> = PCOIN_HRPS,
        allowTaproot: Boolean = false,
    ): Boolean {
        val d = decodeSegwit(addr) ?: return false
        if (d.hrp !in allowedHrps) return false
        return when (d.version) {
            0 -> d.program.size == 20 || d.program.size == 32
            1 -> allowTaproot && d.program.size == 32
            WITNESS_VERSION_PQ_V2 -> d.program.size == 32
            else -> false
        }
    }

    private fun encode(hrp: String, data: ByteArray, specConst: Int): String {
        val checksum = createChecksum(hrp, data, specConst)
        val sb = StringBuilder(hrp.length + 1 + data.size + 6)
        sb.append(hrp).append('1')
        for (b in data) sb.append(CHARSET[b.toInt()])
        for (b in checksum) sb.append(CHARSET[b])
        return sb.toString()
    }

    private fun convertBits(data: ByteArray, from: Int, to: Int, pad: Boolean): ByteArray {
        var acc = 0
        var bits = 0
        val out = ArrayList<Byte>(data.size * from / to + 2)
        val maxv = (1 shl to) - 1
        for (b in data) {
            acc = (acc shl from) or (b.toInt() and 0xFF)
            bits += from
            while (bits >= to) {
                bits -= to
                out.add(((acc shr bits) and maxv).toByte())
            }
        }
        if (pad && bits > 0) out.add(((acc shl (to - bits)) and maxv).toByte())
        return out.toByteArray()
    }

    private fun convertBits5To8Strict(values: IntArray, offset: Int, len: Int): ByteArray? {
        var acc = 0
        var bits = 0
        val out = ByteArray((len * 5) / 8)
        var pos = 0
        for (i in offset until offset + len) {
            val v = values[i]
            if (v ushr 5 != 0) return null
            acc = (acc shl 5) or v
            bits += 5
            while (bits >= 8) {
                bits -= 8
                out[pos++] = ((acc ushr bits) and 0xFF).toByte()
            }
        }
        // BIP-173/350: remaining padding bits must be < 5 and all zero.
        if (bits >= 5) return null
        if (((acc shl (8 - bits)) and 0xFF) != 0) return null
        return if (pos == out.size) out else out.copyOf(pos)
    }

    private fun polymod(values: IntArray): Int {
        val gen = intArrayOf(0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3)
        var chk = 1
        for (v in values) {
            val top = chk ushr 25
            chk = ((chk and 0x1ffffff) shl 5) xor v
            for (i in 0 until 5) if (((top ushr i) and 1) != 0) chk = chk xor gen[i]
        }
        return chk
    }

    private fun hrpExpand(hrp: String): IntArray {
        val out = IntArray(hrp.length * 2 + 1)
        for (i in hrp.indices) {
            out[i] = hrp[i].code ushr 5
            out[i + hrp.length + 1] = hrp[i].code and 31
        }
        out[hrp.length] = 0
        return out
    }

    private fun createChecksum(hrp: String, data: ByteArray, specConst: Int): IntArray {
        val values = hrpExpand(hrp) + IntArray(data.size) { data[it].toInt() and 0xFF } + IntArray(6)
        val mod = polymod(values) xor specConst
        return IntArray(6) { (mod ushr (5 * (5 - it))) and 31 }
    }
}

/** Lowercase hex, for fingerprints and test vectors. Never for secrets in logs. */
fun ByteArray.toHex(): String {
    val sb = StringBuilder(size * 2)
    for (b in this) {
        val v = b.toInt() and 0xFF
        sb.append("0123456789abcdef"[v ushr 4])
        sb.append("0123456789abcdef"[v and 0x0F])
    }
    return sb.toString()
}

fun hexToBytes(hex: String): ByteArray {
    require(hex.length % 2 == 0) { "odd-length hex" }
    val out = ByteArray(hex.length / 2)
    for (i in out.indices) {
        out[i] = ((Character.digit(hex[i * 2], 16) shl 4) or
            Character.digit(hex[i * 2 + 1], 16)).toByte()
    }
    return out
}
