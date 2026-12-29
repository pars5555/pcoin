package org.pcoin.miner

import android.app.Activity
import android.content.Context
import android.content.SharedPreferences
import android.os.Build
import android.util.TypedValue
import androidx.annotation.AttrRes
import androidx.annotation.ColorRes
import androidx.appcompat.app.AppCompatDelegate
import androidx.core.content.ContextCompat
import com.google.android.material.color.DynamicColors
import com.google.android.material.color.DynamicColorsOptions

/**
 * Android runtime wiring for PCoin Wallet Appearance settings:
 *  - System / Light / Dark mode via [AppCompatDelegate.setDefaultNightMode].
 *  - Opt-in Material You Dynamic Color (default OFF, API 31+ only) via
 *    [DynamicColors.applyToActivityIfAvailable] and
 *    [DynamicColors.wrapContextIfAvailable].
 */
object WalletAppearance {

    private const val PREFS_NAME = "pcoin_miner"

    private fun sharedPrefs(context: Context): SharedPreferences =
        context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    private fun store(context: Context): WalletAppearancePolicy.Store {
        val sp = sharedPrefs(context)
        return object : WalletAppearancePolicy.Store {
            override fun getBoolean(key: String, defValue: Boolean): Boolean =
                sp.getBoolean(key, defValue)

            override fun putBoolean(key: String, value: Boolean) {
                sp.edit().putBoolean(key, value).apply()
            }

            override fun getString(key: String, defValue: String?): String? =
                sp.getString(key, defValue)

            override fun putString(key: String, value: String) {
                sp.edit().putString(key, value).apply()
            }
        }
    }

    fun isDynamicColorSupported(): Boolean =
        WalletAppearancePolicy.isDynamicColorSupported(Build.VERSION.SDK_INT)

    fun isDynamicColorEnabled(context: Context): Boolean =
        WalletAppearancePolicy.readDynamicColorEnabled(store(context))

    fun setDynamicColorEnabled(context: Context, enabled: Boolean) {
        WalletAppearancePolicy.writeDynamicColorEnabled(store(context), enabled)
    }

    fun isDynamicColorActive(context: Context): Boolean =
        WalletAppearancePolicy.shouldApplyDynamicColor(
            enabled = isDynamicColorEnabled(context),
            sdkInt = Build.VERSION.SDK_INT,
        )

    fun getThemeMode(context: Context): WalletAppearancePolicy.ThemeMode =
        WalletAppearancePolicy.readThemeMode(store(context))

    fun setThemeMode(context: Context, mode: WalletAppearancePolicy.ThemeMode) {
        WalletAppearancePolicy.writeThemeMode(store(context), mode)
        applyNightMode(mode)
    }

    fun applySavedNightMode(context: Context) {
        applyNightMode(getThemeMode(context))
    }

    fun applyNightMode(mode: WalletAppearancePolicy.ThemeMode) {
        val nightMode = when (mode) {
            WalletAppearancePolicy.ThemeMode.SYSTEM -> AppCompatDelegate.MODE_NIGHT_FOLLOW_SYSTEM
            WalletAppearancePolicy.ThemeMode.LIGHT -> AppCompatDelegate.MODE_NIGHT_NO
            WalletAppearancePolicy.ThemeMode.DARK -> AppCompatDelegate.MODE_NIGHT_YES
        }
        if (AppCompatDelegate.getDefaultNightMode() != nightMode) {
            AppCompatDelegate.setDefaultNightMode(nightMode)
        }
    }

    /**
     * Applies the Material You Dynamic Color overlay to [activity] strictly when
     * enabled AND running on Android 12+ (API 31+). Returns whether dynamic
     * color is active for this activity instance.
     */
    fun applyDynamicColorIfEnabled(activity: Activity): Boolean {
        val active = isDynamicColorActive(activity)
        if (active) {
            val options = DynamicColorsOptions.Builder()
                .setThemeOverlay(R.style.ThemeOverlay_PCoinWallet_DynamicColor)
                .build()
            DynamicColors.applyToActivityIfAvailable(activity, options)
        }
        return active
    }

    /**
     * Wraps [context] with Material You Dynamic Color strictly when enabled AND
     * running on Android 12+ (API 31+).
     */
    fun wrapContextIfEnabled(context: Context): Context {
        if (!isDynamicColorActive(context)) return context
        return DynamicColors.wrapContextIfAvailable(
            context,
            R.style.ThemeOverlay_PCoinWallet_DynamicColor,
        )
    }
}

/**
 * Resolves a wallet theme color attribute (reflecting brand palette or active
 * Material You Dynamic Color), falling back safely to [fallbackColorRes].
 */
fun Context.resolveThemeColor(@AttrRes attrRes: Int, @ColorRes fallbackColorRes: Int): Int {
    val tv = TypedValue()
    if (theme.resolveAttribute(attrRes, tv, true)) {
        if (tv.resourceId != 0) {
            return ContextCompat.getColor(this, tv.resourceId)
        }
        if (tv.type in TypedValue.TYPE_FIRST_COLOR_INT..TypedValue.TYPE_LAST_COLOR_INT) {
            return tv.data
        }
    }
    return ContextCompat.getColor(this, fallbackColorRes)
}
