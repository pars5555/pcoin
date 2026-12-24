# PCoin Public Testnet

PCoin runs a public test network (`-testnet`) for rehearsing consensus rules,
wallet migrations, pool software, and post-quantum SegWit v2 (`tpc1z…`)
transactions before touching mainnet.

## Network Parameters

| Parameter | Value |
|---|---|
| Chain flag | `-testnet` (`chain=test`) |
| P2P default port | `19444` |
| RPC default port | `19443` (loopback only) |
| Network magic | `0xcfa3d2b9` |
| Bech32 HRP | `tpc` (`tpc1q…` SegWit v0, `tpc1z…` SegWit v2 post-quantum) |
| Post-quantum (`tpc1z…`) activation | Block `1` (active from the start) |
| Proof of Work | RandomX, LWMA difficulty adjustment every block (10-minute target) |
| Genesis hash | `216e2226749946617ed53e3861ea45bd6dc9d417a88ce8a702c6dd7508c0a549` |

Testnet coins have **no monetary value**, and the testnet chain may be reset when
rehearsing major upgrades.

## Public Testnet Seed Nodes

Three isolated seed nodes (plus one slow 1-thread light-mode miner to keep blocks
moving) run on port `19444`:

- `152.53.171.190:19444`
- `167.233.113.189:19444`
- `167.233.206.186:19444`

## Joining the Testnet

Start your PCoin node (`v1.5.1` or newer) with `-testnet` and point it at the
seed nodes:

```bash
bitcoind -testnet \
  -addnode=152.53.171.190:19444 \
  -addnode=167.233.113.189:19444 \
  -addnode=167.233.206.186:19444
```

Query status with `bitcoin-cli -testnet`:

```bash
bitcoin-cli -testnet getblockchaininfo
bitcoin-cli -testnet getconnectioncount
```

Create a testnet wallet and generate both a standard (`tpc1q…`) and
post-quantum (`tpc1z…`) address:

```bash
bitcoin-cli -testnet createwallet "test"
bitcoin-cli -testnet -rpcwallet=test getnewaddress "" bech32
```
