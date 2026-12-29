package org.pcoin.miner

import android.content.Intent

/**
 * Pure-JVM routing and security policy for PCoin Wallet's Android Launcher App
 * Shortcuts (`res/xml/shortcuts.xml`, wallet flavour `am.pc.pcoinwallet` only).
 *
 * SECURITY INVARIANTS:
 *  - Every static shortcut targets [MainActivity] ONLY. [SendActivity] and
 *    [ScanActivity] remain `android:exported="false"`.
 *  - Shortcuts NEVER carry or accept destination addresses, amounts, or signing
 *    parameters from external intents.
 *  - Shortcuts NEVER bypass wallet setup, the force-update gate, [SendActivity]'s
 *    two-step Review screen, or [org.pcoin.miner.wallet.SeedGate] device
 *    PIN/biometric authentication before any transaction can be broadcast.
 */
object WalletShortcuts {

    enum class Action {
        SEND,
        RECEIVE,
        SCAN,
    }

    const val TARGET_PACKAGE = "am.pc.pcoinwallet"
    const val TARGET_CLASS = "org.pcoin.miner.MainActivity"

    const val ACTION_SEND = "am.pc.pcoinwallet.action.SHORTCUT_SEND"
    const val ACTION_RECEIVE = "am.pc.pcoinwallet.action.SHORTCUT_RECEIVE"
    const val ACTION_SCAN = "am.pc.pcoinwallet.action.SHORTCUT_SCAN"

    const val EXTRA_SHORTCUT_ACTION = "org.pcoin.miner.extra.SHORTCUT_ACTION"

    const val VALUE_SEND = "send"
    const val VALUE_RECEIVE = "receive"
    const val VALUE_SCAN = "scan"

    /**
     * Resolves a launcher shortcut intent to a typed [Action], or `null` if the
     * intent is a normal launch or carries an unrecognized action/extra.
     *
     * Matching the dedicated action string first ensures pinned shortcuts work
     * even on OEM launchers that strip intent extras.
     */
    fun resolve(intentAction: String?, extraValue: String?): Action? {
        when (intentAction?.trim()) {
            ACTION_SEND -> return Action.SEND
            ACTION_RECEIVE -> return Action.RECEIVE
            ACTION_SCAN -> return Action.SCAN
        }
        val allowExtra = intentAction.isNullOrBlank() ||
            intentAction == Intent.ACTION_VIEW ||
            intentAction == Intent.ACTION_MAIN
        if (!allowExtra) return null
        return when (extraValue?.trim()?.lowercase()) {
            VALUE_SEND -> Action.SEND
            VALUE_RECEIVE -> Action.RECEIVE
            VALUE_SCAN -> Action.SCAN
            else -> null
        }
    }

    fun resolve(intent: Intent?): Action? {
        if (intent == null) return null
        return resolve(intent.action, intent.getStringExtra(EXTRA_SHORTCUT_ACTION))
    }

    /**
     * Clears shortcut markers from [intent] once captured so configuration
     * changes, theme recreations, or Back navigation never re-dispatch the action.
     */
    fun clearFromIntent(intent: Intent?) {
        if (intent == null) return
        intent.removeExtra(EXTRA_SHORTCUT_ACTION)
        if (intent.action == ACTION_SEND ||
            intent.action == ACTION_RECEIVE ||
            intent.action == ACTION_SCAN
        ) {
            intent.action = Intent.ACTION_MAIN
        }
    }

    /**
     * Shortcuts may only dispatch once a wallet exists and the force-update
     * gate is not blocking this build.
     */
    fun shouldDispatch(hasWallet: Boolean, updateBlocked: Boolean): Boolean =
        hasWallet && !updateBlocked
}
