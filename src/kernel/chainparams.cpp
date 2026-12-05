// Copyright (c) 2010 Satoshi Nakamoto
// Copyright (c) 2009-2021 The Bitcoin Core developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

#include <kernel/chainparams.h>

#include <chain.h> // LWMA_MAX_FUTURE_BLOCK_TIME
#include <chainparamsseeds.h>
#include <consensus/amount.h>
#include <consensus/merkle.h>
#include <consensus/params.h>
#include <hash.h>
#include <kernel/messagestartchars.h>
#include <logging.h>
#include <primitives/block.h>
#include <primitives/transaction.h>
#include <script/interpreter.h>
#include <script/script.h>
#include <uint256.h>
#include <util/chaintype.h>
#include <util/strencodings.h>

#include <algorithm>
#include <cassert>
#include <cstdint>
#include <cstring>
#include <type_traits>

using namespace util::hex_literals;

// Workaround MSVC bug triggering C7595 when calling consteval constructors in
// initializer lists.
// A fix may be on the way:
// https://developercommunity.visualstudio.com/t/consteval-conversion-function-fails/1579014
#if defined(_MSC_VER)
auto consteval_ctor(auto&& input) { return input; }
#else
#define consteval_ctor(input) (input)
#endif

static CBlock CreateGenesisBlock(const char* pszTimestamp, const CScript& genesisOutputScript, uint32_t nTime, uint32_t nNonce, uint32_t nBits, int32_t nVersion, const CAmount& genesisReward)
{
    CMutableTransaction txNew;
    txNew.version = 1;
    txNew.vin.resize(1);
    txNew.vout.resize(1);
    txNew.vin[0].scriptSig = CScript() << 486604799 << CScriptNum(4) << std::vector<unsigned char>((const unsigned char*)pszTimestamp, (const unsigned char*)pszTimestamp + strlen(pszTimestamp));
    txNew.vout[0].nValue = genesisReward;
    txNew.vout[0].scriptPubKey = genesisOutputScript;

    CBlock genesis;
    genesis.nTime    = nTime;
    genesis.nBits    = nBits;
    genesis.nNonce   = nNonce;
    genesis.nVersion = nVersion;
    genesis.vtx.push_back(MakeTransactionRef(std::move(txNew)));
    genesis.hashPrevBlock.SetNull();
    genesis.hashMerkleRoot = BlockMerkleRoot(genesis);
    return genesis;
}

/**
 * Build the genesis block. Note that the output of its generation
 * transaction cannot be spent since it did not originally exist in the
 * database.
 *
 * CBlock(hash=a95d51f0cbf25c, ver=1, hashPrevBlock=00000000000000, hashMerkleRoot=a7cf99, nTime=1785600628, nBits=1f0fffff, nNonce=3321, vtx=1)
 *   CTransaction(hash=a7cf99, ver=1, vin.size=1, vout.size=1, nLockTime=0)
 *     CTxIn(COutPoint(000000, -1), coinbase 04ffff001d01042e50436f696e2030312f4175672f3230323620616e20696e646570656e64656e7420636861696e20697320626f726e)
 *     CTxOut(nValue=50.00000000, scriptPubKey=0x5F1DF16B2B704C8A578D0B)
 *   vMerkleTree: a7cf99
 */
static CBlock CreateGenesisBlock(uint32_t nTime, uint32_t nNonce, uint32_t nBits, int32_t nVersion, const CAmount& genesisReward)
{
    const char* pszTimestamp = "PCoin 01/Aug/2026 an independent chain is born";
    const CScript genesisOutputScript = CScript() << "04678afdb0fe5548271967f1a67130b7105cd6a828e03909a67962e0ea1f61deb649f6bc3f4cef38c4f35504e51ec112de5c384df7ba0b8d578a4c702b6bf11d5f"_hex << OP_CHECKSIG;
    return CreateGenesisBlock(pszTimestamp, genesisOutputScript, nTime, nNonce, nBits, nVersion, genesisReward);
}

/**
 * Main network on which people trade goods and services.
 */
class CMainParams : public CChainParams {
public:
    CMainParams() {
        m_chain_type = ChainType::MAIN;
        consensus.signet_blocks = false;
        consensus.signet_challenge.clear();
        consensus.nSubsidyHalvingInterval = 210000;
        consensus.BIP34Height = 1;
        consensus.BIP34Hash = uint256{};
        consensus.BIP65Height = 1;
        consensus.BIP66Height = 1;
        consensus.CSVHeight = 1;
        consensus.SegwitHeight = 1;
        consensus.MinBIP9WarningHeight = 0;
        consensus.powLimit = uint256{"000fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"};
        consensus.nPowTargetTimespan = 14 * 24 * 60 * 60; // two weeks
        consensus.nPowTargetSpacing = 10 * 60;
        consensus.fPowAllowMinDifficultyBlocks = false;
        consensus.enforce_BIP94 = false;
        consensus.fPowNoRetargeting = false;
        consensus.nRuleChangeActivationThreshold = 1815; // 90% of 2016
        consensus.nMinerConfirmationWindow = 2016; // nPowTargetTimespan / nPowTargetSpacing
        // PCoin: LWMA difficulty adjustment (hard fork).
        //
        // Height chosen against the live tip at height 2048 (time 1785748754),
        // measured pace 1317 s/block == 65.6 blocks/day, giving ~11 days of
        // rollout margin. Constraints, all satisfied:
        //   * >= tip + 300, so a slow rollout cannot miss it.
        //   * <= 3800: must land before height 4032, the next legacy retarget,
        //     which overflows again and moves difficulty the WRONG way (at the
        //     current pace it would make the chain ~1.3% harder rather than
        //     ~2.2x easier), i.e. a death spiral with an accelerator.
        //   * >= 2016 + nLwmaAveragingWindow + 1 == 2077, so the first LWMA
        //     window never straddles the height-2016 target discontinuity and
        //     mixes 1f0fffff targets with 1e0b7c33 ones.
        // Expect a one-off ~2x difficulty DROP at this height; that is correct
        // behaviour (the chain is currently running ~2.2x slower than target).
        consensus.lwmaHeight = 2800;
        // PCoin: SegWit v2 hybrid post-quantum soft fork (ECDSA + NIST FIPS 205
        // SLH-DSA-SHA2-128s, Bech32m pc1z…). Scheduled at height 24000 (~30 days
        // from height 19603) so nodes, pools, and app-store wallets have ample
        // upgrade lead time. Strict backwards-compatible soft fork: old miners
        // and legacy pc1q… wallets continue working without interruption.
        consensus.pqWitnessV2Height = 24000;
        // N trades recovery speed against difficulty noise, and it is baked into
        // consensus -- it cannot be retuned without another fork, so it is
        // chosen deliberately rather than inherited. Measured on the integer
        // algorithm (contrib/lwma/lwma_ref.py), recovery from a 99% hashrate
        // loss versus the stationary spread of log2(target) at constant
        // hashrate:
        //
        //     N=30  21 blk / 2.4 d   stdev 0.272
        //     N=45  30 blk / 3.3 d   stdev 0.218
        //     N=60  40 blk / 4.3 d   stdev 0.185   <-- chosen
        //     N=90  59 blk / 6.1 d   stdev 0.148
        //
        // 60 takes the middle: a 7-miner network cannot afford ~0.27 stdev of
        // difficulty noise (it makes every honest miner's revenue lumpy and
        // amplifies the timestamp effects bounded in pow.cpp, whose residual
        // scales as 1/(N+1)), and 4.3 days to absorb a 99% loss is acceptable
        // against the legacy rule's 1602 days.
        //
        // NOTE, because it bounds every recovery claim above: the live chain's
        // difficulty (0x1e0b7c33) sits only 356.6x above powLimit. A hashrate
        // loss larger than that cannot be absorbed by ANY difficulty algorithm
        // -- the target floors at powLimit and spacing settles at
        // 600 * loss/356.6 seconds. That is a liveness floor, not a spiral
        // (blocks keep coming, just slower), but it means "99.9% of hashrate
        // leaves" ends at ~28 min blocks permanently rather than recovering.
        consensus.nLwmaAveragingWindow = 60;
        consensus.nLwmaMaxSolvetime = 12 * consensus.nPowTargetSpacing; // 7200
        consensus.nLwmaMaxFutureBlockTime = LWMA_MAX_FUTURE_BLOCK_TIME;  // 900
        consensus.vDeployments[Consensus::DEPLOYMENT_TESTDUMMY].bit = 28;
        consensus.vDeployments[Consensus::DEPLOYMENT_TESTDUMMY].nStartTime = Consensus::BIP9Deployment::NEVER_ACTIVE;
        consensus.vDeployments[Consensus::DEPLOYMENT_TESTDUMMY].nTimeout = Consensus::BIP9Deployment::NO_TIMEOUT;
        consensus.vDeployments[Consensus::DEPLOYMENT_TESTDUMMY].min_activation_height = 0; // No activation delay

        // Deployment of Taproot (BIPs 340-342)
        consensus.vDeployments[Consensus::DEPLOYMENT_TAPROOT].bit = 2;
        consensus.vDeployments[Consensus::DEPLOYMENT_TAPROOT].nStartTime = Consensus::BIP9Deployment::ALWAYS_ACTIVE;
        consensus.vDeployments[Consensus::DEPLOYMENT_TAPROOT].nTimeout = Consensus::BIP9Deployment::NO_TIMEOUT;
        consensus.vDeployments[Consensus::DEPLOYMENT_TAPROOT].min_activation_height = 0; // No activation delay

        consensus.nMinimumChainWork = uint256{};
        consensus.defaultAssumeValid = uint256{};

        // The first LWMA window must lie entirely above the height-2016
        // legacy retarget, or it would average targets differing by 356x.
        assert(consensus.lwmaHeight > 2016 + consensus.nLwmaAveragingWindow);

        // PermittedDifficultyTransition() cannot bound an LWMA transition (that
        // needs the whole N-block window, which headerssync.cpp does not have),
        // so it returns true unconditionally above lwmaHeight. That is only
        // safe while the low-work headers pre-sync path stays disabled, i.e.
        // while nMinimumChainWork is zero. Setting nMinimumChainWork without
        // first giving PermittedDifficultyTransition a bound it can actually
        // evaluate would let a peer feed unbounded cheap headers above the
        // activation height. Fail loudly at startup rather than silently.
        assert(consensus.nMinimumChainWork == uint256{});

        /**
         * The message start string is designed to be unlikely to occur in normal data.
         * The characters are rarely used upper ASCII, not valid as UTF-8, and produce
         * a large 32-bit integer with any alignment.
         */
        pchMessageStart[0] = 0xcf;
        pchMessageStart[1] = 0xa2;
        pchMessageStart[2] = 0xd1;
        pchMessageStart[3] = 0xb8;
        nDefaultPort = 9444;
        nPruneAfterHeight = 100000;
        m_assumed_blockchain_size = 1;
        m_assumed_chain_state_size = 1;

        genesis = CreateGenesisBlock(1785600628, 3321, 0x1f0fffff, 1, 50 * COIN);
        consensus.hashGenesisBlock = genesis.GetHash();
        assert(consensus.hashGenesisBlock == uint256{"a95d51f0cbf25cad10c35961c6189356525d079835f02e83e2395f382fbe264a"});
        assert(genesis.hashMerkleRoot == uint256{"a7cf99f4692673756afae432320aaa2fcc3a50638b50962bcf12d37b3a56171f"});

        vSeeds.emplace_back("seed.pc.am."); // PCoin's initial seed; more community-run seeds should be added over time
        // Crawler-backed seed (contrib/dnsseed), served by two of our boxes since
        // 2026-09-19. Core asks x9.<seed> first, and x9.seed.pc.am has always been
        // NXDOMAIN -- so until this line every node bootstrapped through the slow
        // ADDR_FETCH fallback. This zone answers the x-subdomains with nodes it has
        // itself handshaked with, ours or anyone's. Not consensus: peer discovery only.
        vSeeds.emplace_back("dnsseed.pc.am.");

        base58Prefixes[PUBKEY_ADDRESS] = std::vector<unsigned char>(1,55);
        base58Prefixes[SCRIPT_ADDRESS] = std::vector<unsigned char>(1,56);
        base58Prefixes[SECRET_KEY] =     std::vector<unsigned char>(1,183);
        base58Prefixes[EXT_PUBLIC_KEY] = {0x04, 0x88, 0xB2, 0x1E};
        base58Prefixes[EXT_SECRET_KEY] = {0x04, 0x88, 0xAD, 0xE4};

        bech32_hrp = "pc";

        // Fallback peers for when DNS seeding yields nothing: seed.pc.am is
        // down, DNS is filtered, or the node was started with -dnsseed=0.
        // Without these, that one DNS name is a single point of failure for
        // joining the network at all. Format, provenance and the rule for
        // adding more are documented in chainparamsseeds.h.
        vFixedSeeds = std::vector<uint8_t>(std::begin(chainparams_seed_main), std::end(chainparams_seed_main));

        fDefaultConsistencyChecks = false;
        m_is_mockable_chain = false;

        // Buried mainnet checkpoints at 500-block intervals plus the exact
        // 1,999-header continuation boundaries (GetLocator(pindexLast->pprev))
        // through 19,500. Cross-verified across independent mainnet nodes.
        // Used to reject historical forks and to skip redundant RandomX PoW
        // hashing on ancestor headers cryptographically chained to a checkpoint
        // (every block's Merkle root, transactions, and UTXOs are still fully
        // verified locally; pure P2P, zero central servers; disable with
        // -checkpoints=0).
        checkpointData = {
            {
                {  500, uint256{"27844214168b29c3579fec7c88b5e79993d916232dc558c574a4b89012780ebb"}},
                { 1000, uint256{"abc84a583b8a8803938fedaab5140f9ddefdeae736c1fc9754d80c9dae438b95"}},
                { 1500, uint256{"0456b7f849b6cf3cb0549f05af35d891c6494080fc0805d67b4fcc71cef64df4"}},
                { 2000, uint256{"1aef8ed925edebf7784f3110cd832289628ed07f08079693a2485f73174a54fd"}},
                { 2500, uint256{"565f1dad2b268659f91ccf6ba5716885a453b9610e95846e27a655a3e55f014e"}},
                { 3000, uint256{"1859fc3e3505909f804a20a3e7c6becae4c06778d2ce43a2378ceb8d72570480"}},
                { 3500, uint256{"e4282215bc3734eb756db445cc719f1ec2d0c9198b01a23c795a9f4f0cb070e0"}},
                { 3999, uint256{"457471e622a1b5785e8a8da62d89c405d0d33d23ac0f4c4689abf9138748df7b"}},
                { 4000, uint256{"e0b2dbf20763319b2f87f2a57d741ab121c6a3568c035e5637dd8456111a6db8"}},
                { 4500, uint256{"2802fa28f0ebeae4066c56660f774096c0ef23547a29624d61ca808429b5627a"}},
                { 5000, uint256{"3858a043e8909ecc6aa5423ea90db3ae3227383d690441854843a67a897dcd87"}},
                { 5500, uint256{"5d23b877d0bc30c44f5b216e931d33adc5ce0ba17c4cbaae19c2833e9d3ce631"}},
                { 5998, uint256{"6dd708195951873e6bf52fa618918631d804c06351a34d1ed67ef92c195d1005"}},
                { 5999, uint256{"4b209983968c5d64c5b04f045f6f8ed2ef6a42df3afa2f1dc9e325f41d1a1077"}},
                { 6000, uint256{"7f7d2544b691c572b24f1016fcc015e3a23a8ba6576c210c5837dca9187644c1"}},
                { 6500, uint256{"268330e60b217536cfdc3d757502a3c153d55cfe4f308b8b44c15f28f7b7f241"}},
                { 7000, uint256{"06fb5abd62a4bf4934a818611fd30dcf53ac54a590b49a43f295415cca09f394"}},
                { 7500, uint256{"46bd489b8b3f9eca80d7fb62b7046a2ce7828195b1513e4eb5c0840b9e4226ee"}},
                { 7997, uint256{"7b0ca7044f339639cf9d34122b3d6f0e9cdbd1756a7b28237c6200ca27444608"}},
                { 7998, uint256{"2ed7a5f8b5d02ef9b58e277c356c3fe33ecb2a09b9882108f347a0e0142d4c52"}},
                { 8000, uint256{"994086a55bd9ea0bb19388a4a6674a84b9eb1f25bbe0a45e9761951c1013a547"}},
                { 8500, uint256{"1011657fd246c746c9317aa9e5821363e9e34dea96d6f2ae8f49b77224670a1f"}},
                { 9000, uint256{"3d49e1d6c8ce66a99d817b410bc0aa81a5b9a52a36e890502929ed3d1ba3b701"}},
                { 9500, uint256{"80f95deea7700ba682d6a6d71a68668c05cdb4a7572a4a718564555af9badb75"}},
                { 9996, uint256{"a78336e435fd500d6275837cf1b6fb356d6528cdec92130e822158fb3b183695"}},
                { 9997, uint256{"7dd365979bdf917851e4100c52e5a3923a0c8bed85aaa16f3f17f4f11d2098fa"}},
                {10000, uint256{"4edb1c3b14bdaa0cf3a333af44a462e2117f74cf6e469d5b89b4df0caca1b37f"}},
                {10500, uint256{"afeea0eb32509421599275eceb7faa2aee7eb87815f0aa118525fa66013ae152"}},
                {11000, uint256{"53b440c3c7ebd6a4cd10675a89592e6f015415405399f610568253c420823720"}},
                {11500, uint256{"a202c4aa42cf7f927205c94036de094e4b27f1d3720181e1d3d0b7f061a4f6bc"}},
                {11995, uint256{"77d0f616a9f454a72c48e1f225ef2abd3fb6227c030a00c69af2ffcc8b2abd8f"}},
                {11996, uint256{"8671599385dc0780aa7e0fdfb691f9c5807f50db4a8a51416828701b2411c784"}},
                {12000, uint256{"f53bef1a80623c511d8d25dfeddd9691eba3074eb8488160b185f3a3776958de"}},
                {12500, uint256{"a98992ff3d3ccaebd73634a81ee5ec25e64b42e890604e0e13ed65fe637feca7"}},
                {13000, uint256{"efae5fb0f2888374c5c29f2fc3004b4249b1ec37807167737fcd33f0d73a8471"}},
                {13500, uint256{"89adc91c752a71d705574364cec80e93679c33c01000adae6618750b37f28293"}},
                {13994, uint256{"2cf7059e95a4b904d734e47defe9dc971c697c2b40bb0629cd710f441e14c470"}},
                {13995, uint256{"6da1dce238029e2e74b28176d60bec8ac2dd391e8c5c971118f801c5854bf684"}},
                {14000, uint256{"9c611ad78fe0a168c98d9ff6e1e888acae99ca540e91963528f952bac11900ec"}},
                {14500, uint256{"b30e8637758882fecb594c535b9e13bf3ecfcc4b6f16ce69f344a7b11f179a9b"}},
                {15000, uint256{"c85b954240eeeb9f890f80e9c66029aa1def8d93ce36c311fbafb6a994b80a4d"}},
                {15500, uint256{"24d1ede81b16ca91607d73971dd9753c62ed7241e1eede7e730afb3102c3ae38"}},
                {15993, uint256{"3d778fb71acbf7666e6e2a70eeebf05d0ae7889bb4d1e7e0b8fc9b48f068b3d3"}},
                {15994, uint256{"e4ec0f1223eb5bfe26d71c10d2e1724a3baf77d512e66b72bb617de598700366"}},
                {16000, uint256{"ec87b6530083909ab204ed948e80543fc0aae6694481049ff28e76a2be6f24df"}},
                {16500, uint256{"f82432906ac6aff79b35072d7db8c09e73ee4ef645d616151acd012990496b05"}},
                {17000, uint256{"93259f4fa9c72a12951fed59f3f1af88a9b4ad860de3409f689efa6ace76178e"}},
                {17500, uint256{"df868f12cfcafbe613fa123321e7233f8f1a0281dda1eacf88c4209e02496648"}},
                {17992, uint256{"2d994811abbfc942e35366e2139aa5ecf6a08829fe20bf4869d8ce4b749ace05"}},
                {17993, uint256{"3c26ae09264f1e5b916c66c63a430624dfecb7f3dd99ab88bcc048e77c398056"}},
                {18000, uint256{"1da877cf07e537f88e61c5730f7ad5715b1e62fdf1b7a7786f912de4b04b17f4"}},
                {18500, uint256{"b624a93f4666c7e14d6400d83540f5f149c51d92ac20d3644d9c589f3cf3e3f8"}},
                {19000, uint256{"4990d1e8327bf74e75b73bf4d4817b74c30c9ba79b4cb8b5a4fb85c1527fe561"}},
                {19500, uint256{"dd6a2cdaa8bcea7373a4afd7f148f9bdda72f7156932b5618bdb50f6f9314256"}},
            }
        };

        m_assumeutxo_data = {};

        chainTxData = ChainTxData{
            .nTime    = 0,
            .tx_count = 0,
            .dTxRate  = 0,
        };
    }
};

/**
 * Testnet (v3): public test network which is reset from time to time.
 */
class CTestNetParams : public CChainParams {
public:
    CTestNetParams() {
        m_chain_type = ChainType::TESTNET;
        consensus.signet_blocks = false;
        consensus.signet_challenge.clear();
        consensus.nSubsidyHalvingInterval = 210000;
        consensus.BIP34Height = 1;
        consensus.BIP34Hash = uint256{};
        consensus.BIP65Height = 1;
        consensus.BIP66Height = 1;
        consensus.CSVHeight = 1;
        consensus.SegwitHeight = 1;
        consensus.MinBIP9WarningHeight = 0;
        consensus.powLimit = uint256{"000fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"};
        consensus.nPowTargetTimespan = 14 * 24 * 60 * 60; // two weeks
        consensus.nPowTargetSpacing = 10 * 60;
        // PCoin: must be false wherever LWMA is active. A min-difficulty block
        // injects a powLimit target into the averaging window, which would
        // collapse difficulty for the next N blocks. LWMA makes the escape
        // hatch redundant anyway, since it retargets downwards every block.
        consensus.fPowAllowMinDifficultyBlocks = false;
        consensus.enforce_BIP94 = false;
        consensus.fPowNoRetargeting = false;
        consensus.nRuleChangeActivationThreshold = 1512; // 75% for testchains
        consensus.nMinerConfirmationWindow = 2016; // nPowTargetTimespan / nPowTargetSpacing
        // PCoin: LWMA from the start of the chain. The short-history guard in
        // LwmaGetNextWorkRequired() mines blocks 1..N-1 at powLimit.
        consensus.lwmaHeight = 1;
        consensus.nLwmaAveragingWindow = 60;
        consensus.nLwmaMaxSolvetime = 12 * consensus.nPowTargetSpacing;
        consensus.nLwmaMaxFutureBlockTime = LWMA_MAX_FUTURE_BLOCK_TIME;
        // PCoin: SegWit v2 post-quantum hybrid (ECDSA + SLH-DSA-SHA2-128s) active
        // from block 1 on testnet3/testnet4/signet for full ecosystem rehearsal.
        consensus.pqWitnessV2Height = 1;
        consensus.vDeployments[Consensus::DEPLOYMENT_TESTDUMMY].bit = 28;
        consensus.vDeployments[Consensus::DEPLOYMENT_TESTDUMMY].nStartTime = Consensus::BIP9Deployment::NEVER_ACTIVE;
        consensus.vDeployments[Consensus::DEPLOYMENT_TESTDUMMY].nTimeout = Consensus::BIP9Deployment::NO_TIMEOUT;
        consensus.vDeployments[Consensus::DEPLOYMENT_TESTDUMMY].min_activation_height = 0; // No activation delay

        // Deployment of Taproot (BIPs 340-342)
        consensus.vDeployments[Consensus::DEPLOYMENT_TAPROOT].bit = 2;
        consensus.vDeployments[Consensus::DEPLOYMENT_TAPROOT].nStartTime = Consensus::BIP9Deployment::ALWAYS_ACTIVE;
        consensus.vDeployments[Consensus::DEPLOYMENT_TAPROOT].nTimeout = Consensus::BIP9Deployment::NO_TIMEOUT;
        consensus.vDeployments[Consensus::DEPLOYMENT_TAPROOT].min_activation_height = 0; // No activation delay

        consensus.nMinimumChainWork = uint256{};
        consensus.defaultAssumeValid = uint256{};

        pchMessageStart[0] = 0xcf;
        pchMessageStart[1] = 0xa3;
        pchMessageStart[2] = 0xd2;
        pchMessageStart[3] = 0xb9;
        nDefaultPort = 19444;
        nPruneAfterHeight = 1000;
        m_assumed_blockchain_size = 1;
        m_assumed_chain_state_size = 1;

        genesis = CreateGenesisBlock(1785600628, 100011047, 0x1f0fffff, 1, 50 * COIN);
        consensus.hashGenesisBlock = genesis.GetHash();
        assert(consensus.hashGenesisBlock == uint256{"216e2226749946617ed53e3861ea45bd6dc9d417a88ce8a702c6dd7508c0a549"});
        assert(genesis.hashMerkleRoot == uint256{"a7cf99f4692673756afae432320aaa2fcc3a50638b50962bcf12d37b3a56171f"});

        vFixedSeeds.clear();
        vSeeds.clear();

        base58Prefixes[PUBKEY_ADDRESS] = std::vector<unsigned char>(1,117);
        base58Prefixes[SCRIPT_ADDRESS] = std::vector<unsigned char>(1,118);
        base58Prefixes[SECRET_KEY] =     std::vector<unsigned char>(1,245);
        base58Prefixes[EXT_PUBLIC_KEY] = {0x04, 0x35, 0x87, 0xCF};
        base58Prefixes[EXT_SECRET_KEY] = {0x04, 0x35, 0x83, 0x94};

        bech32_hrp = "tpc";

        fDefaultConsistencyChecks = false;
        m_is_mockable_chain = false;

        checkpointData = {};

        m_assumeutxo_data = {};

        chainTxData = ChainTxData{
            .nTime    = 0,
            .tx_count = 0,
            .dTxRate  = 0,
        };
    }
};

/**
 * Testnet (v4): public test network which is reset from time to time.
 */
class CTestNet4Params : public CChainParams {
public:
    CTestNet4Params() {
        m_chain_type = ChainType::TESTNET4;
        consensus.signet_blocks = false;
        consensus.signet_challenge.clear();
        consensus.nSubsidyHalvingInterval = 210000;
        consensus.BIP34Height = 1;
        consensus.BIP34Hash = uint256{};
        consensus.BIP65Height = 1;
        consensus.BIP66Height = 1;
        consensus.CSVHeight = 1;
        consensus.SegwitHeight = 1;
        consensus.MinBIP9WarningHeight = 0;
        consensus.powLimit = uint256{"000fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"};
        consensus.nPowTargetTimespan = 14 * 24 * 60 * 60; // two weeks
        consensus.nPowTargetSpacing = 10 * 60;
        // PCoin: see the note on testnet3 -- incompatible with LWMA.
        consensus.fPowAllowMinDifficultyBlocks = false;
        consensus.enforce_BIP94 = true;
        consensus.fPowNoRetargeting = false;
        consensus.nRuleChangeActivationThreshold = 1512; // 75% for testchains
        consensus.nMinerConfirmationWindow = 2016; // nPowTargetTimespan / nPowTargetSpacing
        consensus.lwmaHeight = 1;
        consensus.nLwmaAveragingWindow = 60;
        consensus.nLwmaMaxSolvetime = 12 * consensus.nPowTargetSpacing;
        consensus.nLwmaMaxFutureBlockTime = LWMA_MAX_FUTURE_BLOCK_TIME;
        consensus.pqWitnessV2Height = 1;
        consensus.vDeployments[Consensus::DEPLOYMENT_TESTDUMMY].bit = 28;
        consensus.vDeployments[Consensus::DEPLOYMENT_TESTDUMMY].nStartTime = Consensus::BIP9Deployment::NEVER_ACTIVE;
        consensus.vDeployments[Consensus::DEPLOYMENT_TESTDUMMY].nTimeout = Consensus::BIP9Deployment::NO_TIMEOUT;
        consensus.vDeployments[Consensus::DEPLOYMENT_TESTDUMMY].min_activation_height = 0; // No activation delay

        // Deployment of Taproot (BIPs 340-342)
        consensus.vDeployments[Consensus::DEPLOYMENT_TAPROOT].bit = 2;
        consensus.vDeployments[Consensus::DEPLOYMENT_TAPROOT].nStartTime = Consensus::BIP9Deployment::ALWAYS_ACTIVE;
        consensus.vDeployments[Consensus::DEPLOYMENT_TAPROOT].nTimeout = Consensus::BIP9Deployment::NO_TIMEOUT;
        consensus.vDeployments[Consensus::DEPLOYMENT_TAPROOT].min_activation_height = 0; // No activation delay

        consensus.nMinimumChainWork = uint256{};
        consensus.defaultAssumeValid = uint256{};

        pchMessageStart[0] = 0xcf;
        pchMessageStart[1] = 0xa4;
        pchMessageStart[2] = 0xd3;
        pchMessageStart[3] = 0xba;
        nDefaultPort = 29444;
        nPruneAfterHeight = 1000;
        m_assumed_blockchain_size = 1;
        m_assumed_chain_state_size = 1;

        genesis = CreateGenesisBlock(1785600628, 200003229, 0x1f0fffff, 1, 50 * COIN);
        consensus.hashGenesisBlock = genesis.GetHash();
        assert(consensus.hashGenesisBlock == uint256{"a2bd065af17c77eb6685356f3ccd85cd5f081285fc64ff08d2a25756bc397456"});
        assert(genesis.hashMerkleRoot == uint256{"a7cf99f4692673756afae432320aaa2fcc3a50638b50962bcf12d37b3a56171f"});

        vFixedSeeds.clear();
        vSeeds.clear();

        base58Prefixes[PUBKEY_ADDRESS] = std::vector<unsigned char>(1,117);
        base58Prefixes[SCRIPT_ADDRESS] = std::vector<unsigned char>(1,118);
        base58Prefixes[SECRET_KEY] =     std::vector<unsigned char>(1,245);
        base58Prefixes[EXT_PUBLIC_KEY] = {0x04, 0x35, 0x87, 0xCF};
        base58Prefixes[EXT_SECRET_KEY] = {0x04, 0x35, 0x83, 0x94};

        bech32_hrp = "tpc";

        fDefaultConsistencyChecks = false;
        m_is_mockable_chain = false;

        checkpointData = {};

        m_assumeutxo_data = {};

        chainTxData = ChainTxData{
            .nTime    = 0,
            .tx_count = 0,
            .dTxRate  = 0,
        };
    }
};

/**
 * Signet: test network with an additional consensus parameter (see BIP325).
 */
class SigNetParams : public CChainParams {
public:
    explicit SigNetParams(const SigNetOptions& options)
    {
        std::vector<uint8_t> bin;
        vFixedSeeds.clear();
        vSeeds.clear();

        if (!options.challenge) {
            bin = "512103ad5e0edad18cb1f0fc0d28a3d4f1f3e445640337489abb10404f2d1e086be430210359ef5021964fe22d6f8e05b2463c9540ce96883fe3b278760f048f5189f2e6c452ae"_hex_v_u8;

            consensus.nMinimumChainWork = uint256{};
            consensus.defaultAssumeValid = uint256{};
            m_assumed_blockchain_size = 1;
            m_assumed_chain_state_size = 1;
            chainTxData = ChainTxData{
                .nTime    = 0,
                .tx_count = 0,
                .dTxRate  = 0,
            };
        } else {
            bin = *options.challenge;
            consensus.nMinimumChainWork = uint256{};
            consensus.defaultAssumeValid = uint256{};
            m_assumed_blockchain_size = 0;
            m_assumed_chain_state_size = 0;
            chainTxData = ChainTxData{
                0,
                0,
                0,
            };
            LogPrintf("Signet with challenge %s\n", HexStr(bin));
        }

        if (options.seeds) {
            vSeeds = *options.seeds;
        }

        m_chain_type = ChainType::SIGNET;
        consensus.signet_blocks = true;
        consensus.signet_challenge.assign(bin.begin(), bin.end());
        consensus.nSubsidyHalvingInterval = 210000;
        consensus.BIP34Height = 1;
        consensus.BIP34Hash = uint256{};
        consensus.BIP65Height = 1;
        consensus.BIP66Height = 1;
        consensus.CSVHeight = 1;
        consensus.SegwitHeight = 1;
        consensus.nPowTargetTimespan = 14 * 24 * 60 * 60; // two weeks
        consensus.nPowTargetSpacing = 10 * 60;
        consensus.fPowAllowMinDifficultyBlocks = false;
        consensus.enforce_BIP94 = false;
        consensus.fPowNoRetargeting = false;
        consensus.nRuleChangeActivationThreshold = 1815; // 90% of 2016
        consensus.nMinerConfirmationWindow = 2016; // nPowTargetTimespan / nPowTargetSpacing
        consensus.lwmaHeight = 1;
        consensus.nLwmaAveragingWindow = 60;
        consensus.nLwmaMaxSolvetime = 12 * consensus.nPowTargetSpacing;
        consensus.nLwmaMaxFutureBlockTime = LWMA_MAX_FUTURE_BLOCK_TIME;
        consensus.pqWitnessV2Height = 1;
        consensus.MinBIP9WarningHeight = 0;
        consensus.powLimit = uint256{"000fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"};
        consensus.vDeployments[Consensus::DEPLOYMENT_TESTDUMMY].bit = 28;
        consensus.vDeployments[Consensus::DEPLOYMENT_TESTDUMMY].nStartTime = Consensus::BIP9Deployment::NEVER_ACTIVE;
        consensus.vDeployments[Consensus::DEPLOYMENT_TESTDUMMY].nTimeout = Consensus::BIP9Deployment::NO_TIMEOUT;
        consensus.vDeployments[Consensus::DEPLOYMENT_TESTDUMMY].min_activation_height = 0; // No activation delay

        // Activation of Taproot (BIPs 340-342)
        consensus.vDeployments[Consensus::DEPLOYMENT_TAPROOT].bit = 2;
        consensus.vDeployments[Consensus::DEPLOYMENT_TAPROOT].nStartTime = Consensus::BIP9Deployment::ALWAYS_ACTIVE;
        consensus.vDeployments[Consensus::DEPLOYMENT_TAPROOT].nTimeout = Consensus::BIP9Deployment::NO_TIMEOUT;
        consensus.vDeployments[Consensus::DEPLOYMENT_TAPROOT].min_activation_height = 0; // No activation delay

        // message start is defined as the first 4 bytes of the sha256d of the block script
        HashWriter h{};
        h << consensus.signet_challenge;
        uint256 hash = h.GetHash();
        std::copy_n(hash.begin(), 4, pchMessageStart.begin());

        nDefaultPort = 39444;
        nPruneAfterHeight = 1000;

        genesis = CreateGenesisBlock(1785600628, 300001160, 0x1f0fffff, 1, 50 * COIN);
        consensus.hashGenesisBlock = genesis.GetHash();
        assert(consensus.hashGenesisBlock == uint256{"1674cce1aecdcc3b22c6f445f4acb257167bf058b73123198fbc962f15c62622"});
        assert(genesis.hashMerkleRoot == uint256{"a7cf99f4692673756afae432320aaa2fcc3a50638b50962bcf12d37b3a56171f"});

        m_assumeutxo_data = {};

        base58Prefixes[PUBKEY_ADDRESS] = std::vector<unsigned char>(1,117);
        base58Prefixes[SCRIPT_ADDRESS] = std::vector<unsigned char>(1,118);
        base58Prefixes[SECRET_KEY] =     std::vector<unsigned char>(1,245);
        base58Prefixes[EXT_PUBLIC_KEY] = {0x04, 0x35, 0x87, 0xCF};
        base58Prefixes[EXT_SECRET_KEY] = {0x04, 0x35, 0x83, 0x94};

        bech32_hrp = "tpc";

        fDefaultConsistencyChecks = false;
        m_is_mockable_chain = false;
    }
};

/**
 * Regression test: intended for private networks only. Has minimal difficulty to ensure that
 * blocks can be found instantly.
 */
class CRegTestParams : public CChainParams
{
public:
    explicit CRegTestParams(const RegTestOptions& opts)
    {
        m_chain_type = ChainType::REGTEST;
        consensus.signet_blocks = false;
        consensus.signet_challenge.clear();
        consensus.nSubsidyHalvingInterval = 150;
        consensus.BIP34Height = 1; // Always active unless overridden
        consensus.BIP34Hash = uint256{};
        consensus.BIP65Height = 1;  // Always active unless overridden
        consensus.BIP66Height = 1;  // Always active unless overridden
        consensus.CSVHeight = 1;    // Always active unless overridden
        consensus.SegwitHeight = 0; // Always active unless overridden
        consensus.MinBIP9WarningHeight = 0;
        consensus.powLimit = uint256{"7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"};
        consensus.nPowTargetTimespan = 24 * 60 * 60; // one day
        consensus.nPowTargetSpacing = 10 * 60;
        consensus.fPowAllowMinDifficultyBlocks = true;
        consensus.enforce_BIP94 = opts.enforce_bip94;
        // PCoin: regtest disables retargeting by default so blocks stay
        // instant. -powretargeting turns it back on so the LWMA functional
        // test can actually exercise the algorithm.
        consensus.fPowNoRetargeting = !opts.pow_retargeting;
        consensus.nRuleChangeActivationThreshold = 108; // 75% for testchains
        consensus.nMinerConfirmationWindow = 144; // Faster than normal for regtest (144 instead of 2016)
        // PCoin: LWMA off by default on regtest; enable with
        // -testactivationheight=lwma@<height>.
        consensus.lwmaHeight = std::numeric_limits<int>::max();
        consensus.nLwmaAveragingWindow = 60;
        consensus.nLwmaMaxSolvetime = 12 * consensus.nPowTargetSpacing;
        consensus.nLwmaMaxFutureBlockTime = LWMA_MAX_FUTURE_BLOCK_TIME;
        // PCoin: SegWit v2 hybrid PQ active from height 1 on regtest;
        // override with -testactivationheight=pqv2@<height>.
        consensus.pqWitnessV2Height = 1;

        consensus.vDeployments[Consensus::DEPLOYMENT_TESTDUMMY].bit = 28;
        consensus.vDeployments[Consensus::DEPLOYMENT_TESTDUMMY].nStartTime = 0;
        consensus.vDeployments[Consensus::DEPLOYMENT_TESTDUMMY].nTimeout = Consensus::BIP9Deployment::NO_TIMEOUT;
        consensus.vDeployments[Consensus::DEPLOYMENT_TESTDUMMY].min_activation_height = 0; // No activation delay

        consensus.vDeployments[Consensus::DEPLOYMENT_TAPROOT].bit = 2;
        consensus.vDeployments[Consensus::DEPLOYMENT_TAPROOT].nStartTime = Consensus::BIP9Deployment::ALWAYS_ACTIVE;
        consensus.vDeployments[Consensus::DEPLOYMENT_TAPROOT].nTimeout = Consensus::BIP9Deployment::NO_TIMEOUT;
        consensus.vDeployments[Consensus::DEPLOYMENT_TAPROOT].min_activation_height = 0; // No activation delay

        consensus.nMinimumChainWork = uint256{};
        consensus.defaultAssumeValid = uint256{};

        pchMessageStart[0] = 0xcf;
        pchMessageStart[1] = 0xa5;
        pchMessageStart[2] = 0xd4;
        pchMessageStart[3] = 0xbb;
        nDefaultPort = 49444;
        nPruneAfterHeight = opts.fastprune ? 100 : 1000;
        m_assumed_blockchain_size = 1;
        m_assumed_chain_state_size = 1;

        for (const auto& [dep, height] : opts.activation_heights) {
            switch (dep) {
            case Consensus::BuriedDeployment::DEPLOYMENT_SEGWIT:
                consensus.SegwitHeight = int{height};
                break;
            case Consensus::BuriedDeployment::DEPLOYMENT_HEIGHTINCB:
                consensus.BIP34Height = int{height};
                break;
            case Consensus::BuriedDeployment::DEPLOYMENT_DERSIG:
                consensus.BIP66Height = int{height};
                break;
            case Consensus::BuriedDeployment::DEPLOYMENT_CLTV:
                consensus.BIP65Height = int{height};
                break;
            case Consensus::BuriedDeployment::DEPLOYMENT_CSV:
                consensus.CSVHeight = int{height};
                break;
            case Consensus::BuriedDeployment::DEPLOYMENT_LWMA:
                consensus.lwmaHeight = int{height};
                break;
            case Consensus::BuriedDeployment::DEPLOYMENT_PQ_V2:
                consensus.pqWitnessV2Height = int{height};
                break;
            }
        }

        for (const auto& [deployment_pos, version_bits_params] : opts.version_bits_parameters) {
            consensus.vDeployments[deployment_pos].nStartTime = version_bits_params.start_time;
            consensus.vDeployments[deployment_pos].nTimeout = version_bits_params.timeout;
            consensus.vDeployments[deployment_pos].min_activation_height = version_bits_params.min_activation_height;
        }

        genesis = CreateGenesisBlock(1785600628, 400000001, 0x207fffff, 1, 50 * COIN);
        consensus.hashGenesisBlock = genesis.GetHash();
        assert(consensus.hashGenesisBlock == uint256{"8585eb65ae0d6bb5d1778aec77f0f2ecd589e15f5083430805b865a4ecbbfb3c"});
        assert(genesis.hashMerkleRoot == uint256{"a7cf99f4692673756afae432320aaa2fcc3a50638b50962bcf12d37b3a56171f"});

        vFixedSeeds.clear(); //!< Regtest mode doesn't have any fixed seeds.
        vSeeds.clear();

        fDefaultConsistencyChecks = true;
        m_is_mockable_chain = true;

        checkpointData = {};

        m_assumeutxo_data = {};

        chainTxData = ChainTxData{
            0,
            0,
            0
        };

        base58Prefixes[PUBKEY_ADDRESS] = std::vector<unsigned char>(1,117);
        base58Prefixes[SCRIPT_ADDRESS] = std::vector<unsigned char>(1,118);
        base58Prefixes[SECRET_KEY] =     std::vector<unsigned char>(1,245);
        base58Prefixes[EXT_PUBLIC_KEY] = {0x04, 0x35, 0x87, 0xCF};
        base58Prefixes[EXT_SECRET_KEY] = {0x04, 0x35, 0x83, 0x94};

        bech32_hrp = "pcrt";
    }
};

std::unique_ptr<const CChainParams> CChainParams::SigNet(const SigNetOptions& options)
{
    return std::make_unique<const SigNetParams>(options);
}

std::unique_ptr<const CChainParams> CChainParams::RegTest(const RegTestOptions& options)
{
    return std::make_unique<const CRegTestParams>(options);
}

std::unique_ptr<const CChainParams> CChainParams::Main()
{
    return std::make_unique<const CMainParams>();
}

std::unique_ptr<const CChainParams> CChainParams::TestNet()
{
    return std::make_unique<const CTestNetParams>();
}

std::unique_ptr<const CChainParams> CChainParams::TestNet4()
{
    return std::make_unique<const CTestNet4Params>();
}

std::vector<int> CChainParams::GetAvailableSnapshotHeights() const
{
    std::vector<int> heights;
    heights.reserve(m_assumeutxo_data.size());

    for (const auto& data : m_assumeutxo_data) {
        heights.emplace_back(data.height);
    }
    return heights;
}

std::optional<ChainType> GetNetworkForMagic(const MessageStartChars& message)
{
    const auto mainnet_msg = CChainParams::Main()->MessageStart();
    const auto testnet_msg = CChainParams::TestNet()->MessageStart();
    const auto testnet4_msg = CChainParams::TestNet4()->MessageStart();
    const auto regtest_msg = CChainParams::RegTest({})->MessageStart();
    const auto signet_msg = CChainParams::SigNet({})->MessageStart();

    if (std::ranges::equal(message, mainnet_msg)) {
        return ChainType::MAIN;
    } else if (std::ranges::equal(message, testnet_msg)) {
        return ChainType::TESTNET;
    } else if (std::ranges::equal(message, testnet4_msg)) {
        return ChainType::TESTNET4;
    } else if (std::ranges::equal(message, regtest_msg)) {
        return ChainType::REGTEST;
    } else if (std::ranges::equal(message, signet_msg)) {
        return ChainType::SIGNET;
    }
    return std::nullopt;
}
