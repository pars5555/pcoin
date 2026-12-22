package org.pcoin.miner.wallet

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.pcoin.miner.AddressBook
import org.pcoin.miner.Amounts
import org.pcoin.miner.DecodedOut
import org.pcoin.miner.DecodedTx
import org.pcoin.miner.ForwardPolicy
import org.pcoin.miner.Outpoint
import org.pcoin.miner.PaymentUri
import org.pcoin.miner.PoolAddress
import java.io.File

/**
 * Byte-for-byte verification of PCoin SegWit v2 Post-Quantum (`pc1z…`)
 * cryptography, derivation, descriptors, SLH-DSA-SHA2-128s signing/verification,
 * Bech32m encoding/decoding, dust thresholds, and address validation against
 * `doc/pq-v2-test-vectors.json` (C++ consensus vectors).
 */
class PqV2VectorsTest {

    private val mnemonic =
        "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"

    private val mainRecv0 = "pc1zlrl4kr3u8mnvzg3c9zc9lwgmhtrx9hrwlh6d43re45p94encejks6eh4w9"
    private val mainRecv1 = "pc1zy0vhymsn8sfrqfsh398g9w60e5d3zmwrrt59anaevfxv248s73xs5edxua"
    private val mainChg0 = "pc1ze958399eu583s2dhlj3jtx3rf6ugfsj8e250zqfladp94fc4w8fqern6z2"
    private val testRecv0 = "tpc1zhprxdv8wzhh3r4ggvg2ytrk7kfwl9aygzfq6r5h4w8n52n4d65yqav6a7m"
    private val regRecv0 = "pcrt1zhprxdv8wzhh3r4ggvg2ytrk7kfwl9aygzfq6r5h4w8n52n4d65yqqy8mlw"
    private val testRecv1 = "tpc1zz4lsmtu5epmt79x63vnjwk9v6azzgx4qj6krh9ndf0ktf7kkg2us0gj97m"
    private val regRecv1 = "pcrt1zz4lsmtu5epmt79x63vnjwk9v6azzgx4qj6krh9ndf0ktf7kkg2usjq0rlw"
    private val testChg0 = "tpc1ztxn2hua502tveyypd226gjwz0j89td7xgr4qmah77wxk9fvr5naq9jnq7a"
    private val regChg0 = "pcrt1ztxn2hua502tveyypd226gjwz0j89td7xgr4qmah77wxk9fvr5naqc6wxlg"

    private val mainEcdsaAcctXprv =
        "xprv9y1SUvAAzaiFUpZnPAKtJkxS67kXSDmnj9A2zcLQXhGQ822ghpyverDRRYgq8yK5zjyAEFweokEqEwBBFYqifpQX9e3gHJrM5ZHjyJbnABs"
    private val mainPqAcctXprv =
        "xprv9xhotiWNNka6sUJ7V7EbkHuJLMWVXLV4BfADcTBGf1z5ZnRxuaD6Wt3gxveHjeKJhdEJkuCzxs2NnfbosCVWjrMjfzFYbfyGtXd175J3AuK"
    private val testEcdsaAcctXprv =
        "tprv8gkYnTcrAJeqZdTpwjdEADKjL6WMUiJzdBRp7AzdgMRWcG2FdvhAnLm6ZPnwzea9My1ZzXKXiy98DvzpZDvAxZuuUYpSKZghKionVfrd6k4"
    private val testPqAcctXprv =
        "tprv8gNMwdqSg4iAP1CdFZ9JTJBnbu7BBuANLFTmkE63ipfyfkBXkpFmLQda4ynCFP6Bi9myDWgMERvxP2TA4Z7wMBv2gppocdX6Lhccxizy39M"

    private fun bip39(): Bip39 = Bip39(
        File("src/main/assets/bip39/english.txt").readText()
            .split("\n").map { it.trim() }.filter { it.isNotEmpty() }
    )

    // --------------------------------------------------- account keys & paths

    @Test
    fun mainnetAccountXprvsAndDescriptorsMatchCanonicalVectors() {
        val keys = PcoinDerivation.accountKeys(
            bip39(), mnemonic.toCharArray(), PcoinDerivation.Network.MAINNET,
        )
        try {
            assertEquals("73c5da0a", keys.masterFingerprintHex)
            assertEquals("m/860h/9444h/0h", PcoinDerivation.pqEcdsaAccountPathString(PcoinDerivation.Network.MAINNET))
            assertEquals("m/861h/9444h/0h", PcoinDerivation.pqSeedAccountPathString(PcoinDerivation.Network.MAINNET))
            assertEquals(mainEcdsaAcctXprv, keys.pqEcdsaAccountXprv())
            assertEquals(mainPqAcctXprv, keys.pqSeedAccountXprv())

            assertEquals(
                "pqv2([73c5da0a/860h/9444h/0h]$mainEcdsaAcctXprv/0/$STAR,[73c5da0a/861h/9444h/0h]$mainPqAcctXprv/0h/${STAR}h)",
                keys.pqDescriptor(PcoinDerivation.CHAIN_EXTERNAL),
            )
            assertEquals(
                "pqv2([73c5da0a/860h/9444h/0h]$mainEcdsaAcctXprv/1/$STAR,[73c5da0a/861h/9444h/0h]$mainPqAcctXprv/1h/${STAR}h)",
                keys.pqDescriptor(PcoinDerivation.CHAIN_INTERNAL),
            )
            // Existing BIP-84 path remains 100% untouched.
            assertEquals("pc1qj7lccmpqhdgg6enh503hqqyx244e49yespm8pf", keys.payoutAddress())
        } finally {
            keys.wipe()
        }
    }

    @Test
    fun testnetAndRegtestAccountXprvsAndDescriptorsMatchCanonicalVectors() {
        val b = bip39()
        val testKeys = PcoinDerivation.accountKeys(b, mnemonic.toCharArray(), PcoinDerivation.Network.TESTNET)
        val regKeys = PcoinDerivation.accountKeys(b, mnemonic.toCharArray(), PcoinDerivation.Network.REGTEST)
        try {
            assertEquals(1, PcoinDerivation.Network.TESTNET.coinType)
            assertEquals("tpc", PcoinDerivation.Network.TESTNET.bech32Hrp)
            assertEquals(1, PcoinDerivation.Network.REGTEST.coinType)
            assertEquals("pcrt", PcoinDerivation.Network.REGTEST.bech32Hrp)

            assertEquals(testEcdsaAcctXprv, testKeys.pqEcdsaAccountXprv())
            assertEquals(testPqAcctXprv, testKeys.pqSeedAccountXprv())
            assertEquals(testEcdsaAcctXprv, regKeys.pqEcdsaAccountXprv())
            assertEquals(testPqAcctXprv, regKeys.pqSeedAccountXprv())

            assertEquals(
                "pqv2([73c5da0a/860h/1h/0h]$testEcdsaAcctXprv/0/$STAR,[73c5da0a/861h/1h/0h]$testPqAcctXprv/0h/${STAR}h)",
                testKeys.pqDescriptor(0),
            )
            assertEquals(
                "pqv2([73c5da0a/860h/1h/0h]$testEcdsaAcctXprv/1/$STAR,[73c5da0a/861h/1h/0h]$testPqAcctXprv/1h/${STAR}h)",
                regKeys.pqDescriptor(1),
            )
        } finally {
            testKeys.wipe()
            regKeys.wipe()
        }
    }

    // ----------------------------------------- full derivation + SLH-DSA keygen

    private data class DerivationVector(
        val network: PcoinDerivation.Network,
        val change: Int,
        val index: Int,
        val ecdsaPath: String,
        val pqPath: String,
        val ecdsaPrivHex: String,
        val ecdsaPubHex: String,
        val pqBip32PrivHex: String,
        val pqHkdfSeedHex: String,
        val pqPubHex: String,
        val pqSecHex: String,
        val witnessProgramHex: String,
        val expectedAddress: String,
    )

    @Test
    fun allCanonicalDerivationVectorsMatchByteForByte() {
        val b = bip39()
        val seed = b.toSeed(mnemonic.toCharArray())
        assertEquals(
            "5eb00bbddcf069084889a8ab9155568165f5c453ccb85e70811aaed6f6da5fc1" +
                "9a5ac40b389cd370d086206dec8aa6c43daea6690f20ad3d8d48b2d2ce9e38e4",
            seed.toHex(),
        )
        val master = Bip32.fromSeed(seed)

        val vectors = listOf(
            DerivationVector(
                network = PcoinDerivation.Network.MAINNET,
                change = 0, index = 0,
                ecdsaPath = "m/860'/9444'/0'/0/0", pqPath = "m/861'/9444'/0'/0'/0'",
                ecdsaPrivHex = "ba5b46d6faa6778af10d829f55392ab51d1b0d644512f9c14604ec8b27859e3f",
                ecdsaPubHex = "0295ef4a2d9f3211936c6304c27edec3b4a39b103dbcda4e0cae9c94fe60c2f1f2",
                pqBip32PrivHex = "3084a1fa9dcaf04e6dfa98c2c42e48b9f8674828d2b9e8f51cd29efb354482fd",
                pqHkdfSeedHex = "7f116888075f151ef7006d7bf72ab0bd0eb5cdd208eaa9f72f87aa38187260a0b9e3e955d9bcc32fab24f27d85eaa5ee",
                pqPubHex = "b9e3e955d9bcc32fab24f27d85eaa5ee6f69abbe253afdc88a4ad8fb4a60d4c0",
                pqSecHex = "7f116888075f151ef7006d7bf72ab0bd0eb5cdd208eaa9f72f87aa38187260a0b9e3e955d9bcc32fab24f27d85eaa5ee6f69abbe253afdc88a4ad8fb4a60d4c0",
                witnessProgramHex = "f8ff5b0e3c3ee6c1223828b05fb91bbac662dc6efdf4dac479ad025ae678ccad",
                expectedAddress = mainRecv0,
            ),
            DerivationVector(
                network = PcoinDerivation.Network.MAINNET,
                change = 0, index = 1,
                ecdsaPath = "m/860'/9444'/0'/0/1", pqPath = "m/861'/9444'/0'/0'/1'",
                ecdsaPrivHex = "b95e06177d01050520ad2f46eef50c16aff0227bc22fdf233982092c9e0c22dc",
                ecdsaPubHex = "03a81d271492291635feb3991c5a075d316c61a3591834e083e4a4f9cb934851cb",
                pqBip32PrivHex = "c39a04d6ee690dbdf8a75822bb4a6e198c18e39c12128eba4f6a8096dee4d532",
                pqHkdfSeedHex = "2fa5a461007eb30305484e7565bae58326236547ac751713bfda3af4c3d04db179434a838dd7ab74b34a86d7536b185c",
                pqPubHex = "79434a838dd7ab74b34a86d7536b185c1bc385402e41e060896b8588bf7ca159",
                pqSecHex = "2fa5a461007eb30305484e7565bae58326236547ac751713bfda3af4c3d04db179434a838dd7ab74b34a86d7536b185c1bc385402e41e060896b8588bf7ca159",
                witnessProgramHex = "23d9726e133c12302617894e82bb4fcd1b116dc31ae85ecfb9624cc554f0f44d",
                expectedAddress = mainRecv1,
            ),
            DerivationVector(
                network = PcoinDerivation.Network.MAINNET,
                change = 1, index = 0,
                ecdsaPath = "m/860'/9444'/0'/1/0", pqPath = "m/861'/9444'/0'/1'/0'",
                ecdsaPrivHex = "6018be9643b9256d3a0402bac79c5a1d99a4227bbeb7ca9ffe2bb842f8633667",
                ecdsaPubHex = "03d189af9b46d0b4d54637d3bb6ccf5c6bb970c9ac3b131303cf85ec8fb510c714",
                pqBip32PrivHex = "5d470c2215915d4c2bc5b3cc2d444c335978c4580da7dc30b16b353159902994",
                pqHkdfSeedHex = "68c288ce5e8f5991c95a333f9ec287e58e40b4d50a6dea236c64f40547ccb651d779438e67be0151229d2eb8825c1971",
                pqPubHex = "d779438e67be0151229d2eb8825c1971f6de293cedad9b57f78c402fbed13e96",
                pqSecHex = "68c288ce5e8f5991c95a333f9ec287e58e40b4d50a6dea236c64f40547ccb651d779438e67be0151229d2eb8825c1971f6de293cedad9b57f78c402fbed13e96",
                witnessProgramHex = "c9687894b9e50f1829b7fca3259a234eb884c247caa8f1013feb425aa71571d2",
                expectedAddress = mainChg0,
            ),
            DerivationVector(
                network = PcoinDerivation.Network.TESTNET,
                change = 0, index = 0,
                ecdsaPath = "m/860'/1'/0'/0/0", pqPath = "m/861'/1'/0'/0'/0'",
                ecdsaPrivHex = "46977d89443fe84220891b49b854abe4d988ae49f24853759e16d99deb5b0047",
                ecdsaPubHex = "038a52fb95a12be7a23620542b18e1030932676cb59e92836bb30710c353290316",
                pqBip32PrivHex = "10df89f710652b78d05aa33d4763991c5e1233b42ead9ef130dda30afd5ab407",
                pqHkdfSeedHex = "751b1529936c13752b8f35a85d65e41f86a4b4043ac20137fff595be7f24bc158a091eaa5a8b6b2c2ed8a6f168bdbb81",
                pqPubHex = "8a091eaa5a8b6b2c2ed8a6f168bdbb8163ad3e488cf3fade52c51bd3d9e1558e",
                pqSecHex = "751b1529936c13752b8f35a85d65e41f86a4b4043ac20137fff595be7f24bc158a091eaa5a8b6b2c2ed8a6f168bdbb8163ad3e488cf3fade52c51bd3d9e1558e",
                witnessProgramHex = "b84666b0ee15ef11d5086214458edeb25df2f4881241a1d2f571e7454eadd508",
                expectedAddress = testRecv0,
            ),
            DerivationVector(
                network = PcoinDerivation.Network.TESTNET,
                change = 0, index = 1,
                ecdsaPath = "m/860'/1'/0'/0/1", pqPath = "m/861'/1'/0'/0'/1'",
                ecdsaPrivHex = "715f4ebe2471991f45c2d83718bd5a53622646b5704c9453ad303b585093c1d4",
                ecdsaPubHex = "03d4003ec2c1d764339f264bd5fe186134ba4fb30cb5444a4ba5b9140b9cfd03bb",
                pqBip32PrivHex = "c6d7a5294e2a3a3a2efb26d9d533b8931ee5529de565aed5c9e3c6832782aa33",
                pqHkdfSeedHex = "260af0616de5ca088517bcaed4925914484a168f2fee1bc9635b44a4daacae84165bc5c6fb935551cb404193f25d8ca0",
                pqPubHex = "165bc5c6fb935551cb404193f25d8ca01526c038b88e9c6a6a9bae822bee3551",
                pqSecHex = "260af0616de5ca088517bcaed4925914484a168f2fee1bc9635b44a4daacae84165bc5c6fb935551cb404193f25d8ca01526c038b88e9c6a6a9bae822bee3551",
                witnessProgramHex = "157f0daf94c876bf14da8b272758acd744241aa096ac3b966d4becb4fad642b9",
                expectedAddress = testRecv1,
            ),
            DerivationVector(
                network = PcoinDerivation.Network.TESTNET,
                change = 1, index = 0,
                ecdsaPath = "m/860'/1'/0'/1/0", pqPath = "m/861'/1'/0'/1'/0'",
                ecdsaPrivHex = "8a5b1c58a0601eb653985371c4c9884805eabdee20f1febdb90dc8909e5ed250",
                ecdsaPubHex = "025ff81111ab8511164d4b5943ba29b739f2e3d3673aa2018286293f5775269727",
                pqBip32PrivHex = "7ea8227a569e68a62aa5bb3b643a108addd2ea103d705e7201e4ae01c84799bf",
                pqHkdfSeedHex = "b7b7ba10779f99bdee66139c12706d8a1501af989f47eac02571b6ddca3266bd0c614a2e38cb8909db7a0029de66ea4c",
                pqPubHex = "0c614a2e38cb8909db7a0029de66ea4c9b18339b663c46a1a8cfc8c1a29f5e3a",
                pqSecHex = "b7b7ba10779f99bdee66139c12706d8a1501af989f47eac02571b6ddca3266bd0c614a2e38cb8909db7a0029de66ea4c9b18339b663c46a1a8cfc8c1a29f5e3a",
                witnessProgramHex = "59a6abf3b47a96cc90816a95a449c27c8e55b7c640ea0df6fef38d62a583a4fa",
                expectedAddress = testChg0,
            ),
        )

        val mainKeys = PcoinDerivation.accountKeys(b, mnemonic.toCharArray(), PcoinDerivation.Network.MAINNET)
        val testKeys = PcoinDerivation.accountKeys(b, mnemonic.toCharArray(), PcoinDerivation.Network.TESTNET)
        val regKeys = PcoinDerivation.accountKeys(b, mnemonic.toCharArray(), PcoinDerivation.Network.REGTEST)

        try {
            for (v in vectors) {
                val ecdsaNode = Bip32.derivePath(master, Bip32.parsePath(v.ecdsaPath))
                val pqNode = Bip32.derivePath(master, Bip32.parsePath(v.pqPath))

                assertEquals("ecdsa priv ${v.ecdsaPath}", v.ecdsaPrivHex, ecdsaNode.key.toHex())
                assertEquals("ecdsa pub ${v.ecdsaPath}", v.ecdsaPubHex, ecdsaNode.publicKey.toHex())
                assertEquals("pq bip32 priv ${v.pqPath}", v.pqBip32PrivHex, pqNode.key.toHex())

                val hkdfSeed = SlhDsa.deriveSeedFromKey(pqNode.key)
                assertEquals("pq hkdf seed ${v.pqPath}", v.pqHkdfSeedHex, hkdfSeed.toHex())

                val kp = SlhDsa.keygenFromSeed(hkdfSeed)
                assertEquals("pq pk ${v.pqPath}", v.pqPubHex, kp.publicKey.toHex())
                assertEquals("pq sk ${v.pqPath}", v.pqSecHex, kp.secretKey.toHex())

                val program = SlhDsa.computePqV2Program(ecdsaNode.publicKey, kp.publicKey)
                assertEquals("witness program ${v.ecdsaPath}", v.witnessProgramHex, program.toHex())

                val addr = Bech32.encodePqV2(v.network.bech32Hrp, program)
                assertEquals("encoded addr ${v.ecdsaPath}", v.expectedAddress, addr)

                val acctKeys = if (v.network == PcoinDerivation.Network.MAINNET) mainKeys else testKeys
                assertEquals("AccountKeys.pqAddress ${v.ecdsaPath}", v.expectedAddress, acctKeys.pqAddress(v.change, v.index))
            }

            // Regtest shares coin=1' with testnet but encodes with HRP "pcrt".
            assertEquals(regRecv0, regKeys.pqAddress(0, 0))
            assertEquals(regRecv1, regKeys.pqAddress(0, 1))
            assertEquals(regChg0, regKeys.pqAddress(1, 0))
        } finally {
            mainKeys.wipe()
            testKeys.wipe()
            regKeys.wipe()
            master.wipe()
        }
    }

    // ---------------------------------------- SLH-DSA deterministic sign/verify

    @Test
    fun deterministicSlhDsaSignatureMatchesFixedTxVectorByteForByte() {
        val seed48 = hexToBytes(
            "7f116888075f151ef7006d7bf72ab0bd0eb5cdd208eaa9f72f87aa38187260a0" +
                "b9e3e955d9bcc32fab24f27d85eaa5ee"
        )
        val kp = SlhDsa.keygenFromSeed(seed48)
        assertEquals(
            "b9e3e955d9bcc32fab24f27d85eaa5ee6f69abbe253afdc88a4ad8fb4a60d4c0",
            kp.publicKey.toHex(),
        )

        val sighashAll = hexToBytes("0a552f8ea150f0c5e272474f11ed80f60a653d5c75dec1e18007183689db3210")
        val sig = SlhDsa.sign(sighashAll, SlhDsa.SIG_CTX_BYTES, kp.secretKey)

        assertEquals(SlhDsa.SIG_SIZE, sig.size)
        assertEquals(
            "80f4cf4ca2f65a90917e7de0edd675934fef59f859d096c8a8be84e60d0753d3",
            Hashes.sha256(sig).toHex(),
        )
        assertEquals(
            "c18bbf8275ca66f3024fe873e74feca42b57a01fe10c58ed2965ecf5719fe230" +
                "369ddadc97eeab84b8468f4f1c1060599b5c3724b6838c33333a43a8560f85d0",
            sig.copyOfRange(0, 64).toHex(),
        )
        assertEquals(
            "17b5d59b7880109d2d753f120a6043e44978fb71dce56d259579dcbe8c90b547" +
                "153f2f1c9dca618c0336a744f069a458538c645391eaa70aa887ffc15512b479",
            sig.copyOfRange(sig.size - 64, sig.size).toHex(),
        )

        assertTrue("valid signature must verify", SlhDsa.verify(sighashAll, SlhDsa.SIG_CTX_BYTES, sig, kp.publicKey))

        // Negative verification cases
        val flippedSig = sig.copyOf().also { it[100] = (it[100].toInt() xor 0x01).toByte() }
        assertFalse("bit-flipped signature must fail", SlhDsa.verify(sighashAll, SlhDsa.SIG_CTX_BYTES, flippedSig, kp.publicKey))

        val wrongMsg = sighashAll.copyOf().also { it[0] = (it[0].toInt() xor 0x80).toByte() }
        assertFalse("wrong message must fail", SlhDsa.verify(wrongMsg, SlhDsa.SIG_CTX_BYTES, sig, kp.publicKey))

        assertFalse("wrong context must fail", SlhDsa.verify(sighashAll, "PCoin/PQ/v2/other".toByteArray(), sig, kp.publicKey))

        val wrongPk = kp.publicKey.copyOf().also { it[31] = (it[31].toInt() xor 0x01).toByte() }
        assertFalse("wrong pubkey must fail", SlhDsa.verify(sighashAll, SlhDsa.SIG_CTX_BYTES, sig, wrongPk))

        assertFalse("truncated signature must fail", SlhDsa.verify(sighashAll, SlhDsa.SIG_CTX_BYTES, sig.copyOf(SlhDsa.SIG_SIZE - 1), kp.publicKey))
    }

    // ----------------------------------------- Bech32m & address validation

    @Test
    fun bech32AndBech32mDecodeStrictRules() {
        // Valid PQ v2 (v2 = Bech32m, 32B)
        for ((addr, expectedHrp) in listOf(mainRecv0 to "pc", testRecv0 to "tpc", regRecv0 to "pcrt")) {
            val dec = Bech32.decodeSegwit(addr)
            assertNotNull("should decode $addr", dec)
            assertEquals(expectedHrp, dec!!.hrp)
            assertEquals(2, dec.version)
            assertEquals(32, dec.program.size)
            assertEquals(Bech32.Encoding.BECH32M, dec.encoding)
            assertEquals(addr, Bech32.encodePqV2(dec.hrp, dec.program))

            // All-uppercase is legal BIP-350
            assertEquals(dec, Bech32.decodeSegwit(addr.uppercase()))
        }

        // Valid v0 P2WPKH (v0 = Bech32, 20B)
        val v0Addr = "pc1qj7lccmpqhdgg6enh503hqqyx244e49yespm8pf"
        val dec0 = Bech32.decodeSegwit(v0Addr)
        assertNotNull(dec0)
        assertEquals("pc", dec0!!.hrp)
        assertEquals(0, dec0.version)
        assertEquals(20, dec0.program.size)
        assertEquals(Bech32.Encoding.BECH32, dec0.encoding)

        // Taproot v1 (Bech32m, 32B) decodes via generic decodeSegwit but is rejected where disallowed
        val taprootProgram = ByteArray(32) { (it + 1).toByte() }
        val taprootAddr = Bech32.encodeSegwit("pc", 1, taprootProgram)
        assertTrue(taprootAddr.startsWith("pc1p"))
        val decTr = Bech32.decodeSegwit(taprootAddr)
        assertNotNull(decTr)
        assertEquals(1, decTr!!.version)
        assertEquals(Bech32.Encoding.BECH32M, decTr.encoding)
        assertFalse(Bech32.isPcoinSegwitAddress(taprootAddr, allowTaproot = false))
        assertTrue(Bech32.isPcoinSegwitAddress(taprootAddr, allowTaproot = true))
        assertFalse(Bech32.isPqV2Address(taprootAddr))

        // Negative: single-character typo
        val typo = mainRecv0.dropLast(1) + if (mainRecv0.endsWith("9")) "8" else "9"
        assertNull("typo must fail checksum", Bech32.decodeSegwit(typo))

        // Negative: mixed case
        val mixed = "Pc" + mainRecv0.substring(2)
        assertNull("mixed case must be rejected", Bech32.decodeSegwit(mixed))

        // Negative: wrong checksum spec (v2 encoded with Bech32 const=1 instead of Bech32m)
        val v2WithBech32Const = encodeRawWithConst("pc", 2, hexToBytes("f8ff5b0e3c3ee6c1223828b05fb91bbac662dc6efdf4dac479ad025ae678ccad"), Bech32.BECH32_CONST)
        assertNull("v2 with Bech32 const must be rejected", Bech32.decodeSegwit(v2WithBech32Const))

        // Negative: wrong checksum spec (v0 encoded with Bech32m const instead of Bech32)
        val v0WithBech32mConst = encodeRawWithConst("pc", 0, ByteArray(20) { 0x42 }, Bech32.BECH32M_CONST)
        assertNull("v0 with Bech32m const must be rejected", Bech32.decodeSegwit(v0WithBech32mConst))

        // Negative: wrong program length for v2 (20B instead of 32B)
        val v2Short = encodeRawWithConst("pc", 2, ByteArray(20) { 0x11 }, Bech32.BECH32M_CONST)
        assertNull("20-byte v2 program must be rejected", Bech32.decodeSegwit(v2Short))

        // Negative: wrong HRP (Bitcoin bc1z…)
        val btcPq = Bech32.encodePqV2("bc", hexToBytes("f8ff5b0e3c3ee6c1223828b05fb91bbac662dc6efdf4dac479ad025ae678ccad"))
        assertFalse("bc1z must be rejected as PCoin address", Bech32.isPqV2Address(btcPq))
        assertFalse("bc1z must be rejected as PCoin segwit", Bech32.isPcoinSegwitAddress(btcPq))
    }

    @Test
    fun poolAddressPaymentUriAddressBookForwardPolicyAndDustSupportPqV2() {
        val v0Addr = "pc1qj7lccmpqhdgg6enh503hqqyx244e49yespm8pf"
        val taprootAddr = Bech32.encodeSegwit("pc", 1, ByteArray(32) { 0x33 })
        val btcPq = Bech32.encodePqV2("bc", ByteArray(32) { 0x44 })
        val typoPq = mainRecv0.dropLast(1) + "q"
        val mixedPq = "PC1z" + mainRecv0.substring(4)

        // PoolAddress payout validation
        assertTrue(PoolAddress.isValidPayoutAddress(v0Addr))
        assertTrue(PoolAddress.isValidPayoutAddress(mainRecv0))
        assertTrue(PoolAddress.isValidPayoutAddress(mainRecv0.uppercase()))
        assertTrue(PoolAddress.isValidPayoutAddress(testRecv0))
        assertTrue(PoolAddress.isValidPayoutAddress(regRecv0))
        assertEquals(mainRecv0, PoolAddress.normalizePayoutAddress("  ${mainRecv0.uppercase()} \n"))
        assertFalse("Taproot disallowed for pool payouts", PoolAddress.isValidPayoutAddress(taprootAddr))
        assertFalse("Wrong HRP rejected", PoolAddress.isValidPayoutAddress(btcPq))
        assertFalse("Typo rejected", PoolAddress.isValidPayoutAddress(typoPq))
        assertFalse("Mixed case rejected", PoolAddress.isValidPayoutAddress(mixedPq))

        // PaymentUri
        assertEquals(mainRecv0, PaymentUri.parse(mainRecv0)?.address)
        assertEquals(mainRecv0, PaymentUri.parse("pcoin:$mainRecv0?amount=2.5")?.address)
        assertEquals(250_000_000L, PaymentUri.parse("pcoin:$mainRecv0?amount=2.5")?.amountSat)
        assertEquals(mainRecv0, PaymentUri.parse("PCOIN:${mainRecv0.uppercase()}")?.address)
        assertEquals(testRecv0, PaymentUri.parse("pcoin:${testRecv0.uppercase()}")?.address)
        assertEquals(regRecv0, PaymentUri.parse("pcoin:${regRecv0.uppercase()}")?.address)
        assertNull("Taproot disallowed in PaymentUri", PaymentUri.parse("pcoin:$taprootAddr"))
        assertNull("Wrong HRP rejected in PaymentUri", PaymentUri.parse("pcoin:$btcPq"))
        assertNull("Typo rejected in PaymentUri", PaymentUri.parse("pcoin:$typoPq"))
        assertNull("Mixed case rejected in PaymentUri", PaymentUri.parse("pcoin:$mixedPq"))

        // AddressBook
        assertTrue(AddressBook.isValidSegwitAddress(mainRecv0))
        assertTrue(AddressBook.isValidSegwitAddress(testRecv0))
        assertTrue(AddressBook.isValidSegwitAddress(regRecv0))
        assertFalse(AddressBook.isValidSegwitAddress(taprootAddr))
        assertFalse(AddressBook.isValidSegwitAddress(btcPq))
        assertFalse(AddressBook.isValidSegwitAddress(typoPq))
        assertFalse(AddressBook.isValidSegwitAddress(mixedPq))
        val book = AddressBook.upsert(emptyList(), mainRecv0, "Quantum Vault", 1L)
        assertEquals("Quantum Vault", AddressBook.labelFor(book, mainRecv0.uppercase()))
        assertNull(AddressBook.labelFor(book, mixedPq))
        val testBook = AddressBook.upsert(emptyList(), testRecv0, "Test PQ", 1L)
        assertEquals("Test PQ", AddressBook.labelFor(testBook, testRecv0.uppercase()))
        val regBook = AddressBook.upsert(emptyList(), regRecv0, "Reg PQ", 1L)
        assertEquals("Reg PQ", AddressBook.labelFor(regBook, regRecv0.uppercase()))

        // Dust threshold: 6,252 sat for pc1z / tpc1z / pcrt1z; 294 sat for pc1q
        assertEquals(6_252L, Amounts.PQ_V2_DUST_SAT)
        assertEquals(6_252L, Amounts.dustThresholdFor(mainRecv0))
        assertEquals(6_252L, Amounts.dustThresholdFor(mainRecv0.uppercase()))
        assertEquals(6_252L, Amounts.dustThresholdFor(testRecv0))
        assertEquals(6_252L, Amounts.dustThresholdFor(regRecv0))
        assertEquals(294L, Amounts.dustThresholdFor(v0Addr))
        assertTrue(Amounts.isDust(6_251L, mainRecv0))
        assertFalse(Amounts.isDust(6_252L, mainRecv0))
        assertTrue(Amounts.isDust(293L, v0Addr))
        assertFalse(Amounts.isDust(294L, v0Addr))
        assertTrue(Amounts.isDustForWitnessVersion(6_251L, isWitness = true, witnessVersion = 2))
        assertFalse(Amounts.isDustForWitnessVersion(6_252L, isWitness = true, witnessVersion = 2))

        // ForwardPolicy: accepts witness v2 once active, folds uppercase pc1z, allows PQ v2 vsize in verifyUserSend
        assertEquals(mainRecv0, ForwardPolicy.normalizeAddress("  PCOIN:${mainRecv0.uppercase()}?amount=1 "))
        assertEquals(testRecv0, ForwardPolicy.normalizeAddress(testRecv0.uppercase()))
        assertEquals(regRecv0, ForwardPolicy.normalizeAddress(regRecv0.uppercase()))
        assertEquals(
            ForwardPolicy.AddressVerdict.OK,
            ForwardPolicy.checkAddress(
                mainRecv0,
                ForwardPolicy.AddressFacts(
                    isValid = true, isWitness = true, witnessVersion = 2, pqV2Active = true,
                ),
                mainRecv0.takeLast(6),
            ),
        )
        assertEquals(
            ForwardPolicy.AddressVerdict.UNSPENDABLE_WITNESS,
            ForwardPolicy.checkAddress(
                mainRecv0,
                ForwardPolicy.AddressFacts(isValid = true, isWitness = true, witnessVersion = 3),
                null,
            ),
        )

        // PQ v2 spend with ~2,138 vB (fee 2,138 sat at 1 sat/vB) passes verifyUserSend when decoded.vsize is populated
        val pqTx = DecodedTx(
            txid = "5f231eb12685886f121cd5ca3b0ef48a5b3c72af96c822d5dc43b7b2c9676c0a",
            inputs = listOf(Outpoint("11".repeat(32), 0)),
            outputs = listOf(
                DecodedOut(mainRecv1, "522023d9726e133c12302617894e82bb4fcd1b116dc31ae85ecfb9624cc554f0f44d", 100_000_000L),
                DecodedOut(mainChg0, "5220c9687894b9e50f1829b7fca3259a234eb884c247caa8f1013feb425aa71571d2", 4_899_997_862L, isMine = true, isChange = true),
            ),
            vsize = 2138,
        )
        assertNull(
            ForwardPolicy.verifyUserSend(
                decoded = pqTx,
                destination = mainRecv1,
                expectedScriptHex = "522023d9726e133c12302617894e82bb4fcd1b116dc31ae85ecfb9624cc554f0f44d",
                expectedTxid = pqTx.txid,
                requestedSat = 100_000_000L,
                sendMax = false,
                inputValueSat = 5_000_000_000L,
                rateSatVb = 1.0,
            ),
        )
    }

    @Test
    fun descriptorOriginsGuardAndRedactionHandlePqV2() {
        val allowed = DescriptorInstaller.allowedOrigins("73c5da0a", PcoinDerivation.Network.MAINNET)
        assertEquals(
            setOf(
                "[73c5da0a/84h/9444h/0h]",
                "[73c5da0a/860h/9444h/0h]",
                "[73c5da0a/861h/9444h/0h]",
            ),
            allowed,
        )

        val pqDesc =
            "pqv2([73C5DA0A/860'/9444'/0']$mainEcdsaAcctXprv/0/*,[73c5da0a/861h/9444h/0h]$mainPqAcctXprv/0h/*h)"
        val parsedOrigins = DescriptorInstaller.originsIn(pqDesc)
        assertEquals(
            listOf("[73c5da0a/860h/9444h/0h]", "[73c5da0a/861h/9444h/0h]"),
            parsedOrigins,
        )
        assertTrue(parsedOrigins.all { it in allowed })

        val foreignPqDesc =
            "pqv2([deadbeef/860h/9444h/0h]$mainEcdsaAcctXprv/0/*,[73c5da0a/861h/9444h/0h]$mainPqAcctXprv/0h/*h)"
        assertTrue(DescriptorInstaller.originsIn(foreignPqDesc).any { it !in allowed })

        // Redact must strip xprvs and descriptor body from pqv2 error messages
        val redacted = Redact.text("importdescriptors: invalid descriptor \"$pqDesc\"")
        assertFalse("xprv survived redaction", redacted.contains("xprv"))
        assertFalse("fingerprint survived redaction", redacted.contains("73C5DA0A"))
        assertTrue("context preserved", redacted.contains("pqv2(<redacted>)"))
    }

    // --------------------------------------------------- negative test helper

    private fun encodeRawWithConst(hrp: String, version: Int, program: ByteArray, specConst: Int): String {
        val charset = "qpzry9x8gf2tvdw0s3jn54khce6mua7l"
        val gen = intArrayOf(0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3)
        var acc = 0
        var bits = 0
        val data = ArrayList<Int>()
        data.add(version)
        for (b in program) {
            acc = (acc shl 8) or (b.toInt() and 0xFF)
            bits += 8
            while (bits >= 5) {
                bits -= 5
                data.add((acc ushr bits) and 31)
            }
        }
        if (bits > 0) data.add((acc shl (5 - bits)) and 31)

        val hrpExp = IntArray(hrp.length * 2 + 1)
        for (i in hrp.indices) {
            hrpExp[i] = hrp[i].code ushr 5
            hrpExp[i + hrp.length + 1] = hrp[i].code and 31
        }
        val values = hrpExp + data.toIntArray() + IntArray(6)
        var chk = 1
        for (v in values) {
            val top = chk ushr 25
            chk = ((chk and 0x1ffffff) shl 5) xor v
            for (i in 0 until 5) if (((top ushr i) and 1) != 0) chk = chk xor gen[i]
        }
        val mod = chk xor specConst
        val sb = StringBuilder(hrp).append('1')
        for (v in data) sb.append(charset[v])
        for (i in 0 until 6) sb.append(charset[(mod ushr (5 * (5 - i))) and 31])
        return sb.toString()
    }

    companion object {
        private const val STAR = "*"
    }
}
