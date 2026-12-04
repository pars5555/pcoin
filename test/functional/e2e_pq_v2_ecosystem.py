#!/usr/bin/env python3
"""End-to-end multi-component rehearsal of PCoin SegWit v2 Post-Quantum (pc1z…).

Exercises all ecosystem layers together against a live compiled `bitcoind`:
  1. Testnet3 (`-testnet`) activation check (`pqv2.height == 1`, `tpc1z…` generation)
  2. Regtest live node (`deployments.pqv2.active == true`)
  3. Account-scoped BIP-39 descriptor install (`wpkh` + `pqv2` from doc/pq-v2-test-vectors.json,
     matching Windows `SeedWallet.cs` and Android `DescriptorInstaller.kt`)
  4. Mining pool (`contrib/pool/block.mjs`, `contrib/pool/store.mjs`) mixed `pcrt1q…` + `pcrt1z…`
     PPLNS payout split, Bech32m checksum check, 6252-sat PQ dust enforcement, and coinbase assembly
  5. Live legacy `pcrt1q…` -> `pcrt1z…` migration sweep (`sendtoaddress ... subtractfeefromamount=true`)
     followed by a confirmed `pcrt1z…` -> `pcrt1z…` 4-item hybrid ECDSA + SLH-DSA spend
  6. Block Explorer & Explorer API (`contrib/explorer/`) live indexing of the node, verifying
     `P2PQv2` classification, `dust_thresholds_sat["pqv2"] == 6252`, and exact `pcrt1z…` UTXO balances.
"""

import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time

REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
BUILD = os.environ.get("PCOIN_BUILD_BIN", "/root/pcoin-pq-build/bin")
BITCOIND = os.path.join(BUILD, "bitcoind")
BITCOIN_CLI = os.path.join(BUILD, "bitcoin-cli")

sys.path.insert(0, os.path.join(REPO, "test", "functional"))
sys.path.insert(0, os.path.join(REPO, "contrib", "explorer"))

from test_framework.descriptors import descsum_create  # noqa: E402
from pcoin_explorer import addr as exp_addr  # noqa: E402
from pcoin_indexer import db as idx_db, indexer as idx_mod, rpc as idx_rpc  # noqa: E402
from pcoin_api import nodeview as api_nodeview, service as api_service, store as api_store  # noqa: E402


def start_node(chain_flag: str, rpc_port: int, datadir: str):
    proc = subprocess.Popen(
        [
            BITCOIND,
            f"-datadir={datadir}",
            chain_flag,
            "-server=1",
            "-listen=0",
            "-connect=0",
            "-discover=0",
            "-dnsseed=0",
            f"-rpcport={rpc_port}",
            "-rpcuser=e2e",
            "-rpcpassword=e2e",
            "-fallbackfee=0.00001",
            "-txindex=1",
            "-printtoconsole=0",
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
    )

    def cli(*args, wallet=None):
        cmd = [
            BITCOIN_CLI,
            f"-datadir={datadir}",
            chain_flag,
            f"-rpcport={rpc_port}",
            "-rpcuser=e2e",
            "-rpcpassword=e2e",
        ]
        if wallet:
            cmd.append(f"-rpcwallet={wallet}")
        cmd.extend(args)
        r = subprocess.run(cmd, capture_output=True, text=True)
        if r.returncode != 0:
            raise RuntimeError(f"bitcoin-cli {args} failed: {r.stderr.strip()}")
        return r.stdout.strip()

    for _ in range(80):
        try:
            cli("getblockchaininfo")
            return proc, cli
        except Exception:
            if proc.poll() is not None:
                raise RuntimeError(f"bitcoind exited early: {proc.stderr.read().decode(errors='replace')}")
            time.sleep(0.25)
    raise RuntimeError("bitcoind RPC timed out")


def stop_node(proc, cli):
    try:
        cli("stop")
    except Exception:
        pass
    try:
        proc.wait(timeout=15)
    except Exception:
        proc.terminate()
        proc.wait(timeout=10)


def check_testnet_activation():
    print("== 1. Testnet3 (-testnet) PQ v2 activation check ==")
    td = tempfile.mkdtemp(prefix="pcoin_e2e_testnet_")
    proc = None
    cli = None
    try:
        proc, cli = start_node("-testnet", 19941, td)
        dep = json.loads(cli("getdeploymentinfo"))
        pq = dep["deployments"]["pqv2"]
        assert pq["type"] == "buried" and pq["height"] == 1, f"unexpected testnet pqv2 deployment: {pq}"
        cli("createwallet", "tw")
        taddr = cli("getnewaddress", "", "pqv2", wallet="tw")
        assert taddr.startswith("tpc1z"), f"expected tpc1z…, got {taddr}"
        assert exp_addr.classify(taddr, "test") == "P2PQv2"
        print(f"  PASS testnet3 pqv2 buried height={pq['height']}, generated {taddr} (P2PQv2)")
    finally:
        if proc:
            stop_node(proc, cli)
        shutil.rmtree(td, ignore_errors=True)


def check_full_regtest_ecosystem():
    print("== 2. Regtest full multi-component PQ v2 ecosystem rehearsal ==")
    with open(os.path.join(REPO, "doc", "pq-v2-test-vectors.json"), encoding="utf-8") as f:
        vec = json.load(f)

    fp = vec["master_fingerprint_hex"]
    t_acct = vec["accounts"]["test"]
    t_derivs = {(d["change"], d["index"]): d for d in vec["derivations"] if d["network"] == "test"}

    # Derive BIP-84 account tprv (m/84'/1'/0') via bitcoind-compatible master tprv from vector
    tprv_master = vec["bip32_master_tprv"]

    td = tempfile.mkdtemp(prefix="pcoin_e2e_regtest_")
    proc = None
    cli = None
    try:
        rpc_port = 19942
        proc, cli = start_node("-regtest", rpc_port, td)

        # 2a. Confirm pqv2 deployment is active on regtest
        dep = json.loads(cli("getdeploymentinfo"))
        assert dep["deployments"]["pqv2"]["active"] is True
        print("  PASS getdeploymentinfo reports pqv2.active = true")

        # 2b. Create blank descriptor wallet & import BOTH wpkh and account-scoped pqv2 descriptors
        cli("createwallet", "pcoin-hd", "false", "true", "", "false", "true")
        wpkh_ext = descsum_create(f"wpkh({tprv_master}/84h/1h/0h/0/*)")
        wpkh_int = descsum_create(f"wpkh({tprv_master}/84h/1h/0h/1/*)")
        pq_ext = descsum_create(
            f"pqv2([{fp}/860h/1h/0h]{t_acct['ecdsa_account_xprv']}/0/*,"
            f"[{fp}/861h/1h/0h]{t_acct['pq_account_xprv']}/0h/*h)"
        )
        pq_int = descsum_create(
            f"pqv2([{fp}/860h/1h/0h]{t_acct['ecdsa_account_xprv']}/1/*,"
            f"[{fp}/861h/1h/0h]{t_acct['pq_account_xprv']}/1h/*h)"
        )
        req = [
            {"desc": wpkh_ext, "active": True, "internal": False, "range": [0, 31], "timestamp": "now"},
            {"desc": wpkh_int, "active": True, "internal": True, "range": [0, 31], "timestamp": "now"},
            {"desc": pq_ext, "active": True, "internal": False, "range": [0, 7], "timestamp": "now"},
            {"desc": pq_int, "active": True, "internal": True, "range": [0, 7], "timestamp": "now"},
        ]
        imp = json.loads(cli("importdescriptors", json.dumps(req), wallet="pcoin-hd"))
        assert len(imp) == 4 and all(r.get("success") is True for r in imp), f"import failed: {imp}"

        pq_addr0 = t_derivs[(0, 0)]["addresses"]["pcrt"]
        pq_addr1 = t_derivs[(0, 1)]["addresses"]["pcrt"]
        pq_chg0 = t_derivs[(1, 0)]["addresses"]["pcrt"]

        info0 = json.loads(cli("getaddressinfo", pq_addr0, wallet="pcoin-hd"))
        assert info0["ismine"] is True and info0["solvable"] is True
        legacy_addr = cli("getnewaddress", "", "bech32", wallet="pcoin-hd")
        assert legacy_addr.startswith("pcrt1q")
        print(f"  PASS blank pcoin-hd wallet owns both {legacy_addr} and {pq_addr0}")

        # 2c. Mine 2 blocks to legacy_addr + 100 maturity blocks to a separate miner wallet
        cli("createwallet", "miner")
        miner_pq = cli("getnewaddress", "", "pqv2", wallet="miner")
        assert miner_pq.startswith("pcrt1z")
        cli("generatetoaddress", "2", legacy_addr)
        for _ in range(5):
            cli("generatetoaddress", "20", miner_pq)

        bal_before = float(cli("getbalance", wallet="pcoin-hd"))
        assert bal_before >= 99.9, f"expected ~100 PCN, got {bal_before}"
        print(f"  PASS matured legacy pcrt1q balance: {bal_before:.8f} PCN")

        # 2d. Mining pool (`contrib/pool/block.mjs`, `store.mjs`) against live getblocktemplate
        tpl = json.loads(cli("getblocktemplate", '{"rules":["segwit"]}'))
        node_script = """
import assert from 'node:assert/strict';
import {
  addressToScript, assertBech32Checksum, buildCoinbase, dustLimitForAddress,
  isPqV2Script, merkleRoot, buildHeader, serializeBlock,
} from './contrib/pool/block.mjs';
import { buildPayoutOutputs } from './contrib/pool/store.mjs';

const inp = JSON.parse(process.argv[1]);
assertBech32Checksum(inp.legacy);
assertBech32Checksum(inp.pq0);
assertBech32Checksum(inp.pq1);
assert.equal(isPqV2Script(addressToScript(inp.pq0, 'pcrt')), true);
assert.equal(dustLimitForAddress(inp.pq0), 6252n);
assert.equal(dustLimitForAddress(inp.legacy), 294n);

const split = buildPayoutOutputs({
  value: BigInt(inp.tpl.coinbasevalue),
  feeBasisPoints: 100,
  entries: [
    { miner: inp.legacy, weight: 3000n },
    { miner: inp.pq0, weight: 7000n },
  ],
  scriptOf: (a) => addressToScript(a, 'pcrt'),
  poolScript: addressToScript(inp.pq1, 'pcrt'),
  dustLimit: 294n,
  dustLimitOf: (a) => dustLimitForAddress(a, 294n),
});
assert.equal(split.outputs.reduce((s, o) => s + o.value, 0n), BigInt(inp.tpl.coinbasevalue));
const cb = buildCoinbase({
  height: inp.tpl.height,
  value: BigInt(inp.tpl.coinbasevalue),
  pays: split.outputs,
  extranonce: 'deadbeef',
  witnessCommitment: inp.tpl.default_witness_commitment,
});
const hdr = buildHeader({
  version: inp.tpl.version,
  prevhash: inp.tpl.previousblockhash,
  merkle: merkleRoot([cb.txid]),
  time: inp.tpl.curtime,
  bits: inp.tpl.bits,
  nonce: 0,
});
const blk = serializeBlock(hdr, cb.witness, []);
assert.ok(blk.length > 200);
console.log(JSON.stringify({ ok: true, outputs: split.outputs.length, cb_txid: cb.txid.toString('hex') }));
"""
        pool_payload = json.dumps({"tpl": tpl, "legacy": legacy_addr, "pq0": pq_addr0, "pq1": pq_addr1})
        pr = subprocess.run(
            ["node", "--input-type=module", "-e", node_script, pool_payload],
            cwd=REPO,
            capture_output=True,
            text=True,
        )
        assert pr.returncode == 0, f"pool node check failed: {pr.stderr}\n{pr.stdout}"
        print(f"  PASS mining pool mixed pcrt1q + pcrt1z coinbase assembly: {pr.stdout.strip()}")

        # 2e. Exact wallet migration sweep: legacy pcrt1q… -> fresh pcrt1z… (subtractfeefromamount=true)
        mig_dest = cli("getnewaddress", "", "pqv2", wallet="pcoin-hd")
        assert mig_dest == pq_addr0, f"expected first pqv2 receive {pq_addr0}, got {mig_dest}"
        mig_txid = cli(
            "sendtoaddress", mig_dest, f"{bal_before:.8f}", "", "", "true",
            wallet="pcoin-hd",
        )
        cli("generatetoaddress", "1", miner_pq)
        mig_tx = json.loads(cli("getrawtransaction", mig_txid, "true"))
        assert mig_tx["confirmations"] >= 1
        assert any(
            o["scriptPubKey"].get("address") == mig_dest
            and o["scriptPubKey"].get("type") == "witness_v2_pq"
            for o in mig_tx["vout"]
        )
        print(f"  PASS legacy -> PQ v2 migration sweep confirmed: txid={mig_txid[:16]}… -> {mig_dest}")

        # 2f. Spend FROM pcrt1z… -> second pcrt1z… (verifying 4-item hybrid witness + PQ change)
        spend_txid = cli("sendtoaddress", pq_addr1, "25.0", wallet="pcoin-hd")
        cli("generatetoaddress", "1", miner_pq)
        spend_tx = json.loads(cli("getrawtransaction", spend_txid, "true"))
        assert spend_tx["confirmations"] >= 1
        wit = spend_tx["vin"][0]["txinwitness"]
        assert len(wit) == 4, f"expected 4-item hybrid witness, got {len(wit)}"
        assert len(bytes.fromhex(wit[1])) == 33, "expected 33B ECDSA pubkey"
        assert len(bytes.fromhex(wit[2])) == 7857, "expected 7856B SLH-DSA sig + 1B hashtype"
        assert len(bytes.fromhex(wit[3])) == 32, "expected 32B SLH-DSA pubkey"
        out_addrs = {o["scriptPubKey"].get("address") for o in spend_tx["vout"]}
        assert pq_addr1 in out_addrs and len(out_addrs) == 2, f"unexpected outputs: {out_addrs}"
        chg_addr = (out_addrs - {pq_addr1}).pop()
        assert chg_addr.startswith("pcrt1z"), f"expected PQ v2 change address, got {chg_addr}"
        chg_wallet_info = json.loads(cli("getaddressinfo", chg_addr, wallet="pcoin-hd"))
        assert chg_wallet_info["ismine"] is True and chg_wallet_info["ischange"] is True
        print(f"  PASS PQ v2 -> PQ v2 hybrid spend confirmed: txid={spend_txid[:16]}… (vsize={spend_tx['vsize']}, 4-item witness, change={chg_addr[:18]}…)")

        # 2g. Block Explorer & Explorer API live indexing verification
        exp_db_path = os.path.join(td, "explorer.sqlite")
        conn = idx_db.connect(exp_db_path)
        idx_db.init_schema(conn)
        rpc_client = idx_rpc.RpcClient(f"http://127.0.0.1:{rpc_port}/", user="e2e", password="e2e")
        ix = idx_mod.Indexer(conn, rpc_client, chain="regtest")
        ix.sync()

        store = api_store.Store(exp_db_path)
        view = api_nodeview.NodeView(rpc_client, resolver=store.resolve_outpoints, cache_seconds=0.0)
        svc = api_service.Service(store, view)
        fees = svc.fees()
        assert fees["dust_thresholds_sat"]["pqv2"] == 6252, f"bad dust thresholds: {fees['dust_thresholds_sat']}"
        assert exp_addr.classify(pq_addr1, "regtest") == "P2PQv2"

        addr_info = svc.address(pq_addr1)
        assert addr_info["address"] == pq_addr1 and addr_info["used"] is True
        assert addr_info["balance"]["confirmed"]["spendable_sat"] == 2_500_000_000, f"bad balance: {addr_info}"

        utxos_info = svc.address_utxos(pq_addr1)
        assert len(utxos_info["utxos"]) == 1
        assert utxos_info["utxos"][0]["txid"] == spend_txid
        assert utxos_info["utxos"][0]["value_sat"] == 2_500_000_000
        assert utxos_info["utxos"][0]["script_type"] == "witness_v2_pq"

        assert exp_addr.classify(chg_addr, "regtest") == "P2PQv2"
        chg_info = svc.address(chg_addr)
        assert chg_info["used"] is True
        assert chg_info["balance"]["confirmed"]["spendable_sat"] > 7_400_000_000
        store.close()
        conn.close()
        print(
            f"  PASS explorer + API indexed live chain: {pq_addr1[:16]}… type=P2PQv2 "
            f"spendable=25.00000000 PCN, dust_thresholds_sat.pqv2=6252"
        )
    finally:
        if proc:
            stop_node(proc, cli)
        shutil.rmtree(td, ignore_errors=True)


def main():
    check_testnet_activation()
    check_full_regtest_ecosystem()
    print("\nALL E2E PQ V2 ECOSYSTEM CHECKS PASSED")


if __name__ == "__main__":
    main()
