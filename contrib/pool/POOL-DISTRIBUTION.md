# Who found PCoin's blocks — method

`pool-distribution.py` turns the chain into a table: for a window of blocks, how
many were found by which party. Everything it uses is on-chain, so anyone with a
node can run it and get the same file. This page is the method; read it before
quoting a number from the output.

## What it can and cannot tell you

**It answers:** what share of blocks in a window paid out through a given pool's
fee address, how many were paid straight to one address ("solo"), and how those
shares moved day by day.

**It cannot answer, and does not try to:**

* **Hashrate or number of active miners per pool.** The chain records who was
  *paid* in a block, not how much work anyone did. Those figures exist only in a
  pool operator's own records. A share of *blocks* is also a noisy estimate of a
  share of *hashrate*: with a few hundred blocks the interval is several points
  wide, which is why every row carries a 95% interval.
* **Who is behind an address.** A "solo" address may be one person, several
  machines of one person, or a small pool that takes no fee.
* **A pool that takes no fee.** Its coinbase has no fee output to recognise, so it
  is counted with the solo miners (1–2 outputs) or as "pool-shaped, no
  recognisable fee output" (3+ outputs). The one exception is a pool that takes the
  whole block on an address its operator published (rule 3 below).

## Running it

```
python3 contrib/pool/pool-distribution.py --days 30 --out-dir report/
python3 contrib/pool/pool-distribution.py --month 2026-10 --out-dir report-2026-10/
```

It needs Python 3 and your own PCoin node (RPC on `127.0.0.1:9443`; the cookie is
read from `--datadir`, default `~/.pcoin`). It only reads. For a report that
others must be able to reproduce exactly, publish with explicit heights
(`--from-height`/`--to-height`) or a finished `--month`; `meta.json` records the
heights used either way.

## How a block is attributed

Only the **coinbase transaction** is used. Zero-value outputs (the witness
commitment) are ignored. Then, in order:

1. **A fee output exists → a pool.** A PPLNS pool keeps a fixed percentage of the
   block and pays it, plus a few satoshis of rounding, to its own address, while
   each miner receives an arbitrary amount. So an output within 1,000 satoshis of
   a round percentage of the coinbase (0.5% steps, up to 10%) is the fee output,
   and its address names the pool. The chance of a miner's share landing on a
   round percentage by accident is about one in a million per output.
   * If that address is in the label table the block is that pool's.
   * If not, the block is reported as an **unlabelled pool, with its fee
     address**. Nothing is guessed.
2. **Three or more outputs but no fee output** → "pool-shaped, no recognisable
   fee output". Reported as its own line, never folded into any named pool.
3. **One output, to the published address of a pool that takes the whole block →
   that pool.** Such a pool pays its miners later, from its own wallet, so its block
   looks exactly like a solo miner's. Only the address tells them apart, and nobody
   gives 50 PCN away to be counted as somebody else. These addresses are in a table
   of their own, `WHOLE_BLOCK`. A pool's *fee* address alone in a coinbase stays a
   solo block: Rabid Mining's address mined solo before the pool opened, and those
   blocks are counted as solo.
4. **One or two outputs, no fee output → solo.** Reported as a single line with
   the number of distinct addresses; the addresses themselves are in `blocks.csv`.
   A coinbase paying only the project treasury address is shown separately as
   *project miners*: those are the project's own machines.
5. **No paying output** → unreadable, and left out of every denominator.

`pool.pc.am` and `pool2.pc.am` pay the same treasury address and their coinbases
carry no tag, so the chain cannot tell them apart; they are one line.

These are the rules of `contrib/seed-monitoring/pcoin-concentration-watch`, with
one tightening: a block counts as a named pool's only if that address is the
**fee output**, not merely if it appears somewhere in the coinbase. Appearing
anywhere is something any miner can arrange for one satoshi. On the 4,301 blocks
ending 2026‑11‑06 the two classifiers agreed on every block. The concentration watcher
does not have rule 3: it shows such a pool as a solo address, with the same number of
blocks.

**Kobold Pool, the only pool under rule 3 so far.** It opened on 16 December 2026 and has
two ports. A block found on its shared (PPLNS) port pays all 50 PCN to the pool's address
and is counted as the pool's. A block found on its solo port pays the miner who found it,
directly, so here it is a solo block. That is why this report shows fewer blocks for
Kobold than the pool's own page: of the 56 blocks it had found up to block 22,379
(24 December 2026), 34 pay its address and 22 pay two solo miners.

## Where a name comes from

A name is attached to a fee address only when the pool's operator published that
address themselves **or gave it to the project** (for the independent-pool bounty).
The source is written next to every name, in the `KNOWN` and `WHOLE_BLOCK` tables and in
`meta.json`, and it says which of the two it is. Three pools were named from a public post
by their operator (ChatLab, AionCore, Kobold Pool). One, Rabid Mining, is named on the
strength of a payment:
the project paid that address the independent-pool bounty on 2026-09-30, the address
turned from solo mining into a pool fee output on the day the pool opened, and it
matches the blocks the pool lists on its own site. Anyone can check each of those on
the chain; if the operator posts the address publicly the source will say so instead.

Operators who want to be named, or think a row is wrong, can open an issue with their
fee address; anyone can add or correct fee addresses with `--labels file.json`.

## Other limits

* **Block timestamps are not monotonic** (the future-time rule allows 15 minutes
  of noise), so a time-based window can differ from another run by a handful of
  blocks at each edge.
* **It reads the best chain at the moment it runs.** If the chain reorganises
  while it reads, it stops and asks to be run again; blocks orphaned later are
  not in a report that was already published.
* **Confidence intervals** are Wilson 95% intervals on the block count.

## Files

| file | contents |
|---|---|
| `blocks.csv` | one row per block: height, hash, time, party, how it was decided |
| `summary.csv` | per party: blocks, share, 95% interval, the basis for the attribution |
| `daily.csv` | blocks per party per UTC day |
| `meta.json` | exact window, node tip, tool version, the labels used and their sources |
