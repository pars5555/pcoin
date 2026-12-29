package org.pcoin.miner

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import javax.xml.parsers.DocumentBuilderFactory

/**
 * Pure-JVM tests for Material You Dynamic Color (Android 12+) policy,
 * SharedPreferences persistence contract, API < 31 fallback, and 60-locale
 * native string parity for PCoin Wallet (`am.pc.pcoinwallet`).
 */
class WalletAppearanceTest {

    private class InMemoryStore : WalletAppearancePolicy.Store {
        val booleans = mutableMapOf<String, Boolean>()
        val strings = mutableMapOf<String, String>()

        override fun getBoolean(key: String, defValue: Boolean): Boolean =
            booleans[key] ?: defValue

        override fun putBoolean(key: String, value: Boolean) {
            booleans[key] = value
        }

        override fun getString(key: String, defValue: String?): String? =
            strings[key] ?: defValue

        override fun putString(key: String, value: String) {
            strings[key] = value
        }
    }

    @Test
    fun dynamicColorDefaultsOffAndPersistsUnderExpectedKey() {
        val store = InMemoryStore()
        assertFalse(WalletAppearancePolicy.DEFAULT_DYNAMIC_COLOR_ENABLED)
        assertEquals("dynamic_color_enabled", WalletAppearancePolicy.KEY_DYNAMIC_COLOR_ENABLED)
        assertFalse(WalletAppearancePolicy.readDynamicColorEnabled(store))

        WalletAppearancePolicy.writeDynamicColorEnabled(store, true)
        assertEquals(true, store.booleans["dynamic_color_enabled"])
        assertTrue(WalletAppearancePolicy.readDynamicColorEnabled(store))

        WalletAppearancePolicy.writeDynamicColorEnabled(store, false)
        assertEquals(false, store.booleans["dynamic_color_enabled"])
        assertFalse(WalletAppearancePolicy.readDynamicColorEnabled(store))
    }

    @Test
    fun dynamicColorHiddenAndNeverAppliedBelowAndroid12() {
        for (sdk in listOf(24, 26, 28, 29, 30)) {
            assertFalse("API $sdk must not support dynamic color", WalletAppearancePolicy.isDynamicColorSupported(sdk))
            assertFalse("API $sdk must hide toggle", WalletAppearancePolicy.shouldShowDynamicColorToggle(sdk))
            assertFalse("API $sdk must never apply even if persisted true", WalletAppearancePolicy.shouldApplyDynamicColor(true, sdk))
            assertFalse("API $sdk off stays off", WalletAppearancePolicy.shouldApplyDynamicColor(false, sdk))
        }
    }

    @Test
    fun dynamicColorSupportedAndOptInOnAndroid12Plus() {
        for (sdk in listOf(31, 32, 33, 34, 35, 36)) {
            assertTrue("API $sdk supports dynamic color", WalletAppearancePolicy.isDynamicColorSupported(sdk))
            assertTrue("API $sdk shows toggle", WalletAppearancePolicy.shouldShowDynamicColorToggle(sdk))
            assertFalse("API $sdk defaults off when disabled", WalletAppearancePolicy.shouldApplyDynamicColor(false, sdk))
            assertTrue("API $sdk applies when opted in", WalletAppearancePolicy.shouldApplyDynamicColor(true, sdk))
        }
    }

    @Test
    fun themeModeDefaultsToSystemAndPersistsRoundTrip() {
        val store = InMemoryStore()
        assertEquals(WalletAppearancePolicy.ThemeMode.SYSTEM, WalletAppearancePolicy.readThemeMode(store))

        WalletAppearancePolicy.writeThemeMode(store, WalletAppearancePolicy.ThemeMode.DARK)
        assertEquals(WalletAppearancePolicy.ThemeMode.DARK, WalletAppearancePolicy.readThemeMode(store))

        WalletAppearancePolicy.writeThemeMode(store, WalletAppearancePolicy.ThemeMode.LIGHT)
        assertEquals(WalletAppearancePolicy.ThemeMode.LIGHT, WalletAppearancePolicy.readThemeMode(store))

        assertEquals(WalletAppearancePolicy.ThemeMode.SYSTEM, WalletAppearancePolicy.parseThemeMode(null))
        assertEquals(WalletAppearancePolicy.ThemeMode.SYSTEM, WalletAppearancePolicy.parseThemeMode("unknown"))
    }

    @Test
    fun allSixtyLocalesHaveCleanNativeDynamicColorStringsAndZeroMinerCopy() {
        val resRoot = listOf(
            File("src/wallet/res"),
            File("app/src/wallet/res"),
            File("contrib/android/app/src/wallet/res"),
        ).firstOrNull { it.isDirectory }
            ?: error("Could not locate src/wallet/res from ${File(".").absolutePath}")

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

        val requiredKeys = setOf(
            "set_appearance_header",
            "set_theme_system",
            "set_theme_light",
            "set_theme_dark",
            "set_dynamic_color_title",
            "set_dynamic_color_subtitle",
            "whats_new_0_3_6_dynamic_color",
        )
        val rtlLocales = setOf("values-ar", "values-fa", "values-iw", "values-ps", "values-ur")
        assertTrue(expectedLocales.containsAll(rtlLocales))

        val dbf = DocumentBuilderFactory.newInstance()
        val seenKeys = mutableMapOf<String, Map<String, String>>()

        for (loc in expectedLocales) {
            val f = File(resRoot, "$loc/strings.xml")
            assertTrue("Missing $loc/strings.xml", f.isFile)
            val doc = dbf.newDocumentBuilder().parse(f)
            val nodes = doc.getElementsByTagName("string")
            val map = mutableMapOf<String, String>()
            for (i in 0 until nodes.length) {
                val el = nodes.item(i)
                val name = el.attributes.getNamedItem("name").nodeValue
                val text = el.textContent ?: ""
                map[name] = text
            }
            for (key in requiredKeys) {
                val v = map[key]
                assertTrue("Missing $key in $loc", !v.isNullOrBlank())
                assertFalse("Stray '?' in $loc/$key: $v", v!!.contains('?'))
                assertFalse("Stray U+FFFD in $loc/$key: $v", v.contains('\uFFFD'))
                assertFalse("Forbidden miner copy in $loc/$key", v.lowercase().contains("stratum"))
            }
            seenKeys[loc] = map
        }

        // Verify English baseline matches exact spec text
        val en = seenKeys.getValue("values")
        assertEquals("Appearance", en["set_appearance_header"])
        assertEquals("System", en["set_theme_system"])
        assertEquals("Light", en["set_theme_light"])
        assertEquals("Dark", en["set_theme_dark"])
        assertEquals("Dynamic Color", en["set_dynamic_color_title"])
        assertEquals("Match your wallpaper colors (Android 12+)", en["set_dynamic_color_subtitle"])
    }
}
