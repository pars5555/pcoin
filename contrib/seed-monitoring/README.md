# seed-monitoring

Watchers for the PCoin chain and for the services that take PCN. They alert to
the **private** ops channel via `pcoin-notify`. Nothing here may post to the
public channel -- announcements and alerts are separate acts, and alerts never go
public.

`pcoin-notify` sends with Telegram's legacy `parse_mode=Markdown` so the subject
can be bold, but **alert bodies are not escaped**. One unpaired `_` or `*` in a
body -- `<bsc_txhash>`, `*** EXHAUSTED ***`, half a txid -- and Telegram rejects
the whole message with *can't parse entities*. That dropped the wrap-desk nag
22 times in a row (2026-08-31 20:12 to 2026-09-01 18:39 UTC) with nothing but a
`failed` row in `pcoin-telegram-log` to show for it. Since 2026-09-01 the
notifier resends as plain text on that rejection: the bold is lost, the message
is not. Still write bodies as if they were plain text -- the fallback is a net,
not a formatting feature.

## An alert counts as sent only when it arrived

`pcoin-notify` exits **0 only when the message is in the channel** -- sent now,
or the same text went out within the last 6 hours (`REPEAT_HOURS`). Everything
else is exit 1, and that includes a host without `/etc/pcoin/alert.conf`. Until
2026-12-22 such a host exited 0, and every monitor that remembers "already told
them" then remembered an alert nobody had received. A short flood limit
(Telegram's `retry_after`, up to 8 s) is waited out, and one alert takes at most
25 s in all.

Rules for every monitor here, and for a new one:

- **State that stops a repeat is written after exit 0, never before.** The next
  run then finds an alert Telegram refused and sends it again, and no "all is
  well again" goes out about something nobody was told.
- **A run that could not look, or could not tell anybody, exits non-zero.** That
  is what `OnFailure=` reacts to.
- **Say since when, not for how long.** A repeat is dropped only when the text is
  exactly the same, and "for 37 minutes" is a new text on every run.
- **`OnFailure=pcoin-alert@%n.service` goes under `[Unit]`.** Under `[Service]`
  systemd ignores it without a word. `test_units.py` checks every unit here. Only
  `pcoin-alert@.service` has none, or a failing alert would raise an alert.
- A caller that must not stop for a lost alert (`set -e`, a payment) writes
  `|| true`.

## pcoin-deposit-watch: who watches which rail

This script checks each rail by reading that rail's **own** evidence -- its
config, its database, its log. That evidence is only readable on the host where
the rail runs, and no single host can read all of it. So each host declares the
rails it is responsible for in `/etc/pcoin-deposit-watch.conf`:

```sh
RAILS_EXPECTED="aicontrol 3dmodels.pc.am"
```

The old webbuilderbot host (116.203.221.42) also sets `WBB=""` there: it still
holds a frozen copy of webbuilderbot's config after the 2026-09-26 move, and a
database nobody writes any more reads exactly like a stopped watcher. The new
host (89.58.3.44) runs its own copy with `RAILS_EXPECTED="webbuilderbot"`.

**The union of these lists is what covers the estate, and nothing computes that
union automatically.** If you add a rail, add it to exactly one host's list and
to the table below. A rail missing from every list is monitored by nobody, and
the failure is silent in exactly the way this table exists to prevent.

| rail | evidence lives on | watched from | how |
|---|---|---|---|
| `checker` | 152.53.171.190 | 152.53.171.190 | MySQL `settings.last_poll_at` |
| `webbuilderbot` | 89.58.3.44 (moved from 116.203.221.42 on 2026-09-26) | same host | MySQL `settings.last_poll_at` |
| `aicontrol` | 116.203.221.42 | same host | MySQL `pcoin_watcher_heartbeat` |
| `3dmodels.pc.am` | 116.203.221.42 | same host | log mtime + docker db |
| `webai` | the webai host (`gcp`, 35.239.156.16) | same host | MySQL `pcoin_watcher_heartbeat` |
| `pcnaibot` | 178.105.3.51 | same host | SQLite -- the only SQLite rail, so it needed its own reader |

### Not a deposit rail, but on this list for the same reason

| component | runs on | what it does | how you know it ran |
|---|---|---|---|
| `pcoin-pool-bounty` | **178.105.3.51** (daily timer) | P2: walks 30 days of coinbases, finds independent pools with 5+ miners, writes `/var/lib/pcoin-programs/claims.json` for the Programs page | `systemctl list-timers pcoin-pool-bounty`, and its journal line naming the window it walked |
| `pcoin-vault-audit` | **116.203.221.42** (daily 05:05, after the 04:17 mirror sync) | Compares `/etc/pcoin/vault-rails.conf` against the sealed seeds actually in the vault, BOTH ways: expected-but-absent, and present-but-unlisted. Also flags a zero-length blob, which looks like a backup and is not; a credentials bundle older than 45 days; and any file in our vault folders that is not encrypted and may hold keys (`/etc/pcoin/vault-readable.conf` names the ones that were looked at and are harmless) | `systemctl list-timers pcoin-vault-audit`; `pcoin-vault-audit --dry-run` prints its findings and sends nothing |
| `pcoin-backup-pull check` | **152.53.171.190** (hourly, at :17) | Is there a fresh, tested copy of every ledger, of every server's setup and settings, and today's encrypted copy for the vaults? Also tells a ledger that lost rows | `pcoin-backup-pull list`; `contrib/backup/README.md` |
| `pcoin-vault-copies` | **116.203.221.42** (`run`, daily 03:20 UTC) and **35.239.156.16** (`check`, 05:30 UTC) | Fetches those encrypted copies into the first vault, and says on each vault when the newest copy of a set is older than 50 hours, or came in without encryption | `pcoin-vault-copies list`; `contrib/backup/README.md` |
| `pcoin-deps-watch` | **152.53.171.190** only (daily 08:20 UTC) | Asks every server what it runs (Node.js, npm and Python packages, Caddy, waiting security updates) and asks nodejs.org, api.osv.dev and bitcoincore.org about published holes in it. `/etc/pcoin/deps-watch.hosts` names the servers, `deps-watch.ignore` what was looked at and accepted | `pcoin-deps-watch --dry-run` prints everything open and sends nothing |
| `pcoin-github-watch` | **178.105.178.27** only (every 15 minutes) | Tells the private channel, once per item, what others write on github.com/pars5555/pcoin: issues, pull requests, comments and the forum. It reads them without a token and answers nothing. What was there before its first run is never told | `pcoin-github-watch --dry-run` prints what is new and sends nothing |

It is here because a component in no host's list is watched by nobody and
nothing will ever say so. It moves no money -- it writes a claims file and the
owner pays by hand -- but a verifier that has quietly stopped means a pool
qualifies and nobody is told, which looks exactly like nobody qualifying.

Host addresses are in `D:\pc.am\PCOIN-SERVERS.md` (off-repo). The rails sit behind
Cloudflare, so their origin addresses are deliberately not written down here.

Six rails, all assigned. Five as of 2026-08-29; `webai` added 2026-09-06;
`pcnaibot` added 2026-09-13 -- it had been live and CHECKED from 178.105.3.51 for
some time, but was missing from this table, which is the one place the design
depends on being right. A rail that is watched but undocumented is one careless
edit away from being neither. Before
2026-08-29 only `checker` was actually being checked, on the one host that ran
the script; the rest lived on machines it could not read and vanished silently.

**Retired: `3dmodel.oonak.ai`.** The app was removed on 2026-10-12 (the domain
now redirects to oonak.ai) and the rail left this table and the script on
2026-10-16. Its host's install was missed: that host's
`/etc/pcoin-deposit-watch.conf` still named it as the only rail, so the timer
went on reporting it as unchecked every five minutes until the timer, unit,
conf, script and state were uninstalled there on 2026-11-16 (backup kept on the
host). The host stays in service for other things and keeps `pcoin-disk-watch`
and `pcoin-jobs-report`. Retiring a rail is therefore three edits: this table,
the script, and the watching host. If it was that host's only rail, uninstall
the watcher there -- do not just empty the list, because an empty
`RAILS_EXPECTED` falls back to the full estate list and reports every other rail
as unmonitored. The rail's sealed seed stays in the vault so coins it took stay
recoverable (the private offline vault still names its phrase).

`webai` runs alone on its own host, which already carried `pcoin-notify` and the
fork and seed watchers but not this one -- so its deposits were watched by
nobody until the script and a narrowed `/etc/pcoin-deposit-watch.conf`
(`RAILS_EXPECTED="webai"`) were installed there. Its watcher lives inside a
Docker container, so the database heartbeat is the only pulse visible from the
host.

One trap that rail hit, worth knowing if another Node rail is added: its
heartbeat wrote `at` in **milliseconds** while this script computes
`age = $(date +%s) - at`. The age came out around -1.8e12, which is never
greater than `STALE_SECONDS`, so the staleness alert could not fire at all and a
dead watcher would have read as healthy forever. The rail now writes seconds,
and its block additionally alerts if `at` is ever far in the future rather than
silently passing.

If a rail appears in no host's list it is watched by nobody and nothing will
say so -- the coverage report can only speak about rails it was told to expect.
That is the one hole this design does not close by itself, and the reason this
table has to be edited in the same change that adds a rail.

### Why a rail that cannot be checked ALERTS

Every per-rail check is guarded by `if [ -r <its config> ]`. On the right host
that is correct. On any other host the check does not fail -- it **vanishes**,
and the script exits 0 having examined nothing.

That is not hypothetical. On 2026-08-29 this script was running every five
minutes on 152.53.171.190 and checking exactly **one** of the five rails then
declared; the other four lived elsewhere. It produced no output and logged
*"all PCN deposit watchers healthy"*. Silence from a monitor is
indistinguishable from health, and it had read as healthy for weeks.

So a rail nothing looked at is now reported as **unknown** -- not as broken, and
not as fine. Collapsing unknown into either direction is the mistake the whole
PCN codebase is written against: an answer that never arrived resolves nothing.

Alerts are gated on **change**, with a daily re-assert. The concentration
watcher already taught this estate that repeating an identical alert every few
minutes is how people learn to ignore it; a gap that scrolled past weeks ago is
the one nobody remembers, hence the re-assert.

### A rail on a host the watcher cannot read

One rail is not on a watcher host: its state lives on its own box, with no config
to read here and no database to query. Granting a watcher SSH into a machine that
takes payments, to answer three integers, is a worse trade than asking over HTTP --
so such a rail exposes a read-only status endpoint carrying heartbeat age, stuck
count and reorg count, and nothing else. No money, no addresses, no user data.

```sh
# /etc/pcoin-deposit-watch.conf   (mode 600 -- it holds a token)
RAILS_EXPECTED="checker"
```

The token is a **path segment**, not a header: the watcher requests
`$URL/$TOKEN`. A wrong token answers **404**, the same as a route that does not
exist, so a leaked URL cannot be probed to learn whether the token half is close.

An unset URL is not a pass -- a rail nobody configured is a rail nobody is
watching, and the coverage report says so. `enabled:false` in the payload is
handled separately: a rail that has switched its own watcher off is neither
healthy nor crashed, and gets its own message rather than passing because the
endpoint answered.

Note the conf is **sourced**, so it wins over the environment. To test with
different values, point `CONF` somewhere else rather than exporting the
variables -- exporting them and watching nothing change is a confusing ten
minutes.

### Testing it

A monitor only ever observed saying "healthy" has not been tested. All four
paths -- healthy, stale, unreachable, unconfigured -- should be exercised
before trusting a change:

```sh
# nothing readable: must alert, must name every rail
CONF=/dev/null NOTIFY=/bin/true STATE_DIR=$(mktemp -d) bash pcoin-deposit-watch
journalctl -t pcoin-deposit-watch -n 5 --no-pager -o cat

# run twice with the same STATE_DIR: the second must be silent (change-gated)
```

## pcoin-timer-rearm: a timer that stops scheduling is silent

Installed 2026-09-27 on every host with `pcoin-*` timers (178.105.3.51,
178.105.178.27, 152.53.171.190, 89.58.3.44, 116.203.221.42, 35.239.156.16), and
2026-12-23 on the two that had been left out (167.233.113.189, 167.233.206.186).
The exchange host needs none: its one timer is an `OnCalendar`, which cannot stall.

After the kernel-update reboot of 178.105.3.51 that day, three timers came back
`active (elapsed)` with **no next run**: the wPCN keeper, the concentration
watch and the third-party pool watch. systemd 252 read each one's `Persistent=`
stamp from before the reboot, counted `OnBootSec` as already spent, and
`OnUnitActiveSec` had no base because the service had not run in the new boot.
Nothing failed and nothing logged. `systemctl restart <timer>` does **not** fix
it; running the service once does.

`pcoin-timer-rearm` runs 20 min after boot and then hourly. It starts, once,
the service of every active `pcoin-*` timer that repeats (`OnUnitActiveSec` /
`OnUnitInactiveSec`) but has no next elapse, and tells the ops channel which.
One-shot timers (a fixed `OnCalendar` date, a bare `OnBootSec`) are left alone.
`--dry-run` lists and starts nothing. It was proven against a reproduced stuck
timer (a `Persistent=true` stamp dated 5 min back) before it was installed.

**After any reboot, check anyway:** `systemctl list-timers --all | awk '$1=="-"'`.

## A server that goes quiet

Every alarm here is started by a timer. A server whose timers all stopped, or that
is down, raises none. So each server sends the admin panel its list of jobs every
half hour (`pcoin-jobs-report`), and since 2026-12-23 `pcoin-service-watch` on the
admin server looks at when each list last came: more than 130 minutes ago is an
alarm that names the server.

Which servers to expect comes from the panel's own file (`SERVICE_JOBS`), so a
server that has reported once is expected from then on.

- **New server:** give it a token of its own in the panel's `ingest.json` and an
  `/etc/pcoin/jobs-report.conf`, install the script and its two units, and add a
  line to `EXPECTED` in `contrib/admin-panel/jobs.mjs`.
- **Retired server:** take it out of the panel's `jobs.json` and `EXPECTED`.

## pcoin-concentration-watch runs on ONE host

178.105.3.51 only, since 2026-09-27. It ran on 152.53.171.190 as well, and every
pool-share alert reached the ops channel twice, about 6 hours apart. The
152.53.171.190 timer is disabled, not deleted; `systemctl enable --now` brings it
back if 178.105.3.51 is ever retired.

## pcoin-solvency-watch: what stays open

Most alerts are sent once, when something changes. Two are repeated every 24
hours until they are settled, because the next run compares with the new figure
and on its own would find nothing wrong:

- **The main reserve went down** and no registered plan covers it. It is closed
  when the PCN is back, or when a move of that amount is registered on the
  Reserve moves page of the admin panel. A further fall alerts at once.
- **The wPCN supply went up.** It is closed when the supply is back.

Nothing green is sent while one of them is open.

## Posting in public: never twice, never a private name

Everything public goes through `pcoin-approve`. A post for the channel waits for
the owner's press, for ever if it has to. An answer of the bot goes out by itself
after the time the owner chose for that place, and the owner can delete it with one
press afterwards; a doubtful draft always waits. Those times are in the owner's
settings (admin.pc.am, page **@PCoinPCNBot**); a missing or senseless one means ten minutes.
More than 40 answers an hour without a wait, and the next ones wait as well.
Twelve undecided drafts, and new drafts are refused; an answer that needs no
decision still goes out.

To let nothing go out without a press, write `APPROVE_AUTO_SECONDS=0` into
`/etc/pcoin/groups.conf` and nowhere else. The gate is started by its own timer and by
the answering program, and that file is the one both of them read.

It writes its queue before every send and again after it. When no answer came back (a timeout, or a tick that was
killed half-way) the post may or may not be public: the item is marked
`maybe_sent`, the owner is asked **once**, and only a press sends it again. Start
a tick with `systemctl start --no-block pcoin-approve.service`. A script that has
to wait for it (`pcoin-group-answer`) runs it without a time limit: a limit kills it
while it is sending. It also says `tick --at-once`: whatever waits for the owner is left
to the timer's unit, because only that one reads the owner's decisions from the admin
panel first.

`FORBIDDEN_PUBLIC_NAMES` in `pcoin-approve` is the one list of services that must
not be named. It is matched the way a reader sees it: look-alike letters, "dot"
written out, a missing plural s. `pcoin-group-say`, which posts by hand, loads
that check from `/usr/local/bin/pcoin-approve` and refuses to post when it
cannot.

## The community bots

`pcoin-group-watch` is the only reader of the Telegram bot's updates. Moderation,
the answer bot and the owner's approval buttons all depend on it.

- **Who is moderated:** everybody except admins, the group itself (an admin
  writing anonymously) and @PCoinPCN with its automatic copies. A message posted
  under another channel's name is treated like a member's. The rule is delete and
  report; nobody is ever banned or kicked.
- **One message never stops the rest.** Text is shortened before the HTML is
  built. If Telegram still refuses it, the same words go as plain text, and then
  one fixed line with the link. An update the code itself trips over is reported,
  kept in `skipped.jsonl` beside the state file, and passed.
- **A message is passed only when the ops channel has it.** Otherwise the place
  is held. After 10 minutes at the same place every run exits 1 and the owner
  gets one private message. `--status` shows it as HELD.

`pcoin-discord-watch` does the same for Discord.

- **A run in which no channel can be read is a failed run.** A refusal (revoked
  token, lost permission) alerts at once, an outage after 15 minutes. A lost
  *Read Message History* permission is noticed too: Discord then answers with
  empty lists, which looks like a quiet server. One unreadable channel is only a
  line in the journal, because private channels always refuse the bot.
- **The card with our links answers a request for links and nothing else.** A
  question that names the bot is passed on like any other message.
- Private messages to the Discord bot are not seen: Discord does not list them
  for a bot that reads by polling.

**How a question gets its answer.** `pcoin-group-watch` listens to Telegram for a
minute at a time, almost without a gap, and writes each message into
`spool.jsonl`. `pcoin-group-answer.path` sees that file change and starts
`pcoin-group-answer`, which goes on until nothing is left. A path unit is blind
while its service runs, so the timer looks again every 30 seconds.

- It waits for the next line of the same person before it answers: 4 seconds where
  the answer goes out quickly, 45 where it waits for the owner anyway. Private chats
  come first.
- Lines that belong together are one question. The model gets all of them, and so does
  the check for doubtful words: "I was hacked" and "What should I do?" wait for the
  owner, in one message or in two.
- The models are asked as a race. When the first one fails or says nothing for a
  few seconds the next one is asked as well, and the first good answer wins. An
  answer that `guard()` refuses is not a good one.
- Somebody alone with the bot sees "typing…". If their question needs a person,
  they are told so, once an hour at most.
- A question no model could answer is tried again after half a minute, then after
  longer and longer pauses (ten minutes at most) until it is six hours old, and always
  after everybody else's. After the third try there is an alarm in the private channel.
- The off switch on the admin page counts before every single question. Reports the
  admin panel did not take are kept and filed later.
- `pcoin-ai-report` measures how long people waited; the admin page shows it.

`pcoin-group-answer` drafts, and its `guard()` decides what may go out whatever
the prompt says. It holds every address and @handle that is not on its lists (the
whole host counts, so `pc.am.example.com` is not ours) and every PCN price that
is not in this run's live facts. A new pool, service or handle has to be added
there **and** in both watchers.

## Tests

```sh
for t in test_*.py; do python3 "$t" > "/tmp/$t.txt" 2>&1 || echo "FAILED: $t"; done
```

They reach no network and send nothing: Telegram, Discord, `pcoin-notify` and the
clock are faked. `SEEDMON_DIR=<folder>` runs most of them against another copy of
the scripts. Use it to show that a new check fails on the version before the fix;
a check that has only ever passed proves nothing. `test_approve_hold.py` needs
Linux (`fcntl`) and `test_wrapdesk_watch.py` a Python that has `web3` (its first
lines name one); the others run anywhere with bash and Python 3.
