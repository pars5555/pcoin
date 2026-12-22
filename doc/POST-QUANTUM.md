# Post-quantum security plan (SegWit v2 / `pc1z…`)

PCoin inherits Bitcoin Core's transaction signature scheme (`secp256k1` ECDSA and Taproot Schnorr in
`src/key.cpp`). No wallet on Bitcoin or PCoin can be broken by a quantum computer today, and this
document does not describe an emergency. It records what PCoin's actual on-chain exposure looks
like, why the proposed upgrade avoids lattice cryptography altogether, and how PCoin can add
post-quantum addresses cleanly via a height-activated SegWit v2 soft fork when ready.

This is a **design specification**, not a scheduled fork. No consensus rule has changed yet.

---

## 1. Where PCoin stands today

### On-chain audit (mainnet height 19,524; 2026-12-04)

| Script type | Public key visibility | UTXOs | Addresses | Balance (PCN) | Share of supply |
|---|---|---:|---:|---:|---:|
| `witness_v0_keyhash` (`pc1q…`) | **Hidden behind `HASH160`** (never spent) | 393,714 | 873 | 601,757.05 | 61.64% |
| `witness_v0_keyhash` (`pc1q…`) | **Exposed by address reuse** (spent >= 1 time) | 45,639 | 120 | 374,442.95 | 38.36% |
| `witness_v1_taproot` (`pc1p…`), `pubkey` (P2PK), legacy | — | 0 | 0 | 0.00 | 0.00% |
| **Total unspent** | | **439,353** | **993** | **976,200.00** | **100.00%** |

Key facts from the codebase and chain:

- **No legacy P2PK or Taproot exposure:** PCoin activated SegWit at block 1
  (`src/kernel/chainparams.cpp`), and 100% of mainnet UTXOs today are Bech32 v0 P2WPKH (`pc1q…`).
  Official wallets, pools (`contrib/pool/block.mjs`), and admin tooling refuse Taproot (`pc1p…`).
- **Why fresh `pc1q…` addresses are already partially shielded:** An unspent `pc1q…` output commits
  only to `RIPEMD160(SHA256(pubkey))`. Shor's algorithm does not invert cryptographic hashes; the
  raw `secp256k1` public key stays hidden until a spend transaction is broadcast.
- **Where exposure actually exists today:**
  1. **Address reuse (~38.4% of supply):** Any `pc1q…` address that has spent at least once has
     already placed its raw `secp256k1` public key on-chain permanently. Reused mining payout
     addresses and operational/treasury addresses account for nearly all of this.
  2. **Mempool spend window:** Even on a fresh `pc1q…` address, spending reveals the public key in
     the mempool until the transaction is confirmed (~10 minutes target).
  3. **Taproot (`pc1p…`):** Active in consensus (`DEPLOYMENT_TAPROOT = ALWAYS_ACTIVE`), so any user
     who manually generates a `pc1p…` address exposes a tweaked public key immediately.
- **Mining (RandomX PoW) is unaffected by Shor's algorithm:** RandomX relies on symmetric/hash
  primitives and memory-hard execution, not elliptic curves or lattices.

---

## 2. Why hash-based signatures (`SLH-DSA`, NIST FIPS 205) — not lattices

Post-quantum signature standards fall into two main families:

- **Lattice-based** (e.g. NIST FIPS 204 `ML-DSA` / Dilithium): compact (~2.4 KB signatures), but
  rely on structured module-lattice hardness assumptions that remain an active target of
  cryptanalytic and quantum-algorithm research.
- **Stateless hash-based** (NIST FIPS 205 **`SLH-DSA`** / SPHINCS+): rely **solely on hash
  function security** (SHA-256 / SHAKE-256) — the same conservative assumption PCoin already bets
  its block headers, Merkle trees, and address hashes on. Zero elliptic-curve assumptions, zero
  lattice assumptions, and **stateless** (unlike XMSS/LMS, restoring from a paper backup or signing
  from two devices cannot silently destroy security by reusing a one-time state counter).

| Parameter set | Security assumption | Pubkey | Signature | Verify cost (1 core) |
|---|---|---:|---:|---:|
| `secp256k1` ECDSA (current) | Elliptic-curve DLP | 33 B | ~72 B | ~0.05 ms |
| **`SLH-DSA-SHA2-128s` (FIPS 205)** | **SHA-256 only** | **32 B** | **7,856 B** | **~1–2 ms** |

The trade-off is signature size (7,856 bytes). On Bitcoin, full blocks make 7.8 KB signatures
expensive. On PCoin, blocks are far below `MAX_BLOCK_WEIGHT = 4,000,000` (`src/consensus/consensus.h`),
so conservative hash-based security is practical without raising the block size cap.

---

## 3. Staged rollout

### Phase 1 — Address hygiene (today, zero protocol change)

- Hold long-term / cold balances on **fresh, never-spent `pc1q…` addresses** so public keys remain
  behind `HASH160`. Never send a partial spend back to the same cold address; send change to a new
  unused address.
- Keep official wallets, pools, and exchange/market deposit generators on `pc1q…` (not `pc1p…`).
- Periodically sweep accumulated miner rewards from long-lived payout addresses to a fresh cold
  `pc1q…` address.

### Phase 2 — Consensus soft fork: SegWit v2 Hybrid PQ (`pc1z…`)

Bitcoin Core / PCoin's script engine (`src/script/interpreter.cpp`, `VerifyWitnessProgram`)
explicitly reserves witness versions `OP_2`..`OP_16` as soft-fork upgradable witness programs
(currently anyone-can-spend under consensus, rejected by policy via
`SCRIPT_VERIFY_DISCOURAGE_UPGRADABLE_WITNESS_PROGRAM`).

#### 3.1 Address format (`pc1z…`)

- **Witness version:** `2` (`OP_2`, `0x52`).
- **Witness program:** **32 bytes** (`scriptPubKey` = `0x52 0x20 <32-byte program>`, 34 bytes total).
- **Encoding:** **Bech32m** (BIP-350) with HRP `pc` (mainnet) / `tpc` (testnet) / `pcrt` (regtest).
  Because Bech32 character index `2` is `'z'`, mainnet addresses begin with **`pc1z…`**.
- **Program commitment:**
  ```text
  program = SHA256( SHA256("PCoin/PQ/v2/pk") || SHA256("PCoin/PQ/v2/pk")
                    || secp256k1_compressed_pubkey (33 B)
                    || slh_dsa_sha2_128s_pubkey    (32 B) )
  ```
  Both public keys stay completely hidden on-chain until the output is spent.

#### 3.2 Hybrid witness verification (`secp256k1` + `SLH-DSA-SHA2-128s`)

Requiring **both** signatures prevents any security regression: an attacker must break **both**
classical `secp256k1` *and* hash-based `SLH-DSA-SHA2-128s` to forge a spend.

- **Witness stack (4 items, exact sizes):**
  1. `ecdsa_sig`: DER-encoded low-S `secp256k1` ECDSA signature + 1-byte sighash type (`<= 73 B`)
  2. `ecdsa_pk`: compressed `secp256k1` public key (`33 B`)
  3. `pq_sig`: `SLH-DSA-SHA2-128s` signature + 1-byte sighash type (`7,857 B` = `7,856 B` + `1 B`)
  4. `pq_pk`: `SLH-DSA-SHA2-128s` public key (`32 B`)
- **Direct native verification in `VerifyWitnessProgram()`:** Just like Taproot key-path spends
  (`src/script/interpreter.cpp:1942-1960`), witness v2 verifies the 4-item stack directly in C++
  without pushing the 7,856-byte signature through `EvalScript()`. That avoids raising the global
  `MAX_SCRIPT_ELEMENT_SIZE` (520 B) or `MAX_STANDARD_P2WSH_STACK_ITEM_SIZE` (80 B) limits.
- **Consensus checks (all must pass):**
  1. `!is_p2sh` (native SegWit v2 only; no P2SH-wrapped v2).
  2. `stack.size() == 4`, `ecdsa_pk.size() == 33`, `pq_pk.size() == 32`, `pq_sig.size() == 7857`,
     and `ecdsa_sig.back() == pq_sig.back()` (both signatures commit to the exact same sighash
     type, restricted to standard BIP-341 sighash flags).
  3. `TaggedHash("PCoin/PQ/v2/pk", ecdsa_pk || pq_pk) == program`.
  4. `ecdsa_sig` verifies over the v2 sighash under `ecdsa_pk` (strict DER + low-S).
  5. `pq_sig[0..7855]` verifies over the v2 sighash under `pq_pk` using NIST FIPS 205
     `SLH-DSA-SHA2-128s` (`ctx = "PCoin/PQ/v2/sig"` domain separation).

#### 3.3 Sighash specification

Use a **BIP-341-style tagged sighash** (`TaggedHash("PCoin/PQ/v2/sighash", …)`) that commits to:

- transaction version, locktime, `sha_prevouts`, `sha_amounts`, **`sha_scriptpubkeys`** (all spent
  input amounts and scripts, preventing fee/input manipulation on offline signers), `sha_sequences`,
  `sha_outputs`, `spend_type`, `input_index`, and `hash_type`.

#### 3.4 Block weight, fees, and DoS bounds

With PCoin's existing consensus constants (`src/consensus/consensus.h` & `src/policy/policy.h`),
**no block-size increase is required**:

- **1-input, 2-output `pc1z…` transaction:**
  - Base (non-witness) size: ~138 bytes -> `552` WU
  - Witness size: ~8,003 bytes (`73 + 34 + 7860 + 33 + overhead`) -> `8,003` WU (`WITNESS_SCALE_FACTOR = 4`)
  - Total weight: **~8,555 WU** (**~2,139 vbytes**)
- **Standardness (`MAX_STANDARD_TX_WEIGHT = 400,000` WU):** Up to ~45 PQ inputs fit in a single
  standard transaction without changing `MAX_STANDARD_TX_WEIGHT`.
- **Throughput (`MAX_BLOCK_WEIGHT = 4,000,000` WU):** Up to **~467 single-input PQ transactions per
  10-minute block** (~67,000 PQ txs/day).
- **CPU DoS bound:** Because every v2 witness consumes >= 7,990 WU, a full 4,000,000 WU block can
  contain at most ~499 v2 inputs. At ~1–2 ms per `SLH-DSA-SHA2-128s` verify on one CPU core,
  worst-case full-block verification stays under **~1 second** (and parallelizes cleanly across
  `CheckQueue` script-verification threads).
- **Policy updates:**
  - Update `IsWitnessStandard()` in `src/policy/policy.cpp` to allow witness v2 32-byte spends with
    the exact 4-item layout above.
  - Keep `SCRIPT_VERIFY_DISCOURAGE_UPGRADABLE_WITNESS_PROGRAM` enabled for `OP_3`..`OP_16`.
  - Keep dust limit calculation in `GetDustThreshold()` consistent for 34-byte `pc1z…` outputs and
    their ~2,139 vbyte spend weight.

#### 3.5 Deterministic BIP-39 / BIP-32 wallet derivation & `pqv2(...)` descriptors

Users do not need a separate backup format. Wallets derive both keys deterministically from the
existing BIP-39 / BIP-32 master seed on **two independent hardened branches** (so breaking a
revealed `secp256k1` public key on `860'` reveals zero information about the `SLH-DSA` seed branch
on `861'`):

- `secp256k1` key: `m/860'/coin'/0'/change/i` (`coin' = 9444'` mainnet — matching PCoin's SLIP-44 coin type in `PCOIN.md` §6 and Windows/Android/iOS wallets so PCoin mainnet keys stay isolated from Bitcoin's `0'`; `1'` testnet/signet/regtest;
  `change = 0` receive, `1` change; separate from BIP-84 `pc1q…` so v0 and v2 keys are never shared).
- `SLH-DSA-SHA2-128s` keypair: derive the 32-byte private key `ikm` on the hardened branch
  `m/861'/coin'/0'/change'/i'` (whose `secp256k1` public key is never published), then produce the
  48-byte `SLH-DSA` seed (`SK.seed || SK.prf || PK.seed`, 16 bytes each) via RFC 5869 HKDF-SHA256:
  `HKDF-SHA256(ikm = privkey_861, salt = "PCoin/SLH-DSA-128s/v2/salt", info = "PCoin/SLH-DSA-128s/v2/seed", L = 48)`.
- **Output descriptors (`src/script/descriptor.cpp`):**
  - Derivable wallet descriptor: `pqv2(xpub/860h/9444h/0h/0/*,xpub/861h/9444h/0h/0h/*h)#checksum`
    (external) and `pqv2(xpub/860h/9444h/0h/1/*,xpub/861h/9444h/0h/1h/*h)#checksum` (internal),
    or account-scoped `pqv2([fp/860h/9444h/0h]xprv_860/0/*,[fp/861h/9444h/0h]xprv_861/0h/*h)#checksum`.
  - Watch-only / inferred descriptor: `pqv2(<ecdsa_pubkey>,<64-hex-slh-dsa-pk>)#checksum`.
  - Wallet RPCs: `getnewaddress "" "pqv2"`, `getrawchangeaddress "pqv2"`,
    `createwalletdescriptor "pqv2"` (upgrades existing descriptor wallets in place), `sendtoaddress`,
    `signrawtransactionwithwallet`, `listdescriptors`, `importdescriptors`, `deriveaddresses`.

Both Windows PCoin Wallet and Android PCoin Wallet can restore `pc1q…` and `pc1z…` balances
from the same 12/24 recovery words.

#### 3.6 Implementation & activation

- **Library:** Zero-dependency C++20 implementation of NIST FIPS 205 `SLH-DSA-SHA2-128s`
  ([`src/crypto/slh_dsa.h`](../src/crypto/slh_dsa.h),
  [`src/crypto/slh_dsa.cpp`](../src/crypto/slh_dsa.cpp)), wired to PCoin's hardware-accelerated
  `CSHA256` / `CHMAC_SHA256`, verified against all 66 official NIST ACVP Known Answer Tests (KATs)
  and unit-tested in [`src/test/slh_dsa_tests.cpp`](../src/test/slh_dsa_tests.cpp) and
  [`src/test/pq_v2_tests.cpp`](../src/test/pq_v2_tests.cpp).
- **Activation:** Clean height-based soft fork in `src/kernel/chainparams.cpp`
  (`consensus.pqWitnessV2Height`, mirroring `consensus.lwmaHeight`):
  - **Mainnet:** height **`24,000`** (~30 days from height `19,603`, ~early January 2027).
  - **Testnet3 / Testnet4 / Signet / Regtest:** height **`1`** (overrideable via
    `-testactivationheight=pqv2@<height>`).
  - Strict backwards-compatible soft fork: **pool miners (SRBMiner-Multi, older Windows/Android/Linux
    miners) and legacy `pc1q…` wallets continue working uninterrupted** both before and after height
    `24,000`.
  - **Nodes, solo miners and pools need v1.5.0 or newer before that height.** An older node keeps
    running but does not check the rule: it would accept a block with a forged `pc1z…` spend that
    updated nodes refuse, and whatever it mines on top is lost. `getdeploymentinfo` lists `pqv2` with
    height `24000` on a node that knows the rule.
  - Sets `SCRIPT_VERIFY_WITNESS_V2_PQ` once active:
    - End-to-end regtest tests in [`test/functional/feature_pq_v2.py`](../test/functional/feature_pq_v2.py)
      (consensus, activation boundary, forged-SLH-DSA & forged-ECDSA block rejection, reorg safety),
      [`test/functional/wallet_pq_v2.py`](../test/functional/wallet_pq_v2.py)
      (descriptor wallet, `sendtoaddress`, `signrawtransactionwithwallet`, encryption/locked SQLite
      cache reload, backup/restore, watch-only, and `createwalletdescriptor "pqv2"`), and
      [`test/functional/e2e_pq_v2_ecosystem.py`](../test/functional/e2e_pq_v2_ecosystem.py)
      (full live rehearsal across node, mining pool, explorer, API, and wallet migration).

#### 3.7 Ecosystem rollout checklist

1. **`pcoind` & `pcoin-cli`:** Consensus rule (`VerifyWitnessProgram`), Bech32m `pc1z…` address
   encoding/decoding (`src/key_io.cpp`, `src/addresstype.h`), wallet descriptor support, RPCs.
2. **Wallets:** Windows PCoin Wallet, Windows Tray Miner, Android PCoin Wallet, Android Miner
   (default new receive/change addresses to `pc1z…` after activation; keep `pc1q…` spendable).
3. **Mining pools (`contrib/pool/block.mjs`, `pool.mjs`, `HIVEOS-MMPOS.md`):** Accept Bech32m
   witness v2 (`pc1z…`) payout addresses alongside `pc1q…` (keeping `pc1p…` rejected unless wanted).
4. **Services & explorer:** `explorer.pc.am` indexer/UI (`witness_v2_pq`), `exchange.pc.am`,
   `market.pc.am`, `wrapdesk.pc.am`, `contrib/admin-panel/transfer-core.js` (`Move PCN`).

---

### Phase 3 — Long-term migration & legacy sunset (only if quantum hardware approaches)

Phase 2 gives every holder a lattice-free, hash-based quantum-resistant address type with zero
disruption to existing coins. Only if cryptographically relevant quantum computers actually approach
breaking `secp256k1` in practice would PCoin consider a later Phase 3:

1. **Commit-reveal migration for unspent `pc1q…` UTXOs:** Allows owners of *never-spent* `pc1q…`
   outputs (whose public keys are still hidden behind `HASH160`) to move coins to `pc1z…` safely
   even if an attacker can break `secp256k1` inside a 10-minute mempool window:
   - Tx 1 commits on-chain to `H(dest_pc1z || txid_input || salt)` and waits `N` confirmations.
   - Tx 2 reveals the `secp256k1` signature + preimage to spend strictly to `dest_pc1z`.
2. **Optional sunset of `secp256k1`-only spends** after a multi-year public migration window.
3. **Algorithm agility:** Because `OP_3`..`OP_16` remain reserved, PCoin can later add a witness v3
   scheme if a smaller audited non-lattice PQ signature emerges without touching `pc1z…`.
