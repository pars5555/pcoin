package org.pcoin.miner

/**
 * What the pool is really giving this phone.
 *
 * The node says `"mining": true` as soon as its threads exist, also while the
 * pool refuses this address or cannot be reached. Then nothing is computed and
 * nobody is paid, and up to 0.5.0 the screen showed exactly that as "Mining"
 * with 0 H/s and no reason, for as long as it stayed so.
 *
 * PURE. No Android imports, so it runs on a plain JVM under test (PoolTalkTest).
 */
object PoolTalk {

    enum class Work {
        /** The pool has given this phone work, or no pool is involved. */
        FLOWING,

        /** Not connected, connecting, or logged in and still without work. */
        WAITING,

        /** The pool answered and said no. The node asks again after a while. */
        REFUSED,
    }

    /**
     * [state] and [status] are getcpuminerinfo's `poolstate` and `poolstatus`.
     * The node clears the status only when the pool has given it work.
     */
    fun work(pool: Boolean, state: String, status: String): Work = when {
        !pool -> Work.FLOWING
        state == "refused" -> Work.REFUSED
        state == "mining" && status.isBlank() -> Work.FLOWING
        else -> Work.WAITING
    }

    /**
     * The pool's own words, cut to one short line of plain text: they come from
     * somebody else's server, and they end up in a notification.
     */
    fun words(status: String): String {
        val sb = StringBuilder()
        for (c in status) {
            if (sb.length >= MAX_WORDS) {
                sb.append("...")
                break
            }
            val plain = !c.isISOControl() && !c.isSurrogate() && c.category != CharCategory.FORMAT &&
                c.category != CharCategory.LINE_SEPARATOR && c.category != CharCategory.PARAGRAPH_SEPARATOR
            sb.append(if (plain) c else ' ')
        }
        return sb.toString().trim()
    }

    private const val MAX_WORDS = 200
}
