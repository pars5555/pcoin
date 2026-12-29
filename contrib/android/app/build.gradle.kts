import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// Hoisted out of `android { }` so the signing guard below can see them too.
val signingProps = Properties().apply {
    val f = rootProject.file("signing.properties")
    if (f.exists()) f.inputStream().use { load(it) }
}
val ksPath: String? = signingProps.getProperty("storeFile") ?: System.getenv("PCOIN_KEYSTORE")
val ksPass: String? = signingProps.getProperty("storePassword") ?: System.getenv("PCOIN_KEYSTORE_PASSWORD")
val dbgPath: String? = signingProps.getProperty("debugStoreFile") ?: System.getenv("PCOIN_DEBUG_KEYSTORE")
@Suppress("unused") // read by the release signing guard in buildTypes below
val releaseKeyAvailable: Boolean = ksPath != null && ksPass != null && file(ksPath).exists()

android {
    // Needed for BuildConfig.DEBUG, which gates the fleet provisioning path in
    // MainActivity. AGP 8 stopped generating BuildConfig unless asked.
    buildFeatures { buildConfig = true }

    namespace = "org.pcoin.miner"
    // 35 because Google Play refuses new submissions targeting 34 (checked
    // against the real console error, 2026-08-31). AGP 8.5.1 only *warns*
    // about compileSdk 36; the suppression is in gradle.properties.
    compileSdk = 36

    defaultConfig {
        minSdk = 24
        targetSdk = 36

        // Deliberately NO ndk.abiFilters here: the prebuilt PCoin binaries only
        // exist for arm64-v8a and filtering must never drop that ABI.
    }

    // No `splits { abi { ... } }` block anywhere: a per-ABI split would produce
    // an APK that omits arm64-v8a native libs.

    // TWO APPS, ONE SOURCE TREE.
    //
    // `miner` is the existing app, unchanged. `wallet` is the same wallet and
    // the same bundled node WITHOUT mining -- possible at all because PCoin's
    // entire chain is about 1 MB, so a phone can carry a full node and owe
    // nothing to a trusted server.
    //
    // Flavours rather than a second module, deliberately: the shared code is
    // ~11k lines of money-handling doctrine paid for in real incidents, this
    // tree has NO CI, and a fork would drift silently. Flavours also leave
    // jniLibs where they are, whose failure mode is a silently stripped
    // libbitcoind.so that installs fine and dies on exec.
    //
    // `namespace` stays org.pcoin.miner for BOTH. It is the R/BuildConfig
    // package, not the app identity; changing it would rename 29 source files
    // for nothing. `applicationId` is what makes them different apps.
    flavorDimensions += "role"

    productFlavors {
        create("miner") {
            dimension = "role"
            // Renamed from org.pcoin.miner on 2026-08-06, deliberately and once.
            //
            // Android treats a changed applicationId as a DIFFERENT app, so
            // every phone had to be uninstalled -- which destroys the wallet in
            // app-private data. That was acceptable only because it was done as
            // a planned migration: every wallet, seed blob and prefs file was
            // backed up to D:\pc.am\wallet-backups first, the treasury seed had
            // already been restored onto a separate phone, and the coins left
            // behind were immature coinbase worth a few hundred PCN.
            //
            // It is NOT free to do again. Once these phones have mined for a
            // day they hold real balances, and there is no second free window.
            applicationId = "am.pc.pcoinminer"

            // BUMP THIS ON EVERY BUILD THAT LEAVES THIS MACHINE.
            //
            // It stayed at 1 across several different APKs, so two phones
            // running genuinely different binaries both reported 0.1.0/1 and
            // nothing could tell them apart. One of them sat on a build that
            // predated the "Skip for now" button and was stuck in setup, mining
            // nothing, for a day -- invisible precisely because the version said
            // it was up to date.
            //
            // Comparing APK size or sha256 is the reliable check; the version is
            // only as good as this line.
            // Reset to 1 with the new applicationId: this is a new app as far as
            // Android is concerned, and carrying 2 over would claim an upgrade
            // history it does not have.
            // 0.3.2: the one-shot -reindex recovery lands in src/main, which
            // both flavours compile. The miner's node bring-up genuinely
            // changes, so its version moves too -- a shared-code fix that bumps
            // only one flavour is how two different binaries end up claiming
            // one version, which is the failure this block already records.
            // 0.4.2: new installs default to POOL mining (Prefs.poolUrl()), so a
            // phone earns a steady share instead of showing 0 while it waits
            // months for a solo block.
            // 0.4.6: a pool picker on the dashboard -- pool.pc.am (default),
            // pool2.pc.am, a validated custom host:port, or solo. Bumped on the
            // miner ONLY, on instruction; `legacy` compiles this same source
            // set, so bump it before building it or its 0.4.5-legacy number
            // will name two different binaries.
            // 0.4.7: multi-UTXO 1 PCN test-payment probe for pool miners (plus
            // shared 0.2.21 stability/Android 16 hardening). Pool payouts under
            // 1 PCN each previously deadlocked auto-forwarding at PROBING_PENDING.
            // 0.5.0 (vc 12): SegWit v2 post-quantum (pc1z..., ECDSA + NIST FIPS 205
            // SLH-DSA-SHA2-128s) + bundled block-24000 node (libbitcoind.so).
            // 0.5.1 (vc 13): new installs start at a pool that takes new miners;
            // pool.pc.am has refused them since 2026-12-05. A phone the pool
            // refuses says so, with the pool's reason, instead of "Mining" at
            // 0 H/s. A phone that mined before the update keeps its pool.
            // pc1z is refused until block 24,000, a restart by Android no longer
            // switches mining on, and forwarding takes the largest payouts first.
            // 0.5.2 (vc 14): Kobold Pool added to pool picker; miner native binaries moved
            // to src/miner/jniLibs so the Google Play wallet flavour ships a miner-free node.
            // 0.5.3 (vc 15): shared node/wallet performance fixes -- largest-first user send
            // selection, batched gettxout verification, cached RPC cookie & immature scan,
            // and hash-free chainstate flushes.
            versionCode = 15
            versionName = "0.5.3"

            buildConfigField("boolean", "MINING", "true")
            // The miner keeps 9443. This half of the change is a provable no-op
            // on the fleet.
            buildConfigField("int", "RPC_PORT", "9443")
        }

        // The phones that never made the 2026-08-06 rename.
        //
        // SM-G781V, SM-N960U and SM-F721U still run org.pcoin.miner 0.2.0. To
        // Android the `miner` flavour above is a DIFFERENT app, so installing it
        // there would sit alongside the old one rather than upgrade it -- and
        // the only way to replace it would be an uninstall, which destroys the
        // wallet AND the forwarding address in app-private storage. The owner's
        // instruction was explicit: not that.
        //
        // So this flavour is the same code with the OLD identity, purely so
        // those three can be upgraded in place. It exists to be deleted: once
        // they are migrated deliberately -- with backups, on a day someone
        // chooses -- this block and the id go with them.
        //
        // `install -r` FAILS SAFELY if the signer does not match. It refuses;
        // it does not uninstall. So attempting it costs nothing and is the
        // cheapest way to find out whether these predate the pinned debug key.
        create("legacy") {
            dimension = "role"
            applicationId = "org.pcoin.miner"
            // Must exceed whatever is installed or Android refuses the upgrade
            // as a downgrade. The three phones report 0.2.0; nothing in that era
            // went past versionCode 2, so 10 clears it with room and stays well
            // clear of the miner flavour's own numbering.
            versionCode = 22
            versionName = "0.5.3-legacy"

            buildConfigField("boolean", "MINING", "true")
            buildConfigField("int", "RPC_PORT", "9443")
        }

        // legacy IS the miner, with the old identity. It shares the miner's
        // source set rather than copying it: a duplicated MainActivity and icon
        // set would drift, and the whole point is that these phones run the same
        // app as everyone else.
        sourceSets.getByName("legacy") {
            java.srcDirs("src/miner/java")
            res.srcDirs("src/miner/res")
            jniLibs.srcDirs("src/miner/jniLibs")
        }

        create("wallet") {
            dimension = "role"
            // Free to choose: this app has never been installed anywhere, so
            // there is no wallet on any device to strand. Contrast the miner
            // above, whose id cannot move without an uninstall, and an
            // uninstall destroys the wallet in app-private data.
            //
            // NOTE this is the APP ID, not the Kotlin package. `namespace`
            // stays org.pcoin.miner for both flavours because it is only the
            // R/BuildConfig package; renaming it would touch 29 source files
            // and buy nothing a user can see.
            applicationId = "am.pc.pcoinwallet"
            // 0.2.0: the address book. Bumped on the wallet only -- the miner's
            // APK gains the AddressBook classes but nothing in it reaches them,
            // so its behaviour is byte-for-byte the same decision it was.
            // 0.2.1: audit fixes on top of the 0.2.0 already installed on the
            // treasury phone. A different binary must never report the same
            // version as the one it replaces -- that is what this comment block
            // is here for.
            // 0.2.2: the version is now on the home screen. Bumped rather than
            // reusing 0.2.1 -- an 0.2.1 APK already exists on the build machine
            // without this line, and shipping a second, different 0.2.1 while
            // adding the feature whose job is telling builds apart would be an
            // odd way to start.
            // 0.2.3: one-shot -reindex recovery, so a datadir Core refuses to
            // open repairs itself instead of leaving the wallet with no node.
            // 0.2.4: the address book survives a format bump. Wallet only --
            // the change is confined to AddressBook*, which nothing in the
            // miner reaches, so the miner's behaviour is unchanged and its
            // version stays where it is.
            // 0.2.5: QR scanning on the send screen. Wallet only -- the scanner
            // and its two libraries are scoped to this flavour.
            // 0.2.6: QR icon beside the address field, the whole address book
            // scrollable in place, and MAX. 0.2.5 already reached a phone, so
            // this is a new number rather than a second binary claiming that one.
            // 0.2.7: history rows open for details and can pay the other side.
            // 0.2.8: "Send again" no longer waits for a confirmation. A send's
            // destination comes from listtransactions and never needed the block
            // lookup that resolving a RECEIVE's inputs does; gating both on it
            // hid the button on the newest payment, which is the one most likely
            // to be repeated. Caught by opening a real unconfirmed row.
            // 0.2.9: fee tiers on the send screen (Normal/Fast/Very fast,
            // static 1/5/20 sat/vB with per-tier ceilings), and address book
            // export/import to a user-kept JSON file. The tier plumbing lands
            // in src/main but only the wallet has a send screen, so only the
            // wallet's behaviour changes and only its version moves.
            // 0.2.10: same features as 0.2.9, rebuilt for Google Play —
            // targetSdk 35 (Play refuses 34 for new submissions), CameraX
            // 1.4.2, and libbitcoind/libbitcoincli relinked with
            // -Wl,-z,max-page-size=16384 for the 16 KB page-size requirement.
            // A different binary never ships under a number that already
            // reached a phone, and 0.2.9 is on two of them.
            // 0.2.11: the selected fee tier is now a FILLED button. The
            // alpha-only difference shipped in 0.2.9 was invisible on the
            // owner's phone; a state the user cannot see is a state that does
            // not exist.
            // 0.2.12: history scrolls forever (pages of 50 via listtransactions'
            // own skip offset) instead of stopping at the first 50; and every
            // screen pads itself clear of the system bars and the keyboard.
            // targetSdk 35 made Android draw edge-to-edge and quietly turned
            // `adjustResize` into a no-op, which put the Send button under the
            // navigation bar and the keyboard over the field being typed into.
            // 0.2.13: targetSdk 36, because Play began refusing 35 on
            // 2026-09-06 -- 0.2.12 had been accepted at 35 eight days earlier.
            // And the app no longer dies when Android refuses the node
            // service a foreground start. From Android 12 that refusal is
            // raised inside MinerService.onCreate -- not at the call that
            // starts the service, where two try/catches were already waiting
            // for it -- so it reached the main thread uncaught and killed the
            // app, then START_STICKY relaunched it into the same refusal.
            // Observed on the treasury phone 2026-09-06 on the LIVE Play build.
            // 0.2.14: same fix as 0.2.13, rebuilt at targetSdk 36. 0.2.13 was
            // uploaded to a draft at targetSdk 35 before Play rejected it, and
            // a version code cannot be reused once uploaded -- so 16 is burned
            // and this is 17. 0.2.13 never reached a user.
            // 0.2.15: the node stops disappearing in the background. The app
            // never asked to be exempt from battery optimisation -- the MINER
            // flavour has since it shipped, the wallet never did -- so Android
            // killed it under memory pressure (the node's RandomX validation
            // cache alone is 256 MiB) and then DEFERRED restarting the service
            // for hours. Measured on the owner's phone 2026-09-08: killed at
            // 04:42 "to reserve free memory", restart scheduled 10 HOURS out,
            // so the balance needed a long catch-up sync every time the app
            // was opened. Plus: address-book rows no longer start a payment
            // when tapped, copy and send are icons, and history gained
            // per-row copy, an All/Sent/Received filter and search.
            // 0.2.16: a settings screen, and two things that frightened the
            // owner. (1) Restoring a funded phrase on a FRESH install said
            // "found NO transactions ... it is not the right phrase", because
            // the scan honestly returned zero from a node with no chain yet --
            // the successful-RPC version of the unknown-is-not-no trap (§7.1),
            // seen while restoring 52,658 PCN. (2) DONE after a restore closed
            // the app instead of opening the home screen, because MainActivity
            // finishes itself when there is no wallet, leaving an empty task.
            // Plus: warnings moved ABOVE THE FOLD behind a gear with a badge --
            // the battery card was below the receive address and went unseen
            // for a day -- and a configurable default sending speed.
            // 0.2.17: button padding. Setting android:background on a Button
            // REPLACES the platform background AND the padding that came with
            // it, and neither btn_ghost nor btn_primary declared any -- so
            // every wrap_content button had its text jammed against the border.
            // The weighted ones looked fine only because layout_weight
            // stretched them, which is why this survived so long. Padding now
            // lives in the two drawables, so buttons added later inherit it.
            // 0.2.18: the node stops losing its chain when the app is killed.
            // MEASURED on a real phone: synced to ~7,000, force-stopped, came
            // back with a chainstate holding ONLY GENESIS -- no corruption, no
            // error, LevelDB opened fine, tip height=0 -- and re-validated all
            // 7,000 blocks from disk. Cause: Core only writes the UTXO set when
            // the dbcache fills (never here, 0.3 MiB against 50 MB), on a clean
            // shutdown (a SIGKILL has none), or on a PERIODIC full flush, which
            // is DATABASE_FLUSH_INTERVAL = 24 HOURS. So nothing was ever
            // written. The app now forces a flush once the node leaves initial
            // block download and every 10 minutes after, and flushes when the
            // app is swiped out of Recents -- the one unclean exit Android
            // actually tells us about.
            // 0.2.19: SignRequestActivity ships (50788fa) -- a read-only review
            // screen for `pcoin:` payment requests, so the Telegram mini app can
            // compose a payment while the key stays in AndroidKeyStore. It is
            // the only activity in this flavour exported to other apps besides
            // the launcher; SendActivity stays exported="false" because a
            // payment screen any app can launch with extras is a phishing
            // surface.
            //
            // 21 is spent: 0.2.18 is published and live, and an upload consumes
            // a version code whether or not it is ever released.
            // 0.2.21 (vc 24): hardening + Play Console compliance release.
            //   - Wallet manifest overrides PROPERTY_SPECIAL_USE_FGS_SUBTYPE
            //     (no mining wording), removes REQUEST_IGNORE_BATTERY_OPTIMIZATIONS
            //     and dead ForwardActivity, and drops ScanActivity portrait lock
            //     for Android 16 large-screen support.
            //   - Android 16 predictive-back migration (SetupActivity, SendActivity),
            //     API 24-25 Process compat (fixes all 11 NewApi lint errors),
            //     off-main-thread onTaskRemoved chainstate flush, RPC -28 warmup
            //     detection, BiometricPrompt/KeyLost send lockout fix, SetupActivity
            //     phrase copy guard, and History/AddressBook/SignRequest fixes.
            // 0.3.0 (vc 25): SegWit v2 post-quantum (pc1z..., ECDSA + NIST FIPS 205
            // SLH-DSA-SHA2-128s), automatic block-24000 activation gate, 1-click
            // migration, and bundled block-24000 full node (libbitcoind.so, 16KB aligned).
            // 0.3.1 (vc 26): Fast pure-P2P initial sync (deduped RandomX PoW checks,
            // parallel header PoW verification, and buried mainnet checkpoints through
            // block 19,500 -- zero central server dependency, full local tx/UTXO verification).
            // 0.3.2 (vc 27): a pc1z address is refused until the node reports the
            // block-24000 rule as active. Until then anyone can take coins sent to
            // one, and 0.3.0 and 0.3.1 send them.
            // 0.3.3 (vc 28): bundled node built with -DENABLE_CPUMINER=OFF (no cpuminer.cpp,
            // no poolclient.cpp, no Stratum/miner RPCs) in src/wallet/jniLibs to eliminate
            // coin-miner antivirus RiskTool false positives on Google Play wallet builds.
            // 0.3.4 (vc 29): fast low-CPU sending on high-UTXO wallets (largest-first input
            // selection with Core fallback, batched gettxout verification, cached RPC cookie
            // and per-block maturing-coinbase cache, hash-free gettxoutsetinfo("none") flush)
            // plus responsive single-line button alignment across all screens (fixes narrow-screen
            // wrapping and clipping on Normal/Fast/Very fast fee buttons).
            // 0.3.5 (vc 30): Google Play In-App Updates (IMMEDIATE mode) + central oonak.ai
            // force-update gate (throttled 10m, <=4s timeout, fail-open offline except cached
            // min_version_code anti-bypass, HTTP 426 handling, non-dismissible Update Required
            // blocker with read-only recovery-phrase access). Wallet flavour only.
            // 0.3.6 (vc 31): Opt-in Material You Dynamic Color on Android 12+ (default OFF,
            // Settings -> Appearance beside System/Light/Dark, instant recreate(), semantic
            // status/incoming/warning/error colors preserved, 60-locale parity). Wallet flavour only.
            // 0.3.7 (vc 32): Bespoke Android Launcher App Shortcuts (Send PCoin, Receive / QR,
            // Scan QR) via res/xml/shortcuts.xml on launcher MainActivity, handled in both
            // onCreate and onNewIntent while preserving non-exported Send/Scan and SeedGate
            // PIN/biometric auth, adaptive-safe vector icons, and 60-locale parity. Wallet flavour only.
            versionCode = 32
            versionName = "0.3.7"

            buildConfigField("boolean", "MINING", "false")
            // The ONLY genuine collision between the two apps. bitcoind is
            // started with listen=0 so P2P 9444 is never bound, and datadirs,
            // Keystore aliases, prefs files and notification channels are all
            // per-package already. Loopback RPC is the one shared resource.
            buildConfigField("int", "RPC_PORT", "9543")
        }
    }

    // Release signing. The keystore lives OUTSIDE the repo and its location and
    // password come from signing.properties (also outside version control) or
    // from the environment, so neither is ever committed.
    //
    // This key is irreplaceable: Android refuses to upgrade an app signed with a
    // different key, so losing it would force every user to uninstall â€” and an
    // uninstall destroys the wallet stored in app data.
    val signingProps = Properties().apply {
        val f = rootProject.file("signing.properties")
        if (f.exists()) f.inputStream().use { load(it) }
    }
    val ksPath = signingProps.getProperty("storeFile") ?: System.getenv("PCOIN_KEYSTORE")
    val ksPass = signingProps.getProperty("storePassword") ?: System.getenv("PCOIN_KEYSTORE_PASSWORD")

    // The DEBUG key matters just as much as the release one here, because the
    // fleet phones run debug-signed builds and their wallets live in app data.
    //
    // Gradle's default is ~/.android/debug.keystore. That file was lost and
    // silently regenerated on 2026-08-04, which produced a build Android refused
    // to install over the existing one ("signatures do not match"). The only way
    // through would have been an uninstall, and an uninstall destroys the wallet
    // -- on a phone with no recovery phrase, that is the coins.
    //
    // So the debug key is pinned to a copy of the ORIGINAL keystore kept outside
    // the repo, exactly like the release key. If it is ever missing, the build
    // still works but silently falls back to the regenerated default, so verify
    // the signer before shipping:
    //   apksigner verify --print-certs app-debug.apk
    // must report SHA-256 de1fd65053b2448d6541c01c045b599d68344e71f82eb854895ee5cea8a510d8
    val dbgPath = signingProps.getProperty("debugStoreFile") ?: System.getenv("PCOIN_DEBUG_KEYSTORE")

    signingConfigs {
        if (ksPath != null && ksPass != null && file(ksPath).exists()) {
            create("release") {
                storeFile = file(ksPath)
                storePassword = ksPass
                keyAlias = signingProps.getProperty("keyAlias") ?: "pcoin"
                keyPassword = signingProps.getProperty("keyPassword") ?: ksPass
            }
        }
        if (dbgPath != null && file(dbgPath).exists()) {
            getByName("debug") {
                storeFile = file(dbgPath)
                storePassword = signingProps.getProperty("debugStorePassword") ?: "android"
                keyAlias = signingProps.getProperty("debugKeyAlias") ?: "androiddebugkey"
                keyPassword = signingProps.getProperty("debugKeyPassword") ?: "android"
            }
        }
    }

    buildTypes {
        getByName("debug") {
            isMinifyEnabled = false
        }
        getByName("release") {
            isMinifyEnabled = false
            // Fall back to the debug key only when no release keystore is
            // configured, so a fresh clone can still build something runnable.
            //
            // Loudly, though. A debug-signed "release" APK installs and runs
            // perfectly and is indistinguishable at a glance, but Android will
            // refuse to upgrade a properly-signed build over it later -- and the
            // only recovery is an uninstall, which destroys the wallet in
            // app-private storage. This warning is the guard the hoisted
            // `releaseKeyAvailable` at the top of this file was declared for; it
            // sat unused, so the fallback was completely silent.
            signingConfig = signingConfigs.findByName("release")
                ?: signingConfigs.getByName("debug").also {
                    logger.warn(
                        "\n" +
                            "**********************************************************************\n" +
                            "  PCoin: RELEASE build is being signed with the DEBUG key.\n" +
                            "  No usable release keystore was found.\n" +
                            "    signing.properties storeFile : ${ksPath ?: "(not set)"}\n" +
                            "    exists                       : ${ksPath?.let { p -> file(p).exists() } ?: false}\n" +
                            "  Do NOT ship this APK. See contrib/android/README.md - Signing.\n" +
                            "**********************************************************************\n"
                    )
                }
        }
    }

    packaging {
        jniLibs {
            // libbitcoind.so / libbitcoincli.so are complete PCoin executables
            // (ET_DYN PIE), not libraries. Never let AGP run `strip` on them.
            keepDebugSymbols += setOf("**/libbitcoind.so", "**/libbitcoincli.so")
            // extractNativeLibs=true -> installer unpacks them into
            // applicationInfo.nativeLibraryDir, which is on an exec-permitted
            // mount. This is the only way to exec a binary on API 29+.
            useLegacyPackaging = true
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    lint {
        // Wallet ships 60-locale native translations for Appearance / Dynamic
        // Color / release highlights while core wallet copy stays English-led.
        disable += "MissingTranslation"
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    // Material Components (DynamicColors API for opt-in Android 12+ Material You)
    // -- wallet flavour only; the sideloaded miner APK stays lean and untouched.
    "walletImplementation"("com.google.android.material:material:1.12.0")

    // The BIP39/BIP32/secp256k1 stack under org.pcoin.miner.wallet has no
    // Android imports precisely so it can be run on a plain JVM against the
    // published BIP39, BIP32 and BIP84 test vectors. Two independent
    // implementations agreeing on published vectors is the only real evidence
    // that a phrase generated here can be restored somewhere else.
    // QR SCANNING. The first dependencies this app has taken beyond core-ktx
    // and appcompat, and they are here for a reason worth stating: Qr.kt is an
    // ENCODER, and decoding is not its inverse in difficulty. A reader has to
    // find the finder patterns in a camera frame, correct perspective, sample
    // the grid, and run Reed-Solomon ERROR CORRECTION rather than generation.
    // That is well over a thousand lines of subtle code sitting directly on a
    // payment path, and a hand-rolled version's failure mode is a misread
    // address. ZXing is the reference implementation and pure Java.
    //
    // CameraX rather than Camera2: PreviewView handles the surface lifecycle,
    // rotation and the resolution dance that Camera2 makes the caller do by
    // hand, and getting that wrong shows up as a preview that is black on one
    // device and sideways on another.
    // walletImplementation, NOT implementation: the miner has no scanner, and a
    // module-level dependency lands in BOTH flavours. Declared plainly it added
    // several megabytes of camera and barcode code to an APK that never calls
    // any of it. PaymentUri stays in src/main and needs neither library, so
    // scoping these costs nothing.
    "walletImplementation"("com.google.zxing:core:3.5.3")
    // 1.4.x, NOT 1.3.x: CameraX 1.3's libimage_processing_util_jni.so is
    // 4 KB-aligned and fails Google Play's 16 KB page-size check that comes
    // with targetSdk 35. 1.4 ships 16 KB-aligned native libs.
    "walletImplementation"("androidx.camera:camera-camera2:1.4.2")
    "walletImplementation"("androidx.camera:camera-lifecycle:1.4.2")
    "walletImplementation"("androidx.camera:camera-view:1.4.2")
    // Google Play In-App Updates (IMMEDIATE mode) -- wallet flavour only;
    // the sideloaded miner APK does not distribute via Google Play.
    "walletImplementation"("com.google.android.play:app-update-ktx:2.1.0")

    testImplementation("junit:junit:4.13.2")
}
