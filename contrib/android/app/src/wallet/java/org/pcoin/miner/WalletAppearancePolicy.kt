package org.pcoin.miner

/**
 * Pure-JVM policy for PCoin Wallet Appearance settings (theme mode + opt-in
 * Material You Dynamic Color on Android 12+).
 *
 * Kept free of Android framework imports so unit tests can verify default-OFF
 * behavior, persistence keys, and API < 31 fallback directly on the JVM.
 */
object WalletAppearancePolicy {

    /** Android 12 (`Build.VERSION_CODES.S`). */
    const val MIN_DYNAMIC_COLOR_API = 31

    /** SharedPreferences key for opt-in Material You Dynamic Color. */
    const val KEY_DYNAMIC_COLOR_ENABLED = "dynamic_color_enabled"

    /** Strictly opt-in: brand palette is always the default. */
    const val DEFAULT_DYNAMIC_COLOR_ENABLED = false

    /** SharedPreferences key for light/dark/system theme choice. */
    const val KEY_THEME_MODE = "appearance_theme_mode"

    enum class ThemeMode(val prefValue: String) {
        SYSTEM("system"),
        LIGHT("light"),
        DARK("dark"),
    }

    /** True only on Android 12+ (API 31+). */
    fun isDynamicColorSupported(sdkInt: Int): Boolean = sdkInt >= MIN_DYNAMIC_COLOR_API

    /** Whether the Dynamic Color switch should be shown in Settings -> Appearance. */
    fun shouldShowDynamicColorToggle(sdkInt: Int): Boolean = isDynamicColorSupported(sdkInt)

    /**
     * Whether Material You Dynamic Color should actually be applied for the
     * given persisted flag and device SDK level. Always returns `false` on
     * Android 11 and below regardless of stored value.
     */
    fun shouldApplyDynamicColor(enabled: Boolean, sdkInt: Int): Boolean =
        enabled && isDynamicColorSupported(sdkInt)

    /** Parse a stored theme mode string safely, falling back to [ThemeMode.SYSTEM]. */
    fun parseThemeMode(raw: String?): ThemeMode = when (raw?.trim()?.lowercase()) {
        ThemeMode.LIGHT.prefValue -> ThemeMode.LIGHT
        ThemeMode.DARK.prefValue -> ThemeMode.DARK
        else -> ThemeMode.SYSTEM
    }

    /**
     * Simple key-value storage abstraction so persistence tests can verify
     * default `false` and round-trip behavior without requiring Android runtime.
     */
    interface Store {
        fun getBoolean(key: String, defValue: Boolean): Boolean
        fun putBoolean(key: String, value: Boolean)
        fun getString(key: String, defValue: String?): String?
        fun putString(key: String, value: String)
    }

    fun readDynamicColorEnabled(store: Store): Boolean =
        store.getBoolean(KEY_DYNAMIC_COLOR_ENABLED, DEFAULT_DYNAMIC_COLOR_ENABLED)

    fun writeDynamicColorEnabled(store: Store, enabled: Boolean) {
        store.putBoolean(KEY_DYNAMIC_COLOR_ENABLED, enabled)
    }

    fun readThemeMode(store: Store): ThemeMode =
        parseThemeMode(store.getString(KEY_THEME_MODE, ThemeMode.SYSTEM.prefValue))

    fun writeThemeMode(store: Store, mode: ThemeMode) {
        store.putString(KEY_THEME_MODE, mode.prefValue)
    }
}
