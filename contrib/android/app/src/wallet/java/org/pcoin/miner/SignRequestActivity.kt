package org.pcoin.miner

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.view.View
import android.widget.Button
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import org.pcoin.miner.wallet.SeedStore

/**
 * The one screen in this app that ANY other app is allowed to open.
 *
 * WHY IT EXISTS. The Telegram mini app (pc.am/app/) can show a balance and
 * compose a payment, but it must never hold a key: a key in a webview lives in
 * browser storage a cleared cache destroys, or on our servers, which would make
 * us a custodian of other people's money. So the key stays where it already is
 * -- AndroidKeyStore, created with setUserAuthenticationRequired(true), where
 * the hardware refuses to decrypt it without a device unlock -- and the request
 * travels instead, as a `pcoin:` URI.
 *
 * WHY IT IS NOT SendActivity. The manifest has always refused to export the
 * send screen, and the comment there is right: "a payment screen that any other
 * app can launch with extras is a phishing surface." Exporting it would let any
 * page on the phone put a destination and an amount in front of someone inside
 * the UI they trust, one tap from spending.
 *
 * So this screen is deliberately incapable of spending. It:
 *
 *   * parses the URI and REFUSES anything it cannot fully understand, rather
 *     than passing a half-read request forward,
 *   * shows the destination in monospace and the amount in the largest type on
 *     the screen, because a lookalike address is the attack and the eye is the
 *     only defence against it,
 *   * names where the request came from, and says plainly that it came from
 *     outside the app,
 *   * has no Send button at all. Its forward action opens the ordinary Send
 *     screen with the fields filled, where the existing review step and the
 *     Keystore unlock both still stand between this and any money moving.
 *
 * Nothing here is a substitute for those two gates. It is one more thing in
 * front of them, aimed at the case they do not cover: a person who is confirming
 * a payment they never meant to make.
 */
class SignRequestActivity : AppCompatActivity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_sign_request)
        padForSystemBars()
        renderRequest(intent)
    }

    override fun onNewIntent(intent: Intent?) {
        super.onNewIntent(intent)
        setIntent(intent)
        renderRequest(intent)
    }

    override fun onResume() {
        super.onResume()
        AppUpdateGate.onActivityResumed(this)
    }

    private fun renderRequest(incoming: Intent?) {
        val amountView: TextView = findViewById(R.id.sr_amount)
        val addressView: TextView = findViewById(R.id.sr_address)
        val originView: TextView = findViewById(R.id.sr_origin)
        val noteView: TextView = findViewById(R.id.sr_note)
        val warnView: TextView = findViewById(R.id.sr_warn)
        val continueButton: Button = findViewById(R.id.sr_continue)
        val cancelButton: Button = findViewById(R.id.sr_cancel)
        val setup: Button = findViewById(R.id.sr_setup)
        val store: TextView = findViewById(R.id.sr_store)

        // Reset view visibility for singleTop reuse (onNewIntent).
        continueButton.visibility = View.VISIBLE
        setup.visibility = View.GONE
        store.visibility = View.GONE
        noteView.visibility = View.GONE
        originView.text = ""
        warnView.setText(R.string.sr_warn)

        cancelButton.setOnClickListener { finish() }

        // The raw URI. `intent.dataString` rather than any extra: extras are
        // whatever the caller felt like sending, while the data URI is the one
        // thing the intent-filter actually matched on.
        val raw = incoming?.dataString
        val target = PaymentUri.parse(raw)

        // A request that cannot be parsed resolves NOTHING. It is not treated
        // as "no amount" or as a bare address -- it is refused, because a
        // half-understood payment request is exactly the shape of an attempt to
        // slip something past the reader.
        if (target == null || target.address.isBlank()) {
            amountView.text = getString(R.string.sr_unreadable_amount)
            addressView.text = raw?.take(200) ?: ""
            warnView.setText(R.string.sr_unreadable)
            continueButton.visibility = View.GONE
            return
        }

        // NO WALLET, NO SEND SCREEN.
        // Checked against confirmed wallet state (not only the phrase file), so
        // an interrupted setup does not walk through to an unconfigured Send.
        val prefs = Prefs(this)
        val hasWallet = SeedStore(this).exists() &&
            (prefs.seedWalletName != null || prefs.payoutAddress != null)
        if (!hasWallet) {
            amountView.text = getString(R.string.sr_no_wallet_amount)
            addressView.text = target.address
            warnView.setText(R.string.sr_no_wallet)
            continueButton.visibility = View.GONE

            setup.visibility = View.VISIBLE
            setup.setOnClickListener {
                startActivity(Intent(this, MainActivity::class.java))
                finish()
            }

            store.visibility = View.VISIBLE
            store.setOnClickListener {
                val id = "am.pc.pcoinwallet"
                try {
                    startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("market://details?id=$id")))
                } catch (_: Exception) {
                    try {
                        startActivity(
                            Intent(
                                Intent.ACTION_VIEW,
                                Uri.parse("https://play.google.com/store/apps/details?id=$id"),
                            )
                        )
                    } catch (_: Exception) {
                        // No Play Store or browser installed; leave screen intact.
                    }
                }
            }
            return
        }

        // Start warming up the local node right away on cold launch so Send is ready.
        MinerService.prepare(this)

        originView.text = describeOrigin()

        val sat = target.amountSat
        amountView.text = if (sat != null && sat > 0) {
            Amounts.toPlainString(sat) + " PCN"
        } else {
            getString(R.string.sr_amount_unset)
        }
        addressView.text = target.address

        if (sat == null || sat <= 0) {
            // Say so rather than showing a confident zero. An amount nobody
            // asked for is not an amount of nothing.
            noteView.setText(R.string.sr_no_amount_note)
            noteView.visibility = View.VISIBLE
        }

        continueButton.setOnClickListener {
            startActivity(SendActivity.intentFor(this, target.address, target.amountSat ?: 0L))
            finish()
        }
    }

    /**
     * Who asked. Best effort and honest about it: `referrer` is set by the
     * launching app and an app can lie about it, so this never claims more than
     * "this came from outside", which is the part that is always true.
     */
    private fun describeOrigin(): String {
        val from: Uri? = try { referrer } catch (_: Throwable) { null }
        val host = from?.host ?: from?.schemeSpecificPart
        return if (host.isNullOrBlank()) {
            getString(R.string.sr_origin_unknown)
        } else {
            getString(R.string.sr_origin_named, host)
        }
    }

    companion object {
        /** For tests and for anything in-app that wants to exercise the screen. */
        fun intentFor(ctx: Context, uri: String): Intent =
            Intent(ctx, SignRequestActivity::class.java).setData(Uri.parse(uri))
    }
}
