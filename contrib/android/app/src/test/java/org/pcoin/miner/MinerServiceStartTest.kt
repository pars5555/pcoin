package org.pcoin.miner

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Which service start may write "mining on" over the user's own switch, and
 * what the screen may call mining.
 *
 * Android restarts the service with no intent at all, also when it was only
 * running for the wallet and the user had switched mining off.
 */
class MinerServiceStartTest {

    @Test
    fun onlyAnExplicitStartSwitchesMiningOn() {
        assertTrue(MinerService.switchesMiningOn(MinerService.ACTION_START))

        assertFalse("restart by Android", MinerService.switchesMiningOn(null))
        assertFalse(MinerService.switchesMiningOn("some.other.ACTION"))
        assertFalse(MinerService.switchesMiningOn(MinerService.ACTION_STOP))
        assertFalse(MinerService.switchesMiningOn(MinerService.ACTION_PREPARE))
        assertFalse(MinerService.switchesMiningOn(MinerService.ACTION_SET_PERCENT))
    }

    // ------------------------------------------------ what the screen says

    private fun miner(pool: Boolean = true, state: String = "", status: String = "") =
        NodeController.MinerInfo(
            mining = true, threads = 4, hashesPerSec = 0.0, blocksFound = 0, cores = 8,
            pool = pool, poolUrl = "pool.example.org:3333", poolState = state, poolStatus = status,
        )

    private fun shown(info: NodeController.MinerInfo?, gate: Gate = Gate.MINING, running: Boolean = true) =
        MinerService.shownGate(gate, running, info)

    /** Up to 0.5.0 each of the first three said "Mining", with 0 H/s and no reason. */
    @Test
    fun aPoolThatGivesNoWorkIsNotCalledMining() {
        assertEquals(
            Gate.POOL_REFUSED,
            shown(miner(state = "refused", status = "pool refused this address: closed to new miners")),
        )
        assertEquals(
            Gate.WAITING_POOL,
            shown(miner(state = "disconnected", status = "cannot connect to pool.example.org:3333")),
        )
        assertEquals(Gate.WAITING_POOL, shown(miner(state = "loggingin", status = "logging in")))
        assertEquals(Gate.MINING, shown(miner(state = "mining")))
    }

    @Test
    fun soloMiningNeedsNoPool() {
        assertEquals(Gate.MINING, shown(miner(pool = false)))
    }

    /** The pool matters only while the phone may mine and the miner is up. */
    @Test
    fun aPauseOrAStartIsShownAsSuch() {
        val refused = miner(state = "refused", status = "no")
        for (gate in Gate.values().filter { it != Gate.MINING }) {
            assertEquals(gate, shown(refused, gate = gate))
        }
        assertEquals(Gate.STARTING, shown(refused, running = false))
        assertEquals(Gate.STARTING, shown(null))
    }

    @Test
    fun theTwoPoolStatesSayThatNothingIsMined() {
        for (gate in listOf(Gate.WAITING_POOL, Gate.POOL_REFUSED)) {
            assertTrue(MinerState.Snapshot(gate = gate).gateText().startsWith("Not mining"))
        }
    }
}
