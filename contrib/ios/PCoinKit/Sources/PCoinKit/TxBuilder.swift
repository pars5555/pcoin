import Foundation

/// A spendable output, as the explorer reports it and as the wallet knows it.
public struct SpendableUtxo: Equatable {

    /// Which signing scheme spends this output.
    public enum ScriptKind: Equatable, Hashable, Sendable {
        /// SegWit v0 P2WPKH (`0x00 0x14 <20B>`, `pc1q...`, `m/84'/coin'/0'/chain/index`).
        case p2wpkh
        /// SegWit v2 Post-Quantum hybrid (`0x52 0x20 <32B>`, `pc1z...`, `m/860'` + `m/861'`).
        case pqv2
        /// Any other scriptPubKey this wallet cannot sign.
        case unknown

        public static func infer(from scriptPubKey: [UInt8]) -> ScriptKind {
            if scriptPubKey.count == 22, scriptPubKey[0] == 0x00, scriptPubKey[1] == 0x14 {
                return .p2wpkh
            }
            if scriptPubKey.count == 34, scriptPubKey[0] == 0x52, scriptPubKey[1] == 0x20 {
                return .pqv2
            }
            return .unknown
        }
    }

    public let outpoint: Transaction.OutPoint
    public let valueSat: Int64
    public let scriptPubKey: [UInt8]
    /// Where in the key tree the key for this output lives.
    public let chain: UInt32
    public let index: UInt32
    public let confirmations: Int
    public let isCoinbase: Bool
    /// The explorer own view: mature, not already spent by something in the
    /// mempool, and confirmed.
    public let spendableAccordingToIndex: Bool
    /// Signing scheme for this UTXO (`.p2wpkh` for `pc1q...`, `.pqv2` for `pc1z...`).
    public let scriptKind: ScriptKind

    public init(
        outpoint: Transaction.OutPoint,
        valueSat: Int64,
        scriptPubKey: [UInt8],
        chain: UInt32,
        index: UInt32,
        confirmations: Int,
        isCoinbase: Bool,
        spendableAccordingToIndex: Bool,
        scriptKind: ScriptKind? = nil
    ) {
        self.outpoint = outpoint
        self.valueSat = valueSat
        self.scriptPubKey = scriptPubKey
        self.chain = chain
        self.index = index
        self.confirmations = confirmations
        self.isCoinbase = isCoinbase
        self.spendableAccordingToIndex = spendableAccordingToIndex
        self.scriptKind = scriptKind ?? ScriptKind.infer(from: scriptPubKey)
    }

    /// The 20-byte key hash, for the P2WPKH scriptCode. nil if this is not a
    /// P2WPKH output.
    public var pubKeyHash: [UInt8]? {
        guard scriptPubKey.count == 22, scriptPubKey[0] == 0x00, scriptPubKey[1] == 0x14 else {
            return nil
        }
        return Array(scriptPubKey[2...])
    }

    /// The 32-byte witness program for a SegWit v2 PQ output (`0x52 0x20 <32B>`).
    /// nil if this is not a PQ v2 output.
    public var pqV2Program: [UInt8]? {
        guard scriptPubKey.count == 34, scriptPubKey[0] == 0x52, scriptPubKey[1] == 0x20 else {
            return nil
        }
        return Array(scriptPubKey[2...])
    }

    /// True when this UTXO has a script shape this wallet knows how to sign.
    public var isSignable: Bool {
        switch scriptKind {
        case .p2wpkh: return pubKeyHash != nil
        case .pqv2: return pqV2Program != nil
        case .unknown: return false
        }
    }
}

/// The three fixed rates the send screen offers, in satoshi per vbyte.
///
/// Fixed rather than estimated, exactly as on Android, and the wording there
/// says so: "Fixed rates: 1, 5 or 20 sat per vbyte." This chain has almost no
/// fee market, `estimatesmartfee` has nothing to learn from, and PCOIN.md 6.5
/// records that a node wallet here needs `fallbackfee` set for precisely that
/// reason. Three honest constants beat an estimator with no data.
public enum FeeRate: Int, CaseIterable, Equatable {
    case normal = 1
    case fast = 5
    case veryFast = 20

    public var satPerVbyte: Int64 { Int64(rawValue) }
}

/// A transaction that has been built and signed but NOT broadcast.
///
/// Every number on it is measured from the real bytes, not estimated. The review
/// screen says "These are the real figures from the transaction that was just
/// built", and that has to be true.
public struct PlannedSend {
    public let signed: Transaction
    public let destination: Address
    public let amountSat: Int64
    public let feeSat: Int64
    /// nil when the send left no change, either because it was a send-everything
    /// or because the change would have been dust and went to the fee instead.
    public let changeSat: Int64?
    public let changeAddress: String?
    public let inputs: [SpendableUtxo]
    public let sendsEverything: Bool

    public var vsize: Int { signed.vsize }
    public var leavesWalletSat: Int64 { amountSat + feeSat }
    public var rawHex: String { signed.serialized().hex }
    public var txid: String { signed.txid }

    /// The rate actually paid. Always at or above the requested rate; see the
    /// convergence note in `TxBuilder.plan`.
    public var effectiveSatPerVbyte: Double { Double(feeSat) / Double(vsize) }
}

public enum SendPlanError: Swift.Error, Equatable {
    case noSpendableCoins
    case insufficientFunds(neededSat: Int64, availableSat: Int64)
    /// The amount itself is below the dust threshold.
    case amountIsDust(Int64)
    /// Sending everything, but the fee would eat all of it.
    case feeExceedsBalance(feeSat: Int64, availableSat: Int64)
    case unsignableInput(Transaction.OutPoint)
    case signingFailed
    /// The signature this wallet just produced does not verify. Never seen; the
    /// check exists so it can never be broadcast if it ever is.
    case selfCheckFailed
}

/// Builds and signs a spend.
///
/// COIN SELECTION IS DELIBERATELY BORING. Largest-first, with a single-output
/// shortcut when one coin covers the payment on its own. It is not Core
/// branch-and-bound and does not try to avoid change: predictable beats clever
/// for something a person is about to confirm, and a selection nobody can
/// explain is a selection nobody can review.
public enum TxBuilder {

    /// A P2WPKH witness is two items: the signature (DER + one sighash byte)
    /// and the compressed public key. 72 is the largest a low-S DER signature
    /// plus its sighash byte reaches, so estimating with it can only ever
    /// overshoot, and an overshoot is a fee slightly too high rather than a
    /// transaction nobody relays.
    static let maxWitnessBytesPerP2wpkhInput = 1 + 1 + 72 + 1 + 33
    static let maxWitnessBytesPerInput = maxWitnessBytesPerP2wpkhInput

    /// A SegWit v2 Post-Quantum witness is four items:
    /// `[ecdsa_sig (<=72B), ecdsa_pk (33B), slh_sig || hashtype (7857B), pq_pk (32B)]`.
    /// Serialized witness byte size:
    /// `1 (count=4) + (1 + 72) + (1 + 33) + (3 + 7857) + (1 + 32) = 8001` bytes.
    static let maxWitnessBytesPerPqV2Input =
        1 + (1 + 72) + (1 + 33) + (3 + SlhDsa.signatureSize + 1) + (1 + SlhDsa.publicKeySize)

    /// Per-input and per-output size constants used in fee and dust accounting.
    public static let p2wpkhInputVbytes = 68
    public static let pqV2InputVbytes = 2041
    public static let p2wpkhOutputBytes = 31
    public static let pqV2OutputBytes = 43

    /// Minimum confirmations before this wallet will spend a coin.
    ///
    /// A DIVERGENCE FROM ANDROID, and a deliberate one. Bitcoin Core defaults
    /// `spendzeroconfchange` to true, so the node inside the Android app will
    /// spend its own change the moment it is broadcast. This wallet has no node
    /// and therefore no way to be sure an unconfirmed output is its own change
    /// rather than an incoming payment somebody can still replace -- and
    /// PCoin reorgs routinely (doc/ENGINEERING-INVARIANTS.md). One confirmation is the
    /// smallest gate that makes the question answerable at all.
    public static let minConfirmationsToSpend = 1

    public static func spendable(_ utxos: [SpendableUtxo]) -> [SpendableUtxo] {
        utxos.filter {
            $0.spendableAccordingToIndex
                && $0.confirmations >= minConfirmationsToSpend
                && $0.isSignable
        }
    }

    /// Convenience overload that wires both BIP-84 (`pc1q...`) and PQ v2 (`pc1z...`)
    /// signers directly from `AccountKeys`.
    public static func plan(
        utxos allUtxos: [SpendableUtxo],
        to destination: Address,
        amountSat: Int64?,
        feeRate: FeeRate,
        changeAddress: String?,
        keys: PcoinDerivation.AccountKeys
    ) throws -> PlannedSend {
        try plan(
            utxos: allUtxos,
            to: destination,
            amountSat: amountSat,
            feeRate: feeRate,
            changeAddress: changeAddress,
            signer: { chain, index in try keys.privateKey(chain: chain, index: index) },
            pqSigner: { chain, index in try keys.pqKeyPair(chain: chain, index: index) }
        )
    }

    /// Sweep all spendable classical (`pc1q...`) coins into a Post-Quantum (`pc1z...`)
    /// destination address. Coins already in `pc1z...` are left untouched.
    public static func planMigrateToPqV2(
        utxos allUtxos: [SpendableUtxo],
        to pqDestination: Address,
        feeRate: FeeRate,
        keys: PcoinDerivation.AccountKeys
    ) throws -> PlannedSend {
        precondition(pqDestination.isPqV2, "migration destination must be a PQ v2 (pc1z...) address")
        let classicalOnly = allUtxos.filter { $0.scriptKind == .p2wpkh }
        return try plan(
            utxos: classicalOnly,
            to: pqDestination,
            amountSat: nil,
            feeRate: feeRate,
            changeAddress: nil,
            keys: keys
        )
    }

    /// Plan and sign a payment.
    ///
    /// Supports spending P2WPKH (`pc1q...`), PQ v2 (`pc1z...`), or mixed inputs
    /// in the same transaction, and enforces per-output dust thresholds (294 sat
    /// for `pc1q...`, 6,252 sat for `pc1z...`).
    ///
    /// - Parameter amountSat: nil means "send everything", which is what the
    ///   MAX button does. It is a different operation, not an amount that
    ///   happens to equal the balance: the fee comes out of the payment rather
    ///   than out of the change.
    public static func plan(
        utxos allUtxos: [SpendableUtxo],
        to destination: Address,
        amountSat: Int64?,
        feeRate: FeeRate,
        changeAddress: String?,
        signer: (UInt32, UInt32) throws -> Bip32.ExtendedKey,
        pqSigner: ((UInt32, UInt32) throws -> PcoinDerivation.PqKeyPair)? = nil
    ) throws -> PlannedSend {
        let coins = spendable(allUtxos).sorted { $0.valueSat > $1.valueSat }
        guard !coins.isEmpty else { throw SendPlanError.noSpendableCoins }
        let available = coins.reduce(Int64(0)) { $0 + $1.valueSat }

        let sendsEverything = (amountSat == nil)
        let destDust = destination.dustLimitSat
        if let a = amountSat, a < destDust { throw SendPlanError.amountIsDust(a) }

        let parsedChange: Address?
        if let ca = changeAddress, case .success(let addr) = Address.parse(ca, network: destination.network) {
            parsedChange = addr
        } else {
            parsedChange = nil
        }
        let changeScript = parsedChange?.scriptPubKey
        let changeDust = parsedChange?.dustLimitSat ?? Amounts.dustSat

        let selectionOutputScripts: [[UInt8]] = sendsEverything
            ? [destination.scriptPubKey]
            : [destination.scriptPubKey, changeScript ?? []]

        // --- choose inputs -------------------------------------------------

        var selected: [SpendableUtxo]
        if sendsEverything {
            selected = coins
        } else {
            let target = amountSat!
            // One coin that covers it on its own, smallest such: fewest inputs,
            // smallest change, no cleverness.
            let single = coins.reversed().first {
                $0.valueSat >= target + estimateFee(
                    inputs: [$0], outputScripts: selectionOutputScripts, rate: feeRate
                )
            }
            if let s = single {
                selected = [s]
            } else {
                selected = []
                var acc: Int64 = 0
                for c in coins {
                    selected.append(c)
                    acc += c.valueSat
                    let fee = estimateFee(
                        inputs: selected,
                        outputScripts: selectionOutputScripts,
                        rate: feeRate
                    )
                    if acc >= target + fee { break }
                }
                let fee = estimateFee(
                    inputs: selected,
                    outputScripts: selectionOutputScripts,
                    rate: feeRate
                )
                guard acc >= target + fee else {
                    throw SendPlanError.insufficientFunds(
                        neededSat: target + fee, availableSat: available
                    )
                }
            }
        }

        let selectedTotal = selected.reduce(Int64(0)) { $0 + $1.valueSat }

        // --- converge on the exact fee -------------------------------------
        //
        // Build, sign, measure, adjust. A DER signature is 70-72 bytes
        // depending on the scalar, so the true size is not known until the
        // signing is done. Because our pre-signing witness estimate uses the
        // maximum low-S size (108 B for P2WPKH, 8001 B for PQ v2), pass 0
        // already satisfies `actualFee >= rate * vsize` in the common case,
        // avoiding redundant SLH-DSA signing passes.
        var fee = estimateFee(
            inputs: selected,
            outputScripts: selectionOutputScripts,
            rate: feeRate
        )
        var best: PlannedSend?

        for _ in 0..<4 {
            let payAmount: Int64
            var change: Int64? = nil

            if sendsEverything {
                payAmount = selectedTotal - fee
                guard payAmount > 0 else {
                    throw SendPlanError.feeExceedsBalance(
                        feeSat: fee, availableSat: selectedTotal
                    )
                }
                guard payAmount >= destDust else {
                    throw SendPlanError.amountIsDust(payAmount)
                }
            } else {
                payAmount = amountSat!
                let leftover = selectedTotal - payAmount - fee
                guard leftover >= 0 else {
                    throw SendPlanError.insufficientFunds(
                        neededSat: payAmount + fee, availableSat: available
                    )
                }
                // Change below the dust threshold cannot be spent again, so
                // paying it out as fee is strictly better than creating an
                // output nobody can ever move.
                if leftover > 0 && leftover >= changeDust && changeScript != nil {
                    change = leftover
                } else if leftover > 0 {
                    fee += leftover
                }
            }

            var outputs = [Transaction.Output(
                valueSat: payAmount, scriptPubKey: destination.scriptPubKey
            )]
            if let c = change, let cs = changeScript {
                outputs.append(Transaction.Output(valueSat: c, scriptPubKey: cs))
            }

            let unsigned = Transaction(
                inputs: selected.map { Transaction.Input(outpoint: $0.outpoint) },
                outputs: outputs
            )
            let signed = try sign(
                unsigned,
                spending: selected,
                signer: signer,
                pqSigner: pqSigner
            )

            let actualFee = selectedTotal - outputs.reduce(Int64(0)) { $0 + $1.valueSat }
            let plan = PlannedSend(
                signed: signed,
                destination: destination,
                amountSat: payAmount,
                feeSat: actualFee,
                changeSat: change,
                changeAddress: change == nil ? nil : changeAddress,
                inputs: selected,
                sendsEverything: sendsEverything
            )

            if actualFee >= feeRate.satPerVbyte * Int64(signed.vsize) {
                best = plan
                break
            }
            // Under the requested rate: raise the fee to what this exact size
            // costs and go round again.
            fee = feeRate.satPerVbyte * Int64(signed.vsize)
            best = plan
        }

        guard let result = best else { throw SendPlanError.signingFailed }
        return result
    }

    /// Sign every input of `tx` according to its `SpendableUtxo.scriptKind`
    /// (P2WPKH 2-item witness or SegWit v2 PQ 4-item hybrid ECDSA + SLH-DSA witness).
    ///
    /// Verifies every signature (both ECDSA and SLH-DSA) against its message hash
    /// before returning. That check is not defensive padding: a wallet that broadcasts
    /// a bad signature has already told the user the money is on its way.
    public static func sign(
        _ tx: Transaction,
        spending utxos: [SpendableUtxo],
        signer: (UInt32, UInt32) throws -> Bip32.ExtendedKey,
        pqSigner: ((UInt32, UInt32) throws -> PcoinDerivation.PqKeyPair)? = nil
    ) throws -> Transaction {
        guard utxos.count == tx.inputs.count else { throw SendPlanError.signingFailed }

        var out = tx
        let spentOutputs = utxos.map {
            Transaction.Output(valueSat: $0.valueSat, scriptPubKey: $0.scriptPubKey)
        }

        for (i, u) in utxos.enumerated() {
            switch u.scriptKind {
            case .p2wpkh:
                guard let pkh = u.pubKeyHash else {
                    throw SendPlanError.unsignableInput(u.outpoint)
                }
                let key = try signer(u.chain, u.index)
                defer { key.wipe() }
                let pub = key.publicKey
                // If this fails the wallet is about to sign with the wrong key,
                // which produces a transaction that is valid-looking and unspendable.
                guard Hashes.hash160(pub) == pkh else {
                    throw SendPlanError.unsignableInput(u.outpoint)
                }
                let hash = Sighash.p2wpkhSighash(
                    tx: out,
                    index: i,
                    scriptCode: Sighash.p2wpkhScriptCode(pubKeyHash: pkh),
                    amountSat: u.valueSat
                )
                let der: [UInt8]
                do {
                    der = try Secp256k1.signDER(messageHash: hash, privateKey: key.key)
                } catch {
                    throw SendPlanError.signingFailed
                }
                guard Secp256k1.verifyDER(signature: der, messageHash: hash, publicKey: pub) else {
                    throw SendPlanError.selfCheckFailed
                }
                out.inputs[i].witness = [der + [Sighash.HashType.all.rawValue], pub]

            case .pqv2:
                guard let expectedProgram = u.pqV2Program, let pqSigner = pqSigner else {
                    throw SendPlanError.unsignableInput(u.outpoint)
                }
                let pair = try pqSigner(u.chain, u.index)
                defer { pair.wipe() }
                guard pair.program32 == expectedProgram else {
                    throw SendPlanError.unsignableInput(u.outpoint)
                }
                let hash: [UInt8]
                do {
                    hash = try Sighash.witnessV2PQ(
                        tx: out,
                        inputIndex: i,
                        spentOutputs: spentOutputs,
                        hashType: .all
                    )
                } catch {
                    throw SendPlanError.signingFailed
                }
                let ecdsaDer: [UInt8]
                let slhSig: [UInt8]
                do {
                    ecdsaDer = try Secp256k1.signDER(
                        messageHash: hash, privateKey: pair.ecdsaPrivKey
                    )
                    slhSig = try SlhDsa.sign(
                        message: hash,
                        context: SlhDsa.sigContext,
                        secretKey: pair.pqSecretKey
                    )
                } catch {
                    throw SendPlanError.signingFailed
                }
                guard Secp256k1.verifyDER(
                    signature: ecdsaDer, messageHash: hash, publicKey: pair.ecdsaPubKey
                ) else {
                    throw SendPlanError.selfCheckFailed
                }
                guard SlhDsa.verify(
                    message: hash,
                    context: SlhDsa.sigContext,
                    signature: slhSig,
                    publicKey: pair.pqPublicKey
                ) else {
                    throw SendPlanError.selfCheckFailed
                }
                let ht = Sighash.HashType.all.rawValue
                out.inputs[i].witness = [
                    ecdsaDer + [ht],
                    pair.ecdsaPubKey,
                    slhSig + [ht],
                    pair.pqPublicKey,
                ]

            case .unknown:
                throw SendPlanError.unsignableInput(u.outpoint)
            }
        }
        return out
    }

    /// The fee a transaction of this shape would cost, before it is signed.
    ///
    /// Overshoots by design -- see `maxWitnessBytesPerInput`.
    public static func estimateFee(inputs: Int, outputScripts: [[UInt8]], rate: FeeRate) -> Int64 {
        Int64(estimateVsize(inputs: inputs, outputScripts: outputScripts)) * rate.satPerVbyte
    }

    /// UTXO-aware fee estimate accounting for P2WPKH (~68 vB) vs PQ v2 (~2041 vB) inputs.
    public static func estimateFee(
        inputs: [SpendableUtxo],
        outputScripts: [[UInt8]],
        rate: FeeRate
    ) -> Int64 {
        Int64(estimateVsize(inputs: inputs, outputScripts: outputScripts)) * rate.satPerVbyte
    }

    public static func estimateVsize(inputs: Int, outputScripts: [[UInt8]]) -> Int {
        estimateVsize(p2wpkhInputs: inputs, pqV2Inputs: 0, outputScripts: outputScripts)
    }

    public static func estimateVsize(inputs: [SpendableUtxo], outputScripts: [[UInt8]]) -> Int {
        var p2wpkhCount = 0
        var pqV2Count = 0
        for u in inputs {
            if u.scriptKind == .pqv2 {
                pqV2Count += 1
            } else {
                p2wpkhCount += 1
            }
        }
        return estimateVsize(
            p2wpkhInputs: p2wpkhCount,
            pqV2Inputs: pqV2Count,
            outputScripts: outputScripts
        )
    }

    public static func estimateVsize(
        p2wpkhInputs: Int,
        pqV2Inputs: Int,
        outputScripts: [[UInt8]]
    ) -> Int {
        let totalInputs = p2wpkhInputs + pqV2Inputs
        let realOutputs = outputScripts.filter { !$0.isEmpty }
        var base = 4 + 4 // version + locktime
        base += [UInt8].varIntSize(UInt64(totalInputs))
        base += totalInputs * (32 + 4 + 1 + 4) // outpoint + empty scriptSig + sequence
        base += [UInt8].varIntSize(UInt64(realOutputs.count))
        for s in realOutputs {
            base += 8 + [UInt8].varIntSize(UInt64(s.count)) + s.count
        }
        let witness = 2
            + p2wpkhInputs * maxWitnessBytesPerP2wpkhInput
            + pqV2Inputs * maxWitnessBytesPerPqV2Input
        let weight = base * 4 + witness
        return (weight + 3) / 4
    }
}
