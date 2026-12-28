package org.pcoin.miner

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.view.View
import android.widget.Button
import android.widget.TextView
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import com.google.android.play.core.appupdate.AppUpdateManager
import com.google.android.play.core.appupdate.AppUpdateManagerFactory
import com.google.android.play.core.appupdate.AppUpdateOptions
import com.google.android.play.core.install.model.AppUpdateType
import com.google.android.play.core.install.model.UpdateAvailability
import org.pcoin.miner.wallet.SeedStore

/**
 * Full-screen, non-dismissible "Update Required" gate shown when the central
 * `oonak.ai` version gate reports `force_update == true`, when `min_version_code`
 * exceeds [BuildConfig.VERSION_CODE], or when a backend returns HTTP 426.
 *
 * Launches Google Play In-App Updates in [AppUpdateType.IMMEDIATE] mode whenever
 * Google Play reports an update available or already in progress. If the user
 * cancels the Play flow or Play In-App Updates are unavailable (e.g. sideloaded
 * build or device without Play), this screen stays locked in front of the app
 * with an "Update on Google Play" button.
 *
 * REAL-MONEY SAFETY: Because PCoin Wallet is a non-custodial wallet holding
 * user keys on-device, if a seed exists we keep a read-only "View recovery
 * phrase" link (hardware Keystore + device-lock gated via [BackupActivity]) so
 * no user can ever be permanently locked out of backing up their own funds.
 */
class UpdateRequiredActivity : AppCompatActivity() {

    private lateinit var appUpdateManager: AppUpdateManager
    private lateinit var bodyView: TextView
    private lateinit var statusView: TextView
    private lateinit var versionView: TextView
    private lateinit var updateButton: Button
    private lateinit var backupButton: Button

    private var autoPromptAttempted = false
    private var debugPreviewForce = false

    private val immediateUpdateLauncher = registerForActivityResult(
        ActivityResultContracts.StartIntentSenderForResult(),
    ) { result ->
        if (result.resultCode != Activity.RESULT_OK) {
            statusView.setText(R.string.update_required_cancelled)
            statusView.visibility = View.VISIBLE
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_update_required)
        padForSystemBars()

        debugPreviewForce = BuildConfig.DEBUG &&
            intent?.getBooleanExtra(AppUpdateGate.EXTRA_DEBUG_PREVIEW_FORCE, false) == true

        appUpdateManager = AppUpdateManagerFactory.create(this)

        bodyView = findViewById(R.id.update_body)
        statusView = findViewById(R.id.update_status)
        versionView = findViewById(R.id.update_version)
        updateButton = findViewById(R.id.update_play_button)
        backupButton = findViewById(R.id.update_backup_button)

        versionView.text = getString(
            R.string.wallet_version,
            BuildConfig.VERSION_NAME,
            BuildConfig.VERSION_CODE,
        )

        renderCopy()

        // Non-dismissible: consume system back presses (Android 16 predictive-back safe).
        onBackPressedDispatcher.addCallback(
            this,
            object : OnBackPressedCallback(true) {
                override fun handleOnBackPressed() {
                    statusView.setText(R.string.update_required_cancelled)
                    statusView.visibility = View.VISIBLE
                }
            },
        )

        updateButton.setOnClickListener { onUpdateClicked() }

        if (SeedStore(this).exists()) {
            backupButton.visibility = View.VISIBLE
            backupButton.setOnClickListener {
                startActivity(Intent(this, BackupActivity::class.java))
            }
        } else {
            backupButton.visibility = View.GONE
        }
    }

    override fun onNewIntent(intent: Intent?) {
        super.onNewIntent(intent)
        setIntent(intent)
        if (BuildConfig.DEBUG && intent?.getBooleanExtra(AppUpdateGate.EXTRA_DEBUG_PREVIEW_FORCE, false) == true) {
            debugPreviewForce = true
        }
        renderCopy()
    }

    override fun onResume() {
        super.onResume()
        renderCopy()

        // 1. Resume in-progress Play IMMEDIATE update, or start it automatically once.
        tryPlayImmediateUpdate(userInitiated = false)

        // 2. Re-check the hub so lifting a force-update unlocks cleanly (unless in debug preview).
        if (!debugPreviewForce) {
            AppUpdateGate.recheckFromBlocker(this) { decision ->
                if (!decision.blocked && !isFinishing && !isDestroyed) {
                    finish()
                } else {
                    renderCopy()
                }
            }
        }
    }

    private fun renderCopy() {
        val custom = AppUpdateGate.blockMessage(this)
        bodyView.text = if (custom.isNotBlank()) {
            custom
        } else {
            getString(R.string.update_required_body)
        }
    }

    private fun onUpdateClicked() {
        tryPlayImmediateUpdate(userInitiated = true)
    }

    private fun tryPlayImmediateUpdate(userInitiated: Boolean) {
        try {
            appUpdateManager.appUpdateInfo
                .addOnSuccessListener { info ->
                    if (isFinishing || isDestroyed) return@addOnSuccessListener
                    val availability = info.updateAvailability()
                    val immediateAllowed = info.isUpdateTypeAllowed(AppUpdateType.IMMEDIATE)
                    val shouldStart = when {
                        availability == UpdateAvailability.DEVELOPER_TRIGGERED_UPDATE_IN_PROGRESS -> true
                        availability == UpdateAvailability.UPDATE_AVAILABLE && immediateAllowed &&
                            (userInitiated || !autoPromptAttempted) -> {
                            autoPromptAttempted = true
                            true
                        }
                        else -> false
                    }
                    if (shouldStart) {
                        val started = try {
                            appUpdateManager.startUpdateFlowForResult(
                                info,
                                immediateUpdateLauncher,
                                AppUpdateOptions.newBuilder(AppUpdateType.IMMEDIATE).build(),
                            )
                        } catch (_: Throwable) {
                            false
                        }
                        if (!started && userInitiated) {
                            AppUpdateGate.openGooglePlay(this)
                        }
                    } else if (userInitiated) {
                        AppUpdateGate.openGooglePlay(this)
                    }
                }
                .addOnFailureListener {
                    if (userInitiated && !isFinishing && !isDestroyed) {
                        AppUpdateGate.openGooglePlay(this)
                    }
                }
        } catch (_: Throwable) {
            if (userInitiated) {
                AppUpdateGate.openGooglePlay(this)
            }
        }
    }
}
