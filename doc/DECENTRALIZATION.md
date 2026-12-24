# Mining decentralization

Who finds PCoin's blocks matters more than almost anything else about its security. A mining
pool decides which block its miners work on, so a pool that holds more than half of the
network can rewrite recent history if its operator is dishonest or its server is compromised —
whatever anyone intends. This page says what the project measures, where that stands,
what has been done, and what happens if the project's own pools get too large.

It is a standing page. It is updated with every monthly report.

## What is measured

Two numbers, which are not the same and are never mixed up:

- **Share of blocks** found by each party over a window. Taken from the chain only, with the
  method and every block published, so anyone with a node can reproduce it byte for byte:
  [`reports/pool-distribution`](../reports/pool-distribution). Live charts, redrawn every ten
  minutes: <https://pc.am/mining/>.
- **Share of hashrate**, right now. An estimate (a pool's reported rate against the network
  rate implied by the difficulty), shown on each pool's stats page. It moves first and is
  noisier; the block share is the one that can be checked.

## Where it stands

Share of blocks found by the project's own two pools (pool.pc.am and pool2.pc.am), with the
95% interval:

| window | our pools | blocks in window |
|---|---|---|
| August 2026 (chain starts 1 Aug; our pool opened 13 Aug) | 20.9% (19.9–22.0) | 6,004 |
| September 2026 | 65.2% (63.8–66.7) | 4,295 |
| October 2026 | 47.9% (46.5–49.4) | 4,449 |
| 30 days to 2026-11-06 (one-off report) | 46.9% (45.4–48.4) | 4,302 |
| November 2026 (`2026-11_heights-14748-19059`) | 49.2% (47.7–50.7) | 4,312 |
| 30 days to 2026-12-05 (live window, heights 15,367–19,678) | 50.5% (49.0–52.0) | 4,312 |

September is the high point: the project's pool was most of the network. Solo mining became
the installer default on 10 September and independent pools appeared, and the share fell by
about 17 points in October.

It is rising again. On 5 and 6 November (6 November partial) our pools found about 60% of the
blocks, in the same days that one independent pool's blocks fell from about 40 a day to about
10 and another has found none since 21 October. The live hashrate estimate for our two pools
moved between about 55% and two thirds of the network during 6 November. The 30-day figure
above lags behind both.

**How much of that is the project's own machines?** About 4% of the network, measured on
2026-11-06: eleven PCs, nine of them on pool2.pc.am and two mining solo to the treasury. The
rest of the hashrate on our pools belongs to outside miners who chose them. What the project
controls there is the block template every one of those miners works on, which is why the
share matters even though the machines are not ours.

## What has been done

- **2026-09-10** — the Windows and Linux installers mine **solo** by default, so new hashrate
  does not land on our pool unless the miner chooses it.
- **September 2026** — a bounty of 500 PCN for running a pool that is not ours
  (<https://pc.am/bounty/>). By the end of the month three independent pools were listed on the
  home page: AionCore, ChatLab and Rabid Mining.
- **2026-11-06** — the block report, its method and the live charts were published, and new
  miners were asked to **start solo**. This is a request, not a restriction: nobody is blocked
  from our pools and nothing changed for current miners.
- **2026-12-05** — the rolling 30-day block share crossed 50% on 2026-12-03 and stood at
  **50.46%** (2,176 of 4,312 blocks) on 2026-12-05. Per the commitment below, **both
  `pool.pc.am` and `pool2.pc.am` were closed to new miners** using the pool allowlist (all 81
  addresses active over the previous 30 days across both pools stay admitted on both servers so
  existing miners and failover are uninterrupted), paired with a public request in `@PCoinPCN`
  for the largest miners on our pools to spread part of their hashrate to solo mining or
  independent pools. Both pools will reopen to new addresses (`pcoin-pool-close-new --reopen`)
  once the 30-day block share drops back comfortably below **45%**.
- **2026-12-24** — Kobold Pool, an independent pool that found its first block on 16 December, was
  added to the lists on the home page and on <https://pc.am/mining/#pools>. They now name ChatLab,
  Rabid Mining and Kobold Pool. AionCore has not answered our checks since 8 December and was taken
  off the lists on 23 December.

## The line, and what happens at it

**The aim:** the project's own pools stay below **half of the blocks over any 30-day window**,
as the report above measures it, and fall from there.

**If the 30-day figure reaches 50%,** the project publishes a decision in
[@PCoinPCN](https://t.me/PCoinPCN) within seven days, with its reasons, whichever way it
goes. The measures on the table are closing pool.pc.am and pool2.pc.am to new miners (existing
miners are not removed; the pool software already has an allowlist that can do this) and a
public request to the largest miners on our pools to spread across other pools.

The line is deliberately the majority line and not a promise about a smaller number. Nothing
here promises a cap, a date or a result that depends on other people's machines.

## What this cannot do

- A request to new miners, or a closed door for new miners, does not move the miners who are
  already on our pools. The project does not control where anyone points a machine.
- Smaller is better, but any pool is still an operator who picks the block its miners build
  on. Only a pool design with **no operator** removes that, such as P2Pool, which exists for
  RandomX on Monero. For PCoin it is **wanted and not built**. A developer who wants to take
  it on is welcome to open an issue.

## Check it yourself

You need a PCoin node you run and Python 3; the commands are in the
[reports README](../reports/pool-distribution/README.md). If you operate a pool and want it
named, or think a row is wrong, say so on
[issue #7](https://github.com/pars5555/pcoin/issues/7).
