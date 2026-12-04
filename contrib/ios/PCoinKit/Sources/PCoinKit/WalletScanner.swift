import Foundation

/// One address the wallet owns, with whatever the explorer last said about it.
public struct DerivedAddress: Equatable, Identifiable {
    public let chain: UInt32
    public let index: UInt32
    public let address: String
    public let used: Bool
    public let spendableSat: Int64
    public let immatureSat: Int64
    public let pendingIncomingSat: Int64
    public let lifetimeTxCount: Int
    /// Whether this address is classical BIP-84 (`pc1q...`) or PQ v2 (`pc1z...`).
    public let scriptKind: SpendableUtxo.ScriptKind

    public var id: String { address }
    public var isChange: Bool { chain == PcoinDerivation.chainInternal }
    public var isPqV2: Bool { scriptKind == .pqv2 }

    public init(
        chain: UInt32,
        index: UInt32,
        address: String,
        used: Bool,
        spendableSat: Int64,
        immatureSat: Int64,
        pendingIncomingSat: Int64,
        lifetimeTxCount: Int,
        scriptKind: SpendableUtxo.ScriptKind = .p2wpkh
    ) {
        self.chain = chain
        self.index = index
        self.address = address
        self.used = used
        self.spendableSat = spendableSat
        self.immatureSat = immatureSat
        self.pendingIncomingSat = pendingIncomingSat
        self.lifetimeTxCount = lifetimeTxCount
        self.scriptKind = scriptKind
    }
}

/// Everything the screens draw, as of one successful read.
///
/// A snapshot only exists when a read actually SUCCEEDED. There is no
/// "empty" snapshot and no zero-valued default, because the home screen must
/// never render an unread balance as a number: the Android wallet shows an em
/// dash for exactly this and this app does the same. The view model holds
/// `WalletSnapshot?` and nil means "not known", which is its own state.
public struct WalletSnapshot: Equatable {
    public let index: IndexStatus
    public let readAt: Date
    public let receiveAddress: String
    public let nextChangeAddress: String
    public let pqReceiveAddress: String?
    public let nextPqChangeAddress: String?
    public let addresses: [DerivedAddress]
    public let utxos: [SpendableUtxo]
    /// Confirmed, mature, not already spent by something in the mempool.
    public let spendableSat: Int64
    /// Mined and not yet 100 blocks old.
    public let immatureSat: Int64
    /// Arriving, unconfirmed.
    public let pendingIncomingSat: Int64
    /// True when the scan stopped at its cap rather than at the gap limit, so
    /// the totals could be short. Surfaced, never swallowed.
    public let scanComplete: Bool

    public var hasImmature: Bool { immatureSat > 0 }
    public var hasPending: Bool { pendingIncomingSat > 0 }

    /// Confirmed spendable balance held on PQ v2 (`pc1z...`) addresses.
    public var pqSpendableSat: Int64 {
        addresses.filter { $0.scriptKind == .pqv2 }.reduce(0) { $0 + $1.spendableSat }
    }

    /// Confirmed spendable balance held on classical BIP-84 (`pc1q...`) addresses.
    public var classicalSpendableSat: Int64 {
        addresses.filter { $0.scriptKind == .p2wpkh }.reduce(0) { $0 + $1.spendableSat }
    }

    public var hasPqBalance: Bool { pqSpendableSat > 0 }
    public var hasClassicalBalance: Bool { classicalSpendableSat > 0 }

    public init(
        index: IndexStatus,
        readAt: Date,
        receiveAddress: String,
        nextChangeAddress: String,
        pqReceiveAddress: String? = nil,
        nextPqChangeAddress: String? = nil,
        addresses: [DerivedAddress],
        utxos: [SpendableUtxo],
        spendableSat: Int64,
        immatureSat: Int64,
        pendingIncomingSat: Int64,
        scanComplete: Bool
    ) {
        self.index = index
        self.readAt = readAt
        self.receiveAddress = receiveAddress
        self.nextChangeAddress = nextChangeAddress
        self.pqReceiveAddress = pqReceiveAddress
        self.nextPqChangeAddress = nextPqChangeAddress
        self.addresses = addresses
        self.utxos = utxos
        self.spendableSat = spendableSat
        self.immatureSat = immatureSat
        self.pendingIncomingSat = pendingIncomingSat
        self.scanComplete = scanComplete
    }
}

/// Finds the wallet addresses and totals them, over HTTP.
///
/// Scans BOTH classical BIP-84 (`pc1q...`) AND SegWit v2 Post-Quantum (`pc1z...`)
/// addresses, tagging every discovered UTXO with its `ScriptKind` so `TxBuilder`
/// signs each input with the right scheme.
///
/// THE GAP LIMIT IS A REAL CONSTRAINT HERE, unlike on Android. There, the node
/// is handed descriptors with a 1000-address range and rescans them locally,
/// which costs nothing because the node already has the whole chain. A light
/// client has to ASK about each address, so it walks in windows and stops after
/// `gapLimit` consecutive unused ones -- with a floor, so a wallet whose first
/// few addresses happen to be unused is never wrongly declared empty. For PQ v2,
/// SLH-DSA keygen costs ~30-50 ms per new index, so the scanner starts with a
/// conservative 8 receive + 8 change window and expands only on activity (or
/// queries the pre-derived public PQ cache in watch-only mode without Face ID).
public struct WalletScanner {

    public enum ScanError: Swift.Error, Equatable {
        case indexNotCurrent(reason: String)
    }

    private let client: ExplorerClient
    private let keys: PcoinDerivation.WatchOnlyKeys
    private let pqAddressProvider: ((UInt32, UInt32) throws -> String)?

    /// Takes the WATCH-ONLY keys, deliberately.
    ///
    /// A balance read cannot spend, so it has no business holding anything that
    /// could. This is also what keeps the home screen from prompting for Face ID
    /// -- see `Bip32Public.swift` for the whole argument. Pass `pqAddressProvider`
    /// only when full `AccountKeys` are already unlocked and dynamic PQ gap-limit
    /// expansion is desired.
    public init(
        client: ExplorerClient,
        keys: PcoinDerivation.WatchOnlyKeys,
        pqAddressProvider: ((UInt32, UInt32) throws -> String)? = nil
    ) {
        self.client = client
        self.keys = keys
        self.pqAddressProvider = pqAddressProvider
    }

    /// Convenience initializer when `AccountKeys` are already held (e.g. after
    /// unlock or in tests): dynamically scans both `pc1q...` and `pc1z...` chains.
    public init?(client: ExplorerClient, accountKeys: PcoinDerivation.AccountKeys) {
        guard let watch = accountKeys.watchOnly() else { return nil }
        self.client = client
        self.keys = watch
        self.pqAddressProvider = { chain, index in
            try accountKeys.pqAddress(chain: chain, index: index)
        }
    }

    /// One full read across both BIP-84 (`pc1q...`) and PQ v2 (`pc1z...`) chains.
    ///
    /// Throws if the index is not current. That is deliberate and it is the
    /// difference between a wallet and a wallet that double-spends itself: an
    /// old answer that looks current is worse than no answer, so the caller is
    /// told it could not be read rather than handed numbers it would display as
    /// fact.
    public func scan(
        maxAddressesPerChain: Int = 200,
        maxPqAddressesPerChain: Int = 64,
        requireCurrentIndex: Bool = true
    ) async throws -> WalletSnapshot {
        var derived = [DerivedAddress]()
        var lastIndex: IndexStatus?
        var complete = true

        // 1. Scan classical BIP-84 (pc1q...) external + internal chains.
        for chain in [PcoinDerivation.chainExternal, PcoinDerivation.chainInternal] {
            var next: UInt32 = 0
            var unusedRun = 0
            var chainDone = false
            while !chainDone {
                let window = 40
                var batch = [String]()
                var coords = [(UInt32, UInt32)]()
                for i in 0..<window {
                    let idx = next + UInt32(i)
                    if idx >= UInt32(maxAddressesPerChain) { break }
                    batch.append(try keys.address(chain: chain, index: idx))
                    coords.append((chain, idx))
                }
                if batch.isEmpty {
                    complete = false
                    break
                }

                let answer = try await client.addresses(batch)
                lastIndex = answer.index
                if requireCurrentIndex, !answer.index.isTrustworthy {
                    throw ScanError.indexNotCurrent(
                        reason: answer.index.untrustworthyReason ?? "unknown"
                    )
                }
                // Answers are matched BY ADDRESS, never by position. A server
                // that reorders or drops one would otherwise silently attach
                // one address balance to a different key.
                var byAddress = [String: AddressReport]()
                for r in answer.addresses { byAddress[r.address] = r }

                for (i, addr) in batch.enumerated() {
                    guard let r = byAddress[addr] else {
                        throw ExplorerError.malformedAnswer(
                            "the batch answer left out an address that was asked about"
                        )
                    }
                    let (c, idx) = coords[i]
                    derived.append(DerivedAddress(
                        chain: c,
                        index: idx,
                        address: addr,
                        used: r.used,
                        spendableSat: r.balance.confirmed.spendableSat,
                        immatureSat: r.balance.confirmed.immatureSat,
                        pendingIncomingSat: r.balance.unconfirmed.receivingSat,
                        lifetimeTxCount: r.balance.lifetime?.txCount ?? 0,
                        scriptKind: .p2wpkh
                    ))
                    if r.used {
                        unusedRun = 0
                    } else {
                        unusedRun += 1
                    }
                }
                next += UInt32(batch.count)
                if unusedRun >= PcoinDerivation.gapLimit
                    && next >= UInt32(PcoinDerivation.scanFloor) {
                    chainDone = true
                }
                if next >= UInt32(maxAddressesPerChain) {
                    chainDone = true
                    if unusedRun < PcoinDerivation.gapLimit { complete = false }
                }
            }
        }

        // 2. Scan SegWit v2 Post-Quantum (pc1z...) external + internal chains.
        if let pqProvider = pqAddressProvider {
            let pqWindow = PcoinDerivation.pqScanFloor
            for chain in [PcoinDerivation.chainExternal, PcoinDerivation.chainInternal] {
                var next: UInt32 = 0
                var unusedRun = 0
                var chainDone = false
                while !chainDone {
                    var batch = [String]()
                    var coords = [(UInt32, UInt32)]()
                    for i in 0..<pqWindow {
                        let idx = next + UInt32(i)
                        if idx >= UInt32(maxPqAddressesPerChain) { break }
                        batch.append(try pqProvider(chain, idx))
                        coords.append((chain, idx))
                    }
                    if batch.isEmpty {
                        complete = false
                        break
                    }

                    let answer = try await client.addresses(batch)
                    lastIndex = answer.index
                    if requireCurrentIndex, !answer.index.isTrustworthy {
                        throw ScanError.indexNotCurrent(
                            reason: answer.index.untrustworthyReason ?? "unknown"
                        )
                    }
                    var byAddress = [String: AddressReport]()
                    for r in answer.addresses { byAddress[r.address] = r }

                    for (i, addr) in batch.enumerated() {
                        guard let r = byAddress[addr] else {
                            throw ExplorerError.malformedAnswer(
                                "the batch answer left out an address that was asked about"
                            )
                        }
                        let (c, idx) = coords[i]
                        derived.append(DerivedAddress(
                            chain: c,
                            index: idx,
                            address: addr,
                            used: r.used,
                            spendableSat: r.balance.confirmed.spendableSat,
                            immatureSat: r.balance.confirmed.immatureSat,
                            pendingIncomingSat: r.balance.unconfirmed.receivingSat,
                            lifetimeTxCount: r.balance.lifetime?.txCount ?? 0,
                            scriptKind: .pqv2
                        ))
                        if r.used {
                            unusedRun = 0
                        } else {
                            unusedRun += 1
                        }
                    }
                    next += UInt32(batch.count)
                    if unusedRun >= PcoinDerivation.pqGapLimit
                        && next >= UInt32(PcoinDerivation.pqScanFloor) {
                        chainDone = true
                    }
                    if next >= UInt32(maxPqAddressesPerChain) {
                        chainDone = true
                        if unusedRun < PcoinDerivation.pqGapLimit { complete = false }
                    }
                }
            }
        } else if !keys.pqAddresses.isEmpty {
            // Watch-only PQ scan: query pre-derived public pc1z... addresses in
            // batches without prompting for Face ID.
            let chunkSize = 40
            var offset = 0
            while offset < keys.pqAddresses.count {
                let end = min(offset + chunkSize, keys.pqAddresses.count)
                let slice = Array(keys.pqAddresses[offset..<end])
                let batch = slice.map { $0.address }
                let answer = try await client.addresses(batch)
                lastIndex = answer.index
                if requireCurrentIndex, !answer.index.isTrustworthy {
                    throw ScanError.indexNotCurrent(
                        reason: answer.index.untrustworthyReason ?? "unknown"
                    )
                }
                var byAddress = [String: AddressReport]()
                for r in answer.addresses { byAddress[r.address] = r }

                for entry in slice {
                    guard let r = byAddress[entry.address] else {
                        throw ExplorerError.malformedAnswer(
                            "the batch answer left out an address that was asked about"
                        )
                    }
                    derived.append(DerivedAddress(
                        chain: entry.chain,
                        index: entry.index,
                        address: entry.address,
                        used: r.used,
                        spendableSat: r.balance.confirmed.spendableSat,
                        immatureSat: r.balance.confirmed.immatureSat,
                        pendingIncomingSat: r.balance.unconfirmed.receivingSat,
                        lifetimeTxCount: r.balance.lifetime?.txCount ?? 0,
                        scriptKind: .pqv2
                    ))
                }
                offset = end
            }

            // If the highest cached PQ index on either chain has activity, flag
            // scanComplete = false so the wallet knows more PQ indices may exist.
            for chain in [PcoinDerivation.chainExternal, PcoinDerivation.chainInternal] {
                let chainPq = derived
                    .filter { $0.scriptKind == .pqv2 && $0.chain == chain }
                    .sorted { $0.index < $1.index }
                if let last = chainPq.last, last.used {
                    complete = false
                }
            }
        }

        guard let index = lastIndex else {
            throw ExplorerError.malformedAnswer("no index block in any answer")
        }

        // UTXOs, only for addresses that actually hold something (both pc1q and pc1z).
        // Asking about empty addresses would be unnecessary round trips.
        var utxos = [SpendableUtxo]()
        for d in derived where d.spendableSat > 0 || d.immatureSat > 0 {
            let (rows, rowsComplete, _) = try await client.allUtxos(d.address)
            if !rowsComplete { complete = false }
            for r in rows {
                guard let script = [UInt8](hex: r.scriptHex) else { continue }
                utxos.append(SpendableUtxo(
                    outpoint: Transaction.OutPoint(txid: r.txid, vout: r.vout),
                    valueSat: r.valueSat,
                    scriptPubKey: script,
                    chain: d.chain,
                    index: d.index,
                    confirmations: r.confirmations,
                    isCoinbase: r.isCoinbase,
                    spendableAccordingToIndex: r.spendable && r.mature && !r.spentInMempool,
                    scriptKind: d.scriptKind
                ))
            }
        }

        // The receive address never changes, exactly as the Android wallet says
        // on screen: "Share this address to be paid. It is yours and does not
        // change." Index 0, generated once, reused forever.
        let receive = try keys.address(chain: PcoinDerivation.chainExternal, index: 0)

        // Classical change goes to the first unused internal BIP-84 address.
        let internalAddrs = derived.filter {
            $0.chain == PcoinDerivation.chainInternal && $0.scriptKind == .p2wpkh
        }
        let firstUnusedChange = internalAddrs.first { !$0.used && $0.spendableSat == 0 }
        let changeAddress: String
        if let c = firstUnusedChange {
            changeAddress = c.address
        } else {
            let nextIdx = UInt32(internalAddrs.count)
            changeAddress = try keys.address(chain: PcoinDerivation.chainInternal, index: nextIdx)
        }

        // PQ v2 receive & change addresses (if PQ scanning is active).
        let pqReceive: String?
        if let pqProvider = pqAddressProvider {
            pqReceive = try pqProvider(PcoinDerivation.chainExternal, 0)
        } else {
            pqReceive = keys.pqReceiveAddress()
        }

        let pqInternalAddrs = derived.filter {
            $0.chain == PcoinDerivation.chainInternal && $0.scriptKind == .pqv2
        }
        let nextPqChange: String?
        if let c = pqInternalAddrs.first(where: { !$0.used && $0.spendableSat == 0 }) {
            nextPqChange = c.address
        } else if let pqProvider = pqAddressProvider, !pqInternalAddrs.isEmpty {
            nextPqChange = try pqProvider(PcoinDerivation.chainInternal, UInt32(pqInternalAddrs.count))
        } else {
            nextPqChange = pqInternalAddrs.last?.address
        }

        return WalletSnapshot(
            index: index,
            readAt: Date(),
            receiveAddress: receive,
            nextChangeAddress: changeAddress,
            pqReceiveAddress: pqReceive,
            nextPqChangeAddress: nextPqChange,
            addresses: derived,
            utxos: utxos,
            spendableSat: derived.reduce(0) { $0 + $1.spendableSat },
            immatureSat: derived.reduce(0) { $0 + $1.immatureSat },
            pendingIncomingSat: derived.reduce(0) { $0 + $1.pendingIncomingSat },
            scanComplete: complete
        )
    }
}
