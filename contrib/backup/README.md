# Backups

The chain can always be downloaded again. What is copied here cannot: who owns
what on the exchange, who a pool still has to pay, who wrapped coins, who wrote
to us.

One host pulls the copies, every hour. Each copy is opened after it arrived, and
only a good one gets its final name, so **every file with a finished name is a
copy you can use**. Once a day the first good copy of every set also goes,
encrypted, to [both vault servers](#the-copies-in-the-vaults).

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
| `private-…`, one for each server | that server's own passwords and settings, never written down unencrypted | `pcoin-backup-pull` |
| `pool` | the main pool | `pcoin-vault-pull`, hourly |
| `market` | the market database, encrypted | `pcoin-vault-pull`, every 6 hours |

The copies are in `/var/backups/pcoin/<set>/`, named after the UTC time they were
taken. Kept are the newest 48 and the first one of each day for 30 days (the
market: all of the last 90 days).

A failed run is written to `<set>/.last-error` and to the journal. Telegram hears
about it when the newest good copy is more than 4 hours old (the market: 14), or
at once when a ledger has fewer rows than an hour before.

Not in here, on purpose: wallets, recovery phrases and every key that can move
money. The owner seals those with a passphrase that is typed by hand and is on no
server.

## The copies in the vaults

The backup host puts one encrypted copy a day of every set into
`/var/backups/pcoin-outbox`. The first vault server **fetches** them from there at
03:20 UTC with `pcoin-vault-copies run`, with a key that can only read that folder.
The second one mirrors the first at 04:17 and looks at 05:30 whether everything came
(`pcoin-vault-copies check`). The backup host has no way into either of them, so
whoever breaks into it cannot change or delete what is there.

```
pcoin-vault-copies list     on a vault server: how many copies of each set, how old, how big
```

The files are in `pcoin-custody/server-copies/<set>/` of the vault. Kept are 60 days
and after that the first copy of each month. The main pool's copy holds the shares of
three hours only, which is more than the pool pays from. A file that is not encrypted
is removed on arrival and reported.

Telegram hears about it when the newest copy of a set in the outbox is more than 30
hours old, and when the newest one in a vault is more than 50 hours old. A set that
was given up on purpose: rename its folder in the first vault to `<set>.retired`.

Setting it up again, should one of the two servers be replaced:

1. First vault: install `pcoin-vault-copies` with its service and timer, make a new SSH
   key, and write `/etc/pcoin/vault-copies.json` with `name`, `dir`, `from`
   (`root@<backup host>`) and `key`.
2. Backup host: its firewall lets the vault's address reach SSH, and a file in
   `/etc/ssh/sshd_config.d/` makes sure that one key works from there and nothing else:

   ```
   Match Address <the vault's address>
       AllowUsers root
       AuthorizedKeysFile /etc/ssh/pcoin-vault-copies.keys
       AuthenticationMethods publickey
       ForceCommand /usr/bin/rrsync -ro /var/backups/pcoin-outbox
       DisableForwarding yes
       PermitTTY no
   Match all
   ```

3. Second vault: the same program and units, a `vault-copies.json` with only `name` and
   `dir`, and drop-ins that run `check` instead of `run`, at 05:30 UTC.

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
5. The passwords and tokens from its `private-…` set, which is encrypted (see below).
   Keys that can move money are not in it; the owner has those.
6. Start the timers one at a time and read what each one says. A unit named
   `pcoin-miner` stays off: no server mines.

### An encrypted copy (`market`, `private-…`, every second copy, everything in the vaults)

All of them have the same passphrase, `ENC_PASS`. It is in `/etc/pcoin-vault.conf` on
the backup host, and the owner has it. Without it these files cannot be opened by anyone.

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
python3 test_vault_copies.py
BACKUP_DIR=/root/try python3 pcoin-backup-pull run          # on the backup host: a real run into a scratch folder
```

`BACKUP_DIR` moves only the first copy. The second one and the one for the vaults
still go to their usual places, where they are one more good copy.

Which files make up a `private-…` set is not written here: that list is
`/etc/pcoin/backup-private.json` on the backup host.
