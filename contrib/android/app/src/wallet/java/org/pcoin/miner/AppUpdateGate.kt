package org.pcoin.miner

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.appcompat.app.AppCompatActivity
import com.google.android.play.core.appupdate.AppUpdateManagerFactory
import com.google.android.play.core.appupdate.AppUpdateOptions
import com.google.android.play.core.install.model.AppUpdateType
import com.google.android.play.core.install.model.UpdateAvailability
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.URL
import java.nio.charset.StandardCharsets
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.concurrent.thread

/**
 * Wallet-only force-update gate combining:
 *  1. Central `https://oonak.ai/api/app-version` check (<= 4s timeout,
 *     throttled to ~10m when not blocked, fail-open offline except for the
 *     locally cached `min_version_code` so Airplane Mode cannot bypass an
 *     already-received block).
 *  2. Global HTTP 426 Upgrade Required handling ([handleHttp426]).
 *  3. Google Play In-App Updates in [AppUpdateType.IMMEDIATE] mode, with
 *     `DEVELOPER_TRIGGERED_UPDATE_IN_PROGRESS` resumption in [onActivityResumed]
 *     and a non-dismissible [UpdateRequiredActivity] fallback.
 *
 * Scoped strictly to the `wallet` flavour (`am.pc.pcoinwallet`); never touches
 * the bundled local full node (`127.0.0.1` JSON-RPC) or the sideloaded `miner`.
 */
object AppUpdateGate {

    private const val PREFS_NAME = "pcoin_update_gate"
    private const val KEY_MIN_VERSION_CODE = "min_version_code"
    private const val KEY_STORE_URL = "store_url"
    private const val KEY_MESSAGE = "message"

    const val EXTRA_DEBUG_PREVIEW_FORCE = "debug_preview_force"
    private const val REQUEST_CODE_RESUME_IMMEDIATE = 9444

    private val mainHandler = Handler(Looper.getMainLooper())
    private val inFlight = AtomicBoolean(false)

    @Volatile
    private var lastCheckElapsedMs: Long = 0L

    @Volatile
    private var sessionForced: Boolean = false

    @Volatile
    private var sessionStoreUrl: String = AppUpdatePolicy.DEFAULT_STORE_URL

    @Volatile
    private var sessionMessage: String = ""

    private fun prefs(context: Context) =
        context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    fun readCached(context: Context): AppUpdatePolicy.CachedState {
        val sp = prefs(context)
        return AppUpdatePolicy.CachedState(
            minVersionCode = sp.getInt(KEY_MIN_VERSION_CODE, 0).coerceAtLeast(0),
            storeUrl = AppUpdatePolicy.sanitizeStoreUrl(sp.getString(KEY_STORE_URL, null)),
            message = sp.getString(KEY_MESSAGE, "")?.trim().orEmpty(),
        )
    }

    fun isCachedBlocked(context: Context): Boolean =
        readCached(context).minVersionCode > BuildConfig.VERSION_CODE

    fun isBlocked(context: Context): Boolean =
        sessionForced || isCachedBlocked(context)

    fun storeUrl(context: Context): String {
        val cached = readCached(context).storeUrl
        return if (sessionStoreUrl.isNotBlank()) sessionStoreUrl else cached
    }

    fun blockMessage(context: Context): String {
        val cached = readCached(context).message
        return if (sessionMessage.isNotBlank()) sessionMessage else cached
    }

    @Suppress("ApplySharedPref")
    private fun applyDecision(context: Context, decision: AppUpdatePolicy.Decision) {
        sessionForced = decision.blocked
        sessionStoreUrl = decision.storeUrl
        sessionMessage = decision.message
        if (decision.persistCache) {
            val edit = prefs(context).edit()
                .putInt(KEY_MIN_VERSION_CODE, decision.newCachedMinVersionCode)
                .putString(KEY_STORE_URL, decision.storeUrl)
                .putString(KEY_MESSAGE, decision.message)
            // commit() when actively raising the floor so an immediate kill or
            // Airplane Mode toggle cannot bypass the block.
            if (decision.newCachedMinVersionCode > BuildConfig.VERSION_CODE) {
                edit.commit()
            } else {
                edit.apply()
            }
        }
    }

    /**
     * Global handler for any backend HTTP 426 Upgrade Required response.
     * Triggers the exact same non-dismissible update blocker as the hub check.
     */
    fun handleHttp426(context: Context, responseBody: String?) {
        val decision = AppUpdatePolicy.evaluateHttpResponse(
            httpStatus = 426,
            body = responseBody,
            installedVersionCode = BuildConfig.VERSION_CODE,
            cached = readCached(context),
        )
        applyDecision(context, decision)
        if (decision.blocked) {
            mainHandler.post { showBlocker(context) }
        }
    }

    /**
     * Call from wallet activities' `onResume()` (MainActivity, SendActivity,
     * SignRequestActivity). Never blocks [UpdateRequiredActivity] or the
     * read-only [BackupActivity] recovery-phrase viewer.
     */
    fun onActivityResumed(activity: AppCompatActivity, debugPreviewForce: Boolean = false) {
        if (activity is UpdateRequiredActivity || activity is BackupActivity) return

        // 1. Always resume an in-progress Google Play IMMEDIATE update if one exists.
        resumeImmediateUpdateIfInProgress(activity)

        val preview = BuildConfig.DEBUG && debugPreviewForce
        val currentlyBlocked = isBlocked(activity)

        // 2. If already known to be blocked (including persisted offline cache),
        //    present the non-dismissible blocker immediately.
        if (currentlyBlocked) {
            showBlocker(activity, debugPreviewForce = preview)
            return
        }

        // 3. Throttled background hub check (~10m when not blocked, immediate on launch).
        val now = SystemClock.elapsedRealtime()
        if (!preview && !AppUpdatePolicy.isThrottleElapsed(now, lastCheckElapsedMs, currentlyBlocked = false)) {
            return
        }

        checkInBackground(activity, previewForce = preview) { decision ->
            if (decision.blocked && !activity.isFinishing && !activity.isDestroyed) {
                showBlocker(activity, debugPreviewForce = preview)
            }
        }
    }

    /**
     * Re-checks the central hub while [UpdateRequiredActivity] is displayed so
     * lifting the force-update flag on the hub unlocks the wallet cleanly.
     */
    fun recheckFromBlocker(
        activity: AppCompatActivity,
        previewForce: Boolean = false,
        onDecision: (AppUpdatePolicy.Decision) -> Unit,
    ) {
        checkInBackground(activity, previewForce = BuildConfig.DEBUG && previewForce, onResult = onDecision)
    }

    private fun checkInBackground(
        context: Context,
        previewForce: Boolean,
        onResult: (AppUpdatePolicy.Decision) -> Unit,
    ) {
        if (!inFlight.compareAndSet(false, true)) return
        val appCtx = context.applicationContext
        val cached = readCached(appCtx)
        thread(name = "pcoin-update-gate", isDaemon = true) {
            try {
                val (status, body) = fetchVersionPolicy(previewForce = previewForce)
                val decision = AppUpdatePolicy.evaluateHttpResponse(
                    httpStatus = status,
                    body = body,
                    installedVersionCode = BuildConfig.VERSION_CODE,
                    cached = cached,
                )
                if (decision.fromNetwork && !previewForce) {
                    lastCheckElapsedMs = SystemClock.elapsedRealtime()
                }
                applyDecision(appCtx, decision)
                mainHandler.post { onResult(decision) }
            } catch (_: Throwable) {
                val fallback = AppUpdatePolicy.evaluateHttpResponse(
                    httpStatus = 0,
                    body = null,
                    installedVersionCode = BuildConfig.VERSION_CODE,
                    cached = cached,
                )
                mainHandler.post { onResult(fallback) }
            } finally {
                inFlight.set(false)
            }
        }
    }

    private fun fetchVersionPolicy(previewForce: Boolean): Pair<Int, String?> {
        val urlStr = AppUpdatePolicy.buildCheckUrl(
            versionCode = BuildConfig.VERSION_CODE,
            versionName = BuildConfig.VERSION_NAME,
            previewForce = previewForce,
        )
        val headers = AppUpdatePolicy.buildRequestHeaders(
            versionCode = BuildConfig.VERSION_CODE,
            versionName = BuildConfig.VERSION_NAME,
        )
        var conn: HttpURLConnection? = null
        return try {
            conn = (URL(urlStr).openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = AppUpdatePolicy.NETWORK_TIMEOUT_MS
                readTimeout = AppUpdatePolicy.NETWORK_TIMEOUT_MS
                useCaches = false
                instanceFollowRedirects = true
                for ((k, v) in headers) {
                    setRequestProperty(k, v)
                }
            }
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val body = stream?.use { input ->
                BufferedReader(InputStreamReader(input, StandardCharsets.UTF_8)).use { it.readText() }
            }
            code to body
        } catch (_: Throwable) {
            0 to null
        } finally {
            conn?.disconnect()
        }
    }

    private fun resumeImmediateUpdateIfInProgress(activity: Activity) {
        try {
            val manager = AppUpdateManagerFactory.create(activity)
            manager.appUpdateInfo.addOnSuccessListener { info ->
                if (info.updateAvailability() == UpdateAvailability.DEVELOPER_TRIGGERED_UPDATE_IN_PROGRESS &&
                    !activity.isFinishing && !activity.isDestroyed
                ) {
                    try {
                        @Suppress("DEPRECATION")
                        manager.startUpdateFlowForResult(
                            info,
                            activity,
                            AppUpdateOptions.newBuilder(AppUpdateType.IMMEDIATE).build(),
                            REQUEST_CODE_RESUME_IMMEDIATE,
                        )
                    } catch (_: Throwable) {
                        // Fall back to UpdateRequiredActivity if blocked.
                    }
                }
            }
        } catch (_: Throwable) {
            // Play Store not installed / unavailable on this device: ignore cleanly.
        }
    }

    fun showBlocker(context: Context, debugPreviewForce: Boolean = false) {
        val intent = Intent(context, UpdateRequiredActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP)
            if (context !is Activity) {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            if (BuildConfig.DEBUG && debugPreviewForce) {
                putExtra(EXTRA_DEBUG_PREVIEW_FORCE, true)
            }
        }
        context.startActivity(intent)
    }

    /**
     * Opens PCoin Wallet in the Google Play app (`market://details?id=...`),
     * falling back to the HTTPS [storeUrl] in the browser if Play is absent.
     */
    fun openGooglePlay(context: Context) {
        val marketIntent = Intent(
            Intent.ACTION_VIEW,
            Uri.parse(AppUpdatePolicy.marketUriForPackage(context.packageName)),
        ).apply {
            if (context !is Activity) addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        try {
            context.startActivity(marketIntent)
            return
        } catch (_: ActivityNotFoundException) {
            // Fall through to HTTPS store URL.
        }
        val webIntent = Intent(Intent.ACTION_VIEW, Uri.parse(storeUrl(context))).apply {
            if (context !is Activity) addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        try {
            context.startActivity(webIntent)
        } catch (_: ActivityNotFoundException) {
            // No browser or Play app installed; remain on the blocker screen.
        }
    }
}
