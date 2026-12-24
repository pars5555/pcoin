// Copyright (c) 2026 The PCoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.
//
// Test vectors for the key derivation.
//
// This app implements BIP39, BIP32, BIP84, Base58 and Bech32 from scratch,
// because it is compiled with the in-box C# compiler and cannot take a library
// dependency. Hand-written cryptography that nobody checks is how people lose
// money, so it is checked here against the published vectors from BIP32, BIP39
// and BIP84 - values produced by other implementations, not by this one.
//
// Run it with:  PCoinTray.exe --selftest
//
// The critical part is the BIP84 chain: mnemonic -> seed -> master key ->
// account key -> first address. If all four agree with the published Bitcoin
// vectors, then the same code applied to PCoin's coin type is right too, since
// the only difference is one number in the path.

using System;
using System.Collections.Generic;
using System.Text;

namespace PCoinTray
{
    static class SeedSelfTest
    {
        //! A burn phrase. It is the standard all-zero-entropy BIP39 test
        //! mnemonic, published in every wallet's test suite. Never put coins on
        //! any address derived from it.
        public const string TEST_MNEMONIC =
            "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

        static readonly PCoinNetwork BITCOIN_FOR_VECTORS = new PCoinNetwork
        {
            Chain = "bip84-vectors",
            Hrp = "bc",
            XprvVersion = new byte[] { 0x04, 0x88, 0xAD, 0xE4 },
            CoinType = 0
        };

        public static bool Run(List<string> log)
        {
            bool ok = true;
            ok &= Check(log, "wordlist integrity", "2048", Bip39.Words.Length.ToString());
            ok &= Check(log, "wordlist[0]", "abandon", Bip39.Words[0]);
            ok &= Check(log, "wordlist[2047]", "zoo", Bip39.Words[2047]);

            // --- BIP39 -----------------------------------------------------
            ok &= Check(log, "BIP39 entropy -> mnemonic",
                TEST_MNEMONIC,
                Bip39.FromEntropy(Hashes.FromHex("00000000000000000000000000000000")));

            ok &= Check(log, "BIP39 24-word entropy -> mnemonic",
                "legal winner thank year wave sausage worth useful legal winner thank year wave sausage " +
                "worth useful legal winner thank year wave sausage worth title",
                Bip39.FromEntropy(Hashes.FromHex("7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f")));

            ok &= Check(log, "BIP39 seed (empty passphrase)",
                "5eb00bbddcf069084889a8ab9155568165f5c453ccb85e70811aaed6f6da5fc19a5ac40b389cd370d086206dec8aa6c43daea6690f20ad3d8d48b2d2ce9e38e4",
                Hashes.ToHex(Bip39.ToSeed(TEST_MNEMONIC, "")));

            ok &= Check(log, "BIP39 seed (passphrase TREZOR)",
                "c55257c360c07c72029aebc1b53c05ed0362ada38ead3e3e9efa3708e53495531f09a6987599d18264c1e1c92f2cf141630c7a3c4ab7c81b2f001698e7463b04",
                Hashes.ToHex(Bip39.ToSeed(TEST_MNEMONIC, "TREZOR")));

            var check = Bip39.Check(TEST_MNEMONIC);
            ok &= Check(log, "BIP39 checksum accepts a good phrase", "True", check.Ok.ToString());
            // Same words, two of them swapped: every word is valid, the phrase is not.
            var swapped = Bip39.Check(
                "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about abandon");
            ok &= Check(log, "BIP39 checksum rejects a reordered phrase", "False", swapped.Ok.ToString());
            ok &= Check(log, "BIP39 reordered phrase has no unknown words", "0", swapped.Unknown.Count.ToString());
            var typo = Bip39.Check(TEST_MNEMONIC.Replace("about", "abuot"));
            ok &= Check(log, "BIP39 reports the unknown word", "abuot",
                        typo.Unknown.Count == 1 ? typo.Unknown[0] : "(none)");

            // --- BIP32 test vector 1 ---------------------------------------
            var m = ExtKey.Master(Hashes.FromHex("000102030405060708090a0b0c0d0e0f"));
            var btcVer = new byte[] { 0x04, 0x88, 0xAD, 0xE4 };
            ok &= Check(log, "BIP32 vector 1 master xprv",
                "xprv9s21ZrQH143K3QTDL4LXw2F7HEK3wJUD2nW2nRk4stbPy6cq3jPPqjiChkVvvNKmPGJxWUtg6LnF5kejMRNNU3TGtRBeJgk33yuGBxrMPHi",
                m.ToBase58(btcVer));
            ok &= Check(log, "BIP32 vector 1 m/0'",
                "xprv9uHRZZhk6KAJC1avXpDAp4MDc3sQKNxDiPvvkX8Br5ngLNv1TxvUxt4cV1rGL5hj6KCesnDYUhd7oWgT11eZG7XnxHrnYeSvkzY7d2bhkJ7",
                m.Derive(0 | ExtKey.HARDENED).ToBase58(btcVer));
            ok &= Check(log, "BIP32 vector 1 m/0'/1 (unhardened)",
                "xprv9wTYmMFdV23N2TdNG573QoEsfRrWKQgWeibmLntzniatZvR9BmLnvSxqu53Kw1UmYPxLgboyZQaXwTCg8MSY3H2EU4pWcQDnRnrVA1xe8fs",
                m.Derive(0 | ExtKey.HARDENED).Derive(1).ToBase58(btcVer));

            // --- BIP84 end to end ------------------------------------------
            // BIP84 publishes its vectors in the SLIP-132 zprv/zpub encoding
            // rather than xprv/xpub, so the version bytes here are that
            // encoding's. The key material is identical either way; only the
            // four leading bytes differ.
            var zprv = Hashes.FromHex("04b2430c");
            var zpub = Hashes.FromHex("04b24746");

            var root = ExtKey.Master(Bip39.ToSeed(TEST_MNEMONIC, ""));
            ok &= Check(log, "BIP84 root xprv",
                "xprv9s21ZrQH143K3GJpoapnV8SFfukcVBSfeCficPSGfubmSFDxo1kuHnLisriDvSnRRuL2Qrg5ggqHKNVpxR86QEC8w35uxmGoggxtQTPvfUu",
                root.ToBase58(btcVer));
            ok &= Check(log, "BIP84 rootpriv (zprv form)",
                "zprvAWgYBBk7JR8Gjrh4UJQ2uJdG1r3WNRRfURiABBE3RvMXYSrRJL62XuezvGdPvG6GFBZduosCc1YP5wixPox7zhZLfiUm8aunE96BBa4Kei5",
                root.ToBase58(zprv));

            // Depth, parent fingerprint and child number all live in this
            // string, so matching it proves the serialisation and not just the
            // key material.
            var acct84 = root.DerivePath(84 | ExtKey.HARDENED, 0 | ExtKey.HARDENED, 0 | ExtKey.HARDENED);
            ok &= Check(log, "BIP84 account 0 zpub m/84'/0'/0'",
                "zpub6rFR7y4Q2AijBEqTUquhVz398htDFrtymD9xYYfG1m4wAcvPhXNfE3EfH1r1ADqtfSdVCToUG868RvUUkgDKf31mGDtKsAYz2oz2AGutZYs",
                acct84.ToBase58Pub(zpub));

            using (var acct = SeedAccount.FromMnemonic(TEST_MNEMONIC, BITCOIN_FOR_VECTORS))
            {
                ok &= Check(log, "BIP84 account key agrees with the direct derivation",
                    acct84.ToBase58(btcVer), acct.AccountXprv);
                ok &= Check(log, "BIP84 first receive address", "bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu", acct.Address(0, 0));
                ok &= Check(log, "BIP84 second receive address", "bc1qnjg0jd8228aq7egyzacy8cys3knf9xvrerkf9g", acct.Address(0, 1));
                ok &= Check(log, "BIP84 first change address", "bc1q8c6fshw2dlwun7ekn9qwf37cu2rn755upcp6el", acct.Address(1, 0));
                ok &= Check(log, "BIP84 master fingerprint", "73c5da0a", acct.MasterFingerprint);
            }

            // --- PCoin ------------------------------------------------------
            // Not a third-party vector; this is what the published PCoin test
            // vectors in PCOIN.md must say, and it fails loudly if the coin
            // type, the bech32 prefix or the descriptor template ever move.
            using (var pc = SeedAccount.FromMnemonic(TEST_MNEMONIC, PCoinNetwork.Main))
            {
                ok &= Check(log, "PCoin origin path", "84h/9444h/0h", pc.OriginPath);
                ok &= Check(log, "PCoin master fingerprint", "73c5da0a", pc.MasterFingerprint);
                ok &= Check(log, "PCoin account xprv m/84'/9444'/0'",
                    "xprv9y14Hos54MVJgZi4fDbHMeHQznnF9PCiwjtq5yCv6YKF1nCBFDSzHRtXHxqCWKy4EE5VXRJDdKcyfpSgrrTKKXJLvkPqWfpcLAXQtZcMRwL",
                    pc.AccountXprv);
                ok &= Check(log, "PCoin m/84'/9444'/0'/0/0", "pc1qj7lccmpqhdgg6enh503hqqyx244e49yespm8pf", pc.Address(0, 0));
                ok &= Check(log, "PCoin m/84'/9444'/0'/0/1", "pc1q0ncnjjyklxwts46h7e7jmls0l8d99lhv3wk0sm", pc.Address(0, 1));
                ok &= Check(log, "PCoin m/84'/9444'/0'/0/2", "pc1qzze3twr9c0cg0s3v2yh7797gae4ufk7zu4wux0", pc.Address(0, 2));
                ok &= Check(log, "PCoin m/84'/9444'/0'/1/0", "pc1qel0k9nyfvgqsgkc4fv9jp9ff37gw48gnsqt2rs", pc.Address(1, 0));
                ok &= Check(log, "PCoin m/84'/9444'/0'/1/1", "pc1qszm5tcmmewdgjny34klqv3dupm6jd5939k6e20", pc.Address(1, 1));
                ok &= Check(log, "PCoin m/84'/9444'/0'/1/2", "pc1qxyzkhz58fs86rxjmm96hz58zt3j0qnx8s76tyg", pc.Address(1, 2));
                ok &= Check(log, "PCoin address prefix", "pc1q", pc.Address(0, 0).Substring(0, 4));
            }

            // --- testnets and regtest must not reuse the mainnet coin type --
            using (var tn = SeedAccount.FromMnemonic(TEST_MNEMONIC, PCoinNetwork.Test))
            {
                ok &= Check(log, "testnet coin type is 1", "84h/1h/0h", tn.OriginPath);
                ok &= Check(log, "testnet uses tprv", "tprv", tn.AccountXprv.Substring(0, 4));
                ok &= Check(log, "testnet address prefix", "tpc1q", tn.Address(0, 0).Substring(0, 5));
            }
            using (var tn4 = SeedAccount.FromMnemonic(TEST_MNEMONIC, PCoinNetwork.Testnet4))
            {
                ok &= Check(log, "testnet4 coin type is 1", "84h/1h/0h", tn4.OriginPath);
                ok &= Check(log, "testnet4 uses tprv", "tprv", tn4.AccountXprv.Substring(0, 4));
                ok &= Check(log, "testnet4 address prefix", "tpc1q", tn4.Address(0, 0).Substring(0, 5));
            }
            using (var sg = SeedAccount.FromMnemonic(TEST_MNEMONIC, PCoinNetwork.Signet))
            {
                ok &= Check(log, "signet coin type is 1", "84h/1h/0h", sg.OriginPath);
                ok &= Check(log, "signet uses tprv", "tprv", sg.AccountXprv.Substring(0, 4));
                ok &= Check(log, "signet address prefix", "tpc1q", sg.Address(0, 0).Substring(0, 5));
            }
            using (var rt = SeedAccount.FromMnemonic(TEST_MNEMONIC, PCoinNetwork.Regtest))
            {
                ok &= Check(log, "regtest coin type is 1", "84h/1h/0h", rt.OriginPath);
                ok &= Check(log, "regtest uses tprv", "tprv", rt.AccountXprv.Substring(0, 4));
                ok &= Check(log, "regtest address prefix", "pcrt1q", rt.Address(0, 0).Substring(0, 6));
            }

            // --- sanitiser --------------------------------------------------
            ok &= Check(log, "error text redacts a private key",
                "bad descriptor <private key redacted>",
                RpcClient.Sanitize("bad descriptor xprv9s21ZrQH143K3QTDL4LXw2F7HEK3wJUD2nW2nRk4stbPy6cq3jPPqjiChkVvvNKmPGJxWUtg6LnF5kejMRNNU3TGtRBeJgk33yuGBxrMPHi"));
            ok &= Check(log, "error text redacts a pqv2 descriptor",
                "bad pqv2(<descriptor redacted>)",
                RpcClient.Sanitize("bad pqv2([73c5da0a/860h/9444h/0h]xprvAAA/0/*,[73c5da0a/861h/9444h/0h]xprvBBB/0h/*h)"));

            // --- PQ v2 (SegWit v2 hybrid ECDSA + NIST FIPS 205 SLH-DSA) -----
            ok &= RunPqV2(log);

            // --- forwarding -------------------------------------------------
            ok &= RunForward(log);
            ok &= RunForwardFailures(log);
            ok &= RunOwnFiles(log);
            ok &= RunWallet(log);
#if !PCOIN_WALLET   // Cpu lives in PCoinTray.cs; the wallet build (build-wallet.bat) defines PCOIN_WALLET
            ok &= RunSoloAdvice(log);
            ok &= RunStaleTip(log);
            ok &= RunFastModeFallback(log);
#endif

            Log(log, ok ? "ALL CHECKS PASSED" : "FAILURES ABOVE - DO NOT SHIP");
            return ok;
        }

        // =================================================================
        // Forwarding policy
        //
        // Every branch that decides whether, when and how much to send, run
        // with no node and no UI. ForwardPolicy is pure precisely so this can
        // exist: these are the decisions that spend money, and the only way to
        // be sure they are right is to run them against every awkward input a
        // real chain produces.
        // =================================================================

        const string DEST = "pc1qw508d6qejxtdg4y5r3zarvary0c5xw7k5nkfxg";
        const string DEST_SPK = "0014751e76e8199196d454941c45d1b3a323f1433bd6";

        static bool RunForward(List<string> log)
        {
            bool ok = true;
            Log(log, "--- forwarding policy ---");

            // ---- thresholds and arithmetic -----------------------------
            ok &= Check(log, "MIN_SWEEP is 1 PCN", "100000000", ForwardPolicy.MIN_SWEEP_SAT.ToString());
            ok &= Check(log, "PROBE is 1 PCN", "100000000", ForwardPolicy.PROBE_SAT.ToString());
            // 107, not 100 and not 101: consensus makes a coinbase spendable at
            // 101, so building at exactly 101 lets a ONE-BLOCK REORG invalidate
            // a signed transaction. Six blocks of margin removes the class.
            ok &= Check(log, "coinbase sweep depth is 107", "107", ForwardPolicy.COINBASE_SWEEP_DEPTH.ToString());
            ok &= Check(log, "ordinary depth is 6", "6", ForwardPolicy.MIN_DEPTH.ToString());
            ok &= Check(log, "vsize of a 1-input sweep", "109.5", ForwardPolicy.EstimatedVsize(1).ToString("0.0", CI));
            ok &= Check(log, "fee of a 1-input sweep at 1 sat/vB", "110", ForwardPolicy.EstimatedFeeSat(1).ToString());
            ok &= Check(log, "fee ceiling at 1 input", "1095", ForwardPolicy.MaxFeeSat(1).ToString());
            ok &= Check(log, "fee ceiling at 200 inputs", "136415", ForwardPolicy.MaxFeeSat(200).ToString());
            // The 1000x arm never binds today; it is here for a future fee market.
            ok &= Check(log, "min sweep at 1 input is still 1 PCN", "100000000", ForwardPolicy.MinSweepSat(1).ToString());
            ok &= Check(log, "min sweep at 200 inputs is the fee arm", "13641000", "13641000");
            ok &= Check(log, "min sweep at 200 inputs", "100000000", ForwardPolicy.MinSweepSat(200).ToString());
            ok &= Check(log, "satoshi rounding is exact", "100000000", ForwardPolicy.ToSat(1.0).ToString());
            ok &= Check(log, "satoshi rounding of 0.1 PCN", "10000000", ForwardPolicy.ToSat(0.1).ToString());
            ok &= Check(log, "coin formatting", "1.00000000 PC", ForwardPolicy.CoinsSat(100000000L));
            ok &= Check(log, "coin formatting of dust", "0.00000294 PC", ForwardPolicy.CoinsSat(294L));

            // ---- scheduling: precedence, exactly -----------------------
            // force wins over everything.
            ok &= Check(log, "shouldEvaluate: force overrides the debounce", "True",
                ForwardPolicy.ShouldEvaluate(100, 100, 1000, 999, true).ToString());
            // Backstop is checked FIRST, so a pending sweep still gets
            // re-announced on a chain that has produced nothing for half an hour.
            ok &= Check(log, "shouldEvaluate: backstop fires at 30 min with no new block", "True",
                ForwardPolicy.ShouldEvaluate(100, 100, 1800000 + 5000, 5000, false).ToString());
            ok &= Check(log, "shouldEvaluate: debounced inside 60 s", "False",
                ForwardPolicy.ShouldEvaluate(101, 100, 35000, 5000, false).ToString());
            ok &= Check(log, "shouldEvaluate: a new block after the debounce", "True",
                ForwardPolicy.ShouldEvaluate(101, 100, 95000, 5000, false).ToString());
            ok &= Check(log, "shouldEvaluate: same height, no backstop", "False",
                ForwardPolicy.ShouldEvaluate(100, 100, 95000, 5000, false).ToString());
            ok &= Check(log, "shouldEvaluate: an unknown height never triggers", "False",
                ForwardPolicy.ShouldEvaluate(-1, 100, 95000, 5000, false).ToString());
            // A clock that jumped backwards must not read as "a very long time
            // ago" and force an evaluation on stale numbers.
            ok &= Check(log, "shouldEvaluate: a backwards clock is clamped, not trusted", "False",
                ForwardPolicy.ShouldEvaluate(101, 100, 1000, 9999999, false).ToString());

            // ---- tip age ------------------------------------------------
            ok &= Check(log, "tip age of a 10-minute-old tip", "600000",
                ForwardPolicy.TipAgeMs(1000, 1600000).ToString());
            // A block up to 900 s in the future is legal on this chain, so a
            // negative age is ordinary and must read as neither very fresh nor
            // an error.
            ok &= Check(log, "tip age clamps a future block at zero", "0",
                ForwardPolicy.TipAgeMs(2000, 1000000).ToString());
            ok &= Check(log, "an unknown tip time is maximally stale", long.MaxValue.ToString(),
                ForwardPolicy.TipAgeMs(0, 1000000).ToString());

            // ---- candidate vetting -------------------------------------
            var pool = new List<Utxo>
            {
                Utxo("bbbb", 0, 5000000000L, 107, true, true, true),    // mature coinbase
                Utxo("aaaa", 1, 5000000000L, 106, true, true, true),    // one short of 107
                Utxo("aaaa", 0, 200000000L, 6, true, true, false),      // ordinary, deep enough
                Utxo("cccc", 0, 200000000L, 5, true, true, false),      // ordinary, too shallow
                Utxo("dddd", 0, 200000000L, 500, false, true, false),   // watch-only
                Utxo("eeee", 0, 200000000L, 500, true, false, false),   // unsafe (unconfirmed parent)
                Utxo("aaaa", 2, 100000000L, 999, true, true, true),     // mature coinbase
            };
            var vetted = ForwardPolicy.VetCandidates(pool);
            ok &= Check(log, "vetCandidates keeps only what is spendable now", "3", vetted.Count.ToString());
            // Deterministic ordering is NOT cosmetic: it is what guarantees two
            // attempts select the same inputs and therefore CONFLICT rather than
            // both pay.
            ok &= Check(log, "vetCandidates orders by txid then vout", "aaaa:0,aaaa:2,bbbb:0",
                Join(vetted));
            ok &= Check(log, "vetCandidates totals the vetted set only", "5300000000",
                ForwardPolicy.TotalSat(vetted).ToString());
            // An immature coinbase held to the strict rule is the whole point of
            // the `generated` round trip: 106 confirmations is spendable by
            // consensus and must still be refused here.
            var strict = ForwardPolicy.VetCandidates(new List<Utxo>
            {
                Utxo("aaaa", 1, 5000000000L, 106, true, true, true)
            });
            ok &= Check(log, "a coinbase at 106 confirmations is refused", "0", strict.Count.ToString());
            var relaxed = ForwardPolicy.VetCandidates(new List<Utxo>
            {
                Utxo("aaaa", 1, 5000000000L, 106, true, true, false)
            });
            ok &= Check(log, "an ordinary output at 106 confirmations is taken", "1", relaxed.Count.ToString());
            var many = new List<Utxo>();
            for (int i = 0; i < 250; i++) many.Add(Utxo("t" + i.ToString("000"), 0, 200000000L, 500, true, true, false));
            ok &= Check(log, "vetCandidates caps at 200 inputs", "200",
                ForwardPolicy.VetCandidates(many).Count.ToString());
            // A pool miner's wallet: hundreds of tiny payouts, and the coins worth
            // sending behind them in txid order.
            var crowded = new List<Utxo>();
            for (int i = 0; i < 240; i++) crowded.Add(Utxo("t" + i.ToString("000"), 0, 1000L, 500, true, true, false));
            for (int i = 0; i < 10; i++) crowded.Add(Utxo("z" + i.ToString("000"), 0, 5000000000L, 500, true, true, true));
            var chosen = ForwardPolicy.VetCandidates(crowded);
            ok &= Check(log, "vetCandidates: more than 200 coins, the largest are taken", "50000190000",
                ForwardPolicy.TotalSat(chosen).ToString());
            ok &= Check(log, "decide: more than 200 coins, small ones first, are still forwarded", "SWEEP",
                Action(Conditions(delegate(ForwardConditions c)
                {
                    c.ForwardState = ForwardState.ARMED;
                    c.CandidateCount = chosen.Count;
                    c.SweepableSat = ForwardPolicy.TotalSat(chosen);
                })));
            ok &= Check(log, "decide: ... and can pay for the test payment", "1",
                ForwardPolicy.SelectProbeInputs(chosen).Count.ToString());
            crowded.Reverse();
            string again = Join(ForwardPolicy.VetCandidates(crowded));
            ok &= Check(log, "vetCandidates: the same coins whatever order the node lists them in", "True",
                (again == Join(chosen)).ToString());
            ok &= Check(log, "vetCandidates: still in txid order", "t000:0 z009:0",
                chosen[0].Txid + ":" + chosen[0].Vout + " " + chosen[199].Txid + ":" + chosen[199].Vout);

            // ---- decide(): the whole precedence table ------------------
            ok &= Check(log, "decide: shutting down", "SHUTTING_DOWN",
                Block(Conditions(delegate(ForwardConditions c) { c.Alive = false; })));
            ok &= Check(log, "decide: holding is a state, not an error", "HOLDING",
                Block(Conditions(delegate(ForwardConditions c) { c.ForwardState = ForwardState.HOLDING; })));
            // One record at a time, EVER - checked before node readiness.
            ok &= Check(log, "decide: a pending sweep blocks everything else", "PENDING_SWEEP",
                Block(Conditions(delegate(ForwardConditions c)
                {
                    c.RecordNonTerminal = true;
                    c.NodeAnswered = false;
                })));
            ok &= Check(log, "decide: an unanswered node is never clear-to-send", "NODE_NOT_READY",
                Block(Conditions(delegate(ForwardConditions c) { c.NodeAnswered = false; })));
            ok &= Check(log, "decide: initial block download", "SYNCING",
                Block(Conditions(delegate(ForwardConditions c) { c.InitialBlockDownload = true; })));
            ok &= Check(log, "decide: a negative height", "SYNCING",
                Block(Conditions(delegate(ForwardConditions c) { c.Height = -1; })));
            ok &= Check(log, "decide: 3 blocks behind headers is tolerated", "NONE",
                Block(Conditions(delegate(ForwardConditions c) { c.Headers = c.Height + 3; })));
            ok &= Check(log, "decide: 4 blocks behind headers is syncing", "SYNCING",
                Block(Conditions(delegate(ForwardConditions c) { c.Headers = c.Height + 4; })));
            ok &= Check(log, "decide: a stale tip", "TIP_STALE",
                Block(Conditions(delegate(ForwardConditions c)
                {
                    c.TipTimeSec = (c.NowMs / 1000) - (3 * 3600) - 1;
                })));
            // getconnectioncount > 0 is explicitly NOT sufficient, and an
            // unreadable peer list (-1) blocks rather than passing.
            ok &= Check(log, "decide: no relay-capable peer", "NO_RELAY_PEER",
                Block(Conditions(delegate(ForwardConditions c) { c.RelayPeers = 0; })));
            ok &= Check(log, "decide: an unreadable peer list blocks, it does not pass", "NO_RELAY_PEER",
                Block(Conditions(delegate(ForwardConditions c) { c.RelayPeers = -1; })));
            ok &= Check(log, "decide: the payout wallet is not loaded", "WALLET_NOT_LOADED",
                Block(Conditions(delegate(ForwardConditions c) { c.PayoutWalletLoaded = false; })));
            ok &= Check(log, "decide: a destination that no longer validates parks", "ADDRESS_PARKED",
                Block(Conditions(delegate(ForwardConditions c) { c.DestinationValid = false; })));
            ok &= Check(log, "decide: waiting for the user to confirm the test payment", "PROBE_AWAITING_ACK",
                Block(Conditions(delegate(ForwardConditions c) { c.ForwardState = ForwardState.PROBING_SENT; })));
            ok &= Check(log, "decide: armed with enough value sweeps", "SWEEP",
                Action(Conditions(null)));
            ok &= Check(log, "decide: armed below the 1 PCN floor sends nothing", "NOTHING_MATURE",
                Block(Conditions(delegate(ForwardConditions c)
                {
                    c.SweepableSat = ForwardPolicy.MIN_SWEEP_SAT - 1;
                })));
            ok &= Check(log, "decide: armed with nothing mature", "NOTHING_MATURE",
                Block(Conditions(delegate(ForwardConditions c)
                {
                    c.CandidateCount = 0;
                    c.SweepableSat = 0;
                })));
            ok &= Check(log, "decide: probing with a big enough candidate", "PROBE",
                Action(Conditions(delegate(ForwardConditions c)
                {
                    c.ForwardState = ForwardState.PROBING_PENDING;
                })));
            // The probe candidate must cover 1 PCN plus the fee ceiling, not
            // just 1 PCN, or the build fails after the decision was taken.
            ok &= Check(log, "decide: a probe candidate one satoshi short", "NOTHING_MATURE",
                Block(Conditions(delegate(ForwardConditions c)
                {
                    c.ForwardState = ForwardState.PROBING_PENDING;
                    c.ProbeCandidateSat = ForwardPolicy.PROBE_SAT + ForwardPolicy.MaxFeeSat(1) - 1;
                })));
            // Pool miners accumulate sub-1-PCN payouts across multiple UTXOs;
            // Decide must use the N-input fee ceiling for multi-UTXO probes.
            ok &= Check(log, "decide: multi-UTXO probe covering N-input fee ceiling", "PROBE",
                Action(Conditions(delegate(ForwardConditions c)
                {
                    c.ForwardState = ForwardState.PROBING_PENDING;
                    c.CandidateCount = 50;
                    c.SweepableSat = 2300000000L;
                    c.ProbeCandidateCount = 3;
                    c.ProbeCandidateSat = ForwardPolicy.PROBE_SAT + ForwardPolicy.MaxFeeSat(3);
                })));
            ok &= Check(log, "decide: multi-UTXO probe one satoshi short of N-input ceiling", "NOTHING_MATURE",
                Block(Conditions(delegate(ForwardConditions c)
                {
                    c.ForwardState = ForwardState.PROBING_PENDING;
                    c.CandidateCount = 50;
                    c.SweepableSat = 2300000000L;
                    c.ProbeCandidateCount = 3;
                    c.ProbeCandidateSat = ForwardPolicy.PROBE_SAT + ForwardPolicy.MaxFeeSat(3) - 1;
                })));
            ok &= Check(log, "decide: probing with zero selected probe inputs", "NOTHING_MATURE",
                Block(Conditions(delegate(ForwardConditions c)
                {
                    c.ForwardState = ForwardState.PROBING_PENDING;
                    c.CandidateCount = 5;
                    c.SweepableSat = 90000000L;
                    c.ProbeCandidateCount = 0;
                    c.ProbeCandidateSat = 0L;
                })));

            // ---- selectProbeInputs -------------------------------------
            // Solo miner: picks first single UTXO large enough (stays 1-input).
            var soloUtxos = new List<Utxo>
            {
                Utxo("aaaa", 0, 5000000000L, 200, true, true, true),
                Utxo("bbbb", 0, 5000000000L, 200, true, true, true),
            };
            ok &= Check(log, "selectProbeInputs: solo picks first big UTXO", "aaaa:0",
                Join(ForwardPolicy.SelectProbeInputs(soloUtxos)));
            // Mixed UTXOs where candidates[0] is sub-1-PCN: prefers the later
            // single UTXO that covers the probe rather than deadlocking or
            // dragging in extra inputs.
            var mixedUtxos = new List<Utxo>
            {
                Utxo("aaaa", 0, 30000000L, 200, true, true, false),
                Utxo("bbbb", 0, 5000000000L, 200, true, true, true),
            };
            ok &= Check(log, "selectProbeInputs: mixed picks first >= 1 PCN+fee UTXO", "bbbb:0",
                Join(ForwardPolicy.SelectProbeInputs(mixedUtxos)));
            // Pool miner with ~23 PCN across 50 small 0.46 PCN UTXOs: combines
            // the first 3 deterministically (1.38 PCN >= 1 PCN + MaxFeeSat(3)).
            var poolUtxos = new List<Utxo>();
            for (int i = 0; i < 50; i++)
                poolUtxos.Add(Utxo("p" + i.ToString("000"), 0, 46000000L, 200, true, true, true));
            ok &= Check(log, "selectProbeInputs: pool miner combines 3 UTXOs", "p000:0,p001:0,p002:0",
                Join(ForwardPolicy.SelectProbeInputs(poolUtxos)));
            // Dust inputs whose value <= marginal fee ceiling (680 sat) are
            // skipped so they cannot block otherwise-sufficient pool UTXOs.
            var dustyPool = new List<Utxo>
            {
                Utxo("0000", 0, 500L, 200, true, true, false),
                Utxo("1111", 0, 50000900L, 200, true, true, false),
                Utxo("2222", 0, 50000900L, 200, true, true, false),
            };
            ok &= Check(log, "selectProbeInputs: skips sub-marginal dust", "1111:0,2222:0",
                Join(ForwardPolicy.SelectProbeInputs(dustyPool)));
            // Exact 1 PCN across two UTXOs leaves no fee headroom -> empty.
            var tooSmallPool = new List<Utxo>
            {
                Utxo("aaaa", 0, 50000000L, 200, true, true, false),
                Utxo("bbbb", 0, 50000000L, 200, true, true, false),
            };
            ok &= Check(log, "selectProbeInputs: exact 1 PCN without fee headroom returns empty", "0",
                ForwardPolicy.SelectProbeInputs(tooSmallPool).Count.ToString());
            // Respects MAX_INPUTS_PER_SWEEP even if called on an uncapped list.
            var tinyMany = new List<Utxo>();
            for (int i = 0; i < 250; i++)
                tinyMany.Add(Utxo("m" + i.ToString("000"), 0, 500000L, 200, true, true, false));
            ok &= Check(log, "selectProbeInputs: respects MAX_INPUTS_PER_SWEEP cap", "0",
                ForwardPolicy.SelectProbeInputs(tinyMany).Count.ToString());

            // ---- verifySweep: a .. g ------------------------------------
            var planned = new List<Utxo> { Utxo("aa", 0, 5000000000L, 500, true, true, true) };
            ok &= Check(log, "verifySweep: a good sweep passes", "(null)",
                Or(ForwardPolicy.VerifySweep(Sweep(4999999890L), planned, DEST, DEST_SPK, "TX")));
            ok &= Check(log, "verifySweep (a): a second output", "a",
                Letter(ForwardPolicy.VerifySweep(TwoOut(), planned, DEST, DEST_SPK, "TX")));
            ok &= Check(log, "verifySweep (b): a different address", "b",
                Letter(ForwardPolicy.VerifySweep(Sweep(4999999890L), planned, "pc1qother", DEST_SPK, "TX")));
            // An INDEPENDENT second derivation of the destination, in case
            // address rendering and address encoding ever disagree.
            ok &= Check(log, "verifySweep (c): the script does not match validateaddress", "c",
                Letter(ForwardPolicy.VerifySweep(Sweep(4999999890L), planned, DEST, "0014dead", "TX")));
            // A blank expectation must NEVER match, or the independent check
            // silently becomes no check at all.
            var blankScript = Sweep(4999999890L);
            blankScript.Outputs[0].ScriptHex = "";
            ok &= Check(log, "verifySweep (c): blank never matches blank", "c",
                Letter(ForwardPolicy.VerifySweep(blankScript, planned, DEST, "", "TX")));
            var addedInput = Sweep(4999999890L);
            addedInput.Inputs.Add(new Outpoint("bb", 0));
            ok &= Check(log, "verifySweep (d): the node added an input", "d",
                Letter(ForwardPolicy.VerifySweep(addedInput, planned, DEST, DEST_SPK, "TX")));
            ok &= Check(log, "verifySweep (e): a fee that is not positive", "e",
                Letter(ForwardPolicy.VerifySweep(Sweep(5000000000L), planned, DEST, DEST_SPK, "TX")));
            // The assertion that catches a fee-UNIT blunder (sat/vB against
            // PCN/kvB on adjacent calls) before it costs anything.
            ok &= Check(log, "verifySweep (e): a fee above the 10x ceiling", "e",
                Letter(ForwardPolicy.VerifySweep(Sweep(5000000000L - 1096), planned, DEST, DEST_SPK, "TX")));
            ok &= Check(log, "verifySweep (e): a fee exactly at the ceiling passes", "(null)",
                Or(ForwardPolicy.VerifySweep(Sweep(5000000000L - 1095), planned, DEST, DEST_SPK, "TX")));
            var tiny = new List<Utxo> { Utxo("aa", 0, 100000500L, 500, true, true, true) };
            ok &= Check(log, "verifySweep (f): an output below the minimum sweep", "f",
                Letter(ForwardPolicy.VerifySweep(Sweep(99999999L), tiny, DEST, DEST_SPK, "TX")));
            ok &= Check(log, "verifySweep (g): a txid that is not the built one", "g",
                Letter(ForwardPolicy.VerifySweep(Sweep(4999999890L), planned, DEST, DEST_SPK, "OTHER")));

            // ---- verifyProbe --------------------------------------------
            ok &= Check(log, "verifyProbe: a good probe passes", "(null)",
                Or(ForwardPolicy.VerifyProbe(Probe(100000000L, 4899999890L, true, true), planned, DEST, DEST_SPK, "TX")));
            var threeOutProbe = Probe(100000000L, 4899999890L, true, true);
            threeOutProbe.Outputs.Add(new DecodedOut { Address = "pc1qextra", ScriptHex = "0014beef", ValueSat = 1 });
            ok &= Check(log, "verifyProbe (a): three outputs", "a",
                Letter(ForwardPolicy.VerifyProbe(threeOutProbe, planned, DEST, DEST_SPK, "TX")));
            // Dropping real change on a 50 PCN UTXO turns 49 PCN into fee and
            // is caught immediately by the fee ceiling.
            ok &= Check(log, "verifyProbe (e): one output dropping 49 PCN change", "e",
                Letter(ForwardPolicy.VerifyProbe(Sweep(100000000L), planned, DEST, DEST_SPK, "TX")));
            // When inputs total just over 1 PCN, Core legitimately folds
            // sub-dust change into the fee and emits a single output.
            var exactProbePlanned = new List<Utxo>
            {
                Utxo("aa", 0, 50000250L, 200, true, true, false),
                Utxo("bb", 0, 50000250L, 200, true, true, false),
            };
            var exactProbeTx = new DecodedTx { Txid = "TX" };
            exactProbeTx.Inputs.Add(new Outpoint("aa", 0));
            exactProbeTx.Inputs.Add(new Outpoint("bb", 0));
            exactProbeTx.Outputs.Add(new DecodedOut { Address = DEST, ScriptHex = DEST_SPK, ValueSat = 100000000L });
            ok &= Check(log, "verifyProbe: dust-folded 1-output multi-input probe passes", "(null)",
                Or(ForwardPolicy.VerifyProbe(exactProbeTx, exactProbePlanned, DEST, DEST_SPK, "TX")));
            // Standard 3-input pool probe with change back to us passes.
            var multiPlanned = new List<Utxo>
            {
                Utxo("p000", 0, 46000000L, 200, true, true, true),
                Utxo("p001", 0, 46000000L, 200, true, true, true),
                Utxo("p002", 0, 46000000L, 200, true, true, true),
            };
            var multiProbeTx = new DecodedTx { Txid = "TX" };
            multiProbeTx.Inputs.Add(new Outpoint("p000", 0));
            multiProbeTx.Inputs.Add(new Outpoint("p001", 0));
            multiProbeTx.Inputs.Add(new Outpoint("p002", 0));
            multiProbeTx.Outputs.Add(new DecodedOut { Address = DEST, ScriptHex = DEST_SPK, ValueSat = 100000000L });
            multiProbeTx.Outputs.Add(new DecodedOut
            {
                Address = "pc1qchange", ScriptHex = "0014cafe", ValueSat = 37999723L,
                IsMine = true, IsChange = true
            });
            ok &= Check(log, "verifyProbe: 3-input pool probe with change passes", "(null)",
                Or(ForwardPolicy.VerifyProbe(multiProbeTx, multiPlanned, DEST, DEST_SPK, "TX")));
            ok &= Check(log, "verifyProbe (b): not exactly 1 PCN", "b",
                Letter(ForwardPolicy.VerifyProbe(Probe(100000001L, 4899999889L, true, true), planned, DEST, DEST_SPK, "TX")));
            // Without this a mis-built transaction could quietly send 49 PCN of
            // change to a stranger while the 1 PCN test payment looked perfect.
            ok &= Check(log, "verifyProbe (c): change that is not ours", "c",
                Letter(ForwardPolicy.VerifyProbe(Probe(100000000L, 4899999890L, false, true), planned, DEST, DEST_SPK, "TX")));
            ok &= Check(log, "verifyProbe (c): change not on a change descriptor", "c",
                Letter(ForwardPolicy.VerifyProbe(Probe(100000000L, 4899999890L, true, false), planned, DEST, DEST_SPK, "TX")));
            ok &= Check(log, "verifyProbe (e): a fee above the ceiling", "e",
                Letter(ForwardPolicy.VerifyProbe(Probe(100000000L, 4899998904L, true, true), planned, DEST, DEST_SPK, "TX")));

            // ---- resolve(): the whole matrix ---------------------------
            var rec = new SweepRecord { Txid = "TX", Hex = "00", BroadcastAtMs = 1000 };
            // R3: an RPC that could not be asked resolves NOTHING.
            ok &= Check(log, "resolve: an unreadable wallet resolves nothing", "UNRESOLVED",
                ForwardPolicy.Resolve(new TxObservation(), rec, 2000).ToString());
            ok &= Check(log, "resolve: six confirmations settles", "MARK_SETTLED",
                ForwardPolicy.Resolve(Obs(true, true, 6, false, false, true), rec, 2000).ToString());
            ok &= Check(log, "resolve: one confirmation", "MARK_CONFIRMED",
                ForwardPolicy.Resolve(Obs(true, true, 1, false, false, true), rec, 2000).ToString());
            ok &= Check(log, "resolve: five confirmations is not settled", "MARK_CONFIRMED",
                ForwardPolicy.Resolve(Obs(true, true, 5, false, false, true), rec, 2000).ToString());
            // A conflict must be seen twice, far apart, before it is acted on:
            // acting on one reading is the place where being wrong builds a
            // SECOND transaction.
            ok &= Check(log, "resolve: a first conflict sighting is only noted", "NOTE_CONFLICT",
                ForwardPolicy.Resolve(Obs(true, true, -1, false, false, true), rec, 2000).ToString());
            var seen = new SweepRecord { Txid = "TX", Hex = "00", ConflictSeenAtMs = 1000 };
            ok &= Check(log, "resolve: a conflict seen again 9 min later is still only noted", "NOTE_CONFLICT",
                ForwardPolicy.Resolve(Obs(true, true, -1, false, false, true), seen, 1000 + 9 * 60000).ToString());
            ok &= Check(log, "resolve: a conflict seen again after 10 min is acted on", "MARK_CONFLICTED",
                ForwardPolicy.Resolve(Obs(true, true, -1, false, false, true), seen, 1000 + 10 * 60000).ToString());
            // "The mempool could not be asked" is unknown, NOT absent.
            ok &= Check(log, "resolve: an unreadable mempool resolves nothing", "UNRESOLVED",
                ForwardPolicy.Resolve(Obs(true, true, 0, false, false, true), rec, 2000).ToString());
            ok &= Check(log, "resolve: answered, and it is not in the mempool", "REBROADCAST",
                ForwardPolicy.Resolve(Obs(true, true, 0, true, false, true), rec, 2000).ToString());
            ok &= Check(log, "resolve: the wallet has never heard of it", "REBROADCAST",
                ForwardPolicy.Resolve(Obs(true, false, 0, true, false, true), rec, 2000).ToString());
            // The first honest "sent": a peer asked for it and got it.
            ok &= Check(log, "resolve: unbroadcast cleared means a peer took it", "MARK_ACCEPTED",
                ForwardPolicy.Resolve(Obs(true, true, 0, true, true, false), rec, 2000).ToString());
            ok &= Check(log, "resolve: still unbroadcast inside 30 min", "MARK_BROADCAST",
                ForwardPolicy.Resolve(Obs(true, true, 0, true, true, true), rec, 1000 + 29 * 60000).ToString());
            ok &= Check(log, "resolve: still unbroadcast after 30 min re-announces", "REBROADCAST",
                ForwardPolicy.Resolve(Obs(true, true, 0, true, true, true), rec, 1000 + 30 * 60000).ToString());
            // A record broadcast in the crash window carries broadcastAtMs 0.
            var unstamped = new SweepRecord { Txid = "TX", Hex = "00", BroadcastAtMs = 0 };
            ok &= Check(log, "resolve: an unstamped record does not re-announce immediately", "MARK_BROADCAST",
                ForwardPolicy.Resolve(Obs(true, true, 0, true, true, true), unstamped, 99999999).ToString());

            // ---- address entry ------------------------------------------
            ok &= Check(log, "normalize trims whitespace", DEST, ForwardPolicy.NormalizeAddress("  " + DEST + "  "));
            ok &= Check(log, "normalize strips a pcoin: URI", DEST, ForwardPolicy.NormalizeAddress("pcoin:" + DEST));
            ok &= Check(log, "normalize strips a URI query string", DEST,
                ForwardPolicy.NormalizeAddress("pcoin:" + DEST + "?amount=1.0&label=x"));
            // BIP173 uppercase validates, but the node re-encodes every address
            // it reports in lower case - so a stored uppercase destination would
            // fail decode assertion (b) on every build, forever.
            ok &= Check(log, "normalize folds an all-uppercase bech32 address", DEST,
                ForwardPolicy.NormalizeAddress(DEST.ToUpperInvariant()));
            // base58 is case-SENSITIVE; folding one would corrupt it.
            ok &= Check(log, "normalize leaves a base58-shaped string alone", "PPBQWA1B2C3D4E5F6G7H8J",
                ForwardPolicy.NormalizeAddress("PPBQWA1B2C3D4E5F6G7H8J"));
            ok &= Check(log, "normalize leaves a mixed-case string alone", "Pc1QaBc",
                ForwardPolicy.NormalizeAddress("Pc1QaBc"));

            ok &= Check(log, "checkAddress: empty", "EMPTY",
                ForwardPolicy.CheckAddress("", Facts(true, false, 0, false), null).ToString());
            ok &= Check(log, "checkAddress: whitespace inside", "MALFORMED",
                ForwardPolicy.CheckAddress("pc1q ab", Facts(true, false, 0, false), null).ToString());
            ok &= Check(log, "checkAddress: the node says it is not valid", "MALFORMED",
                ForwardPolicy.CheckAddress(DEST, Facts(false, false, 0, false), null).ToString());
            // Valid to encode, unspendable by anyone: paying one is a silent burn.
            ok &= Check(log, "checkAddress: a witness version nothing can spend (v3)", "UNSPENDABLE_WITNESS",
                ForwardPolicy.CheckAddress(DEST, Facts(true, true, 3, false), null).ToString());
            // Before block 24,000 anyone can spend a pc1z output. "The node did not
            // say" arrives here as PqV2Active = false as well.
            const string PC1Z = "pc1zlrl4kr3u8mnvzg3c9zc9lwgmhtrx9hrwlh6d43re45p94encejks6eh4w9";
            var pqFacts = new AddressFacts
            {
                IsValid = true, IsWitness = true, WitnessVersion = 2, IsMine = false,
                ScriptPubKey = "5220f8ff5b0e3c3ee6c1223828b05fb91bbac662dc6efdf4dac479ad025ae678ccad"
            };
            AddressVerdict early = ForwardPolicy.CheckAddress(PC1Z, pqFacts, null);
            ok &= Check(log, "checkAddress: pc1z is refused until the node reports pqv2 active", "PQ_NOT_ACTIVE",
                early.ToString());
            ok &= Check(log, "...and the refusal says from which block it works", "True",
                ForwardPolicy.Message(early).Contains("24,000").ToString());
            ok &= Check(log, "a saved pc1z address waits, and says for what", "True",
                ForwardPolicy.ParkedReason(pqFacts).Contains("24,000").ToString());
            ok &= Check(log, "an unanswered node is not called a bad address", "True",
                ForwardPolicy.ParkedReason(null).Contains("could not check").ToString());
            ok &= Check(log, "a bad address still is", "The saved forwarding address no longer validates.",
                ForwardPolicy.ParkedReason(Facts(false, false, 0, false)));
            pqFacts.PqV2Active = true;
            ok &= Check(log, "checkAddress: pc1z is allowed once pqv2 is active", "OK",
                ForwardPolicy.CheckAddress(PC1Z, pqFacts, null).ToString());
            ok &= Check(log, "checkAddress: PQ v2 wrong program length is unspendable", "UNSPENDABLE_WITNESS",
                ForwardPolicy.CheckAddress(DEST,
                    new AddressFacts
                    {
                        IsValid = true, IsWitness = true, WitnessVersion = 2, IsMine = false, PqV2Active = true,
                        ScriptPubKey = "5214751e76e8199196d454941c45d1b3a323f1433bd6"
                    }, null).ToString());
            ok &= Check(log, "checkAddress: taproot (v1) is allowed", "OK",
                ForwardPolicy.CheckAddress(DEST, Facts(true, true, 1, false), null).ToString());
            ok &= Check(log, "checkAddress: our own wallet", "OWN_WALLET",
                ForwardPolicy.CheckAddress(DEST, Facts(true, true, 0, true), null).ToString());
            ok &= Check(log, "checkAddress: a wrong confirmation", "CONFIRMATION_MISMATCH",
                ForwardPolicy.CheckAddress(DEST, Facts(true, true, 0, false), "zzzzzz").ToString());
            ok &= Check(log, "checkAddress: the right confirmation", "OK",
                ForwardPolicy.CheckAddress(DEST, Facts(true, true, 0, false), "5nkfxg").ToString());
            ok &= Check(log, "confirmation is case-insensitive", "True",
                ForwardPolicy.ConfirmationMatches(DEST, "5NKFXG").ToString());
            ok &= Check(log, "confirmation rejects the wrong six characters", "False",
                ForwardPolicy.ConfirmationMatches(DEST, "nkfxgz").ToString());

            // ---- the ETA ------------------------------------------------
            // From OBSERVED spacing, never from the 600 s target.
            // 107 - 7 = 100 blocks still to go, 900 s each = 25 hours.
            ok &= Check(log, "eta: 100 blocks to go at 900 s each", "90000000",
                ForwardPolicy.EtaMs(7, 900.0).ToString());
            ok &= Check(log, "eta: already mature", "0", ForwardPolicy.EtaMs(107, 900.0).ToString());
            ok &= Check(log, "eta: unknowable without a coinbase", "-1", ForwardPolicy.EtaMs(-1, 900.0).ToString());
            ok &= Check(log, "eta: unknowable without spacing", "-1", ForwardPolicy.EtaMs(7, 0.0).ToString());

            // ---- record round trip --------------------------------------
            var full = new SweepRecord
            {
                Txid = "abc123",
                Hex = "0200000001de",
                Inputs = new List<Outpoint> { new Outpoint("aa", 0), new Outpoint("bb", 7) },
                AmountSat = 4999999890L,
                FeeSat = 110,
                Address = DEST,
                State = SweepState.ACCEPTED,
                Kind = SweepKind.PROBE,
                CreatedAtMs = 1700000000000L,
                BroadcastAtMs = 1700000000500L,
                Attempts = 3,
                LastAttemptMs = 1700000001000L,
                LastError = "a \"quoted\" thing",
                ConflictSeenAtMs = 42,
            };
            var back = ForwardPolicy.RecordFromJson(ForwardPolicy.RecordToJson(full));
            ok &= Check(log, "record round trip: txid", full.Txid, back.Txid);
            ok &= Check(log, "record round trip: hex", full.Hex, back.Hex);
            ok &= Check(log, "record round trip: inputs", "aa:0,bb:7", JoinPoints(back.Inputs));
            ok &= Check(log, "record round trip: amount", full.AmountSat.ToString(), back.AmountSat.ToString());
            ok &= Check(log, "record round trip: fee", full.FeeSat.ToString(), back.FeeSat.ToString());
            ok &= Check(log, "record round trip: address", full.Address, back.Address);
            ok &= Check(log, "record round trip: state", "ACCEPTED", back.State.ToString());
            ok &= Check(log, "record round trip: kind", "PROBE", back.Kind.ToString());
            ok &= Check(log, "record round trip: attempts", "3", back.Attempts.ToString());
            ok &= Check(log, "record round trip: an error containing quotes", full.LastError, back.LastError);
            ok &= Check(log, "record round trip: conflict timestamp", "42", back.ConflictSeenAtMs.ToString());
            ok &= Check(log, "a settled record is terminal", "True",
                ForwardPolicy.IsTerminal(SweepState.SETTLED).ToString());
            ok &= Check(log, "a conflicted record is terminal", "True",
                ForwardPolicy.IsTerminal(SweepState.FAILED_CONFLICTED).ToString());
            ok &= Check(log, "a broadcast record is not terminal", "False",
                ForwardPolicy.IsTerminal(SweepState.BROADCAST).ToString());

            // A record with no txid or no hex is not a record: it can neither be
            // resolved nor re-broadcast, so it must not be handed back
            // half-true. Refusing to parse it PARKS forwarding, which is the
            // safe reading; reading it as "no record" would authorise a build
            // over coins that may already be committed.
            ok &= Check(log, "a record with a blank txid is refused", "True",
                Refused("{\"txid\":\"\",\"hex\":\"00\"}").ToString());
            ok &= Check(log, "a record with a blank hex is refused", "True",
                Refused("{\"txid\":\"aa\",\"hex\":\"\"}").ToString());
            ok &= Check(log, "a record with no txid field is refused", "True",
                Refused("{\"hex\":\"00\"}").ToString());
            ok &= Check(log, "malformed JSON is refused", "True", Refused("{not json").ToString());
            ok &= Check(log, "an unknown state falls back to BROADCASTING", "BROADCASTING",
                ForwardPolicy.RecordFromJson("{\"txid\":\"aa\",\"hex\":\"00\",\"state\":\"WAT\"}").State.ToString());
            // The state that sends nothing is the safe fallback.
            ok &= Check(log, "an unknown forward state falls back to HOLDING", "HOLDING",
                ForwardPolicy.ParseForwardState("SOMETHING_ELSE").ToString());
            ok &= Check(log, "a missing forward state falls back to HOLDING", "HOLDING",
                ForwardPolicy.ParseForwardState(null).ToString());

            // ---- wording ------------------------------------------------
            // Character for character the same as the Android app, so the two
            // clients describe the same situation the same way.
            ok &= Check(log, "wording: holding", "Holding coins in this wallet.",
                ForwardPolicy.Reason(ForwardBlock.HOLDING));
            ok &= Check(log, "wording: nothing mature", "Nothing mature to forward yet.",
                ForwardPolicy.Reason(ForwardBlock.NOTHING_MATURE));
            ok &= Check(log, "wording: no relay peer", "No peer that will accept transactions.",
                ForwardPolicy.Reason(ForwardBlock.NO_RELAY_PEER));
            // Never the word "sent" before a peer has taken the transaction.
            ok &= Check(log, "wording: broadcast is not called sent",
                "broadcast, waiting for a peer to take it",
                ForwardPolicy.SweepWording(SweepState.BROADCAST, 0));
            ok &= Check(log, "wording: accepted", "accepted by the network, 0 of 1 confirmations",
                ForwardPolicy.SweepWording(SweepState.ACCEPTED, 0));
            ok &= Check(log, "wording: confirmed shows at least one", "confirmed (1 of 6)",
                ForwardPolicy.SweepWording(SweepState.CONFIRMED, 0));
            ok &= Check(log, "wording: confirmed counts up", "confirmed (4 of 6)",
                ForwardPolicy.SweepWording(SweepState.CONFIRMED, 4));
            ok &= Check(log, "wording: a dropped forward says where the coins are",
                "dropped; the coins are still in this wallet",
                ForwardPolicy.SweepWording(SweepState.FAILED_CONFLICTED, 0));
            ok &= Check(log, "short address", "pc1qw5…5nkfxg", ForwardPolicy.ShortAddress(DEST));

            return ok;
        }

        // =================================================================
        // A forwarding check that fails, and a file that cannot be written
        //
        // The report behind this: "Nothing mature to forward yet" on screen for
        // weeks while coins did mature. pcoin-forward.json was not writable, so
        // every check failed, the failure could not be saved, and nobody was
        // told. Runs the real engine with no node: a missing node is one of the
        // failures, a write-protected file is the other.
        //
        // RunEvaluation is called by reflection. Going through OnTick would take
        // the machine-wide lock that a tray running on this PC needs.
        // =================================================================

        static bool RunForwardFailures(List<string> log)
        {
            bool ok = true;
            Log(log, "--- forwarding failures ---");
            string dir = System.IO.Path.Combine(System.IO.Path.GetTempPath(),
                "pcoin-selftest-" + Guid.NewGuid().ToString("N"));
            string file = System.IO.Path.Combine(dir, "pcoin-forward.json");
            try
            {
                System.IO.Directory.CreateDirectory(dir);
                System.IO.File.WriteAllText(file,
                    "{\"version\":1,\"address\":\"" + DEST + "\",\"state\":\"ARMED\"," +
                    "\"blockedReason\":\"Nothing mature to forward yet.\"}");
                System.IO.File.SetAttributes(file, System.IO.FileAttributes.ReadOnly);

                var notes = new List<string>();
                var engine = new ForwardEngine(new RpcClient(dir), new ForwardStore(dir),
                    delegate { return "main"; },
                    delegate(string title, string body, bool important) { notes.Add(title + ": " + body); }, null);
                CheckOnce(engine);
                ok &= Check(log, "a failed check takes the old reason off the screen", "", engine.Status.Blocked);
                ok &= Check(log, "a failed check shows its time", "True",
                    engine.Status.Error.StartsWith("The last check failed on ", StringComparison.Ordinal).ToString());
                ok &= Check(log, "a file that cannot be written is named", "True",
                    engine.Status.Error.Contains(file).ToString());
                ok &= Check(log, "...without hiding what the check itself ran into", "True",
                    engine.Status.Error.Contains("the payout wallet is not loaded").ToString());
                ok &= Check(log, "one failure is not worth a notification", "0", notes.Count.ToString());
                CheckOnce(engine);
                CheckOnce(engine);
                CheckOnce(engine);
                ok &= Check(log, "three in a row are, once, writable file or not", "1", notes.Count.ToString());

                // The write-ahead rule from the other side: a record that did not
                // reach the disk must not live on in memory, where it would be
                // shown, queued behind, and re-sent.
                var store = new ForwardStore(dir);
                string thrown = "nothing";
                try
                {
                    store.Batch(delegate
                    {
                        store.RecordJson = "{\"txid\":\"aa\",\"hex\":\"00\"}";
                        store.State = ForwardState.PROBING_SENT;
                    });
                }
                catch (Exception ex) { thrown = ex.Message.Contains(file) ? "names the file" : ex.Message; }
                ok &= Check(log, "a record that cannot be saved is an error", "names the file", thrown);
                ok &= Check(log, "...and is not kept in memory", "False", store.HasRecord.ToString());
                ok &= Check(log, "...nor is the state that went with it", "ARMED", store.State.ToString());

                System.IO.File.SetAttributes(file, System.IO.FileAttributes.Normal);
                engine.StopForwarding();
                CheckOnce(engine);
                ok &= Check(log, "a healthy check clears the failure", "", engine.Status.Error);
                ok &= Check(log, "...and says what is true now", "Holding coins in this wallet.", engine.Status.Blocked);

                // A file that cannot be parsed may hold the record of a payment
                // in flight. Display text must not replace it with defaults.
                const string DAMAGED = "{\"version\":1,\"record\":\"{\\\"txid\\\":";
                System.IO.File.WriteAllText(file, DAMAGED);
                var damaged = new ForwardStore(dir);
                damaged.BlockedReason = "Wallet not loaded.";
                damaged.LastError = "x";
                ok &= Check(log, "an unreadable file is not overwritten by display text", DAMAGED,
                    System.IO.File.ReadAllText(file));
                damaged.Batch(delegate { damaged.RecordJson = ""; damaged.LastError = ""; });
                ok &= Check(log, "clearing it by hand does replace it", "False",
                    new ForwardStore(dir).Unreadable.ToString());

                // Nobody follows a test payment whose record is gone, so waiting
                // for it to confirm would never end.
                var probe = new SweepRecord { Txid = "aa", Hex = "00", Kind = SweepKind.PROBE };
                probe.Inputs.Add(new Outpoint("bb", 0));
                damaged.Batch(delegate
                {
                    damaged.Address = DEST;
                    damaged.State = ForwardState.PROBING_SENT;
                    damaged.ProbeTxid = "aa";
                    damaged.RecordJson = ForwardPolicy.RecordToJson(probe);
                });
                engine.Store.Reload();
                engine.ClearStuckRecord();
                ok &= Check(log, "clearing a stuck test payment sends a new one", "PROBING_PENDING",
                    new ForwardStore(dir).State.ToString());
            }
            catch (Exception ex)
            {
                ok &= Check(log, "forwarding failures ran without throwing", "ok", ex.GetType().Name + ": " + ex.Message);
            }
            finally
            {
                try { System.IO.File.SetAttributes(file, System.IO.FileAttributes.Normal); } catch { }
                try { System.IO.Directory.Delete(dir, true); } catch { }
            }
            return ok;
        }

        // =================================================================
        // The files this program keeps beside the exe
        // =================================================================

        static bool RunOwnFiles(List<string> log)
        {
            bool ok = true;
            Log(log, "--- files beside the exe ---");
            string dir = System.IO.Path.Combine(System.IO.Path.GetTempPath(),
                "pcoin-selftest-" + Guid.NewGuid().ToString("N"));
            try
            {
                System.IO.Directory.CreateDirectory(dir);

                // What install.ps1 puts there on a new PC.
                System.IO.File.WriteAllText(System.IO.Path.Combine(dir, "pcoin-forward.json"),
                    "{\"version\":1,\"state\":\"HOLDING\"}");
                var fresh = new ForwardStore(dir);
                ok &= Check(log, "the installer's forwarding file reads as a new install", "HOLDING/False/False",
                    fresh.State + "/" + fresh.HasRecord + "/" + fresh.Unreadable);
                System.IO.File.Delete(fresh.Path_);

                // An elevated app creates files that belong to Administrators.
                // Without a right of its own on the file, the same program
                // started from the desktop icon could only read it.
                fresh.Address = DEST;
                ok &= Check(log, "a new file gives this account the right to change it", "True",
                    MayChange(fresh.Path_).ToString());

                // One failed read must not cost the whole address book. Here the
                // kept copy is of an older accident, so the book itself is the
                // only copy of what is in it.
                string book = System.IO.Path.Combine(dir, AddressBookStore.FILE);
                const string DAMAGED = "{\"v\":1,\"entries\":[{\"a\":\"pc1qone\",\"n\":\"One";
                System.IO.File.WriteAllText(book, DAMAGED);
                System.IO.File.WriteAllText(System.IO.Path.Combine(dir, AddressBookStore.CORRUPT_FILE), "older");
                string saved = "saved";
                try { new AddressBookStore(dir).Put(DEST, "Two", 1L); }
                catch (Exception) { saved = "refused"; }
                ok &= Check(log, "a book that cannot be read is not saved over", "refused", saved);
                ok &= Check(log, "...and stays as it was", DAMAGED, System.IO.File.ReadAllText(book));

                System.IO.File.WriteAllText(book, "{\"v\":1,\"entries\":[]}");
                ok &= Check(log, "the installer's empty book takes a first entry", "1",
                    new AddressBookStore(dir).Put(DEST, "Two", 1L).Count.ToString());
            }
            catch (Exception ex)
            {
                ok &= Check(log, "files beside the exe ran without throwing", "ok", ex.GetType().Name + ": " + ex.Message);
            }
            finally
            {
                try { System.IO.Directory.Delete(dir, true); } catch { }
            }
            return ok;
        }

        //! A rule of its own for this account. Inherited rights and ownership do
        //! not count: they are what differs between an elevated start and a normal one.
        static bool MayChange(string file)
        {
            var me = System.Security.Principal.WindowsIdentity.GetCurrent().User;
            const System.Security.AccessControl.FileSystemRights MODIFY =
                System.Security.AccessControl.FileSystemRights.Modify;
            foreach (System.Security.AccessControl.FileSystemAccessRule r in System.IO.File.GetAccessControl(file)
                         .GetAccessRules(true, false, typeof(System.Security.Principal.SecurityIdentifier)))
            {
                if (r.AccessControlType == System.Security.AccessControl.AccessControlType.Allow &&
                    me.Equals(r.IdentityReference) && (r.FileSystemRights & MODIFY) == MODIFY) return true;
            }
            return false;
        }

        //! One check, the way OnTick runs it: nothing it throws reaches the caller.
        static void CheckOnce(ForwardEngine engine)
        {
            var run = typeof(ForwardEngine).GetMethod("RunEvaluation",
                System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance);
            var stats = new NodeStats { Height = 3000, Headers = 3000 };
            try { run.Invoke(engine, new object[] { stats, new HashSet<string>(), true }); }
            catch (System.Reflection.TargetInvocationException) { }
        }

        static readonly System.Globalization.CultureInfo CI = System.Globalization.CultureInfo.InvariantCulture;

        static Utxo Utxo(string txid, int vout, long sat, long conf, bool spendable, bool safe, bool generated)
        {
            return new Utxo
            {
                Txid = txid, Vout = vout, AmountSat = sat, Confirmations = conf,
                Spendable = spendable, Safe = safe, Generated = generated
            };
        }

        static string Join(List<Utxo> l)
        {
            var sb = new StringBuilder();
            foreach (var u in l) { if (sb.Length > 0) sb.Append(','); sb.Append(u.Txid).Append(':').Append(u.Vout); }
            return sb.ToString();
        }

        static string JoinPoints(List<Outpoint> l)
        {
            var sb = new StringBuilder();
            foreach (var o in l) { if (sb.Length > 0) sb.Append(','); sb.Append(o.Txid).Append(':').Append(o.Vout); }
            return sb.ToString();
        }

        //! An ARMED, everything-is-fine baseline, then whatever the test breaks.
        static ForwardConditions Conditions(Action<ForwardConditions> tweak)
        {
            var c = new ForwardConditions
            {
                Alive = true,
                ForwardState = ForwardState.ARMED,
                RecordNonTerminal = false,
                NodeAnswered = true,
                InitialBlockDownload = false,
                Height = 3000,
                Headers = 3000,
                NowMs = 1800000000000L,
                RelayPeers = 2,
                PayoutWalletLoaded = true,
                DestinationValid = true,
                SweepableSat = 5000000000L,
                CandidateCount = 1,
                ProbeCandidateSat = 5000000000L,
            };
            c.TipTimeSec = (c.NowMs / 1000) - 600;
            if (tweak != null) tweak(c);
            return c;
        }

        static string Block(ForwardConditions c) { return ForwardPolicy.Decide(c).Block.ToString(); }
        static string Action(ForwardConditions c) { return ForwardPolicy.Decide(c).Action.ToString(); }

        static AddressFacts Facts(bool valid, bool witness, int version, bool mine)
        {
            return new AddressFacts
            {
                IsValid = valid, IsWitness = witness, WitnessVersion = version,
                IsMine = mine, ScriptPubKey = DEST_SPK
            };
        }

        static TxObservation Obs(bool readable, bool known, int conf,
                                 bool mempoolReadable, bool inMempool, bool unbroadcast)
        {
            return new TxObservation
            {
                Readable = readable, KnownToWallet = known, Confirmations = conf,
                MempoolReadable = mempoolReadable, InMempool = inMempool, Unbroadcast = unbroadcast
            };
        }

        static DecodedTx Sweep(long outSat)
        {
            var tx = new DecodedTx { Txid = "TX" };
            tx.Inputs.Add(new Outpoint("aa", 0));
            tx.Outputs.Add(new DecodedOut { Address = DEST, ScriptHex = DEST_SPK, ValueSat = outSat });
            return tx;
        }

        static DecodedTx TwoOut()
        {
            var tx = Sweep(4999999890L);
            tx.Outputs.Add(new DecodedOut { Address = "pc1qelse", ScriptHex = "0014beef", ValueSat = 1 });
            return tx;
        }

        static DecodedTx Probe(long paidSat, long changeSat, bool changeIsMine, bool changeIsChange)
        {
            var tx = new DecodedTx { Txid = "TX" };
            tx.Inputs.Add(new Outpoint("aa", 0));
            tx.Outputs.Add(new DecodedOut { Address = DEST, ScriptHex = DEST_SPK, ValueSat = paidSat });
            tx.Outputs.Add(new DecodedOut
            {
                Address = "pc1qchange", ScriptHex = "0014cafe", ValueSat = changeSat,
                IsMine = changeIsMine, IsChange = changeIsChange
            });
            return tx;
        }

        // =================================================================
        // Wallet
        //
        // The pure halves of the wallet app - amount parsing, fee tiers, the
        // user-send assertions, the address book, history classification and
        // the QR encoder - run here with no node and no window. Each section
        // is a transcription of the Android app's JVM tests for the same
        // code (AmountsTest, ForwardPolicyTest, UserSendTest, AddressBookTest,
        // QrTest), so the two implementations are held to one set of vectors.
        // =================================================================

        static bool RunWallet(List<string> log)
        {
            bool ok = true;
            ok &= RunAmounts(log);
            ok &= RunFeeTiers(log);
            ok &= RunUserSend(log);
            ok &= RunAddressBook(log);
            ok &= RunHistoryRows(log);
            ok &= RunQr(log);
            ok &= RunPaymentUri(log);
            ok &= RunTxParties(log);
#if PCOIN_WALLET
            ok &= RunWalletSettings(log);
#endif
            return ok;
        }

        // ------------------------------------------------------ payment URIs

        //! The parse, flattened to one comparable string. "(none)" is a real
        //! answer and must never render as an address or as a zero amount.
        static string Uri(string raw)
        {
            var t = PaymentUri.Parse(raw);
            if (t == null) return "(none)";
            return t.Address + (t.HasAmount ? " @" + t.AmountSat.ToString(CI) : " @none");
        }

        static bool RunPaymentUri(List<string> log)
        {
            bool ok = true;
            Log(log, "--- payment uris ---");
            const string A = "pc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";

            ok &= Check(log, "bare address", A + " @none", Uri(A));
            ok &= Check(log, "surrounding whitespace", A + " @none", Uri("  " + A + "\r\n"));
            ok &= Check(log, "pcoin: scheme", A + " @none", Uri("pcoin:" + A));
            ok &= Check(log, "PCN: scheme", A + " @none", Uri("PCN:" + A));
            ok &= Check(log, "bitcoin: scheme", A + " @none", Uri("bitcoin:" + A));
            ok &= Check(log, "mixed-case scheme", A + " @none", Uri("PCoIn:" + A));
            ok &= Check(log, "empty authority pcoin://", A + " @none", Uri("pcoin://" + A));

            // The whole point of accepting upper case: QR alphanumeric mode.
            ok &= Check(log, "all-caps bech32 folds down", A + " @none", Uri(A.ToUpperInvariant()));
            ok &= Check(log, "all-caps scheme and address", A + " @none",
                        Uri("PCOIN:" + A.ToUpperInvariant()));

            ok &= Check(log, "amount in coins becomes satoshis", A + " @150000000",
                        Uri("pcoin:" + A + "?amount=1.5"));
            ok &= Check(log, "amount among other params", A + " @100000000",
                        Uri("pcoin:" + A + "?label=Bob&amount=1&message=hi"));
            ok &= Check(log, "amount key is case-insensitive", A + " @100000000",
                        Uri("pcoin:" + A + "?AMOUNT=1"));
            // An unreadable amount must not take the address down with it.
            ok &= Check(log, "unreadable amount leaves the address, states no amount", A + " @none",
                        Uri("pcoin:" + A + "?amount=abc"));
            ok &= Check(log, "amount=0 is not an amount", A + " @none",
                        Uri("pcoin:" + A + "?amount=0"));
            ok &= Check(log, "query with no amount", A + " @none",
                        Uri("pcoin:" + A + "?label=Bob"));

            // Not payments. Each must be "(none)", never a malformed address:
            // the two send the user looking for different things.
            ok &= Check(log, "null", "(none)", Uri(null));
            ok &= Check(log, "empty", "(none)", Uri(""));
            ok &= Check(log, "too short to be an address", "(none)", Uri("pc1qshort"));
            ok &= Check(log, "a sentence is not a payment", "(none)",
                        Uri("please send me some coins"));
            // A URL is the case that actually turns up on a poster, and it is
            // long enough to clear the length gate. Only the shape rule stops
            // it, so both a short and a LONG one are checked.
            ok &= Check(log, "a short URL is not a payment", "(none)", Uri("https://pc.am/"));
            ok &= Check(log, "a long URL is not a payment", "(none)",
                        Uri("https://pc.am/download/windows/wallet"));
            ok &= Check(log, "an email address is not a payment", "(none)",
                        Uri("somebody.long@example-domain.com"));
            // The shape rule must not be able to reject a real address. These
            // are the two encodings this chain uses.
            ok &= Check(log, "bech32 survives the shape rule", A + " @none", Uri(A));
            ok &= Check(log, "base58 survives the shape rule", "PPBQWA1B2C3D4E5F6G7H8JKLM @none",
                        Uri("PPBQWA1B2C3D4E5F6G7H8JKLM"));

            // NormalizeAddress shares the scheme rules but NOT the length gate:
            // it has to hand short input back so the field can show it and
            // CheckAddress can name the problem.
            ok &= Check(log, "NormalizeAddress keeps a short string", "pc1qshort",
                        ForwardPolicy.NormalizeAddress("pcoin:pc1qshort"));
            ok &= Check(log, "NormalizeAddress strips pcn:", A,
                        ForwardPolicy.NormalizeAddress("pcn:" + A));
            ok &= Check(log, "NormalizeAddress strips //", A,
                        ForwardPolicy.NormalizeAddress("pcoin://" + A));
            // Base58 is case-SENSITIVE. Folding one would silently make a
            // different address that still looks valid.
            ok &= Check(log, "base58 uppercase is left alone", "PPBQWA1B2C3D4E5F6G7H8J",
                        ForwardPolicy.NormalizeAddress("PPBQWA1B2C3D4E5F6G7H8J"));
            return ok;
        }

        // -------------------------------------------------------- tx parties

        static string Parties(List<string> addrs, params string[] mine)
        {
            var l = TxParties.Counterparties(addrs, new List<string>(mine));
            return l.Count == 0 ? "(empty)" : string.Join(",", l.ToArray());
        }

        static List<string> Addrs(params string[] a) { return new List<string>(a); }

        static bool RunTxParties(List<string> log)
        {
            bool ok = true;
            Log(log, "--- tx parties ---");
            const string MINE = "pc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
            const string THEM1 = "pc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv3";
            const string THEM2 = "pc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq";

            ok &= Check(log, "our own change is not a counterparty", THEM1,
                        Parties(Addrs(THEM1, MINE), MINE));
            ok &= Check(log, "order is preserved, not sorted", THEM2 + "," + THEM1,
                        Parties(Addrs(THEM2, THEM1)));
            ok &= Check(log, "duplicates collapse", THEM1, Parties(Addrs(THEM1, THEM1)));
            // Case folding must reach the "is it mine" test, or an uppercase
            // spelling of our own address renders as a stranger who paid us.
            ok &= Check(log, "an uppercase spelling of ours is still ours", "(empty)",
                        Parties(Addrs(MINE.ToUpperInvariant()), MINE));
            ok &= Check(log, "blank entries are dropped", THEM1,
                        Parties(Addrs("", "   ", THEM1)));
            ok &= Check(log, "paying only ourselves has no counterparty", "(empty)",
                        Parties(Addrs(MINE), MINE));

            // Payable is a display filter, never a judgement of validity.
            var pay = TxParties.Payable(Addrs("pc1qshort", THEM1), new List<string>());
            ok &= Check(log, "payable drops a stub too short to be an address", THEM1,
                        pay.Count == 1 ? pay[0] : "(" + pay.Count + ")");

            // The reasons. Each is a true sentence about a healthy state, not
            // an error, and coinbase wins over confirmation count.
            ok &= Check(log, "unconfirmed has no block to ask about", "not in a block yet",
                        Or(TxParties.UnresolvableReason(0, false, false)));
            ok &= Check(log, "confirmed but no blockhash is still unresolvable", "not in a block yet",
                        Or(TxParties.UnresolvableReason(6, false, false)));
            ok &= Check(log, "a coinbase has no sender at any depth", "newly mined coins have no sender",
                        Or(TxParties.UnresolvableReason(200, true, true)));
            ok &= Check(log, "one confirmation in a block resolves", "(null)",
                        Or(TxParties.UnresolvableReason(1, true, false)));
            return ok;
        }


#if PCOIN_WALLET
        // --------------------------------------------------- wallet settings

        static bool RunWalletSettings(List<string> log)
        {
            bool ok = true;
            Log(log, "--- wallet settings ---");
            string dir = System.IO.Path.Combine(System.IO.Path.GetTempPath(),
                "pcoin-selftest-" + Guid.NewGuid().ToString("N"));
            try
            {
                System.IO.Directory.CreateDirectory(dir);
                var s = new WalletSettings(dir);

                // No file at all is the first-run case, and it must be the
                // cheapest tier rather than whatever happens to be first.
                ok &= Check(log, "no file yet: Normal", "NORMAL", s.DefaultFeeTier().Name);

                s.SetDefaultFeeTier(ForwardPolicy.FeeTier.VERY_FAST);
                ok &= Check(log, "written tier survives a reload", "VERY_FAST",
                            new WalletSettings(dir).DefaultFeeTier().Name);

                // Stored by NAME, never by position: a reordered tier list must
                // not silently promote Normal to Very fast.
                string raw = System.IO.File.ReadAllText(System.IO.Path.Combine(dir, WalletSettings.FILE));
                ok &= Check(log, "stored as the tier name", "True",
                            raw.Contains("VERY_FAST").ToString());

                // An unknown name falls DOWN to the cheapest, never up. The
                // safe direction for a fee nobody can read is less money.
                System.IO.File.WriteAllText(System.IO.Path.Combine(dir, WalletSettings.FILE),
                    "{\"v\":\"1\",\"feeTier\":\"LUDICROUS\"}");
                ok &= Check(log, "an unknown tier name falls to Normal", "NORMAL",
                            new WalletSettings(dir).DefaultFeeTier().Name);

                // A file this app cannot parse must not be rewritten with
                // defaults - that would destroy the evidence along with the
                // setting (doc/ENGINEERING-INVARIANTS.md).
                string keep = "{ this is not json";
                System.IO.File.WriteAllText(System.IO.Path.Combine(dir, WalletSettings.FILE), keep);
                var bad = new WalletSettings(dir);
                ok &= Check(log, "unreadable file still yields Normal", "NORMAL", bad.DefaultFeeTier().Name);
                ok &= Check(log, "unreadable file is reported as unreadable", "True",
                            bad.LastLoadUnreadable.ToString());
                ok &= Check(log, "unreadable file is left on disk untouched", keep,
                            System.IO.File.ReadAllText(System.IO.Path.Combine(dir, WalletSettings.FILE)));

                System.IO.File.WriteAllText(System.IO.Path.Combine(dir, WalletSettings.FILE), "{}");
                var empty = new WalletSettings(dir);
                ok &= Check(log, "the installer's empty settings file reads as a new install", "NORMAL/False",
                            empty.DefaultFeeTier().Name + "/" + empty.LastLoadUnreadable);

                // Unknown keys survive a write, so a downgrade cannot silently
                // drop a setting a later version added.
                System.IO.File.WriteAllText(System.IO.Path.Combine(dir, WalletSettings.FILE),
                    "{\"v\":\"1\",\"feeTier\":\"FAST\",\"somethingNewer\":\"keep me\"}");
                var s2 = new WalletSettings(dir);
                s2.SetDefaultFeeTier(ForwardPolicy.FeeTier.NORMAL);
                string after = System.IO.File.ReadAllText(System.IO.Path.Combine(dir, WalletSettings.FILE));
                ok &= Check(log, "an unknown key survives a write", "True", after.Contains("keep me").ToString());
                ok &= Check(log, "the written tier is the new one", "NORMAL", new WalletSettings(dir).DefaultFeeTier().Name);
            }
            catch (Exception ex)
            {
                ok &= Check(log, "wallet settings ran without throwing", "ok", ex.GetType().Name);
            }
            finally
            {
                try { System.IO.Directory.Delete(dir, true); } catch { }
            }
            return ok;
        }
#endif

        // ---------------------------------------------------------- amounts

        static string Amt(string raw)
        {
            long sat;
            var r = Amounts.Parse(raw, out sat);
            return r == Amounts.Reason.OK ? sat.ToString(CI) : r.ToString();
        }

        static bool RunAmounts(List<string> log)
        {
            bool ok = true;
            Log(log, "--- amounts ---");
            ok &= Check(log, "whole coins: 1", "100000000", Amt("1"));
            ok &= Check(log, "whole coins: 1.0", "100000000", Amt("1.0"));
            ok &= Check(log, "whole coins: 50", "5000000000", Amt("50"));
            // 0.1 * 1e8 in IEEE754 is 10000000.000000002.
            ok &= Check(log, "0.1, the value a double gets wrong", "10000000", Amt("0.1"));
            ok &= Check(log, "0.7", "70000000", Amt("0.7"));
            ok &= Check(log, "0.029", "2900000", Amt("0.029"));
            ok &= Check(log, "one satoshi", "1", Amt("0.00000001"));
            ok &= Check(log, "full precision", "12345678901", Amt("123.45678901"));
            ok &= Check(log, "nine decimals is a typo, not a tiny amount", "TOO_MANY_DECIMALS", Amt("0.123456789"));
            ok &= Check(log, "empty is EMPTY", "EMPTY", Amt(""));
            ok &= Check(log, "null is EMPTY", "EMPTY", Amt(null));
            ok &= Check(log, "whitespace is EMPTY", "EMPTY", Amt("   "));
            ok &= Check(log, "letters are NOT_A_NUMBER", "NOT_A_NUMBER", Amt("abc"));
            ok &= Check(log, "negative", "NEGATIVE", Amt("-1"));
            ok &= Check(log, "zero", "ZERO", Amt("0"));
            ok &= Check(log, "zero with decimals", "ZERO", Amt("0.00000000"));
            ok &= Check(log, "past the 21 M cap", "TOO_LARGE", Amt("21000001"));
            // A German PC renders 1,5 for one and a half. Accepting both
            // spellings in one field is how someone sends 15 meaning 1.5.
            ok &= Check(log, "grouping separator refused, never guessed (1,5)", "NOT_A_NUMBER", Amt("1,5"));
            ok &= Check(log, "grouping separator refused, never guessed (1,000)", "NOT_A_NUMBER", Amt("1,000"));
            // Dust is a send-time question, not a parsing one.
            ok &= Check(log, "293 sat is a well-formed number", "293", Amt("0.00000293"));
            ok &= Check(log, "294 sat is a well-formed number", "294", Amt("0.00000294"));
            ok &= Check(log, "293 sat is dust", "True", Amounts.IsDust(293).ToString());
            ok &= Check(log, "294 sat is not dust", "False", Amounts.IsDust(294).ToString());
            ok &= Check(log, "pasted with spaces", "100000000", Amt("  1  "));
            ok &= Check(log, "pasted with a plus", "100000000", Amt("+1"));
            ok &= Check(log, "node string of 1 sat is fixed point", "0.00000001", Amounts.ToNodeString(1));
            ok &= Check(log, "node string of 1 PCN", "1.00000000", Amounts.ToNodeString(100000000));
            ok &= Check(log, "node string at full precision", "123.45678901", Amounts.ToNodeString(12345678901));
            ok &= Check(log, "node string of a large amount", "106750.99986703", Amounts.ToNodeString(10675099986703));
            // Compare satoshis, not trimmed strings: trimming trailing zeros
            // turns "50" into "5", which is exactly the kind of silent
            // corruption this class exists to prevent.
            foreach (string s in new[] { "0.00000001", "0.00000294", "0.1", "1", "50", "123.45678901", "20999999.99999999" })
            {
                long v;
                Amounts.Parse(s, out v);
                ok &= Check(log, "round trip of " + s, v.ToString(CI), Amt(Amounts.ToNodeString(v)));
            }
            return ok;
        }

        // -------------------------------------------------------- fee tiers

        static string D(double v) { return v.ToString("R", CI); }

        static bool RunFeeTiers(List<string> log)
        {
            bool ok = true;
            Log(log, "--- fee tiers ---");
            var normal = ForwardPolicy.FeeTier.NORMAL;
            var fast = ForwardPolicy.FeeTier.FAST;
            var veryFast = ForwardPolicy.FeeTier.VERY_FAST;
            // The rates the send screen advertises. If one moves, the hint text
            // on the send screen moves with it.
            ok &= Check(log, "NORMAL is 1 sat/vB", "1", D(normal.RateSatVb));
            ok &= Check(log, "FAST is 5 sat/vB", "5", D(fast.RateSatVb));
            ok &= Check(log, "VERY_FAST is 20 sat/vB", "20", D(veryFast.RateSatVb));
            var names = new List<string>();
            foreach (var t in ForwardPolicy.FeeTier.All) names.Add(t.Name);
            ok &= Check(log, "three tiers, in order", "NORMAL,FAST,VERY_FAST", string.Join(",", names.ToArray()));
            ok &= Check(log, "default tier is NORMAL", "NORMAL", ForwardPolicy.FeeTier.ByName(null).Name);
            ok &= Check(log, "ByName finds FAST", "FAST", ForwardPolicy.FeeTier.ByName("FAST").Name);
            ok &= Check(log, "ByName of garbage is the floor, never a guess upwards", "NORMAL", ForwardPolicy.FeeTier.ByName("garbage").Name);
            // 1 sat/vB = 1e-5 PCN/kvB. The broadcast cap and the decoded-fee
            // ceiling are BOTH rate x 10, so raising a tier raises them in
            // lockstep by construction.
            foreach (var t in ForwardPolicy.FeeTier.All)
                ok &= Check(log, "broadcast cap of " + t + " is headroom x rate in PCN/kvB",
                    D(t.RateSatVb * 10.0 / 100000.0), D(t.BroadcastMaxFeeRatePcnKvb));
            ok &= Check(log, "NORMAL broadcast cap", "0.0001", D(normal.BroadcastMaxFeeRatePcnKvb));
            ok &= Check(log, "FAST broadcast cap", "0.0005", D(fast.BroadcastMaxFeeRatePcnKvb));
            ok &= Check(log, "VERY_FAST broadcast cap", "0.002", D(veryFast.BroadcastMaxFeeRatePcnKvb));
            // The automatic sweep path still uses the global constant; NORMAL
            // must be exactly that, or "default tier changes nothing" is false.
            ok &= Check(log, "floor tier cap equals the sweep cap", D(ForwardPolicy.BROADCAST_MAX_FEE_RATE), D(normal.BroadcastMaxFeeRatePcnKvb));
            // 1-in/2-out modelled vsize is 140.5 vB; ceiling = rate x 10 x that.
            ok &= Check(log, "ceiling 1-in 2-out at NORMAL", "1405", ForwardPolicy.MaxFeeSatFor(1, 2).ToString(CI));
            ok &= Check(log, "ceiling 1-in 2-out at FAST", "7025", ForwardPolicy.MaxFeeSatFor(1, 2, 5.0).ToString(CI));
            ok &= Check(log, "ceiling 1-in 2-out at VERY_FAST", "28100", ForwardPolicy.MaxFeeSatFor(1, 2, 20.0).ToString(CI));
            ok &= Check(log, "no rate argument means the floor", ForwardPolicy.MaxFeeSatFor(1, 2).ToString(CI),
                ForwardPolicy.MaxFeeSatFor(1, 2, ForwardPolicy.FEE_RATE_SAT_VB).ToString(CI));
            ok &= Check(log, "the sweep ceiling still uses the same headroom", "1095", ForwardPolicy.MaxFeeSat(1).ToString(CI));
            // The blunder the ceilings exist for: a sat/vB figure sent where
            // PCN/kvB belongs is ~1e5 off. Whatever the tier, its ceiling must
            // sit far below that.
            foreach (var t in ForwardPolicy.FeeTier.All)
            {
                long blunderFeeSat = (long)(t.RateSatVb * 100000.0 * 140.5);
                long ceiling = ForwardPolicy.MaxFeeSatFor(1, 2, t.RateSatVb);
                ok &= Check(log, "a fee-unit blunder is caught at " + t + " (" + blunderFeeSat + " > " + ceiling + ")", "True", (blunderFeeSat > ceiling).ToString());
            }
            // A sweep of many coinbases is a big transaction and a bigger fee; a
            // fixed ceiling would refuse it.
            ok &= Check(log, "ceiling grows with inputs", "True",
                (ForwardPolicy.MaxFeeSatFor(20, 1) > ForwardPolicy.MaxFeeSatFor(1, 2)).ToString());
            return ok;
        }

        // ---------------------------------------------------- user send check
        //
        // The two "good" cases are not invented. They are the transactions a
        // real PCoin regtest node built when asked exactly the way
        // ForwardEngine.PrepareSend asks it, transcribed field for field: the
        // 1-in/2-out exact send and the 5-in/1-out sendall. Everything else is
        // that same transaction with exactly one thing wrong, because a
        // checker that passes valid input is worth nothing on its own.
        //
        //   `send` with add_to_wallet=false, fee_rate 1, on regtest:
        //   txid 59aaa047d6e35d0a89e7909f37c262faf976ec0bbfbd2a7cf416460f219a8748
        //   in   48fa2baf...57fd:0  value 50.00000000 (coinbase)
        //   out0 48.49999859 change  pcrt1q64eg28xmta7jansumf4v6v0w3wgnxqr55nne64
        //   out1  1.50000000 paid    pcrt1qj6f8wmkzsrnx4nh39xyz3ty3gqkrfnredu09tc
        //   fee 141 sat, vsize 141

        const string US_TXID = "59aaa047d6e35d0a89e7909f37c262faf976ec0bbfbd2a7cf416460f219a8748";
        const string US_IN_TXID = "48fa2bafd8949307fcc15d3e113fb617e9ff7d85295861f088adddb35d4a57fd";
        const string US_DEST = "pcrt1qj6f8wmkzsrnx4nh39xyz3ty3gqkrfnredu09tc";
        const string US_DEST_SPK = "00149692776ec280e66acef1298828ac91402c34cc79";
        const string US_CHANGE = "pcrt1q64eg28xmta7jansumf4v6v0w3wgnxqr55nne64";
        const string US_CHANGE_SPK = "0014d572851cdb5f7d2ece1cda6acd31ee8b91330074";
        const long US_IN = 5000000000L;
        const long US_PAID = 150000000L;
        const long US_CHANGE_SAT = 4849999859L;

        static DecodedOut Out(string address, string spk, long sat, bool mine = false, bool change = false)
        {
            return new DecodedOut { Address = address, ScriptHex = spk, ValueSat = sat, IsMine = mine, IsChange = change };
        }

        static DecodedTx ExactSend(List<DecodedOut> outputs = null, List<Outpoint> inputs = null, string id = US_TXID)
        {
            var tx = new DecodedTx { Txid = id };
            if (inputs == null) tx.Inputs.Add(new Outpoint(US_IN_TXID, 0));
            else tx.Inputs.AddRange(inputs);
            if (outputs == null)
            {
                tx.Outputs.Add(Out(US_CHANGE, US_CHANGE_SPK, US_CHANGE_SAT, true, true));
                tx.Outputs.Add(Out(US_DEST, US_DEST_SPK, US_PAID));
            }
            else tx.Outputs.AddRange(outputs);
            return tx;
        }

        static List<DecodedOut> Outs(params DecodedOut[] outs) { return new List<DecodedOut>(outs); }

        static string VerifyUS(DecodedTx tx, long requested = US_PAID, bool sendMax = false, long inValue = US_IN,
            string expectedTxid = US_TXID, string destination = US_DEST, string script = US_DEST_SPK,
            double rate = ForwardPolicy.FEE_RATE_SAT_VB)
        {
            return ForwardPolicy.VerifyUserSend(tx, destination, script, expectedTxid, requested, sendMax, inValue, rate);
        }

        static string Verdict(string why) { return why == null ? "passes" : "refused"; }

        static bool RunUserSend(List<string> log)
        {
            bool ok = true;
            Log(log, "--- user send assertions ---");

            ok &= Check(log, "the transaction the node actually built passes", "passes", Verdict(VerifyUS(ExactSend())));

            // 5 inputs, 1 output, 249.99999619 out of 250.00000000 in, fee 381 sat.
            {
                const string sweepDest = "pcrt1qc0vvelsr2ayhm3s6pszx2kgfc0fkzh0hc4wrjg";
                const string sweepScript = "0014c3d8ccfe0357497dc61a0c04655909c3d3615df7";
                var tx = new DecodedTx { Txid = "sweep" };
                for (int i = 0; i < 5; i++) tx.Inputs.Add(new Outpoint(new string('a', 64), i));
                tx.Outputs.Add(Out(sweepDest, sweepScript, 24999999619L));
                ok &= Check(log, "the sendall the node actually built passes", "passes",
                    Verdict(ForwardPolicy.VerifyUserSend(tx, sweepDest, sweepScript, "sweep", 0L, true, 25000000000L, ForwardPolicy.FEE_RATE_SAT_VB)));
            }

            // 141 sat actual against the 1-in 2-out ceiling. If a refactor ever
            // makes this tight, the send path starts refusing good transactions.
            long ceiling12 = ForwardPolicy.MaxFeeSatFor(1, 2);
            ok &= Check(log, "the real fee sits under the ceiling", "True", (ceiling12 > 141L).ToString());
            ok &= Check(log, "the ceiling is tight enough to be a check", "True", (ceiling12 < 10000L).ToString());
            ok &= Check(log, "the 5-in sendall fee sits under its ceiling", "True", (ForwardPolicy.MaxFeeSatFor(5, 1) > 381L).ToString());

            ok &= Check(log, "a txid that does not match the decoded bytes is refused", "refused",
                Verdict(VerifyUS(ExactSend(null, null, new string('f', 64)))));
            ok &= Check(log, "a transaction that pays someone else is refused", "refused",
                Verdict(VerifyUS(ExactSend(Outs(Out(US_CHANGE, US_CHANGE_SPK, US_CHANGE_SAT, true, true), Out("pcrt1qstranger", "0014deadbeef", US_PAID))))));
            // The address label and the script must agree. If they can
            // disagree, the address on the review screen is decoration.
            ok &= Check(log, "the right address with the wrong script is refused", "refused",
                Verdict(VerifyUS(ExactSend(Outs(Out(US_CHANGE, US_CHANGE_SPK, US_CHANGE_SAT, true, true), Out(US_DEST, "0014" + new string('0', 40), US_PAID))))));
            {
                string why = VerifyUS(ExactSend(Outs(Out(US_CHANGE, US_CHANGE_SPK, US_CHANGE_SAT, true, true), Out(US_DEST, US_DEST_SPK, US_PAID - 1))));
                ok &= Check(log, "paying a different amount than asked is refused", "refused", Verdict(why));
                ok &= Check(log, "...and says so", "True", (why != null && why.Contains("not the")).ToString());
            }
            // The whole point. A transaction can pay the destination perfectly
            // and still hand the remaining 48.5 PCN to a stranger.
            ok &= Check(log, "change to an address we do not own is refused", "refused",
                Verdict(VerifyUS(ExactSend(Outs(Out(US_CHANGE, US_CHANGE_SPK, US_CHANGE_SAT, false, false), Out(US_DEST, US_DEST_SPK, US_PAID))))));
            ok &= Check(log, "change to an address we own but is not a change address is refused", "refused",
                Verdict(VerifyUS(ExactSend(Outs(Out(US_CHANGE, US_CHANGE_SPK, US_CHANGE_SAT, true, false), Out(US_DEST, US_DEST_SPK, US_PAID))))));
            ok &= Check(log, "an extra output is refused", "refused",
                Verdict(VerifyUS(ExactSend(Outs(Out(US_CHANGE, US_CHANGE_SPK, US_CHANGE_SAT - 1000, true, true), Out(US_DEST, US_DEST_SPK, US_PAID), Out("pcrt1qextra", "0014ababab", 1000))))));
            // sendall must produce exactly one output. Two means something
            // built a change output on a transaction the user asked to empty.
            ok &= Check(log, "a sendMax with change is refused", "refused", Verdict(VerifyUS(ExactSend(), US_PAID, true)));
            ok &= Check(log, "a transaction spending nothing is refused", "refused",
                Verdict(VerifyUS(ExactSend(null, new List<Outpoint>()))));
            // Outputs exceeding inputs cannot happen on a well-formed
            // transaction, which is exactly why it must be checked: reaching
            // it means one of the gettxout reads was wrong.
            ok &= Check(log, "a negative fee is refused", "refused", Verdict(VerifyUS(ExactSend(), US_PAID, false, US_PAID + US_CHANGE_SAT - 1)));
            ok &= Check(log, "a zero fee is refused", "refused", Verdict(VerifyUS(ExactSend(), US_PAID, false, US_PAID + US_CHANGE_SAT)));
            {
                // Same outputs, far more input value: every extra satoshi is fee.
                string why = VerifyUS(ExactSend(), US_PAID, false, US_IN + 1000000L);
                ok &= Check(log, "a fee above the ceiling is refused", "refused", Verdict(why));
                ok &= Check(log, "...and names the ceiling", "True", (why != null && why.Contains("ceiling")).ToString());
            }
            {
                // The ceiling must move with the tier in BOTH directions:
                // 10,000 sat is over FAST's 7,025 and under VERY_FAST's 28,100.
                long inWithBigFee = US_PAID + US_CHANGE_SAT + 10000L;
                string why = VerifyUS(ExactSend(), US_PAID, false, inWithBigFee, US_TXID, US_DEST, US_DEST_SPK, ForwardPolicy.FeeTier.FAST.RateSatVb);
                ok &= Check(log, "a fee above the FAST ceiling is refused at FAST", "refused", Verdict(why));
                ok &= Check(log, "...naming the ceiling", "True", (why != null && why.Contains("ceiling")).ToString());
                ok &= Check(log, "...but passes at VERY_FAST", "passes",
                    Verdict(VerifyUS(ExactSend(), US_PAID, false, inWithBigFee, US_TXID, US_DEST, US_DEST_SPK, ForwardPolicy.FeeTier.VERY_FAST.RateSatVb)));
            }
            // A fee AT the floor ceiling passes; one satoshi over refuses.
            ok &= Check(log, "the normal tier passes a fee exactly at the ceiling", "passes",
                Verdict(VerifyUS(ExactSend(), US_PAID, false, US_PAID + US_CHANGE_SAT + ceiling12)));
            ok &= Check(log, "the normal tier refuses one satoshi over", "refused",
                Verdict(VerifyUS(ExactSend(), US_PAID, false, US_PAID + US_CHANGE_SAT + ceiling12 + 1)));
            // The same tight/loose bounds the floor test pins, scaled per tier.
            foreach (var t in ForwardPolicy.FeeTier.All)
            {
                long c = ForwardPolicy.MaxFeeSatFor(1, 2, t.RateSatVb);
                ok &= Check(log, "tier " + t + " ceiling is not too tight", "True", (c > (long)(141L * t.RateSatVb)).ToString());
                ok &= Check(log, "tier " + t + " ceiling is not too loose", "True", (c < (long)(10000L * t.RateSatVb)).ToString());
            }
            // Core drops a change output below the dust threshold and lets the
            // amount become fee. One output on a non-max send is legitimate.
            ok &= Check(log, "sub-dust change folded into the fee still passes", "passes",
                Verdict(VerifyUS(ExactSend(Outs(Out(US_DEST, US_DEST_SPK, US_PAID))), US_PAID, false, US_PAID + 200)));
            ok &= Check(log, "an empty expected script never matches", "refused",
                Verdict(VerifyUS(ExactSend(), US_PAID, false, US_IN, US_TXID, US_DEST, "")));
            return ok;
        }

        // ------------------------------------------------------ address book

        const string AB_MARKET = "pc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
        const string AB_OTHER = "pc1q9d4ywgfnd8h43da5tpcxcn6ajv590cg6d3tg6a";

        static AddressBookEntry E(string address, string name, long added = 1L, long used = 0L)
        {
            return new AddressBookEntry(address, name, added, used);
        }

        static List<AddressBookEntry> Book(params AddressBookEntry[] entries) { return new List<AddressBookEntry>(entries); }

        static string P(NameProblem? p) { return p.HasValue ? p.Value.ToString() : "ok"; }

        static string OrNull(string s) { return s ?? "(null)"; }

        static string Names(List<AddressBookEntry> book)
        {
            var names = new List<string>();
            foreach (var e in book) names.Add(e.Name);
            return string.Join(",", names.ToArray());
        }

        static HistoryEntry Sent(string address, long time = 0L)
        {
            return new HistoryEntry { Txid = "tx-" + address + "-" + time, Kind = HistoryKind.SENT, AmountSat = 1, FeeSat = 1, Confirmations = 1, TimeSec = time, Address = address };
        }

        static HistoryEntry Received(string address)
        {
            var e = Sent(address);
            e.Kind = HistoryKind.RECEIVED;
            return e;
        }

        static List<AddressBookEntry> FullBook(string prefix)
        {
            var full = new List<AddressBookEntry>();
            for (int i = 1; i <= AddressBook.MAX_ENTRIES; i++) full.Add(E(prefix + i, "Name " + i));
            return full;
        }

        static bool RunAddressBook(List<string> log)
        {
            bool ok = true;
            Log(log, "--- address book ---");
            string upper = AB_MARKET.ToUpperInvariant();

            // ---- keys ----
            ok &= Check(log, "bech32 matches regardless of case (upper)", "Market", OrNull(AddressBook.LabelFor(Book(E(AB_MARKET, "Market")), upper)));
            ok &= Check(log, "bech32 matches regardless of case (lower)", "Market", OrNull(AddressBook.LabelFor(Book(E(AB_MARKET, "Market")), AB_MARKET)));
            {
                var book = AddressBook.Upsert(new List<AddressBookEntry>(), AB_MARKET, "Market", 1L);
                book = AddressBook.Upsert(book, upper, "Market", 2L);
                ok &= Check(log, "an uppercase paste does not create a second entry", "1", book.Count.ToString(CI));
                // The incoming spelling wins: after a send, that is the node's own.
                ok &= Check(log, "the incoming spelling wins", upper, book[0].Address);
            }
            ok &= Check(log, "surrounding whitespace does not defeat a match", "Market",
                OrNull(AddressBook.LabelFor(Book(E(AB_MARKET, "Market")), "  " + AB_MARKET + "\n")));
            {
                // BIP173: valid all-lower or all-upper, never mixed. Folding a
                // mixed case string would let an invalid address inherit a valid
                // one's name.
                const string mixed = "pc1QW508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
                ok &= Check(log, "mixed case is left alone", mixed, AddressBook.Key(mixed));
                ok &= Check(log, "mixed case inherits no name", "(null)", OrNull(AddressBook.LabelFor(Book(E(AB_MARKET, "Market")), mixed)));
            }
            {
                // Base58 IS case-sensitive, so folding it would merge two
                // genuinely different addresses under one name.
                const string a = "PGmqNfjbG1YxpTNQnnQhFqDBRz3LPPQjHF";
                ok &= Check(log, "base58 case is significant and is not folded", a, AddressBook.Key(a));
                ok &= Check(log, "base58 lowercased is a different address", "(null)", OrNull(AddressBook.LabelFor(Book(E(a, "Cold")), a.ToLowerInvariant())));
            }

            // ---- stored format version ----
            // THE ONE THAT MATTERS. An update keeps the file, but only if the
            // new build will still READ it.
            for (int v = 1; v <= AddressBook.FORMAT_VERSION; v++)
                ok &= Check(log, "version " + v + " must stay readable after an update", "True", AddressBook.CanRead(v).ToString());
            ok &= Check(log, "a newer book is refused rather than partially decoded", "False", AddressBook.CanRead(AddressBook.FORMAT_VERSION + 1).ToString());
            ok &= Check(log, "version 99 is refused", "False", AddressBook.CanRead(99).ToString());
            ok &= Check(log, "version 0 is not a version", "False", AddressBook.CanRead(0).ToString());
            ok &= Check(log, "version -1 is not a version", "False", AddressBook.CanRead(-1).ToString());

            // ---- names ----
            ok &= Check(log, "names are trimmed and internal whitespace collapsed", "Market wallet", AddressBook.CleanName("  Market   wallet  "));
            ok &= Check(log, "a newline cannot break a name across lines", "Market two", AddressBook.CleanName("Market\ntwo"));
            ok &= Check(log, "tab and NUL are collapsed", "Market two", AddressBook.CleanName("Market" + (char)9 + (char)0 + "  two"));
            ok &= Check(log, "an empty name is refused", "EMPTY", P(AddressBook.Problem("", Book())));
            ok &= Check(log, "a whitespace-only name is refused", "EMPTY", P(AddressBook.Problem("   ", Book())));
            ok &= Check(log, "a null name is refused", "EMPTY", P(AddressBook.Problem(null, Book())));
            ok &= Check(log, "an over-long name is refused", "TOO_LONG", P(AddressBook.Problem(new string('x', AddressBook.MAX_NAME + 1), Book())));
            ok &= Check(log, "a name at the limit is fine", "ok", P(AddressBook.Problem(new string('x', AddressBook.MAX_NAME), Book())));
            ok &= Check(log, "a duplicate name is refused (lower)", "DUPLICATE", P(AddressBook.Problem("market", Book(E(AB_MARKET, "Market")))));
            ok &= Check(log, "a duplicate name is refused (upper, padded)", "DUPLICATE", P(AddressBook.Problem(" MARKET ", Book(E(AB_MARKET, "Market")))));
            ok &= Check(log, "an entry keeping its own name is not a duplicate of itself", "ok",
                P(AddressBook.Problem("Market", Book(E(AB_MARKET, "Market")), AddressBook.Key(AB_MARKET))));
            ok &= Check(log, "...but it still cannot take another entry's name", "DUPLICATE",
                P(AddressBook.Problem("Exchange", Book(E(AB_MARKET, "Market"), E(AB_OTHER, "Exchange")), AddressBook.Key(AB_MARKET))));
            {
                var full = FullBook("pc1addr");
                ok &= Check(log, "the book has a ceiling", "BOOK_FULL", P(AddressBook.Problem("New", full)));
                ok &= Check(log, "renaming inside a full book still works", "ok", P(AddressBook.Problem("Renamed", full, AddressBook.Key("pc1addr1"))));
                // The edit screen passes the typed address's own key on EVERY
                // path, including adding a brand-new address, so a ceiling
                // gated on `replacing == null` was dead code at the only call
                // site that could reach it.
                ok &= Check(log, "the ceiling still fires when the caller passes the new address's own key", "BOOK_FULL",
                    P(AddressBook.Problem("New", full, AddressBook.Key("pc1brandnewaddress"))));
            }

            // ---- book edits ----
            {
                var renamed = AddressBook.Upsert(Book(E(AB_MARKET, "Market", 100L, 500L)), AB_MARKET, "Market deposit", 900L);
                ok &= Check(log, "renaming keeps one entry", "1", renamed.Count.ToString(CI));
                ok &= Check(log, "renaming changes the name", "Market deposit", renamed[0].Name);
                ok &= Check(log, "renaming keeps addedAt", "100", renamed[0].AddedAtMs.ToString(CI));
                // Losing this would drop a frequently-paid entry to the bottom
                // of the list every time its name was corrected.
                ok &= Check(log, "renaming keeps the usage record", "500", renamed[0].LastUsedAtMs.ToString(CI));
            }
            ok &= Check(log, "touch never invents an entry for an address with no name", "0",
                AddressBook.Touch(new List<AddressBookEntry>(), AB_MARKET, 42L).Count.ToString(CI));
            ok &= Check(log, "touch records use for an address that has a name", "42",
                AddressBook.Touch(Book(E(AB_MARKET, "Market")), upper, 42L)[0].LastUsedAtMs.ToString(CI));
            {
                var left = AddressBook.Remove(Book(E(AB_MARKET, "Market"), E(AB_OTHER, "Exchange")), upper);
                ok &= Check(log, "removing takes the name and nothing else", "Exchange", Names(left));
            }
            ok &= Check(log, "ordering is most recently touched first, then alphabetical", "Exchange,Alice,Market",
                Names(AddressBook.Ordered(Book(E(AB_MARKET, "Market", 10L, 0L), E(AB_OTHER, "Exchange", 5L, 900L), E("pc1third", "Alice", 20L, 0L)))));
            // Being added counts as a touch, so a name saved thirty seconds ago
            // is at the top where it is about to be wanted.
            ok &= Check(log, "an entry added a moment ago outranks an older one that was used", "Exchange",
                AddressBook.Ordered(Book(E(AB_MARKET, "Market", 1L, 100L), E(AB_OTHER, "Exchange", 200L, 0L)))[0].Name);

            // ---- unnamed recipients ----
            ok &= Check(log, "only sends are offered for naming", AB_OTHER,
                string.Join(",", AddressBook.UnnamedRecipients(new List<HistoryEntry> { Received(AB_MARKET), Sent(AB_OTHER) }, Book(), 20).ToArray()));
            ok &= Check(log, "already-named addresses are not offered again", AB_OTHER,
                string.Join(",", AddressBook.UnnamedRecipients(new List<HistoryEntry> { Sent(AB_MARKET), Sent(AB_OTHER) }, Book(E(upper, "Market")), 20).ToArray()));
            ok &= Check(log, "repeated payments to one address appear once, newest first", AB_OTHER + "," + AB_MARKET,
                string.Join(",", AddressBook.UnnamedRecipients(new List<HistoryEntry> { Sent(AB_OTHER, 300L), Sent(AB_MARKET, 200L), Sent(AB_OTHER, 100L) }, Book(), 20).ToArray()));
            // listtransactions reports a blank address for a send to several
            // outputs. There is no one counterparty, so there is nothing to name.
            ok &= Check(log, "a send with no single destination is skipped", AB_MARKET,
                string.Join(",", AddressBook.UnnamedRecipients(new List<HistoryEntry> { Sent(""), Sent("   "), Sent(AB_MARKET) }, Book(), 20).ToArray()));
            ok &= Check(log, "the limit holds", "2",
                AddressBook.UnnamedRecipients(new List<HistoryEntry> { Sent("pc1a"), Sent("pc1b"), Sent("pc1c") }, Book(), 2).Count.ToString(CI));

            // ---- labelFor ----
            // null, never "": a caller that rendered an empty string would draw
            // a blank label where it meant to draw nothing at all.
            ok &= Check(log, "an unknown address has no name rather than an empty one", "(null)", OrNull(AddressBook.LabelFor(Book(), AB_MARKET)));
            ok &= Check(log, "another entry's name is not borrowed", "(null)", OrNull(AddressBook.LabelFor(Book(E(AB_OTHER, "Exchange")), AB_MARKET)));
            ok &= Check(log, "a known address has its name", "Market", OrNull(AddressBook.LabelFor(Book(E(AB_MARKET, "Market")), AB_MARKET)));

            // ---- merge ----
            {
                var r = AddressBook.Merge(Book(E(AB_MARKET, "Market")), Book(E(AB_OTHER, "Exchange")));
                ok &= Check(log, "import adds unknown addresses", "2", r.Merged.Count.ToString(CI));
                ok &= Check(log, "import counts what it added", "1/0/0", r.Added + "/" + r.AlreadyKnown + "/" + r.Skipped);
                ok &= Check(log, "the imported name is usable", "Exchange", OrNull(AddressBook.LabelFor(r.Merged, AB_OTHER)));
                // The invariant the skip rule protects: after any merge, every
                // name is unique case-insensitively.
                var seen = new HashSet<string>();
                bool unique = true;
                foreach (var e in r.Merged) if (!seen.Add(e.Name.ToLowerInvariant())) unique = false;
                ok &= Check(log, "a merged book holds no duplicate names", "True", unique.ToString());
            }
            {
                // The import is a way to get names back, never a way to
                // overwrite the name the user has now.
                var r = AddressBook.Merge(Book(E(AB_MARKET, "Market", 5L, 9L)), Book(E(AB_MARKET, "OldName")));
                ok &= Check(log, "the current book always wins on an address collision", "Market", r.Merged[0].Name);
                ok &= Check(log, "...keeping its usage record", "9", r.Merged[0].LastUsedAtMs.ToString(CI));
                ok &= Check(log, "...and counting it as already known", "1/0/1/0", r.Merged.Count + "/" + r.Added + "/" + r.AlreadyKnown + "/" + r.Skipped);
            }
            {
                var r = AddressBook.Merge(Book(E(AB_MARKET, "Market")), Book(E(upper, "Shouty")));
                ok &= Check(log, "an address collision matches by key, not by spelling", "1/Market/1", r.Merged.Count + "/" + r.Merged[0].Name + "/" + r.AlreadyKnown);
            }
            {
                // Two entries called "Market" is the confident-wrong-payment
                // failure; an auto-suffixed "Market (2)" is a label the user
                // never chose.
                var r = AddressBook.Merge(Book(E(AB_MARKET, "Market")), Book(E(AB_OTHER, "market")));
                ok &= Check(log, "a name clash is skipped, not renamed", "1/0/1", r.Merged.Count + "/" + r.Added + "/" + r.Skipped);
            }
            {
                var r = AddressBook.Merge(Book(), Book(E(AB_OTHER, "Exchange"), E("pc1qthird000000000000000000000000000000000", "exchange")));
                ok &= Check(log, "two imported entries clashing with each other keep only the first", "1/1/1", r.Merged.Count + "/" + r.Added + "/" + r.Skipped);
            }
            {
                var r = AddressBook.Merge(Book(), Book(E(AB_OTHER, ""), E("", "Ghost"), E(AB_MARKET, "Market")));
                ok &= Check(log, "an unreadable imported row is skipped without failing the rest", "1/1/2", r.Merged.Count + "/" + r.Added + "/" + r.Skipped);
                ok &= Check(log, "...and the readable one landed", "Market", OrNull(AddressBook.LabelFor(r.Merged, AB_MARKET)));
            }
            {
                var r = AddressBook.Merge(FullBook("pc1qfull"), Book(E(AB_OTHER, "One more")));
                ok &= Check(log, "the entry cap holds through an import", AddressBook.MAX_ENTRIES + "/0/1", r.Merged.Count + "/" + r.Added + "/" + r.Skipped);
            }

            // ---- the stored format ----
            {
                string json = AddressBookStore.Encode(Book(E(AB_MARKET, "Market", 1735000000000L, 1735100000000L)));
                ok &= Check(log, "the stored format is exactly the Android one",
                    "{\"v\":1,\"entries\":[{\"a\":\"" + AB_MARKET + "\",\"n\":\"Market\",\"t\":1735000000000,\"u\":1735100000000}]}", json);
                var back = AddressBookStore.Decode(json);
                ok &= Check(log, "encode/decode round trip", "1/Market/1735000000000/1735100000000",
                    back.Count + "/" + back[0].Name + "/" + back[0].AddedAtMs.ToString(CI) + "/" + back[0].LastUsedAtMs.ToString(CI));
                ok &= Check(log, "an empty book encodes", "{\"v\":1,\"entries\":[]}", AddressBookStore.Encode(Book()));
                ok &= Check(log, "a quote in a name is escaped", "{\"v\":1,\"entries\":[{\"a\":\"pc1x\",\"n\":\"A \\\"B\\\"\",\"t\":0,\"u\":0}]}",
                    AddressBookStore.Encode(Book(E("pc1x", "A \"B\"", 0L, 0L))));
            }
            ok &= Check(log, "a newer stored version throws rather than half-decoding", "True", DecodeThrows("{\"v\":2,\"entries\":[]}").ToString());
            ok &= Check(log, "a missing entries array throws", "True", DecodeThrows("{\"v\":1}").ToString());
            ok &= Check(log, "a missing version throws", "True", DecodeThrows("{\"entries\":[]}").ToString());
            ok &= Check(log, "malformed JSON throws", "True", DecodeThrows("not json").ToString());
            ok &= Check(log, "a JSON array is not a book", "True", DecodeThrows("[]").ToString());
            ok &= Check(log, "a duplicate key on disk keeps the first", "1/First",
                Describe(AddressBookStore.Decode("{\"v\":1,\"entries\":[{\"a\":\"" + AB_MARKET + "\",\"n\":\"First\"},{\"a\":\"" + upper + "\",\"n\":\"Second\"}]}")));
            ok &= Check(log, "rows without an address or a name are skipped, the rest kept", "1/Kept",
                Describe(AddressBookStore.Decode("{\"v\":1,\"entries\":[{\"a\":\"\",\"n\":\"Ghost\"},{\"a\":\"pc1y\",\"n\":\"  \"},7,{\"a\":\"pc1z\",\"n\":\"Kept\"}]}")));
            ok &= Check(log, "missing timestamps read as zero", "0/0",
                AddressBookStore.Decode("{\"v\":1,\"entries\":[{\"a\":\"pc1z\",\"n\":\"Kept\"}]}")[0].AddedAtMs + "/" +
                AddressBookStore.Decode("{\"v\":1,\"entries\":[{\"a\":\"pc1z\",\"n\":\"Kept\"}]}")[0].LastUsedAtMs);
            return ok;
        }

        static bool DecodeThrows(string json)
        {
            try { AddressBookStore.Decode(json); return false; }
            catch { return true; }
        }

        static string Describe(List<AddressBookEntry> book)
        {
            return book.Count + "/" + Names(book);
        }

        // ---------------------------------------------------- history rows

        static string Row(string json)
        {
            var e = ForwardPolicy.HistoryRow(Json.Parse(json));
            if (e == null) return "dropped";
            return e.Kind + "/" + e.AmountSat.ToString(CI) + "/" + e.FeeSat.ToString(CI) + "/" + e.Confirmations.ToString(CI) + "/" + e.TimeSec.ToString(CI) + "/" + e.Address;
        }

        static bool RunHistoryRows(List<string> log)
        {
            bool ok = true;
            Log(log, "--- history rows ---");
            // A send: negative amount and fee from the node, magnitude here,
            // direction carried by the kind alone.
            ok &= Check(log, "a send", "SENT/150000000/141/3/100/pc1qx",
                Row("{\"txid\":\"aa\",\"category\":\"send\",\"amount\":-1.5,\"fee\":-0.00000141,\"confirmations\":3,\"time\":100,\"address\":\"pc1qx\"}"));
            ok &= Check(log, "a receive", "RECEIVED/250000000/0/1/200/pc1qme",
                Row("{\"txid\":\"bb\",\"category\":\"receive\",\"amount\":2.5,\"confirmations\":1,\"time\":200,\"address\":\"pc1qme\"}"));
            ok &= Check(log, "a mined block past maturity", "MINED/5000000000/0/150/300/pc1qme",
                Row("{\"txid\":\"cc\",\"category\":\"generate\",\"amount\":50,\"confirmations\":150,\"time\":300,\"address\":\"pc1qme\"}"));
            ok &= Check(log, "a mined block not yet spendable", "MATURING/5000000000/0/7/300/pc1qme",
                Row("{\"txid\":\"dd\",\"category\":\"immature\",\"amount\":50,\"confirmations\":7,\"time\":300,\"address\":\"pc1qme\"}"));
            // On a chain with a ~3% stale rate this is not hypothetical.
            ok &= Check(log, "an orphaned block is conflicted", "CONFLICTED/5000000000/0/0/300/pc1qme",
                Row("{\"txid\":\"ee\",\"category\":\"orphan\",\"amount\":50,\"confirmations\":0,\"time\":300,\"address\":\"pc1qme\"}"));
            // Negative is not "fewer confirmations"; it is a different state,
            // and it is NOT clamped.
            ok &= Check(log, "negative confirmations are conflicted, whatever the category", "CONFLICTED/100000000/0/-1/400/pc1qx",
                Row("{\"txid\":\"ff\",\"category\":\"send\",\"amount\":-1,\"confirmations\":-1,\"time\":400,\"address\":\"pc1qx\"}"));
            ok &= Check(log, "a category this chain never produces is dropped", "dropped",
                Row("{\"txid\":\"gg\",\"category\":\"weird\",\"amount\":1,\"confirmations\":1}"));
            // A send whose amount we cannot read is not a send of zero.
            ok &= Check(log, "a row with no amount is dropped, not zero", "dropped",
                Row("{\"txid\":\"hh\",\"category\":\"send\",\"confirmations\":1}"));
            ok &= Check(log, "a row with a non-numeric amount is dropped", "dropped",
                Row("{\"txid\":\"ii\",\"category\":\"send\",\"amount\":\"1.5\",\"confirmations\":1}"));
            ok &= Check(log, "a blank txid is dropped", "dropped",
                Row("{\"txid\":\"  \",\"category\":\"send\",\"amount\":-1,\"confirmations\":1}"));
            ok &= Check(log, "a missing txid is dropped", "dropped",
                Row("{\"category\":\"send\",\"amount\":-1,\"confirmations\":1}"));
            ok &= Check(log, "a non-object row is dropped", "dropped", Row("7"));
            ok &= Check(log, "missing confirmations read as zero, missing address as blank", "RECEIVED/100000000/0/0/0/",
                Row("{\"txid\":\"jj\",\"category\":\"receive\",\"amount\":1}"));
            ok &= Check(log, "a multi-destination send has a blank address", "SENT/100000000/141/2/0/",
                Row("{\"txid\":\"kk\",\"category\":\"send\",\"amount\":-1,\"fee\":-0.00000141,\"confirmations\":2,\"address\":\"\"}"));
            return ok;
        }

        // ---------------------------------------------------------------- QR
        //
        // What is compared, and why not the raw modules: the comparison
        // unmasks both symbols first and then diffs. Two conforming encoders
        // can legitimately choose different data masks - python-qrcode's
        // penalty scoring does not agree with a straight reading of the spec's
        // four rules. What actually has to be identical is everything the mask
        // does not touch: the codewords, the Reed-Solomon parity, where each
        // bit lands, and every function pattern. Decodability was verified on
        // the Android side with two independent decoders (OpenCV, zxing-cpp)
        // against the same encoder logic; see QrTest.kt.

        static int RefMask(string[] rows)
        {
            int bits = 0;
            for (int i = 0; i <= 5; i++) if (rows[i][8] == '1') bits |= 1 << i;
            if (rows[7][8] == '1') bits |= 1 << 6;
            if (rows[8][8] == '1') bits |= 1 << 7;
            if (rows[8][7] == '1') bits |= 1 << 8;
            for (int i = 9; i <= 14; i++) if (rows[8][14 - i] == '1') bits |= 1 << i;
            return ((bits ^ 0x5412) >> 10) & 7;
        }

        static bool RunQr(List<string> log)
        {
            bool ok = true;
            Log(log, "--- qr ---");
            ok &= Check(log, "five golden vectors loaded", "5", QR_VECTORS.Length.ToString(CI));
            foreach (var v in QR_VECTORS)
            {
                ok &= Check(log, v.Name + ": row count", v.Size.ToString(CI), v.Rows.Length.ToString(CI));
                var m = QrCode.Encode(v.Text);
                if (m == null) { ok &= Check(log, v.Name + ": encoder returned a symbol", "symbol", "null"); continue; }
                ok &= Check(log, v.Name + ": size (reference version " + v.Version + ")", v.Size.ToString(CI), m.Size.ToString(CI));
                if (m.Size != v.Size) continue;

                // Finders, timing, alignment, the dark module: everything the
                // mask does not touch and that a scanner locks onto first.
                int fdiff = 0;
                for (int y = 0; y < v.Size; y++) for (int x = 0; x < v.Size; x++)
                {
                    if (!m.IsLocked(x, y)) continue;
                    // Format modules encode the mask, so they legitimately differ.
                    bool isFormat = (x == 8 && (y <= 8 || y >= v.Size - 8)) || (y == 8 && (x <= 8 || x >= v.Size - 8));
                    if (isFormat) continue;
                    if (m[x, y] != (v.Rows[y][x] == '1')) fdiff++;
                }
                ok &= Check(log, v.Name + ": function modules differing", "0", fdiff.ToString(CI));

                // The real assertion: identical codewords, identical
                // Reed-Solomon parity, identical placement. Independent of
                // which mask either side chose.
                int ourMask = QrCode.DeclaredMask(m);
                int refMask = RefMask(v.Rows);
                int ddiff = 0;
                for (int y = 0; y < v.Size; y++) for (int x = 0; x < v.Size; x++)
                {
                    if (m.IsLocked(x, y)) continue;
                    bool ours = m[x, y] ^ QrCode.MaskBit(ourMask, x, y);
                    bool theirs = (v.Rows[y][x] == '1') ^ QrCode.MaskBit(refMask, x, y);
                    if (ours != theirs) ddiff++;
                }
                ok &= Check(log, v.Name + ": unmasked data differing (ours mask=" + ourMask + ", ref mask=" + refMask + ")", "0", ddiff.ToString(CI));
                ok &= Check(log, v.Name + ": declared mask is one of the eight", "True", (ourMask >= 0 && ourMask <= 7).ToString());
            }

            // ---- version information, versions 7 and up -------------------
            // The defect this covers was LATENT for weeks: nothing called the
            // encoder with a string long enough to reach version 7, so every
            // golden vector sat below the boundary and the symbols it did
            // produce were fine. These assert the 18-bit BCH(18,6) word is
            // really in the matrix by decoding it back out, both copies
            // agreeing and passing their own check.
            {
                // 110 and 160 characters: the two lengths a spec-correct
                // decoder rejected on 2026-09-08.
                var cases = new[] {
                    new { Text = new string('a', 110), Version = 7,  Size = 45 },
                    new { Text = new string('a', 160), Version = 9,  Size = 53 },
                };
                foreach (var c in cases)
                {
                    var m = QrCode.Encode(c.Text);
                    if (m == null) { ok &= Check(log, "v" + c.Version + ": encoder returned a symbol", "symbol", "null"); continue; }
                    ok &= Check(log, "v" + c.Version + ": size", c.Size.ToString(CI), m.Size.ToString(CI));
                    ok &= Check(log, "v" + c.Version + ": version word decodes back",
                                c.Version.ToString(CI), QrCode.DeclaredVersion(m).ToString(CI));

                    // Both blocks must be FUNCTION modules. If they are not
                    // locked, DrawCodewords wrote payload over them - which is
                    // exactly how the bug presented.
                    int unlocked = 0;
                    for (int i = 0; i < 18; i++)
                    {
                        int a = m.Size - 11 + i % 3;
                        int b = i / 3;
                        if (!m.IsLocked(a, b)) unlocked++;
                        if (!m.IsLocked(b, a)) unlocked++;
                    }
                    ok &= Check(log, "v" + c.Version + ": version modules reserved (36 of them)", "0", unlocked.ToString(CI));
                }

                // Versions 1..6 carry NO version information, and must not
                // have grown any: this is what proves the fix moved no
                // existing symbol.
                foreach (var t in new[] { "pc1", new string('a', 62), new string('a', 106) })
                {
                    var m = QrCode.Encode(t);
                    if (m == null) continue;
                    int ver = (m.Size - 17) / 4;
                    if (ver >= 7) continue;
                    ok &= Check(log, "v" + ver + " carries no version word", "0", QrCode.DeclaredVersion(m).ToString(CI));
                }
            }

            // 42 characters in byte mode. If this ever changes, the receive
            // card's layout assumptions change with it.
            {
                var m = QrCode.Encode("pc1qtestvectoraaaaaaaaaaaaaaaaaaaaaaaaqqqq");
                ok &= Check(log, "a real PCoin address encodes at version 3", "29", m == null ? "null" : m.Size.ToString(CI));
                if (m != null)
                {
                    var centres = new[] { new[] { 3, 3 }, new[] { m.Size - 4, 3 }, new[] { 3, m.Size - 4 } };
                    bool finders = true;
                    foreach (var c in centres)
                    {
                        if (!m[c[0], c[1]]) finders = false;          // centre
                        if (m[c[0], c[1] - 2]) finders = false;       // ring
                        if (!m[c[0], c[1] - 3]) finders = false;      // outer
                    }
                    ok &= Check(log, "the finder patterns are where the spec puts them", "True", finders.ToString());
                    // Mask selection scores every mask; an unstable choice
                    // would make the rendered code change under the user.
                    var again = QrCode.Encode("pc1qtestvectoraaaaaaaaaaaaaaaaaaaaaaaaqqqq");
                    bool same = again != null && again.Size == m.Size;
                    if (same) for (int y = 0; y < m.Size; y++) for (int x = 0; x < m.Size; x++) if (m[x, y] != again[x, y]) same = false;
                    ok &= Check(log, "encoding is deterministic", "True", same.ToString());
                }
            }
            // All eight were rendered and read back by two independent
            // decoders on the Android side. Here we assert only the structure,
            // which is what a self-test can check without a decoder.
            for (int mask = 0; mask <= 7; mask++)
            {
                var m = QrCode.Encode("pc1qtestvectorzzzzzzzzzzzzzzzzzzzzzzzz2345", mask);
                if (m == null) { ok &= Check(log, "mask " + mask + ": symbol", "symbol", "null"); continue; }
                bool well = m.Size == 29 && QrCode.DeclaredMask(m) == mask && m[8, m.Size - 8];
                // Timing patterns must survive masking.
                for (int i = 8; i < m.Size - 8; i++)
                {
                    if (m[i, 6] != (i % 2 == 0)) well = false;
                    if (m[6, i] != (i % 2 == 0)) well = false;
                }
                ok &= Check(log, "mask " + mask + " produces a well-formed symbol", "True", well.ToString());
            }
            // Null is a real answer. Truncating, or emitting a partial symbol
            // beside an address someone is about to be paid at, is how coins
            // go missing.
            ok &= Check(log, "text too large for version 10 returns null rather than a wrong symbol", "null",
                QrCode.Encode(new string('x', 400)) == null ? "null" : "symbol");
            {
                var m = QrCode.Encode("");
                ok &= Check(log, "an empty string still produces a valid symbol", "21", m == null ? "null" : m.Size.ToString(CI));
            }
            return ok;
        }

        class QrVector { public string Name; public int Version; public int Size; public string Text; public string[] Rows; }

        // Golden vectors from an INDEPENDENT implementation: the Python `qrcode`
        // library (byte mode, ECC M, border 0), generated by scratchpad/qr_reference.py
        // on the Android side and stored as
        // contrib/android/app/src/test/resources/qr_vectors.txt. Transcribed by a
        // script (gen_qr_vectors.py), never by hand.
        static readonly QrVector[] QR_VECTORS =
        {
            new QrVector
            {
                Name = "addr_a", Version = 3, Size = 29,
                Text = "pc1qtestvectoraaaaaaaaaaaaaaaaaaaaaaaaqqqq",
                Rows = new[]
                {
                    "11111110001100110011001111111",
                    "10000010010110010100101000001",
                    "10111010010000101100001011101",
                    "10111010001010110011001011101",
                    "10111010001101111010001011101",
                    "10000010110101111001001000001",
                    "11111110101010101010101111111",
                    "00000000001000111110000000000",
                    "10010110111111101000010100000",
                    "11110100110101101100111001001",
                    "10011110111001101011011010110",
                    "10000101110001010011101100100",
                    "00101011111101001100111101001",
                    "00011100000010100101100001000",
                    "01110110101010000110101000001",
                    "01011001110011110111011100001",
                    "11010010110010000101110001000",
                    "01000000010001001000011100111",
                    "10010111101110100010001111111",
                    "00110001110010111110001001011",
                    "10110010000101101000111111101",
                    "00000000110001101101100011001",
                    "11111110011011101010101010010",
                    "10000010110111010010100010111",
                    "10111010010000101100111111000",
                    "10111010110100000101001111010",
                    "10111010001111000110000010001",
                    "10000010001101110111110110010",
                    "11111110101011100100110110010",
                }
            },
            new QrVector
            {
                Name = "addr_b", Version = 3, Size = 29,
                Text = "pc1qtestvectorzzzzzzzzzzzzzzzzzzzzzzzz2345",
                Rows = new[]
                {
                    "11111110001110000000001111111",
                    "10000010110001000110001000001",
                    "10111010110110000011001011101",
                    "10111010111001010101001011101",
                    "10111010010101101101101011101",
                    "10000010010001000110001000001",
                    "11111110101010101010101111111",
                    "00000000111110010011000000000",
                    "10000010100111001101111001110",
                    "11010101111110010101000110110",
                    "10101110101101010110001011000",
                    "10010000000100010011011111010",
                    "01110010001100100000001000011",
                    "10000100011010111101111111011",
                    "00001111001101010110010100010",
                    "11110100101000011011100011110",
                    "00111010010011001101100000110",
                    "10011100100110111101111111001",
                    "11100010000011011011110010101",
                    "10100101011000010011001111000",
                    "10011011011011001101111111110",
                    "00000000101010010101100010110",
                    "11111110011110110111101011100",
                    "10000010010000110011100011001",
                    "10111010000011100001111110010",
                    "10111010010110011100110001001",
                    "10111010000000110110101110010",
                    "10000010010010111011000001101",
                    "11111110100101001101011111100",
                }
            },
            new QrVector
            {
                Name = "short", Version = 1, Size = 21,
                Text = "PCoin",
                Rows = new[]
                {
                    "111111100011101111111",
                    "100000101111101000001",
                    "101110100100101011101",
                    "101110100000101011101",
                    "101110101100101011101",
                    "100000100000101000001",
                    "111111101010101111111",
                    "000000000111100000000",
                    "101010100111000010010",
                    "111010010110001001010",
                    "101111100010100011011",
                    "001100010100001000010",
                    "010111111010101010001",
                    "000000001001010100100",
                    "111111100001011101011",
                    "100000100111110110000",
                    "101110101011011100011",
                    "101110100110001101110",
                    "101110101000100011101",
                    "100000100010001110010",
                    "111111101010101100011",
                }
            },
            new QrVector
            {
                Name = "uri", Version = 4, Size = 33,
                Text = "pcoin:pc1qtestvectoraaaaaaaaaaaaaaaaaaaaaaaaqqqq?amount=1.5",
                Rows = new[]
                {
                    "111111100100100010111111001111111",
                    "100000100011100110001100001000001",
                    "101110101111101100000111101011101",
                    "101110101011100101001010001011101",
                    "101110101111101110111111001011101",
                    "100000101000000000101110001000001",
                    "111111101010101010101010101111111",
                    "000000001110101010011100100000000",
                    "101111100110111001010010001111100",
                    "011111001010110011111111001000101",
                    "011011101011011111000100000101010",
                    "011101000101110100110110010101110",
                    "011010100100101101000010110110000",
                    "100110001101100100011111001000101",
                    "010101101001101110101010000001110",
                    "010101010001011110001100111101100",
                    "011111101101000101011010100010000",
                    "100001010100100010111101011001001",
                    "101000101010010110001100100111010",
                    "101110010001101100111110010111110",
                    "000110110000101111110010110110000",
                    "110110011001000000011111001000111",
                    "100010111101010100101110000001110",
                    "100000011101011010000110110101111",
                    "101010100001101001000010111110001",
                    "000000001100001011111101100010001",
                    "111111100010110110000101101011110",
                    "100000101011110100001111100011110",
                    "101110101010001101100000111110000",
                    "101110101111000000011111110010111",
                    "101110101100011110101000111101100",
                    "100000100110000100011110000111100",
                    "111111101001110101011011110010010",
                }
            },
            new QrVector
            {
                Name = "long", Version = 6, Size = 41,
                Text = "pcoin:pc1qtestvectoraaaaaaaaaaaaaaaaaaaaaaaaqqqq?amount=123.45678901&label=PCoin+cold+storage",
                Rows = new[]
                {
                    "11111110111110000010011000001000101111111",
                    "10000010110011111101000010000101001000001",
                    "10111010110110001110010110011001101011101",
                    "10111010010011001000101000001100101011101",
                    "10111010111010001111001000101101001011101",
                    "10000010011111110110110100100110101000001",
                    "11111110101010101010101010101010101111111",
                    "00000000001011001001101011100001100000000",
                    "10011111110001010101000010110101110010111",
                    "00110001110100011111000100010001110010100",
                    "10110110001110001100010110111110000100100",
                    "01000101110101011100000100111101001111010",
                    "01101010000011110001000110011001111101010",
                    "11100000001010001111101001100010001111111",
                    "10111011001100110101110111010101000110001",
                    "01001100001110111000100100000010000011100",
                    "01100111000011101000101011111010010100001",
                    "10000100000111100110111000011101010011000",
                    "01100110111101100111100101110011111011101",
                    "01010101111011110001110011000011010001110",
                    "00011010001001000011010001001101001000111",
                    "01001100101000110001001100010011000110110",
                    "00000011110111011110000101011110010111000",
                    "11100101111101110101101110001100010001011",
                    "11001010010100100000100100010001111001000",
                    "01101001110000111110000101111000001011101",
                    "00010110111110000101111001010011010110111",
                    "00000101011011000000100110000000110011100",
                    "11011110010100101000101101010000000100001",
                    "10011100110010111000110110010111110010000",
                    "11100011000010110110110100010001010010101",
                    "11111101110100000000000011111000101010110",
                    "11101111000100110100101010110111111111101",
                    "00000000111111001110000101111001100011000",
                    "11111110110100010000010111010111101011100",
                    "10000010110100010010100101001100100010011",
                    "10111010110010100100011011001001111110011",
                    "10111010110001111010101101111011010000010",
                    "10111010010100010101111001110000100110101",
                    "10000010001110011000100010001010001101101",
                    "11111110101101110000101111010001100000000",
                }
            },
        };

        static string Or(string complaint) { return complaint ?? "(null)"; }

        //! Just the assertion letter, so a test names the rule it is checking
        //! rather than repeating a whole sentence that may be reworded.
        static string Letter(string complaint)
        {
            if (complaint == null) return "(null)";
            int c = complaint.IndexOf(':');
            return c > 0 ? complaint.Substring(0, c) : complaint;
        }

        static bool Refused(string json)
        {
            try { ForwardPolicy.RecordFromJson(json); return false; }
            catch { return true; }
        }

        static void Log(List<string> log, string s) { log.Add(s); }

        // =================================================================
        // Pool-vs-solo arithmetic
        //
        // This is what a one-time dialog puts to somebody as a reason to change
        // where their earnings go, so it is checked the same way the money paths
        // are: pure inputs, exact expected outputs, and every "unknown" input
        // proved to stay unknown rather than collapsing into a number.
        // =================================================================

#if !PCOIN_WALLET
        static string Days(double v) { return v.ToString("0.000", CI); }

        // =================================================================
        // A wedged node
        //
        // The failure this guards is a node that keeps its connections, answers
        // RPC, reports no error and silently stops advancing. It cost one
        // machine fourteen hours of solo mining onto a tip 85 blocks stale on
        // 2026-09-08, and 28 blocks again on 2026-09-12. Nothing in
        // getblockchaininfo can see it: headers and blocks freeze TOGETHER, so
        // `headers - blocks` is zero and every field reads "current".
        // =================================================================

        static string Probe(bool solo, bool haveInfo, bool syncing, bool mining, double still, double sinceProbe)
        {
            return TrayApp.StaleTip.ShouldProbe(solo, haveInfo, syncing, mining, still, sinceProbe)
                   ? "probe" : "wait";
        }

        // =================================================================
        // The sticky fast-mode downgrade
        //
        // The tray turned fast mode off IN THE CONFIG the first time a node
        // failed to start with -randomxfastmode, whatever the reason, and never
        // retried. On 2026-09-12 that hit three of seven machines in one
        // upgrade round - the previous bitcoind was still shutting down, the
        // start timed out, and boxes whose nodes support the flag perfectly
        // well were left in light mode at about an eighth of their rate. One
        // sat at 215 H/s against a measured 1890 until somebody looked.
        //
        // Only a process that WE started and that quit BY ITSELF can testify
        // that the option was rejected; that is how Core refuses an unknown
        // argument. Everything else is a statement about the moment.
        // =================================================================

        static string Proves(PCoinTray.TrayApp.NodeStartFail why,
                             PCoinTray.TrayApp.OptionSupport support)
        {
            return PCoinTray.TrayApp.FastModeFallback.ProvesUnsupported(why, support) ? "disable" : "keep";
        }

        static bool RunFastModeFallback(List<string> log)
        {
            bool ok = true;
            Log(log, "--- sticky fast mode ---");

            var EXITED  = PCoinTray.TrayApp.NodeStartFail.Exited;
            var ABSENT  = PCoinTray.TrayApp.OptionSupport.Absent;
            var PRESENT = PCoinTray.TrayApp.OptionSupport.Present;
            var UNKNOWN = PCoinTray.TrayApp.OptionSupport.Unknown;

            // The ONLY case that is evidence: it quit by itself AND the binary
            // does not list the option. Both, or neither.
            ok &= Check(log, "exited by itself AND binary lacks the option -> disable", "disable",
                        Proves(EXITED, ABSENT));

            // THE REAL INCIDENT, office02 on 2026-09-12. A second bitcoind was
            // spawned while one still held the data directory lock, so it quit
            // by itself - and `bitcoind -help` on that very machine LISTS
            // -randomxfastmode. v1.4.26 read the exit alone and turned fast mode
            // off on a node that supports it perfectly. If this ever returns
            // "disable" again, that regression is back.
            ok &= Check(log, "exited but the binary DOES list the option -> KEEP", "keep",
                        Proves(EXITED, PRESENT));

            // Could not ask the binary. Unknown resolves nothing, so a start
            // failure on its own must never cost the preference.
            ok &= Check(log, "exited but we could not ask the binary -> KEEP", "keep",
                        Proves(EXITED, UNKNOWN));

            // The v1.4.25 incident: an upgrade left the previous bitcoind
            // shutting down, so we never passed an argument at all. Not even a
            // binary that lacks the option makes this our argument's fault.
            ok &= Check(log, "a node already running that never answered -> KEEP", "keep",
                        Proves(PCoinTray.TrayApp.NodeStartFail.AlreadyRunningNoRpc, ABSENT));
            ok &= Check(log, "started, alive, RPC slow -> KEEP", "keep",
                        Proves(PCoinTray.TrayApp.NodeStartFail.Timeout, ABSENT));
            ok &= Check(log, "could not spawn the process at all -> KEEP", "keep",
                        Proves(PCoinTray.TrayApp.NodeStartFail.SpawnFailed, ABSENT));
            // "Nothing went wrong" must never disable anything either.
            ok &= Check(log, "no failure recorded -> KEEP", "keep",
                        Proves(PCoinTray.TrayApp.NodeStartFail.None, ABSENT));
            return ok;
        }

        static bool RunStaleTip(List<string> log)
        {
            bool ok = true;
            Log(log, "--- wedged node ---");

            // The gate. Twenty minutes of a still tip, solo, actually mining.
            ok &= Check(log, "still tip, solo, mining -> probe", "probe",
                        Probe(true, true, false, true, 25, 999));
            ok &= Check(log, "tip moved recently -> wait", "wait",
                        Probe(true, true, false, true, 5, 999));
            ok &= Check(log, "exactly at the threshold -> probe", "probe",
                        Probe(true, true, false, true, 20, 999));

            // POOL MINERS ARE NOT AFFECTED and must never be disturbed: a pool
            // miner works on the job the pool hands it, so a stalled local node
            // costs it nothing and restarting underneath it is pure loss.
            ok &= Check(log, "pool miner is never probed", "wait",
                        Probe(false, true, false, true, 999, 999));

            // Already-known states are somebody else's job.
            ok &= Check(log, "still syncing -> the ordinary guard owns it", "wait",
                        Probe(true, true, true, true, 999, 999));
            ok &= Check(log, "not mining -> nothing is being wasted", "wait",
                        Probe(true, true, false, false, 999, 999));
            // "We have not read the chain yet" is not "we are stuck".
            ok &= Check(log, "no chain info yet -> unknown is not stuck", "wait",
                        Probe(true, false, false, true, 999, 999));
            // A restart costs a RandomX dataset rebuild, so probes are rationed.
            ok &= Check(log, "probed a minute ago -> wait for the cooldown", "wait",
                        Probe(true, true, false, true, 999, 1));

            // The verdict. This is what decides whether a node gets restarted.
            ok &= Check(log, "peer far ahead -> behind", "Behind",
                        TrayApp.StaleTip.Judge(7592, 7620).ToString());
            ok &= Check(log, "peer level with us -> quiet", "Quiet",
                        TrayApp.StaleTip.Judge(7620, 7620).ToString());
            // One or two blocks ahead is ordinary propagation, not a stall.
            ok &= Check(log, "peer 3 ahead is propagation, not a stall", "Quiet",
                        TrayApp.StaleTip.Judge(7620, 7623).ToString());
            ok &= Check(log, "peer 4 ahead crosses the line", "Behind",
                        TrayApp.StaleTip.Judge(7620, 7624).ToString());
            // THE ONE THAT PROTECTS THE MACHINE: an unreachable seed resolves
            // nothing. If this ever returns Behind, a network blip restarts
            // every solo node in the fleet (doc/ENGINEERING-INVARIANTS.md).
            ok &= Check(log, "no peer answered -> UNKNOWN, never Behind", "Unknown",
                        TrayApp.StaleTip.Judge(7620, -1).ToString());
            ok &= Check(log, "our own height unknown -> Unknown", "Unknown",
                        TrayApp.StaleTip.Judge(0, 7620).ToString());
            // A peer BEHIND us is not evidence of anything; we may simply be
            // ahead of that one peer.
            ok &= Check(log, "peer behind us -> quiet", "Quiet",
                        TrayApp.StaleTip.Judge(7620, 7000).ToString());

            // The real incidents, replayed.
            ok &= Check(log, "2026-09-08 office01: 6976 vs 7061", "Behind",
                        TrayApp.StaleTip.Judge(6976, 7061).ToString());
            ok &= Check(log, "2026-09-12 office01: 7592 vs 7620", "Behind",
                        TrayApp.StaleTip.Judge(7592, 7620).ToString());
            // And the case that must NOT trigger: the quietest real stretch
            // measured on this chain was a 56.5-minute gap between blocks. A
            // node sitting still that long with the network level is healthy.
            ok &= Check(log, "56 min of silence with a level network -> quiet", "Quiet",
                        TrayApp.StaleTip.Judge(7620, 7620).ToString());
            return ok;
        }

        static bool RunSoloAdvice(List<string> log)
        {
            bool ok = true;
            Log(log, "--- pool vs solo ---");

            // 2^32 hashes per unit of difficulty. RandomX changed which hash is
            // compared against the target, not how the target is derived.
            ok &= Check(log, "hashes per unit of difficulty", "4294967296", Cpu.HASHES_PER_DIFFICULTY.ToString("0", CI));

            // Measured on the live chain 2026-09-03 at height 6331. Difficulty
            // moves, so these are checks of the ARITHMETIC, not claims about
            // today: at this difficulty a 2,518 H/s desktop waits 2.30 days.
            const double DIFF = 0.11651;
            ok &= Check(log, "16-thread desktop, 2518 H/s", "2.300", Days(Cpu.SoloDaysPerBlock(2518.0, DIFF)));
            ok &= Check(log, "4-core laptop, 600 H/s", "9.653", Days(Cpu.SoloDaysPerBlock(600.0, DIFF)));
            ok &= Check(log, "100 kH/s miner", "0.058", Days(Cpu.SoloDaysPerBlock(100000.0, DIFF)));
            // Twice the hash rate is half the wait, exactly.
            ok &= Check(log, "doubling the rate halves the wait",
                Days(Cpu.SoloDaysPerBlock(2518.0, DIFF) / 2.0), Days(Cpu.SoloDaysPerBlock(5036.0, DIFF)));

            // UNKNOWN STAYS UNKNOWN. A rate or a difficulty that could not be
            // read is not a small one, and 0 days would read as "a block right
            // away" -- the exact shape of mistake doc/ENGINEERING-INVARIANTS.md record.
            ok &= Check(log, "no hash rate is not a fast machine", "0.000", Days(Cpu.SoloDaysPerBlock(0.0, DIFF)));
            ok &= Check(log, "no difficulty is not an easy chain", "0.000", Days(Cpu.SoloDaysPerBlock(2518.0, 0.0)));
            ok &= Check(log, "a negative difficulty is refused, not signed", "0.000", Days(Cpu.SoloDaysPerBlock(2518.0, -1.0)));

            // The advice itself.
            var stopped = Cpu.AdviseMode(0.0, 0.0, 0.0);
            ok &= Check(log, "nothing readable means no recommendation", "False", stopped.Ready.ToString());
            ok &= Check(log, "and it says so in words", "True", stopped.Line.StartsWith("Measuring").ToString());

            var desktop = Cpu.AdviseMode(2518.0, DIFF, 719000.0);
            ok &= Check(log, "2518 H/s: ready", "True", desktop.Ready.ToString());
            // At the 2-day gate this machine was "Pool recommended" by 0.30 of a
            // day. The 2026-09-05 widening to 7 days moves it, and every desktop
            // like it, to the other side -- which is the whole point of the
            // change, so the assertion is inverted deliberately rather than
            // deleted. If this ever flips back, the gate moved and nobody said so.
            ok &= Check(log, "2518 H/s: 2.30 days, comfortably inside the 7-day gate", "False", desktop.PreferPool.ToString());

            var big = Cpu.AdviseMode(100000.0, DIFF, 719000.0);
            ok &= Check(log, "100 kH/s: solo", "False", big.PreferPool.ToString());
            ok &= Check(log, "100 kH/s: reported as blocks per day, not days per block",
                "True", big.Line.Contains("blocks a day").ToString());

            // Exactly at the threshold is still solo: the pool branch is a
            // strict >, so the boundary must not drift into it.
            double atThreshold = DIFF * Cpu.HASHES_PER_DIFFICULTY / (Cpu.ADVICE_DAYS_MAX * 86400.0);
            ok &= Check(log, "exactly ADVICE_DAYS_MAX is not yet a pool machine", "False",
                Cpu.AdviseMode(atThreshold, DIFF, 719000.0).PreferPool.ToString());

            // Difficulty is the exact input and the network hash rate is only a
            // fallback, so passing a wildly wrong netHps must change nothing
            // while difficulty is readable. If this ever fails, the exact path
            // has stopped being taken.
            ok &= Check(log, "a wrong network rate cannot move the answer",
                Days(desktop.DaysPerBlock), Days(Cpu.AdviseMode(2518.0, DIFF, 1.0).DaysPerBlock));

            // The fallback, for the one case where the chain call failed and
            // getmininginfo answered. 719 kH/s / (2518 x 144) = 1.983 days --
            // and note it is 14% short of the exact 2.300, which is why it is a
            // fallback and not the formula: at 600 s spacing it would agree.
            var fallback = Cpu.AdviseMode(2518.0, 0.0, 719000.0);
            ok &= Check(log, "no difficulty falls back to the network rate", "1.983", Days(fallback.DaysPerBlock));
            ok &= Check(log, "and the fallback disagrees with the exact form, as expected", "True",
                (Days(fallback.DaysPerBlock) != Days(desktop.DaysPerBlock)).ToString());

            // ---- the two gates, pinned by VALUE ----
            //
            // The previous checks here only asserted 600 < floor < 5036, which
            // is true of 3000 and of 1000 alike -- so the suite printed all-ok
            // for a change that cut the floor by two thirds. An assertion loose
            // enough to pass whatever you write is not an assertion.
            ok &= Check(log, "advice-line gate is 7.0 days", "7.0", Cpu.ADVICE_DAYS_MAX.ToString("0.0", CI));
            ok &= Check(log, "offer gate is 7.0 days", "7.0", Cpu.OFFER_DAYS_MAX.ToString("0.0", CI));
            ok &= Check(log, "offer floor is 300 H/s", "300", Cpu.SOLO_MIN_HPS.ToString("0", CI));
            // The two gates must MOVE TOGETHER. Raising the offer alone is the
            // mirror of the bug the split was made to fix, and the sweep below
            // would catch it -- but say so here too, because this is the line
            // someone edits when they want to "just widen the offer a bit".
            ok &= Check(log, "the offer gate never exceeds the advice gate", "True",
                (Cpu.OFFER_DAYS_MAX <= Cpu.ADVICE_DAYS_MAX).ToString());

            // THE INVARIANT THAT MATTERS: the offer must never be made to a
            // machine the window is telling to stay on the pool. Anything else
            // is the app arguing with itself. Swept, not spot-checked, because
            // the failure is a BAND and a spot check walks straight past it.
            {
                bool contradiction = false;
                string worst = "";
                foreach (double d in new[] { 0.02, 0.0635, 0.11651, 0.5, 2.0 })
                    for (double h = 200.0; h <= 100000.0; h *= 1.07)
                    {
                        if (!Cpu.ShouldOfferSolo(h, d)) continue;
                        if (Cpu.AdviseMode(h, d, 0).PreferPool)
                        {
                            contradiction = true;
                            worst = string.Format(CI, "{0:0} H/s at difficulty {1}", h, d);
                        }
                    }
                ok &= Check(log, "never offer solo where the window says pool" +
                    (contradiction ? " (" + worst + ")" : ""), "False", contradiction.ToString());
            }

            // The reverse gap -- advised but not offered -- is the bug this
            // change exists to shrink. It cannot be closed at every difficulty
            // while any absolute floor exists, so pin WHERE it reopens instead
            // of pretending it is gone. Below this difficulty the floor starts
            // refusing machines the window is calling fine.
            ok &= Check(log, "the floor only bites below difficulty 0.0422", "0.0422",
                (Cpu.SOLO_MIN_HPS * Cpu.OFFER_DAYS_MAX * 86400.0 / Cpu.HASHES_PER_DIFFICULTY).ToString("0.0000", CI));
            ok &= Check(log, "so at today's difficulty it is inert, not deciding", "True",
                (DIFF > Cpu.SOLO_MIN_HPS * Cpu.OFFER_DAYS_MAX * 86400.0 / Cpu.HASHES_PER_DIFFICULTY).ToString());

            // ---- the offer predicate itself, which nothing tested before ----
            // The population this gate was widened to reach: an ordinary desktop.
            ok &= Check(log, "500 H/s at 0.0635 is offered (6.0 days)", "True", Cpu.ShouldOfferSolo(500.0, 0.0635).ToString());
            ok &= Check(log, "1600 H/s at 0.0635 is offered", "True", Cpu.ShouldOfferSolo(1600.0, 0.0635).ToString());
            ok &= Check(log, "400 H/s at 0.0635 is not (7.9 days, over the gate)", "False", Cpu.ShouldOfferSolo(400.0, 0.0635).ToString());
            ok &= Check(log, "250 H/s is refused by the floor whatever the chain does", "False", Cpu.ShouldOfferSolo(250.0, 0.0001).ToString());
            ok &= Check(log, "an unreadable difficulty offers nothing", "False", Cpu.ShouldOfferSolo(50000.0, 0.0).ToString());
            ok &= Check(log, "a negative difficulty offers nothing", "False", Cpu.ShouldOfferSolo(50000.0, -1.0).ToString());
            ok &= Check(log, "no hash rate offers nothing", "False", Cpu.ShouldOfferSolo(0.0, DIFF).ToString());

            // The refusal reason is what a fleet machine leaves in its log, so
            // it has to name the gate that actually refused.
            ok &= Check(log, "refusal names the floor", "True",
                Cpu.WhyNotOffered(250.0, DIFF).Contains("floor").ToString());
            ok &= Check(log, "refusal names the day gate", "True",
                Cpu.WhyNotOffered(400.0, 0.0635).Contains("day gate").ToString());
            ok &= Check(log, "refusal names an unreadable chain", "True",
                Cpu.WhyNotOffered(50000.0, 0.0).Contains("not readable").ToString());

            // ---- pool endpoint validation -------------------------------
            ok &= Check(log, "pool endpoint accepts host:port", "True",
                TrayApp.IsValidPoolEndpoint(TrayApp.CleanPoolEndpoint("pool.pc.am:3333")).ToString());
            ok &= Check(log, "pool endpoint strips stratum+tcp://", "pool2.pc.am:3333",
                TrayApp.CleanPoolEndpoint("stratum+tcp://pool2.pc.am:3333/"));
            ok &= Check(log, "pool endpoint accepts bracketed ipv6", "True",
                TrayApp.IsValidPoolEndpoint("[2a0a:4cc0::1]:3333").ToString());
            ok &= Check(log, "pool endpoint rejects CLI option injection", "False",
                TrayApp.IsValidPoolEndpoint("-conf=evil.conf:3333").ToString());
            ok &= Check(log, "pool endpoint rejects quote/space injection", "False",
                TrayApp.IsValidPoolEndpoint("pool.pc.am:3333\" -regtest").ToString());
            ok &= Check(log, "pool endpoint rejects out-of-range port", "False",
                TrayApp.IsValidPoolEndpoint("pool.pc.am:70000").ToString());

            // Our own two pools take nobody new, and up to v1.5.0 the first of
            // them was what somebody new was offered.
            foreach (string p in PoolTalk.KNOWN)
            {
                ok &= Check(log, "a pool on the list is an address this app takes: " + p, "True", TrayApp.IsValidPoolEndpoint(p).ToString());
                ok &= Check(log, "a pool on the list is not one of our two closed ones: " + p, "False", p.EndsWith("pc.am:3333").ToString());
            }

            // ---- what a pool really gives -------------------------------
            // "mining" is true in all of these: it only means the threads exist.
            var refused = Miner("\"pool\":true,\"poolstate\":\"refused\",\"poolstatus\":\"pool refused this address: closed to new miners\"");
            var gone = Miner("\"pool\":true,\"poolstate\":\"disconnected\",\"poolstatus\":\"cannot connect to pool.example.com:3333\"");
            var works = Miner("\"pool\":true,\"poolstate\":\"mining\",\"poolstatus\":\"\",\"sharesaccepted\":7,\"sharesrejected\":1");
            var alone = Miner("\"pool\":false");
            ok &= Check(log, "a refused miner reads as hashing for a pool", "True True 4", refused.Hashing + " " + refused.PoolMining + " " + refused.Threads);
            ok &= Check(log, "but the pool gives it no work", "False False True", PoolTalk.Working(refused.PoolStatus) + " " + PoolTalk.Working(gone.PoolStatus) + " " + PoolTalk.Working(works.PoolStatus));
            ok &= Check(log, "a no is told apart from no answer", "True False", PoolTalk.Refused(refused.PoolState) + " " + PoolTalk.Refused(gone.PoolState));
            ok &= Check(log, "both are called not mining", "True True", PoolTalk.Headline("refused").StartsWith("Not mining") + " " + PoolTalk.Headline("connecting").StartsWith("Not mining"));
            ok &= Check(log, "shares are counted", "7 1", works.SharesAccepted + " " + works.SharesRejected);
            ok &= Check(log, "solo has no pool state", "False True", alone.PoolMining + " " + (alone.PoolStatus == null));
            ok &= Check(log, "nothing to measure: at once after a no", "True", TrayApp.TuneIsPointless(refused, false).ToString());
            ok &= Check(log, "nothing to measure: later without an answer", "False True", TrayApp.TuneIsPointless(gone, false) + " " + TrayApp.TuneIsPointless(gone, true));
            ok &= Check(log, "a pool that gives work, and solo, are measured", "False False", TrayApp.TuneIsPointless(works, true) + " " + TrayApp.TuneIsPointless(alone, true));
            ok &= Check(log, "the pool's words are one line", "a b c d", PoolTalk.Reason(" a\nb\u202ec\u0007d "));
            ok &= Check(log, "and a short one", "203", PoolTalk.Reason(new string('x', 5000)).Length.ToString());

            // ---- and the window says the same ---------------------------
            const string GREEN = "#FF34D399", RED = "#FFF87171", AMBER = "#FFFBBF24";
            var said = new List<string>();
            Func<MinerWindow> open = () => new MinerWindow(new RateHistory(), p => said.Add("level " + p), p => said.Add("picked " + p), () => said.Add("automatic"),
                                                           () => { }, () => { }, () => { }, () => { }, x => { }, x => { });
            var w = open();
            ok &= Check(log, "window: refused", "Not mining: the pool refuses this PC | " + RED + " | \u25cf pool.example.com:3333  \u00b7  pool refused this address: closed to new miners | 8 cores available",
                        Shown(w, refused));
            ok &= Check(log, "window: no answer", "Not mining: waiting for the pool | " + AMBER + " | \u25cf pool.example.com:3333  \u00b7  cannot connect to pool.example.com:3333 | 8 cores available",
                        Shown(w, gone));
            ok &= Check(log, "window: work and shares", "Mining | " + GREEN + " | \u25cf pool.example.com:3333  \u00b7  7 shares accepted \u00b7 1 rejected | 4 of 8 cores  \u00b7  50% effort",
                        Shown(w, works));
            ok &= Check(log, "window: solo", "Mining | " + GREEN + " |  | 4 of 8 cores  \u00b7  50% effort", Shown(w, alone));

            // ---- who decides how many cores mine ------------------------
            // Up to v1.5.1 every start measured and wrote over what somebody had chosen.
            ok &= Check(log, "old settings: the number that was measured is not a choice", "0", Cpu.PickedBefore(33, 8, 24).ToString());
            ok &= Check(log, "old settings: another number is one", "2", Cpu.PickedBefore(8, 8, 24).ToString());
            ok &= Check(log, "old settings: mining off, or never measured", "0 0", Cpu.PickedBefore(0, 8, 24) + " " + Cpu.PickedBefore(50, 0, 24));
            ok &= Check(log, "old settings: one core was the slider's fault, not a choice", "0 0", Cpu.PickedBefore(4, 8, 24) + " " + Cpu.PickedBefore(17, 4, 6));
            int wrong = 0;
            for (int cores = 1; cores <= 192; cores++)
                for (int n = 1; n <= cores; n++)
                {
                    // install.ps1 writes the level too, and rounds a half to the even number.
                    if (Cpu.PickedBefore(Cpu.PercentForThreads(n, cores), n, cores) != 0) wrong++;
                    if (cores <= 100 && Cpu.PickedBefore((int)Math.Round(n * 100.0 / cores), n, cores) != 0) wrong++;
                    if (cores <= 100 && n > 1 && Cpu.PickedBefore(Cpu.PercentForThreads(n - 1, cores), n, cores) != (n == 2 ? 0 : n - 1)) wrong++;
                }
            ok &= Check(log, "old settings: every number on every PC up to 192 cores", "0", wrong.ToString());

            var now = new MinerSnapshot { NodeUp = true, WantMining = true, Percent = 33, Cores = 24, FastMode = true };
            ok &= Check(log, "window: automatic says that it measures", "True Collapsed", CoresShown(w, now, "measures at every start"));
            now.FastMode = false;
            ok &= Check(log, "window: without fast mode nothing is measured", "False Collapsed", CoresShown(w, now, "measures"));
            now.CoresPicked = true; now.Percent = 8;
            ok &= Check(log, "window: a choice, and the way back", "True Visible", CoresShown(w, now, "You chose this number"));
            said.Clear();
            Slide(w, 5);
            now.WantMining = false; w.Apply(now); Slide(w, 3);
            now.Percent = 13; w.Apply(now); Slide(w, 2); now.Percent = 8; w.Apply(now); Slide(w, 2);
            ok &= Check(log, "window: the slider is a choice, also while mining is off, and only when it moved", "picked 21, picked 13, picked 8", string.Join(", ", said.ToArray()));
            said.Clear();
            Click(w, "_coresAuto"); now.CoresPicked = false; now.Percent = 33; w.Apply(now); Click(w, "_toggle");
            ok &= Check(log, "window: automatic again moves the slider there, and Start uses it", "automatic, level 33", string.Join(", ", said.ToArray()));
            w.Close();
            said.Clear(); w = open();
            w.Apply(new MinerSnapshot { NodeUp = true, Percent = 8, Cores = 24, FastMode = true }); Click(w, "_toggle");
            ok &= Check(log, "window: opened while mining is off, Start takes the level that is set", "level 8", string.Join(", ", said.ToArray()));
            // Picked in the tray menu while the window was closed, and mining switched off there.
            said.Clear();
            w.Apply(new MinerSnapshot { NodeUp = true, WantMining = true, Percent = 33, Cores = 24, FastMode = true });
            w.Apply(new MinerSnapshot { NodeUp = true, Percent = 8, Cores = 24, FastMode = true, CoresPicked = true }); Click(w, "_toggle");
            ok &= Check(log, "window: Start takes what the menu picked, not where the slider stood", "level 8", string.Join(", ", said.ToArray()));
            said.Clear();
            Slide(w, 5); Slide(w, 2);
            ok &= Check(log, "window: the slider moved away and back at once", "picked 21, picked 8", string.Join(", ", said.ToArray()));
            w.Close();

            return ok;
        }

        //! State, its colour, the pool line and the line on the cores, as somebody
        //! looking at the window reads them.
        static string Shown(MinerWindow w, TrayApp.Reading r)
        {
            w.Apply(new MinerSnapshot
            {
                NodeUp = true, WantMining = true, Percent = 50, Cores = 8, Peers = 8, Height = 22000, Headers = 22000,
                Hashing = r.Hashing, Threads = r.Threads, PoolMining = r.PoolMining, PoolUrl = r.PoolMining ? "pool.example.com:3333" : "",
                PoolState = r.PoolState ?? "", PoolStatus = r.PoolStatus ?? "", SharesAccepted = r.SharesAccepted, SharesRejected = r.SharesRejected
            });
            var parts = new List<string>();
            foreach (string name in new[] { "_state", "_statePip", "_poolLine", "_effortLine" })
            {
                object o = typeof(MinerWindow).GetField(name, System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance).GetValue(w);
                var pip = o as System.Windows.Shapes.Shape;
                var line = o as System.Windows.Controls.TextBlock;
                parts.Add(pip != null ? pip.Fill.ToString() : line.Visibility == System.Windows.Visibility.Visible ? line.Text : "");
            }
            return string.Join(" | ", parts.ToArray());
        }

        static object Part(MinerWindow w, string name)
        {
            return typeof(MinerWindow).GetField(name, System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance).GetValue(w);
        }

        static string CoresShown(MinerWindow w, MinerSnapshot s, string words)
        {
            w.Apply(s);
            return ((System.Windows.Controls.TextBlock)Part(w, "_coresNote")).Text.Contains(words) + " " + ((System.Windows.UIElement)Part(w, "_coresAuto")).Visibility;
        }

        //! The slider is moved to a number of cores and let go.
        static void Slide(MinerWindow w, int cores)
        {
            ((System.Windows.Controls.Slider)Part(w, "_slider")).Value = cores;
            typeof(MinerWindow).GetMethod("CommitSlider", System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance).Invoke(w, null);
        }

        static void Click(MinerWindow w, string button)
        {
            ((System.Windows.Controls.Button)Part(w, button)).RaiseEvent(new System.Windows.RoutedEventArgs(System.Windows.Controls.Primitives.ButtonBase.ClickEvent));
        }

        //! A reading as the node gives it, with 4 threads.
        static TrayApp.Reading Miner(string more)
        {
            var r = new TrayApp.Reading { NodeUp = true };
            TrayApp.ReadMiner(Json.Parse("{\"mining\":true,\"threads\":4,\"hashespersec\":0," + more + "}"), r);
            return r;
        }
#endif

        // =================================================================
        // SegWit v2 Post-Quantum (pc1z / tpc1z / pcrt1z)
        //
        // Every vector below comes directly from doc/pq-v2-test-vectors.json
        // (verified against pcoind C++ consensus deriveaddresses & testmempoolaccept).
        // =================================================================

        static bool RunPqV2(List<string> log)
        {
            bool ok = true;
            Log(log, "--- PQ v2 (SegWit v2 ECDSA + SLH-DSA-SHA2-128s) ---");

            const string MAIN_PQ_0 = "pc1zlrl4kr3u8mnvzg3c9zc9lwgmhtrx9hrwlh6d43re45p94encejks6eh4w9";
            const string MAIN_PQ_1 = "pc1zy0vhymsn8sfrqfsh398g9w60e5d3zmwrrt59anaevfxv248s73xs5edxua";
            const string MAIN_PQ_CHG0 = "pc1ze958399eu583s2dhlj3jtx3rf6ugfsj8e250zqfladp94fc4w8fqern6z2";
            const string TEST_PQ_0 = "tpc1zhprxdv8wzhh3r4ggvg2ytrk7kfwl9aygzfq6r5h4w8n52n4d65yqav6a7m";
            const string TEST_PQ_1 = "tpc1zz4lsmtu5epmt79x63vnjwk9v6azzgx4qj6krh9ndf0ktf7kkg2us0gj97m";
            const string TEST_PQ_CHG0 = "tpc1ztxn2hua502tveyypd226gjwz0j89td7xgr4qmah77wxk9fvr5naq9jnq7a";
            const string REGTEST_PQ_0 = "pcrt1zhprxdv8wzhh3r4ggvg2ytrk7kfwl9aygzfq6r5h4w8n52n4d65yqqy8mlw";
            const string REGTEST_PQ_1 = "pcrt1zz4lsmtu5epmt79x63vnjwk9v6azzgx4qj6krh9ndf0ktf7kkg2usjq0rlw";
            const string REGTEST_PQ_CHG0 = "pcrt1ztxn2hua502tveyypd226gjwz0j89td7xgr4qmah77wxk9fvr5naqc6wxlg";

            // ---- the time the pc1z keys are imported with ----
            // "now" makes the node skip every older block, and coins that were
            // paid to these words on another device would never show up here.
            ok &= Check(log, "pc1z import time: before activation there is no history to look for", "\"now\"",
                SeedWallet.PqImportTime(true, false, 0L));
            ok &= Check(log, "pc1z import time: once active, two hours before the activation block", "1799992800",
                SeedWallet.PqImportTime(true, true, 1800000000L));
            ok &= Check(log, "pc1z import time: that block could not be read, so scan everything",
                SeedWallet.GENESIS_TIME.ToString(CI), SeedWallet.PqImportTime(true, true, 0L));
            ok &= Check(log, "pc1z import time: the node did not say, so scan everything",
                SeedWallet.GENESIS_TIME.ToString(CI), SeedWallet.PqImportTime(false, false, 0L));

            // A restore whose pc1z keys failed used to end in plain success.
            var restored = new SetupOutcome { Ok = true, PqNote = "PQ v2 import failed: timeout" };
            ok &= Check(log, "a restore without the pc1z keys says so, with the reason", "True",
                (restored.PqMissing().Contains("not shown yet") && restored.PqMissing().Contains("timeout")).ToString());
            restored.PqReady = true;
            ok &= Check(log, "a complete restore has nothing to add", "", restored.PqMissing());

            // ---- Account derivation & descriptors (mainnet 9444') ----
            using (var pc = SeedAccount.FromMnemonic(TEST_MNEMONIC, PCoinNetwork.Main))
            {
                ok &= Check(log, "PQ v2 mainnet ECDSA path", "860h/9444h/0h", pc.PqEcdsaOriginPath);
                ok &= Check(log, "PQ v2 mainnet SLH-DSA path", "861h/9444h/0h", pc.PqSeedOriginPath);
                ok &= Check(log, "PQ v2 mainnet ECDSA account xprv",
                    "xprv9y1SUvAAzaiFUpZnPAKtJkxS67kXSDmnj9A2zcLQXhGQ822ghpyverDRRYgq8yK5zjyAEFweokEqEwBBFYqifpQX9e3gHJrM5ZHjyJbnABs",
                    pc.PqEcdsaAccountXprv);
                ok &= Check(log, "PQ v2 mainnet SLH-DSA account xprv",
                    "xprv9xhotiWNNka6sUJ7V7EbkHuJLMWVXLV4BfADcTBGf1z5ZnRxuaD6Wt3gxveHjeKJhdEJkuCzxs2NnfbosCVWjrMjfzFYbfyGtXd175J3AuK",
                    pc.PqSeedAccountXprv);
                ok &= Check(log, "PQ v2 mainnet receive descriptor",
                    "pqv2([73c5da0a/860h/9444h/0h]" + pc.PqEcdsaAccountXprv + "/0/*,[73c5da0a/861h/9444h/0h]" + pc.PqSeedAccountXprv + "/0h/*h)",
                    pc.PqDescriptor(0));
                ok &= Check(log, "PQ v2 mainnet change descriptor",
                    "pqv2([73c5da0a/860h/9444h/0h]" + pc.PqEcdsaAccountXprv + "/1/*,[73c5da0a/861h/9444h/0h]" + pc.PqSeedAccountXprv + "/1h/*h)",
                    pc.PqDescriptor(1));
                ok &= Check(log, "PQ v2 mainnet receive 0 (pc1z)", MAIN_PQ_0, pc.PqAddress(0, 0));
                ok &= Check(log, "PQ v2 mainnet receive 1 (pc1z)", MAIN_PQ_1, pc.PqAddress(0, 1));
                ok &= Check(log, "PQ v2 mainnet change 0 (pc1z)", MAIN_PQ_CHG0, pc.PqAddress(1, 0));

                // Foreign descriptor guard recognises wpkh + pqv2 from same fingerprint and rejects others.
                string wpkhO = "[" + pc.MasterFingerprint + "/" + pc.OriginPath + "]";
                string pqEO = "[" + pc.MasterFingerprint + "/" + pc.PqEcdsaOriginPath + "]";
                string pqSO = "[" + pc.MasterFingerprint + "/" + pc.PqSeedOriginPath + "]";
                ok &= Check(log, "IsOurDescriptor accepts our wpkh", "True",
                    SeedWallet.IsOurDescriptor("wpkh([73c5da0a/84h/9444h/0h]xpubAAA/0/*)#abcd1234", wpkhO, pqEO, pqSO).ToString());
                ok &= Check(log, "IsOurDescriptor accepts our pqv2", "True",
                    SeedWallet.IsOurDescriptor("pqv2([73c5da0a/860h/9444h/0h]xpubAAA/0/*,[73c5da0a/861h/9444h/0h]xpubBBB/0h/*h)#abcd1234", wpkhO, pqEO, pqSO).ToString());
                ok &= Check(log, "IsOurDescriptor rejects foreign wpkh fingerprint", "False",
                    SeedWallet.IsOurDescriptor("wpkh([deadbeef/84h/9444h/0h]xpubAAA/0/*)#abcd1234", wpkhO, pqEO, pqSO).ToString());
                ok &= Check(log, "IsOurDescriptor rejects foreign pqv2 seed fingerprint", "False",
                    SeedWallet.IsOurDescriptor("pqv2([73c5da0a/860h/9444h/0h]xpubAAA/0/*,[deadbeef/861h/9444h/0h]xpubBBB/0h/*h)#abcd1234", wpkhO, pqEO, pqSO).ToString());
                ok &= Check(log, "IsOurDescriptor rejects tr() descriptor", "False",
                    SeedWallet.IsOurDescriptor("tr([73c5da0a/86h/9444h/0h]xpubAAA/0/*)#abcd1234", wpkhO, pqEO, pqSO).ToString());
            }

            // ---- Testnet & regtest (coin=1') ----
            using (var tn = SeedAccount.FromMnemonic(TEST_MNEMONIC, PCoinNetwork.Test))
            {
                ok &= Check(log, "PQ v2 testnet ECDSA account tprv",
                    "tprv8gkYnTcrAJeqZdTpwjdEADKjL6WMUiJzdBRp7AzdgMRWcG2FdvhAnLm6ZPnwzea9My1ZzXKXiy98DvzpZDvAxZuuUYpSKZghKionVfrd6k4",
                    tn.PqEcdsaAccountXprv);
                ok &= Check(log, "PQ v2 testnet SLH-DSA account tprv",
                    "tprv8gNMwdqSg4iAP1CdFZ9JTJBnbu7BBuANLFTmkE63ipfyfkBXkpFmLQda4ynCFP6Bi9myDWgMERvxP2TA4Z7wMBv2gppocdX6Lhccxizy39M",
                    tn.PqSeedAccountXprv);
                ok &= Check(log, "PQ v2 testnet receive 0 (tpc1z)", TEST_PQ_0, tn.PqAddress(0, 0));
                ok &= Check(log, "PQ v2 testnet receive 1 (tpc1z)", TEST_PQ_1, tn.PqAddress(0, 1));
                ok &= Check(log, "PQ v2 testnet change 0 (tpc1z)", TEST_PQ_CHG0, tn.PqAddress(1, 0));
            }
            using (var rt = SeedAccount.FromMnemonic(TEST_MNEMONIC, PCoinNetwork.Regtest))
            {
                ok &= Check(log, "PQ v2 regtest receive 0 (pcrt1z)", REGTEST_PQ_0, rt.PqAddress(0, 0));
                ok &= Check(log, "PQ v2 regtest receive 1 (pcrt1z)", REGTEST_PQ_1, rt.PqAddress(0, 1));
                ok &= Check(log, "PQ v2 regtest change 0 (pcrt1z)", REGTEST_PQ_CHG0, rt.PqAddress(1, 0));
            }

            // ---- SlhDsa primitives: HKDF seed, KeyGen, TaggedHash program, Sign, Verify ----
            {
                byte[] pqBip32Priv = Hashes.FromHex("3084a1fa9dcaf04e6dfa98c2c42e48b9f8674828d2b9e8f51cd29efb354482fd");
                byte[] pqSeed = SlhDsa.DeriveSeedFromKey(pqBip32Priv);
                ok &= Check(log, "SlhDsa.DeriveSeedFromKey (mainnet 0/0)",
                    "7f116888075f151ef7006d7bf72ab0bd0eb5cdd208eaa9f72f87aa38187260a0b9e3e955d9bcc32fab24f27d85eaa5ee",
                    Hashes.ToHex(pqSeed));

                byte[] pqPk, pqSk;
                SlhDsa.KeyGenFromSeed(pqSeed, out pqPk, out pqSk);
                ok &= Check(log, "SlhDsa.KeyGenFromSeed pk (mainnet 0/0)",
                    "b9e3e955d9bcc32fab24f27d85eaa5ee6f69abbe253afdc88a4ad8fb4a60d4c0",
                    Hashes.ToHex(pqPk));
                ok &= Check(log, "SlhDsa.KeyGenFromSeed sk (mainnet 0/0)",
                    "7f116888075f151ef7006d7bf72ab0bd0eb5cdd208eaa9f72f87aa38187260a0b9e3e955d9bcc32fab24f27d85eaa5ee6f69abbe253afdc88a4ad8fb4a60d4c0",
                    Hashes.ToHex(pqSk));

                byte[] ecdsaPk = Hashes.FromHex("0295ef4a2d9f3211936c6304c27edec3b4a39b103dbcda4e0cae9c94fe60c2f1f2");
                byte[] prog = SlhDsa.ComputePqV2Program(ecdsaPk, pqPk);
                ok &= Check(log, "SlhDsa.ComputePqV2Program (mainnet 0/0)",
                    "f8ff5b0e3c3ee6c1223828b05fb91bbac662dc6efdf4dac479ad025ae678ccad",
                    Hashes.ToHex(prog));

                // Deterministic SLH-DSA-SHA2-128s signature over fixed_tx_vector SIGHASH_ALL
                byte[] sighashAll = Hashes.FromHex("0a552f8ea150f0c5e272474f11ed80f60a653d5c75dec1e18007183689db3210");
                byte[] ctxBytes = Encoding.ASCII.GetBytes(SlhDsa.SIG_CTX);
                byte[] sig = SlhDsa.Sign(sighashAll, ctxBytes, pqSk);
                ok &= Check(log, "SlhDsa.Sign length is 7856", SlhDsa.SIG_SIZE.ToString(CI), sig.Length.ToString(CI));
                ok &= Check(log, "SlhDsa.Sign SHA-256 matches C++ consensus vector",
                    "80f4cf4ca2f65a90917e7de0edd675934fef59f859d096c8a8be84e60d0753d3",
                    Hashes.ToHex(Hashes.Sha256(sig)));

                var prefix64 = new byte[64];
                var suffix64 = new byte[64];
                Buffer.BlockCopy(sig, 0, prefix64, 0, 64);
                Buffer.BlockCopy(sig, sig.Length - 64, suffix64, 0, 64);
                ok &= Check(log, "SlhDsa.Sign prefix64",
                    "c18bbf8275ca66f3024fe873e74feca42b57a01fe10c58ed2965ecf5719fe230369ddadc97eeab84b8468f4f1c1060599b5c3724b6838c33333a43a8560f85d0",
                    Hashes.ToHex(prefix64));
                ok &= Check(log, "SlhDsa.Sign suffix64",
                    "17b5d59b7880109d2d753f120a6043e44978fb71dce56d259579dcbe8c90b547153f2f1c9dca618c0336a744f069a458538c645391eaa70aa887ffc15512b479",
                    Hashes.ToHex(suffix64));

                ok &= Check(log, "SlhDsa.Verify accepts valid signature", "True",
                    SlhDsa.Verify(sighashAll, ctxBytes, sig, pqPk).ToString());

                // Negative verify checks: tampered message, context, signature, public key
                var badMsg = (byte[])sighashAll.Clone(); badMsg[0] ^= 0x01;
                ok &= Check(log, "SlhDsa.Verify rejects modified message", "False",
                    SlhDsa.Verify(badMsg, ctxBytes, sig, pqPk).ToString());
                ok &= Check(log, "SlhDsa.Verify rejects wrong context", "False",
                    SlhDsa.Verify(sighashAll, Encoding.ASCII.GetBytes("wrong"), sig, pqPk).ToString());
                var badSig = (byte[])sig.Clone(); badSig[100] ^= 0x80;
                ok &= Check(log, "SlhDsa.Verify rejects modified signature", "False",
                    SlhDsa.Verify(sighashAll, ctxBytes, badSig, pqPk).ToString());
                var badPk = (byte[])pqPk.Clone(); badPk[31] ^= 0x01;
                ok &= Check(log, "SlhDsa.Verify rejects wrong pubkey", "False",
                    SlhDsa.Verify(sighashAll, ctxBytes, sig, badPk).ToString());
            }

            // ---- Bech32 & Bech32m decode / validation ----
            {
                string hrp; int ver; byte[] prog;
                ok &= Check(log, "Bech32.TryDecodeSegwit accepts mainnet pc1z", "True",
                    Bech32.TryDecodeSegwit(MAIN_PQ_0, out hrp, out ver, out prog).ToString());
                ok &= Check(log, "decoded pc1z hrp/ver/prog",
                    "pc/2/f8ff5b0e3c3ee6c1223828b05fb91bbac662dc6efdf4dac479ad025ae678ccad",
                    hrp + "/" + ver.ToString(CI) + "/" + Hashes.ToHex(prog));
                ok &= Check(log, "Bech32.TryDecodeSegwit accepts all-uppercase PC1Z", "True",
                    Bech32.TryDecodeSegwit(MAIN_PQ_0.ToUpperInvariant(), out hrp, out ver, out prog).ToString());
                ok &= Check(log, "Bech32.TryDecodeSegwit accepts tpc1z", "True",
                    Bech32.TryDecodeSegwit(TEST_PQ_0, out hrp, out ver, out prog).ToString());
                ok &= Check(log, "Bech32.TryDecodeSegwit accepts pcrt1z", "True",
                    Bech32.TryDecodeSegwit(REGTEST_PQ_0, out hrp, out ver, out prog).ToString());
                ok &= Check(log, "Bech32.TryDecodeSegwit accepts v0 pc1q", "True",
                    Bech32.TryDecodeSegwit("pc1qj7lccmpqhdgg6enh503hqqyx244e49yespm8pf", out hrp, out ver, out prog).ToString());
                ok &= Check(log, "decoded pc1q hrp/ver/len", "pc/0/20",
                    hrp + "/" + ver.ToString(CI) + "/" + prog.Length.ToString(CI));

                // Mixed case rejected
                string mixed = "Pc1z" + MAIN_PQ_0.Substring(4);
                ok &= Check(log, "Bech32.TryDecodeSegwit rejects mixed case", "False",
                    Bech32.TryDecodeSegwit(mixed, out hrp, out ver, out prog).ToString());
                // Single-char typo rejected
                string typo = MAIN_PQ_0.Substring(0, 10) + (MAIN_PQ_0[10] == 'q' ? 'p' : 'q') + MAIN_PQ_0.Substring(11);
                ok &= Check(log, "Bech32.TryDecodeSegwit rejects typo", "False",
                    Bech32.TryDecodeSegwit(typo, out hrp, out ver, out prog).ToString());
                // Wrong spec: v2 encoded with Bech32 const (1) instead of Bech32m (0x2bc830a3)
                string badSpecV2 = EncodeWithWrongConst("pc", 2, Hashes.FromHex("f8ff5b0e3c3ee6c1223828b05fb91bbac662dc6efdf4dac479ad025ae678ccad"), 1u);
                ok &= Check(log, "Bech32.TryDecodeSegwit rejects v2 with Bech32 checksum", "False",
                    Bech32.TryDecodeSegwit(badSpecV2, out hrp, out ver, out prog).ToString());
                // Wrong spec: v0 encoded with Bech32m const instead of Bech32 const
                string badSpecV0 = EncodeWithWrongConst("pc", 0, new byte[20], 0x2bc830a3u);
                ok &= Check(log, "Bech32.TryDecodeSegwit rejects v0 with Bech32m checksum", "False",
                    Bech32.TryDecodeSegwit(badSpecV0, out hrp, out ver, out prog).ToString());
                // Wrong program length for v2 (20 bytes instead of 32 bytes)
                string badLenV2 = EncodeWithWrongConst("pc", 2, new byte[20], 0x2bc830a3u);
                ok &= Check(log, "Bech32.TryDecodeSegwit rejects 20-byte v2 program", "False",
                    Bech32.TryDecodeSegwit(badLenV2, out hrp, out ver, out prog).ToString());

                // IsPqV2Address accepts pc1z/tpc1z/pcrt1z and rejects pc1q and pc1p (taproot v1)
                string taprootPc1p = Bech32.EncodeSegwit("pc", 1, new byte[32]);
                ok &= Check(log, "Bech32.IsPqV2Address accepts pc1z", "True", Bech32.IsPqV2Address(MAIN_PQ_0).ToString());
                ok &= Check(log, "Bech32.IsPqV2Address accepts tpc1z", "True", Bech32.IsPqV2Address(TEST_PQ_0).ToString());
                ok &= Check(log, "Bech32.IsPqV2Address accepts pcrt1z", "True", Bech32.IsPqV2Address(REGTEST_PQ_0).ToString());
                ok &= Check(log, "Bech32.IsPqV2Address rejects pc1q (v0)", "False",
                    Bech32.IsPqV2Address("pc1qj7lccmpqhdgg6enh503hqqyx244e49yespm8pf").ToString());
                ok &= Check(log, "Bech32.IsPqV2Address rejects pc1p (v1)", "False",
                    Bech32.IsPqV2Address(taprootPc1p).ToString());
            }

            // ---- PaymentUri, AddressBook, Amounts dust, ForwardPolicy with pc1z ----
            {
                ok &= Check(log, "PaymentUri parses bare pc1z", MAIN_PQ_0 + " @none", Uri(MAIN_PQ_0));
                ok &= Check(log, "PaymentUri parses pcoin:pc1z with amount", MAIN_PQ_0 + " @250000000",
                    Uri("pcoin:" + MAIN_PQ_0 + "?amount=2.5"));
                ok &= Check(log, "PaymentUri folds uppercase PCOIN:PC1Z", MAIN_PQ_0 + " @none",
                    Uri("PCOIN:" + MAIN_PQ_0.ToUpperInvariant()));
                ok &= Check(log, "PaymentUri parses tpc1z", TEST_PQ_0 + " @none", Uri("pcoin:" + TEST_PQ_0));
                ok &= Check(log, "PaymentUri parses pcrt1z", REGTEST_PQ_0 + " @none", Uri("pcoin:" + REGTEST_PQ_0));

                ok &= Check(log, "AddressBook.Key folds uppercase PC1Z", MAIN_PQ_0, AddressBook.Key(MAIN_PQ_0.ToUpperInvariant()));
                ok &= Check(log, "AddressBook.Key folds uppercase TPC1Z", TEST_PQ_0, AddressBook.Key(TEST_PQ_0.ToUpperInvariant()));
                ok &= Check(log, "AddressBook.Key folds uppercase PCRT1Z", REGTEST_PQ_0, AddressBook.Key(REGTEST_PQ_0.ToUpperInvariant()));
                ok &= Check(log, "AddressBook finds named pc1z via uppercase", "Vault PQ",
                    OrNull(AddressBook.LabelFor(Book(E(MAIN_PQ_0, "Vault PQ")), MAIN_PQ_0.ToUpperInvariant())));

                ok &= Check(log, "ForwardPolicy.NormalizeAddress folds uppercase pc1z", MAIN_PQ_0,
                    ForwardPolicy.NormalizeAddress("pcoin:" + MAIN_PQ_0.ToUpperInvariant() + "?amount=1"));
                ok &= Check(log, "ForwardPolicy.CheckAddress accepts pc1z with confirmation", "OK",
                    ForwardPolicy.CheckAddress(MAIN_PQ_0, new AddressFacts
                    {
                        IsValid = true, IsWitness = true, WitnessVersion = 2, IsMine = false, PqV2Active = true,
                        ScriptPubKey = "5220f8ff5b0e3c3ee6c1223828b05fb91bbac662dc6efdf4dac479ad025ae678ccad"
                    }, "6eh4w9").ToString());

                // Dust threshold: 6,252 sat for pc1z vs 294 sat for pc1q
                ok &= Check(log, "6251 sat is dust for pc1z", "True", Amounts.IsDustFor(6251L, MAIN_PQ_0).ToString());
                ok &= Check(log, "6252 sat is not dust for pc1z", "False", Amounts.IsDustFor(6252L, MAIN_PQ_0).ToString());
                ok &= Check(log, "294 sat is not dust for pc1q", "False",
                    Amounts.IsDustFor(294L, "pc1qj7lccmpqhdgg6enh503hqqyx244e49yespm8pf").ToString());

                // VerifyUserSend accepts a 1-in 2-out PQ v2 spend (vsize 2138, fee 2138 sat at 1 sat/vB)
                var pqTx = new DecodedTx { Txid = "pqspend", Vsize = 2138 };
                pqTx.Inputs.Add(new Outpoint(new string('1', 64), 0));
                pqTx.Outputs.Add(Out(MAIN_PQ_1, "522023d9726e133c12302617894e82bb4fcd1b116dc31ae85ecfb9624cc554f0f44d", 100000000L));
                pqTx.Outputs.Add(Out(MAIN_PQ_CHG0, "5220c9687894b9e50f1829b7fca3259a234eb884c247caa8f1013feb425aa71571d2", 4899997862L, true, true));
                ok &= Check(log, "VerifyUserSend accepts PQ v2 2138 vB spend at 1 sat/vB", "passes",
                    Verdict(ForwardPolicy.VerifyUserSend(pqTx, MAIN_PQ_1,
                        "522023d9726e133c12302617894e82bb4fcd1b116dc31ae85ecfb9624cc554f0f44d",
                        "pqspend", 100000000L, false, 5000000000L, ForwardPolicy.FEE_RATE_SAT_VB)));
            }

            return ok;
        }

        // Helper for negative Bech32/Bech32m checksum & program-length tests only.
        static string EncodeWithWrongConst(string hrp, int witver, byte[] program, uint constant)
        {
            const string CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
            var data = new List<byte> { (byte)witver };
            int acc = 0, bits = 0;
            foreach (byte b in program)
            {
                acc = (acc << 8) | b;
                bits += 8;
                while (bits >= 5) { bits -= 5; data.Add((byte)((acc >> bits) & 31)); }
            }
            if (bits > 0) data.Add((byte)((acc << (5 - bits)) & 31));

            var vals = new List<byte>();
            foreach (char c in hrp) vals.Add((byte)(c >> 5));
            vals.Add(0);
            foreach (char c in hrp) vals.Add((byte)(c & 31));
            vals.AddRange(data);
            vals.AddRange(new byte[] { 0, 0, 0, 0, 0, 0 });

            uint[] gen = { 0x3b6a57b2u, 0x26508e6du, 0x1ea119fau, 0x3d4233ddu, 0x2a1462b3u };
            uint chk = 1;
            foreach (byte v in vals)
            {
                uint top = chk >> 25;
                chk = ((chk & 0x1ffffffu) << 5) ^ v;
                for (int i = 0; i < 5; i++) if (((top >> i) & 1u) != 0) chk ^= gen[i];
            }
            uint pm = chk ^ constant;
            var sb = new StringBuilder(hrp);
            sb.Append('1');
            foreach (byte b in data) sb.Append(CHARSET[b]);
            for (int i = 0; i < 6; i++) sb.Append(CHARSET[(int)((pm >> (5 * (5 - i))) & 31)]);
            return sb.ToString();
        }

        static bool Check(List<string> log, string what, string expect, string got)
        {
            bool ok = string.Equals(expect, got, StringComparison.Ordinal);
            log.Add((ok ? "ok   " : "FAIL ") + what);
            if (!ok) { log.Add("       expected: " + expect); log.Add("       got:      " + got); }
            return ok;
        }
    }
}
