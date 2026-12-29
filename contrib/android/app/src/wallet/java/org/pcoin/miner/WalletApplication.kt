package org.pcoin.miner

import android.app.Activity
import android.app.Application
import android.os.Bundle
import java.util.WeakHashMap

/**
 * Wallet-flavour Application entry point.
 *
 * Applies the user's saved Appearance theme mode on process start and wires
 * opt-in Material You Dynamic Color before every wallet activity creates its
 * views (`onActivityPreCreated`, API 29+, covering all Android 12+ devices).
 *
 * When the user toggles Dynamic Color in [SettingsActivity] and navigates back,
 * already-created back-stack activities (such as [MainActivity]) detect the
 * change on resume and cleanly recreate to reflect the updated palette.
 * [SendActivity] is deliberately excluded from automatic resume recreation so
 * an in-flight payment broadcast is never interrupted.
 */
class WalletApplication : Application() {

    private val appliedDynamicColor = WeakHashMap<Activity, Boolean>()

    override fun onCreate() {
        super.onCreate()
        WalletAppearance.applySavedNightMode(this)

        registerActivityLifecycleCallbacks(
            object : ActivityLifecycleCallbacks {
                override fun onActivityPreCreated(activity: Activity, savedInstanceState: Bundle?) {
                    val active = WalletAppearance.applyDynamicColorIfEnabled(activity)
                    appliedDynamicColor[activity] = active
                }

                override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) {
                    // Record state on API < 29 where onActivityPreCreated does not fire.
                    if (!appliedDynamicColor.containsKey(activity)) {
                        appliedDynamicColor[activity] = false
                    }
                }

                override fun onActivityStarted(activity: Activity) = Unit

                override fun onActivityResumed(activity: Activity) {
                    if (activity is SendActivity) return
                    val current = WalletAppearance.isDynamicColorActive(activity)
                    val previous = appliedDynamicColor[activity]
                    if (previous != null && previous != current) {
                        appliedDynamicColor[activity] = current
                        activity.recreate()
                    }
                }

                override fun onActivityPaused(activity: Activity) = Unit
                override fun onActivityStopped(activity: Activity) = Unit
                override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) = Unit

                override fun onActivityDestroyed(activity: Activity) {
                    appliedDynamicColor.remove(activity)
                }
            },
        )
    }
}
