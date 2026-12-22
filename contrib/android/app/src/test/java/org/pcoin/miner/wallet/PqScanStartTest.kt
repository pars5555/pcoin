package org.pcoin.miner.wallet

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import org.pcoin.miner.RpcClient.PqV2Deployment

/**
 * From which block a wallet looks for coins when it gets its pc1z keys.
 *
 * Another device with the same phrase may already have received some, and an
 * import as of "now" would never show them.
 */
class PqScanStartTest {

    @Test
    fun anActiveNetworkIsScannedFromTheFirstBlockThatCanHoldCoins() {
        // 23,900, not 24,000: a reward mined there can only be spent after the
        // activation, so miners may be paid to a pc1z address from there on.
        val d = PqV2Deployment(active = true, height = 24_000, tipHeight = 60_000)
        assertEquals(23_900L, DescriptorInstaller.pqScanStart(d))
        // Active as soon as the NEXT block follows the new rules.
        assertEquals(23_899L, DescriptorInstaller.pqScanStart(d.copy(tipHeight = 23_999)))
    }

    @Test
    fun nothingIsScannedBeforeTheActivation() {
        assertNull(
            DescriptorInstaller.pqScanStart(
                PqV2Deployment(active = false, height = 24_000, tipHeight = 22_190)
            )
        )
    }

    @Test
    fun aHeightTheNodeDidNotGiveMeansTheWholeChain() {
        assertEquals(
            0L,
            DescriptorInstaller.pqScanStart(PqV2Deployment(active = true, height = -1, tipHeight = 60_000)),
        )
        // Regtest activates at block 1.
        assertEquals(
            0L,
            DescriptorInstaller.pqScanStart(PqV2Deployment(active = true, height = 1, tipHeight = 60_000)),
        )
    }
}
