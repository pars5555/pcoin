import XCTest
@testable import PCoinKit

/// Canonical PCoin SegWit v2 Post-Quantum (`pc1z...`) test vectors, pinned
/// against `doc/pq-v2-test-vectors.json` (verified against C++ consensus).
final class PqV2VectorsTests: XCTestCase {

    private let burnPhrase =
        "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"

    private func bip39() throws -> Bip39 { try Bip39.english() }

    private func fixedVectorTx() -> (tx: Transaction, spentOutputs: [Transaction.Output]) {
        let inScript = [UInt8](
            hex: "5220f8ff5b0e3c3ee6c1223828b05fb91bbac662dc6efdf4dac479ad025ae678ccad"
        )!
        let out0Script = [UInt8](
            hex: "522023d9726e133c12302617894e82bb4fcd1b116dc31ae85ecfb9624cc554f0f44d"
        )!
        let out1Script = [UInt8](
            hex: "5220c9687894b9e50f1829b7fca3259a234eb884c247caa8f1013feb425aa71571d2"
        )!

        let tx = Transaction(
            inputs: [
                Transaction.Input(
                    outpoint: Transaction.OutPoint(
                        txid: String(repeating: "11", count: 32),
                        vout: 0
                    ),
                    sequence: 4_294_967_293 // 0xFFFFFFFD
                )
            ],
            outputs: [
                Transaction.Output(valueSat: 100_000_000, scriptPubKey: out0Script),
                Transaction.Output(valueSat: 4_899_990_000, scriptPubKey: out1Script),
            ],
            version: 2,
            lockTime: 0
        )
        let spent = [Transaction.Output(valueSat: 5_000_000_000, scriptPubKey: inScript)]
        return (tx, spent)
    }

    // MARK: - 1. HKDF, BIP-32 account keys, SLH-DSA keygen & Bech32m pc1z addresses

    /// Before `pqWitnessV2Height` a `pc1z...` output is anyone-can-spend, and an
    /// unknown height is not permission to create one.
    func testPqV2IsNotActiveBeforeItsBlock() {
        XCTAssertEqual(Address.pqV2ActivationHeight, 24_000)
        for h: Int? in [nil, 0, 22_178, 23_999] {
            XCTAssertFalse(Address.pqV2IsActive(atHeight: h), "\(String(describing: h))")
        }
        XCTAssertTrue(Address.pqV2IsActive(atHeight: 24_000))
        XCTAssertTrue(Address.pqV2IsActive(atHeight: 30_000))
    }

    func testMainnetPqV2DerivationsMatchCanonicalVectors() throws {
        let b = try bip39()
        let words = Bip39.splitWords(burnPhrase)
        let keys = try PcoinDerivation.accountKeys(
            bip39: b, mnemonic: words, network: .mainnet
        )
        defer { keys.wipe() }

        XCTAssertEqual(keys.masterFingerprintHex, "73c5da0a")
        XCTAssertEqual(
            keys.pqEcdsaAccountXprv(),
            "xprv9y1SUvAAzaiFUpZnPAKtJkxS67kXSDmnj9A2zcLQXhGQ822ghpyverDRRYgq8yK5zjyAEFweokEqEwBBFYqifpQX9e3gHJrM5ZHjyJbnABs",
            "m/860'/9444'/0' xprv"
        )
        XCTAssertEqual(
            keys.pqSeedAccountXprv(),
            "xprv9xhotiWNNka6sUJ7V7EbkHuJLMWVXLV4BfADcTBGf1z5ZnRxuaD6Wt3gxveHjeKJhdEJkuCzxs2NnfbosCVWjrMjfzFYbfyGtXd175J3AuK",
            "m/861'/9444'/0' xprv"
        )

        // Receive 0: m/860'/9444'/0'/0/0 + m/861'/9444'/0'/0'/0'
        let recv0 = try keys.pqKeyPair(chain: 0, index: 0)
        defer { recv0.wipe() }
        XCTAssertEqual(
            recv0.ecdsaPrivKey.hex,
            "ba5b46d6faa6778af10d829f55392ab51d1b0d644512f9c14604ec8b27859e3f"
        )
        XCTAssertEqual(
            recv0.ecdsaPubKey.hex,
            "0295ef4a2d9f3211936c6304c27edec3b4a39b103dbcda4e0cae9c94fe60c2f1f2"
        )
        XCTAssertEqual(
            recv0.pqPublicKey.hex,
            "b9e3e955d9bcc32fab24f27d85eaa5ee6f69abbe253afdc88a4ad8fb4a60d4c0"
        )
        XCTAssertEqual(
            recv0.pqSecretKey.hex,
            "7f116888075f151ef7006d7bf72ab0bd0eb5cdd208eaa9f72f87aa38187260a0"
                + "b9e3e955d9bcc32fab24f27d85eaa5ee6f69abbe253afdc88a4ad8fb4a60d4c0"
        )
        XCTAssertEqual(
            recv0.program32.hex,
            "f8ff5b0e3c3ee6c1223828b05fb91bbac662dc6efdf4dac479ad025ae678ccad"
        )
        XCTAssertEqual(
            try keys.pqAddress(chain: 0, index: 0),
            "pc1zlrl4kr3u8mnvzg3c9zc9lwgmhtrx9hrwlh6d43re45p94encejks6eh4w9"
        )
        XCTAssertEqual(
            try keys.pqReceiveAddress(),
            "pc1zlrl4kr3u8mnvzg3c9zc9lwgmhtrx9hrwlh6d43re45p94encejks6eh4w9"
        )

        // Direct HKDF check for receive 0 pq_bip32_privkey -> pq_hkdf_seed
        let hkdfSeed0 = SlhDsa.deriveSeedFromKey(
            [UInt8](hex: "3084a1fa9dcaf04e6dfa98c2c42e48b9f8674828d2b9e8f51cd29efb354482fd")!
        )
        XCTAssertEqual(
            hkdfSeed0.hex,
            "7f116888075f151ef7006d7bf72ab0bd0eb5cdd208eaa9f72f87aa38187260a0"
                + "b9e3e955d9bcc32fab24f27d85eaa5ee"
        )

        // Receive 1: m/860'/9444'/0'/0/1 + m/861'/9444'/0'/0'/1'
        let recv1 = try keys.pqKeyPair(chain: 0, index: 1)
        defer { recv1.wipe() }
        XCTAssertEqual(
            recv1.ecdsaPrivKey.hex,
            "b95e06177d01050520ad2f46eef50c16aff0227bc22fdf233982092c9e0c22dc"
        )
        XCTAssertEqual(
            recv1.ecdsaPubKey.hex,
            "03a81d271492291635feb3991c5a075d316c61a3591834e083e4a4f9cb934851cb"
        )
        XCTAssertEqual(
            recv1.pqPublicKey.hex,
            "79434a838dd7ab74b34a86d7536b185c1bc385402e41e060896b8588bf7ca159"
        )
        XCTAssertEqual(
            recv1.program32.hex,
            "23d9726e133c12302617894e82bb4fcd1b116dc31ae85ecfb9624cc554f0f44d"
        )
        XCTAssertEqual(
            try keys.pqAddress(chain: 0, index: 1),
            "pc1zy0vhymsn8sfrqfsh398g9w60e5d3zmwrrt59anaevfxv248s73xs5edxua"
        )

        // Change 0: m/860'/9444'/0'/1/0 + m/861'/9444'/0'/1'/0'
        let chg0 = try keys.pqKeyPair(chain: 1, index: 0)
        defer { chg0.wipe() }
        XCTAssertEqual(
            chg0.ecdsaPrivKey.hex,
            "6018be9643b9256d3a0402bac79c5a1d99a4227bbeb7ca9ffe2bb842f8633667"
        )
        XCTAssertEqual(
            chg0.ecdsaPubKey.hex,
            "03d189af9b46d0b4d54637d3bb6ccf5c6bb970c9ac3b131303cf85ec8fb510c714"
        )
        XCTAssertEqual(
            chg0.pqPublicKey.hex,
            "d779438e67be0151229d2eb8825c1971f6de293cedad9b57f78c402fbed13e96"
        )
        XCTAssertEqual(
            chg0.program32.hex,
            "c9687894b9e50f1829b7fca3259a234eb884c247caa8f1013feb425aa71571d2"
        )
        XCTAssertEqual(
            try keys.pqAddress(chain: 1, index: 0),
            "pc1ze958399eu583s2dhlj3jtx3rf6ugfsj8e250zqfladp94fc4w8fqern6z2"
        )

        // Descriptor format check
        let descExt = keys.pqDescriptor(chain: 0)
        XCTAssertTrue(descExt.hasPrefix("pqv2([73c5da0a/860h/9444h/0h]"))
        XCTAssertTrue(descExt.contains("/0/*,[73c5da0a/861h/9444h/0h]"))
        XCTAssertTrue(descExt.hasSuffix("/0h/*h)"))
        XCTAssertEqual(keys.pqDescriptorWithChecksum(chain: 0).split(separator: "#").last?.count, 8)
    }

    func testTestnetAndRegtestPqV2DerivationsMatchCanonicalVectors() throws {
        let b = try bip39()
        let words = Bip39.splitWords(burnPhrase)

        let testKeys = try PcoinDerivation.accountKeys(
            bip39: b, mnemonic: words, network: .testnet
        )
        defer { testKeys.wipe() }

        XCTAssertEqual(
            testKeys.pqEcdsaAccountXprv(),
            "tprv8gkYnTcrAJeqZdTpwjdEADKjL6WMUiJzdBRp7AzdgMRWcG2FdvhAnLm6ZPnwzea9My1ZzXKXiy98DvzpZDvAxZuuUYpSKZghKionVfrd6k4",
            "m/860'/1'/0' tprv"
        )
        XCTAssertEqual(
            testKeys.pqSeedAccountXprv(),
            "tprv8gNMwdqSg4iAP1CdFZ9JTJBnbu7BBuANLFTmkE63ipfyfkBXkpFmLQda4ynCFP6Bi9myDWgMERvxP2TA4Z7wMBv2gppocdX6Lhccxizy39M",
            "m/861'/1'/0' tprv"
        )
        XCTAssertEqual(
            try testKeys.pqAddress(chain: 0, index: 0),
            "tpc1zhprxdv8wzhh3r4ggvg2ytrk7kfwl9aygzfq6r5h4w8n52n4d65yqav6a7m"
        )
        XCTAssertEqual(
            try testKeys.pqAddress(chain: 0, index: 1),
            "tpc1zz4lsmtu5epmt79x63vnjwk9v6azzgx4qj6krh9ndf0ktf7kkg2us0gj97m"
        )
        XCTAssertEqual(
            try testKeys.pqAddress(chain: 1, index: 0),
            "tpc1ztxn2hua502tveyypd226gjwz0j89td7xgr4qmah77wxk9fvr5naq9jnq7a"
        )

        let regKeys = try PcoinDerivation.accountKeys(
            bip39: b, mnemonic: words, network: .regtest
        )
        defer { regKeys.wipe() }

        XCTAssertEqual(
            try regKeys.pqAddress(chain: 0, index: 0),
            "pcrt1zhprxdv8wzhh3r4ggvg2ytrk7kfwl9aygzfq6r5h4w8n52n4d65yqqy8mlw"
        )
        XCTAssertEqual(
            try regKeys.pqAddress(chain: 0, index: 1),
            "pcrt1zz4lsmtu5epmt79x63vnjwk9v6azzgx4qj6krh9ndf0ktf7kkg2usjq0rlw"
        )
        XCTAssertEqual(
            try regKeys.pqAddress(chain: 1, index: 0),
            "pcrt1ztxn2hua502tveyypd226gjwz0j89td7xgr4qmah77wxk9fvr5naqc6wxlg"
        )
    }

    // MARK: - 2. Sighash.witnessV2PQ (all 4 canonical vectors + edge cases)

    func testWitnessV2PQSighashVectors() throws {
        let (tx, spent) = fixedVectorTx()

        XCTAssertEqual(
            try Sighash.witnessV2PQ(tx: tx, inputIndex: 0, spentOutputs: spent, hashType: .all).hex,
            "0a552f8ea150f0c5e272474f11ed80f60a653d5c75dec1e18007183689db3210",
            "SIGHASH_ALL"
        )
        XCTAssertEqual(
            try Sighash.witnessV2PQ(tx: tx, inputIndex: 0, spentOutputs: spent, hashType: .none).hex,
            "7fba5277024c012a85ee7673a1c77f7cfb6d96a5d87f46b92e1590d2ba026da6",
            "SIGHASH_NONE"
        )
        XCTAssertEqual(
            try Sighash.witnessV2PQ(tx: tx, inputIndex: 0, spentOutputs: spent, hashType: .single).hex,
            "48700cabcfc4e1a83bc1117201fa917c796a1c0d51c43c228becd79b5963ec67",
            "SIGHASH_SINGLE"
        )
        XCTAssertEqual(
            try Sighash.witnessV2PQ(
                tx: tx, inputIndex: 0, spentOutputs: spent, hashType: .allAnyoneCanPay
            ).hex,
            "eb3ab1de26dc5f0eade1dbfcd4713abaee8a5d231748b977ded862a6c3b0b96f",
            "SIGHASH_ALL|ANYONECANPAY"
        )

        // 0x00 is rejected (no SIGHASH_DEFAULT alias in PQ v2)
        XCTAssertThrowsError(
            try Sighash.witnessV2PQ(tx: tx, inputIndex: 0, spentOutputs: spent, hashTypeByte: 0x00)
        ) { err in
            XCTAssertEqual(err as? Sighash.Error, .invalidHashType(0x00))
        }
    }

    // MARK: - 3. Deterministic SLH-DSA-SHA2-128s sign & verify canonical vector

    func testDeterministicSlhDsaSignatureMatchesCanonicalVector() throws {
        let seed = [UInt8](
            hex: "7f116888075f151ef7006d7bf72ab0bd0eb5cdd208eaa9f72f87aa38187260a0"
                + "b9e3e955d9bcc32fab24f27d85eaa5ee"
        )!
        let (pk, sk) = try SlhDsa.keygenFromSeed(seed)
        XCTAssertEqual(pk.count, SlhDsa.publicKeySize)
        XCTAssertEqual(sk.count, SlhDsa.secretKeySize)
        XCTAssertEqual(
            pk.hex,
            "b9e3e955d9bcc32fab24f27d85eaa5ee6f69abbe253afdc88a4ad8fb4a60d4c0"
        )

        let sighashAll = [UInt8](
            hex: "0a552f8ea150f0c5e272474f11ed80f60a653d5c75dec1e18007183689db3210"
        )!
        let sig = try SlhDsa.sign(
            message: sighashAll,
            context: SlhDsa.sigContext,
            secretKey: sk,
            optRand: nil // deterministic: addrnd = pk_seed
        )

        XCTAssertEqual(sig.count, SlhDsa.signatureSize)
        XCTAssertEqual(
            Hashes.sha256(sig).hex,
            "80f4cf4ca2f65a90917e7de0edd675934fef59f859d096c8a8be84e60d0753d3",
            "exact deterministic SLH-DSA signature SHA-256"
        )
        XCTAssertEqual(
            Array(sig.prefix(64)).hex,
            "c18bbf8275ca66f3024fe873e74feca42b57a01fe10c58ed2965ecf5719fe230"
                + "369ddadc97eeab84b8468f4f1c1060599b5c3724b6838c33333a43a8560f85d0",
            "first 64 bytes of deterministic SLH-DSA signature"
        )
        XCTAssertEqual(
            Array(sig.suffix(64)).hex,
            "17b5d59b7880109d2d753f120a6043e44978fb71dce56d259579dcbe8c90b547"
                + "153f2f1c9dca618c0336a744f069a458538c645391eaa70aa887ffc15512b479",
            "last 64 bytes of deterministic SLH-DSA signature"
        )

        // Verification succeeds with matching message & context
        XCTAssertTrue(SlhDsa.verify(
            message: sighashAll, context: SlhDsa.sigContext, signature: sig, publicKey: pk
        ))

        // Bit-flip in signature fails verification
        var badSig = sig
        badSig[100] ^= 0x01
        XCTAssertFalse(SlhDsa.verify(
            message: sighashAll, context: SlhDsa.sigContext, signature: badSig, publicKey: pk
        ))

        // Wrong context fails verification
        XCTAssertFalse(SlhDsa.verify(
            message: sighashAll, context: Array("wrong-context".utf8), signature: sig, publicKey: pk
        ))
    }

    // MARK: - 4. Address.swift, Bech32m, Dust Limits, PaymentUri, Explorer Fees

    func testPqV2AddressParsingAndRejections() throws {
        let mainAddr = "pc1zlrl4kr3u8mnvzg3c9zc9lwgmhtrx9hrwlh6d43re45p94encejks6eh4w9"
        let parsed = try Address.parse(mainAddr, network: .mainnet).get()
        XCTAssertEqual(parsed.text, mainAddr)
        XCTAssertTrue(parsed.isPqV2)
        XCTAssertFalse(parsed.isNativeSegwitV0)
        XCTAssertEqual(parsed.dustLimitSat, 6_252)
        XCTAssertEqual(parsed.estimatedOutputVbytes, 43)
        XCTAssertEqual(
            parsed.scriptPubKey.hex,
            "5220f8ff5b0e3c3ee6c1223828b05fb91bbac662dc6efdf4dac479ad025ae678ccad"
        )

        // Uppercase QR form folds to lowercase
        let upper = try Address.parse(mainAddr.uppercased(), network: .mainnet).get()
        XCTAssertEqual(upper.text, mainAddr)

        // Testnet & regtest decoding + cross-network rejection
        let testAddr = "tpc1zhprxdv8wzhh3r4ggvg2ytrk7kfwl9aygzfq6r5h4w8n52n4d65yqav6a7m"
        let regAddr = "pcrt1zhprxdv8wzhh3r4ggvg2ytrk7kfwl9aygzfq6r5h4w8n52n4d65yqqy8mlw"
        XCTAssertTrue(try Address.parse(testAddr, network: .testnet).get().isPqV2)
        XCTAssertTrue(try Address.parse(regAddr, network: .regtest).get().isPqV2)
        if case .failure(let f) = Address.parse(testAddr, network: .mainnet) {
            XCTAssertEqual(f, .wrongNetwork(detail: "tpc"))
        } else {
            XCTFail("tpc1z address must fail on mainnet")
        }

        // Mixed case rejected
        let mixed = "pc1ZLRL4kr3u8mnvzg3c9zc9lwgmhtrx9hrwlh6d43re45p94encejks6eh4w9"
        if case .failure(let f) = Address.parse(mixed, network: .mainnet) {
            XCTAssertEqual(f, .badChecksum)
        } else {
            XCTFail("mixed case pc1z address must be rejected")
        }

        // Wrong witness program length (20 bytes instead of 32 bytes for witness v2) rejected
        let wrongLenV2 = try XCTUnwrap(
            Bech32.encodeWitness(hrp: "pc", version: 2, program: [UInt8](repeating: 0x42, count: 20))
        )
        if case .failure(let f) = Address.parse(wrongLenV2, network: .mainnet) {
            XCTAssertEqual(f, .malformedProgram)
        } else {
            XCTFail("20-byte witness v2 address must be rejected as malformedProgram")
        }

        // Wrong checksum spec (Bech32 v0 checksum const=1 on witness v2) rejected
        // Flip the final checksum character so it fails Bech32m verification
        var badSpec = Array(mainAddr)
        badSpec[badSpec.count - 1] = badSpec.last == "q" ? "p" : "q"
        if case .failure(let f) = Address.parse(String(badSpec), network: .mainnet) {
            XCTAssertEqual(f, .badChecksum)
        } else {
            XCTFail("corrupted checksum must be rejected")
        }

        // P2WPKH dust limit stays 294 sat
        let v0Addr = try Address.parse("pc1qj7lccmpqhdgg6enh503hqqyx244e49yespm8pf").get()
        XCTAssertEqual(v0Addr.dustLimitSat, 294)
        XCTAssertEqual(v0Addr.estimatedOutputVbytes, 31)

        // PaymentUri handles pcoin:pc1z... and uppercase PC1Z...
        let uri = PaymentUri.parse("pcoin:\(mainAddr)?amount=1.25")
        XCTAssertEqual(uri?.address, mainAddr)
        XCTAssertEqual(uri?.amountSat, 125_000_000)
        XCTAssertEqual(PaymentUri.parse("PCOIN:\(mainAddr.uppercased())")?.address, mainAddr)
    }

    func testExplorerFeesResponseParsesPqV2DustThresholdAndDefaultsTo6252() throws {
        let d = JSONDecoder()
        d.keyDecodingStrategy = .convertFromSnakeCase

        let withPqJson = """
        {
          "index":{"chain":"main","status":"ok","indexed_height":10000,"stale":false,"node_reachable":true,"blocks_behind_now":0},
          "dust_thresholds_sat":{"p2wpkh":294,"p2tr":301,"p2pkh":546,"p2sh":540,"p2wsh":330,"pqv2":6252}
        }
        """
        let withPq = try d.decode(FeesResponse.self, from: Data(withPqJson.utf8))
        XCTAssertEqual(withPq.pqv2DustSat, 6_252)
        XCTAssertEqual(withPq.p2wpkhDustSat, 294)

        let legacyJson = """
        {
          "index":{"chain":"main","status":"ok","indexed_height":10000,"stale":false,"node_reachable":true,"blocks_behind_now":0},
          "dust_thresholds_sat":{"p2wpkh":294}
        }
        """
        let legacy = try d.decode(FeesResponse.self, from: Data(legacyJson.utf8))
        XCTAssertEqual(legacy.pqv2DustSat, 6_252, "defaults to 6252 when omitted by older explorer")
    }

    // MARK: - 5. End-to-end TxBuilder: pc1q -> pc1z migration & pc1z -> pc1z spend

    func testEndToEndMigratePc1qToPc1zAndSpendPc1z() throws {
        let b = try bip39()
        let words = Bip39.splitWords(burnPhrase)
        let keys = try PcoinDerivation.accountKeys(
            bip39: b, mnemonic: words, network: .mainnet
        )
        defer { keys.wipe() }

        let classicalAddr = try Address.parse(try keys.address(chain: 0, index: 0)).get()
        let pqAddr0 = try Address.parse(try keys.pqAddress(chain: 0, index: 0)).get()
        let pqAddr1 = try Address.parse(try keys.pqAddress(chain: 0, index: 1)).get()
        let pqChange0 = try keys.pqAddress(chain: 1, index: 0)

        // Dust guard: 6251 sat to pc1z... must be rejected, 6252 sat accepted
        let classicalUtxo = SpendableUtxo(
            outpoint: Transaction.OutPoint(txid: String(repeating: "aa", count: 32), vout: 0),
            valueSat: 500_000_000,
            scriptPubKey: classicalAddr.scriptPubKey,
            chain: 0,
            index: 0,
            confirmations: 6,
            isCoinbase: false,
            spendableAccordingToIndex: true,
            scriptKind: .p2wpkh
        )
        XCTAssertThrowsError(try TxBuilder.plan(
            utxos: [classicalUtxo],
            to: pqAddr0,
            amountSat: 6_251,
            feeRate: .normal,
            changeAddress: try keys.address(chain: 1, index: 0),
            keys: keys
        )) { err in
            XCTAssertEqual(err as? SendPlanError, .amountIsDust(6_251))
        }

        // 1. Migrate pc1q -> pc1z via planMigrateToPqV2
        let migratePlan = try TxBuilder.planMigrateToPqV2(
            utxos: [classicalUtxo],
            to: pqAddr0,
            feeRate: .normal,
            keys: keys
        )
        XCTAssertTrue(migratePlan.sendsEverything)
        XCTAssertEqual(migratePlan.signed.inputs.count, 1)
        XCTAssertEqual(migratePlan.signed.outputs.count, 1)
        XCTAssertEqual(migratePlan.signed.outputs[0].scriptPubKey, pqAddr0.scriptPubKey)
        XCTAssertEqual(migratePlan.signed.inputs[0].witness.count, 2, "P2WPKH input has 2 witness items")
        XCTAssertGreaterThanOrEqual(migratePlan.feeSat, Int64(migratePlan.vsize))

        // 2. Spend the newly created pc1z UTXO to another pc1z address with pc1z change
        let pqUtxo = SpendableUtxo(
            outpoint: Transaction.OutPoint(txid: migratePlan.txid, vout: 0),
            valueSat: migratePlan.amountSat,
            scriptPubKey: pqAddr0.scriptPubKey,
            chain: 0,
            index: 0,
            confirmations: 1,
            isCoinbase: false,
            spendableAccordingToIndex: true,
            scriptKind: .pqv2
        )
        let pqSpendPlan = try TxBuilder.plan(
            utxos: [pqUtxo],
            to: pqAddr1,
            amountSat: 100_000_000,
            feeRate: .normal,
            changeAddress: pqChange0,
            keys: keys
        )

        XCTAssertEqual(pqSpendPlan.signed.inputs.count, 1)
        XCTAssertEqual(pqSpendPlan.signed.outputs.count, 2)
        // 1 PQ input + 2 PQ outputs ~= 2138 vB (matches regtest_mempool_accept_proof)
        XCTAssertTrue((2135...2142).contains(pqSpendPlan.vsize), "got vsize \(pqSpendPlan.vsize)")
        XCTAssertGreaterThanOrEqual(pqSpendPlan.feeSat, Int64(pqSpendPlan.vsize))

        // Inspect and independently verify the 4-item hybrid witness
        let witness = pqSpendPlan.signed.inputs[0].witness
        XCTAssertEqual(witness.count, 4, "PQ v2 witness has 4 items")
        let ecdsaSigFull = witness[0]
        let ecdsaPk = witness[1]
        let pqSigFull = witness[2]
        let pqPk = witness[3]

        XCTAssertEqual(ecdsaSigFull.last, Sighash.HashType.all.rawValue)
        XCTAssertEqual(ecdsaPk.count, 33)
        XCTAssertEqual(pqSigFull.count, SlhDsa.signatureSize + 1)
        XCTAssertEqual(pqSigFull.last, Sighash.HashType.all.rawValue)
        XCTAssertEqual(pqPk.count, SlhDsa.publicKeySize)

        let expectedProg = try SlhDsa.computePqV2Program(ecdsaPubKey: ecdsaPk, pqPubKey: pqPk)
        XCTAssertEqual([0x52, 0x20] + expectedProg, pqAddr0.scriptPubKey)

        let sighash = try Sighash.witnessV2PQ(
            tx: pqSpendPlan.signed,
            inputIndex: 0,
            spentOutputs: [Transaction.Output(valueSat: pqUtxo.valueSat, scriptPubKey: pqUtxo.scriptPubKey)],
            hashType: .all
        )
        XCTAssertTrue(Secp256k1.verifyDER(
            signature: Array(ecdsaSigFull.dropLast()),
            messageHash: sighash,
            publicKey: ecdsaPk
        ))
        XCTAssertTrue(SlhDsa.verify(
            message: sighash,
            context: SlhDsa.sigContext,
            signature: Array(pqSigFull.dropLast()),
            publicKey: pqPk
        ))

        // 3. Mixed transaction: spend both a pc1q UTXO and a pc1z UTXO together!
        let mixedPlan = try TxBuilder.plan(
            utxos: [classicalUtxo, pqUtxo],
            to: pqAddr1,
            amountSat: nil, // sweep both
            feeRate: .normal,
            changeAddress: nil,
            keys: keys
        )
        XCTAssertEqual(mixedPlan.signed.inputs.count, 2)
        let witCounts = Set(mixedPlan.signed.inputs.map { $0.witness.count })
        XCTAssertEqual(witCounts, [2, 4], "mixed tx must contain one 2-item P2WPKH and one 4-item PQ v2 witness")
        XCTAssertGreaterThanOrEqual(mixedPlan.feeSat, Int64(mixedPlan.vsize))
    }
}
