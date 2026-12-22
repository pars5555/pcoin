package org.pcoin.miner

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** What the node says about the pool, and what may be shown of the pool's own words. */
class PoolTalkTest {

    private fun work(state: String, status: String) = PoolTalk.work(pool = true, state = state, status = status)

    @Test
    fun workFlowsOnlyWhenTheNodeSaysSoTwice() {
        assertEquals(PoolTalk.Work.FLOWING, work("mining", ""))
        // A state this app does not know, or none at all, is not "working".
        assertEquals(PoolTalk.Work.WAITING, work("", ""))
        assertEquals(PoolTalk.Work.WAITING, work("somethingnew", ""))
        assertEquals(PoolTalk.Work.WAITING, work("mining", "the pool sent a job this node cannot use"))
        assertEquals(PoolTalk.Work.WAITING, work("connecting", "connecting to pool.example.org:3333"))
        assertEquals(PoolTalk.Work.WAITING, work("disconnected", "cannot resolve pool.example.org"))
    }

    @Test
    fun aRefusalIsARefusalAlsoWithoutWords() {
        assertEquals(PoolTalk.Work.REFUSED, work("refused", "pool refused this address: closed"))
        assertEquals(PoolTalk.Work.REFUSED, work("refused", ""))
    }

    @Test
    fun withoutAPoolThereIsNothingToWaitFor() {
        assertEquals(PoolTalk.Work.FLOWING, PoolTalk.work(pool = false, state = "", status = ""))
    }

    @Test
    fun ordinaryWordsAreShownAsTheyAre() {
        val said = "pool refused this address: this pool takes no new miners, see https://pc.am/mining/#pools"
        assertEquals(said, PoolTalk.words(said))
        assertEquals("für Neue geschlossen", PoolTalk.words("  für Neue geschlossen "))
        assertEquals("", PoolTalk.words(""))
    }

    /** They come from somebody else's server and are shown in a notification. */
    @Test
    fun theWordsStayOneShortLineOfPlainText() {
        // A line break, a colour code, a right-to-left override, a zero-width
        // space, Unicode's own line breaks, a picture.
        for (bad in listOf("\n", "\r", "\u001b", "\u202e", "\u200b", "\u2028", "\u2029", "\ud83d\ude00")) {
            val shown = PoolTalk.words("a${bad}b")
            assertEquals("a" + " ".repeat(bad.length) + "b", shown)
        }
        val long = PoolTalk.words("x".repeat(5000))
        assertEquals(203, long.length)
        assertTrue(long.endsWith("x..."))
        assertEquals(200, PoolTalk.words("y".repeat(200)).length)
    }
}
