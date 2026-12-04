// Copyright (c) 2026 The PCoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

#include <crypto/sha256.h>
#include <crypto/slh_dsa.h>
#include <test/util/setup_common.h>
#include <util/strencodings.h>

#include <boost/test/unit_test.hpp>

#include <algorithm>
#include <cstdint>
#include <string>
#include <vector>

namespace {

template <size_t N>
std::array<uint8_t, N> ParseFixedHex(const std::string& hex)
{
    auto bytes = ParseHex(hex);
    BOOST_REQUIRE_EQUAL(bytes.size(), N);
    std::array<uint8_t, N> out{};
    std::copy(bytes.begin(), bytes.end(), out.begin());
    return out;
}

std::string Sha256Hex(Span<const uint8_t> data)
{
    uint8_t digest[CSHA256::OUTPUT_SIZE];
    CSHA256().Write(data.data(), data.size()).Finalize(digest);
    return HexStr(digest);
}

} // namespace

BOOST_FIXTURE_TEST_SUITE(slh_dsa_tests, BasicTestingSetup)

// Official NIST ACVP FIPS 205 SLH-DSA-keyGen-FIPS205 (SLH-DSA-SHA2-128s, tcId=1)
BOOST_AUTO_TEST_CASE(slh_dsa_nist_acvp_keygen)
{
    const auto seed = ParseFixedHex<slh_dsa::SEED_SIZE>(
        "1010a04fbdbbe331ef54e52b4e58bcb0"
        "0a7334ac5998af386cd155d989d6246c"
        "50db57e8f03f02b7c670e4611f07c8cf");
    const auto expected_pk = ParseFixedHex<slh_dsa::PK_SIZE>(
        "50db57e8f03f02b7c670e4611f07c8cf"
        "3c91e93cd3e8586312337465d64b2056");
    const auto expected_sk = ParseFixedHex<slh_dsa::SK_SIZE>(
        "1010a04fbdbbe331ef54e52b4e58bcb0"
        "0a7334ac5998af386cd155d989d6246c"
        "50db57e8f03f02b7c670e4611f07c8cf"
        "3c91e93cd3e8586312337465d64b2056");

    slh_dsa::PublicKey pk{};
    slh_dsa::SecretKey sk{};
    slh_dsa::KeyGenFromSeed(seed, pk, sk);

    BOOST_CHECK(pk == expected_pk);
    BOOST_CHECK(sk == expected_sk);
}

// Official NIST ACVP FIPS 205 SLH-DSA-sigGen-FIPS205 (SLH-DSA-SHA2-128s, internal deterministic, tcId=271)
BOOST_AUTO_TEST_CASE(slh_dsa_nist_acvp_siggen_internal)
{
    const auto sk = ParseFixedHex<slh_dsa::SK_SIZE>(
        "aaef69f9251caf0e46af9fe02980b517"
        "73bb68a149c9e387e20f94313784ace6"
        "e9c46d9a2af2e8f6378f9c3c66373768"
        "2aaf2900814f1812761a8c42900455a9");
    const auto pk = ParseFixedHex<slh_dsa::PK_SIZE>(
        "e9c46d9a2af2e8f6378f9c3c66373768"
        "2aaf2900814f1812761a8c42900455a9");
    const auto msg = ParseHex("a0");

    slh_dsa::Signature sig{};
    BOOST_REQUIRE(slh_dsa::SignInternal(msg, sk, {}, sig));
    BOOST_CHECK_EQUAL(Sha256Hex(sig), "4bcb5e349a6ebe94208a76f7b5fb14621e0e7223176696b92095d451e9f36837");

    BOOST_CHECK(slh_dsa::VerifyInternal(msg, sig, pk));

    // Tampered message must fail
    auto bad_msg = msg;
    bad_msg[0] ^= 0x01;
    BOOST_CHECK(!slh_dsa::VerifyInternal(bad_msg, sig, pk));

    // Single-bit flip in signature must fail
    auto bad_sig = sig;
    bad_sig[slh_dsa::SIG_SIZE / 2] ^= 0x80;
    BOOST_CHECK(!slh_dsa::VerifyInternal(msg, bad_sig, pk));
}

// Official NIST ACVP FIPS 205 SLH-DSA-sigGen-FIPS205 (SLH-DSA-SHA2-128s, external pure det tcId=160 & hedged tcId=474)
BOOST_AUTO_TEST_CASE(slh_dsa_nist_acvp_siggen_external)
{
    // Deterministic pure external with 67-byte context (tcId=160)
    {
        const auto sk = ParseFixedHex<slh_dsa::SK_SIZE>(
            "ca58593f2303fb6eaf4784ab999f13da"
            "13a87cae95364fb9a5d11bcfb9967396"
            "d4e33a6b717c95b9248fba2ecdda072e"
            "e8640389b0c5cc723bd07642f59f6357");
        const auto pk = ParseFixedHex<slh_dsa::PK_SIZE>(
            "d4e33a6b717c95b9248fba2ecdda072e"
            "e8640389b0c5cc723bd07642f59f6357");
        const auto msg = ParseHex("e7");
        const auto ctx = ParseHex(
            "ebee60c0e22046d478968a115c54ab447b1d8a9407d634da348b1b8659272d15"
            "02ae626c7f3a609e3a0072e3db9b8a7f38f5f053f200b14e5bdffa42bf80d4eb"
            "7a66ac");

        slh_dsa::Signature sig{};
        BOOST_REQUIRE(slh_dsa::Sign(msg, ctx, sk, {}, sig));
        BOOST_CHECK_EQUAL(Sha256Hex(sig), "174d85454652fac6a43517dbc38012de37acf14ff603291ba754d46c4a0cc83a");
        BOOST_CHECK(slh_dsa::Verify(msg, ctx, sig, pk));

        // Wrong context must fail
        auto wrong_ctx = ctx;
        wrong_ctx[0] ^= 0x01;
        BOOST_CHECK(!slh_dsa::Verify(msg, wrong_ctx, sig, pk));
        BOOST_CHECK(!slh_dsa::Verify(msg, {}, sig, pk));
    }

    // Hedged pure external with 53-byte context and 16-byte additionalRandomness (tcId=474)
    {
        const auto sk = ParseFixedHex<slh_dsa::SK_SIZE>(
            "4085aa627900b840e149131467ee210a"
            "349db60ad221a61d8f30c278b6219822"
            "a7c2591c9210fdff46aef06a5e85c67c"
            "37e9650533d3d5031144007de6e0661d");
        const auto pk = ParseFixedHex<slh_dsa::PK_SIZE>(
            "a7c2591c9210fdff46aef06a5e85c67c"
            "37e9650533d3d5031144007de6e0661d");
        const auto msg = ParseHex("0b");
        const auto ctx = ParseHex(
            "265c4f768725885441a70c6e3de2d2cb18e56ac77ae4c4739eb27bb6dae931d5"
            "26249bfccc1b89d776f16d495ef047e3a96884d19f");
        const auto addrnd = ParseHex("6caf778985eb529567f28e9aa0c9e482");

        slh_dsa::Signature sig{};
        BOOST_REQUIRE(slh_dsa::Sign(msg, ctx, sk, addrnd, sig));
        BOOST_CHECK_EQUAL(Sha256Hex(sig), "a4907ba3b95b01ad46170e4810fa4928afe8b4098fce595dc63c7d509594a5a7");
        BOOST_CHECK(slh_dsa::Verify(msg, ctx, sig, pk));

        // Invalid API boundary inputs must be rejected cleanly
        const std::vector<uint8_t> oversize_ctx(slh_dsa::MAX_CTX_SIZE + 1, 0x42);
        BOOST_CHECK(!slh_dsa::Sign(msg, oversize_ctx, sk, {}, sig));
        BOOST_CHECK(!slh_dsa::Verify(msg, oversize_ctx, sig, pk));

        const std::vector<uint8_t> bad_rand(15, 0x11);
        BOOST_CHECK(!slh_dsa::Sign(msg, ctx, sk, bad_rand, sig));

        BOOST_CHECK(!slh_dsa::Verify(msg, ctx, Span{sig}.first(slh_dsa::SIG_SIZE - 1), pk));
        BOOST_CHECK(!slh_dsa::Verify(msg, ctx, sig, Span{pk}.first(slh_dsa::PK_SIZE - 1)));
    }
}

BOOST_AUTO_TEST_SUITE_END()
