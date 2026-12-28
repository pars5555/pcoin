package org.pcoin.miner

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Pure-JVM tests for [AppUpdatePolicy] using real payload shapes returned by
 * `https://oonak.ai/api/app-version`.
 */
class AppUpdatePolicyTest {

    private val liveOkBody = """
        {"ok":true,"app":"pcoinwallet","name":"PCoin Wallet","android_pkg":"am.pc.pcoinwallet",
         "platform":"android","policy":"enabled","mode":"none","force_update":false,
         "min_version_code":0,"latest_version_code":30,"latest_version":"0.3.5",
         "store_url":"https://play.google.com/store/apps/details?id=am.pc.pcoinwallet",
         "android_store_url":"https://play.google.com/store/apps/details?id=am.pc.pcoinwallet",
         "message":"","preview_force":false}
    """.trimIndent()

    private val previewForceBody = """
        {"ok":true,"app":"pcoinwallet","platform":"android","mode":"force","force_update":true,
         "min_version_code":0,"latest_version_code":30,
         "store_url":"https://play.google.com/store/apps/details?id=am.pc.pcoinwallet",
         "message":"Please update to continue.","preview_force":true}
    """.trimIndent()

    private val raisedFloorBody = """
        {"ok":true,"app":"pcoinwallet","platform":"android","mode":"force","force_update":true,
         "min_version_code":31,"latest_version_code":31,
         "store_url":"https://play.google.com/store/apps/details?id=am.pc.pcoinwallet",
         "message":"Critical security update required."}
    """.trimIndent()

    @Test
    fun buildsExpectedUrlAndHeaders() {
        assertEquals(
            "https://oonak.ai/api/app-version?app=pcoinwallet&platform=android&vc=30&v=0.3.5",
            AppUpdatePolicy.buildCheckUrl(30, "0.3.5"),
        )
        assertEquals(
            "https://oonak.ai/api/app-version?app=pcoinwallet&platform=android&vc=30&v=0.3.5&preview_force=1",
            AppUpdatePolicy.buildCheckUrl(30, "0.3.5", previewForce = true),
        )
        val headers = AppUpdatePolicy.buildRequestHeaders(30, "0.3.5")
        assertEquals("Oonak-PCoinWallet/1.0", headers["User-Agent"])
        assertEquals("android", headers["X-App-Platform"])
        assertEquals("0.3.5", headers["X-App-Version"])
        assertEquals("30", headers["X-App-Build"])
    }

    @Test
    fun allowsAppWhenServerSaysNotForcedAndFloorIsZero() {
        val d = AppUpdatePolicy.evaluateHttpResponse(
            httpStatus = 200,
            body = liveOkBody,
            installedVersionCode = 30,
            cached = AppUpdatePolicy.CachedState(),
        )
        assertFalse(d.blocked)
        assertEquals(0, d.newCachedMinVersionCode)
        assertTrue(d.persistCache)
        assertTrue(d.fromNetwork)
    }

    @Test
    fun blocksOnPreviewForceWithoutRaisingPersistedFloor() {
        val d = AppUpdatePolicy.evaluateHttpResponse(
            httpStatus = 200,
            body = previewForceBody,
            installedVersionCode = 30,
            cached = AppUpdatePolicy.CachedState(),
        )
        assertTrue(d.blocked)
        assertEquals(0, d.newCachedMinVersionCode)
        assertEquals("Please update to continue.", d.message)
    }

    @Test
    fun raisedFloorBlocksAndSurvivesOfflineAirplaneMode() {
        val online = AppUpdatePolicy.evaluateHttpResponse(
            httpStatus = 200,
            body = raisedFloorBody,
            installedVersionCode = 30,
            cached = AppUpdatePolicy.CachedState(),
        )
        assertTrue(online.blocked)
        assertEquals(31, online.newCachedMinVersionCode)
        assertTrue(online.persistCache)

        val persisted = AppUpdatePolicy.CachedState(
            minVersionCode = online.newCachedMinVersionCode,
            storeUrl = online.storeUrl,
            message = online.message,
        )
        // Turning on Airplane Mode (httpStatus = 0) MUST NOT bypass an already-received block.
        val offline = AppUpdatePolicy.evaluateHttpResponse(
            httpStatus = 0,
            body = null,
            installedVersionCode = 30,
            cached = persisted,
        )
        assertTrue(offline.blocked)
        assertEquals(31, offline.newCachedMinVersionCode)
        assertFalse(offline.persistCache)
        assertFalse(offline.fromNetwork)
        assertEquals("Critical security update required.", offline.message)

        // Once upgraded to vc 31, the old cached floor no longer blocks.
        val afterUpgrade = AppUpdatePolicy.evaluateHttpResponse(
            httpStatus = 0,
            body = null,
            installedVersionCode = 31,
            cached = persisted,
        )
        assertFalse(afterUpgrade.blocked)

        // If the server later lowers min_version_code back to 0, the block clears cleanly.
        val lifted = AppUpdatePolicy.evaluateHttpResponse(
            httpStatus = 200,
            body = liveOkBody,
            installedVersionCode = 30,
            cached = persisted,
        )
        assertFalse(lifted.blocked)
        assertEquals(0, lifted.newCachedMinVersionCode)
        assertTrue(lifted.persistCache)
    }

    @Test
    fun failsOpenOfflineWhenNoBlockCached() {
        val d = AppUpdatePolicy.evaluateHttpResponse(
            httpStatus = 0,
            body = null,
            installedVersionCode = 30,
            cached = AppUpdatePolicy.CachedState(),
        )
        assertFalse(d.blocked)
        assertFalse(d.persistCache)

        val err500 = AppUpdatePolicy.evaluateHttpResponse(
            httpStatus = 502,
            body = "<html>Bad Gateway</html>",
            installedVersionCode = 30,
            cached = AppUpdatePolicy.CachedState(),
        )
        assertFalse(err500.blocked)
        assertFalse(err500.persistCache)
    }

    @Test
    fun http426AlwaysBlocksAndNeverWeakensCachedFloor() {
        val d = AppUpdatePolicy.evaluateHttpResponse(
            httpStatus = 426,
            body = """{"error":"update_required","min_version_code":32,"message":"Upgrade required"}""",
            installedVersionCode = 30,
            cached = AppUpdatePolicy.CachedState(minVersionCode = 31),
        )
        assertTrue(d.blocked)
        assertEquals(32, d.newCachedMinVersionCode)
        assertEquals("Upgrade required", d.message)
        assertTrue(d.persistCache)

        val bare426 = AppUpdatePolicy.evaluateHttpResponse(
            httpStatus = 426,
            body = null,
            installedVersionCode = 30,
            cached = AppUpdatePolicy.CachedState(minVersionCode = 31),
        )
        assertTrue(bare426.blocked)
        assertEquals(31, bare426.newCachedMinVersionCode)
    }

    @Test
    fun rejectsUnsafeStoreUrls() {
        assertEquals(
            AppUpdatePolicy.DEFAULT_STORE_URL,
            AppUpdatePolicy.sanitizeStoreUrl("javascript:alert(1)"),
        )
        assertEquals(
            AppUpdatePolicy.DEFAULT_STORE_URL,
            AppUpdatePolicy.sanitizeStoreUrl("http://evil.example/apk"),
        )
        assertEquals(
            "market://details?id=am.pc.pcoinwallet",
            AppUpdatePolicy.sanitizeStoreUrl("market://details?id=am.pc.pcoinwallet"),
        )
    }

    @Test
    fun throttlesNormalChecksToTenMinutesButNeverWhenBlocked() {
        assertTrue(AppUpdatePolicy.isThrottleElapsed(1_000L, 0L, currentlyBlocked = false))
        assertFalse(AppUpdatePolicy.isThrottleElapsed(60_000L, 1_000L, currentlyBlocked = false))
        assertTrue(AppUpdatePolicy.isThrottleElapsed(601_000L, 1_000L, currentlyBlocked = false))
        assertTrue(AppUpdatePolicy.isThrottleElapsed(2_000L, 1_000L, currentlyBlocked = true))
    }
}
