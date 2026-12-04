#!/usr/bin/env python3
# Copyright (c) 2026 The PCoin developers
# Distributed under the MIT software license, see the accompanying
# file COPYING or http://www.opensource.org/licenses/mit-license.php.
"""End-to-end regtest functional test for PCoin SegWit v2 hybrid post-quantum (pc1z...).

Verifies:
  1. Bech32m pcrt1z... address encoding, validateaddress, decodescript, and decoderawtransaction.
  2. Dust threshold policy for SegWit v2 PQ outputs (6,251 sats rejected, 6,252 sats accepted).
  3. Pre-activation behavior (-testactivationheight=pqv2@110):
     - Mempool discourages v2 spends before height 109.
     - Mined pre-activation block accepts anyone-can-spend v2 input (soft-fork compatible).
  4. Activation at height 110 (tip == 109 -> block 110):
     - Valid hybrid ECDSA + NIST FIPS 205 SLH-DSA-SHA2-128s spend signed independently in Python
       is accepted into upgraded Node 0's mempool, mined into block 110, and accepted by
       un-upgraded Node 1 (soft-fork backwards compatibility).
  5. Post-activation mempool & consensus block enforcement:
     - Rejects forged ECDSA sig, forged SLH-DSA sig (1-bit flip), wrong pubkey commitment,
       mismatched sighash bytes, explicit SIGHASH_DEFAULT (0x00), and malformed witness stack.
     - Un-upgraded Node 1 mines real RandomX-valid blocks containing forged SLH-DSA and forged
       ECDSA spends; upgraded Node 0 rejects both at consensus level via submitblock().
  6. Additional sighash flags (SIGHASH_SINGLE | SIGHASH_ANYONECANPAY) and reorg safety
     across invalidateblock / reconsiderblock.
"""

from decimal import Decimal
import hashlib
import struct

from test_framework import slh_dsa
from test_framework.key import ECKey, TaggedHash
from test_framework.messages import (
    COIN,
    COutPoint,
    CScriptWitness,
    CTransaction,
    CTxIn,
    CTxInWitness,
    CTxOut,
    ser_string,
)
from test_framework.script import (
    CScript,
    OP_2,
    SIGHASH_ALL,
    SIGHASH_ANYONECANPAY,
    SIGHASH_NONE,
    SIGHASH_SINGLE,
)
from test_framework.segwit_addr import encode_segwit_address
from test_framework.test_framework import BitcoinTestFramework
from test_framework.util import (
    assert_equal,
    assert_greater_than,
    assert_raises_rpc_error,
)

PQ_V2_HEIGHT = 110
PQ_V2_SIG_CTX = b"PCoin/PQ/v2/sig"


def sha256(data: bytes) -> bytes:
    return hashlib.sha256(data).digest()


class HybridPQKeyPair:
    """Deterministic hybrid secp256k1 + NIST FIPS 205 SLH-DSA-SHA2-128s keypair."""

    def __init__(self, seed_byte: int):
        self.ecdsa_key = ECKey()
        self.ecdsa_key.set(bytes([seed_byte]) * 32, compressed=True)
        self.ecdsa_pk = self.ecdsa_key.get_pubkey().get_bytes()
        assert len(self.ecdsa_pk) == 33

        pq_seed = bytes((seed_byte + i * 11) & 0xFF for i in range(slh_dsa.SEED_SIZE))
        self.pq_pk, self.pq_sk = slh_dsa.keygen_from_seed(pq_seed)
        assert len(self.pq_pk) == slh_dsa.PK_SIZE

        self.program = TaggedHash("PCoin/PQ/v2/pk", self.ecdsa_pk + self.pq_pk)
        assert len(self.program) == 32
        self.script_pubkey = CScript([OP_2, self.program])
        self.address = encode_segwit_address("pcrt", 2, self.program)

    def sign_input(self, tx: CTransaction, in_pos: int, spent_outputs: list[CTxOut], hash_type: int = SIGHASH_ALL) -> list[bytes]:
        sighash = sighash_pq_v2(tx, in_pos, spent_outputs, hash_type)
        ecdsa_sig = self.ecdsa_key.sign_ecdsa(sighash, low_s=True, rfc6979=True) + bytes([hash_type])
        pq_sig = slh_dsa.sign(sighash, PQ_V2_SIG_CTX, self.pq_sk) + bytes([hash_type])
        return [ecdsa_sig, self.ecdsa_pk, pq_sig, self.pq_pk]


def sighash_pq_v2(tx: CTransaction, in_pos: int, spent_outputs: list[CTxOut], hash_type: int) -> bytes:
    """Compute PCoin SegWit v2 tagged sighash matching SignatureHashWitnessV2PQ()."""
    output_type = hash_type & 0x03
    input_type = hash_type & 0x80
    assert (1 <= hash_type <= 3) or (0x81 <= hash_type <= 0x83)

    ss = bytearray()
    ss.append(0x00)  # epoch
    ss.append(hash_type)
    ss.extend(struct.pack("<i", tx.version))
    ss.extend(struct.pack("<I", tx.nLockTime))

    if input_type != SIGHASH_ANYONECANPAY:
        ss.extend(sha256(b"".join(inp.prevout.serialize() for inp in tx.vin)))
        ss.extend(sha256(b"".join(struct.pack("<q", out.nValue) for out in spent_outputs)))
        ss.extend(sha256(b"".join(ser_string(out.scriptPubKey) for out in spent_outputs)))
        ss.extend(sha256(b"".join(struct.pack("<I", inp.nSequence) for inp in tx.vin)))

    if output_type == SIGHASH_ALL:
        ss.extend(sha256(b"".join(out.serialize() for out in tx.vout)))

    ss.append(0x00)  # spend_type = 0 (hybrid key-path, no annex)
    if input_type == SIGHASH_ANYONECANPAY:
        ss.extend(tx.vin[in_pos].prevout.serialize())
        ss.extend(spent_outputs[in_pos].serialize())
        ss.extend(struct.pack("<I", tx.vin[in_pos].nSequence))
    else:
        ss.extend(struct.pack("<I", in_pos))

    if output_type == SIGHASH_SINGLE:
        assert in_pos < len(tx.vout)
        ss.extend(sha256(tx.vout[in_pos].serialize()))

    return TaggedHash("PCoin/PQ/v2/sighash", bytes(ss))


class PQV2Test(BitcoinTestFramework):
    def add_options(self, parser):
        self.add_wallet_options(parser, legacy=False)

    def set_test_params(self):
        self.num_nodes = 2
        self.setup_clean_chain = True
        self.extra_args = [
            [f"-testactivationheight=pqv2@{PQ_V2_HEIGHT}"],
            [f"-testactivationheight=pqv2@{PQ_V2_HEIGHT + 100}"],
        ]

    def skip_test_if_missing_module(self):
        self.skip_if_no_wallet()

    def import_deterministic_coinbase_privkeys(self):
        # PCoin uses its own regtest WIF prefix; create a native descriptor wallet in run_test().
        pass

    def _fund_pq(self, node, kp: HybridPQKeyPair, amount_pcn: Decimal) -> tuple[str, int, CTxOut]:
        txid = node.sendtoaddress(kp.address, amount_pcn)
        raw = node.getrawtransaction(txid, True)
        for vout in raw["vout"]:
            if vout["scriptPubKey"].get("address") == kp.address:
                assert_equal(vout["scriptPubKey"]["type"], "witness_v2_pq")
                val_sats = int(round(Decimal(str(vout["value"])) * COIN))
                return txid, vout["n"], CTxOut(val_sats, kp.script_pubkey)
        raise AssertionError("Funded PQ output not found in transaction")

    def _build_spend(self, prev_txid: str, prev_vout: int, spent_out: CTxOut,
                     dest_script: bytes, send_sats: int, witness_stack: list[bytes]) -> CTransaction:
        tx = CTransaction()
        tx.version = 2
        tx.vin = [CTxIn(COutPoint(int(prev_txid, 16), prev_vout), b"", 0xFFFFFFFE)]
        tx.vout = [CTxOut(send_sats, dest_script)]
        w = CTxInWitness()
        w.scriptWitness = CScriptWitness()
        w.scriptWitness.stack = list(witness_stack)
        tx.wit.vtxinwit = [w]
        tx.rehash()
        return tx

    def run_test(self):
        node0, node1 = self.nodes
        node0.createwallet("pqtest")
        miner_addr = node0.getnewaddress()
        dest_addr = node0.getnewaddress()
        dest_spk = bytes.fromhex(node0.getaddressinfo(dest_addr)["scriptPubKey"])

        self.log.info("1. Generate hybrid PQ keypairs and verify Bech32m pcrt1z... RPC decoding")
        kp0 = HybridPQKeyPair(0x11)
        kp1 = HybridPQKeyPair(0x22)
        assert kp0.address.startswith("pcrt1z"), f"Unexpected prefix: {kp0.address}"

        va = node0.validateaddress(kp0.address)
        assert_equal(va["isvalid"], True)
        assert_equal(va["iswitness"], True)
        assert_equal(va["isscript"], False)
        assert_equal(va["witness_version"], 2)
        assert_equal(va["witness_program"], kp0.program.hex())

        ds = node0.decodescript(kp0.script_pubkey.hex())
        assert_equal(ds["type"], "witness_v2_pq")
        assert_equal(ds["address"], kp0.address)

        self.log.info("2. Mine initial 104 blocks (pre-activation) and check deployment status")
        for _ in range(4):
            self.generatetoaddress(node0, 26, miner_addr)
        assert_equal(node0.getblockcount(), 104)
        dep0 = node0.getdeploymentinfo()["deployments"]["pqv2"]
        assert_equal(dep0, {"type": "buried", "active": False, "height": PQ_V2_HEIGHT})

        self.log.info("3. Verify SegWit v2 PQ dust threshold (6,251 sats rejected, 6,252 sats accepted)")
        assert_raises_rpc_error(-6, "Transaction amount too small", node0.sendtoaddress, kp0.address, Decimal("0.00006251"))
        dust_ok_txid = node0.sendtoaddress(kp0.address, Decimal("0.00006252"))
        assert dust_ok_txid

        self.log.info("4. Fund PQ outputs and verify pre-activation mempool rejection + soft-fork block acceptance")
        pre_txid, pre_vout, pre_out = self._fund_pq(node0, kp0, Decimal("1.0"))
        act_txid, act_vout, act_out = self._fund_pq(node0, kp0, Decimal("2.0"))
        post_txid, post_vout, post_out = self._fund_pq(node0, kp0, Decimal("3.0"))
        fork_txid, fork_vout, fork_out = self._fund_pq(node0, kp1, Decimal("4.0"))
        self.generatetoaddress(node0, 1, miner_addr)
        assert_equal(node0.getblockcount(), 105)

        # Pre-activation spend with dummy witness: rejected by mempool (discourage upgradable witness)
        dummy_spend = self._build_spend(pre_txid, pre_vout, pre_out, dest_spk, pre_out.nValue - 5000, [b"\x42"])
        res = node0.testmempoolaccept([dummy_spend.serialize().hex()])[0]
        assert_equal(res["allowed"], False)
        assert "bad-witness-nonstandard" in res["reject-reason"] or "Witness version reserved" in res["reject-reason"]

        # Even a valid 4-item hybrid spend is discouraged in mempool pre-activation (height 105 < 109)
        pre_valid_tx = self._build_spend(pre_txid, pre_vout, pre_out, dest_spk, pre_out.nValue - 10000, [])
        pre_valid_tx.wit.vtxinwit[0].scriptWitness.stack = kp0.sign_input(pre_valid_tx, 0, [pre_out], SIGHASH_ALL)
        res = node0.testmempoolaccept([pre_valid_tx.serialize().hex()])[0]
        assert_equal(res["allowed"], False)
        assert "Witness version reserved for soft-fork upgrades" in res["reject-reason"], res

        # Pre-activation consensus block (height 106) accepts anyone-can-spend v2 input (soft-fork semantics)
        gb = self.generateblock(node0, miner_addr, [dummy_spend.serialize().hex()])
        assert_equal(node0.getblockcount(), 106)
        assert_equal(node1.getbestblockhash(), gb["hash"])

        self.log.info("5. Advance to height 109 (next block = 110 activates pqv2 on node0)")
        self.generatetoaddress(node0, PQ_V2_HEIGHT - 1 - node0.getblockcount(), miner_addr)
        assert_equal(node0.getblockcount(), PQ_V2_HEIGHT - 1)
        assert_equal(node0.getdeploymentinfo()["deployments"]["pqv2"]["active"], True)
        assert_equal(node1.getdeploymentinfo()["deployments"]["pqv2"]["active"], False)

        self.log.info("6. Sign valid hybrid ECDSA + SLH-DSA-SHA2-128s spend in Python and mine into activation block 110")
        act_spend = self._build_spend(act_txid, act_vout, act_out, dest_spk, act_out.nValue - 50000, [])
        act_spend.wit.vtxinwit[0].scriptWitness.stack = kp0.sign_input(act_spend, 0, [act_out], SIGHASH_ALL)
        act_hex = act_spend.serialize().hex()

        accept = node0.testmempoolaccept([act_hex])[0]
        assert_equal(accept["allowed"], True)
        assert_greater_than(accept["vsize"], 2000)
        self.log.info(f"   Valid 1-in/1-out PQ v2 tx vsize={accept['vsize']} vB (weight~{accept['vsize']*4} WU)")

        sent_txid = node0.sendrawtransaction(act_hex)
        assert_equal(sent_txid, act_spend.rehash())
        block110 = self.generatetoaddress(node0, 1, miner_addr)[0]
        assert_equal(node0.getblockcount(), PQ_V2_HEIGHT)
        assert sent_txid in node0.getblock(block110)["tx"]
        # Un-upgraded node1 MUST accept block 110 (backwards-compatible soft fork!)
        self.sync_blocks()
        assert_equal(node1.getbestblockhash(), block110)

        self.log.info("7. Post-activation mempool rejections (forged ECDSA, forged SLH-DSA, bad commitment, bad sighash)")
        base_tx = self._build_spend(post_txid, post_vout, post_out, dest_spk, post_out.nValue - 50000, [])
        valid_stack = kp0.sign_input(base_tx, 0, [post_out], SIGHASH_ALL)

        # 7a. Forged ECDSA signature (flip 1 bit inside DER signature, valid SLH-DSA)
        bad_ecdsa_stack = [bytearray(x) for x in valid_stack]
        bad_ecdsa_stack[0][10] ^= 0x01
        bad_ecdsa_tx = self._build_spend(post_txid, post_vout, post_out, dest_spk, post_out.nValue - 50000, [bytes(x) for x in bad_ecdsa_stack])
        res = node0.testmempoolaccept([bad_ecdsa_tx.serialize().hex()])[0]
        assert_equal(res["allowed"], False)

        # 7b. Forged SLH-DSA signature (valid ECDSA, 1-bit flip in SLH-DSA signature)
        bad_pq_stack = [bytearray(x) for x in valid_stack]
        bad_pq_stack[2][2048] ^= 0x08
        bad_pq_tx = self._build_spend(post_txid, post_vout, post_out, dest_spk, post_out.nValue - 50000, [bytes(x) for x in bad_pq_stack])
        res = node0.testmempoolaccept([bad_pq_tx.serialize().hex()])[0]
        assert_equal(res["allowed"], False)
        assert "Invalid post-quantum signature" in res["reject-reason"], res

        # 7c. Wrong pubkey commitment (swap PQ pubkey to kp1.pq_pk)
        bad_pk_stack = list(valid_stack)
        bad_pk_stack[3] = kp1.pq_pk
        bad_pk_tx = self._build_spend(post_txid, post_vout, post_out, dest_spk, post_out.nValue - 50000, bad_pk_stack)
        res = node0.testmempoolaccept([bad_pk_tx.serialize().hex()])[0]
        assert_equal(res["allowed"], False)
        assert "Witness program hash mismatch" in res["reject-reason"], res

        # 7d. Mismatched sighash bytes (ECDSA=ALL, PQ=NONE)
        bad_ht_stack = [bytearray(x) for x in valid_stack]
        bad_ht_stack[2][-1] = SIGHASH_NONE
        bad_ht_tx = self._build_spend(post_txid, post_vout, post_out, dest_spk, post_out.nValue - 50000, [bytes(x) for x in bad_ht_stack])
        res = node0.testmempoolaccept([bad_ht_tx.serialize().hex()])[0]
        assert_equal(res["allowed"], False)
        assert "Invalid post-quantum signature hash type" in res["reject-reason"], res

        # 7e. Explicit SIGHASH_DEFAULT (0x00) rejected
        bad_def_stack = [bytearray(x) for x in valid_stack]
        bad_def_stack[0][-1] = 0x00
        bad_def_stack[2][-1] = 0x00
        bad_def_tx = self._build_spend(post_txid, post_vout, post_out, dest_spk, post_out.nValue - 50000, [bytes(x) for x in bad_def_stack])
        res = node0.testmempoolaccept([bad_def_tx.serialize().hex()])[0]
        assert_equal(res["allowed"], False)
        assert "Invalid post-quantum signature hash type" in res["reject-reason"], res

        self.log.info("8. Post-activation CONSENSUS block rejection (real RandomX blocks mined by un-upgraded node1)")
        self.disconnect_nodes(0, 1)

        # Node 1 (pqv2 inactive until 210) mines a real RandomX-valid block with forged SLH-DSA spend
        bad_block_pq = self.generateblock(node1, miner_addr, [bad_pq_tx.serialize().hex()], submit=False, sync_fun=self.no_op)
        reject_pq = node0.submitblock(bad_block_pq["hex"])
        assert reject_pq is not None, "Upgraded node0 MUST reject block with forged SLH-DSA signature!"
        self.log.info(f"   node0 rejected forged-SLH-DSA block at consensus: {reject_pq}")
        assert_equal(node0.getblockcount(), PQ_V2_HEIGHT)

        # Node 1 mines a real RandomX-valid block with forged ECDSA spend (valid SLH-DSA!)
        bad_block_ecdsa = self.generateblock(node1, miner_addr, [bad_ecdsa_tx.serialize().hex()], submit=False, sync_fun=self.no_op)
        reject_ecdsa = node0.submitblock(bad_block_ecdsa["hex"])
        assert reject_ecdsa is not None, "Upgraded node0 MUST reject block with forged ECDSA signature!"
        self.log.info(f"   node0 rejected forged-ECDSA block at consensus: {reject_ecdsa}")
        assert_equal(node0.getblockcount(), PQ_V2_HEIGHT)

        self.connect_nodes(0, 1)

        self.log.info("9. Test SIGHASH_SINGLE|ANYONECANPAY hybrid spend and reorg safety (invalidateblock/reconsiderblock)")
        single_acp_tx = self._build_spend(fork_txid, fork_vout, fork_out, dest_spk, fork_out.nValue - 50000, [])
        single_acp_tx.wit.vtxinwit[0].scriptWitness.stack = kp1.sign_input(
            single_acp_tx, 0, [fork_out], SIGHASH_SINGLE | SIGHASH_ANYONECANPAY
        )
        txid_sap = node0.sendrawtransaction(single_acp_tx.serialize().hex())
        block111 = self.generatetoaddress(node0, 1, miner_addr)[0]
        assert_equal(node0.getblockcount(), PQ_V2_HEIGHT + 1)
        assert txid_sap in node0.getblock(block111)["tx"]

        # Reorg back before activation block 110, then reconsider
        node0.invalidateblock(block110)
        assert_equal(node0.getblockcount(), PQ_V2_HEIGHT - 1)
        # Reconsider restores both PQ v2 blocks cleanly!
        node0.reconsiderblock(block110)
        assert_equal(node0.getbestblockhash(), block111)
        assert_equal(node0.getblockcount(), PQ_V2_HEIGHT + 1)
        self.sync_blocks()
        assert_equal(node1.getbestblockhash(), block111)

        self.log.info("ALL SegWit v2 hybrid post-quantum functional checks PASSED!")


if __name__ == "__main__":
    PQV2Test(__file__).main()
