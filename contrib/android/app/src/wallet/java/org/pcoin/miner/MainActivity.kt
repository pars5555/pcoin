package org.pcoin.miner

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.provider.Settings
import android.view.View
import android.view.accessibility.AccessibilityEvent
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import org.json.JSONArray
import org.pcoin.miner.wallet.Bech32
import org.pcoin.miner.wallet.DescriptorInstaller
import org.pcoin.miner.wallet.PcoinDerivation
import org.pcoin.miner.wallet.Redact
import org.pcoin.miner.wallet.SeedGate
import org.pcoin.miner.wallet.SeedStore
import org.pcoin.miner.wallet.SlhDsa
import java.io.IOException
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.concurrent.thread
import kotlin.math.roundToInt
import kotlin.math.roundToLong

/**
 * The PCoin Wallet home screen.
 *
 * WHY THIS IS A SEPARATE FILE RATHER THAN A FLAVOUR LAYOUT.
 * The miner's MainActivity binds 44 view ids, all declared only in
 * main/res/layout/activity_main.xml. A flavour layout REPLACES that file rather
 * than merging into it, so a wallet layout omitting the mining ids deletes them
 * from this variant's R class and shared code that names them stops compiling.
 * So each flavour supplies its own MainActivity under the same fully-qualified
 * name -- which src/main requires anyway, because MinerService and
 * ForwardEngine both hold Intent(ctx, MainActivity::class.java).
 *
 * WHAT THIS SCREEN WILL NOT DO.
 *  * It never renders an unread value as a number. A balance nobody has managed
 *    to read is an em dash, not 0.00000000. The Snapshot uses -1.0 for exactly
 *    this and the whole screen keys off it.
 *  * It never turns blocks into a time. Spacing on this chain is not constant,
 *    so "spendable in about 40 more blocks" is honest and "in about 8 hours" is
 *    a guess wearing a number's clothes.
 *  * It never shows Snapshot.gateText(). decideGate tests !userWantsMining
 *    before it tests syncing, and wantsMining() is `BuildConfig.MINING && ...`,
 *    so in this build the gate is permanently "Paused: switched off" -- which
 *    would tell someone with a healthy, syncing wallet that they switched it
 *    off, next to no switch. The status line is derived from the chain numbers
 *    instead.
 */
class MainActivity : AppCompatActivity() {

    private lateinit var prefs: Prefs
    private lateinit var seedStore: SeedStore
    private lateinit var gate: SeedGate
    private val ui = Handler(Looper.getMainLooper())

    private lateinit var walletScroll: ScrollView
    private lateinit var nodeDot: View
    private lateinit var nodeStatus: TextView
    private lateinit var appVersion: TextView
    private lateinit var balanceAmount: TextView
    private lateinit var balanceNote: TextView
    private lateinit var balanceCheckedAt: TextView
    private lateinit var refreshButton: Button
    private lateinit var sendButton: Button
    private lateinit var historyButton: Button
    private lateinit var addressesButton: Button
    private lateinit var receiveCard: LinearLayout
    private lateinit var backupTitle: TextView
    private lateinit var backupBody: TextView
    private lateinit var receiveModeRow: LinearLayout
    private lateinit var receiveModePq: Button
    private lateinit var receiveModeClassic: Button
    private lateinit var receiveQr: QrView
    private lateinit var receiveAddress: TextView
    private lateinit var copyButton: Button
    private lateinit var shareButton: Button
    private lateinit var pqCard: LinearLayout
    private lateinit var pqTitle: TextView
    private lateinit var pqBody: TextView
    private lateinit var pqStatus: TextView
    private lateinit var pqActionButton: Button
    private lateinit var backupCard: LinearLayout
    private lateinit var backupButton: Button
    private lateinit var warnBanner: LinearLayout
    private lateinit var warnBannerText: TextView
    private lateinit var settingsBadge: View
    private lateinit var chainLine: TextView

    /** Post-quantum (SegWit v2) node and wallet state; fails closed pre-activation. */
    private var pqV2Active = false
    private var pqV2Installed = false
    private var pqAddress: String? = null
    private var hasClassicConfirmedFunds = false
    /** Used only when [pqV2Active] and [pqAddress] != null; pre-activation always shows pc1q. */
    private var receivePqSelected = true
    private var pqBusy = false
    private var pqProbedWhileCaughtUp = false
    private val pqProbeRunning = AtomicBoolean(false)
    private val pqScanRunning = AtomicBoolean(false)

    /** When a balance was last actually READ, not when the screen last drew. */
    private var lastGoodReadAtMs = 0L

    /** True from the moment Refresh is pressed until a newer reading lands. */
    private var refreshing = false
    private var refreshStartedAtMs = 0L

    /**
     * The node's read timestamp at the moment Refresh was pressed.
     *
     * Refresh succeeds when the service publishes a STRICTLY NEWER one, i.e.
     * when the node has actually answered again. Comparing balances instead
     * cannot work: the overwhelmingly common case is a correct refresh that
     * returns the same number.
     */
    private var readAtRefreshStart = 0L

    /** True while balanceCheckedAt is showing a refresh failure that must stand. */
    private var showingFailure = false

    /** Pending launcher shortcut captured in onCreate/onNewIntent, dispatched on resume. */
    private var pendingShortcut: WalletShortcuts.Action? = null

    private val tick = object : Runnable {
        override fun run() {
            render(MinerState.snapshot)
            ui.postDelayed(this, REFRESH_MS)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        prefs = Prefs(this)

        // If a previously received force-update floor blocks this build, present
        // the blocker immediately (even offline / before setup).
        if (AppUpdateGate.isCachedBlocked(this)) {
            AppUpdateGate.showBlocker(this)
            if (prefs.payoutAddress == null) {
                finish()
                return
            }
        }

        // A wallet with no wallet is a setup problem, not a home screen.
        if (prefs.payoutAddress == null) {
            startActivity(SetupActivity.intent(this))
            finish()
            return
        }

        setContentView(R.layout.activity_wallet)
        padForSystemBars()

        seedStore = SeedStore(this)
        gate = SeedGate(this)
        pqAddress = prefs.pqAddress

        walletScroll = findViewById(R.id.wallet_scroll)
        nodeDot = findViewById(R.id.node_dot)
        nodeStatus = findViewById(R.id.node_status)
        appVersion = findViewById(R.id.app_version)
        balanceAmount = findViewById(R.id.balance_amount)
        balanceNote = findViewById(R.id.balance_note)
        balanceCheckedAt = findViewById(R.id.balance_checked_at)
        refreshButton = findViewById(R.id.refresh_button)
        sendButton = findViewById(R.id.send_button)
        historyButton = findViewById(R.id.history_button)
        addressesButton = findViewById(R.id.addresses_button)
        receiveCard = findViewById(R.id.receive_card)
        receiveModeRow = findViewById(R.id.receive_mode_row)
        receiveModePq = findViewById(R.id.receive_mode_pq)
        receiveModeClassic = findViewById(R.id.receive_mode_classic)
        receiveAddress = findViewById(R.id.receive_address)
        copyButton = findViewById(R.id.copy_button)
        shareButton = findViewById(R.id.share_button)
        pqCard = findViewById(R.id.pq_card)
        pqTitle = findViewById(R.id.pq_title)
        pqBody = findViewById(R.id.pq_body)
        pqStatus = findViewById(R.id.pq_status)
        pqActionButton = findViewById(R.id.pq_action_button)
        backupCard = findViewById(R.id.backup_card)
        backupButton = findViewById(R.id.backup_button)
        warnBanner = findViewById(R.id.warn_banner)
        warnBannerText = findViewById(R.id.warn_banner_text)
        settingsBadge = findViewById(R.id.settings_badge)
        backupTitle = findViewById(R.id.backup_title)
        backupBody = findViewById(R.id.backup_body)
        receiveQr = findViewById(R.id.receive_qr)
        chainLine = findViewById(R.id.chain_line)

        balanceAmount.text = getString(R.string.wallet_amount_unknown)
        balanceCheckedAt.text = getString(R.string.wallet_checked_never)

        // Set once: it is compiled into the APK and cannot change while this
        // process is alive. Read from BuildConfig rather than PackageManager so
        // it reports the binary that is actually running.
        appVersion.text = getString(
            R.string.wallet_version, BuildConfig.VERSION_NAME, BuildConfig.VERSION_CODE,
        )

        refreshButton.setOnClickListener {
            onRefresh()
            refreshPqState()
        }
        sendButton.setOnClickListener { startActivity(Intent(this, SendActivity::class.java)) }
        historyButton.setOnClickListener { startActivity(Intent(this, HistoryActivity::class.java)) }
        addressesButton.setOnClickListener { startActivity(AddressBookActivity.intent(this)) }
        receiveModePq.setOnClickListener { selectReceiveMode(pq = true) }
        receiveModeClassic.setOnClickListener { selectReceiveMode(pq = false) }
        pqActionButton.setOnClickListener { onPqAction() }
        copyButton.setOnClickListener { copyAddress() }
        shareButton.setOnClickListener { shareAddress() }
        backupButton.setOnClickListener { startActivity(Intent(this, BackupActivity::class.java)) }
        val openSettings = View.OnClickListener {
            startActivity(Intent(this, SettingsActivity::class.java))
        }
        findViewById<View>(R.id.settings_button).setOnClickListener(openSettings)
        findViewById<View>(R.id.warn_banner_button).setOnClickListener(openSettings)

        // The wallet must bring its own node up: the node is otherwise only
        // started by the mining flow, which is compiled out here.
        MinerService.prepare(this)

        if (savedInstanceState == null) {
            captureShortcut(intent)
        }
    }

    override fun onNewIntent(intent: Intent?) {
        super.onNewIntent(intent)
        setIntent(intent)
        captureShortcut(intent)
    }

    private fun captureShortcut(incoming: Intent?) {
        val action = WalletShortcuts.resolve(incoming) ?: return
        WalletShortcuts.clearFromIntent(incoming)
        pendingShortcut = action
    }

    private fun dispatchPendingShortcutIfAllowed() {
        val action = pendingShortcut ?: return
        pendingShortcut = null
        if (!WalletShortcuts.shouldDispatch(
                hasWallet = prefs.payoutAddress != null,
                updateBlocked = AppUpdateGate.isBlocked(this),
            )
        ) {
            return
        }
        when (action) {
            // Opens ordinary SendActivity with empty fields; Review and
            // SeedGate PIN/biometric auth remain strictly enforced before broadcast.
            WalletShortcuts.Action.SEND -> startActivity(Intent(this, SendActivity::class.java))
            WalletShortcuts.Action.RECEIVE -> {
                walletScroll.post {
                    if (isFinishing || isDestroyed) return@post
                    walletScroll.smoothScrollTo(0, receiveCard.top)
                    receiveCard.requestFocus()
                    receiveQr.sendAccessibilityEvent(AccessibilityEvent.TYPE_VIEW_FOCUSED)
                }
            }
            // Opens non-exported SendActivity which immediately starts ScanActivity;
            // scanned QR only populates fields and still requires Review + SeedGate auth.
            WalletShortcuts.Action.SCAN -> startActivity(SendActivity.intentForScan(this))
        }
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        if (::gate.isInitialized && gate.onActivityResult(requestCode, resultCode)) return
        @Suppress("DEPRECATION")
        super.onActivityResult(requestCode, resultCode, data)
    }

    override fun onResume() {
        super.onResume()
        val debugPreviewForce = BuildConfig.DEBUG &&
            intent?.getBooleanExtra(AppUpdateGate.EXTRA_DEBUG_PREVIEW_FORCE, false) == true
        if (debugPreviewForce) {
            intent?.removeExtra(AppUpdateGate.EXTRA_DEBUG_PREVIEW_FORCE)
        }
        AppUpdateGate.onActivityResumed(this, debugPreviewForce = debugPreviewForce)
        // Cheap and idempotent -- the service no-ops if its control thread is
        // already running. Covers the case where Android killed the service
        // while the screen was in the background.
        MinerService.prepare(this)
        pqAddress = prefs.pqAddress
        renderAddress()
        renderPqCard()
        renderWarnBanner()
        refreshPqState()
        ui.post(tick)
        dispatchPendingShortcutIfAllowed()
    }

    override fun onPause() {
        super.onPause()
        ui.removeCallbacks(tick)
    }

    override fun onDestroy() {
        if (::gate.isInitialized) gate.cancel()
        super.onDestroy()
    }

    // ------------------------------------------------------------------ refresh

    /**
     * Ask for a fresh reading.
     *
     * This does NOT open its own RPC connection. The service's control thread
     * already owns the node; a second reader would race it and could sit on a
     * socket for the full timeout while holding nothing useful. All this does is
     * ask that thread to go round again, then watch the snapshot for a value
     * newer than the one showing.
     *
     * "In flight" is time-boxed: if no newer reading arrives within
     * REFRESH_TIMEOUT_MS the button returns to idle and says the check did not
     * complete. It must never sit on "Checking…" forever, and it must never
     * silently fall back to the stale number as though it were fresh.
     */
    // ------------------------------------------------------------- warnings

    /**
     * A one-line banner ABOVE THE FOLD, and a dot on the gear.
     *
     * This replaced a detailed card that sat below the receive address and the
     * backup reminder. It said the right thing and the owner never saw it --
     * he ran for a day with the node being killed every night, then found the
     * setting himself. A warning you have to scroll to is not a warning, so
     * this one is the second thing on the screen and carries no detail at all:
     * its only job is to make you open Settings, where the fixes live.
     *
     * Re-read on every resume, because the fix happens in a SYSTEM screen and
     * the owner comes straight back here afterwards.
     */
    private fun renderWarnBanner() {
        applyWarnCount(WalletWarnings.count(this))
        // App-hibernation status resolves asynchronously; redraw when it lands.
        WalletWarnings.refreshUnusedAppStatus(this) {
            warnBanner.post {
                if (!isFinishing && !isDestroyed) applyWarnCount(WalletWarnings.count(this))
            }
        }
    }

    private fun applyWarnCount(n: Int) {
        settingsBadge.visibility = if (n > 0) View.VISIBLE else View.GONE
        if (n == 0) {
            warnBanner.visibility = View.GONE
            return
        }
        warnBanner.visibility = View.VISIBLE
        warnBannerText.text = resources.getQuantityString(R.plurals.warn_banner, n, n)
    }

    private fun onRefresh() {
        if (refreshing) return
        refreshing = true
        refreshStartedAtMs = System.currentTimeMillis()
        readAtRefreshStart = MinerState.snapshot.chainReadAtMs
        showingFailure = false
        refreshButton.isEnabled = false
        refreshButton.alpha = 0.6f
        refreshButton.text = getString(R.string.wallet_refresh_busy)
        MinerService.prepare(this)
        render(MinerState.snapshot)
    }

    private fun endRefresh(succeeded: Boolean) {
        refreshing = false
        refreshButton.isEnabled = true
        refreshButton.alpha = 1f
        refreshButton.text = getString(R.string.wallet_refresh)
        showingFailure = !succeeded
        if (!succeeded) balanceCheckedAt.text = getString(R.string.wallet_check_failed)
    }

    // ------------------------------------------------------------------- render

    private fun render(s: MinerState.Snapshot) {
        val now = System.currentTimeMillis()

        // A SYNCING NODE'S BALANCE IS NOT A BALANCE.
        //
        // getbalances answers 0.00000000 quite happily while the chain is only
        // partly downloaded -- it is telling the truth about the blocks it has
        // seen, which is not the truth about the wallet. A bare `>= 0` test
        // therefore reads that as "known" and prints a confident zero over
        // someone's actual holdings. Observed on a phone showing 0.00000000 at
        // 11% synced against a real balance of 106,550 PCN.
        //
        // So the balance counts as read only when the node has caught up.
        // Headers arrive far ahead of blocks, which is what makes this testable
        // before the wallet has finished scanning.
        val caughtUp = s.balanceIsTrustworthy
        val known = caughtUp && s.balanceConfirmed >= 0.0

        if (known) {
            // A newer reading from the node supersedes any earlier refresh timeout.
            if (s.chainReadAtMs > lastGoodReadAtMs) showingFailure = false
            lastGoodReadAtMs = s.chainReadAtMs
            balanceAmount.text = Fmt.coins(s.balanceConfirmed)
        } else {
            // Deliberately leaves any previously-shown figure in place rather
            // than blanking it: a number that was true a minute ago is more
            // useful than an em dash, as long as the line underneath says when
            // it was read.
            if (lastGoodReadAtMs == 0L) {
                balanceAmount.text = getString(R.string.wallet_amount_unknown)
            }
        }

        if (refreshing) {
            // Success means the NODE ANSWERED AGAIN since the button was
            // pressed -- a newer chainReadAtMs. It used to mean "1.5 seconds
            // have gone by and the last known figure still looks fine", which
            // reported a cheerful success on a phone whose node had been dead
            // for twenty minutes. A timer is not a read.
            if (known && s.chainReadAtMs > readAtRefreshStart) endRefresh(true)
            else if (now - refreshStartedAtMs > REFRESH_TIMEOUT_MS) endRefresh(false)
        }

        // Guarded on `failedText`, not on `refreshing`: endRefresh(false) clears
        // the flag before writing its message, so an unguarded assignment here
        // overwrote that message in the same synchronous render() pass and the
        // failure was visible for zero frames.
        if (!refreshing && !showingFailure) balanceCheckedAt.text = checkedAtText(now, caughtUp)
        if (caughtUp && !pqProbedWhileCaughtUp) {
            pqProbedWhileCaughtUp = true
            refreshPqState()
        }
        renderNote(s, caughtUp)
        renderNode(s)
        renderPqCard()
        renderBackupCard()
    }

    private fun checkedAtText(now: Long, caughtUp: Boolean): String = when {
        // Say why there is no figure, rather than "Not checked yet", which
        // sounds like something the user should go and do.
        !caughtUp && lastGoodReadAtMs == 0L -> getString(R.string.wallet_checked_syncing)
        lastGoodReadAtMs == 0L -> getString(R.string.wallet_checked_never)
        now - lastGoodReadAtMs < 20_000 -> getString(R.string.wallet_checked_just_now)
        else -> getString(R.string.wallet_checked_ago, shortAge(now - lastGoodReadAtMs))
    }

    private fun shortAge(ms: Long): String {
        val sec = ms / 1000
        return when {
            sec < 90 -> "${sec}s"
            sec < 3600 -> "${sec / 60}m"
            else -> "${sec / 3600}h"
        }
    }

    /**
     * Pending and immature, only when there is something to say.
     *
     * Immature coinbase is expressed in BLOCKS remaining, never converted to a
     * duration.
     */
    private fun renderNote(s: MinerState.Snapshot, caughtUp: Boolean) {
        // Same rule as the headline figure: a partly-synced node's zeroes are
        // not evidence that nothing is pending.
        val pending = if (caughtUp && s.balancePending > 0.0) s.balancePending else 0.0
        val immature = if (caughtUp && s.balanceImmature > 0.0) s.balanceImmature else 0.0
        if (pending <= 0.0 && immature <= 0.0) {
            balanceNote.visibility = View.GONE
            return
        }
        // Blocks REMAINING, from the depth of the closest-to-mature coinbase.
        // This used to render the constant 100 into a sentence promising a
        // countdown, so it read "about 100 more blocks" the whole way from
        // freshly mined to spendable. -1 means the node did not tell us, and
        // then no number is printed at all rather than a plausible one.
        val left = s.immatureBestConfirmations
            .takeIf { it >= 0 }
            ?.let { (COINBASE_SPENDABLE_DEPTH - it).coerceAtLeast(1L) }

        balanceNote.visibility = View.VISIBLE
        balanceNote.text = when {
            pending > 0.0 && immature > 0.0 && left != null ->
                getString(R.string.wallet_note_both, Fmt.coins(pending), Fmt.coins(immature), left)
            pending > 0.0 && immature > 0.0 ->
                getString(R.string.wallet_note_both_unknown, Fmt.coins(pending), Fmt.coins(immature))
            pending > 0.0 -> getString(R.string.wallet_note_pending, Fmt.coins(pending))
            left != null -> getString(R.string.wallet_note_immature, Fmt.coins(immature), left)
            else -> getString(R.string.wallet_note_immature_unknown, Fmt.coins(immature))
        }
    }

    /**
     * Node state derived from the chain numbers, not from the mining gate.
     *
     * -1 means "not read", which is why every branch tests for it before it
     * decides anything.
     */
    private fun renderNode(s: MinerState.Snapshot) {
        val h = s.height
        val hh = s.headers
        val peers = s.peers

        // A percentage needs a denominator worth dividing by. A node that has
        // just started knows no headers, so hh is 0 and the ratio is not a
        // number -- report 0% rather than inventing one.
        fun syncing(): Pair<String, Int> {
            val pct =
                if (hh > 0) ((h.toDouble() / hh.toDouble()) * 100.0).roundToInt().coerceIn(0, 99)
                else 0
            return getString(R.string.wallet_node_syncing, pct) to R.color.wait
        }

        val (text, colour) = when {
            h < 0 || hh < 0 -> getString(R.string.wallet_node_starting) to R.color.ink_muted
            peers == 0 -> getString(R.string.wallet_node_no_peers) to R.color.wait
            // The node's own flag comes FIRST. `h < hh` cannot catch a node
            // sitting at height 0 with no headers learned yet, and that state is
            // real: an unclean restart was observed coming back at height 0 and
            // reporting "Up to date" the whole way through the resync.
            s.initialBlockDownload -> syncing()
            h < hh -> syncing()
            else -> getString(R.string.wallet_node_ready) to R.color.good
        }
        nodeStatus.text = text
        nodeDot.background.setTint(getColor(colour))

        chainLine.text =
            if (h >= 0 && peers >= 0) getString(R.string.wallet_chain_line, h, peers)
            else getString(R.string.wallet_chain_line_unknown)
    }

    /**
     * The address currently displayed for receiving.
     *
     * Pre-activation (`!pqV2Active`): ALWAYS returns the classic `pc1q…`
     * payout address. Once `pqv2` is active on-chain AND `pqv2` descriptors are
     * installed, supports receiving on `pc1z…` (default) or toggling back to
     * `pc1q…`.
     */
    private fun displayedReceiveAddress(): String? {
        val pq = pqAddress
        return if (pqV2Active && pqV2Installed && pq != null && receivePqSelected) pq
        else prefs.payoutAddress
    }

    private fun selectReceiveMode(pq: Boolean) {
        receivePqSelected = pq
        renderAddress()
    }

    private fun renderAddress() {
        val showPqToggle = pqV2Active && pqV2Installed && pqAddress != null
        receiveModeRow.visibility = if (showPqToggle) View.VISIBLE else View.GONE
        if (showPqToggle) {
            markReceiveModeButton(receiveModePq, receivePqSelected)
            markReceiveModeButton(receiveModeClassic, !receivePqSelected)
        }
        val addr = displayedReceiveAddress()
        receiveAddress.text = addr ?: getString(R.string.wallet_address_unknown)
        copyButton.isEnabled = addr != null
        shareButton.isEnabled = addr != null
        // The bare address, not a pcoin: URI. The address text stays on screen
        // underneath either way -- the QR is a convenience, never the only copy.
        receiveQr.setContent(addr)
    }

    private fun markReceiveModeButton(button: Button, selected: Boolean) {
        button.isEnabled = !selected
        val pl = button.paddingLeft
        val pt = button.paddingTop
        val pr = button.paddingRight
        val pb = button.paddingBottom
        button.setBackgroundResource(if (selected) R.drawable.btn_primary else R.drawable.btn_ghost)
        button.setPadding(pl, pt, pr, pb)
        button.setTextColor(
            resolveThemeColor(
                if (selected) R.attr.walletOnBrand else R.attr.walletBrand,
                if (selected) R.color.on_brand else R.color.brand,
            ),
        )
    }

    // --------------------------------------------------- post-quantum (pc1z)

    /**
     * Queries the local node off the main thread for SegWit v2 PQ activation,
     * whether this wallet already has `pqv2(...)` descriptors, and whether any
     * confirmed classic (`pc1q…`) coins are eligible to migrate.
     *
     * Fails closed (`pqV2Active = false`) on any error so pre-activation and
     * older nodes remain completely unaffected.
     */
    private fun refreshPqState() {
        if (!pqProbeRunning.compareAndSet(false, true)) return
        val wallet = prefs.payoutWallet
        val cachedPq = prefs.pqAddress
        thread(name = "pcoin-pq-probe", isDaemon = true) {
            var active = false
            var installed = false
            var resolvedPq = cachedPq
            var classicFunds = false
            try {
                val rpc = RpcClient(NativeBinaries.dataDir(this))
                active = rpc.isPqV2Active()
                if (active) {
                    val installer = DescriptorInstaller(rpc)
                    installed = installer.hasPqV2Descriptors(wallet)
                    if (installed) {
                        if (resolvedPq.isNullOrBlank()) {
                            resolvedPq = findOrCreatePqAddress(rpc, wallet)
                            if (!resolvedPq.isNullOrBlank()) {
                                prefs.pqAddress = resolvedPq
                            }
                        }
                        classicFunds = hasConfirmedNonPqFunds(rpc, wallet)
                    }
                }
            } catch (_: Throwable) {
                active = false
            } finally {
                pqProbeRunning.set(false)
            }
            ui.post {
                if (isFinishing || isDestroyed) return@post
                pqV2Active = active
                pqV2Installed = installed
                if (!resolvedPq.isNullOrBlank()) pqAddress = resolvedPq
                hasClassicConfirmedFunds = classicFunds
                renderAddress()
                renderPqCard()
                if (active && installed) finishPqScan(wallet)
            }
        }
    }

    /**
     * Finishes the scan for earlier coins on this wallet's pc1z addresses, when
     * the app or the node was stopped half way through it. Every refresh tries
     * again until the node has reached its tip.
     */
    private fun finishPqScan(wallet: String) {
        val from = prefs.pqScanFromHeight
        if (from < 0L || pqBusy || !pqScanRunning.compareAndSet(false, true)) return
        thread(name = "pcoin-pq-scan", isDaemon = true) {
            try {
                val installer = DescriptorInstaller(RpcClient(NativeBinaries.dataDir(this)))
                if (installer.finishPqScan(wallet, from)) prefs.pqScanFromHeight = -1L
            } catch (_: Throwable) {
                // Not finished. The height stays, so the next refresh tries again.
            } finally {
                pqScanRunning.set(false)
            }
        }
    }

    private fun findOrCreatePqAddress(rpc: RpcClient, wallet: String): String? {
        try {
            val byLabel = rpc.call(
                "getaddressesbylabel",
                JSONArray().put(""),
                wallet = wallet,
                readTimeoutMs = 15_000,
            ) as? org.json.JSONObject
            val keys = byLabel?.keys()
            if (keys != null) {
                while (keys.hasNext()) {
                    val candidate = keys.next()
                    if (Bech32.isPqV2Address(candidate)) return candidate
                }
            }
        } catch (_: IOException) {
            // Label "" may not exist yet; fall through to getnewaddress.
        }
        return try {
            val fresh = rpc.call(
                "getnewaddress",
                JSONArray().put("").put("pqv2"),
                wallet = wallet,
                readTimeoutMs = 15_000,
            ) as? String
            fresh?.trim()?.takeIf { Bech32.isPqV2Address(it) }
        } catch (_: IOException) {
            null
        }
    }

    private fun hasConfirmedNonPqFunds(rpc: RpcClient, wallet: String): Boolean = try {
        val list = rpc.call(
            "listunspent",
            JSONArray().put(1).put(9_999_999),
            wallet = wallet,
            readTimeoutMs = 15_000,
        ) as? JSONArray
        var nonPqSat = 0L
        if (list != null) {
            for (i in 0 until list.length()) {
                val u = list.optJSONObject(i) ?: continue
                if (!u.optBoolean("spendable", false) || !u.optBoolean("safe", false)) continue
                val addr = u.optString("address")
                if (Bech32.isPqV2Address(addr)) continue
                val pcn = u.optDouble("amount", 0.0)
                if (!pcn.isNaN() && pcn > 0.0) {
                    nonPqSat += (pcn * Amounts.SATS_PER_COIN).roundToLong()
                }
            }
        }
        nonPqSat > SlhDsa.DUST_SAT
    } catch (_: IOException) {
        false
    }

    private fun renderPqCard() {
        if (!pqV2Active) {
            pqCard.visibility = View.GONE
            return
        }
        when {
            !pqV2Installed && seedStore.exists() -> {
                pqCard.visibility = View.VISIBLE
                pqTitle.setText(R.string.wallet_pq_upgrade_title)
                pqBody.setText(R.string.wallet_pq_upgrade_body)
                pqActionButton.setText(R.string.wallet_pq_upgrade_action)
                pqActionButton.isEnabled = !pqBusy
            }
            pqV2Installed && hasClassicConfirmedFunds && MinerState.snapshot.balanceIsTrustworthy -> {
                pqCard.visibility = View.VISIBLE
                pqTitle.setText(R.string.wallet_pq_migrate_title)
                pqBody.setText(R.string.wallet_pq_migrate_body)
                pqActionButton.setText(R.string.wallet_pq_migrate_action)
                pqActionButton.isEnabled = !pqBusy
            }
            pqBusy -> {
                pqCard.visibility = View.VISIBLE
                pqActionButton.isEnabled = false
            }
            else -> {
                pqCard.visibility = View.GONE
            }
        }
    }

    private fun onPqAction() {
        if (pqBusy || !pqV2Active) return
        if (!pqV2Installed) {
            startPqUpgrade()
        } else if (hasClassicConfirmedFunds) {
            AlertDialog.Builder(this)
                .setTitle(R.string.wallet_pq_migrate_confirm_title)
                .setMessage(R.string.wallet_pq_migrate_confirm_body)
                .setNegativeButton(android.R.string.cancel, null)
                .setPositiveButton(R.string.wallet_pq_migrate_confirm_ok) { _, _ ->
                    authorizeAndMigrateToPqV2()
                }
                .show()
        }
    }

    /**
     * Unlocks the stored recovery phrase via [SeedGate] and installs `pqv2(...)`
     * descriptors on the existing seeded wallet without touching `wpkh(...)`.
     */
    private fun startPqUpgrade() {
        val meta = seedStore.meta()
        if (meta == null) {
            showPqStatus(getString(R.string.wallet_pq_failed, "recovery phrase unavailable"))
            return
        }
        var pending: SeedStore.PendingRead? = null
        gate.authorize(
            title = getString(R.string.wallet_pq_gate_title),
            subtitle = getString(R.string.wallet_pq_gate_subtitle),
            gated = meta.deviceLockProtected,
            prepare = {
                val p = seedStore.beginRead()
                pending = p
                p.cipher
            },
            callback = object : SeedGate.Callback {
                override fun onAuthenticated() {
                    val p = pending
                    if (p == null) {
                        showPqStatus(getString(R.string.wallet_pq_failed, "no cipher"))
                        return
                    }
                    val words = try {
                        seedStore.finishRead(p)
                    } catch (t: Throwable) {
                        showPqStatus(getString(R.string.wallet_pq_failed, t.javaClass.simpleName))
                        return
                    }
                    runPqUpgrade(words)
                }

                override fun onFailed(reason: String, cancelled: Boolean) {
                    showPqStatus(
                        if (cancelled) getString(R.string.wallet_pq_gate_cancelled)
                        else getString(R.string.wallet_pq_failed, reason)
                    )
                }
            },
        )
    }

    private fun runPqUpgrade(words: CharArray) {
        pqBusy = true
        renderPqCard()
        showPqStatus(getString(R.string.wallet_pq_upgrading))
        val wallet = prefs.payoutWallet
        thread(name = "pcoin-pq-upgrade", isDaemon = false) {
            try {
                val bip39 = WordList.load(this)
                val keys = PcoinDerivation.accountKeys(bip39, words, PcoinDerivation.Network.MAINNET)
                try {
                    val rpc = RpcClient(NativeBinaries.dataDir(this))
                    val installer = DescriptorInstaller(rpc)
                    val res = installer.upgradeWalletToPqV2(
                        keys = keys,
                        walletName = wallet,
                        onScanFrom = { prefs.pqScanFromHeight = it },
                        onProgress = { phase ->
                            ui.post { if (!isFinishing && !isDestroyed) showPqStatus(phase) }
                        },
                    )
                    // The scan ended. "Already installed" does not say that, so
                    // it leaves an unfinished one to finishPqScan.
                    if (res.upgraded) prefs.pqScanFromHeight = -1L
                    prefs.pqAddress = res.pqAddress
                    ui.post {
                        pqBusy = false
                        if (isFinishing || isDestroyed) return@post
                        pqV2Installed = true
                        pqAddress = res.pqAddress
                        receivePqSelected = true
                        pqStatus.visibility = View.GONE
                        Toast.makeText(this, R.string.wallet_pq_upgraded, Toast.LENGTH_LONG).show()
                        renderAddress()
                        renderPqCard()
                        refreshPqState()
                    }
                } finally {
                    keys.wipe()
                }
            } catch (t: Throwable) {
                val safe = Redact.text(t)
                ui.post {
                    pqBusy = false
                    if (isFinishing || isDestroyed) return@post
                    showPqStatus(getString(R.string.wallet_pq_failed, safe.ifBlank { t.javaClass.simpleName }))
                    renderPqCard()
                }
            } finally {
                words.fill(' ')
            }
        }
    }

    private fun authorizeAndMigrateToPqV2() {
        val lockAvailable = try {
            SeedGate.deviceLockAvailable(this) && seedStore.exists()
        } catch (e: SeedGate.LockCheckFailed) {
            showPqStatus(getString(R.string.wallet_pq_failed, e.message ?: "lock check failed"))
            return
        }
        if (!lockAvailable) {
            runPqMigration()
            return
        }
        gate.authorize(
            title = getString(R.string.wallet_pq_gate_title),
            subtitle = getString(R.string.wallet_pq_gate_subtitle),
            gated = true,
            prepare = { seedStore.beginRead().cipher },
            callback = object : SeedGate.Callback {
                override fun onAuthenticated() = runPqMigration()

                override fun onFailed(reason: String, cancelled: Boolean) {
                    showPqStatus(
                        if (cancelled) getString(R.string.wallet_pq_gate_cancelled)
                        else getString(R.string.wallet_pq_failed, reason)
                    )
                }
            },
        )
    }

    private fun runPqMigration() {
        pqBusy = true
        renderPqCard()
        showPqStatus(getString(R.string.wallet_pq_migrating))
        val wallet = prefs.payoutWallet
        thread(name = "pcoin-pq-migrate", isDaemon = false) {
            try {
                val rpc = RpcClient(NativeBinaries.dataDir(this))
                val res = DescriptorInstaller(rpc).migrateToPqV2(wallet)
                prefs.pqAddress = res.destination
                ui.post {
                    pqBusy = false
                    if (isFinishing || isDestroyed) return@post
                    pqAddress = res.destination
                    hasClassicConfirmedFunds = false
                    pqStatus.visibility = View.GONE
                    Toast.makeText(
                        this,
                        getString(R.string.wallet_pq_migrated, res.txid.take(12)),
                        Toast.LENGTH_LONG,
                    ).show()
                    renderAddress()
                    renderPqCard()
                    onRefresh()
                    refreshPqState()
                }
            } catch (t: Throwable) {
                val safe = Redact.text(t)
                ui.post {
                    pqBusy = false
                    if (isFinishing || isDestroyed) return@post
                    showPqStatus(getString(R.string.wallet_pq_failed, safe.ifBlank { t.javaClass.simpleName }))
                    renderPqCard()
                }
            }
        }
    }

    private fun showPqStatus(text: String) {
        pqStatus.text = text
        pqStatus.visibility = View.VISIBLE
    }

    /**
     * The recovery-phrase card. Always reachable, wording depends on state.
     *
     * This used to hide the whole card once [Prefs.phraseConfirmed] was set --
     * which removed the ONLY route to BackupActivity in this flavour. There is
     * no menu, no toolbar and no settings screen here, so confirming the backup
     * made the twelve words permanently unreadable on the device that holds
     * them. Setup defaults `confirmed` to true on both the create and the
     * restore path, so that was very nearly everybody, and it inverted the
     * incentive: the user who skipped the write-down kept access and the one who
     * did it properly lost it.
     *
     * So the card stays. Once confirmed it stops nagging and becomes a quiet
     * way back in -- a phrase you can never re-read is a phrase you cannot check
     * against the paper you wrote it on.
     */
    private fun renderBackupCard() {
        backupCard.visibility = View.VISIBLE
        val confirmed = prefs.phraseConfirmed
        backupTitle.setText(
            if (confirmed) R.string.wallet_phrase_title else R.string.wallet_backup_title
        )
        backupBody.setText(
            if (confirmed) R.string.wallet_phrase_body else R.string.wallet_backup_body
        )
        backupCard.setBackgroundResource(
            if (confirmed) R.drawable.bg_card else R.drawable.strip_wait
        )
    }

    // -------------------------------------------------------------------- share

    private fun copyAddress() {
        val addr = displayedReceiveAddress() ?: return
        val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        cm.setPrimaryClip(ClipData.newPlainText("PCoin address", addr))
        Toast.makeText(this, R.string.wallet_copied, Toast.LENGTH_SHORT).show()
    }

    private fun shareAddress() {
        val addr = displayedReceiveAddress() ?: return
        startActivity(
            Intent.createChooser(
                Intent(Intent.ACTION_SEND).apply {
                    type = "text/plain"
                    putExtra(Intent.EXTRA_SUBJECT, getString(R.string.wallet_share_subject))
                    putExtra(Intent.EXTRA_TEXT, addr)
                },
                getString(R.string.wallet_share_subject)
            )
        )
    }

    private companion object {
        const val REFRESH_MS = 2_000L
        const val REFRESH_TIMEOUT_MS = 30_000L

        /** Consensus coinbase maturity. Stated in blocks, never as a duration. */
        /** Depth at which a coinbase becomes spendable. Consensus, not a guess. */
        const val COINBASE_SPENDABLE_DEPTH = 101L
    }
}
