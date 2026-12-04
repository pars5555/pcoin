package org.pcoin.miner.wallet

/**
 * PCoin's published key derivation. This file IS the specification as far as
 * the app is concerned, and it must stay in step with the "Wallet / key
 * derivation" section of PCOIN.md — any future wallet restoring the same twelve
 * words depends on both saying exactly the same thing.
 *
 *   m / 84' / 9444' / account' / change / index
 *
 * Purpose 84' is BIP84 (native SegWit P2WPKH), which produces the "pc1q..."
 * bech32 addresses PCoin's wallet defaults to.
 *
 * Coin type 9444' is PCoin's own, matching its P2P port, and is unregistered in
 * SLIP-44 (a registration PR is the plan, but shipping does not wait on it).
 * The coin type is load-bearing in a way it is not for most chains: PCoin
 * inherited Bitcoin's EXT_SECRET_KEY version bytes, so PCoin extended keys
 * serialise as literal "xprv..." and a Bitcoin xprv parses in a PCoin
 * descriptor. Coin type 0 would therefore make one phrase derive
 * byte-identical keys on both chains. 9444' is the only thing keeping the two
 * trees apart — never change it, and never use it on a test network, where
 * SLIP-44's universal "coin type 1 = all testnets" applies instead.
 */
object PcoinDerivation {

    enum class Network(
        val coinType: Int,
        /** base58Prefixes[EXT_SECRET_KEY] from kernel/chainparams.cpp. */
        val extSecretKeyVersion: ByteArray,
        val bech32Hrp: String,
        /** Genesis nTime: the true lower bound for a restore rescan. */
        val genesisTime: Long,
    ) {
        MAINNET(
            coinType = 9444,
            extSecretKeyVersion = byteArrayOf(0x04, 0x88.toByte(), 0xAD.toByte(), 0xE4.toByte()),
            bech32Hrp = Bech32.HRP_MAINNET,
            genesisTime = 1785600628L,
        ),

        /** Testnet shares SLIP-44 coin type 1 and tprv version bytes with HRP `tpc`. */
        TESTNET(
            coinType = 1,
            extSecretKeyVersion = byteArrayOf(0x04, 0x35, 0x83.toByte(), 0x94.toByte()),
            bech32Hrp = Bech32.HRP_TESTNET,
            genesisTime = 1785600628L,
        ),

        /**
         * Regtest/testnet share "coin type 1" and the tprv version bytes.
         * Present so the derivation is testable end-to-end against a regtest
         * node without ever putting test coins on the mainnet path.
         */
        REGTEST(
            coinType = 1,
            extSecretKeyVersion = byteArrayOf(0x04, 0x35, 0x83.toByte(), 0x94.toByte()),
            bech32Hrp = Bech32.HRP_REGTEST,
            genesisTime = 1785600628L,
        ),
    }

    const val PURPOSE = 84

    /** SegWit v2 post-quantum ECDSA secp256k1 branch: `m/860'/<coin>'/0'/<change>/<index>`. */
    const val PURPOSE_PQ_ECDSA = 860

    /** SegWit v2 post-quantum SLH-DSA seed branch: `m/861'/<coin>'/0'/<change>'/<index>'`. */
    const val PURPOSE_PQ_SEED = 861

    /** Fixed at 0 for v1. Not exposed in the UI; 1', 2', ... are reserved. */
    const val ACCOUNT = 0

    const val CHAIN_EXTERNAL = 0
    const val CHAIN_INTERNAL = 1

    /**
     * How many scriptPubKeys per chain the node pre-derives and rescans for.
     *
     * This is not the BIP44 gap limit (20, a UI concept). PCoin's chain is tiny,
     * so importing 1000 external + 1000 internal costs nothing and means a
     * restore finds funds up to index 999 with no gap-limit logic at all.
     */
    const val IMPORT_RANGE_END = 999

    /**
     * Initial pre-derivation range per chain for `pqv2(...)` descriptors (`[0, 15]`).
     *
     * SLH-DSA-SHA2-128s keygen is much heavier than secp256k1 (~1.5 s for 16
     * keys per chain on mobile), and `pcoind` automatically tops up the keypool
     * on demand as addresses are consumed or discovered during rescan.
     */
    const val PQ_IMPORT_RANGE_END = 15

    /** The mining payout address: index 0, generated once, reused forever. */
    val PAYOUT_PATH_SUFFIX = intArrayOf(CHAIN_EXTERNAL, 0)

    fun accountPath(network: Network, account: Int = ACCOUNT): IntArray = intArrayOf(
        Bip32.hardened(PURPOSE),
        Bip32.hardened(network.coinType),
        Bip32.hardened(account),
    )

    fun pqEcdsaAccountPath(network: Network, account: Int = ACCOUNT): IntArray = intArrayOf(
        Bip32.hardened(PURPOSE_PQ_ECDSA),
        Bip32.hardened(network.coinType),
        Bip32.hardened(account),
    )

    fun pqSeedAccountPath(network: Network, account: Int = ACCOUNT): IntArray = intArrayOf(
        Bip32.hardened(PURPOSE_PQ_SEED),
        Bip32.hardened(network.coinType),
        Bip32.hardened(account),
    )

    /** "m/84h/9444h/0h" — written with h, which is identical to ' but safe in JSON and shells. */
    fun accountPathString(network: Network, account: Int = ACCOUNT): String =
        "m/${PURPOSE}h/${network.coinType}h/${account}h"

    /** "m/860h/9444h/0h" — PQ v2 ECDSA account path. */
    fun pqEcdsaAccountPathString(network: Network, account: Int = ACCOUNT): String =
        "m/${PURPOSE_PQ_ECDSA}h/${network.coinType}h/${account}h"

    /** "m/861h/9444h/0h" — PQ v2 SLH-DSA seed account path. */
    fun pqSeedAccountPathString(network: Network, account: Int = ACCOUNT): String =
        "m/${PURPOSE_PQ_SEED}h/${network.coinType}h/${account}h"

    /** The origin field of a BIP-84 descriptor: "[<fingerprint>/84h/9444h/0h]". */
    fun originString(masterFingerprintHex: String, network: Network, account: Int = ACCOUNT): String =
        "[$masterFingerprintHex/${PURPOSE}h/${network.coinType}h/${account}h]"

    /** The ECDSA origin field of a PQ v2 descriptor: "[<fingerprint>/860h/9444h/0h]". */
    fun pqEcdsaOriginString(masterFingerprintHex: String, network: Network, account: Int = ACCOUNT): String =
        "[$masterFingerprintHex/${PURPOSE_PQ_ECDSA}h/${network.coinType}h/${account}h]"

    /** The SLH-DSA seed origin field of a PQ v2 descriptor: "[<fingerprint>/861h/9444h/0h]". */
    fun pqSeedOriginString(masterFingerprintHex: String, network: Network, account: Int = ACCOUNT): String =
        "[$masterFingerprintHex/${PURPOSE_PQ_SEED}h/${network.coinType}h/${account}h]"

    /**
     * Everything the node and the UI need, derived once from a mnemonic.
     *
     * Holds account-level xprvs (`84'`, `860'`, `861'`), deliberately not the
     * root. The node is given keys that can spend account 0 and nothing else: a
     * stolen wallet.dat exposes neither the seed nor any future account, and
     * cannot be reversed into the twelve words. The root private key never
     * leaves this process.
     */
    class AccountKeys(
        val network: Network,
        val masterFingerprintHex: String,
        private val accountKey: Bip32.ExtendedKey,
        private val pqEcdsaAccountKey: Bip32.ExtendedKey,
        private val pqSeedAccountKey: Bip32.ExtendedKey,
        val account: Int = ACCOUNT,
    ) {
        /** Secret. Never log this, never put it in a notification. */
        fun accountXprv(): String = accountKey.serialize(network.extSecretKeyVersion)

        /** Secret (`m/860'/<coin>'/0'`). Never log this. */
        fun pqEcdsaAccountXprv(): String = pqEcdsaAccountKey.serialize(network.extSecretKeyVersion)

        /** Secret (`m/861'/<coin>'/0'`). Never log this. */
        fun pqSeedAccountXprv(): String = pqSeedAccountKey.serialize(network.extSecretKeyVersion)

        /**
         * The ranged BIP-84 descriptor for one chain, e.g.
         * `wpkh([fp/84h/9444h/0h]xprv.../0/<star>)` with `<star>` the literal
         * wildcard. No checksum yet; importdescriptors requires one and
         * DescriptorInstaller obtains it from the node.
         */
        fun descriptor(chain: Int): String =
            "wpkh(${originString(masterFingerprintHex, network, account)}${accountXprv()}/$chain/*)"

        /**
         * The ranged SegWit v2 PQ descriptor for one chain, e.g.
         * `pqv2([fp/860h/9444h/0h]xprv_860/0/<star>,[fp/861h/9444h/0h]xprv_861/0h/<star>h)`.
         * No checksum yet; DescriptorInstaller obtains it from the node.
         */
        fun pqDescriptor(chain: Int): String =
            "pqv2(" +
                "${pqEcdsaOriginString(masterFingerprintHex, network, account)}${pqEcdsaAccountXprv()}/$chain/*," +
                "${pqSeedOriginString(masterFingerprintHex, network, account)}${pqSeedAccountXprv()}/${chain}h/*h)"

        /** The address at m/84'/coin'/0'/change/index, computed locally. */
        fun address(chain: Int, index: Int): String {
            val chainNode = Bip32.derivePath(accountKey, intArrayOf(chain))
            val leaf = try {
                Bip32.derivePath(chainNode, intArrayOf(index))
            } finally {
                chainNode.wipe()
            }
            return try {
                Bech32.encodeP2wpkh(network.bech32Hrp, Hashes.hash160(leaf.publicKey))
            } finally {
                leaf.wipe()
            }
        }

        /**
         * The SegWit v2 post-quantum address (`pc1z…` / `tpc1z…` / `pcrt1z…`)
         * at `m/860'/coin'/0'/chain/index` + `m/861'/coin'/0'/chain'/index'`,
         * computed locally via [SlhDsa] with all leaf secrets wiped before return.
         */
        fun pqAddress(chain: Int, index: Int): String {
            val ecdsaChain = Bip32.derivePath(pqEcdsaAccountKey, intArrayOf(chain))
            val ecdsaLeaf = try {
                Bip32.derivePath(ecdsaChain, intArrayOf(index))
            } finally {
                ecdsaChain.wipe()
            }
            val pqChain = Bip32.derivePath(pqSeedAccountKey, intArrayOf(Bip32.hardened(chain)))
            val pqSeedLeaf = try {
                Bip32.derivePath(pqChain, intArrayOf(Bip32.hardened(index)))
            } finally {
                pqChain.wipe()
            }
            var pqSeed48: ByteArray? = null
            var pqKeyPair: SlhDsa.KeyPair? = null
            return try {
                pqSeed48 = SlhDsa.deriveSeedFromKey(pqSeedLeaf.key)
                pqKeyPair = SlhDsa.keygenFromSeed(pqSeed48)
                val program = SlhDsa.computePqV2Program(ecdsaLeaf.publicKey, pqKeyPair.publicKey)
                Bech32.encodePqV2(network.bech32Hrp, program)
            } finally {
                ecdsaLeaf.wipe()
                pqSeedLeaf.wipe()
                pqSeed48?.fill(0)
                pqKeyPair?.wipe()
            }
        }

        /** m/84'/coin'/0'/0/0 — the mining payout address. */
        fun payoutAddress(): String = address(CHAIN_EXTERNAL, 0)

        fun wipe() {
            accountKey.wipe()
            pqEcdsaAccountKey.wipe()
            pqSeedAccountKey.wipe()
        }
    }

    /**
     * mnemonic -> seed -> master -> account keys (`84'`, `860'`, `861'`).
     *
     * The seed and the master key are wiped before returning: the only secrets
     * that survive this call are the account keys, and the only secrets that
     * ever cross the RPC boundary are their xprvs, once, at wallet creation or
     * PQ upgrade.
     */
    fun accountKeys(
        bip39: Bip39,
        mnemonic: CharArray,
        network: Network,
        passphrase: String = "",
        account: Int = ACCOUNT,
    ): AccountKeys {
        val seed = bip39.toSeed(mnemonic, passphrase)
        val master = try {
            Bip32.fromSeed(seed)
        } finally {
            seed.fill(0)
        }
        return try {
            val fingerprint = master.fingerprint.toHex()
            val acct = deriveAccountKey(master, accountPath(network, account))
            val pqEcdsaAcct = deriveAccountKey(master, pqEcdsaAccountPath(network, account))
            val pqSeedAcct = deriveAccountKey(master, pqSeedAccountPath(network, account))
            AccountKeys(network, fingerprint, acct, pqEcdsaAcct, pqSeedAcct, account)
        } finally {
            master.wipe()
        }
    }

    /** Derives a path from [master], wiping every intermediate node along the way. */
    private fun deriveAccountKey(master: Bip32.ExtendedKey, path: IntArray): Bip32.ExtendedKey {
        var current = master
        for (i in path.indices) {
            val next = Bip32.derivePath(current, intArrayOf(path[i]))
            if (current !== master) current.wipe()
            current = next
        }
        return current
    }
}
