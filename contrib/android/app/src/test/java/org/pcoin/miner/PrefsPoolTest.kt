package org.pcoin.miner

import android.content.Context
import android.content.ContextWrapper
import android.content.SharedPreferences
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Which pool a phone mines for when nobody has chosen one.
 *
 * Runs the real [Prefs] over a map. Up to 0.5.0 the default was pool.pc.am and
 * was not written down, so an update can only tell from the payout address
 * whether a phone has been mining there.
 */
class PrefsPoolTest {

    private class Store(val values: MutableMap<String, Any?>) : SharedPreferences {
        override fun getAll(): MutableMap<String, *> = values
        override fun getString(key: String, def: String?) = if (key in values) values[key] as String? else def
        override fun getStringSet(key: String, def: MutableSet<String>?) = def
        override fun getInt(key: String, def: Int) = values[key] as Int? ?: def
        override fun getLong(key: String, def: Long) = values[key] as Long? ?: def
        override fun getFloat(key: String, def: Float) = values[key] as Float? ?: def
        override fun getBoolean(key: String, def: Boolean) = values[key] as Boolean? ?: def
        override fun contains(key: String) = key in values
        override fun registerOnSharedPreferenceChangeListener(l: SharedPreferences.OnSharedPreferenceChangeListener?) = Unit
        override fun unregisterOnSharedPreferenceChangeListener(l: SharedPreferences.OnSharedPreferenceChangeListener?) = Unit

        override fun edit(): SharedPreferences.Editor = object : SharedPreferences.Editor {
            private val changes = mutableMapOf<String, Any?>()
            private fun put(key: String, value: Any?) = apply { changes[key] = value }
            override fun putString(key: String, value: String?) = put(key, value)
            override fun putStringSet(key: String, value: MutableSet<String>?) = put(key, value)
            override fun putInt(key: String, value: Int) = put(key, value)
            override fun putLong(key: String, value: Long) = put(key, value)
            override fun putFloat(key: String, value: Float) = put(key, value)
            override fun putBoolean(key: String, value: Boolean) = put(key, value)
            override fun remove(key: String) = put(key, null)
            override fun clear() = apply { values.clear() }
            override fun commit(): Boolean {
                // As on a phone: a null removes the key.
                for ((k, v) in changes) if (v == null) values.remove(k) else values[k] = v
                return true
            }
            override fun apply() { commit() }
        }
    }

    private class Phone(vararg saved: Pair<String, Any?>) : ContextWrapper(null) {
        val values = mutableMapOf(*saved)
        private val store = Store(values)
        override fun getApplicationContext(): Context = this
        override fun getSharedPreferences(name: String?, mode: Int): SharedPreferences = store
        fun prefs() = Prefs(this)
    }

    private val first = "pc1qfirst"
    private val second = "pc1qsecond"

    @Test
    fun aPhoneThatMinedBeforeTheUpdateStaysWhereItIs() {
        val phone = Phone("payout_address" to first)
        assertEquals(PoolAddress.PCOIN_POOL, phone.prefs().poolUrl())
        assertFalse("reading must not write", "pool_url" in phone.values)

        // Restoring the same wallet stores the same address again.
        phone.prefs().payoutAddress = first
        assertEquals(PoolAddress.PCOIN_POOL, phone.prefs().poolUrl())
    }

    @Test
    fun aNewInstallStartsAtTheNewDefault() {
        val phone = Phone()
        assertEquals(Prefs.DEFAULT_POOL, phone.prefs().poolUrl())

        phone.prefs().payoutAddress = first
        assertEquals(Prefs.DEFAULT_POOL, phone.prefs().poolUrl())
        // Written down, so that a later default does not move it.
        assertEquals(Prefs.DEFAULT_POOL, phone.values["pool_url"])
    }

    /** The old default knows this phone by its address only. A new one is new to it. */
    @Test
    fun aNewAddressOnAnOldInstallStartsAtTheNewDefault() {
        val phone = Phone("payout_address" to first)
        phone.prefs().payoutAddress = second
        assertEquals(second, phone.prefs().payoutAddress)
        assertEquals(Prefs.DEFAULT_POOL, phone.prefs().poolUrl())
    }

    @Test
    fun whatTheOwnerChoseStays() {
        for (chosen in listOf("", PoolAddress.PCOIN_POOL, PoolAddress.RABID_POOL, "pool.example.org:3333")) {
            val phone = Phone()
            phone.prefs().setPoolUrl(chosen)
            phone.prefs().payoutAddress = first
            phone.prefs().payoutAddress = second
            assertEquals(chosen, phone.prefs().poolUrl())
        }
    }

    @Test
    fun clearingTheAddressChoosesNoPool() {
        val phone = Phone("payout_address" to first)
        phone.prefs().payoutAddress = null
        assertTrue("pool_url" !in phone.values)
        phone.prefs().payoutAddress = " "
        assertTrue("pool_url" !in phone.values)
    }
}
