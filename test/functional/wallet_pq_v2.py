#!/usr/bin/env python3
# Copyright (c) 2026 The PCoin developers
# Distributed under the MIT software license, see the accompanying
# file COPYING or http://www.opensource.org/licenses/mit-license.php.
"""End-to-end regtest functional test for PCoin SegWit v2 hybrid PQ wallet & RPC support.

Tests:
  1. Automatic pqv2 external/internal descriptors on createwallet (m/860h/... & m/861h/...).
  2. getnewaddress "" "pqv2", getrawchangeaddress "pqv2", getaddressinfo, listunspent.
  3. Native wallet sendtoaddress spending pcrt1z... UTXOs (exact hybrid witness + PQ change).
  4. Native signrawtransactionwithwallet spending pcrt1z... UTXOs.
  5. encryptwallet + unloadwallet + loadwallet (SQLite walletdescriptorpqcache reload while locked,
     getnewaddress while locked, unlock & spend).
  6. listdescriptors true -> getdescriptorinfo + deriveaddresses + importdescriptors into a
     blank wallet -> rescan & spend from restored wallet.
  7. Watch-only wallet importing pqv2(ecdsa_pk, <64-hex-pq-pk>) descriptor.
  8. Upgrading a wallet without pqv2 via createwalletdescriptor "pqv2".
"""

from decimal import Decimal

from test_framework.test_framework import BitcoinTestFramework
from test_framework.util import (
    assert_equal,
    assert_greater_than,
    assert_raises_rpc_error,
)


class WalletPQV2Test(BitcoinTestFramework):
    def add_options(self, parser):
        self.add_wallet_options(parser, legacy=False)

    def set_test_params(self):
        self.num_nodes = 1
        self.setup_clean_chain = True
        # Regtest activates pqv2 at height 1 by default.

    def skip_test_if_missing_module(self):
        self.skip_if_no_wallet()

    def import_deterministic_coinbase_privkeys(self):
        pass

    def run_test(self):
        node = self.nodes[0]

        self.log.info("1. Create native descriptor wallet and verify automatic pqv2 descriptors")
        node.createwallet("alice")
        alice = node.get_wallet_rpc("alice")

        descs_pub = alice.listdescriptors()["descriptors"]
        pq_pub = [d for d in descs_pub if d["desc"].startswith("pqv2(")]
        assert_equal(len(pq_pub), 2)
        assert_equal(sorted(d["internal"] for d in pq_pub), [False, True])
        assert all(d["active"] for d in pq_pub)

        descs_priv = alice.listdescriptors(True)["descriptors"]
        pq_priv = [d for d in descs_priv if d["desc"].startswith("pqv2(")]
        assert_equal(len(pq_priv), 2)
        for d in pq_priv:
            assert "/860h/1h/0h/" in d["desc"], d["desc"]
            assert "/861h/1h/0h/" in d["desc"], d["desc"]

        self.log.info("2. Generate pcrt1z... receive and change addresses and verify getaddressinfo")
        pq_addr0 = alice.getnewaddress("pq-recv-0", "pqv2")
        pq_addr1 = alice.getnewaddress("pq-recv-1", "pqv2")
        pq_chg = alice.getrawchangeaddress("pqv2")
        assert pq_addr0.startswith("pcrt1z"), pq_addr0
        assert pq_addr1.startswith("pcrt1z"), pq_addr1
        assert pq_chg.startswith("pcrt1z"), pq_chg
        assert pq_addr0 != pq_addr1

        info0 = alice.getaddressinfo(pq_addr0)
        assert_equal(info0["ismine"], True)
        assert_equal(info0["solvable"], True)
        assert_equal(info0["iswitness"], True)
        assert_equal(info0["witness_version"], 2)
        assert info0["desc"].startswith("pqv2("), info0["desc"]

        self.log.info("3. Mine initial blocks to a separate miner wallet and fund alice's pcrt1z... address")
        node.createwallet("miner")
        miner = node.get_wallet_rpc("miner")
        miner_addr = miner.getnewaddress()
        for _ in range(5):
            self.generatetoaddress(node, 21, miner_addr)

        fund_txid = miner.sendtoaddress(pq_addr0, Decimal("10.0"))
        self.generatetoaddress(node, 1, miner_addr)

        assert_equal(alice.getbalance(), Decimal("10.0"))
        utxos = alice.listunspent()
        assert_equal(len(utxos), 1)
        assert_equal(utxos[0]["address"], pq_addr0)
        assert_equal(utxos[0]["spendable"], True)
        assert_equal(utxos[0]["solvable"], True)
        assert_equal(utxos[0]["txid"], fund_txid)

        self.log.info("4. Spend pcrt1z... UTXO via native sendtoaddress (hybrid ECDSA + SLH-DSA signing + PQ change)")
        spend_txid = alice.sendtoaddress(pq_addr1, Decimal("4.0"))
        raw_spend = node.getrawtransaction(spend_txid, True)
        assert_equal(len(raw_spend["vin"]), 1)
        wit = raw_spend["vin"][0]["txinwitness"]
        assert_equal(len(wit), 4)
        assert_equal(len(bytes.fromhex(wit[1])), 33)    # compressed secp256k1 pk
        assert_equal(len(bytes.fromhex(wit[2])), 7857)  # SLH-DSA-SHA2-128s sig + 1B sighash
        assert_equal(len(bytes.fromhex(wit[3])), 32)    # SLH-DSA-SHA2-128s pk
        assert_greater_than(raw_spend["vsize"], 2000)

        # Verify change automatically went to a pcrt1z... (witness_v2_pq) address!
        out_types = [o["scriptPubKey"]["type"] for o in raw_spend["vout"]]
        assert_equal(out_types, ["witness_v2_pq", "witness_v2_pq"])

        self.generatetoaddress(node, 1, miner_addr)
        assert_equal(alice.gettransaction(spend_txid)["confirmations"], 1)
        assert_equal(len(alice.listunspent()), 2)  # pq_addr1 (4 PCN) + PQ change (~6 PCN)

        self.log.info("5. Test native signrawtransactionwithwallet on a raw tx spending a pcrt1z... UTXO")
        u = next(x for x in alice.listunspent() if x["address"] == pq_addr1)
        dest_bech32 = miner.getnewaddress("", "bech32")
        raw_hex = alice.createrawtransaction(
            [{"txid": u["txid"], "vout": u["vout"]}],
            [{dest_bech32: Decimal("3.99")}],
        )
        signed = alice.signrawtransactionwithwallet(raw_hex)
        assert_equal(signed["complete"], True)
        raw_txid = node.sendrawtransaction(signed["hex"])
        self.generatetoaddress(node, 1, miner_addr)
        assert_equal(alice.gettransaction(raw_txid)["confirmations"], 1)

        self.log.info("6. Encrypt wallet, reload from SQLite cache while locked, derive locked addr, unlock & spend")
        alice.encryptwallet("pq-secret-passphrase")
        node.unloadwallet("alice")
        node.loadwallet("alice")
        alice = node.get_wallet_rpc("alice")

        # While locked: balance intact, listdescriptors works (encryptwallet rotates the master seed,
        # so 2 inactive pre-encryption + 2 active post-encryption pqv2 descriptors exist = 4 total),
        # and getnewaddress draws from the SQLite PQ cache without needing the passphrase!
        bal_locked = alice.getbalance()
        assert_greater_than(bal_locked, Decimal("5.0"))
        pq_after_enc = [d for d in alice.listdescriptors()["descriptors"] if d["desc"].startswith("pqv2(")]
        assert_equal(len(pq_after_enc), 4)
        assert_equal(len([d for d in pq_after_enc if d["active"]]), 2)
        pq_addr_locked = alice.getnewaddress("locked-pq", "pqv2")
        assert pq_addr_locked.startswith("pcrt1z"), pq_addr_locked

        # Sending while locked must fail
        assert_raises_rpc_error(-13, "walletpassphrase", alice.sendtoaddress, miner_addr, Decimal("1.0"))

        # Unlock and spend cleanly
        alice.walletpassphrase("pq-secret-passphrase", 120)
        txid_after_unlock = alice.sendtoaddress(pq_addr_locked, Decimal("2.0"))
        self.generatetoaddress(node, 1, miner_addr)
        assert_equal(alice.gettransaction(txid_after_unlock)["confirmations"], 1)

        self.log.info("7. Export private pqv2 descriptors, verify deriveaddresses, and restore into blank wallet")
        all_pq_priv = [d for d in alice.listdescriptors(True)["descriptors"] if d["desc"].startswith("pqv2(")]
        assert_equal(len(all_pq_priv), 4)

        # Pre-encryption external descriptor derives the exact original pq_addr0 / pq_addr1
        pre_ext_priv = next(d["desc"] for d in all_pq_priv if not d["active"] and "/0/*," in d["desc"])
        dinfo = node.getdescriptorinfo(pre_ext_priv)
        assert_equal(dinfo["isrange"], True)
        assert_equal(dinfo["issolvable"], True)
        assert_equal(dinfo["hasprivatekeys"], True)

        derived = node.deriveaddresses(pre_ext_priv, [0, 1])
        assert_equal(derived[0], pq_addr0)
        assert_equal(derived[1], pq_addr1)

        # Active post-encryption external descriptor derives pq_addr_locked at index 0
        act_ext_priv = next(d["desc"] for d in all_pq_priv if d["active"] and not d["internal"])
        assert_equal(node.deriveaddresses(act_ext_priv, [0, 0])[0], pq_addr_locked)

        node.createwallet(wallet_name="restored", blank=True)
        restored = node.get_wallet_rpc("restored")
        imp_reqs = []
        for d in all_pq_priv:
            req = {
                "desc": d["desc"],
                "active": d["active"],
                "range": [0, 10],
                "timestamp": 0,
            }
            if d["active"]:
                req["internal"] = d["internal"]
            imp_reqs.append(req)
        imp_res = restored.importdescriptors(imp_reqs)
        assert all(r["success"] for r in imp_res), imp_res
        assert_equal(restored.getbalance(), alice.getbalance())

        # Spend from restored wallet to prove full signing recovery!
        restored_spend = restored.sendtoaddress(miner_addr, Decimal("1.0"))
        self.generatetoaddress(node, 1, miner_addr)
        assert_equal(restored.gettransaction(restored_spend)["confirmations"], 1)

        self.log.info("8. Watch-only wallet importing static pqv2(ecdsa_pk, <64-hex-pq-pk>) descriptor")
        watch_desc = alice.getaddressinfo(pq_addr_locked)["desc"]
        assert watch_desc.startswith("pqv2("), watch_desc
        node.createwallet(wallet_name="watchonly", disable_private_keys=True, blank=True)
        watch = node.get_wallet_rpc("watchonly")
        w_res = watch.importdescriptors([{"desc": watch_desc, "timestamp": 0}])
        assert_equal(w_res[0]["success"], True)
        w_info = watch.getaddressinfo(pq_addr_locked)
        assert_equal(w_info["ismine"], True)
        assert_equal(w_info["solvable"], True)
        bal_before = watch.getbalance()
        miner.sendtoaddress(pq_addr_locked, Decimal("0.5"))
        self.generatetoaddress(node, 1, miner_addr)
        assert_equal(watch.getbalance(), bal_before + Decimal("0.5"))

        self.log.info("9. Upgrade an existing non-pqv2 descriptor wallet via createwalletdescriptor 'pqv2'")
        node.createwallet(wallet_name="upgrade_test", blank=True)
        upg = node.get_wallet_rpc("upgrade_test")
        wpkh_priv = next(
            d["desc"] for d in alice.listdescriptors(True)["descriptors"]
            if d["desc"].startswith("wpkh(") and not d["internal"] and d["active"]
        )
        u_imp = upg.importdescriptors([
            {"desc": wpkh_priv, "active": True, "internal": False, "range": [0, 5], "timestamp": "now"},
        ])
        assert_equal(u_imp[0]["success"], True)
        cw_res = upg.createwalletdescriptor("pqv2")
        assert_equal(len(cw_res["descs"]), 2)
        assert all(d.startswith("pqv2(") for d in cw_res["descs"])
        upg_addr = upg.getnewaddress("upgraded", "pqv2")
        assert upg_addr.startswith("pcrt1z"), upg_addr
        assert_equal(upg_addr, pq_addr_locked)  # Same active master key -> identical deterministic pcrt1z... address!

        self.log.info("ALL SegWit v2 hybrid post-quantum wallet & RPC checks PASSED!")


if __name__ == "__main__":
    WalletPQV2Test(__file__).main()
