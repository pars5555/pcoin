import Foundation
import CryptoKit
#if canImport(CommonCrypto)
import CommonCrypto
#endif

/// Pure-Swift NIST FIPS 205 `SLH-DSA-SHA2-128s` implementation for PCoin SegWit v2
/// Post-Quantum hybrid outputs (`pc1z...`).
///
/// Zero third-party dependencies: uses Apple's hardware-accelerated `CommonCrypto`
/// `CC_SHA256_CTX` midstate copying for the hot tree loops (with a `CryptoKit`
/// fallback), and `CryptoKit` `HMAC<SHA256>` / `SHA256` for message hashing and
/// RFC 5869 HKDF seed derivation.
///
/// Verified against the canonical C++ consensus vectors in `doc/pq-v2-test-vectors.json`
/// (`PqV2VectorsTests.swift`).
public enum SlhDsa {

    // MARK: - FIPS 205 Table 2 parameters for SLH-DSA-SHA2-128s

    public static let n = 16
    public static let h = 63
    public static let d = 7
    public static let hPrime = 9            // h / d
    public static let xmssLeaves = 1 << 9   // 512
    public static let a = 12
    public static let forsLeaves = 1 << 12  // 4096
    public static let k = 14
    public static let w = 16
    public static let len1 = 32             // 8 * n / log2(w)
    public static let len2 = 3
    public static let len = 35              // len1 + len2
    public static let m = 30                // 21 + 7 + 2

    public static let seedSize = 48         // 3 * n
    public static let publicKeySize = 32    // 2 * n
    public static let secretKeySize = 64    // 4 * n
    public static let signatureSize = 7856  // (1 + k*(1+a) + h + d*len) * n
    public static let maxContextSize = 255

    // MARK: - PCoin SegWit v2 domain-separation constants

    public static let hkdfSalt = "PCoin/SLH-DSA-128s/v2/salt"
    public static let hkdfInfo = "PCoin/SLH-DSA-128s/v2/seed"
    public static let programTag = "PCoin/PQ/v2/pk"
    public static let sighashTag = "PCoin/PQ/v2/sighash"
    public static let sigContextString = "PCoin/PQ/v2/sig"
    public static let sigContext: [UInt8] = Array("PCoin/PQ/v2/sig".utf8)

    public enum Error: Swift.Error, Equatable {
        case invalidSeedLength
        case invalidSecretKeyLength
        case invalidPublicKeyLength
        case invalidEcdsaPublicKey
        case invalidOptRandLength
        case contextTooLong
    }

    // MARK: - ADRS type constants (FIPS 205 Table 1)

    private static let adrsWotsHash: UInt8 = 0
    private static let adrsWotsPk: UInt8 = 1
    private static let adrsTree: UInt8 = 2
    private static let adrsForsTree: UInt8 = 3
    private static let adrsForsRoots: UInt8 = 4
    private static let adrsWotsPrf: UInt8 = 5
    private static let adrsForsPrf: UInt8 = 6

    // MARK: - Public API

    /// Derive a 48-byte SLH-DSA-SHA2-128s seed from a 32-byte hardened BIP-32 key
    /// using RFC 5869 HKDF-SHA256 (`salt="PCoin/SLH-DSA-128s/v2/salt"`,
    /// `info="PCoin/SLH-DSA-128s/v2/seed"`, `L=48`).
    public static func deriveSeedFromKey(
        _ ikm: [UInt8],
        info: [UInt8] = Array(hkdfInfo.utf8)
    ) -> [UInt8] {
        Hashes.hkdfSha256(
            ikm: ikm,
            salt: Array(hkdfSalt.utf8),
            info: info,
            length: seedSize
        )
    }

    /// FIPS 205 Algorithm 18 (`slh_keygen_internal`).
    /// Returns `(publicKey: 32 bytes, secretKey: 64 bytes)`.
    public static func keygenFromSeed(
        _ seed: [UInt8]
    ) throws -> (publicKey: [UInt8], secretKey: [UInt8]) {
        guard seed.count == seedSize else { throw Error.invalidSeedLength }

        var skSeed = Array(seed[0..<n])
        var skPrf = Array(seed[n..<(2 * n)])
        let pkSeed = Array(seed[(2 * n)..<(3 * n)])
        defer {
            Redact.wipe(&skSeed)
            Redact.wipe(&skPrf)
        }

        let ctx = PkContext(pkSeed: pkSeed)
        let (pkRoot, _) = xmssTreeAndAuth(
            ctx: ctx,
            skSeed: skSeed,
            layer: UInt8(d - 1),
            tree: 0,
            targetLeaf: -1
        )
        let pk = pkSeed + pkRoot
        let sk = skSeed + skPrf + pkSeed + pkRoot
        return (pk, sk)
    }

    /// FIPS 205 Algorithm 19 (`slh_sign_internal`).
    /// Passing `optRand == nil` or empty selects deterministic mode (`addrnd = pk_seed`).
    public static func signInternal(
        message: [UInt8],
        secretKey: [UInt8],
        optRand: [UInt8]? = nil
    ) throws -> [UInt8] {
        guard secretKey.count == secretKeySize else { throw Error.invalidSecretKeyLength }

        var skSeed = Array(secretKey[0..<n])
        var skPrf = Array(secretKey[n..<(2 * n)])
        let pkSeed = Array(secretKey[(2 * n)..<(3 * n)])
        let pkRoot = Array(secretKey[(3 * n)..<(4 * n)])
        defer {
            Redact.wipe(&skSeed)
            Redact.wipe(&skPrf)
        }

        let addrnd: [UInt8]
        if let opt = optRand, !opt.isEmpty {
            guard opt.count == n else { throw Error.invalidOptRandLength }
            addrnd = opt
        } else {
            addrnd = pkSeed
        }

        let ctx = PkContext(pkSeed: pkSeed)
        let r = prfMsg(skPrf: skPrf, optRand: addrnd, msg: message)
        let digest = hMsg(r: r, pkSeed: pkSeed, pkRoot: pkRoot, msg: message)

        let md = Array(digest[0..<21])
        let (idxTree, idxLeaf) = parseDigestIndices(digest)

        var sig = [UInt8]()
        sig.reserveCapacity(signatureSize)
        sig.append(contentsOf: r)

        let (sigFors, pkFors) = forsSign(
            ctx: ctx,
            md: md,
            skSeed: skSeed,
            tree: idxTree,
            kp: UInt32(idxLeaf)
        )
        sig.append(contentsOf: sigFors)

        var curMsg = pkFors
        var curTree = idxTree
        var curLeaf = idxLeaf
        let leafMask = UInt64((1 << hPrime) - 1)
        for layer in 0..<d {
            let wotsSig = wotsSign(
                ctx: ctx,
                msg: curMsg,
                skSeed: skSeed,
                layer: UInt8(layer),
                tree: curTree,
                kp: UInt32(curLeaf)
            )
            sig.append(contentsOf: wotsSig)
            let (root, auth) = xmssTreeAndAuth(
                ctx: ctx,
                skSeed: skSeed,
                layer: UInt8(layer),
                tree: curTree,
                targetLeaf: curLeaf
            )
            sig.append(contentsOf: auth)
            curMsg = root
            curLeaf = Int(curTree & leafMask)
            curTree >>= UInt64(hPrime)
        }

        precondition(sig.count == signatureSize, "SLH-DSA signature length invariant violated")
        return sig
    }

    /// FIPS 205 Algorithm 20 (`slh_verify_internal`).
    public static func verifyInternal(
        message: [UInt8],
        signature: [UInt8],
        publicKey: [UInt8]
    ) -> Bool {
        guard signature.count == signatureSize, publicKey.count == publicKeySize else {
            return false
        }

        let pkSeed = Array(publicKey[0..<n])
        let pkRoot = Array(publicKey[n..<(2 * n)])
        let ctx = PkContext(pkSeed: pkSeed)

        let r = Array(signature[0..<n])
        let forsLen = k * (1 + a) * n
        let htOffset = n + forsLen

        let digest = hMsg(r: r, pkSeed: pkSeed, pkRoot: pkRoot, msg: message)
        let md = Array(digest[0..<21])
        let (idxTree, idxLeaf) = parseDigestIndices(digest)

        var curMsg = forsPkFromSig(
            ctx: ctx,
            sig: signature,
            sigOffset: n,
            md: md,
            tree: idxTree,
            kp: UInt32(idxLeaf)
        )

        let xmssLen = (len + hPrime) * n
        var curTree = idxTree
        var curLeaf = idxLeaf
        let leafMask = UInt64((1 << hPrime) - 1)
        for layer in 0..<d {
            curMsg = xmssPkFromSig(
                ctx: ctx,
                leafIdx: curLeaf,
                sig: signature,
                sigOffset: htOffset + layer * xmssLen,
                msg: curMsg,
                layer: UInt8(layer),
                tree: curTree
            )
            curLeaf = Int(curTree & leafMask)
            curTree >>= UInt64(hPrime)
        }

        return constantTimeEqual(curMsg, pkRoot)
    }

    /// FIPS 205 Algorithm 22 (pure SLH-DSA with domain-separation context).
    /// Defaults to PCoin's `"PCoin/PQ/v2/sig"` context and deterministic signing.
    public static func sign(
        message: [UInt8],
        context: [UInt8] = sigContext,
        secretKey: [UInt8],
        optRand: [UInt8]? = nil
    ) throws -> [UInt8] {
        guard context.count <= maxContextSize else { throw Error.contextTooLong }
        var mPrime = [UInt8]()
        mPrime.reserveCapacity(2 + context.count + message.count)
        mPrime.append(0x00)
        mPrime.append(UInt8(context.count))
        mPrime.append(contentsOf: context)
        mPrime.append(contentsOf: message)
        return try signInternal(message: mPrime, secretKey: secretKey, optRand: optRand)
    }

    /// FIPS 205 Algorithm 24 (pure SLH-DSA verification with domain-separation context).
    /// Defaults to PCoin's `"PCoin/PQ/v2/sig"` context.
    public static func verify(
        message: [UInt8],
        context: [UInt8] = sigContext,
        signature: [UInt8],
        publicKey: [UInt8]
    ) -> Bool {
        guard context.count <= maxContextSize else { return false }
        var mPrime = [UInt8]()
        mPrime.reserveCapacity(2 + context.count + message.count)
        mPrime.append(0x00)
        mPrime.append(UInt8(context.count))
        mPrime.append(contentsOf: context)
        mPrime.append(contentsOf: message)
        return verifyInternal(message: mPrime, signature: signature, publicKey: publicKey)
    }

    /// PCoin SegWit v2 witness program:
    /// `TaggedHash("PCoin/PQ/v2/pk", ecdsa_pk(33B) || pq_pk(32B))` -> 32 bytes.
    public static func computePqV2Program(
        ecdsaPubKey: [UInt8],
        pqPubKey: [UInt8]
    ) throws -> [UInt8] {
        guard ecdsaPubKey.count == 33, ecdsaPubKey[0] == 0x02 || ecdsaPubKey[0] == 0x03 else {
            throw Error.invalidEcdsaPublicKey
        }
        guard pqPubKey.count == publicKeySize else {
            throw Error.invalidPublicKeyLength
        }
        return Hashes.taggedHash(tag: programTag, data: ecdsaPubKey + pqPubKey)
    }

    // MARK: - Compressed 22-byte ADRS^c (FIPS 205 Section 11.2)

    /// Layout: `[0]=layer`, `[1..8]=tree (BE64)`, `[9]=type`,
    /// `[10..13]=kp (BE32)`, `[14..17]=a1 (BE32)`, `[18..21]=a2 (BE32)`.
    private struct Adrs {
        var bytes: [UInt8]

        init(
            layer: UInt8 = 0,
            tree: UInt64 = 0,
            type: UInt8 = 0,
            kp: UInt32 = 0,
            a1: UInt32 = 0,
            a2: UInt32 = 0
        ) {
            var b = [UInt8](repeating: 0, count: 22)
            b[0] = layer
            b[1] = UInt8((tree >> 56) & 0xFF)
            b[2] = UInt8((tree >> 48) & 0xFF)
            b[3] = UInt8((tree >> 40) & 0xFF)
            b[4] = UInt8((tree >> 32) & 0xFF)
            b[5] = UInt8((tree >> 24) & 0xFF)
            b[6] = UInt8((tree >> 16) & 0xFF)
            b[7] = UInt8((tree >> 8) & 0xFF)
            b[8] = UInt8(tree & 0xFF)
            b[9] = type
            b[10] = UInt8((kp >> 24) & 0xFF)
            b[11] = UInt8((kp >> 16) & 0xFF)
            b[12] = UInt8((kp >> 8) & 0xFF)
            b[13] = UInt8(kp & 0xFF)
            b[14] = UInt8((a1 >> 24) & 0xFF)
            b[15] = UInt8((a1 >> 16) & 0xFF)
            b[16] = UInt8((a1 >> 8) & 0xFF)
            b[17] = UInt8(a1 & 0xFF)
            b[18] = UInt8((a2 >> 24) & 0xFF)
            b[19] = UInt8((a2 >> 16) & 0xFF)
            b[20] = UInt8((a2 >> 8) & 0xFF)
            b[21] = UInt8(a2 & 0xFF)
            self.bytes = b
        }

        @inline(__always)
        mutating func setA1(_ v: UInt32) {
            bytes[14] = UInt8((v >> 24) & 0xFF)
            bytes[15] = UInt8((v >> 16) & 0xFF)
            bytes[16] = UInt8((v >> 8) & 0xFF)
            bytes[17] = UInt8(v & 0xFF)
        }

        @inline(__always)
        mutating func setA2(_ v: UInt32) {
            bytes[18] = UInt8((v >> 24) & 0xFF)
            bytes[19] = UInt8((v >> 16) & 0xFF)
            bytes[20] = UInt8((v >> 8) & 0xFF)
            bytes[21] = UInt8(v & 0xFF)
        }
    }

    // MARK: - Precomputed SHA-256 midstate for PK.seed || zeros(48)

    private struct PkContext {
        let pkSeed: [UInt8]
        #if canImport(CommonCrypto)
        private let midstate: CC_SHA256_CTX
        #else
        private let paddedBlock: [UInt8]
        #endif

        init(pkSeed: [UInt8]) {
            precondition(pkSeed.count == SlhDsa.n, "pkSeed must be 16 bytes")
            self.pkSeed = pkSeed
            var block = [UInt8](repeating: 0, count: 64)
            for i in 0..<SlhDsa.n { block[i] = pkSeed[i] }
            #if canImport(CommonCrypto)
            var ctx = CC_SHA256_CTX()
            _ = CC_SHA256_Init(&ctx)
            block.withUnsafeBytes { ptr in
                _ = CC_SHA256_Update(&ctx, ptr.baseAddress, CC_LONG(ptr.count))
            }
            self.midstate = ctx
            #else
            self.paddedBlock = block
            #endif
        }

        /// SHA-256(PK.seed || zeros(48) || adrs_c || data)[0..<16] -> written to `out`.
        /// Safe even when `out` aliases `data`: input is fully absorbed before output is written.
        @inline(__always)
        func hashN(
            adrs: [UInt8],
            data: UnsafeRawBufferPointer,
            into out: UnsafeMutablePointer<UInt8>
        ) {
            #if canImport(CommonCrypto)
            var ctx = midstate
            adrs.withUnsafeBytes { ptr in
                _ = CC_SHA256_Update(&ctx, ptr.baseAddress, CC_LONG(ptr.count))
            }
            if data.count > 0 {
                _ = CC_SHA256_Update(&ctx, data.baseAddress, CC_LONG(data.count))
            }
            var digest: (
                UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8,
                UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8,
                UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8,
                UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8
            ) = (
                0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
                0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0
            )
            withUnsafeMutableBytes(of: &digest) { digPtr in
                let base = digPtr.baseAddress!.assumingMemoryBound(to: UInt8.self)
                _ = CC_SHA256_Final(base, &ctx)
                for i in 0..<SlhDsa.n {
                    out[i] = base[i]
                }
            }
            #else
            var h = SHA256()
            h.update(data: paddedBlock)
            h.update(data: adrs)
            if data.count > 0 {
                h.update(bufferPointer: data)
            }
            let digest = h.finalize()
            digest.withUnsafeBytes { digPtr in
                let base = digPtr.baseAddress!.assumingMemoryBound(to: UInt8.self)
                for i in 0..<SlhDsa.n {
                    out[i] = base[i]
                }
            }
            #endif
        }

        @inline(__always)
        func hashN(adrs: [UInt8], data: [UInt8], into out: UnsafeMutablePointer<UInt8>) {
            data.withUnsafeBytes { ptr in
                hashN(adrs: adrs, data: ptr, into: out)
            }
        }

        func hashN(adrs: [UInt8], data: [UInt8]) -> [UInt8] {
            var out = [UInt8](repeating: 0, count: SlhDsa.n)
            out.withUnsafeMutableBufferPointer { outBuf in
                hashN(adrs: adrs, data: data, into: outBuf.baseAddress!)
            }
            return out
        }

        @inline(__always)
        func prf(skSeed: [UInt8], adrs: [UInt8], into out: UnsafeMutablePointer<UInt8>) {
            hashN(adrs: adrs, data: skSeed, into: out)
        }
    }

    // MARK: - Message randomization & hashing (FIPS 205 Section 11.2)

    private static func prfMsg(skPrf: [UInt8], optRand: [UInt8], msg: [UInt8]) -> [UInt8] {
        var mac = HMAC<SHA256>(key: SymmetricKey(data: skPrf))
        mac.update(data: optRand)
        mac.update(data: msg)
        let digest = Array(mac.finalize())
        return Array(digest[0..<n])
    }

    private static func mgf1Sha256(seed: [UInt8], length: Int) -> [UInt8] {
        var out = [UInt8]()
        out.reserveCapacity(length)
        var input = seed
        input.append(contentsOf: [0, 0, 0, 0])
        let ctrOffset = seed.count
        var ctr: UInt32 = 0
        while out.count < length {
            input[ctrOffset] = UInt8((ctr >> 24) & 0xFF)
            input[ctrOffset + 1] = UInt8((ctr >> 16) & 0xFF)
            input[ctrOffset + 2] = UInt8((ctr >> 8) & 0xFF)
            input[ctrOffset + 3] = UInt8(ctr & 0xFF)
            let digest = Hashes.sha256(input)
            let take = min(digest.count, length - out.count)
            out.append(contentsOf: digest[0..<take])
            ctr += 1
        }
        return out
    }

    private static func hMsg(
        r: [UInt8],
        pkSeed: [UInt8],
        pkRoot: [UInt8],
        msg: [UInt8]
    ) -> [UInt8] {
        var innerHasher = SHA256()
        innerHasher.update(data: r)
        innerHasher.update(data: pkSeed)
        innerHasher.update(data: pkRoot)
        innerHasher.update(data: msg)
        let inner = Array(innerHasher.finalize())
        return mgf1Sha256(seed: r + pkSeed + inner, length: m)
    }

    private static func parseDigestIndices(_ digest: [UInt8]) -> (idxTree: UInt64, idxLeaf: Int) {
        var idxTree: UInt64 = 0
        for i in 21..<28 {
            idxTree = (idxTree << 8) | UInt64(digest[i])
        }
        idxTree &= (UInt64(1) << UInt64(h - hPrime)) - 1

        let rawLeaf = (Int(digest[28]) << 8) | Int(digest[29])
        let idxLeaf = rawLeaf & ((1 << hPrime) - 1)
        return (idxTree, idxLeaf)
    }

    // MARK: - WOTS+ (w = 16, len1 = 32, len2 = 3, len = 35)

    private static func wotsMsgDigits(_ msg: [UInt8]) -> [Int] {
        precondition(msg.count == n)
        var digits = [Int]()
        digits.reserveCapacity(len)
        var csum = 0
        for b in msg {
            let hi = Int((b >> 4) & 0x0F)
            let lo = Int(b & 0x0F)
            digits.append(hi)
            digits.append(lo)
            csum += (w - 1 - hi) + (w - 1 - lo)
        }
        // Left-shift checksum by (8 - ((len2 * 4) % 8)) = 4 bits into 2 big-endian bytes,
        // then extract the top len2 = 3 nibbles.
        let shifted = csum << 4
        digits.append((shifted >> 12) & 0x0F)
        digits.append((shifted >> 8) & 0x0F)
        digits.append((shifted >> 4) & 0x0F)
        return digits
    }

    @inline(__always)
    private static func chainInPlace(
        ctx: PkContext,
        buf: UnsafeMutablePointer<UInt8>,
        start: Int,
        steps: Int,
        adrs: inout Adrs
    ) {
        guard steps > 0 else { return }
        let raw = UnsafeRawBufferPointer(start: buf, count: n)
        for step in start..<(start + steps) {
            adrs.setA2(UInt32(step))
            ctx.hashN(adrs: adrs.bytes, data: raw, into: buf)
        }
    }

    private static func wotsPkGen(
        ctx: PkContext,
        skSeed: [UInt8],
        layer: UInt8,
        tree: UInt64,
        kp: UInt32,
        into out: UnsafeMutablePointer<UInt8>
    ) {
        var parts = [UInt8](repeating: 0, count: len * n)
        var prfAdrs = Adrs(layer: layer, tree: tree, type: adrsWotsPrf, kp: kp, a1: 0, a2: 0)
        var hashAdrs = Adrs(layer: layer, tree: tree, type: adrsWotsHash, kp: kp, a1: 0, a2: 0)

        parts.withUnsafeMutableBufferPointer { partsBuf in
            let base = partsBuf.baseAddress!
            for i in 0..<len {
                let slot = base.advanced(by: i * n)
                let chainIdx = UInt32(i)
                prfAdrs.setA1(chainIdx)
                ctx.prf(skSeed: skSeed, adrs: prfAdrs.bytes, into: slot)
                hashAdrs.setA1(chainIdx)
                chainInPlace(ctx: ctx, buf: slot, start: 0, steps: w - 1, adrs: &hashAdrs)
            }
        }
        let pkAdrs = Adrs(layer: layer, tree: tree, type: adrsWotsPk, kp: kp, a1: 0, a2: 0)
        ctx.hashN(adrs: pkAdrs.bytes, data: parts, into: out)
    }

    private static func wotsSign(
        ctx: PkContext,
        msg: [UInt8],
        skSeed: [UInt8],
        layer: UInt8,
        tree: UInt64,
        kp: UInt32
    ) -> [UInt8] {
        let digits = wotsMsgDigits(msg)
        var sig = [UInt8](repeating: 0, count: len * n)
        var prfAdrs = Adrs(layer: layer, tree: tree, type: adrsWotsPrf, kp: kp, a1: 0, a2: 0)
        var hashAdrs = Adrs(layer: layer, tree: tree, type: adrsWotsHash, kp: kp, a1: 0, a2: 0)

        sig.withUnsafeMutableBufferPointer { sigBuf in
            let base = sigBuf.baseAddress!
            for i in 0..<len {
                let slot = base.advanced(by: i * n)
                let chainIdx = UInt32(i)
                prfAdrs.setA1(chainIdx)
                ctx.prf(skSeed: skSeed, adrs: prfAdrs.bytes, into: slot)
                hashAdrs.setA1(chainIdx)
                chainInPlace(ctx: ctx, buf: slot, start: 0, steps: digits[i], adrs: &hashAdrs)
            }
        }
        return sig
    }

    private static func wotsPkFromSig(
        ctx: PkContext,
        sig: [UInt8],
        sigOffset: Int,
        msg: [UInt8],
        layer: UInt8,
        tree: UInt64,
        kp: UInt32
    ) -> [UInt8] {
        let digits = wotsMsgDigits(msg)
        var parts = [UInt8](repeating: 0, count: len * n)
        var hashAdrs = Adrs(layer: layer, tree: tree, type: adrsWotsHash, kp: kp, a1: 0, a2: 0)

        parts.withUnsafeMutableBufferPointer { partsBuf in
            let base = partsBuf.baseAddress!
            for i in 0..<len {
                let slot = base.advanced(by: i * n)
                let srcStart = sigOffset + i * n
                for b in 0..<n { slot[b] = sig[srcStart + b] }
                hashAdrs.setA1(UInt32(i))
                chainInPlace(
                    ctx: ctx,
                    buf: slot,
                    start: digits[i],
                    steps: w - 1 - digits[i],
                    adrs: &hashAdrs
                )
            }
        }
        let pkAdrs = Adrs(layer: layer, tree: tree, type: adrsWotsPk, kp: kp, a1: 0, a2: 0)
        return ctx.hashN(adrs: pkAdrs.bytes, data: parts)
    }

    // MARK: - XMSS (h' = 9, 512 leaves per subtree)

    private static func xmssTreeAndAuth(
        ctx: PkContext,
        skSeed: [UInt8],
        layer: UInt8,
        tree: UInt64,
        targetLeaf: Int
    ) -> (root: [UInt8], auth: [UInt8]) {
        var nodes = [UInt8](repeating: 0, count: xmssLeaves * n)
        var auth = [UInt8]()
        if targetLeaf >= 0 { auth.reserveCapacity(hPrime * n) }

        nodes.withUnsafeMutableBufferPointer { buf in
            let base = buf.baseAddress!
            for i in 0..<xmssLeaves {
                wotsPkGen(
                    ctx: ctx,
                    skSeed: skSeed,
                    layer: layer,
                    tree: tree,
                    kp: UInt32(i),
                    into: base.advanced(by: i * n)
                )
            }

            var count = xmssLeaves
            var idx = targetLeaf
            var treeAdrs = Adrs(layer: layer, tree: tree, type: adrsTree, kp: 0, a1: 0, a2: 0)

            for height in 0..<hPrime {
                if targetLeaf >= 0 {
                    let sib = idx ^ 1
                    let sibPtr = base.advanced(by: sib * n)
                    for b in 0..<n { auth.append(sibPtr[b]) }
                    idx >>= 1
                }
                let nextCount = count >> 1
                treeAdrs.setA1(UInt32(height + 1))
                for j in 0..<nextCount {
                    treeAdrs.setA2(UInt32(j))
                    let pair = UnsafeRawBufferPointer(
                        start: base.advanced(by: 2 * j * n),
                        count: 2 * n
                    )
                    ctx.hashN(adrs: treeAdrs.bytes, data: pair, into: base.advanced(by: j * n))
                }
                count = nextCount
            }
        }

        return (Array(nodes[0..<n]), auth)
    }

    private static func xmssPkFromSig(
        ctx: PkContext,
        leafIdx: Int,
        sig: [UInt8],
        sigOffset: Int,
        msg: [UInt8],
        layer: UInt8,
        tree: UInt64
    ) -> [UInt8] {
        let wotsLen = len * n
        var node = wotsPkFromSig(
            ctx: ctx,
            sig: sig,
            sigOffset: sigOffset,
            msg: msg,
            layer: layer,
            tree: tree,
            kp: UInt32(leafIdx)
        )
        var idx = leafIdx
        var pair = [UInt8](repeating: 0, count: 2 * n)
        var treeAdrs = Adrs(layer: layer, tree: tree, type: adrsTree, kp: 0, a1: 0, a2: 0)

        for height in 0..<hPrime {
            let sibStart = sigOffset + wotsLen + height * n
            if (idx & 1) == 0 {
                for b in 0..<n { pair[b] = node[b] }
                for b in 0..<n { pair[n + b] = sig[sibStart + b] }
            } else {
                for b in 0..<n { pair[b] = sig[sibStart + b] }
                for b in 0..<n { pair[n + b] = node[b] }
            }
            idx >>= 1
            treeAdrs.setA1(UInt32(height + 1))
            treeAdrs.setA2(UInt32(idx))
            node = ctx.hashN(adrs: treeAdrs.bytes, data: pair)
        }
        return node
    }

    // MARK: - FORS (k = 14 trees of height a = 12)

    /// Extract `k = 14` 12-bit indices from 21-byte `md` (FIPS 205 `base_2b`).
    private static func forsIndices(_ md: [UInt8]) -> [Int] {
        var indices = [Int]()
        indices.reserveCapacity(k)
        var bits = 0
        var total: UInt32 = 0
        var pos = 0
        let mask: UInt32 = UInt32((1 << a) - 1)
        for _ in 0..<k {
            while bits < a {
                total = (total << 8) | UInt32(md[pos])
                pos += 1
                bits += 8
            }
            bits -= a
            indices.append(Int((total >> bits) & mask))
            total &= (UInt32(1) << bits) - 1
        }
        return indices
    }

    private static func forsSign(
        ctx: PkContext,
        md: [UInt8],
        skSeed: [UInt8],
        tree: UInt64,
        kp: UInt32
    ) -> (sig: [UInt8], pk: [UInt8]) {
        let indices = forsIndices(md)
        var sig = [UInt8]()
        sig.reserveCapacity(k * (1 + a) * n)
        var roots = [UInt8](repeating: 0, count: k * n)
        var nodes = [UInt8](repeating: 0, count: forsLeaves * n)
        var tmpSk = [UInt8](repeating: 0, count: n)
        defer { Redact.wipe(&tmpSk) }

        var prfAdrs = Adrs(layer: 0, tree: tree, type: adrsForsPrf, kp: kp, a1: 0, a2: 0)
        var treeAdrs = Adrs(layer: 0, tree: tree, type: adrsForsTree, kp: kp, a1: 0, a2: 0)

        for (i, idx) in indices.enumerated() {
            let baseIdx = UInt32(i * forsLeaves)

            // Secret leaf value for the chosen index.
            prfAdrs.setA2(baseIdx + UInt32(idx))
            tmpSk.withUnsafeMutableBufferPointer { skBuf in
                ctx.prf(skSeed: skSeed, adrs: prfAdrs.bytes, into: skBuf.baseAddress!)
            }
            sig.append(contentsOf: tmpSk)

            // Bottom-up pass over all 4096 leaves of FORS subtree i.
            nodes.withUnsafeMutableBufferPointer { buf in
                let base = buf.baseAddress!
                treeAdrs.setA1(0)
                for j in 0..<forsLeaves {
                    let leafIdx = baseIdx + UInt32(j)
                    prfAdrs.setA2(leafIdx)
                    tmpSk.withUnsafeMutableBufferPointer { skBuf in
                        ctx.prf(skSeed: skSeed, adrs: prfAdrs.bytes, into: skBuf.baseAddress!)
                    }
                    treeAdrs.setA2(leafIdx)
                    tmpSk.withUnsafeBytes { skPtr in
                        ctx.hashN(adrs: treeAdrs.bytes, data: skPtr, into: base.advanced(by: j * n))
                    }
                }

                var cur = idx
                var count = forsLeaves
                for height in 0..<a {
                    let sib = cur ^ 1
                    let sibPtr = base.advanced(by: sib * n)
                    for b in 0..<n { sig.append(sibPtr[b]) }
                    cur >>= 1
                    let nextCount = count >> 1
                    let shiftedBase = baseIdx >> UInt32(height + 1)
                    treeAdrs.setA1(UInt32(height + 1))
                    for j in 0..<nextCount {
                        treeAdrs.setA2(shiftedBase + UInt32(j))
                        let pair = UnsafeRawBufferPointer(
                            start: base.advanced(by: 2 * j * n),
                            count: 2 * n
                        )
                        ctx.hashN(adrs: treeAdrs.bytes, data: pair, into: base.advanced(by: j * n))
                    }
                    count = nextCount
                }

                let rootOffset = i * n
                for b in 0..<n { roots[rootOffset + b] = base[b] }
            }
        }

        let rootsAdrs = Adrs(layer: 0, tree: tree, type: adrsForsRoots, kp: kp, a1: 0, a2: 0)
        let pk = ctx.hashN(adrs: rootsAdrs.bytes, data: roots)
        return (sig, pk)
    }

    private static func forsPkFromSig(
        ctx: PkContext,
        sig: [UInt8],
        sigOffset: Int,
        md: [UInt8],
        tree: UInt64,
        kp: UInt32
    ) -> [UInt8] {
        let indices = forsIndices(md)
        var roots = [UInt8](repeating: 0, count: k * n)
        var pos = sigOffset
        var skVal = [UInt8](repeating: 0, count: n)
        var pair = [UInt8](repeating: 0, count: 2 * n)
        var treeAdrs = Adrs(layer: 0, tree: tree, type: adrsForsTree, kp: kp, a1: 0, a2: 0)

        for (i, idx) in indices.enumerated() {
            let baseIdx = UInt32(i * forsLeaves)
            for b in 0..<n { skVal[b] = sig[pos + b] }
            pos += n

            treeAdrs.setA1(0)
            treeAdrs.setA2(baseIdx + UInt32(idx))
            var node = ctx.hashN(adrs: treeAdrs.bytes, data: skVal)

            var cur = idx
            for height in 0..<a {
                if (cur & 1) == 0 {
                    for b in 0..<n { pair[b] = node[b] }
                    for b in 0..<n { pair[n + b] = sig[pos + b] }
                } else {
                    for b in 0..<n { pair[b] = sig[pos + b] }
                    for b in 0..<n { pair[n + b] = node[b] }
                }
                pos += n
                cur >>= 1
                treeAdrs.setA1(UInt32(height + 1))
                treeAdrs.setA2((baseIdx >> UInt32(height + 1)) + UInt32(cur))
                node = ctx.hashN(adrs: treeAdrs.bytes, data: pair)
            }

            let rootOffset = i * n
            for b in 0..<n { roots[rootOffset + b] = node[b] }
        }

        let rootsAdrs = Adrs(layer: 0, tree: tree, type: adrsForsRoots, kp: kp, a1: 0, a2: 0)
        return ctx.hashN(adrs: rootsAdrs.bytes, data: roots)
    }

    private static func constantTimeEqual(_ lhs: [UInt8], _ rhs: [UInt8]) -> Bool {
        guard lhs.count == rhs.count else { return false }
        var diff: UInt8 = 0
        for i in 0..<lhs.count { diff |= lhs[i] ^ rhs[i] }
        return diff == 0
    }
}
