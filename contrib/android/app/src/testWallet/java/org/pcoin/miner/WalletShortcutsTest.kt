package org.pcoin.miner

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.w3c.dom.Element
import java.io.File
import javax.xml.parsers.DocumentBuilderFactory

/**
 * Pure-JVM tests for PCoin Wallet's Android Launcher App Shortcuts:
 *  - Intent resolution and security invariants ([WalletShortcuts])
 *  - Static manifest registration (`android.app.shortcuts`) and non-exported
 *    Send/Scan security guarantees
 *  - `res/xml/shortcuts.xml` schema, targets, and vector drawable presence
 *  - Full 60-locale native string parity and strict Android label length bounds
 *    (`short <= 15`, `long <= 25`)
 */
class WalletShortcutsTest {

    private fun walletSrcDir(): File = listOf(
        File("src/wallet"),
        File("app/src/wallet"),
        File("contrib/android/app/src/wallet"),
    ).firstOrNull { it.isDirectory }
        ?: error("Could not locate src/wallet from ${File(".").absolutePath}")

    @Test
    fun resolveMatchesDedicatedActionsAndActionViewExtras() {
        assertEquals(
            WalletShortcuts.Action.SEND,
            WalletShortcuts.resolve(WalletShortcuts.ACTION_SEND, null),
        )
        assertEquals(
            WalletShortcuts.Action.RECEIVE,
            WalletShortcuts.resolve(WalletShortcuts.ACTION_RECEIVE, null),
        )
        assertEquals(
            WalletShortcuts.Action.SCAN,
            WalletShortcuts.resolve(WalletShortcuts.ACTION_SCAN, null),
        )

        // Fallback via ACTION_VIEW / ACTION_MAIN + extra (case-insensitive)
        assertEquals(
            WalletShortcuts.Action.SEND,
            WalletShortcuts.resolve("android.intent.action.VIEW", "send"),
        )
        assertEquals(
            WalletShortcuts.Action.RECEIVE,
            WalletShortcuts.resolve("android.intent.action.VIEW", "  RECEIVE  "),
        )
        assertEquals(
            WalletShortcuts.Action.SCAN,
            WalletShortcuts.resolve("android.intent.action.MAIN", "Scan"),
        )

        // Normal launcher start and unknown/untrusted actions resolve to null
        assertNull(WalletShortcuts.resolve("android.intent.action.MAIN", null))
        assertNull(WalletShortcuts.resolve("android.intent.action.VIEW", "unknown"))
        assertNull(WalletShortcuts.resolve("android.intent.action.SEND", "send"))
        assertNull(WalletShortcuts.resolve(null, null))
    }

    @Test
    fun dispatchPolicyRespectsWalletSetupAndForceUpdateGate() {
        assertTrue(WalletShortcuts.shouldDispatch(hasWallet = true, updateBlocked = false))
        assertFalse(WalletShortcuts.shouldDispatch(hasWallet = false, updateBlocked = false))
        assertFalse(WalletShortcuts.shouldDispatch(hasWallet = true, updateBlocked = true))
        assertFalse(WalletShortcuts.shouldDispatch(hasWallet = false, updateBlocked = true))
    }

    @Test
    fun shortcutsXmlDeclaresThreeBespokeWalletActionsTargetingMainActivityOnly() {
        val walletDir = walletSrcDir()
        val shortcutsFile = File(walletDir, "res/xml/shortcuts.xml")
        assertTrue("Missing res/xml/shortcuts.xml", shortcutsFile.isFile)

        val dbf = DocumentBuilderFactory.newInstance().apply { isNamespaceAware = true }
        val doc = dbf.newDocumentBuilder().parse(shortcutsFile)
        val shortcuts = doc.getElementsByTagName("shortcut")
        assertEquals("Expected exactly 3 static shortcuts", 3, shortcuts.length)

        val expected = listOf(
            Triple("shortcut_send", WalletShortcuts.ACTION_SEND, WalletShortcuts.Action.SEND),
            Triple("shortcut_receive", WalletShortcuts.ACTION_RECEIVE, WalletShortcuts.Action.RECEIVE),
            Triple("shortcut_scan", WalletShortcuts.ACTION_SCAN, WalletShortcuts.Action.SCAN),
        )
        val androidNs = "http://schemas.android.com/apk/res/android"

        for (i in expected.indices) {
            val (expId, expAction, expEnum) = expected[i]
            val el = shortcuts.item(i) as Element
            assertEquals(expId, el.getAttributeNS(androidNs, "shortcutId"))
            assertEquals("true", el.getAttributeNS(androidNs, "enabled"))

            val iconAttr = el.getAttributeNS(androidNs, "icon")
            assertTrue("Expected @drawable/ic_shortcut_* icon, got $iconAttr", iconAttr.startsWith("@drawable/ic_shortcut_"))
            val drawableName = iconAttr.removePrefix("@drawable/")
            val drawableFile = File(walletDir, "res/drawable/$drawableName.xml")
            assertTrue("Missing shortcut vector icon ${drawableFile.path}", drawableFile.isFile)

            assertTrue(el.getAttributeNS(androidNs, "shortcutShortLabel").startsWith("@string/shortcut_"))
            assertTrue(el.getAttributeNS(androidNs, "shortcutLongLabel").startsWith("@string/shortcut_"))

            val intents = el.getElementsByTagName("intent")
            assertEquals("Shortcut $expId must declare 1 intent", 1, intents.length)
            val intentEl = intents.item(0) as Element
            assertEquals(expAction, intentEl.getAttributeNS(androidNs, "action"))
            assertEquals(WalletShortcuts.TARGET_PACKAGE, intentEl.getAttributeNS(androidNs, "targetPackage"))
            // Security: shortcuts MUST target MainActivity, never SendActivity or ScanActivity directly.
            assertEquals(WalletShortcuts.TARGET_CLASS, intentEl.getAttributeNS(androidNs, "targetClass"))

            val extras = intentEl.getElementsByTagName("extra")
            assertEquals("Shortcut $expId must declare shortcut extra", 1, extras.length)
            val extraEl = extras.item(0) as Element
            assertEquals(WalletShortcuts.EXTRA_SHORTCUT_ACTION, extraEl.getAttributeNS(androidNs, "name"))
            val extraVal = extraEl.getAttributeNS(androidNs, "value")
            assertEquals(expEnum, WalletShortcuts.resolve(expAction, extraVal))
            assertEquals(expEnum, WalletShortcuts.resolve("android.intent.action.VIEW", extraVal))
        }
    }

    @Test
    fun walletManifestAttachesShortcutsToLauncherAndKeepsSendAndScanPrivate() {
        val walletDir = walletSrcDir()
        val manifestFile = File(walletDir, "AndroidManifest.xml")
        assertTrue("Missing wallet AndroidManifest.xml", manifestFile.isFile)

        val dbf = DocumentBuilderFactory.newInstance().apply { isNamespaceAware = true }
        val doc = dbf.newDocumentBuilder().parse(manifestFile)
        val androidNs = "http://schemas.android.com/apk/res/android"
        val activities = doc.getElementsByTagName("activity")

        var foundShortcutsMeta = false
        var sendExported: String? = null
        var scanExported: String? = null

        for (i in 0 until activities.length) {
            val act = activities.item(i) as Element
            val name = act.getAttributeNS(androidNs, "name")
            when (name) {
                ".MainActivity" -> {
                    val metas = act.getElementsByTagName("meta-data")
                    for (m in 0 until metas.length) {
                        val meta = metas.item(m) as Element
                        if (meta.getAttributeNS(androidNs, "name") == "android.app.shortcuts" &&
                            meta.getAttributeNS(androidNs, "resource") == "@xml/shortcuts"
                        ) {
                            foundShortcutsMeta = true
                        }
                    }
                }
                ".SendActivity" -> sendExported = act.getAttributeNS(androidNs, "exported")
                ".ScanActivity" -> scanExported = act.getAttributeNS(androidNs, "exported")
            }
        }

        assertTrue("MainActivity must declare android.app.shortcuts -> @xml/shortcuts", foundShortcutsMeta)
        assertEquals("SendActivity MUST remain exported=false", "false", sendExported)
        assertEquals("ScanActivity MUST remain exported=false", "false", scanExported)
    }

    @Test
    fun allSixtyLocalesHaveCleanNativeShortcutStringsWithinLengthLimits() {
        val resRoot = File(walletSrcDir(), "res")
        val expectedLocales = listOf(
            "values", "values-am", "values-ar", "values-az", "values-b+fil",
            "values-b+zh+Hans", "values-b+zh+Hant", "values-bg", "values-bn", "values-cs",
            "values-de", "values-el", "values-es", "values-fa", "values-fi",
            "values-fr", "values-gu", "values-ha", "values-hi", "values-hr",
            "values-hu", "values-hy", "values-in", "values-it", "values-iw",
            "values-ja", "values-kk", "values-km", "values-ko", "values-lt",
            "values-mk", "values-ml", "values-mr", "values-ms", "values-my",
            "values-ne", "values-nl", "values-om", "values-or", "values-pl",
            "values-ps", "values-pt-rBR", "values-ro", "values-ru", "values-rw",
            "values-si", "values-sk", "values-sl", "values-sr", "values-sv",
            "values-sw", "values-ta", "values-te", "values-tg", "values-th",
            "values-tr", "values-uk", "values-ur", "values-uz", "values-vi",
        )
        assertEquals(60, expectedLocales.size)

        val shortKeys = listOf(
            "shortcut_send_short",
            "shortcut_receive_short",
            "shortcut_scan_short",
        )
        val longKeys = listOf(
            "shortcut_send_long",
            "shortcut_receive_long",
            "shortcut_scan_long",
        )
        val allKeys = shortKeys + longKeys + listOf("shortcut_disabled")

        val dbf = DocumentBuilderFactory.newInstance()
        val seen = mutableMapOf<String, Map<String, String>>()

        for (loc in expectedLocales) {
            val f = File(resRoot, "$loc/strings.xml")
            assertTrue("Missing $loc/strings.xml", f.isFile)
            val doc = dbf.newDocumentBuilder().parse(f)
            val nodes = doc.getElementsByTagName("string")
            val map = mutableMapOf<String, String>()
            for (i in 0 until nodes.length) {
                val el = nodes.item(i)
                val name = el.attributes.getNamedItem("name").nodeValue
                map[name] = el.textContent ?: ""
            }
            for (key in allKeys) {
                val v = map[key]
                assertNotNull("Missing $key in $loc", v)
                assertTrue("Blank $key in $loc", !v.isNullOrBlank())
                assertFalse("Stray '?' in $loc/$key: $v", v!!.contains('?'))
                assertFalse("Stray U+FFFD in $loc/$key: $v", v.contains('\uFFFD'))
                assertFalse("Forbidden miner copy in $loc/$key", v.lowercase().contains("stratum"))
            }
            for (key in shortKeys) {
                val v = map.getValue(key)
                assertTrue(
                    "$loc/$key exceeds 15 chars (${v.length}): '$v'",
                    v.length <= 15,
                )
            }
            for (key in longKeys) {
                val v = map.getValue(key)
                assertTrue(
                    "$loc/$key exceeds 25 chars (${v.length}): '$v'",
                    v.length <= 25,
                )
            }
            seen[loc] = map
        }

        val en = seen.getValue("values")
        assertEquals("Send PCoin", en["shortcut_send_short"])
        assertEquals("Send PCoin", en["shortcut_send_long"])
        assertEquals("Receive / QR", en["shortcut_receive_short"])
        assertEquals("Receive Address & QR", en["shortcut_receive_long"])
        assertEquals("Scan QR", en["shortcut_scan_short"])
        assertEquals("Scan QR to Pay", en["shortcut_scan_long"])
    }
}
