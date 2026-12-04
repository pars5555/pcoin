import Foundation

/// Signature hash calculators for SegWit v0 (BIP143 P2WPKH) and PCoin SegWit v2
/// Post-Quantum hybrid (`SignatureHashWitnessV2PQ`).
///
/// The legacy pre-segwit algorithm is deliberately absent: it is quadratic in
/// transaction size and not needed to spend anything this wallet can hold.
public enum Sighash {

    public enum HashType: UInt8, Equatable {
        case all = 0x01
        case none = 0x02
        case single = 0x03
        case allAnyoneCanPay = 0x81
        case noneAnyoneCanPay = 0x82
        case singleAnyoneCanPay = 0x83
    }

    public enum Error: Swift.Error, Equatable {
        case invalidInputIndex
        case spentOutputsCountMismatch
        case invalidHashType(UInt8)
        case singleOutputOutOfBounds
    }

    /// The scriptCode for a P2WPKH input: BIP143 says it is the P2PKH script
    /// for the same key hash, length-prefixed.
    public static func p2wpkhScriptCode(pubKeyHash: [UInt8]) -> [UInt8] {
        precondition(pubKeyHash.count == 20)
        return [0x19, 0x76, 0xa9, 0x14] + pubKeyHash + [0x88, 0xac]
    }

    /// The 32-byte hash to sign for input `index`.
    ///
    /// `amountSat` is the value of the output BEING SPENT, and getting it wrong
    /// produces a signature that verifies against nothing. That is BIP143 whole
    /// point -- pre-segwit, a wallet could be lied to about an input value and
    /// sign away the difference as fee -- so the value is committed to here.
    public static func p2wpkhSighash(
        tx: Transaction,
        index: Int,
        scriptCode: [UInt8],
        amountSat: Int64,
        hashType: HashType = .all
    ) -> [UInt8] {
        var prevouts = [UInt8]()
        var sequences = [UInt8]()
        for i in tx.inputs {
            prevouts.append(contentsOf: Transaction.txidBytes(i.outpoint.txid))
            prevouts.appendLE(i.outpoint.vout)
            sequences.appendLE(i.sequence)
        }
        var outputsBytes = [UInt8]()
        for o in tx.outputs {
            outputsBytes.appendLE(UInt64(bitPattern: o.valueSat))
            outputsBytes.appendVarInt(UInt64(o.scriptPubKey.count))
            outputsBytes.append(contentsOf: o.scriptPubKey)
        }

        let hashPrevouts = Hashes.doubleSha256(prevouts)
        let hashSequence = Hashes.doubleSha256(sequences)
        let hashOutputs = Hashes.doubleSha256(outputsBytes)

        let input = tx.inputs[index]
        var pre = [UInt8]()
        pre.appendLE(UInt32(bitPattern: tx.version))
        pre.append(contentsOf: hashPrevouts)
        pre.append(contentsOf: hashSequence)
        pre.append(contentsOf: Transaction.txidBytes(input.outpoint.txid))
        pre.appendLE(input.outpoint.vout)
        // scriptCode arrives already length-prefixed, as BIP143 serialises it.
        pre.append(contentsOf: scriptCode)
        pre.appendLE(UInt64(bitPattern: amountSat))
        pre.appendLE(input.sequence)
        pre.append(contentsOf: hashOutputs)
        pre.appendLE(tx.lockTime)
        pre.appendLE(UInt32(hashType.rawValue))
        return Hashes.doubleSha256(pre)
    }

    /// PCoin SegWit v2 Post-Quantum signature hash (`SignatureHashWitnessV2PQ` in
    /// `src/script/interpreter.cpp`), BIP-341-inspired field layout tagged with
    /// `"PCoin/PQ/v2/sighash"`.
    ///
    /// Commits to ALL spent outputs' amounts and scriptPubKeys (like Taproot),
    /// eliminating hardware/offline fee-overpayment attacks even across mixed
    /// P2WPKH + PQ v2 transactions.
    public static func witnessV2PQ(
        tx: Transaction,
        inputIndex: Int,
        spentOutputs: [Transaction.Output],
        hashType: HashType = .all
    ) throws -> [UInt8] {
        try witnessV2PQ(
            tx: tx,
            inputIndex: inputIndex,
            spentOutputs: spentOutputs,
            hashTypeByte: hashType.rawValue
        )
    }

    /// Raw-byte overload for `witnessV2PQ` so callers and tests can verify strict
    /// rejection of non-canonical sighash bytes (such as `0x00`).
    public static func witnessV2PQ(
        tx: Transaction,
        inputIndex: Int,
        spentOutputs: [Transaction.Output],
        hashTypeByte ht: UInt8
    ) throws -> [UInt8] {
        guard inputIndex >= 0, inputIndex < tx.inputs.count else {
            throw Error.invalidInputIndex
        }
        guard spentOutputs.count == tx.inputs.count else {
            throw Error.spentOutputsCountMismatch
        }

        // Only canonical explicit sighash types are valid (no 0x00 alias for 0x01).
        guard (ht >= 0x01 && ht <= 0x03) || (ht >= 0x81 && ht <= 0x83) else {
            throw Error.invalidHashType(ht)
        }
        let outputType = ht & 0x03
        let inputType = ht & 0x80

        var msg = [UInt8]()
        msg.reserveCapacity(210)

        // Epoch (0x00) + explicit 1-byte hash type
        msg.append(0x00)
        msg.append(ht)

        // Transaction level data (BIP-341 field layout)
        msg.appendLE(UInt32(bitPattern: tx.version))
        msg.appendLE(tx.lockTime)

        if inputType != 0x80 {
            var prevouts = [UInt8]()
            var sequences = [UInt8]()
            for inp in tx.inputs {
                prevouts.append(contentsOf: Transaction.txidBytes(inp.outpoint.txid))
                prevouts.appendLE(inp.outpoint.vout)
                sequences.appendLE(inp.sequence)
            }
            var amounts = [UInt8]()
            var scripts = [UInt8]()
            for out in spentOutputs {
                amounts.appendLE(UInt64(bitPattern: out.valueSat))
                scripts.appendVarInt(UInt64(out.scriptPubKey.count))
                scripts.append(contentsOf: out.scriptPubKey)
            }
            msg.append(contentsOf: Hashes.sha256(prevouts))
            msg.append(contentsOf: Hashes.sha256(amounts))
            msg.append(contentsOf: Hashes.sha256(scripts))
            msg.append(contentsOf: Hashes.sha256(sequences))
        }

        if outputType == 0x01 {
            var outputsBytes = [UInt8]()
            for o in tx.outputs {
                outputsBytes.appendLE(UInt64(bitPattern: o.valueSat))
                outputsBytes.appendVarInt(UInt64(o.scriptPubKey.count))
                outputsBytes.append(contentsOf: o.scriptPubKey)
            }
            msg.append(contentsOf: Hashes.sha256(outputsBytes))
        }

        // Spend type (0x00 = hybrid ECDSA + SLH-DSA-SHA2-128s key-path spend, no annex)
        msg.append(0x00)

        if inputType == 0x80 {
            let inp = tx.inputs[inputIndex]
            let spent = spentOutputs[inputIndex]
            msg.append(contentsOf: Transaction.txidBytes(inp.outpoint.txid))
            msg.appendLE(inp.outpoint.vout)
            msg.appendLE(UInt64(bitPattern: spent.valueSat))
            msg.appendVarInt(UInt64(spent.scriptPubKey.count))
            msg.append(contentsOf: spent.scriptPubKey)
            msg.appendLE(inp.sequence)
        } else {
            msg.appendLE(UInt32(inputIndex))
        }

        // Single output commitment (if SIGHASH_SINGLE)
        if outputType == 0x03 {
            guard inputIndex < tx.outputs.count else {
                throw Error.singleOutputOutOfBounds
            }
            let o = tx.outputs[inputIndex]
            var singleOut = [UInt8]()
            singleOut.appendLE(UInt64(bitPattern: o.valueSat))
            singleOut.appendVarInt(UInt64(o.scriptPubKey.count))
            singleOut.append(contentsOf: o.scriptPubKey)
            msg.append(contentsOf: Hashes.sha256(singleOut))
        }

        return Hashes.taggedHash(tag: SlhDsa.sighashTag, data: msg)
    }
}
