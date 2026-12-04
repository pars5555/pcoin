package org.pcoin.miner

import org.pcoin.miner.wallet.Bech32

/**
 * What a scanned QR code might contain, and what to do with it.
 *
 * PURE. No Android imports, so every rule below runs on a plain JVM under test.
 * The camera and the decoder live in ScanActivity; this file decides what the
 * decoded TEXT means.
 *
 * FORMS ACCEPTED
 *   pc1q... / pc1z...             a bare SegWit v0 or PQ v2 address
 *   tpc1z... / pcrt1z...          testnet/regtest PQ v2 addresses
 *   pcoin:pc1z...                 a URI, which is what other wallets tend to
 *   pcoin:pc1z...?amount=1.5      with an amount, BIP21 style
 *   PC1Q... / PC1Z...             upper case, because QR encoders switch to
 *                                 alphanumeric mode for it -- see below
 *
 * UPPER CASE IS NOT A CURIOSITY, IT IS THE COMMON CASE. QR's alphanumeric mode
 * covers digits and CAPITALS only, and it is far denser than byte mode, so
 * encoders routinely upper-case a bech32/bech32m address to shrink the code.
 * BIP173/BIP350 allow all-lower or all-upper and forbid mixed case.
 */
object PaymentUri {

    /**
     * [amountSat] is null when the code did not name an amount, or named one
     * this app could not read. Null means "not stated", never zero: the send
     * screen leaves the field empty and the person types what they mean to pay.
     * Inventing a number here would be inventing a payment.
     */
    data class Target(val address: String, val amountSat: Long?)

    /** Schemes seen in the wild for this chain. Compared case-insensitively. */
    private val SCHEMES = listOf("pcoin:", "pcn:", "bitcoin:")

    /** PCoin Bech32/Bech32m prefixes (HRP + separator). */
    private val PCOIN_BECH32_PREFIXES = listOf("pc1", "tpc1", "pcrt1")

    /** Foreign-chain Bech32/Bech32m prefixes explicitly rejected at URI parse time. */
    private val FOREIGN_BECH32_PREFIXES = listOf("bc1", "tb1", "bcrt1")

    /** Below this, it is not an address, it is a stray string. */
    private const val MIN_ADDRESS = 20

    fun parse(raw: String?): Target? {
        var s = raw?.trim().orEmpty()
        if (s.isEmpty()) return null

        // Strip a scheme if there is one. Everything after it, up to '?', is
        // the address.
        for (scheme in SCHEMES) {
            if (s.regionMatches(0, scheme, 0, scheme.length, ignoreCase = true)) {
                s = s.substring(scheme.length)
                break
            }
        }
        // Some encoders write pcoin://addr. An empty authority is not a host.
        while (s.startsWith("/")) s = s.substring(1)

        val query = s.substringAfter('?', "")
        val rawAddr = s.substringBefore('?').trim()
        if (rawAddr.length < MIN_ADDRESS) return null
        // An address is letters and digits, nothing else. Both formats this
        // chain uses are alphanumeric -- bech32/bech32m pc1... and base58 P...
        if (rawAddr.any { c -> c !in 'a'..'z' && c !in 'A'..'Z' && c !in '0'..'9' }) return null

        val address = validateAndNormalise(rawAddr) ?: return null
        return Target(address, amountFrom(query))
    }

    /**
     * Validate and normalise a Bech32/Bech32m SegWit address (accepting PCoin
     * v0 `pc1q…`/`tpc1q…`/`pcrt1q…` and PQ v2 `pc1z…`/`tpc1z…`/`pcrt1z…`,
     * rejecting bad checksums, mixed case, wrong HRP, Taproot `pc1p…`, and
     * future witness versions). Legacy Base58 addresses are left case-intact
     * for node-side validation.
     */
    private fun validateAndNormalise(a: String): String? {
        if (startsWithAnyPrefix(a, PCOIN_BECH32_PREFIXES)) {
            if (!Bech32.isPcoinSegwitAddress(a, Bech32.PCOIN_HRPS, allowTaproot = false)) {
                return null
            }
            return a.lowercase()
        }
        if (startsWithAnyPrefix(a, FOREIGN_BECH32_PREFIXES)) return null
        // Catch any other valid SegWit address carrying a non-PCoin HRP.
        val otherSegwit = Bech32.decodeSegwit(a)
        if (otherSegwit != null && otherSegwit.hrp !in Bech32.PCOIN_HRPS) return null
        return a
    }

    private fun startsWithAnyPrefix(s: String, prefixes: List<String>): Boolean =
        prefixes.any { p -> s.regionMatches(0, p, 0, p.length, ignoreCase = true) }

    /**
     * The amount, if the code states one readably.
     *
     * Anything unreadable yields null rather than an error, and that is the
     * deliberate direction: an unparsable amount must not stop the address from
     * reaching the field, because the address is the part that is hard to type
     * and easy to get wrong. The consequence of null is an empty amount box,
     * which the person fills in themselves and then reviews -- a visible gap,
     * not a silent wrong number.
     */
    private fun amountFrom(query: String): Long? {
        if (query.isEmpty()) return null
        for (part in query.split('&')) {
            val key = part.substringBefore('=')
            if (!key.equals("amount", ignoreCase = true)) continue
            val value = part.substringAfter('=', "")
            return when (val p = Amounts.parse(value)) {
                is Amounts.Parsed.Ok -> p.sat
                is Amounts.Parsed.Bad -> null
            }
        }
        return null
    }
}
