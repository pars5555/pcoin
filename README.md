# PCoin (PCN) — the coin anyone can mine

> **Do you run a node, a pool or an exchange? Update to v1.5.1 or newer before block 24,000** (about 4 January 2027).
> From that block on, `pc1z…` addresses (quantum-resistant, [doc/POST-QUANTUM.md](doc/POST-QUANTUM.md)) are a rule of the chain. A node older than v1.5.0 keeps running but does not check it, and could follow a block that everybody else refuses. v1.5.1 also closes holes through which a stranger can freeze or crash a node.

PCoin is an independent Layer-1 blockchain — a fork of Bitcoin Core v29.4 with four consensus changes: proof-of-work is **RandomX**, the CPU-fair algorithm, so an ordinary phone or laptop is a first-class miner; difficulty is **LWMA**, retargeting every block from height 2800; the future-block-time limit tightens from 2 hours to 15 minutes at and above that height; and **SegWit v2**, quantum-resistant addresses, from block 24,000. No ASIC farms, no premine, no investors.

Website: **https://pc.am** · Full technical manual: **[PCOIN.md](PCOIN.md)**

Live surfaces: explorer **https://explorer.pc.am** · mining pools that take new miners **https://pc.am/mining/#pools** · buy and sell PCN **https://exchange.pc.am** · wPCN, the BNB Smart Chain version **https://wrapdesk.pc.am** · what accepts PCN and how to integrate: **https://docs.pc.am** · announcements **https://t.me/PCoinPCN** · questions and ideas **https://github.com/pars5555/pcoin/discussions**

## The mission

Money creation for ordinary people. If you own a phone or a laptop, you can mine PCN.

1. **Fair by physics.** RandomX (the Monero PoW algorithm) makes general-purpose CPUs
   the best miners, neutralizing ASICs and mostly neutralizing GPUs.
2. **Proven, boring economics.** Bitcoin's monetary rules, untouched: 21 million cap,
   halvings, 10-minute blocks. Nothing clever, nothing new to break.
3. **Community from zero.** Every node is equal. There is no premine and no company;
   the founder's role dissolves as the network grows.

## Key parameters

| Parameter | Value |
|---|---|
| Ticker | PCN |
| Launch | August 2026 |
| Consensus | Proof-of-work: RandomX, fixed key `PCoin/RandomX/v1`, light-mode (256 MB) verification; block IDs remain double-SHA256 |
| Supply | 21,000,000 PCN — 50 PCN subsidy, halving every 210,000 blocks |
| Blocks | 10-minute target, LWMA difficulty retarget every block from height 2800 (the legacy 2016-block retarget applies only below that height) |
| Mainnet ports | P2P 9444, RPC 9443 |
| Network magic | `cf a2 d1 b8` |
| Addresses | legacy start with `P` (base58 prefix 55); bech32 `pc1q…`; quantum-resistant `pc1z…`, protected from block 24,000 on |
| Genesis | block ID `a95d51f0cbf25cad10c35961c6189356525d079835f02e83e2395f382fbe264a`, time `1785600628`, nBits `0x1f0fffff` (~4096 hashes/block at launch) |
| Config / data | `pcoin.conf` in `~/.pcoin` (Linux) or `%LOCALAPPDATA%\PCoin` (Windows) |
| Seed nodes | `seed.pc.am` (static DNS seed, several addresses) and `dnsseed.pc.am` (crawler-backed DNS seed), plus compiled-in fixed seeds in `src/chainparamsseeds.h` |

PCoin is **not** a token and does not run on any other chain. It has its own genesis
block, network magic, ports, and address formats — a PCoin node can never connect to
or sync from the Bitcoin network.

## Quickstart (Linux)

**1. Get binaries.** Both lines verify the download against the release's
`SHA256SUMS`. On a Debian or Ubuntu server, with a setup wizard:
`curl -fsSL https://pc.am/dl/install.sh | sudo sh`. On a desktop PC, with a miner
window and without `sudo`: `curl -fsSL https://pc.am/dl/install-desktop.sh | sh`.
Windows, Android and plain archives: https://pc.am/download. Or build from source — see
[PCOIN.md](PCOIN.md). Binaries keep their upstream names (`bitcoind`, `bitcoin-cli`).

**2. Run a node.** It finds the network by itself:

```bash
mkdir -p ~/.pcoin
echo 'server=1' >> ~/.pcoin/pcoin.conf   # bitcoin-cli needs no password: it reads the node's cookie file
./bitcoind -daemon
./bitcoin-cli getblockhash 0             # a95d51f0cbf25cad...264a means: this is PCoin
./bitcoin-cli getblockchaininfo          # how far it has synced
```

**3. Mine.** The built-in miner is all you need. (If you already run mining software:
[SRBMiner-Multi](https://github.com/doktor83/SRBMiner-Multi/releases) ≥ 3.5.6 mines PCN
natively against a pool with `--algorithm randompcn --pool <pool host>:<port>`; stock xmrig does
**not** work — it speaks Monero's protocols — see `contrib/pool/MINER-INTEGRATION.md` §9.)

```bash
./bitcoin-cli createwallet "main"
ADDR=$(./bitcoin-cli getnewaddress)
./bitcoin-cli startmining "$ADDR" 0     # solo, 0 = all cores
# or for a pool:      ./bitcoin-cli startpoolmining "<pool host>:<port>" "$ADDR" 0
# status either way:  ./bitcoin-cli getcpuminerinfo
```

Mine solo only once `getblockchaininfo` says `"initialblockdownload": false`: blocks mined on a node
that has not synced are thrown away. A pool needs no synced node.

Difficulty now tracks the whole network's CPUs (LWMA, every block since height
2800), so a single CPU mining solo sees a block only every few days or longer. For a
steady share use a pool; those that take new miners are listed at https://pc.am/mining/#pools.
(The project's own two pools have taken none since 5 December 2026 —
[why](doc/DECENTRALIZATION.md).) Rewards mature after 100 confirmations (`bitcoin-cli getbalance`).

## Roadmap (near term)

- ~~Android node + miner app~~ shipped — https://pc.am/download
- ~~First real-world micro-payments~~ services accept PCN today — https://docs.pc.am
- 100 independent nodes
- Community-run seed nodes
- In-browser wallet

## Honest disclosures

PCoin is a young, experimental chain — **it is not an investment**. A small, thin
market exists (PCN trades on https://exchange.pc.am, which the project runs itself;
wPCN trades on PancakeSwap; https://price.pc.am posts the rate the payment rails use)
and any price can be moved by one party.
Like any small PoW network, its security grows with the number of independent
participants; with few miners, a 51% attack is cheap.
There is no premine and no sale, but the founder's own machines mined a large share
of the early supply. The distribution is public and checkable at any time at
https://explorer.pc.am/api/addresses/top — read that, not this sentence. The entire
source is public and MIT-licensed — audit it yourself.

## License and acknowledgment

PCoin is based on [Bitcoin Core](https://github.com/bitcoin/bitcoin) v29.4 and would
not exist without its developers' work. Released under the MIT license — see
[COPYING](COPYING). RandomX is the work of [tevador and
contributors](https://github.com/tevador/RandomX).

## Contributing

Contributions are welcome — run a node, review the code, open issues and pull
requests at https://github.com/pars5555/pcoin. The most valuable contribution right
now is simply running an always-on node.
