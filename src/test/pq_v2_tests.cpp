// Copyright (c) 2026 The PCoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

#include <addresstype.h>
#include <chainparams.h>
#include <coins.h>
#include <crypto/slh_dsa.h>
#include <key.h>
#include <key_io.h>
#include <policy/feerate.h>
#include <policy/policy.h>
#include <primitives/transaction.h>
#include <rpc/util.h>
#include <script/descriptor.h>
#include <script/interpreter.h>
#include <script/sigcache.h>
#include <script/sign.h>
#include <script/solver.h>
#include <test/util/setup_common.h>
#include <uint256.h>
#include <util/chaintype.h>
#include <util/strencodings.h>
#include <util/translation.h>

#include <boost/test/unit_test.hpp>

#include <algorithm>
#include <cstdint>
#include <string_view>
#include <vector>

namespace {

static constexpr std::string_view PQV2_SIG_CTX{"PCoin/PQ/v2/sig"};

struct HybridPQKeyPair {
    CKey ecdsa_key;
    CPubKey ecdsa_pk;
    slh_dsa::PublicKey pq_pk;
    slh_dsa::SecretKey pq_sk;
    uint256 program;
    CScript script_pubkey;

    explicit HybridPQKeyPair(uint8_t seed_byte)
    {
        std::array<unsigned char, 32> ecdsa_secret{};
        ecdsa_secret.fill(seed_byte);
        ecdsa_key.Set(ecdsa_secret.begin(), ecdsa_secret.end(), /*fCompressedIn=*/true);
        BOOST_REQUIRE(ecdsa_key.IsValid());
        ecdsa_pk = ecdsa_key.GetPubKey();

        slh_dsa::Seed pq_seed{};
        for (size_t i = 0; i < pq_seed.size(); ++i) {
            pq_seed[i] = static_cast<uint8_t>(seed_byte + i * 7);
        }
        slh_dsa::KeyGenFromSeed(pq_seed, pq_pk, pq_sk);

        program = ComputePQV2Program(Span{ecdsa_pk.data(), ecdsa_pk.size()}, pq_pk);
        script_pubkey = GetScriptForDestination(WitnessV2PQ{program});
    }

    CScriptWitness SignInput(const CMutableTransaction& tx,
                             uint32_t in_pos,
                             const PrecomputedTransactionData& txdata,
                             uint8_t hash_type) const
    {
        ScriptExecutionData execdata;
        uint256 sighash;
        BOOST_REQUIRE(SignatureHashWitnessV2PQ(sighash, execdata, tx, in_pos, hash_type, txdata, MissingDataBehavior::FAIL));

        std::vector<unsigned char> ecdsa_sig;
        BOOST_REQUIRE(ecdsa_key.Sign(sighash, ecdsa_sig));
        ecdsa_sig.push_back(hash_type);

        slh_dsa::Signature pq_sig_raw{};
        BOOST_REQUIRE(slh_dsa::Sign(
            Span<const uint8_t>{sighash.begin(), sighash.size()},
            Span<const uint8_t>{reinterpret_cast<const uint8_t*>(PQV2_SIG_CTX.data()), PQV2_SIG_CTX.size()},
            pq_sk,
            {},
            pq_sig_raw));
        std::vector<unsigned char> pq_sig(pq_sig_raw.begin(), pq_sig_raw.end());
        pq_sig.push_back(hash_type);

        CScriptWitness wit;
        wit.stack.push_back(std::move(ecdsa_sig));
        wit.stack.emplace_back(ecdsa_pk.begin(), ecdsa_pk.end());
        wit.stack.push_back(std::move(pq_sig));
        wit.stack.emplace_back(pq_pk.begin(), pq_pk.end());
        return wit;
    }
};

} // namespace

BOOST_FIXTURE_TEST_SUITE(pq_v2_tests, BasicTestingSetup)

BOOST_AUTO_TEST_CASE(pq_v2_address_bech32m_and_solver)
{
    const HybridPQKeyPair kp(0x11);

    // ScriptPubKey must be OP_2 <32 bytes> (34 bytes total)
    BOOST_CHECK_EQUAL(kp.script_pubkey.size(), 34U);
    BOOST_CHECK_EQUAL(kp.script_pubkey[0], OP_2);
    BOOST_CHECK_EQUAL(kp.script_pubkey[1], WITNESS_V2_PQ_SIZE);

    // Solver identifies WITNESS_V2_PQ
    std::vector<std::vector<unsigned char>> sols;
    BOOST_CHECK_EQUAL(Solver(kp.script_pubkey, sols), TxoutType::WITNESS_V2_PQ);
    BOOST_CHECK_EQUAL(GetTxnOutputType(TxoutType::WITNESS_V2_PQ), "witness_v2_pq");
    BOOST_REQUIRE_EQUAL(sols.size(), 1U);
    BOOST_CHECK(sols[0] == ToByteVector(kp.program));

    // ExtractDestination round-trips to WitnessV2PQ
    CTxDestination dest;
    BOOST_REQUIRE(ExtractDestination(kp.script_pubkey, dest));
    BOOST_REQUIRE(std::holds_alternative<WitnessV2PQ>(dest));
    BOOST_CHECK(std::get<WitnessV2PQ>(dest) == WitnessV2PQ{kp.program});
    BOOST_CHECK(IsValidDestination(dest));

    // DescribeAddress reports witness v2
    const UniValue desc = DescribeAddress(dest);
    BOOST_CHECK_EQUAL(desc["iswitness"].get_bool(), true);
    BOOST_CHECK_EQUAL(desc["isscript"].get_bool(), false);
    BOOST_CHECK_EQUAL(desc["witness_version"].getInt<int>(), 2);
    BOOST_CHECK_EQUAL(desc["witness_program"].get_str(), HexStr(kp.program));

    // Bech32m encoding prefixes: pc1z (main), tpc1z (testnet), pcrt1z (regtest)
    SelectParams(ChainType::MAIN);
    const std::string main_addr = EncodeDestination(dest);
    BOOST_CHECK(main_addr.starts_with("pc1z"));
    BOOST_CHECK(DecodeDestination(main_addr) == dest);

    SelectParams(ChainType::TESTNET);
    const std::string test_addr = EncodeDestination(dest);
    BOOST_CHECK(test_addr.starts_with("tpc1z"));
    BOOST_CHECK(DecodeDestination(test_addr) == dest);

    SelectParams(ChainType::REGTEST);
    const std::string rt_addr = EncodeDestination(dest);
    BOOST_CHECK(rt_addr.starts_with("pcrt1z"));
    BOOST_CHECK(DecodeDestination(rt_addr) == dest);
    SelectParams(ChainType::MAIN);

    // Non-32-byte witness v2 programs remain WITNESS_UNKNOWN
    const CScript v2_short = CScript() << OP_2 << std::vector<unsigned char>{0xaa, 0xbb};
    BOOST_CHECK_EQUAL(Solver(v2_short, sols), TxoutType::WITNESS_UNKNOWN);
    CTxDestination unk_dest;
    BOOST_REQUIRE(ExtractDestination(v2_short, unk_dest));
    BOOST_CHECK(std::holds_alternative<WitnessUnknown>(unk_dest));
}

BOOST_AUTO_TEST_CASE(pq_v2_verify_valid_all_sighashes)
{
    const HybridPQKeyPair kp0(0x21);
    const HybridPQKeyPair kp1(0x32);

    CMutableTransaction tx;
    tx.version = 2;
    tx.nLockTime = 12345;
    tx.vin.resize(2);
    tx.vin[0].prevout = COutPoint{Txid::FromUint256(uint256::ONE), 0};
    tx.vin[0].nSequence = CTxIn::SEQUENCE_FINAL - 1;
    tx.vin[1].prevout = COutPoint{Txid::FromUint256(uint256::ONE), 1};
    tx.vin[1].nSequence = CTxIn::SEQUENCE_FINAL;
    tx.vout.resize(2);
    tx.vout[0] = CTxOut{100000, kp1.script_pubkey};
    tx.vout[1] = CTxOut{200000, kp0.script_pubkey};

    const std::vector<CTxOut> spent_outputs{
        CTxOut{150000, kp0.script_pubkey},
        CTxOut{250000, kp1.script_pubkey},
    };

    const std::vector<uint8_t> valid_sighashes{
        SIGHASH_ALL,
        SIGHASH_NONE,
        SIGHASH_SINGLE,
        SIGHASH_ALL | SIGHASH_ANYONECANPAY,
        SIGHASH_NONE | SIGHASH_ANYONECANPAY,
        SIGHASH_SINGLE | SIGHASH_ANYONECANPAY,
    };

    const unsigned int flags = STANDARD_SCRIPT_VERIFY_FLAGS | SCRIPT_VERIFY_WITNESS_V2_PQ;

    for (uint8_t ht : valid_sighashes) {
        PrecomputedTransactionData txdata;
        txdata.Init(tx, std::vector<CTxOut>(spent_outputs), /*force=*/true);

        tx.vin[0].scriptWitness = kp0.SignInput(tx, 0, txdata, ht);
        tx.vin[1].scriptWitness = kp1.SignInput(tx, 1, txdata, ht);

        // Recompute PrecomputedTransactionData with force=false (real validation path)
        PrecomputedTransactionData verify_txdata;
        verify_txdata.Init(tx, std::vector<CTxOut>(spent_outputs), /*force=*/false);
        BOOST_CHECK(verify_txdata.m_bip341_taproot_ready);

        ScriptError serror = SCRIPT_ERR_UNKNOWN_ERROR;
        MutableTransactionSignatureChecker checker0(&tx, 0, spent_outputs[0].nValue, verify_txdata, MissingDataBehavior::FAIL);
        BOOST_CHECK(VerifyScript(tx.vin[0].scriptSig, spent_outputs[0].scriptPubKey, &tx.vin[0].scriptWitness, flags, checker0, &serror));
        BOOST_CHECK_EQUAL(serror, SCRIPT_ERR_OK);

        MutableTransactionSignatureChecker checker1(&tx, 1, spent_outputs[1].nValue, verify_txdata, MissingDataBehavior::FAIL);
        BOOST_CHECK(VerifyScript(tx.vin[1].scriptSig, spent_outputs[1].scriptPubKey, &tx.vin[1].scriptWitness, flags, checker1, &serror));
        BOOST_CHECK_EQUAL(serror, SCRIPT_ERR_OK);
    }

    // SIGHASH_SINGLE with in_pos >= vout.size() must fail cleanly
    CMutableTransaction tx_single_oob = tx;
    tx_single_oob.vout.resize(1); // vin[1] has no matching vout[1]
    PrecomputedTransactionData oob_txdata;
    oob_txdata.Init(tx_single_oob, std::vector<CTxOut>(spent_outputs), /*force=*/true);
    ScriptExecutionData execdata;
    uint256 dummy_hash;
    BOOST_CHECK(!SignatureHashWitnessV2PQ(dummy_hash, execdata, tx_single_oob, 1, SIGHASH_SINGLE, oob_txdata, MissingDataBehavior::FAIL));
}

BOOST_AUTO_TEST_CASE(pq_v2_reject_forged_and_malformed)
{
    const HybridPQKeyPair kp(0x44);
    const HybridPQKeyPair other_kp(0x55);

    CMutableTransaction tx;
    tx.version = 2;
    tx.vin.resize(1);
    tx.vin[0].prevout = COutPoint{Txid::FromUint256(uint256::ONE), 0};
    tx.vout.resize(1);
    tx.vout[0] = CTxOut{90000, other_kp.script_pubkey};

    const std::vector<CTxOut> spent_outputs{CTxOut{100000, kp.script_pubkey}};
    PrecomputedTransactionData txdata;
    txdata.Init(tx, std::vector<CTxOut>(spent_outputs), /*force=*/true);
    const CScriptWitness valid_wit = kp.SignInput(tx, 0, txdata, SIGHASH_ALL);

    const unsigned int flags = SCRIPT_VERIFY_P2SH | SCRIPT_VERIFY_WITNESS | SCRIPT_VERIFY_WITNESS_V2_PQ;

    auto run = [&](const CScript& scriptSig, const CScriptWitness& wit, const std::vector<CTxOut>& spent, ScriptError expected) {
        tx.vin[0].scriptSig = scriptSig;
        tx.vin[0].scriptWitness = wit;
        PrecomputedTransactionData vdata;
        vdata.Init(tx, std::vector<CTxOut>(spent), /*force=*/false);
        ScriptError err = SCRIPT_ERR_OK;
        MutableTransactionSignatureChecker checker(&tx, 0, spent[0].nValue, vdata, MissingDataBehavior::FAIL);
        BOOST_CHECK(!VerifyScript(tx.vin[0].scriptSig, spent[0].scriptPubKey, &tx.vin[0].scriptWitness, flags, checker, &err));
        BOOST_CHECK_EQUAL(err, expected);
    };

    // 1. Empty witness
    run(CScript{}, CScriptWitness{}, spent_outputs, SCRIPT_ERR_WITNESS_PROGRAM_WITNESS_EMPTY);

    // 2. Wrong stack counts (3 items, 5 items)
    {
        CScriptWitness w = valid_wit;
        w.stack.pop_back();
        run(CScript{}, w, spent_outputs, SCRIPT_ERR_WITNESS_PROGRAM_MISMATCH);

        CScriptWitness w5 = valid_wit;
        w5.stack.push_back({0x01});
        run(CScript{}, w5, spent_outputs, SCRIPT_ERR_WITNESS_PROGRAM_MISMATCH);
    }

    // 3. Non-empty scriptSig
    run(CScript{} << OP_0, valid_wit, spent_outputs, SCRIPT_ERR_WITNESS_MALLEATED);

    // 4. Forged ECDSA signature (flip 1 bit in R/S)
    {
        CScriptWitness w = valid_wit;
        w.stack[0][10] ^= 0x01;
        run(CScript{}, w, spent_outputs, SCRIPT_ERR_EVAL_FALSE);
    }

    // 5. Non-DER ECDSA signature
    {
        CScriptWitness w = valid_wit;
        w.stack[0][0] = 0x31; // invalid DER compound tag
        run(CScript{}, w, spent_outputs, SCRIPT_ERR_SIG_DER);
    }

    // 6. High-S ECDSA signature (negate S mod n -> n - S, which is > n/2)
    {
        // Construct a valid DER signature with S = n - 1 (clearly > n/2)
        // secp256k1 order n = FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141
        // n - 1             = FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364140
        std::vector<unsigned char> high_s_der{
            0x30, 0x45,
            0x02, 0x20,
            0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01,
            0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01,
            0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01,
            0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01,
            0x02, 0x21, 0x00,
            0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
            0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xfe,
            0xba, 0xae, 0xdc, 0xe6, 0xaf, 0x48, 0xa0, 0x3b,
            0xbf, 0xd2, 0x5e, 0x8c, 0xd0, 0x36, 0x41, 0x40,
            SIGHASH_ALL,
        };
        CScriptWitness w = valid_wit;
        w.stack[0] = high_s_der;
        run(CScript{}, w, spent_outputs, SCRIPT_ERR_SIG_HIGH_S);
    }

    // 7. Uncompressed ECDSA pubkey (65 bytes)
    {
        CScriptWitness w = valid_wit;
        w.stack[1].assign(65, 0x04);
        run(CScript{}, w, spent_outputs, SCRIPT_ERR_WITNESS_PUBKEYTYPE);
    }

    // 8. Forged SLH-DSA signature (1-bit flip)
    {
        CScriptWitness w = valid_wit;
        w.stack[2][1234] ^= 0x04;
        run(CScript{}, w, spent_outputs, SCRIPT_ERR_PQ_SIG);
    }

    // 9. Wrong SLH-DSA signature length
    {
        CScriptWitness w = valid_wit;
        w.stack[2].pop_back();
        run(CScript{}, w, spent_outputs, SCRIPT_ERR_PQ_SIG_SIZE);
    }

    // 10. Mismatched sighash bytes between ECDSA and SLH-DSA
    {
        CScriptWitness w = valid_wit;
        w.stack[2].back() = SIGHASH_NONE;
        run(CScript{}, w, spent_outputs, SCRIPT_ERR_PQ_SIG_HASHTYPE);
    }

    // 11. Explicit SIGHASH_DEFAULT (0x00) rejected
    {
        CScriptWitness w = valid_wit;
        w.stack[0].back() = SIGHASH_DEFAULT;
        w.stack[2].back() = SIGHASH_DEFAULT;
        run(CScript{}, w, spent_outputs, SCRIPT_ERR_PQ_SIG_HASHTYPE);
    }

    // 12. Wrong pubkey commitment (different SLH-DSA pubkey)
    {
        CScriptWitness w = valid_wit;
        w.stack[3].assign(other_kp.pq_pk.begin(), other_kp.pq_pk.end());
        run(CScript{}, w, spent_outputs, SCRIPT_ERR_WITNESS_PROGRAM_MISMATCH);
    }

    // 13. Tampered spent amount breaks sighash
    {
        std::vector<CTxOut> tampered_spent = spent_outputs;
        tampered_spent[0].nValue += 1;
        run(CScript{}, valid_wit, tampered_spent, SCRIPT_ERR_EVAL_FALSE);
    }
}

BOOST_AUTO_TEST_CASE(pq_v2_pre_activation_and_p2sh)
{
    const HybridPQKeyPair kp(0x66);
    CMutableTransaction tx;
    tx.version = 2;
    tx.vin.resize(1);
    tx.vin[0].prevout = COutPoint{Txid::FromUint256(uint256::ONE), 0};
    tx.vout.resize(1);
    tx.vout[0] = CTxOut{90000, kp.script_pubkey};

    const std::vector<CTxOut> spent{CTxOut{100000, kp.script_pubkey}};
    PrecomputedTransactionData txdata;
    txdata.Init(tx, std::vector<CTxOut>(spent), /*force=*/true);

    // Deliberately bogus witness (empty)
    CScriptWitness bogus_wit;
    bogus_wit.stack.push_back({0x42});
    tx.vin[0].scriptWitness = bogus_wit;

    MutableTransactionSignatureChecker checker(&tx, 0, spent[0].nValue, txdata, MissingDataBehavior::FAIL);
    ScriptError err = SCRIPT_ERR_OK;

    // Pre-activation mempool (STANDARD flags WITHOUT SCRIPT_VERIFY_WITNESS_V2_PQ): discouraged
    BOOST_CHECK(!VerifyScript(CScript{}, kp.script_pubkey, &bogus_wit, STANDARD_SCRIPT_VERIFY_FLAGS, checker, &err));
    BOOST_CHECK_EQUAL(err, SCRIPT_ERR_DISCOURAGE_UPGRADABLE_WITNESS_PROGRAM);

    // Pre-activation block (consensus flags WITHOUT SCRIPT_VERIFY_WITNESS_V2_PQ): soft-fork anyone-can-spend
    const unsigned int pre_block_flags = SCRIPT_VERIFY_P2SH | SCRIPT_VERIFY_WITNESS | SCRIPT_VERIFY_TAPROOT;
    BOOST_CHECK(VerifyScript(CScript{}, kp.script_pubkey, &bogus_wit, pre_block_flags, checker, &err));
    BOOST_CHECK_EQUAL(err, SCRIPT_ERR_OK);

    // P2SH-wrapped witness v2 must NOT be treated as native PQ v2 even after activation
    const CScript p2sh_spk = GetScriptForDestination(ScriptHash(kp.script_pubkey));
    const CScript p2sh_sig = CScript{} << ToByteVector(kp.script_pubkey);
    const CScriptWitness valid_wit = kp.SignInput(tx, 0, txdata, SIGHASH_ALL);
    const unsigned int post_mempool_flags = STANDARD_SCRIPT_VERIFY_FLAGS | SCRIPT_VERIFY_WITNESS_V2_PQ;
    BOOST_CHECK(!VerifyScript(p2sh_sig, p2sh_spk, &valid_wit, post_mempool_flags, checker, &err));
    BOOST_CHECK_EQUAL(err, SCRIPT_ERR_DISCOURAGE_UPGRADABLE_WITNESS_PROGRAM);
}

BOOST_AUTO_TEST_CASE(pq_v2_policy_and_sigcache)
{
    const HybridPQKeyPair kp(0x77);

    // Dust threshold for 34-byte pc1z... output at 3000 sat/kvB:
    // txout (43B) + input base (41B) + witness (8001/4 = 2000 vB) = 2084 vB -> 6252 sats
    const CTxOut pq_out{100000, kp.script_pubkey};
    BOOST_CHECK_EQUAL(GetDustThreshold(pq_out, CFeeRate{DUST_RELAY_TX_FEE}), 6252);

    // Build a spend tx and coin view to test IsWitnessStandard and SignatureCache
    CMutableTransaction fund_tx;
    fund_tx.vout.push_back(pq_out);
    CCoinsView coins_dummy;
    CCoinsViewCache coins(&coins_dummy);
    AddCoins(coins, CTransaction{fund_tx}, 1, false);

    CMutableTransaction spend_tx;
    spend_tx.version = 2;
    spend_tx.vin.resize(1);
    spend_tx.vin[0].prevout = COutPoint{fund_tx.GetHash(), 0};
    spend_tx.vout.emplace_back(90000, kp.script_pubkey);

    const std::vector<CTxOut> spent{pq_out};
    PrecomputedTransactionData txdata;
    txdata.Init(spend_tx, std::vector<CTxOut>(spent), /*force=*/true);
    const CScriptWitness valid_wit = kp.SignInput(spend_tx, 0, txdata, SIGHASH_ALL);

    // Valid 4-item witness passes IsWitnessStandard
    spend_tx.vin[0].scriptWitness = valid_wit;
    BOOST_CHECK(IsWitnessStandard(CTransaction{spend_tx}, coins));

    // Malformed witnesses fail IsWitnessStandard
    {
        CMutableTransaction bad = spend_tx;
        bad.vin[0].scriptWitness.stack.pop_back();
        BOOST_CHECK(!IsWitnessStandard(CTransaction{bad}, coins));
    }
    {
        CMutableTransaction bad = spend_tx;
        bad.vin[0].scriptWitness.stack[0].resize(74, 0x30);
        BOOST_CHECK(!IsWitnessStandard(CTransaction{bad}, coins));
    }
    {
        CMutableTransaction bad = spend_tx;
        bad.vin[0].scriptWitness.stack[2].push_back(0x00);
        BOOST_CHECK(!IsWitnessStandard(CTransaction{bad}, coins));
    }

    // Verify CachingTransactionSignatureChecker populates SignatureCache for both ECDSA & SLH-DSA
    const CTransaction const_tx{spend_tx};
    PrecomputedTransactionData cache_txdata;
    cache_txdata.Init(const_tx, std::vector<CTxOut>(spent), /*force=*/false);

    SignatureCache sigcache(DEFAULT_SIGNATURE_CACHE_BYTES);
    ScriptError serror = SCRIPT_ERR_UNKNOWN_ERROR;
    const unsigned int flags = SCRIPT_VERIFY_P2SH | SCRIPT_VERIFY_WITNESS | SCRIPT_VERIFY_WITNESS_V2_PQ;

    CachingTransactionSignatureChecker checker_store(&const_tx, 0, pq_out.nValue, /*storeIn=*/true, sigcache, cache_txdata);
    BOOST_CHECK(VerifyScript(const_tx.vin[0].scriptSig, pq_out.scriptPubKey, &const_tx.vin[0].scriptWitness, flags, checker_store, &serror));
    BOOST_CHECK_EQUAL(serror, SCRIPT_ERR_OK);

    // Check that the SLH-DSA signature entry is now cached!
    ScriptExecutionData execdata;
    uint256 sighash;
    BOOST_REQUIRE(SignatureHashWitnessV2PQ(sighash, execdata, const_tx, 0, SIGHASH_ALL, cache_txdata, MissingDataBehavior::FAIL));
    uint256 slh_entry;
    sigcache.ComputeEntrySLHDSA(
        slh_entry,
        sighash,
        Span{valid_wit.stack[2]}.first(slh_dsa::SIG_SIZE),
        valid_wit.stack[3]);
    BOOST_CHECK(sigcache.Get(slh_entry, /*erase=*/false));
}

BOOST_AUTO_TEST_CASE(pq_v2_descriptor_and_signing)
{
    // 1. HKDF-SHA256 seed derivation determinism & domain separation
    std::array<uint8_t, 32> ikm_a{};
    ikm_a.fill(0x3a);
    std::array<uint8_t, 32> ikm_b{};
    ikm_b.fill(0x3b);
    const std::string info1 = "PCoin/SLH-DSA-128s/v2/seed";
    const std::string info2 = "PCoin/SLH-DSA-128s/v2/other";

    slh_dsa::Seed seed1{}, seed1_repeat{}, seed2{}, seed3{};
    slh_dsa::DeriveSeedFromKey(ikm_a, MakeUCharSpan(info1), seed1);
    slh_dsa::DeriveSeedFromKey(ikm_a, MakeUCharSpan(info1), seed1_repeat);
    slh_dsa::DeriveSeedFromKey(ikm_b, MakeUCharSpan(info1), seed2);
    slh_dsa::DeriveSeedFromKey(ikm_a, MakeUCharSpan(info2), seed3);
    BOOST_CHECK(seed1 == seed1_repeat);
    BOOST_CHECK(seed1 != seed2);
    BOOST_CHECK(seed1 != seed3);

    // 2. Parse 2-key HD pqv2(...) descriptor with independent hardened branches (860h and 861h)
    SelectParams(ChainType::REGTEST);
    CExtKey master;
    master.SetSeed(MakeByteSpan(ikm_a));
    const std::string xprv = EncodeExtKey(master);
    const std::string desc_str = "pqv2(" + xprv + "/860h/1h/0h/0/*," + xprv + "/861h/1h/0h/0h/*h)";

    FlatSigningProvider parse_keys;
    std::string error;
    auto descs = Parse(desc_str, parse_keys, error, /*require_checksum=*/false);
    BOOST_REQUIRE_MESSAGE(!descs.empty(), error);
    const Descriptor& desc = *descs.at(0);

    BOOST_CHECK(desc.IsRange());
    BOOST_CHECK(desc.IsSolvable());
    BOOST_CHECK(desc.IsSingleType());
    BOOST_CHECK(desc.GetOutputType() == OutputType::PQ_V2);
    BOOST_CHECK_EQUAL(desc.ScriptSize().value(), 34);
    BOOST_CHECK_EQUAL(desc.MaxSatisfactionElems().value(), 4);
    BOOST_CHECK_EQUAL(desc.MaxSatisfactionWeight(/*use_max_sig=*/false).value(), 8000);
    BOOST_CHECK_EQUAL(desc.MaxSatisfactionWeight(/*use_max_sig=*/true).value(), 8001);

    // 3. Expand index 0 with private keys, populate DescriptorCache, then verify ExpandFromCache
    //    works with ZERO private keys (locked-wallet / reload path)
    DescriptorCache cache;
    std::vector<CScript> spks;
    FlatSigningProvider pub_out;
    BOOST_REQUIRE(desc.Expand(0, parse_keys, spks, pub_out, &cache));
    BOOST_REQUIRE_EQUAL(spks.size(), 1U);

    std::vector<CScript> cached_spks;
    FlatSigningProvider cached_pub_out;
    BOOST_REQUIRE(desc.ExpandFromCache(0, cache, cached_spks, cached_pub_out));
    BOOST_CHECK(cached_spks == spks);
    BOOST_CHECK_EQUAL(cached_pub_out.pq_pubkeys.size(), 1U);
    BOOST_CHECK(cached_pub_out.pq_keys.empty());

    // 4. InferDescriptor yields static watch-only pqv2(ecdsa_pk,<64-hex-pq-pk>) descriptor that round-trips
    auto inferred = InferDescriptor(spks[0], cached_pub_out);
    BOOST_REQUIRE(inferred != nullptr);
    BOOST_CHECK(inferred->GetOutputType() == OutputType::PQ_V2);
    const std::string watch_str = inferred->ToString();
    BOOST_CHECK(watch_str.starts_with("pqv2("));

    FlatSigningProvider watch_parse_keys;
    auto watch_descs = Parse(watch_str, watch_parse_keys, error, /*require_checksum=*/true);
    BOOST_REQUIRE_MESSAGE(!watch_descs.empty(), error);
    std::vector<CScript> watch_spks;
    FlatSigningProvider watch_out;
    BOOST_REQUIRE(watch_descs.at(0)->Expand(0, DUMMY_SIGNING_PROVIDER, watch_spks, watch_out));
    BOOST_CHECK(watch_spks == spks);

    // 5. ExpandPrivate + ProduceSignature (dummy & real) + SignTransaction
    FlatSigningProvider priv_out = cached_pub_out;
    desc.ExpandPrivate(0, parse_keys, priv_out);
    BOOST_CHECK_EQUAL(priv_out.pq_keys.size(), 1U);

    // Dummy maximum signing succeeds (for fee estimation)
    SignatureData dummy_sig;
    BOOST_CHECK(ProduceSignature(cached_pub_out, DUMMY_MAXIMUM_SIGNATURE_CREATOR, spks[0], dummy_sig));
    BOOST_CHECK(dummy_sig.complete);
    BOOST_CHECK_EQUAL(dummy_sig.scriptWitness.stack.size(), 4U);
    BOOST_CHECK_EQUAL(dummy_sig.scriptWitness.stack[2].size(), slh_dsa::SIG_SIZE + 1);

    // Real SignTransaction signs and passes full consensus verification
    CMutableTransaction mtx;
    mtx.version = 2;
    mtx.vin.resize(1);
    mtx.vin[0].prevout = COutPoint{Txid::FromUint256(uint256::ONE), 0};
    mtx.vout.emplace_back(90000, spks[0]);

    std::map<COutPoint, Coin> coins;
    coins.emplace(mtx.vin[0].prevout, Coin{CTxOut{100000, spks[0]}, 1, false});
    std::map<int, bilingual_str> input_errors;
    BOOST_CHECK(SignTransaction(mtx, &priv_out, coins, SIGHASH_ALL, input_errors));
    BOOST_CHECK(input_errors.empty());
    BOOST_CHECK_EQUAL(mtx.vin[0].scriptWitness.stack.size(), 4U);

    // Double-check produced witness directly against consensus VerifyScript
    PrecomputedTransactionData vdata;
    vdata.Init(mtx, std::vector<CTxOut>{CTxOut{100000, spks[0]}}, /*force=*/false);
    ScriptError serror = SCRIPT_ERR_UNKNOWN_ERROR;
    MutableTransactionSignatureChecker checker(&mtx, 0, 100000, vdata, MissingDataBehavior::FAIL);
    BOOST_CHECK(VerifyScript(mtx.vin[0].scriptSig, spks[0], &mtx.vin[0].scriptWitness,
                             STANDARD_SCRIPT_VERIFY_FLAGS | SCRIPT_VERIFY_WITNESS_V2_PQ, checker, &serror));
    BOOST_CHECK_EQUAL(serror, SCRIPT_ERR_OK);

    SelectParams(ChainType::MAIN);
}

BOOST_AUTO_TEST_SUITE_END()
