# PCoin Wallet — release notes

## 0.3.7 (versionCode 32) — submitted 2026-12-29

Play copy (en-US; 26-language release notes submitted):

```
- Added launcher app shortcuts (long-press the app icon): Send PCoin, Receive / QR, and Scan QR.
- Security preserved: sending still requires full review and device PIN/biometric confirmation.
- Your recovery phrase, balance, and address book are untouched.
```

Adds bespoke Android Launcher App Shortcuts (`res/xml/shortcuts.xml` attached via `<meta-data android:name="android.app.shortcuts" android:resource="@xml/shortcuts" />` on launcher `.MainActivity`, wallet flavour only) for three real primary actions: **Send PCoin** (`shortcut_send`, opens `SendActivity` with empty fields; Review + `SeedGate` PIN/biometric auth strictly preserved), **Receive / QR** (`shortcut_receive`, scrolls `MainActivity` directly to `receive_card` with address & QR code), and **Scan QR** (`shortcut_scan`, opens non-exported `SendActivity` which launches `ScanActivity` to scan into compose fields while preserving Review + `SeedGate` auth). Handled cleanly in both `onCreate` and `onNewIntent` via `WalletShortcuts.kt` with intent-marker clearing, setup/force-update gate enforcement, non-exported `SendActivity`/`ScanActivity` invariants, 48dp adaptive-safe PCoin-teal vector icons (`ic_shortcut_send.xml`, `ic_shortcut_receive.xml`, `ic_shortcut_scan.xml`), and full 60-locale parity (`short <= 15`, `long <= 25`, including RTL `ar, fa, iw, ps, ur`). Passed full Gradle unit tests (`testWalletDebugUnitTest`: `298/298`, including `5/5` in `WalletShortcutsTest` and `5/5` in `WalletAppearanceTest`; `testMinerDebugUnitTest` untouched/up-to-date), `lintWalletRelease`, `targetSdk 36`, 100% 16 KB ELF alignment (`0x4000` on all 64-bit `.so` libs), miner-free binary check (`0` miner strings), release signing cert (`2dc08424...`), and live Galaxy Z Flip 5 (`SM-F731U`) `install -r` verification (`dumpsys shortcut` verified all 3 shortcuts + cold/warm shortcut launch tests with zero crashes/logcat errors). Signed AAB `PCoinWallet-release-0.3.7-vc32.aab` (`12,309,429` bytes, `SHA-256: 971f83c71027bf6bc2b624b96092a1cadcf667dd974de0b3aa247db9bcb63f9c`), Google Play production edit `18234095661140177005` (26-language release notes), validated and committed via the Publishing API.

## 0.3.6 (versionCode 31) — submitted 2026-12-29

Play copy (en-US; 26-language release notes submitted):

```
- Optional Material You Dynamic Color on Android 12+ (Settings → Appearance, off by default).
- New Appearance theme selector (System, Light, Dark) with preserved status and balance colors.
- Your recovery phrase, balance, and address book are untouched.
```

Adds opt-in Material You Dynamic Color (`com.google.android.material:material:1.12.0`, `walletImplementation` only) and a Settings → Appearance section (`System` / `Light` / `Dark` + `"Dynamic Color"` switch, default `OFF`, subtitle *"Match your wallpaper colors (Android 12+)"*, visible only on Android 12+ / API 31+, persisted under `dynamic_color_enabled`, applied via `DynamicColors.applyToActivityIfAvailable` / `DynamicColors.wrapContextIfAvailable` with `ThemeOverlay.PCoinWallet.DynamicColor` and clean `recreate()`, strictly preserving semantic incoming-green, warning-amber, and error-red colors, plus native 60-locale parity across all `values-*` folders including RTL `ar, fa, iw, ps, ur`). Passed full Gradle unit tests (`testWalletDebugUnitTest`: `293/293`, including `5/5` in `WalletAppearanceTest`; `testMinerDebugUnitTest` untouched/up-to-date), `lintVitalWalletRelease` & `lintWalletRelease`, 16 KB ELF alignment (`0x4000` on all 64-bit `.so` libs), miner-free binary check (`0` miner strings), release signing cert (`2dc08424...`), and live Android 17 (`SM-F731U` Galaxy Z Flip 5) `install -r` launch with zero logcat errors. Signed AAB `PCoinWallet-release-0.3.6-vc31.aab` (`SHA-256: 28c1290c5cd45f136b3a23922b7aa7848668f2c2c797b7e5170a3ae7399695d9`), Google Play production edit `12938850973894602169` (26-language release notes), validated and committed via the Publishing API.

## 0.3.5 (versionCode 30) — submitted 2026-12-28

Play copy (en-US):

```
- Adds Google Play In-App Updates support so critical wallet and consensus updates install smoothly.
- Adds automatic update-availability checks with offline fail-open behavior.
- Your recovery phrase, balance, and address book are untouched.
```

Adds wallet-only Google Play In-App Updates (`com.google.android.play:app-update-ktx:2.1.0`, `IMMEDIATE` mode + `DEVELOPER_TRIGGERED_UPDATE_IN_PROGRESS` resumption) backed by the central `https://oonak.ai/api/app-version` gate (throttled ~10m when unblocked, `<= 4s` timeout, fail-open offline except locally persisted `min_version_code` anti-bypass, `X-App-*` headers + HTTP 426 handling, and a non-dismissible full-screen `UpdateRequiredActivity` with `market://` -> `store_url` fallback and a Keystore-gated read-only recovery-phrase safety link). Verified live on Android 16 (`SM-F731U` Galaxy Z Flip 5): normal launch stays on `MainActivity` (unblocked), live `&preview_force=1` opens `UpdateRequiredActivity`, pressing Back cannot dismiss it, zero crashes/exceptions in logcat, and visual UI verified on-device. Passed full Gradle unit tests (`testWalletDebugUnitTest`: `288/288`, including `8/8` in `AppUpdatePolicyTest`; `testMinerDebugUnitTest` untouched/up-to-date), `lintWalletRelease`, 16 KB ELF alignment (`0x4000` on all `arm64-v8a` & `x86_64` `.so` libs), miner-free binary check (`0` miner strings), and release signing cert (`2dc08424...`). Signed AAB `PCoinWallet-release-0.3.5-vc30.aab` (`SHA-256: ade2582196e7adc9fb983b4379a72f83f92387c6cac043cba93cf5aef5d8f8f1`), Google Play production edit `11829654386103548164`, committed via the Publishing API.

## 0.3.4 (versionCode 29) — submitted 2026-12-25

Play copy (en-US):

```
- Much faster, lower-CPU sending on wallets with many mining payouts (selects the largest spendable coins first and batches input checks).
- Reduces background CPU spikes while payouts mature or chain state saves.
- Fixes button alignment and wrapping on narrow screens, including Normal / Fast / Very fast fee buttons.
- Your recovery phrase, balance, and address book are untouched.
```

Verified live on a restored 10,757-transaction / 252k-PCN wallet on Android 16 (`SM-F731U` Galaxy Z Flip 5): `500 PCN` send dropped from `351` inputs / `6.74 s` / `97%` CPU / `0.00023855 PCN` fee down to `1` input / `141 vB` / `0.42 s` CPU / `0.00000141 PCN` fee (`1.00 sat/vB`), verified exact `1.00` / `5.00` / `20.00 sat/vB` across Normal/Fast/Very fast, verified idle CPU `0.0%–3.5%`, and visually verified single-line aligned button rows across Home, Send, Settings, Activity, and Address Book. Passed full Gradle unit tests (`testWalletDebugUnitTest` + `testMinerDebugUnitTest`), `lintWalletRelease`, 16 KB ELF alignment (`0x4000`), miner-free binary check (`0` miner strings), and release signing cert (`2dc08424...`). Signed AAB `PCoinWallet-release-0.3.4-vc29.aab` (`SHA-256: dcd6f6e8a90d90a1bf92988a7fbeea439da83f03a27ec6e36db729aa77716079`), Google Play production edit `15546944788883624964`, sent through the Publishing API.

## 0.3.3 (versionCode 28) — submitted 2026-12-25

Play copy (en-US):

```
- Removes the unused CPU miner from the embedded PCoin node so the wallet package contains only wallet and node code.
- Same PCoin v1.5.1 node and block-24,000 readiness; your recovery phrase, balance, and address book are untouched.
```

Cross-compiled `wallet` flavor native binaries with `-DENABLE_CPUMINER=OFF` (excludes `src/node/cpuminer.cpp`, `src/node/poolclient.cpp`, and all 4 mining RPCs) to eliminate VirusTotal RiskTool/Miner false detections. Verified `0` miner/Stratum strings in `libbitcoind.so` (`13,339,752` bytes) and `libbitcoincli.so` (`1,164,072` bytes), 16 KB alignment (`0x4000`), release signing certificate (`2dc08424...`), and full Gradle unit tests (`testWalletDebugUnitTest`). Signed AAB `PCoinWallet-release-0.3.3-vc28.aab` (`SHA-256: 81d8da906e1ecfaecc515bf832b441aab40724154c88976d17caed9997a6239f`), Google Play production edit `08618389897983426896`, sent through the Publishing API.

## 0.3.2 (versionCode 27) — submitted 2026-12-23

Play copy (en-US):

```
- Addresses that start with pc1z are refused until block 24,000 (about 4 January 2027). Before that block, anyone could take coins sent to one.
- Contains the PCoin v1.5.1 node, which closes four published security holes in the software it is built on.
```

Tried on the Z Flip 5 (Android 16): setup, the node synced inside the app, a valid `pc1z…` address is refused with the reason, a `pc1q…` address goes on to the balance check, no crash. All native libraries are 16 KB-aligned. Signed AAB `pcoin-wallet-0.3.2.aab` (`SHA-256: c4da1abf5d4bbb2bee21b45fc45f149288682e6f5e8d43d89bb1bd5064d390af`), Google Play production edit `13439571994012399237`, sent through the Publishing API.

## 0.3.1 (versionCode 26) — submitted 2026-12-05

Play copy (en-US):

```
- Up to 60x faster initial blockchain sync (~1 minute instead of ~1 hour on fresh installs)
- Pure peer-to-peer optimization (deduped & parallel RandomX verification plus buried mainnet checkpoints) — zero central server dependency, full local verification
- Includes post-quantum SegWit v2 (pc1z) readiness for block 24,000 activation
```

Verified on real Android 16 hardware (`SM-F731U` Galaxy Z Flip 5): fresh install Block `0 -> 19,651` (`Up to date`) completed in **64 seconds wall-clock** (`37s` CPU, `29.7°C`, zero crashes, zero RPC stalls) vs **1h 04m 36s** on `0.3.0 (vc 25)` on Pixel 4a. Signed AAB: `PCoinWallet-release-0.3.1-vc26.aab` (`SHA-256: 336b8d3c10d196ee1092fad55bdd774f079b8bd024bf261e8c5b0eb8347a3ae7`, Google Play production edit `04900786938909344411` + release-notes edit `09297302835530529557`, `status: completed`).

## 0.3.0 (versionCode 25) — submitted 2026-12-04

Play copy (en-US):

```
Quantum-resistant SegWit v2 (pc1z) upgrade:
- Adds lattice-free, hash-based post-quantum support (ECDSA + NIST FIPS 205 SLH-DSA-SHA2-128s) scheduled for mainnet block 24,000.
- Smooth upgrade: your wallet, recovery phrase, saved addresses, and pc1q receiving stay completely untouched before block 24,000.
- After block 24,000, unlocks pc1z receiving and 1-click migration using your same recovery phrase.
- Bundles the updated block-24,000 full node.
```

Verified on real Android 16 hardware (`SM-F731U` Galaxy Z Flip 5): caught and fixed a fresh-install `MainActivity.onDestroy()` crash (`lateinit gate` before `SetupActivity` redirect, commit `a7544d2`), then verified fresh install, 12-word restore, live 16 KB-aligned `libbitcoind.so` startup/sync, Send/History/Address Book/Settings screens, and in-place `adb install -r` upgrade preserving the wallet cleanly.

## 0.2.21 (versionCode 24) — submitted 2026-11-24

Play copy (en-US):

```
Stability, Android 16, and payment-flow fixes:
- Fixes a background service crash and hang when returning to the app or stopping the node.
- Fixes chainstate saving when swiping the app out of Recents, plus live warmup progress.
- Full Android 16 support: predictive back guards during setup/sending, edge-to-edge padding on payment-request and QR scanner screens, and large-screen orientation support.
- Fixes unlock/send edge cases, history refresh and pagination, and address book updates.
```

## 0.2.14 (versionCode 17) — submitted 2026-09-06

Play copy (en-US):

```
Fixes a crash: the app could close by itself when Android restarted its node service in the background. It now shuts that service down cleanly and starts it again when you open the app.

Your wallet, your recovery phrase and your saved addresses are untouched by this update.
```

The bug, in full: from Android 12 a foreground service may not be STARTED while
the app is in the background, and the refusal is not raised where you would look
for it. `startForegroundService()` returns normally; the refusal arrives inside
`MinerService.onCreate` as `ForegroundServiceStartNotAllowedException`, on the
main thread, where nothing caught it. `onStartCommand` returned `START_STICKY`,
so Android relaunched the service into the identical refusal. Seen on the
owner's phone on the LIVE 0.2.12 build: two FATAL EXCEPTIONs 19 s apart, no
reboot involved.

Two `try`/`catch` blocks were *already* wrapped around the calls that start this
service, both commented "Android 12 may refuse". **Both are on the wrong side of
the process boundary and had never caught anything.** The guard now lives in
`goForeground`, which returns false instead of throwing, and `onStartCommand`
returns `START_NOT_STICKY` once refused so the relaunch loop cannot form.

**0.2.13 (versionCode 16) exists but never reached a user** — Play rejected it
for targetSdk 35 (see SUBMISSION.md trap 5), and the code was burned by the
upload (trap 8), so the same fix shipped as 0.2.14 at targetSdk 36.

## 0.2.12 (versionCode 15) — submitted 2026-08-31, LIVE since 2026-09-04

Play copy (en-US):

```
First public release: a non-custodial PCoin (PCN) wallet that runs a full node on your phone. Send and receive PCN, choose your network fee, scan QR codes, keep a private address book you can export and import, and back everything up with a 12-word recovery phrase.
```

What actually changed on the way to this build:

| Version | Change |
|---|---|
| 0.2.9 (13) | Fee tiers on the send screen — Normal 1, Fast 5, Very fast 20 sat/vB, with per-tier safety ceilings; address book export/import to a JSON file |
| 0.2.10 (13) | Rebuilt for Play: targetSdk 35, CameraX 1.4.2, node relinked 16 KB-aligned |
| 0.2.11 (14) | Selected fee tier is a FILLED button — the alpha-only difference was invisible on a real phone |
| 0.2.12 (15) | History scrolls forever (pages of 50 via `listtransactions` skip) instead of stopping at 50; every screen pads clear of the system bars and keyboard |

## Version numbering

`versionCode` must increase on **every** build that leaves this machine, even
when only metadata changed. Two different binaries reporting one version has
already happened once in this project and cost a day of confusion.

The `miner` flavour has its own independent numbering; a shared-code fix that
changes both apps' behaviour must bump both.
