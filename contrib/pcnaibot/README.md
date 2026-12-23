# pcnaibot — the PCoin AI bot

A Telegram bot (`@PcoinAiBot`) that makes **AI pictures and short videos** and takes
payment in PCN. It sits on the **OonaCode gateway** for the models and on the estate's
existing PCN deposit machinery for the money.

**Since 2026-09-26 it is a picture & video studio** (owner: "change this bot to be only
picture and video generator … similar to webbuilderbot"). A **free chat agent** (a cheap model
on plain `/v1/messages`, `lib/studio.mjs`) talks with the user and proposes ONE picture or video
as a **card** with its price; the user's **✅ on the card is the only thing that moves money**
(`lib/jobs.mjs`); the **builder** (OonaCode's image/video endpoints, `lib/media.mjs`) makes it.
There is **no model to choose** in the chat: the admin picks the chat, picture and video models
on admin.pc.am → PcoinAiBot (`lib/settings.mjs`; defaults mimo-v2.5 / wan2.7-image-pro /
happyhorse-1.1). Pictures can be changed (the picture model takes the old one as input); a video
"change" makes a new version until OonaCode serves a video-edit model. The earlier chat-model
product (a model chooser, the agentic API with sandboxes and files) was retired that day.

**Top-ups:** Telegram Stars (webbuilderbot's packages, $5 = 250 ⭐ by default; `lib/stars.mjs`,
credited once per Telegram charge id, refundable from admin while unspent) or PCN / wPCN as before.
**Admin:** admin.pc.am → PcoinAiBot has four sections — Overview & users, Chat agent (model,
editable instructions, limits, a preview built by the same code as a real turn), Pictures & video
(models, video length/resolution, margin, card lifetime, latest cards) and Payments & Stars
(packages, Telegram's books and hold, refunds, the /paysupport text).

It is the **seventh PCN rail**. Everything in §7 of the build brief has already
been shipped wrong by a real integration here and cost real money to find, and
four of those were shipped wrong by *all four* rails that existed at the time —
one mistake, copied, not four. The comments in this tree name the incident
behind each rule; they are not decoration, and they are the reason to read the
code rather than skim it.

---

## What it is, and what it is not

**It is** a Telegram bot with its own token, its own systemd units and its own
SQLite database. A user describes a picture or video and confirms a card — in Telegram only; there is no other way in (the outside-Telegram API and its keys were removed on 2026-09-14). Each item is priced in USD from
OonaCode's live media price × the house margin, shown on the ✅ button before anything is made, and debited from an
**integer micro-USD** balance. The user tops that up by sending PCN to a deposit
address that is **theirs forever**, taken from a pool derived offline.

**It is not custodial banking.** The bot holds no user keys and no user coins. A
deposit address is a leaf of *our* wallet; the money is ours the moment it
confirms, and what the user holds is a **service credit denominated in USD** —
one-way, non-withdrawable, non-refundable.

**It is not a wallet.** No key generation, no sending, no `/withdraw`, and **no
private key and no account xpub ever reaches the server** — only a list of
`(index, address)` pairs. A watch-only rail's worst bug fails to credit
somebody; a spending rail's worst bug sends coins to a stranger. This stays in
the first category.

**It is not one process.** Two: the Telegram bot and the deposit watcher,
each with its own unit and its own memory limit — see below.

---

## Layout

```
bot.mjs                  the Telegram-facing process (long polling)
watch.mjs                the deposit watcher, a SEPARATE process on a timer
Dockerfile               one image, used by both processes
migrate.mjs              explicit versioned migrations + the structural proof
heartbeat-check.sh       staleness check for both heartbeats; RUNS AS ROOT
migrations/              001_init .. 019_wpcn_tags, explicit and versioned
systemd/                 units + timers + logrotate; systemd/docker/ for the container
test/                    money path, billing path, studio (cards, jobs, chat agent), Markdown
lib/
  config.mjs             reads /etc/pcoin/pcnaibot.conf; keeps secrets OUT of env
  log.mjs                redact-by-allow-list logging; crash handlers
  time.mjs               nowSec() — epoch SECONDS, never milliseconds
  money.mjs              integer/BigInt money arithmetic
  db.mjs                 sqlite, BEGIN IMMEDIATE, schema assertions
  address.mjs            local bech32 validation
  pool.mjs               pool import and address allocation
  deposits.mjs           the atomic credit + the reconciliation invariant
  pcn-history.mjs        an address's deposit rows and its new totals: saved together or not at all
  pcn-books.mjs          every tick: what the chain says we received against our rows (heartbeat)
  rate.mjs               price.pc.am, three clocks, two catch arms
  explorer.mjs           explorer API, request budget, index health gate
  oonacode.mjs           the gateway client (the chat agent's calls) and the error buckets
  billing.mjs            reserve → settle | release | hold | age-out
  telegram.mjs           Bot API, HTML escaping, splitting, retry_after
  wpcn.mjs               wPCN top-ups, ported from checker_pc_am's WpcnService
  wpcn-tags.mjs          our copy of each user's five-digit code, the end of every wPCN amount they send
  wpcn-review.mjs        wPCN payments a person decides: the admins' alert, the credit by hand
  vendor/wpcn-pay.mjs    the shared verifier client, VENDORED VERBATIM
  studio.mjs             the free chat agent: prompt, `propose` tool, checks, history, limits
  jobs.mjs               cards, the ✅ that pays, picture/video jobs, delivery, restart recovery
  media.mjs              the builder: OonaCode's image/video models, prices, client
  settings.mjs           every admin setting (kv 'studio:settings'), validated
  stars.mjs              Telegram Stars: invoices, pre-checkout, credit, "✅ Paid" until told, refunds
  stars-books.mjs        hourly: Telegram's Stars books against ours (heartbeat -> heartbeat-check.sh)
  inbox.mjs              a claimed message survives a restart (queued -> started -> done | lost)
  turns.mjs              the slot queue in front of the chat turns; pause and drain for a shutdown
  shutdown.mjs           SIGTERM: stop intake, drain running turns (15 s), close, exit 0
  updates.mjs            payment-before-claim, the retry/park decision, parked payments
  heartbeat.mjs          what the bot heartbeat says
  rewards.mjs            the welcome gift and the invite reward (see "Gifts, invites, languages")
  i18n.mjs               the eight languages: t(), detection, the user's language
  locales/<code>.mjs     every user-facing text; en.mjs is the master
  drafts.mjs             live status lines (sendMessageDraft)
  markdown.mjs           the agent's Markdown as Telegram HTML
```

## Gifts, invites, languages (2026-09-26, webbuilderbot's shape with its holes closed)

* **Welcome gift** — `giftUsd` ($3) to every NEW account, as a `gift` ledger row keyed
  `welcome:<chat_id>`, written in the same transaction that creates the user row. Given once per
  Telegram account for life: a re-created row finds the key taken. webbuilderbot SET the balance with
  no ledger row, so its gift was invisible to every total and re-armed by deleting a user.
* **Invites** — `t.me/<bot>?start=r<chat_id>`. Recorded only by the message that CREATES the account
  (`referrals.referred_chat_id` UNIQUE: one inviter per person, for life; never yourself; never a
  stranger). Paid once — `inviteRewardUsd` ($2), a `referral` row for the inviter keyed
  `referral:<invited>` — when the invited person's VIDEO is delivered AND they have topped up at least
  `inviteMinTopupUsd` ($1) of their own money (deposits minus Stars refunds; never the gift). That
  last rule is the owner's choice (2026-09-26) and what stops a fake account living on its $3 from
  paying its maker $2. No caps, by the owner's decision. The payout hook is `deliverItem` →
  `onDelivered` (lib/jobs.mjs), which can never cost the user their result.
* **Languages** — en, ru, hy, fa, ar, fr, de, es (webbuilderbot's eight). Detected from Telegram's
  `language_code` when the account is created, changed with 🌐 / `/language`, stored in `users.lang`
  and read by the watcher too. Texts are in `lib/locales/`; `node test/locale-check.mjs` compares every
  language with English (keys, placeholders, HTML tags, literal commands and SUPPORT, Telegram's
  length limits) and the test suite refuses any difference. The chat agent is not driven by this: it
  answers in the language of the user's latest message.
* All five amounts and switches are on admin.pc.am → PcoinAiBot → Gifts & invites, behind the
  authenticator code (they create money); each amount is at most $20. `giftDailyCapUsd` bounds the
  gifts per UTC day (0 = no cap); an account opened past it gets no gift and the admins hear once.

## Payment safety (2026-09-26, migration 016)

* **A Stars credit runs before its update is claimed** (`lib/updates.mjs`). Claim-before-work is
  at-most-once, which lost a payment Telegram had taken when a restart hit between the claim and the
  credit. The credit is idempotent on the charge id, so it runs first; a database error re-fetches
  the same update instead of answering "could not be credited".
* **A pasted wPCN hash is written down before the verifier is asked** (`wpcn_checks`) and asked again
  every minute until the answer is final (6 h at most; a payment that could not be read for that long
  then goes to a person). The verifier commits before it answers; a restart between the two used to
  park the payment there until the user pasted the hash again.
* **A Stars refund takes the money off first**, then asks Telegram: a ✅ during the call cannot spend
  it. Refused → put back (`…:undo` ledger row). No answer → stays off, `pending`; Refund again asks
  again (`CHARGE_ALREADY_REFUNDED` settles it as done).
* **A refund cannot undo the top-up an invite reward was paid for** (the minimum is stamped on the
  referral): refused unless the admin ticks "take the invite reward back", which on success debits
  the inviter and voids the invite.

Second review, 2026-09-27:

* **A slow video is charged.** The 60-minute age-out never releases the hold of a clip still being
  made; a clip the provider still calls unfinished after 3 h is given up on (money held, then
  returned); and a result that arrives after its hold aged out is billed late from the balance,
  never settled at $0.
* **Only a paid video earns the invite reward** (`itemChargedMicro`); a $0 one leaves it pending.
* **One bad payment cannot freeze the bot.** A Stars credit that keeps failing gets 3 quick tries,
  then is PARKED (kv `stars:parked:<update_id>`, written with its claim) and retried every 2 min;
  the loop goes on. The heartbeat carries `stars_parked` and `heartbeat-check.sh` alerts while it
  is above 0 -- a fresh heartbeat alone no longer reads as healthy.

Re-audit, 2026-09-27 (migration 017):

* **A claimed message survives a restart.** Its claim carries the message and a state
  (`tg_updates.state`: queued -> started -> done). At start, queued rows under 30 min are answered;
  older ones and every `started` one become `lost` and the user is asked, once, to send it again.
  A started turn is never re-run by itself.
* **A paid user is always told "✅ Paid", once.** `stars_payments.notified_at` is set only after
  Telegram accepts the message; the loop and a 2-minute sweep send it until then. "Already
  credited" is gone.
* **A deploy lets work finish.** On SIGTERM/SIGINT the bot takes no more updates, starts nothing
  queued (it is durable), waits up to 15 s for running turns -- inside the unit's `docker stop -t
  20` -- writes the heartbeat, closes the database and exits 0. A second signal exits at once.
* **Telegram's Stars books are checked against ours hourly** (`lib/stars-books.mjs`), matched on
  the transaction id = `charge_id`. The result rides in the heartbeat (`stars_books`);
  `heartbeat-check.sh` alerts the private ops channel when it CHANGES (mismatch, reads failing,
  check stale) and once when it clears. A failed or partial read is never "the books match".
* A read error on a clip gets the same 3 h as a clip in progress, not 45 min.

After a customer's three videos failed unseen (2026-11-30), added 2026-12-23:

* **A failed order is reported.** The heartbeat carries `failed_orders` (`lib/failures.mjs`: the last 24 h,
  without what the provider's content filter refused) and `heartbeat-check.sh` alerts once for each new one,
  at most every 6 h while they go on failing. `chat` does the same for the chat model, once no model has
  answered for 15 minutes; a failed customer message starts that check at once.
* **"We cannot make this just now" reads as busy** in the chat, whatever status the provider sends it with. It
  used to read as "refused", with the provider's own words.

Third review, 2026-12-22 (migrations 018 and 019):

* **A PCN payment cannot be skipped.** An address's new totals are saved only together with the
  deposit rows that account for them (`lib/pcn-history.mjs`). They used to be saved first: when the
  history read then failed, the payment had no row and the address looked unchanged, for good.
  `lib/pcn-books.mjs` compares the chain with the rows on every tick (see "Monitoring").
* **A paid result that cannot be sent is refunded, once.** It is tried four times. If every try
  definitely failed, the price goes back (ledger key `undelivered:<item>`), the customer gets one
  message and the admins hear of it. If any try MAY have arrived (no answer, or a 5xx from
  Telegram), nothing goes back by itself: a person decides. The same after 3 automatic refunds to one
  chat in 24 h. The rule and its reasons are under "delivery" in `lib/jobs.mjs`.
* **The free chat cannot switch itself off.** A reply without a rate-limit header is no reading (it
  counted as 0 left), a reading is good for 60 s, and refusals are logged: `free chat refused`, one
  line per reason per minute. A balance that is only the welcome gift no longer gets past the daily
  budget.
* **A wPCN payment belongs to whoever's code its amount carries**, not to whoever pastes the hash
  first: see "wPCN: whose payment is it?".

**Content rules (2026-09-27, before opening to the public).** `SAFETY_RULES` in `lib/studio.mjs` goes
into EVERY chat request, after the instructions, so editing the instructions in admin cannot drop it:
no sexual or nude content (and nothing suggestive involving anyone under 18); never undress,
sexualise or humiliate a real person from an uploaded photo; no deceptive fakes of real people,
documents, IDs, banknotes or screenshots; no extremism, gore or weapon/drug how-tos. A request that
crosses a line gets a kind refusal and no card. The provider's own filter is the second line.

**A card the model only describes is not a card (2026-10-06).** A user sent a photo, asked to change one letter, and was told three times to press the button on the card above. No card existed: mimo-v2.5 had written "(the card has been shown, waiting for your button)" as its own text instead of calling `propose`, and the button only exists on the card `sendCard` sends. `chatTurn` now detects a reply that claims a card (`CLAIMS_A_CARD`) without a tool call and asks once more, demanding the call. If the model still will not, the user gets `chat.nocard` ("send it once more") instead of the model's text, which would have repeated the lie.

**The reply follows the language the user chose (2026-10-08).** The agent was told to answer in the language of the latest message, so a "yes" or a "?" — which have no language — switched the reply away from the language the user had picked. The prompt now ends with the chosen language's name and says a short message does not change it, and a card summary in another script is sent back once. A message whose script is unmistakable (Armenian, Cyrillic, Arabic) updates the stored choice, so the bot's own screens follow too; Latin text never does, because English, French, German and Spanish cannot be told apart from a sentence.

## wPCN: whose payment is it? (2026-12-22, migration 019)

Everybody pays one address and pastes the transaction hash, and every payment is public on BscScan
the moment it is made. Knowing a hash proves nothing, and neither does naming its sender.

* **Every user has a permanent five-digit code.** They send any amount that ends in it: with the code
  01234, for example 50.00001234 wPCN. In 1e-8 units the amount modulo 100,000 is the code.
* **The shared verifier gives the codes out** (`POST /code`, since 2026-12-23; `contrib/wpcn-pay`) and
  enforces them for every PCoin service at once, because they all share the address. `wpcn_tags` is our
  copy, for the texts and the admins' alert. No code from the verifier, no payment screen.
* **The bot looks first** (`POST /look`): that claims nothing, while asking for a credit banks it in the
  same breath. The verifier reads the chain and needs two BNB nodes that agree.
* **Only a transfer that ends in the user's own code is claimed and credited**, each transfer judged
  by its own amount, and only when what the verifier banked is what it had shown: same log, same amount.
* **Everything else waits for a person**, neither credited nor claimed. The customer is told that
  nothing is lost. The admins get the hash, the amount, the sender, who pasted it and whose code it
  ends in -- once per payment, at most 3 a day per person and 20 in all; the rest wait their turn.
* Payments credited before codes existed are not touched. `wpcn_checks.untagged_ok` belonged to that
  change and is not read any more.
* The verifier credits from `creditRateUsd` (`serviceRate` only on an origin still serving the old
  body), never `price` or `sellPriceUsd`, and its bonus has been 0 since 2026-09-11: wPCN is worth
  exactly what the same amount of PCN is. This rail's own PCN deposits read the rate the same way
  (`lib/rate.mjs`): `creditRateUsd` first, `stale` must be exactly `false`, and the rate's `ageSeconds`
  is bounded (900 s by default).

**Crediting one by hand:** admin.pc.am → PcoinAiBot → credit, **with the whole transaction hash in the
note**. Within a minute the bot tells the customer and claims the hash at the verifier (as `by-hand`),
so that no other PCoin service can be paid with it too. Without the hash in the note neither happens.
Never credit an amount that ends in ANOTHER customer's code: they get it by pasting the hash, and the
bot says so if you do. A claim you do not believe needs no action. `/stats` counts the ones that are waiting (30 days); to list them:

```sql
SELECT chat_id, txhash, datetime(review_at, 'unixepoch') AS since, review
  FROM wpcn_checks WHERE review IS NOT NULL AND settled_at IS NULL;
```

## Two processes, deliberately

| unit | what |
|---|---|
| `pcnaibot.service` | the Telegram bot, `Restart=always`, long polling |
| `pcnaibot-watch.service` + `.timer` | the deposit watcher, one tick per minute |
| `pcnaibot-heartbeat.service` + `.timer` | staleness check, **as root** |

Running the watcher as a `setInterval` inside the bot would mean they share one
`MemoryMax=`, so a conversation-history spike OOM-kills the **credit path**,
`Restart=always` hides that behind `active (running)`, and `OnFailure=` can
never fire for a dead interval. Separate processes also mean the watcher never
needs the OonaCode key and the bot never needs the explorer.

**The heartbeat timer runs as root and that is load-bearing.** `pcoin-notify`
reads `/etc/pcoin/alert.conf` (mode 0600, root) and its own guard exits **0**
when it cannot — so a non-root caller gets silent non-delivery and a timer unit
reporting success, with the alarm on the money path dead.

## Secrets

`/etc/pcoin/pcnaibot.conf`, mode **0640 root:pcnaibot** — deliberately not
`0600 root:root`, because the process reads the file *itself* rather than having
systemd inject it. Putting the three credentials in `process.env` of a process
whose job is to accept arbitrary text from strangers and make outbound calls
with `Authorization: Bearer` is one `console.error(err)` away from a sixth leak.

Never add any of it to `/etc/pcoin/alert.conf` — that file is sourced by scripts
that post publicly.

`.gitignore` carries `contrib/pcnaibot/*.conf` with a `!*.conf.example`
negation, because **this repo is public and has no generic `*.conf` rule**.

## Install

```sh
useradd --system --home /var/lib/pcnaibot --shell /usr/sbin/nologin pcnaibot
install -d -o pcnaibot -g pcnaibot /var/lib/pcnaibot /var/log/pcnaibot
install -d -m 755 /opt/pcnaibot
rsync -a --exclude node_modules contrib/pcnaibot/ /opt/pcnaibot/
cd /opt/pcnaibot && npm ci --omit=dev

install -m 0640 -o root -g pcnaibot pcnaibot.conf /etc/pcoin/pcnaibot.conf   # fill it in first
sudo -u pcnaibot PCNAIBOT_CONF=/etc/pcoin/pcnaibot.conf node /opt/pcnaibot/migrate.mjs

install -m 644 systemd/pcnaibot.service systemd/pcnaibot-watch.service \
               systemd/pcnaibot-watch.timer systemd/pcnaibot-heartbeat.service \
               systemd/pcnaibot-heartbeat.timer /etc/systemd/system/
install -m 644 systemd/logrotate.pcnaibot /etc/logrotate.d/pcnaibot
install -m 755 heartbeat-check.sh /opt/pcnaibot/heartbeat-check.sh
systemctl daemon-reload
systemctl enable --now pcnaibot-watch.timer pcnaibot-heartbeat.timer
systemctl enable --now pcnaibot
```

`migrate.mjs` prints a `PRAGMA index_list` / `index_info` dump and asserts the
structure before exiting — that output is the evidence that
`UNIQUE (txid, address)` exists and no `vout` column does.

**An update never migrates by itself.** Both processes refuse to start while a migration is pending.
So: stop the bot and `pcnaibot-watch.timer`, run `migrate.mjs` from the NEW code, start both. With the
container:

```sh
docker run --rm --network none -v /etc/pcoin/pcnaibot.conf:/etc/pcoin/pcnaibot.conf:ro \
  -v /var/lib/pcnaibot:/var/lib/pcnaibot pcnaibot:latest node /app/migrate.mjs
```

018 and 019 only add, so the image from before them still runs on the migrated database.
`heartbeat-check.sh` is NOT in the image: install it on the host again whenever it changed, after the
new watcher has ticked once.

## The rules this rail is built around

1. **Key the ledger on `(txid, address)`** — never `(txid, vout)`. `vout` is
   always 0 for these deposits, so the wrong key degenerates to `UNIQUE(txid)`
   and **silently drops** a second deposit when one transaction pays two of our
   addresses. It fails *safe*, which is why nobody sees it. There is no `vout`
   column in this schema and `assertSchema()` refuses one.
2. **Read the rate from `price.pc.am` at credit time and stamp it on the row** —
   as an integer `rate_e12`, with its source and its read time. The rate is
   parsed from the response **text**, because `JSON.parse` turns it into a
   double and `toFixed(12)` then rounds *up* where the spec says floor.
3. **A failed, timed-out or stale read resolves nothing** — hold, never credit.
   Every client here returns a discriminated result; nothing returns a bare
   value a caller could `?? 0` into a decision.
4. **Gate on the deposit's own block height (≥ 2800), 3 confirmations, 100 for
   coinbase**, and detect reorgs but **never auto-reverse** a credit.
5. **`blocks_unwound` and `reorg_count` are cumulative lifetime counters — never
   gate on their value.** Live values are `1, 1` on explorer.pc.am and `0, 0` on
   explorer2; they will never return to 0. The gate is `stale === false`,
   `node_reachable === true`, `blocks_behind === 0`. A real mid-reorg signal is
   the **change** between two reads.

## Monitoring

The rail is watched by `contrib/seed-monitoring/pcoin-deposit-watch`, which this
build extends with:

* **`sqlite_q()`** and **`check_deposits_sqlite()`** — the SQLite twin of
  `check_deposits()`, which was MySQL-only end to end. Without it this rail gets
  heartbeat-only monitoring, i.e. *"asked 'is it ticking', not 'is it settling
  anything'"*.
* **`check_holding "pcnaibot" "$PCNAI_LOG"`** — which is why the watcher unit
  writes a real log **file**. `check_holding` is file-based (`[ -r "$logf" ] ||
  return 0`) and **journald is not a file**, so every DB-heartbeat rail in the
  estate has no holding check at all. That gap was the 3½-day outage.
* the **`case ",$skipped," in *,disabled,*)`** branch, which decides between
  *"deposits are landing and not being credited"* and *"rail not launched, not a
  fault"* by asking whether an address has ever been **issued**
  (`assigned_at IS NOT NULL`, never `chat_id IS NOT NULL`).

Every one of those was **proven to fire against seeded bad input** before being
trusted — and proven silent on a healthy baseline. A check that cannot fire is
indistinguishable from a check that passes.

**The PCN books** (`lib/pcn-books.mjs`, 2026-12-22). All of the above work from deposit ROWS, so a
payment without one is invisible to them. Every tick compares, for every address ever issued, what the
explorer says it received with the sum of its rows. That costs no request: the tick has read those
totals already. The answer rides in the watcher's heartbeat (`pcn_books`), and `heartbeat-check.sh`
alerts when it changes: a difference that has stood for an hour, or a day without one complete
comparison. An address that could not be read is unknown, never a match. **It never credits.** When it
reports a payment with no record, find the payment on the explorer and choose:

* **Nobody has credited it.** Have the watcher read that address again; it records and credits the
  payment by the normal rules within a few minutes:

  ```sql
  UPDATE pcn_addresses SET last_tx_count = NULL, last_received_sat = NULL WHERE derivation_index = <N>;
  ```
* **It was already credited by hand.** The first repair would pay it twice. Record it as dealt with:

  ```sql
  INSERT INTO pcn_deposits (txid, address, chat_id, status, amount_sat, block_height, flagged_reason, first_seen_at)
  SELECT '<txid>', address, chat_id, 'rejected', <amount in sat>, <block height>, 'credited by hand',
         CAST(strftime('%s', 'now') AS INTEGER) FROM pcn_addresses WHERE derivation_index = <N>;
  ```

**Paid results from before 2026-12-22 that never arrived** were marked by migration 018, not refunded:
nothing says whether they arrived. To list them:

```sql
SELECT id, chat_id, kind, datetime(created_at, 'unixepoch') AS made, delivery_attempts, summary
  FROM items WHERE outcome = 'legacy';
```

**`RAILS_EXPECTED` in the repo is documentation, not deployment.** Every host
overrides it from `/etc/pcoin-deposit-watch.conf`, so editing the default here
reaches zero hosts. The per-host narrowing must be written **before** the script
is installed, or the first run fires a real `PCN rails NOT MONITORED` page at
the owner from a monitoring-setup step.

## Testing

```sh
npm test                   # 305 tests, no network
sh test/heartbeat-check.test.sh   # the host alert script: Stars books and PCN books (needs python3)
```

They need `better-sqlite3` (`npm ci --ignore-scripts`) — or run them in the bot's own image:
`docker run --rm --network none --entrypoint sh -v $PWD/lib:/app/lib:ro
-v $PWD/test:/app/test:ro -v $PWD/migrations:/app/migrations:ro -v $PWD/bot.mjs:/app/bot.mjs:ro
-v $PWD/watch.mjs:/app/watch.mjs:ro -v $PWD/migrate.mjs:/app/migrate.mjs:ro -w /app pcnaibot:latest
-c 'node --test "test/*.test.mjs"'`. Some tests start `bot.mjs`, `watch.mjs` or `migrate.mjs` as a process, with a made-up
config and every request sent to localhost. `wpcn-e2e.test.mjs` starts the real
`contrib/wpcn-pay/server.mjs` and is skipped where that file is not beside this folder, as in the image.

## Open items

* **Video editing.** OonaCode has `happyhorse-1.0-video-edit` and `wan2.7-videoedit` in its specs
  but serves neither (they need an Alibaba pay-as-you-go key). Until then "change this video"
  makes a new version; `videoEditModel` in the settings is the switch, and `settingsProblems`
  refuses anything but empty until the builder learns the edit call. The edit models take the
  source video as a URL, which OonaCode keeps for 24 hours.
* **Leftovers of the retired chat product**: the `agent_sessions`, `agent_files` and
  `model_prices` tables are unused since 2026-09-26; drop them in a later migration.

---

## Docker

`Dockerfile` builds one image used by both processes; `systemd/docker/`
holds the unit variants. Verified on the target host: the image builds and the
watcher credits real chain history from inside a container, identically to the
native run.

Three things are load-bearing and must survive any edit:

1. **`/var/log/pcnaibot` is bind-mounted.** `check_holding` is file-based
   (`[ -r "$logf" ] || return 0`) and **the Docker log driver is not a file**.
   Without the mount, the one check that catches "alive and crediting nothing"
   returns 0 on every run.
2. **The config is a read-only bind mount, never `-e`.** `docker inspect` prints
   `Env` in full to anyone in the docker group, which is the leak the
   config-file design exists to avoid.
3. **The watcher gets its OWN container**, not `docker exec` into the bot. That
   is what gives it its own `--memory`; under `exec` they would share one cgroup
   and the two-process split would be cosmetic.

Neither container publishes a port. If one ever must: `-p 127.0.0.1:port:port`,
**never a bare `-p`** — Docker writes DNAT rules straight into iptables and they
are evaluated *before* ufw's chains, so a bare publish exposes the port to the
internet while ufw still reports it closed.

**Package versions are pinned** in `package-lock.json`, and `npm ci` refuses anything else, so a rebuild
installs what was tested. To take updates on purpose: `npm update --package-lock-only`, build, run the
suite in the new image, commit the file.

## What the provider will not tell you

Measured live on 2026-09-11 with a real key. Each of these is now a startup
check that **refuses**, not a warning:

| finding | consequence |
|---|---|
| `/v1/models` lists all 24 pool models, diff against the registry is **empty** — but all three Claude models refuse at call time as *"served by a subscription credential"* | the model list is **not** authoritative for reachability; `claude-sonnet-5` (which the build brief's D9 named) can never work |
| `qwen3.7-max` returned **9,085 output tokens against `max_tokens: 32`** — 284× — while reporting `stop_reason: "max_tokens"` | `max_tokens` does not bound every model, and it is the only thing bounding the reservation |
| `count_tokens` **works** despite the registry declaring `countTokens: false` | count the input instead of estimating it |
| …but it **under-counts**: `glm-5.3-flash` +5 tokens, `mimo-v2.5:free` +48 (77%) | the count is not a ceiling; `INPUT_SAFETY_TOKENS` adds flat headroom |
| there is **no cost field anywhere** — body or headers | we price the tokens ourselves; the premise holds |
| `mimo-v2.5:free` reports `cache_read_input_tokens: 192` unasked; every paid model reports 0 | the gateway does not cache on its own initiative for anything we bill |
| the authenticated rate limit is **600/60**, not the 300 measured unauthenticated | |
