package org.pcoin.miner

import org.pcoin.miner.wallet.Bech32

/**
 * The address book: names this phone has given to addresses it pays.
 *
 * PURE. No Android imports, deliberately, so every rule below runs on a plain
 * JVM under test. Storage is [AddressBookStore]; the screens are
 * AddressBookActivity and the compose step of SendActivity.
 *
 * WHAT A NAME IS, AND WHAT IT IS NOT.
 * A name is a note this phone keeps to itself. It is not a claim about who
 * controls an address, nothing signs it, and nothing can check it -- there is
 * no identity layer on this chain, and `verifymessage` cannot even handle a
 * bech32 address in this fork (common/signmessage.cpp rejects anything that is
 * not P2PKH). Two rules follow, and both are enforced at every call site:
 *
 *   1. A name NEVER replaces an address on screen. It is shown next to one.
 *      A book entry whose address was mistyped when it was saved would
 *      otherwise be a permanent, confident label over the wrong destination.
 *   2. The book NEVER decides where money goes. Tapping an entry fills in a
 *      field; the node still validates and canonicalises that string in
 *      prepareSend, and the review step still shows what was actually built.
 *
 * MATCHING IS BY A NORMALISED KEY, NOT BY THE STRING.
 * BIP173 says a bech32 address is valid written all-lower or all-upper, and is
 * INVALID in mixed case. The node reports every address in lower case, but a
 * person can type or paste one in upper case, and a book that keyed on the raw
 * string would then hold two entries for one address and fail to recognise the
 * address it had just saved. [key] folds case for bech32 only. Base58 is left
 * exactly as written, because base58 IS case-sensitive and folding it would
 * merge two genuinely different addresses.
 *
 * RENAMING DOES NOT REWRITE THE PAST.
 * Nothing stores a name against a transaction. History looks the name up live,
 * by address, every time it draws -- so renaming an entry changes every screen
 * at once and can never leave one screen disagreeing with another. This is also
 * why removing an entry is safe: it takes away a label, never a record.
 */
object AddressBook {

    /**
     * The stored format this build writes. Bump it only alongside a change to
     * what [AddressBookStore] encodes.
     */
    const val FORMAT_VERSION = 1

    /**
     * Can this build read a book stamped with version [v]?
     *
     * ANYTHING AT OR BELOW THE CURRENT VERSION IS READABLE, and that asymmetry
     * is the whole point. A strict `v == FORMAT_VERSION` looks tidier and is a
     * trap: the day someone bumps the constant to add a field, every user's
     * existing book fails to decode on the FIRST LAUNCH AFTER AN UPDATE and
     * their saved names silently vanish. An update must never cost the user
     * their address book -- only an uninstall may, because that takes
     * app-private storage with it and nothing can be done about that.
     *
     * A NEWER version is refused rather than guessed at. That is a downgrade,
     * where a blob written by a later build contains fields this one does not
     * understand; decoding it partially and then writing it back would discard
     * whatever it did not recognise. Refusing sends it down the
     * preserve-and-empty path instead, so the newer book survives untouched.
     *
     * 0 and negative are not versions at all -- they are what `optInt` returns
     * for a blob with no version field, i.e. corruption.
     */
    fun canRead(v: Int): Boolean = v in 1..FORMAT_VERSION

    /** Long enough for "Exchange deposit (main)", short enough to fit a row. */
    const val MAX_NAME = 32

    /**
     * A ceiling, because the whole book is one SharedPreferences value that is
     * written with commit() on the UI thread. 200 entries is far past any real
     * use and still a blob measured in tens of kilobytes.
     */
    const val MAX_ENTRIES = 200

    /**
     * Shortest string the UI will treat as "an address someone has finished
     * typing". Only used to decide whether to say "not in your address book" --
     * never to accept or reject anything. PCoin bech32 addresses are 42
     * characters; base58 are 26..35.
     */
    const val LOOKS_LIKE_ADDRESS = 20

    /** PCoin Bech32/Bech32m human-readable parts plus separator (`pc1`, `tpc1`, `pcrt1`). */
    private val BECH32_PREFIXES = listOf("pc1", "tpc1", "pcrt1")

    /** Foreign-chain Bech32/Bech32m prefixes rejected by [isValidSegwitAddress]. */
    private val ALL_BECH32_PREFIXES = listOf("pc1", "tpc1", "pcrt1", "bc1", "tb1", "bcrt1")

    /** True when [address] starts with a known Bech32/Bech32m prefix (case-insensitive). */
    fun looksLikeBech32(address: String): Boolean {
        val a = address.trim()
        return ALL_BECH32_PREFIXES.any { p -> a.regionMatches(0, p, 0, p.length, ignoreCase = true) }
    }

    /**
     * Validates a Bech32/Bech32m PCoin SegWit address: accepts valid v0 (`pc1q…`)
     * and PQ v2 (`pc1z…` / `tpc1z…` / `pcrt1z…`), rejecting bad checksums, mixed
     * case, wrong HRP, Taproot (`pc1p…`), and future witness versions (v3..v16).
     */
    fun isValidSegwitAddress(
        address: String,
        allowedHrps: Set<String> = Bech32.PCOIN_HRPS,
    ): Boolean = PoolAddress.isValidPayoutAddress(address, allowedHrps)

    data class Entry(
        /**
         * As the node spells it whenever the node has had a chance to: an entry
         * saved after a send stores `Prepared.destination`, which came back
         * from validateaddress. An entry typed by hand stores what was typed.
         */
        val address: String,
        val name: String,
        val addedAtMs: Long,
        /** 0 when it has never been paid since it was named. */
        val lastUsedAtMs: Long,
    ) {
        val key: String get() = AddressBook.key(address)

        /**
         * What the list sorts on: most recently touched first, where being
         * added counts as a touch. A name saved thirty seconds ago is the one
         * most likely to be wanted next, and it would otherwise sink below
         * every older entry that had ever been paid.
         */
        val recencyMs: Long get() = maxOf(lastUsedAtMs, addedAtMs)
    }

    enum class NameProblem { EMPTY, TOO_LONG, DUPLICATE, BOOK_FULL }

    /**
     * The identity of an address for lookup purposes.
     *
     * `lowercase()` with no argument is Locale.ROOT in Kotlin, and that is
     * load-bearing rather than incidental: the Turkish locale maps 'I' to 'ı',
     * so a locale-sensitive fold would produce a key on a Turkish phone that
     * matches nothing and silently loses every saved name.
     *
     * A mixed-case string is left alone. It cannot be a valid bech32 address,
     * so folding it could only ever make an invalid address collide with a
     * valid one and inherit its name.
     */
    fun key(address: String): String {
        val a = address.trim()
        if (BECH32_PREFIXES.none { p -> a.regionMatches(0, p, 0, p.length, ignoreCase = true) }) {
            return a
        }
        val hasUpper = a.any { it in 'A'..'Z' }
        val hasLower = a.any { it in 'a'..'z' }
        return if (hasUpper && hasLower) a else a.lowercase()
    }

    /**
     * A name as it will be stored: no control characters, no runs of spaces, no
     * leading or trailing space.
     *
     * Newlines matter more than they look. A name goes into a one-line row and
     * into `history_party_to`, so an embedded newline would push the address
     * out of view -- which is exactly the thing rule 1 above exists to stop.
     */
    fun cleanName(raw: String?): String {
        val collapsed = StringBuilder()
        var pendingSpace = false
        for (ch in raw.orEmpty()) {
            val c = if (ch.isISOControl() || ch == ' ') ' ' else ch
            if (c == ' ') {
                if (collapsed.isNotEmpty()) pendingSpace = true
            } else {
                if (pendingSpace) collapsed.append(' ')
                pendingSpace = false
                collapsed.append(c)
            }
        }
        return collapsed.toString()
    }

    /**
     * Why this name cannot be stored, or null when it can.
     *
     * [replacing] is the key of the entry being renamed, so an entry keeping
     * its own name is not a duplicate of itself.
     *
     * Duplicate names are refused rather than allowed with a warning. The book
     * exists so that a name identifies a destination; two entries called
     * "market" in a tappable list is the one failure mode that turns the
     * feature into a way to pay the wrong address confidently.
     */
    fun nameProblem(
        raw: String?,
        entries: List<Entry>,
        replacing: String? = null,
    ): NameProblem? {
        val name = cleanName(raw)
        if (name.isEmpty()) return NameProblem.EMPTY
        if (name.length > MAX_NAME) return NameProblem.TOO_LONG
        if (entries.any { it.key != replacing && it.name.equals(name, ignoreCase = true) }) {
            return NameProblem.DUPLICATE
        }
        // The ceiling applies when this operation ADDS an entry. That is NOT the
        // same question as `replacing == null`, and gating on nullness left the
        // cap dead everywhere it mattered: AddressBookActivity passes the typed
        // address's own key on every path, including a brand-new address, so the
        // only caller that could ever hit the limit was the post-send save. Ask
        // the question that decides it instead -- is there already an entry
        // under this key? A null `replacing` matches nothing, so the add path
        // still counts as an add.
        if (entries.none { it.key == replacing } && entries.size >= MAX_ENTRIES) {
            return NameProblem.BOOK_FULL
        }
        return null
    }

    fun find(entries: List<Entry>, address: String?): Entry? {
        val a = address?.trim().orEmpty()
        if (a.isEmpty()) return null
        val k = key(a)
        return entries.firstOrNull { it.key == k }
    }

    /**
     * The name for an address, or null when there isn't one.
     *
     * null, never "". "I have no name for this" is a different fact from "its
     * name is empty", and a caller that renders an empty string draws a blank
     * label where it meant to draw nothing -- the §7.1 rule about unknown
     * states, applied to a much smaller thing than money.
     */
    fun labelFor(entries: List<Entry>, address: String?): String? = find(entries, address)?.name

    /**
     * Add or rename. Returns a new list; the caller stores it.
     *
     * An existing entry keeps its `addedAtMs` and `lastUsedAtMs` -- renaming is
     * not a new relationship with the address, and losing the usage record
     * would push a frequently-paid entry to the bottom of the list every time
     * its name was corrected.
     *
     * The ADDRESS of an existing entry is overwritten with the incoming
     * spelling, because they share a key and the incoming one is the more
     * likely to have come from the node: saving after a send passes
     * `Prepared.destination`, and that is validateaddress's own re-encoding.
     */
    fun upsert(entries: List<Entry>, address: String, name: String, nowMs: Long): List<Entry> {
        val clean = cleanName(name)
        val k = key(address)
        val existing = entries.firstOrNull { it.key == k }
        val entry = Entry(
            address = address.trim(),
            name = clean,
            addedAtMs = existing?.addedAtMs ?: nowMs,
            lastUsedAtMs = existing?.lastUsedAtMs ?: 0L,
        )
        return if (existing == null) entries + entry
        else entries.map { if (it.key == k) entry else it }
    }

    fun remove(entries: List<Entry>, address: String): List<Entry> {
        val k = key(address)
        return entries.filterNot { it.key == k }
    }

    /**
     * Record that this address was just paid, for ordering only.
     *
     * Deliberately does NOT create an entry for an unknown address. A send to
     * an address nobody has named must not put a nameless row in the book; it
     * appears under "recently sent" instead, which is drawn from the wallet's
     * own history and needs nothing stored here.
     */
    fun touch(entries: List<Entry>, address: String, nowMs: Long): List<Entry> {
        val k = key(address)
        if (entries.none { it.key == k }) return entries
        return entries.map { if (it.key == k) it.copy(lastUsedAtMs = nowMs) else it }
    }

    /** Most recently touched first, then alphabetically. */
    fun ordered(entries: List<Entry>): List<Entry> =
        entries.sortedWith(
            compareByDescending<Entry> { it.recencyMs }
                .thenBy { it.name.lowercase() }
        )

    /** What an import did: the resulting book, plus counts for the user. */
    data class ImportResult(
        val merged: List<Entry>,
        val added: Int,
        /** Address already in the book — the existing entry was kept as-is. */
        val alreadyKnown: Int,
        /** Name clash or the MAX_ENTRIES cap — the imported entry was NOT added. */
        val skipped: Int,
    )

    /**
     * Merge an exported book into the current one. THE CURRENT BOOK ALWAYS
     * WINS: an import must never rename, move or reorder what the user has
     * now — it is a way to get names back, not a way to overwrite them.
     *
     * An imported entry is added only when its address is unknown AND its
     * name collides with nothing (current or already merged, case-insensitive
     * like [nameProblem]) AND the book is under [MAX_ENTRIES]. A name clash is
     * skipped rather than suffixed, because two entries with one name is the
     * confident-wrong-payment failure the book must never contain — and an
     * auto-renamed "market (2)" is a label the user never chose.
     */
    fun merge(current: List<Entry>, imported: List<Entry>): ImportResult {
        val out = current.toMutableList()
        val keys = current.map { it.key }.toHashSet()
        val names = current.map { it.name.lowercase() }.toHashSet()
        var added = 0
        var known = 0
        var skipped = 0
        for (e in imported) {
            val name = cleanName(e.name)
            val addr = e.address.trim()
            if (addr.isEmpty() || addr.any { it.isWhitespace() } ||
                name.isEmpty() || name.length > MAX_NAME
            ) {
                skipped++
                continue
            }
            if (!keys.add(e.key)) { known++; continue }
            if (!names.add(name.lowercase()) || out.size >= MAX_ENTRIES) {
                keys.remove(e.key)
                skipped++
                continue
            }
            out.add(e.copy(address = addr, name = name))
            added++
        }
        return ImportResult(out, added, known, skipped)
    }

    /**
     * Addresses this wallet has paid that have no name yet, newest first.
     *
     * Drawn from wallet history rather than from anything stored, which is why
     * it is honest with no bookkeeping at all: it is a view of what the node
     * says happened, minus what the book already covers.
     *
     * Only SENT entries. A receive or a coinbase carries YOUR OWN address in
     * that field (see HistoryActivity.party), so including them would offer to
     * name your own wallet as though it were a counterparty.
     */
    fun unnamedRecipients(
        history: List<ForwardEngine.HistoryEntry>,
        entries: List<Entry>,
        limit: Int = 20,
    ): List<String> {
        val known = entries.map { it.key }.toHashSet()
        val seen = HashSet<String>()
        val out = ArrayList<String>()
        for (h in history) {
            if (h.kind != ForwardEngine.HistoryEntry.Kind.SENT) continue
            // A send to several destinations reports a blank address. There is
            // no single counterparty to name, so there is nothing to offer.
            val a = h.address.trim()
            if (a.isEmpty()) continue
            val k = key(a)
            if (k in known || !seen.add(k)) continue
            out.add(a)
            if (out.size >= limit) break
        }
        return out
    }
}
