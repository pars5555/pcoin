# Backups

The chain can always be downloaded again. What is copied here cannot: who owns
what on the exchange, who a pool still has to pay, who wrapped coins, who wrote
to us.

One host pulls the copies, every hour. Each copy is opened after it arrived, and
only a good one gets its final name, so **every file with a finished name is a
copy you can use**.

```
pcoin-backup-pull list      how many copies of each set, how old, how big
pcoin-backup-pull run       take all copies now
pcoin-backup-pull check     what the hourly alarm looks at
```

| set | what it is | taken by |
|---|---|---|
| `exchange` | accounts, balances, orders, withdrawals | `pcoin-backup-pull`, plus an encrypted second copy at another provider |
| `pool2` | the second pool: blocks and payouts, shares of the last day | the same, with a second copy |
| `pcnaibot` | the chat bot: users, balances, deposit addresses | `pcoin-backup-pull` |
| `wrapdesk` | wrap desk, return desk, keeper, wPCN payment claims, operator settings | `pcoin-backup-pull` |
| `admin-data` | the admin panel: contacts, sends, tasks; bounty decisions; price history | `pcoin-backup-pull` |
| `price-state` | the price service | `pcoin-backup-pull` |
| `bots` | waiting posts, answers given, removed messages, monthly pool reports | `pcoin-backup-pull` |
| `labels` | names given by hand to miners, machines and accounts | `pcoin-backup-pull` |
| `setup-explorer`, `setup-market`, `setup-exchange`, `setup-site`, `setup-price3`, `setup-backup` | how each server is set up: unit files, web server, firewall, cron tables | `pcoin-backup-pull`; exchange and backup also with a second copy |
| `pool` | the main pool | `pcoin-vault-pull`, hourly |
| `market` | the market database, encrypted | `pcoin-vault-pull`, every 6 hours |

The copies are in `/var/backups/pcoin/<set>/`, named after the UTC time they were
taken. Kept are the newest 48 and the first one of each day for 30 days (the
market: all of the last 90 days).

A failed run is written to `<set>/.last-error` and to the journal. Telegram hears
about it when the newest good copy is more than 4 hours old (the market: 14), or
at once when a ledger has fewer rows than an hour before.

Not in here, on purpose: wallets and recovery phrases, which are kept offline, key
files, and the files with service passwords (`/etc/pcoin`, `/opt/*/config.json`).
Most of those passwords only exist on the server that uses them. Nothing is lost
with them, but a rebuilt server needs new ones.

## Putting a copy back

**An old ledger does not know what happened after it.** Deposits, trades and
payouts since that copy are missing from it. Before anybody is paid again, compare
it with the chain and with what was sent; otherwise somebody is paid twice.

### A database (`exchange`, `pool2`, `pcnaibot`, `pool`)

```bash
# 1. on the backup host: open it once more before you rely on it
gzip -dc /var/backups/pcoin/exchange/exchange-<time>.sqlite.gz > /root/back.sqlite
sqlite3 /root/back.sqlite 'PRAGMA integrity_check'

# 2. bring /root/back.sqlite to the server, then there:
#    stop the service first, so nothing writes while you swap the file
mkdir /root/replaced
cp --attributes-only --preserve=mode,ownership LIVE.sqlite /root/back.sqlite
mv LIVE.sqlite LIVE.sqlite-wal LIVE.sqlite-shm /root/replaced/
mv /root/back.sqlite LIVE.sqlite
#    start the service
```

The `-wal` and `-shm` files have to go with the old database. Left behind, their
contents are written into the restored one and damage it.

| set | live file | stop and start |
|---|---|---|
| `exchange` | `/var/lib/pcoin-exchange/data/exchange.sqlite` | `docker stop pcoin-exchange` |
| `pool`, `pool2` | `/opt/pcoin-pool/pool.sqlite` | `systemctl stop pcoin-pool` |
| `pcnaibot` | `/var/lib/pcnaibot/pcnaibot.db` | `docker stop pcnaibot` |

If the live file is gone, take the owner from the service: the files belong to the
user it runs as.

### Files (`wrapdesk`, `admin-data`, `price-state`, `bots`)

The archives hold full paths and owners. Look first, then take out only what you
need:

```bash
tar -tzf wrapdesk-<time>.tar.gz
tar -xpzf wrapdesk-<time>.tar.gz -C / var/lib/wrapdesk/requests.json
```

Copies from before 2026-12-23 were packed from inside the folder, so their paths
begin at `wrapdesk/`, `data/` or `state.json`.

### A server that is gone (`setup-…`)

Never unpack one of these over a running server. Unpack it into a folder of its own
on the new one, then copy over what you need:

```bash
mkdir /root/setup && tar -xpzf setup-explorer-<time>.tar.gz -C /root/setup
```

1. Users and folders first: the `User=` and `ReadWritePaths=` lines of the unit files
   say which.
2. The programs: from the repository (`contrib/`), the node from a release.
3. `etc/systemd/system/pcoin-*`, then `etc/caddy/` or `etc/apache2/`, the cron tables,
   the firewall.
4. The ledgers from the sets above.
5. New passwords and tokens, on both ends of each connection.
6. Start the timers one at a time and read what each one says. A unit named
   `pcoin-miner` stays off: no server mines.

### An encrypted copy (`market`, and every second copy)

The passphrase is `ENC_PASS`. It is in `/etc/pcoin-vault.conf` on the backup host,
and it is written down offline: without it these files cannot be opened by anyone.

```bash
read -rs ENC_PASS && export ENC_PASS
openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass env:ENC_PASS -in FILE.enc | gzip -dc > FILE
```

`market` is a MariaDB dump: `mysql DATABASE < FILE`.

## Changing it

A new thing that cannot be rebuilt belongs in the `SETS` table at the top of
`pcoin-backup-pull`; one entry is enough. Then:

```bash
python3 test_backup.py                                      # Linux; nothing leaves the machine
BACKUP_DIR=/root/try python3 pcoin-backup-pull run          # on the backup host: a real run into a scratch folder
```

`BACKUP_DIR` moves only the first copy. The second one still goes to its usual
place, where it is one more good copy.
