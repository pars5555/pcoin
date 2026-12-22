// Copyright (c) 2026 The PCoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.
//
// Turning a recovery phrase into a working wallet on the node, and back.
//
// The rule that governs this file: the phrase is authoritative, the node is
// checked against it, and nothing that already exists is ever replaced. The
// phrase-backed wallet is created under its own name alongside whatever wallet
// this machine already had; no existing wallet is renamed, unloaded, altered or
// deleted, and no coins are moved.

using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;

namespace PCoinTray
{
    /**
     * The non-secret half of the phrase record, kept in plain text next to it.
     *
     * This exists so the app can know, without unlocking anything, that a
     * phrase-backed wallet is in use and which address mining should pay to.
     * Everything in here is public information: an address, a wallet name, a
     * key fingerprint. The words are never in this file.
     */
    class PhraseInfo
    {
        public string Wallet = "";
        public string Address0 = "";
        public string PqAddress0 = "";
        public string Fingerprint = "";
        public string Network = "";
        public string Path = "";
        public string Created = "";
        public int WordCount;

        public string Serialize()
        {
            var sb = new StringBuilder();
            sb.Append("wallet=").Append(Wallet).Append("\r\n");
            sb.Append("address0=").Append(Address0).Append("\r\n");
            if (!string.IsNullOrEmpty(PqAddress0))
                sb.Append("pqaddress0=").Append(PqAddress0).Append("\r\n");
            sb.Append("fingerprint=").Append(Fingerprint).Append("\r\n");
            sb.Append("network=").Append(Network).Append("\r\n");
            sb.Append("path=").Append(Path).Append("\r\n");
            sb.Append("created=").Append(Created).Append("\r\n");
            sb.Append("words=").Append(WordCount.ToString(CultureInfo.InvariantCulture)).Append("\r\n");
            return sb.ToString();
        }

        public static PhraseInfo Deserialize(string text)
        {
            var r = new PhraseInfo();
            foreach (var raw in text.Replace("\r", "").Split('\n'))
            {
                int eq = raw.IndexOf('=');
                if (eq <= 0) continue;
                string k = raw.Substring(0, eq).Trim(), v = raw.Substring(eq + 1).Trim();
                switch (k)
                {
                    case "wallet": r.Wallet = v; break;
                    case "address0": r.Address0 = v; break;
                    case "pqaddress0": r.PqAddress0 = v; break;
                    case "fingerprint": r.Fingerprint = v; break;
                    case "network": r.Network = v; break;
                    case "path": r.Path = v; break;
                    case "created": r.Created = v; break;
                    case "words": int.TryParse(v, out r.WordCount); break;
                }
            }
            return r;
        }

        const string FILE = "pcoin-seed.info";

        public static string PathFor(string dir) { return System.IO.Path.Combine(dir, FILE); }

        public static PhraseInfo Load(string dir)
        {
            try
            {
                string p = PathFor(dir);
                if (!File.Exists(p)) return null;
                var i = Deserialize(File.ReadAllText(p));
                return string.IsNullOrEmpty(i.Address0) ? null : i;
            }
            catch { return null; }
        }

        public static void Save(string dir, PhraseInfo info)
        {
            StateFile.Write(PathFor(dir), info.Serialize());
        }
    }

    class SetupOutcome
    {
        public bool Ok;
        public string Error;            // already sanitised, safe to display
        public string Address;          // m/84'/coin'/0'/0/0
        public string PqAddress = "";   // m/860'/coin'/0'/0/0 + m/861'/coin'/0'/0'/0' (pc1z...)
        public bool PqReady;            // true when pqv2 descriptors are installed and verified
        public string PqNote = "";      // why the pqv2 descriptors are missing (e.g. older pcoind); not fatal
        public string Wallet;
        public string Network;          // the chain the node reported
        public string Fingerprint;      // master key fingerprint, hex
        public string Path;             // the account path actually used
        public bool AlreadySetUp;       // the node already had this exact phrase

        /**
         * What the scan actually found. -1 means the node could not be asked,
         * which is deliberately not the same as zero.
         *
         * Reported because a valid-but-wrong phrase restores silently into an
         * empty wallet: one mistyped word that happens to be another word from
         * the list passes the 4-bit checksum roughly one time in sixteen, and
         * without this the result looked exactly like a successful restore.
         */
        public int TxCount = -1;
        public double Balance = -1;

        /**
         * What somebody who has just restored a wallet must be told when the
         * pc1z keys are missing, or "" when there is nothing to say. The coins on
         * those addresses are simply absent from the balance, and a balance that
         * is too small looks like lost coins.
         */
        public string PqMissing()
        {
            if (PqReady || string.IsNullOrEmpty(PqNote)) return "";
            return "The keys for quantum-resistant (pc1z) addresses could not be installed. If these words " +
                   "have coins on such addresses, they are not shown yet. The app tries again each time it " +
                   "starts.\r\nReason: " + RpcClient.Sanitize(PqNote);
        }
    }

    class SeedWallet
    {
        //! A new name, deliberately. The existing "main" wallet keeps its name,
        //! its keys and its coins, and stays loaded alongside this one.
        public const string HD_WALLET = "pcoin-hd";

        //! PCoin's genesis nTime. Used as the rescan floor on a restore: it is
        //! the true lower bound, and importdescriptors already subtracts a two
        //! hour window from whatever it is given.
        public const long GENESIS_TIME = 1785600628;

        public const int IMPORT_RANGE = 999;      // 1000 BIP-84 addresses per chain
        public const int PQ_IMPORT_RANGE = 15;    // 16 PQ v2 addresses per chain (fast SLH-DSA keygen; pcoind auto-tops up)

        //! Block timestamps are not in order, so the scan for pc1z coins starts
        //! two hours before the activation block.
        const long PQ_IMPORT_MARGIN_SEC = 2 * 3600;

        readonly RpcClient _rpc;

        public SeedWallet(RpcClient rpc) { _rpc = rpc; }

        public RpcClient Rpc { get { return _rpc; } }

        //! The chain the node is actually running, or null if it cannot be asked.
        //! Deriving mainnet keys against a regtest node - or the reverse - is a
        //! money bug, so this is checked rather than assumed.
        public string DetectChain()
        {
            string why;
            return DetectChain(out why);
        }

        /**
         * Three attempts, two seconds apart. A node in initial block download
         * on a busy PC can miss one twenty-second window; one miss must not
         * abort a setup that has changed nothing yet, and the reason for the
         * last miss is handed back so the message can say what happened.
         */
        public string DetectChain(out string why)
        {
            why = null;
            for (int attempt = 0; attempt < 3; attempt++)
            {
                if (attempt > 0) System.Threading.Thread.Sleep(2000);
                var r = _rpc.Call("getblockchaininfo", "[]");
                if (r.Ok)
                {
                    string chain = Json.Str(r.Result, "chain");
                    if (chain != null) return chain;
                    why = "getblockchaininfo carried no chain name";
                    continue;
                }
                why = r.Error ?? "no answer";
            }
            return null;
        }

        /**
         * The wallets the node currently has open, or null if it could not be
         * asked.
         *
         * Null, not an empty list. "Nothing is loaded" and "I could not find
         * out" lead to opposite decisions - the first invites a createwallet,
         * the second must stop everything - and an earlier version swallowed
         * the RPC failure and returned an empty list, so any hiccup read as
         * "this node has no wallets".
         */
        public List<string> LoadedWallets()
        {
            var r = _rpc.Call("listwallets", "[]");
            if (!r.Ok) return null;
            var arr = Json.Arr(r.Result);
            if (arr == null) return null;
            var list = new List<string>();
            foreach (var o in arr) { var s = o as string; if (s != null) list.Add(s); }
            return list;
        }

        /**
         * Make sure a wallet is loaded, creating it only if asked to.
         *
         * Returns null on success or a message on failure. Loading is done
         * explicitly here rather than as a side effect of some other call: a
         * wallet that is only ever loaded incidentally is a wallet that
         * eventually stops being loaded at all.
         */
        public string EnsureWallet(string name, bool create, bool blank)
        {
            var loaded = LoadedWallets();
            if (loaded == null)
                return "Could not ask the node which wallets are loaded, so nothing was loaded " +
                       "or created. Make sure the node is running and try again.";
            if (loaded.Contains(name)) return null;

            var load = _rpc.Call(null, "loadwallet", "[" + Json.Quote(name) + ",true]", 60000);
            if (load.Ok) return null;
            if (!create) return load.Error;

            // wallet_name, disable_private_keys, blank, passphrase, avoid_reuse,
            // descriptors, load_on_startup, external_signer
            string p = "[" + Json.Quote(name) + ",false," + (blank ? "true" : "false") +
                       ",\"\",false,true,true,false]";
            var made = _rpc.Call(null, "createwallet", p, 60000);
            if (made.Ok) return null;
            return made.Error;
        }

        /**
         * The descriptors already present in a wallet.
         *
         * Returns null - not an empty list - when the node could not be asked.
         * "I do not know what is in this wallet" and "this wallet is empty" lead
         * to opposite decisions, and conflating them here would let a failed RPC
         * authorise an import over the top of somebody's existing keys.
         */
        List<string> Descriptors(string wallet)
        {
            var r = _rpc.Call(wallet, "listdescriptors", "[]", 30000);
            if (!r.Ok) return null;
            var arr = Json.Arr(Json.Field(r.Result, "descriptors"));
            if (arr == null) return null;
            var list = new List<string>();
            foreach (var o in arr) { var d = Json.Str(o, "desc"); if (d != null) list.Add(d); }
            return list;
        }

        /**
         * True iff the node reports deployments.pqv2.active == true via getdeploymentinfo.
         * Fails closed (returns false) on any RPC error, parse issue, or older node binary.
         */
        public bool IsPqV2Active()
        {
            bool active;
            long height;
            return GetPqV2DeploymentInfo(out active, out height) && active;
        }

        /**
         * Read deployments.pqv2 from getdeploymentinfo. Returns true if the node
         * reported the pqv2 deployment entry; false on RPC error or an older node.
         */
        public bool GetPqV2DeploymentInfo(out bool active, out long activationHeight)
        {
            active = false;
            activationHeight = -1L;
            try
            {
                var r = _rpc.Call(null, "getdeploymentinfo", "[]", 15000);
                if (!r.Ok || r.Result == null) return false;
                var deps = Json.Field(r.Result, "deployments");
                var pqv2 = Json.Field(deps, "pqv2");
                if (pqv2 == null) return false;
                bool? act = Json.Bool(pqv2, "active");
                active = act.HasValue && act.Value;
                double? h = Json.Number(pqv2, "height");
                if (h.HasValue && h.Value >= 0 && h.Value < int.MaxValue)
                    activationHeight = (long)h.Value;
                return true;
            }
            catch
            {
                active = false;
                activationHeight = -1L;
                return false;
            }
        }

        /**
         * The time the pc1z keys are imported with, as importdescriptors takes it.
         *
         * "now" tells the node that these keys have no history, and then it never
         * looks for any. That holds while pqv2 is not active, because nobody is
         * given a pc1z address before that. Once it is active the same words may
         * already have been paid on another device, and those coins would stay
         * invisible here: the scan has to start just before the activation block.
         * Anything that could not be read means scanning everything, never "now".
         *
         * @param known      the node said whether pqv2 is active
         * @param active     what it said
         * @param blockTime  nTime of the activation block, 0 if it could not be read
         */
        internal static string PqImportTime(bool known, bool active, long blockTime)
        {
            if (known && !active) return "\"now\"";
            long from = blockTime > PQ_IMPORT_MARGIN_SEC ? blockTime - PQ_IMPORT_MARGIN_SEC : GENESIS_TIME;
            return from.ToString(CultureInfo.InvariantCulture);
        }

        string PqImportTime()
        {
            bool active;
            long height;
            bool known = GetPqV2DeploymentInfo(out active, out height);
            return PqImportTime(known, active, known && active ? BlockTime(height) : 0L);
        }

        /** nTime of the block at @p height, 0 when the node did not say. */
        long BlockTime(long height)
        {
            if (height < 0) return 0L;
            var hash = _rpc.Call(null, "getblockhash",
                                 "[" + height.ToString(CultureInfo.InvariantCulture) + "]", 15000);
            string h = hash.Ok ? hash.Result as string : null;
            if (string.IsNullOrEmpty(h)) return 0L;
            var header = _rpc.Call(null, "getblockheader", "[" + Json.Quote(h) + "]", 15000);
            double? t = header.Ok ? Json.Number(header.Result, "time") : null;
            return t.HasValue ? (long)t.Value : 0L;
        }

        /**
         * True iff @p wallet has both an active external and an active internal
         * pqv2(...) descriptor installed. Fails closed (returns false) on error.
         */
        public bool HasPqDescriptors(string wallet)
        {
            try
            {
                var r = _rpc.Call(wallet, "listdescriptors", "[]", 20000);
                if (!r.Ok || r.Result == null) return false;
                var arr = Json.Arr(Json.Field(r.Result, "descriptors"));
                if (arr == null) return false;
                bool hasExt = false, hasInt = false;
                foreach (var o in arr)
                {
                    if (Json.Bool(o, "active") != true) continue;
                    string d = Json.Str(o, "desc");
                    if (d == null || !d.StartsWith("pqv2(", StringComparison.Ordinal)) continue;
                    if (Json.Bool(o, "internal") == true) hasInt = true;
                    else hasExt = true;
                }
                return hasExt && hasInt;
            }
            catch { return false; }
        }

        /**
         * Decide whether a descriptor returned by listdescriptors belongs to our
         * mnemonic's master fingerprint and derivation paths (BIP-84 wpkh or PQ v2 pqv2).
         * Pure so SeedSelfTest can pin every foreign-descriptor case.
         */
        internal static bool IsOurDescriptor(string desc, string wpkhOrigin, string pqEcdsaOrigin, string pqSeedOrigin)
        {
            if (string.IsNullOrEmpty(desc)) return false;
            string norm = desc.Replace("'", "h");
            if (norm.StartsWith("wpkh(", StringComparison.Ordinal))
                return norm.Contains(wpkhOrigin);
            if (norm.StartsWith("pqv2(", StringComparison.Ordinal))
                return norm.Contains(pqEcdsaOrigin) && norm.Contains(pqSeedOrigin);
            return false;
        }

        internal static bool IsPqV2ScriptHex(string scriptHex)
        {
            return scriptHex != null && scriptHex.Length == 68 &&
                   scriptHex.StartsWith("5220", StringComparison.OrdinalIgnoreCase);
        }

        /**
         * Create or restore the phrase-backed wallet.
         *
         * @param mnemonic  the phrase; never logged, never leaves this process
         * @param restore   true if these words may already have coins, which
         *                  decides whether the node rescans
         */
        public SetupOutcome Setup(string mnemonic, bool restore)
        {
            var o = new SetupOutcome { Wallet = HD_WALLET };

            string why;
            string chain = DetectChain(out why);
            if (chain == null)
            {
                o.Error = "The PCoin node is not answering (" + RpcClient.Sanitize(why ?? "no answer") +
                          "). Start it and try again.";
                return o;
            }
            var net = PCoinNetwork.ByChain(chain);
            if (net == null) { o.Error = "Unrecognised network \"" + chain + "\"; refusing to derive keys."; return o; }

            o.Network = chain;
            using (var acct = SeedAccount.FromMnemonic(mnemonic, net))
            {
                o.Path = "m/" + acct.OriginPath;
                o.Fingerprint = acct.MasterFingerprint;
                string localAddress = acct.Address(0, 0);
                string localPqAddress = acct.PqAddress(0, 0);
                string wpkhOrigin = "[" + acct.MasterFingerprint + "/" + acct.OriginPath + "]";
                string pqEcdsaOrigin = "[" + acct.MasterFingerprint + "/" + acct.PqEcdsaOriginPath + "]";
                string pqSeedOrigin = "[" + acct.MasterFingerprint + "/" + acct.PqSeedOriginPath + "]";

                // blank: no HD seed of the node's own choosing. The only keys
                // this wallet ever holds are the ones derived from the phrase.
                string err = EnsureWallet(HD_WALLET, true, true);
                if (err != null) { o.Error = "Could not create the wallet: " + err; return o; }

                // If this wallet already holds these exact keys (wpkh alone or
                // wpkh + pqv2 from the SAME master fingerprint), recognise it as
                // ours. If it holds somebody else's keys or an unknown descriptor
                // type, stop: silently layering a second set of active descriptors
                // over them is how a wallet ends up paying to keys its owner does
                // not have.
                var existing = Descriptors(HD_WALLET);
                if (existing == null)
                {
                    o.Error = "Could not read what the wallet \"" + HD_WALLET + "\" already contains, so " +
                              "nothing was imported into it. Make sure the node is running and try again.";
                    return o;
                }
                bool hasWpkh = false;
                bool hasPq = false;
                if (existing.Count > 0)
                {
                    bool ours = existing.TrueForAll(d => IsOurDescriptor(d, wpkhOrigin, pqEcdsaOrigin, pqSeedOrigin));
                    if (!ours)
                    {
                        o.Error = "The wallet \"" + HD_WALLET + "\" already exists on this machine and was made " +
                                  "from a different recovery phrase. Nothing has been changed. Move or rename " +
                                  "that wallet before restoring a different phrase.";
                        return o;
                    }
                    hasWpkh = existing.Exists(d => d.StartsWith("wpkh(", StringComparison.Ordinal));
                    hasPq = existing.Exists(d => d.StartsWith("pqv2(", StringComparison.Ordinal));
                    if (hasWpkh) o.AlreadySetUp = true;
                }

                // "now" for a phrase generated a moment ago: those keys
                // provably never existed before, so there is nothing to scan
                // for. Genesis for a restore, because the coins may be as
                // old as the chain.
                string ts = restore ? GENESIS_TIME.ToString(CultureInfo.InvariantCulture) : "\"now\"";

                if (!hasWpkh)
                {
                    string extDesc, intDesc;
                    err = Checksummed(acct.Descriptor(0), out extDesc);
                    if (err != null) { o.Error = err; return o; }
                    err = Checksummed(acct.Descriptor(1), out intDesc);
                    if (err != null) { o.Error = err; return o; }

                    string body = "[[" +
                        DescRequest(extDesc, false, ts, IMPORT_RANGE) + "," +
                        DescRequest(intDesc, true, ts, IMPORT_RANGE) + "]]";

                    var imp = _rpc.Call(HD_WALLET, "importdescriptors", body, 600000);
                    if (!imp.Ok) { o.Error = "Import failed: " + imp.Error; return o; }

                    // importdescriptors reports per-descriptor results and does
                    // not fail the call when only one of them worked. A wallet
                    // that imported the receive descriptor but not the change
                    // one can take coins and cannot build change - invisible
                    // until the first send.
                    err = CheckImportResults(imp.Result, 2);
                    if (err != null) { o.Error = err; return o; }
                }

                // Install PQ v2 descriptors (range [0, 15]) alongside BIP-84.
                // On an older pcoind binary that does not yet know pqv2(...),
                // getdescriptorinfo rejects it; skip PQ gracefully so BIP-84
                // setup still succeeds cleanly.
                if (!hasPq)
                {
                    bool pqUnsupported;
                    string pqErr = TryImportPqDescriptors(acct, ts, out pqUnsupported);
                    if (pqUnsupported)
                    {
                        o.PqNote = "Node does not support pqv2 descriptors yet; skipped PQ v2 import.";
                    }
                    else if (pqErr != null)
                    {
                        o.PqNote = "PQ v2 descriptor import skipped: " + pqErr;
                    }
                    else
                    {
                        hasPq = true;
                    }
                }

                // ---- verification: the node and the phrase must agree ----

                var wi = _rpc.Call(HD_WALLET, "getwalletinfo", "[]", 30000);
                if (!wi.Ok) { o.Error = "Could not read the wallet back: " + wi.Error; return o; }
                if (Json.Bool(wi.Result, "descriptors") != true)
                {
                    o.Error = "The node did not create a descriptor wallet. Stopping.";
                    return o;
                }

                var desc = _rpc.Call(HD_WALLET, "listdescriptors", "[]", 30000);
                var darr = Json.Arr(Json.Field(desc.Result, "descriptors"));
                int active = 0, wpkhActive = 0, wpkhInternal = 0, pqActive = 0, pqInternal = 0;
                if (darr != null)
                {
                    foreach (var d in darr)
                    {
                        if (Json.Bool(d, "active") != true) continue;
                        active++;
                        string ds = Json.Str(d, "desc") ?? "";
                        bool isInt = Json.Bool(d, "internal") == true;
                        if (ds.StartsWith("wpkh(", StringComparison.Ordinal))
                        {
                            wpkhActive++;
                            if (isInt) wpkhInternal++;
                        }
                        else if (ds.StartsWith("pqv2(", StringComparison.Ordinal))
                        {
                            pqActive++;
                            if (isInt) pqInternal++;
                        }
                    }
                }
                bool wpkhOk = (wpkhActive == 2 && wpkhInternal == 1);
                bool pqCountOk = (pqActive == 0) || (pqActive == 2 && pqInternal == 1);
                if (!wpkhOk || !pqCountOk || active != wpkhActive + pqActive)
                {
                    o.Error = "The wallet does not have the expected active receive and change descriptors " +
                              "(found " + active + " active: " + wpkhActive + " wpkh/" + wpkhInternal +
                              " internal, " + pqActive + " pqv2/" + pqInternal + " internal). Do not use it.";
                    return o;
                }

                /*
                 * The cross-check that makes all of this trustworthy: the node
                 * must agree that the address these words derive to is one of
                 * its own, at exactly the path the words say. If it does not,
                 * something between the phrase and the node is wrong - the
                 * wrong network's version bytes, a public key where a private
                 * one was meant, an off-by-one in the path - and the user must
                 * not be handed an address they cannot spend from.
                 *
                 * Note what this deliberately does NOT do: ask the node for a
                 * new address and compare. That works for a freshly generated
                 * phrase and is wrong for a restore, because the rescan
                 * advances the descriptor past every index that already has
                 * history - so getnewaddress correctly hands back index 3 or
                 * 50, and a comparison against index 0 fails on exactly the
                 * wallets that have coins in them. Asking about the address we
                 * derived is the question we actually mean.
                 */
                var ai = _rpc.Call(HD_WALLET, "getaddressinfo", "[" + Json.Quote(localAddress) + "]", 30000);
                if (!ai.Ok) { o.Error = "Could not verify the address with the node: " + ai.Error; return o; }
                if (Json.Bool(ai.Result, "ismine") != true)
                {
                    o.Error = "STOP. The node does not recognise the address these words derive to as its own.\n\n" +
                              "words: " + localAddress + "\n\n" +
                              "The wallet has not been put into use and no mining has been redirected. " +
                              "Report this before going any further.";
                    return o;
                }

                // Core reports the full path it used. When it is there it is
                // the strongest statement available that the node walked the
                // same tree, so check it - but do not fail on its absence, a
                // future release is free to stop reporting it.
                string keypath = Json.Str(ai.Result, "hdkeypath");
                if (!string.IsNullOrEmpty(keypath))
                {
                    string expect = "m/" + acct.OriginPath + "/0/0";
                    if (!string.Equals(keypath.Replace("'", "h"), expect, StringComparison.Ordinal))
                    {
                        o.Error = "STOP. The node derived " + localAddress + " at " + keypath +
                                  ", but these words put it at " + expect + ".\n\n" +
                                  "Nothing has been put into use. Report this before going any further.";
                        return o;
                    }
                }

                // Cross-verify the PQ v2 receive-0 address whenever pqv2 descriptors are active.
                if (pqActive == 2)
                {
                    var pqAi = _rpc.Call(HD_WALLET, "getaddressinfo", "[" + Json.Quote(localPqAddress) + "]", 30000);
                    if (!pqAi.Ok) { o.Error = "Could not verify the quantum-resistant address with the node: " + pqAi.Error; return o; }
                    if (Json.Bool(pqAi.Result, "ismine") != true)
                    {
                        o.Error = "STOP. The node does not recognise the quantum-resistant (pc1z) address " +
                                  "derived from these words as its own.\n\n" +
                                  "words: " + localPqAddress + "\n\n" +
                                  "The wallet has not been put into use. Report this before going any further.";
                        return o;
                    }
                    o.PqAddress = localPqAddress;
                    o.PqReady = true;
                }

                // Cosmetic, and allowed to fail: it only labels the address in
                // the node's own wallet listings.
                _rpc.Call(HD_WALLET, "setlabel", "[" + Json.Quote(localAddress) + ",\"mining\"]", 20000);

                // What the scan found, so the caller can say it out loud rather
                // than declaring success over an empty wallet.
                double? tx = Json.Number(wi.Result, "txcount");
                if (tx.HasValue) o.TxCount = (int)tx.Value;
                double trusted, immature;
                if (Balances(HD_WALLET, out trusted, out immature)) o.Balance = trusted + immature;

                o.Address = localAddress;
                o.Ok = true;
                return o;
            }
        }

        /**
         * Upgrade helper for an existing pcoin-hd wallet that holds BIP-84 wpkh(...)
         * descriptors from @p mnemonic but does not yet have pqv2(...) descriptors.
         *
         * Adds the two pqv2(...) descriptors (range [0, 15]) without deactivating wpkh,
         * and cross-verifies both the legacy pc1q and PQ pc1z index-0 addresses.
         */
        public SetupOutcome EnsurePqDescriptors(string mnemonic, bool restore)
        {
            var o = new SetupOutcome { Wallet = HD_WALLET };

            string why;
            string chain = DetectChain(out why);
            if (chain == null)
            {
                o.Error = "The PCoin node is not answering (" + RpcClient.Sanitize(why ?? "no answer") + ").";
                return o;
            }
            var net = PCoinNetwork.ByChain(chain);
            if (net == null) { o.Error = "Unrecognised network \"" + chain + "\"."; return o; }

            o.Network = chain;
            using (var acct = SeedAccount.FromMnemonic(mnemonic, net))
            {
                o.Path = "m/" + acct.OriginPath;
                o.Fingerprint = acct.MasterFingerprint;
                string localAddress = acct.Address(0, 0);
                string localPqAddress = acct.PqAddress(0, 0);
                string wpkhOrigin = "[" + acct.MasterFingerprint + "/" + acct.OriginPath + "]";
                string pqEcdsaOrigin = "[" + acct.MasterFingerprint + "/" + acct.PqEcdsaOriginPath + "]";
                string pqSeedOrigin = "[" + acct.MasterFingerprint + "/" + acct.PqSeedOriginPath + "]";

                string err = EnsureWallet(HD_WALLET, false, false);
                if (err != null) { o.Error = "Could not load wallet \"" + HD_WALLET + "\": " + err; return o; }

                var existing = Descriptors(HD_WALLET);
                if (existing == null) { o.Error = "Could not read existing descriptors from \"" + HD_WALLET + "\"."; return o; }
                if (existing.Count == 0) { o.Error = "Wallet \"" + HD_WALLET + "\" has no descriptors yet."; return o; }

                if (!existing.TrueForAll(d => IsOurDescriptor(d, wpkhOrigin, pqEcdsaOrigin, pqSeedOrigin)))
                {
                    o.Error = "The wallet \"" + HD_WALLET + "\" belongs to a different recovery phrase. Nothing has been changed.";
                    return o;
                }

                bool hasPq = HasPqDescriptors(HD_WALLET);
                if (hasPq)
                {
                    o.AlreadySetUp = true;
                }
                else
                {
                    string ts = restore ? GENESIS_TIME.ToString(CultureInfo.InvariantCulture) : PqImportTime();
                    bool pqUnsupported;
                    string pqErr = TryImportPqDescriptors(acct, ts, out pqUnsupported);
                    if (pqUnsupported)
                    {
                        o.Address = localAddress;
                        o.PqReady = false;
                        o.PqNote = "This node does not support pqv2 descriptors yet.";
                        o.Ok = true;
                        return o;
                    }
                    if (pqErr != null)
                    {
                        o.Error = pqErr;
                        return o;
                    }
                }

                // Verify wpkh is still mine AND pqv2 receive-0 is mine.
                var ai = _rpc.Call(HD_WALLET, "getaddressinfo", "[" + Json.Quote(localAddress) + "]", 30000);
                if (!ai.Ok || Json.Bool(ai.Result, "ismine") != true)
                {
                    o.Error = "Legacy receive address verification failed after PQ v2 upgrade.";
                    return o;
                }
                var pqAi = _rpc.Call(HD_WALLET, "getaddressinfo", "[" + Json.Quote(localPqAddress) + "]", 30000);
                if (!pqAi.Ok || Json.Bool(pqAi.Result, "ismine") != true)
                {
                    o.Error = "STOP. The node does not recognise the quantum-resistant (pc1z) address " +
                              "derived from these words as its own (" + localPqAddress + ").";
                    return o;
                }

                o.Address = localAddress;
                o.PqAddress = localPqAddress;
                o.PqReady = true;
                o.Ok = true;
                return o;
            }
        }

        /**
         * Obtain a receive address from @p wallet:
         *  - Post-activation (IsPqV2Active() && HasPqDescriptors): prefers getnewaddress "" "pqv2" (pc1z...)
         *  - Pre-activation (or no pqv2 descriptors): returns getnewaddress "" "bech32" (pc1q...)
         *    so users never receive to unactivated pc1z addresses before soft-fork activation.
         */
        public string GetReceiveAddress(string wallet)
        {
            if (IsPqV2Active() && HasPqDescriptors(wallet))
            {
                var r = _rpc.Call(wallet, "getnewaddress", "[\"\",\"pqv2\"]", 30000);
                string addr = r.Ok ? (r.Result as string) : null;
                if (!string.IsNullOrEmpty(addr) && Bech32.IsPqV2Address(addr)) return addr;
            }
            var legacy = _rpc.Call(wallet, "getnewaddress", "[\"\",\"bech32\"]", 30000);
            string legacyAddr = legacy.Ok ? (legacy.Result as string) : null;
            return string.IsNullOrEmpty(legacyAddr) ? null : legacyAddr;
        }

        /**
         * Sum confirmed spendable UTXOs (confirmations >= 1, spendable && safe) split
         * into legacy (non-PQ-v2) and quantum-resistant (PQ v2) balances in satoshis.
         */
        public bool GetLegacyVsPqBalances(string wallet, out long legacySat, out long pqSat)
        {
            legacySat = 0L;
            pqSat = 0L;
            var r = _rpc.Call(wallet, "listunspent", "[1,9999999]", 30000);
            if (!r.Ok) return false;
            var arr = Json.Arr(r.Result);
            if (arr == null) return false;
            foreach (var u in arr)
            {
                if (Json.Bool(u, "spendable") != true) continue;
                if (Json.Bool(u, "safe") != true) continue;
                double? amt = Json.Number(u, "amount");
                if (!amt.HasValue || amt.Value <= 0.0) continue;
                long sat = ForwardPolicy.ToSat(amt.Value);
                string addr = Json.Str(u, "address") ?? "";
                string spk = Json.Str(u, "scriptPubKey") ?? "";
                if (IsPqV2ScriptHex(spk) || Bech32.IsPqV2Address(addr))
                    pqSat += sat;
                else
                    legacySat += sat;
            }
            return true;
        }

        /**
         * Sweep all confirmed spendable coins in @p wallet into a fresh quantum-resistant
         * pc1z... address using sendtoaddress with subtractfeefromamount=true.
         *
         * Refuses (fail closed) unless IsPqV2Active() is true and the wallet has active
         * pqv2 descriptors and confirmed legacy coins above the PQ v2 dust floor.
         */
        public bool MigrateToPqV2(string wallet, out string destAddress, out string txid, out string error)
        {
            destAddress = null;
            txid = null;
            error = null;

            if (!IsPqV2Active())
            {
                error = "Quantum-resistant (pc1z) addresses are not active on the network yet.";
                return false;
            }
            if (!HasPqDescriptors(wallet))
            {
                error = "This wallet does not have quantum-resistant (pqv2) descriptors installed yet.";
                return false;
            }

            long legacySat, pqSat;
            if (!GetLegacyVsPqBalances(wallet, out legacySat, out pqSat))
            {
                error = "Could not read confirmed spendable coins from the wallet.";
                return false;
            }
            if (legacySat <= 0L)
            {
                error = pqSat > 0L
                    ? "All confirmed spendable coins are already on quantum-resistant (pc1z) addresses."
                    : "There are no confirmed spendable coins to move yet.";
                return false;
            }
            long sweepSat = legacySat + pqSat;
            if (sweepSat < SlhDsa.DUST_SAT)
            {
                error = "Confirmed spendable balance is below the quantum-resistant output dust floor (0.00006252 PCN).";
                return false;
            }

            var na = _rpc.Call(wallet, "getnewaddress", "[\"\",\"pqv2\"]", 30000);
            string dest = na.Ok ? (na.Result as string) : null;
            if (string.IsNullOrEmpty(dest) || !Bech32.IsPqV2Address(dest))
            {
                error = "Could not obtain a valid quantum-resistant (pc1z) address" +
                        (na.Ok ? "." : ": " + RpcClient.Sanitize(na.Error ?? "unknown error"));
                return false;
            }

            // Positional args: address, amount, comment, comment_to, subtractfeefromamount,
            // replaceable, conf_target, estimate_mode, avoid_reuse, fee_rate (1.0 sat/vB)
            string amountJson = Amounts.ToNodeString(sweepSat);
            string paramsJson = "[" + Json.Quote(dest) + "," + amountJson +
                                ",\"Migrate to quantum-resistant (PQ v2)\",\"\",true,null,null,\"unset\",null,1.0]";
            var send = _rpc.Call(wallet, "sendtoaddress", paramsJson, 120000);
            if (!send.Ok)
            {
                error = "Migration transaction failed: " + RpcClient.Sanitize(send.Error ?? "unknown error");
                return false;
            }
            string sentTxid = send.Result as string;
            if (string.IsNullOrEmpty(sentTxid))
            {
                error = "The node did not return a transaction ID.";
                return false;
            }

            destAddress = dest;
            txid = sentTxid;
            return true;
        }

        string TryImportPqDescriptors(SeedAccount acct, string timestampJson, out bool unsupported)
        {
            unsupported = false;
            string pqExtDesc, pqIntDesc;
            string err = Checksummed(acct.PqDescriptor(0), out pqExtDesc);
            if (err != null)
            {
                // Older pcoind binaries reject pqv2(...) in getdescriptorinfo.
                unsupported = true;
                return err;
            }
            err = Checksummed(acct.PqDescriptor(1), out pqIntDesc);
            if (err != null)
            {
                unsupported = true;
                return err;
            }

            string body = "[[" +
                DescRequest(pqExtDesc, false, timestampJson, PQ_IMPORT_RANGE) + "," +
                DescRequest(pqIntDesc, true, timestampJson, PQ_IMPORT_RANGE) + "]]";

            var imp = _rpc.Call(HD_WALLET, "importdescriptors", body, 600000);
            if (!imp.Ok) return "PQ v2 import failed: " + imp.Error;
            return CheckImportResults(imp.Result, 2);
        }

        static string CheckImportResults(object resultObj, int expectedCount)
        {
            var results = Json.Arr(resultObj);
            if (results == null || results.Count != expectedCount)
            {
                return "Import returned an unexpected result; the wallet may be incomplete. " +
                       "Do not use it - check with listdescriptors.";
            }
            foreach (var r in results)
            {
                bool? ok = Json.Bool(r, "success");
                if (ok != true)
                {
                    string msg = Json.Str(Json.Field(r, "error"), "message");
                    return "A descriptor failed to import: " + RpcClient.Sanitize(msg ?? "unknown error") +
                           ". The wallet is incomplete and must not be used.";
                }
            }
            return null;
        }

        static string DescRequest(string descWithChecksum, bool isInternal, string timestampJson, int rangeEnd)
        {
            // No label on the internal descriptor: ProcessImport rejects that.
            return "{\"desc\":" + Json.Quote(descWithChecksum) +
                   ",\"active\":true,\"internal\":" + (isInternal ? "true" : "false") +
                   ",\"range\":[0," + rangeEnd.ToString(CultureInfo.InvariantCulture) + "]" +
                   ",\"next_index\":0,\"timestamp\":" + timestampJson + "}";
        }

        /**
         * Ask the node for a descriptor's checksum and append it.
         *
         * Only the checksum field of the answer is used. The descriptor field
         * that comes back is the canonical form WITHOUT private keys - importing
         * that would produce a watch-only wallet that looks perfectly healthy
         * right up until the day somebody tries to spend from it.
         */
        string Checksummed(string desc, out string result)
        {
            result = null;
            var r = _rpc.Call(null, "getdescriptorinfo", "[" + Json.Quote(desc) + "]", 30000);
            if (!r.Ok) return "The node rejected the descriptor: " + r.Error;

            if (Json.Bool(r.Result, "hasprivatekeys") != true)
                return "The descriptor lost its private key on the way to the node. Stopping.";
            if (Json.Bool(r.Result, "isrange") != true)
                return "The descriptor is not a ranged descriptor. Stopping.";

            string checksum = Json.Str(r.Result, "checksum");
            if (string.IsNullOrEmpty(checksum)) return "The node did not return a descriptor checksum.";

            result = desc + "#" + checksum;
            return null;
        }

        // ---- balances ----

        //! Spendable and immature balance of a wallet, or null if it cannot be
        //! read. Null and zero mean very different things to somebody looking at
        //! their money, so they are never conflated.
        public bool Balances(string wallet, out double trusted, out double immature)
        {
            trusted = 0; immature = 0;
            var r = _rpc.Call(wallet, "getbalances", "[]", 20000);
            if (!r.Ok) return false;
            var mine = Json.Field(r.Result, "mine");
            double? t = Json.Number(mine, "trusted");
            double? p = Json.Number(mine, "untrusted_pending");
            double? i = Json.Number(mine, "immature");
            if (!t.HasValue) return false;
            trusted = t.Value + (p.HasValue ? p.Value : 0);
            immature = i.HasValue ? i.Value : 0;
            return true;
        }

        /**
         * Make sure pcoin.conf has the two settings a spend depends on.
         *
         * Lines are only ever appended; anything already in the file is left
         * exactly as it is. Both settings take effect when the node next starts.
         *
         *  fallbackfee - Core's default is 0, and PCoin has no fee history to
         *      estimate from, so without this every send fails outright with
         *      "Fee estimation failed".
         *  changetype  - the wallet only has wpkh descriptors. Sending to a
         *      taproot address would otherwise fail while allocating change,
         *      because there is no tr() descriptor to take it.
         */
        public string EnsureConfig()
        {
            try
            {
                string path = _rpc.ConfPath;
                var have = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                if (File.Exists(path))
                {
                    foreach (var raw in File.ReadAllLines(path))
                    {
                        string line = raw.Trim();
                        int eq = line.IndexOf('=');
                        if (eq > 0 && line.Length > 0 && line[0] != '#') have.Add(line.Substring(0, eq).Trim());
                    }
                }
                var add = new List<string>();
                if (!have.Contains("fallbackfee")) add.Add("fallbackfee=0.00001");
                if (!have.Contains("changetype")) add.Add("changetype=bech32");
                if (add.Count == 0) return null;

                var sb = new StringBuilder();
                sb.Append("\r\n# added by PCoinTray: required for spending to work at all\r\n");
                foreach (var l in add) sb.Append(l).Append("\r\n");
                File.AppendAllText(path, sb.ToString());
                return string.Join(", ", add.ToArray());
            }
            catch (Exception ex) { return "could not update pcoin.conf: " + ex.Message; }
        }
    }
}
