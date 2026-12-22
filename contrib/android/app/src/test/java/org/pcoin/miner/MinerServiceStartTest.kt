package org.pcoin.miner

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Which service start may write "mining on" over the user's own switch.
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
}
