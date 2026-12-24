# Seed monitoring

All three seeds run a health check every 10 minutes. Installed 2026-08-07 and
verified against a real failure on each.

## Why "is the container running" is the wrong question

`restart=unless-stopped` already covers a crash and a reboot. What it does not
cover is the node being *up and useless*: chain stuck, every peer gone, or the
P2P port not accepting anyone. From the outside all three look identical to
health, and a seed that seeds nothing is exactly as bad as one that is down —
`seed.pc.am` is how a new node finds the network at all.

So the check asks five separate questions, each a distinct way of being useless:

| Check | Fails when |
|---|---|
| `rpc` | the node does not answer `getblockchaininfo` |
| `peers` | `getconnectioncount` is zero |
| `progress` | the tip has not moved AND is older than `STALL_SECONDS` (90 min, measured over every block gap since height 2800; the script says why) |
| `listening` | TCP 9444 refuses a local connection |
| `supply` | total supply no longer equals 50 PCN x height (sampled — `gettxoutsetinfo` is O(UTXO set); `SUPPLY_EVERY=1` forces it, and a skip is not a pass) |

Both halves of the stall check are required. Height alone would fire during any
quiet stretch — the chain has legitimately run past 1200 s between blocks — and
tip age alone would fire on a slow patch that is progressing perfectly well.

Block timestamps are **not monotonic in height** on this chain (consensus only
requires beating the median of the last eleven), so a tip can read slightly
ahead of the wall clock. A negative age is clamped to zero rather than treated
as an error.

## What is installed

```
/usr/local/bin/pcoin-seed-watch                  the check
/etc/systemd/system/pcoin-seed-watch.service     oneshot, capped at 64M / 10% CPU
/etc/systemd/system/pcoin-seed-watch.timer       every 10 min, randomised ±120 s
/var/lib/pcoin-seed-watch/state                  last height and time
```

The randomised delay matters: all three seeds were installed the same afternoon
and would otherwise fire in lockstep, so one transient network blip could fail
all three checks in the same second and look like a network-wide outage.

## Reading it

```bash
systemctl list-timers pcoin-seed-watch.timer     # when it next runs
systemctl status pcoin-seed-watch.service        # last result
journalctl -u pcoin-seed-watch -n 20             # history
/usr/local/bin/pcoin-seed-watch; echo $?         # run it now, 0 = healthy
```

Healthy looks like:

```
ok: height 2338, tip 486s old, 15 peers
```

Unhealthy exits non-zero with the reason, and systemd records it:

```
UNHEALTHY: container pcoin-seed is not running
   Result=exit-code  ExecMainStatus=1
```

## Verified, not assumed

On seed 3 the node was stopped deliberately and the check was confirmed to
report `UNHEALTHY: container pcoin-seed is not running`, exit 1, with systemd
recording `Result=exit-code`. It returned to `ok` once the node was restarted. A
monitor that has only ever been seen to print "ok" has not been tested.

## Alerting

The check writes state and exits non-zero; systemd records the failure and
`systemctl list-units --failed` shows it. Every check in `contrib/seed-monitoring/`
carries `OnFailure=pcoin-alert@%n.service` in its `[Unit]` section, so a failure
also reaches the private ops channel: `pcoin-alert@.service` runs
`pcoin-unit-failed`, which says in plain words what broke and sends it through
`pcoin-notify`.

`OnFailure=` is ignored without a warning anywhere but in `[Unit]`, and a host
without `pcoin-alert@.service` records its own health and tells nobody. After an
install, look instead of assuming: `systemctl show pcoin-seed-watch -p OnFailure`
must not be empty and `systemctl cat pcoin-alert@.service` must find the file.
`contrib/seed-monitoring/test_units.py` checks the first half for the whole
repository.

## The upgrade at block 24,000

`pcoin-fork-day` runs every ten minutes on every node of ours and answers three
questions: does this node know the post-quantum rule (`pqv2` at 24,000), does it
apply it from that block on, and is the block six under its tip the one the
public explorers have. The last one goes on being useful after the upgrade.

`pcoin-fork-watch` asks something else: does the network follow this node, and
has this node refused a block that somebody built on.

```bash
pcoin-fork-day                        # one line: where we are, 0 = checked and told
systemctl list-timers pcoin-fork-day.timer
```

How a host reaches its node is in `pcoin-fork-day.service.d/host.conf`, and
exactly one host has `ANNOUNCE=1` there. That one also says what has to be heard
once: the upgrade is a week away, the upgrade is on, and somebody paid coins to
an address that no rule protects yet.

```ini
[Service]
Environment="PCOIN_CLI=/opt/pcoin/bin/bitcoin-cli -datadir=/var/lib/pcoin"
```

Without that file it asks the container `pcoin-seed`. Run by hand on a host with
another node it therefore needs the same `PCOIN_CLI`, or it exits 3: "the node
did not answer".

For the next rule change, set `RULE` and `ACTIVATION` at the top of the script
and rewrite its messages. A state file of an earlier upgrade is ignored.

## The outside pools on pc.am/mining

While our own pools take no new miners, that page sends newcomers to pools other
people run. `pcoin-thirdparty-pool-watch` (every half hour, on 178.105.3.51 only)
reads the list from the page and logs in to each pool as a new miner would,
without ever sending a share:

- does it take the login and give out `rx/pcoin` work;
- does that work build on a block our explorer has, at most three under the
  newest one. A pool whose node is too old for the upgrade at block 24,000 can
  end up on a chain of its own, and this is where it shows first.

It speaks after two hours of trouble, for another chain after two looks in a row,
again every three days, and once when the pool is fine again. A pool added to the
page is watched from the next run on; the watcher only has to be able to read the
list, so keep its form: `<li><code>host:port</code> — Name, ...` under
`id="pools"`. If it finds none there it fails, and `pcoin-alert@` says so.

```bash
pcoin-thirdparty-pool-watch --dry-run     # one line per pool, sends nothing
```

## Is anything we run known to have a hole?

`pcoin-deps-watch` (once a day, on 152.53.171.190 only) asks every server over
ssh what it runs, then asks:

- nodejs.org: a security release of the line we run, and when that line ends;
- api.osv.dev: published holes of the npm and Python packages our services load,
  and of Caddy (low and moderate ones are not said);
- bitcoincore.org: a new security advisory for Bitcoin Core. Our node is a fork
  of it, and nothing arrives by itself;
- the server itself: security updates waiting over 14 days, package lists not
  refreshed for 7, a restart needed for more than 90 days.

A server or a source silent for two days is a finding of its own. It speaks when
something new appears, again every 30 days while anything is open, and once when
all is repaired. What was looked at and accepted goes into
`/etc/pcoin/deps-watch.ignore` (one id a line, with the reason behind it); a
Bitcoin Core advisory stays open until its name is there. The list of servers,
`/etc/pcoin/deps-watch.hosts`, is not in the repo.

```bash
pcoin-deps-watch --dry-run     # everything open; sends nothing, changes nothing
```

## Has somebody written on GitHub?

`pcoin-github-watch` (every 15 minutes, on 178.105.178.27 only) reads the issues,
the pull requests, the comments on both and the forum (Discussions) of this
repository, and tells the private channel about each new one that is not from us:
who, where, how the text begins, the link. It never answers.

It has no token. GitHub shows all this to anybody, 60 requests an hour for one
address; a run takes four, and one more for each forum post in which something
happened. The forum's lists (`/repos/.../discussions` and
`/discussions/<number>/comments`) are not in GitHub's documents, and they come
oldest first whatever one asks for. The forum's feed (`discussions.atom`) shows the
posts but no answers, so it is not used.

Its first run only notes the time. A message that Telegram did not take is sent
again by the next run. When a part of the page could not be read for two hours,
the script fails and `pcoin-alert@` says so.

```bash
pcoin-github-watch --dry-run     # what is new; sends nothing, changes nothing
```

## Can a new node still join?

`pcoin-bootstrap-watch` (every 15 minutes, on 116.203.221.42, which is not a
seed) looks in from where a stranger stands:

- `seed.pc.am` resolves, to exactly our three seeds, and is not behind the
  Cloudflare proxy;
- port 9444 of each seed accepts a connection from outside;
- `ns1.pc.am` and `ns2.pc.am` each name nodes for `dnsseed.pc.am`. Every node
  since v1.4.34 asks that name first, and two programs of ours answer it
  (`contrib/dnsseed`), so nobody else would notice if they stopped. Each server is
  asked directly, twice before it counts as silent: a public resolver would hide
  a dead one behind the other.

It runs without arguments and remembers nothing between runs. Exit 2 means it had
something to say and could not deliver it.

## Servers

Access details are in `D:\pc.am\PCOIN-SERVERS.md`, deliberately not in this
repository. Seed 3 needs no `sudo`; the other two do.
