# market.pc.am — selling PCN from a finite ladder

This is the ladder where PCN is sold for ordinary crypto at designed prices. It is
no longer the only venue — wPCN (a 1:1 wrapped PCN on BNB Smart Chain) trades on
PancakeSwap, and https://wrapdesk.pc.am converts in both directions — and buying
back here is currently closed (§5b). It is a small Node service in front of MariaDB.

It is also the only PCoin service that **sends coins**. Every other one is
watch-only, and its worst bug fails to credit somebody. This one's worst bug
sends money to a stranger and nothing gets it back. That asymmetry is why the
code is shaped the way it is, and why delivery is still manual.

```
contrib/market/
  server.mjs        the HTTP service — auth, quotes, orders, buyback; mounts the IPN
  ipn.mjs           the NOWPayments callback: signature, what a payment is worth, the
                    one-payment-per-order tie, the hand-off to delivery (§5a)
  ipn-test.mjs      the callback against a throwaway database, fake wallet, no chain
  ipn-e2e-test.mjs  a copy of the real server.mjs, run as a process: the /ipn and
                    /api/buy wiring, before and after orders-payment.sql
  orders-payment.sql  the columns ipn.mjs needs. Run as root BEFORE deploying it
  ipn-deploy.sh     deploys exactly the reviewed callback change, and rolls it back (§7)
  ipn-deploy-test.sh  ipn-deploy.sh against a fake host and a throwaway repository
  ladder.mjs        the fill engine. Pure walk functions + transactional reserve/settle/release
  ladder-test.mjs   40 cases against a real database. Refuses to run on a dirty ladder
  ladder-sim.mjs    simulate a sale to exercise the whole chain without spending money
  gen_ladder.mjs    generates the ladder and emits ladder.sql. Seeded, reproducible
  ladder.sql        the generated schema + 100 rungs (current: $0.015 floor)
  qr.mjs            dependency-free QR encoder for 2FA enrolment
  qr-test.mjs       verifies qr.mjs against the reference library, module for module
  admin.mjs         the admin panel: auth + TOTP, list views, settings, audit
  settings.mjs      live settings, with bounds and meanings
  delivery.mjs      hot wallet, auto-send, never-send-twice, backing
  notify.mjs        Telegram, to a PRIVATE channel only
  market-admin.mjs  the operator CLI
  index.html        the page, including the average-price calculator. Carries NO
                    figures of its own: markers the server fills (page-render.mjs)
  page-render.mjs   fills the page's figures (auto-send limit, stock, starting
                    limits) from the live settings and ladder, so link previews,
                    search engines and no-JS visitors read live numbers
  page-render-test.mjs  pure; fails if any number a no-JS visitor can read is not live
  style.css
```

Runtime config lives in `/opt/pcoin-market/config.json` on the host (mode 600):
database credentials, the NOWPayments API key and IPN secret, the session
secret, and the buyback deposit address. **None of it is in this repository and
none of it may ever be.**

---

## 1. Why a ladder and not the AMM

PCoin already had a constant-product market maker posting a price. It was the
right tool for a posted price and the wrong tool for the requirement, which was:

> the price should be **$10.00 when 100,000 PCN are gone**.

A constant-product curve is asymptotic. `R × S = k` means you can always buy
more and the supply never runs out, so *"all 100,000 sold"* is not a point on
the curve and no purchase ever arrives at a stated price. There is no way to
express that requirement on an AMM, at any parameterisation.

A **finite order-book ladder** terminates. 100 rungs holding exactly 100,000 PCN
between them, priced geometrically from $0.015 to $10.00. When the last rung is
empty the price *is* $10.00, because there is nothing left to sell.

The second thing it buys is protection. On the AMM, 50,000 PCN cost about **$51**
— one person could have taken half the inventory for the price of a meal. On the
ladder the same 50,000 costs about **$5,735**, because it climbs 50 rungs.

## 2. The ladder itself

| property | value |
|---|---|
| inventory | exactly **100,000 PCN**, one-way |
| rungs | **100** |
| price of rung *i* | `0.015 × (10/0.015)^(i/99)` |
| step | **+6.7885%** per rung |
| first / last | **$0.015** → **$10.00** |
| quantity per rung | ~1,000, randomised within 800–1,400 |
| revenue if fully sold | **$156,924.07** (average **$1.5692**/PCN) |

### Why the floor is $0.015 and not $0.001

The first ladder started at $0.001 and **could not trade**. At that floor the
smallest order a payment gateway will process (~$13) buys about 9% of the
entire inventory, so a single $20 order climbed **12 rungs and moved the price
+178%**. The divergence interlock then paused sales for ~9 hours while
`serviceRate` walked to catch up. One order, then the shop shut.

$0.015 is not a preference. It is where the chain's own numbers meet:

- mining issues **7,200 PCN/day** (144 blocks × 50)
- the four services were expected to take **~$100/day** in PCN
- $100 ÷ 7,200 = **$0.0139** — the price at which new supply is exactly
  absorbed by real demand

At that floor a $20 order buys ~1,300 PCN, moves **one rung (+6.8%)**, and
three orders clear before the gate pauses. Measured, not predicted.

The same arithmetic is the ongoing cost of the price: `serviceRate` × 7,200
coins/day is what mining accrues against the services every day — about
**$101/day** at $0.015, against $7.20/day at $0.001. That is what is being paid
for network security, and it is why a floor far below utility value quietly
kills the network it is trying to bootstrap.

Reproduce any of it with `node gen_ladder.mjs --report`, which also prints what
an ordinary order does to the price — the property the floor was chosen for. The
generator is seeded, so re-running it emits byte-identical SQL: a ladder nobody
can regenerate is a ladder nobody can audit.

Replacing a live ladder is guarded. The swap refuses unless `qty_sold`,
`qty_reserved` and the fills table are all zero, and it copies the old rungs to
a timestamped `ladder_rungs_bak_*` table first.

**Inventory is one-way.** Coins sold back through the buyback do **not** return
to the ladder. If they did, a buyer could walk the marginal price up and then
walk it back down, and "exactly 100,000 PCN" would stop being true.

### Two corrections the quantities needed

Both are the same lesson — a number that is right on average is not right — and
both are worth keeping in mind if the ladder is ever regenerated.

**Uniform 800–1,400 has a mean of 1,100, not 1,000.** Over 100 rungs that is
110,000 PCN against a 100,000 budget. The true-up then claws 10,000 back out of
the tail, which pins the *most expensive* rungs at the 800 floor and shifts
inventory into the cheap end. Revenue came out **$91.5k** instead of $112.5k, and
50,000 PCN cost far less than it should. Quantities are now drawn from a
triangular distribution with its mode at 800, whose mean is exactly 1,000 and
which still spans the whole stated band.

**Expected-value-correct is not good enough for a ladder drawn once.** Because
prices span four orders of magnitude, the top ten rungs carry more than half the
revenue. With 100 independent draws the *expected* revenue is right, but any
single ladder misses it by whatever those few rungs happened to roll — the first
seed tried came in 7% light purely because rungs 97–99 drew small. The draw is
therefore **stratified**: every block of ten consecutive rungs gets exactly
10,000 PCN, and is then shuffled within the block to destroy the correlation
between a rung's size and its position that the feasibility clamp would
otherwise introduce.

## 3. The fill engine

Quantities are integer units of **1e-8 PCN**. Walking a ladder in floats and
writing the result into a `DECIMAL` column with a `CHECK` constraint means a
1e-9 overshoot aborts a transaction someone has already paid for. Integers
cannot overshoot.

### Lifecycle

```
        /api/buy                    IPN: paid in full (§5a)
  ─────────────────────►  reserved  ─────────────────────►  sold
                             │
                             │  IPN: failed|expired|refunded, unpaid order
                             │  invoice creation failed
                             │  24h sweeper
                             ▼
                          released
```

**Reservation happens at order creation, not at payment.** The order already
commits us to a quantity — `orders.quoted_pcn` is written then, and the invoice
is for a fixed number of dollars. Without a reservation, two orders could be
quoted against the same rungs and we would owe more PCN at those prices than the
rungs hold.

**Rungs are locked `FOR UPDATE`, in rung order, by every writer.** That is what
makes two buyers landing on one rung serialise instead of both being told it is
available. The same race, as a JSON file, is what the $20/day sell cap lost
before it was moved into a transaction.

**Settle and release are idempotent and only ever touch `state='reserved'`.** A
NOWPayments callback retry is a no-op. A refund arriving after delivery cannot
un-sell inventory.

**The database refuses to oversell even if the application is wrong.**
`CHECK (qty_sold + qty_reserved <= qty_total)` is the backstop; the row locks are
the mechanism. Both are there deliberately.

### The published price ignores reservations

`ladderState()` computes the published `marginalPrice` from `qty_sold` **alone**.

Reserving costs nothing. If reservations moved the published price, anyone could
open orders they never intend to pay for and walk it up — and because the credit
rate (`serviceRate`) followed that number until 2026-09-25, it would have
inflated what five separate products credit real customers. Since then the
credit rate is the PCN index from exchange.pc.am, which the ladder does not
feed; the rule stays for curve mode, the rollback path (§4a). Quoting still
respects reservations, so we can never oversell; only the *published* number
ignores them.

### The order is written before the invoice

`/api/buy` reserves rungs and inserts the order in one transaction, and only then
asks NOWPayments for an invoice. The original sequence was the other way round,
which meant a crash or a dropped response in between left a live invoice with no
order row: the customer pays, the IPN arrives, and the handler logs
`unknown order ignored`. Money in, nothing recorded. Written this way the worst
case is an order with no invoice, which the sweeper expires.

## 4. The divergence interlock

> **Curve mode only, and written while the credit rate was a walk.** Since
> 2026-09-25 the market prices in index mode (§4a), where this gate does not
> run, and the credit rate is the PCN index from exchange.pc.am (at most 2% a
> trade and 5% a day), not a `serviceRate` walking toward the ladder. The
> section stands for the curve, now the rollback path; its figures for how fast
> `serviceRate` walks describe the credit rate as it was before the index.

**The market refuses to sell when the ladder price and the rate the products
credit PCN at have drifted more than `maxDivergencePct` apart** -- 20% when this
was written; the live value has been 1000% since 2026-09-14, so in practice it
fires only on a pool collapse (and only in curve mode).

PCN is only worth buying here because the five products accept it over there. If
the two prices come apart, someone buys a coin at one price and has it accepted
at another — and the gap is unbounded, because the ladder runs to $10.00 while
`serviceRate` walks at a bounded speed.

Four properties matter:

- It compares against the **public** `price.pc.am`, not the loopback oracle on
  the same host. Those are different services, and that distinction is the whole
  point — the loopback one is always correct and nobody consumes it. It reads
  `creditRateUsd` and drops any sample whose `stale` is not exactly `false`
  (`creditRateFromPriceBody()` in `price-feed.mjs`); `serviceRate` is no longer
  in the root body, only in `/detail`, which nothing here reads.
- It **samples the public endpoint three times and judges on the worst reading**.
  `price.pc.am` is Cloudflare-proxied across three origins, and they have
  disagreed in production. A lucky sample must not open sales while a customer's
  service credits off an unlucky one. When readings differ the response carries
  `oracleDisagrees: true` and `ratesSeen`.
- It **fails closed.** An unreadable oracle blocks the sale. A cached reading is
  reused for up to 5 minutes — `serviceRate` moves at most 10% an hour, so a few
  minutes old is still meaningful — never longer, and never a default.
- It is **self-clearing.** Nothing has to be remembered to turn selling back on.

`GET /api/ladder/gate` reports it; `/api/quote` carries `saleOpen` and
`saleBlockedReason`, and the page greys the button out and explains, rather than
refusing at the final click.

> **Know the throughput consequence.** Each order moves the ladder, and
> `serviceRate` only walks 10% an hour, so the gate throttles trade. At the
> $0.015 floor a $20 order moves the price +6.8% and **three orders clear before
> the gate pauses** — sustained, roughly 1.5 orders an hour. At the old $0.001
> floor the same order moved it +178% and exactly ONE order could be placed
> before sales stopped for ~9 hours. The floor, the band and the walk rate are
> one system; changing any of them alone will surprise you. Tunable via
> `maxDivergencePct` here, `serviceRetuneIntervalHours` and
> `serviceMaxMovePct` on the oracle.

## 4a. Index mode — pricing off the PCN index (price plan Step 3)

`pricingMode` (a setting, `curve` or `index`) picks how a coin is priced. Plan:
`D:\pc.am\PCOIN-PRICE-EXCHANGE-ANCHOR-PLAN.md` §5 Step 3. On 2026-09-25 the
owner decided to switch without waiting out the 7-day shadow.

- **index:** every PCN at `max(index x (1 + marketPremiumPct/100),
  ladderMinPriceUsd)`, the same for any order size. The index is the PCN index
  from exchange.pc.am, read every 30 s from price.pc.am's `/price` on this box
  (loopback `:8788`), which checks it before relaying it. `marketPremiumPct` is 3
  (decision D10). `ladder_rungs` stays as the inventory ledger: allocation is
  still cheapest rung first, and rung prices are unused.
- **An unknown or stale index CLOSES the market.** It never falls back to the
  curve. Stale means older than `indexMaxAgeSeconds` (default 900) or marked
  stale by price.pc.am. Quotes, the calculator and orders answer 503 with the
  reason, the gate closes (the gate watcher alerts), and `/api/ladder/state`
  answers **503 to loopback callers**, so price.pc.am's ladder poll fails and its
  `ladder.stale` turns true rather than publishing a closed market's price as fresh.
  (`ladder.stale` is only in price.pc.am's `/detail` now; the root body folds it
  into its one hold flag, `stale`.)
- **No divergence gate** in index mode: the market price and the credit rate come
  from the same index. `maxDivergencePct` and waivers apply to curve mode only.
- **curve:** exactly as before, verified endpoint by endpoint against the old
  server.

Switch with `pricing-mode.mjs`, never by editing the setting alone: going back to
the curve needs `ammK` re-anchored first, or the price jumps to wherever the
curve was left. Both directions wait 35 s and verify the live price to 1e-6.

```bash
cd /opt/pcoin-market
systemctl disable --now pcoin-ask-follow.timer   # FIRST: pricing-mode index refuses while it runs
node set-setting.mjs marketPremiumPct 3          # validated write + read-back + admin_audit row
node set-setting.mjs retireSpentCoins false      # cannot move the price in index mode
node pricing-mode.mjs index --dry-run            # prints the price before and after, writes nothing
node pricing-mode.mjs index                      # refuses on an unusable index; verifies quote, gate
# rollback -- add --at <usd> when the index is what failed (no price in force to anchor to)
node pricing-mode.mjs curve && node set-setting.mjs retireSpentCoins true \
  && systemctl enable --now pcoin-ask-follow.timer
```

Tests: `node ladder-index-test.mjs` (pure, including a stale index refusing and
never falling back to the curve), and `node ladder-floor-test.mjs` §7 (the floor,
through `makeLadder`, on both paths).

## 5. Delivery — how the buyer actually gets the coins

Sign in → quote → order → NOWPayments invoice → IPN → rungs settle → **delivery**.

Delivery is split by size, and the split is the security model:

| order | what happens | what a break-in costs |
|---|---|---|
| ≤ `autoMaxUsd` (default **$25**) | the server signs and sends from a small hot wallet, usually within a minute | the float, and nothing more |
| above it | the server sends **nothing** — it queues the order and messages the operator, who sends from a wallet that has never been online | nothing |

So the money reachable from this box is bounded by the float, not by the
business. Everything else in the PCoin estate is watch-only; this is the one
exception, and it is kept small on purpose.

**The float** lives in a Core descriptor wallet called `market-hot`, created on
the host and never anywhere else. Levels: top up to `floatTargetPcn`, Telegram
nags below `floatWarnPcn`, and auto-send **stops** below `floatStopPcn` so the
wallet can never half-empty itself mid-order.

> Those three are **defaults in `delivery.mjs` (30,000 / 24,000 / 1,000) that the
> `settings` table overrides at runtime**, and it does: the live values are
> **8,000 / 5,000 / 1,000**. Read them with `market-admin float`, never from this
> file or from the constants -- a number quoted in prose is a number that rots,
> and this one already had.
Balance is read as `trusted` only — spending against unconfirmed coins is how a
wallet talks itself into an overdraft.

> Core generated that wallet at `m/84'/0'/0'`, not PCoin's `m/84'/9444'/0'`. It
> is a fresh random seed used only here so nothing collides, but a restore into
> a tool that assumes 9444' will produce different addresses. Back it up with
> `backupwallet`, not with twelve words — it does not have any.

**Do not confuse it with the market's OTHER wallet.** There are two, created the
same day, and mistaking one for the other is the kind of error that ends with
somebody believing a phrase protects money it cannot touch:

| | derivation | phrase | what it holds |
|---|---|---|---|
| `market-hot` | `m/84'/0'/0'`, fingerprint `763419df` | **none, by design** | the float the server spends |
| the deposit wallet | `m/84'/9444'/0'` | yes, sealed as `market-seed.enc.json` | `sellDepositAddress`, where sellers send |

The float's funding address is the one labelled **`float top-up`** in
`market-hot`. `receiveAddress()` returns exactly that, and must keep returning
exactly that -- it used to call `getnewaddress`, which minted a fresh address on
every status read and accumulated 22 of them. Being handed an address you have
never seen, for a transfer you are about to make by hand, is the moment a
careful operator stops and asks, and that is what happened.

**Backup posture.** Because there is no phrase, the only recovery artifacts are
the `wallet.dat` file and the four `xprv` descriptors from
`listdescriptors true`. The descriptors are the better backup: they are text,
and a descriptor wallet derives every address it will ever hold from them, so a
copy taken once never goes stale. Keep a sealed copy in your private offline vault beside
the other systems' blobs -- a backup that lives on the same filesystem as the
wallet it protects is not a backup, it is a second copy of one disk.

### Never send twice

A double send is unrecoverable, so no step is optimistic:

1. **The order is claimed** with a conditional `UPDATE ... WHERE status='awaiting_delivery'`.
   Exactly one caller wins; everyone else sees `affectedRows = 0` and stops.
2. **The send carries the order id as its wallet comment.** If the process dies
   between claiming and recording, the transaction can be *found* rather than
   guessed at.
3. **Recovery never retries blind.** A claimed order with no recorded txid makes
   the reconciler search the wallet for that comment: found → record it; not
   found → the send never happened, hand it back. An order whose fate cannot be
   established is escalated to a human and **never resent**. A send this process
   is still waiting on is not "claimed with no txid" — the reconciler skips it,
   so it cannot read the wallet mid-send and report a send in flight as one that
   never happened.

An RPC error is treated the same way — a timeout says nothing about whether the
node broadcast, so the wallet is searched before concluding anything.

### What the operator does

```bash
market-admin list                     # what is waiting, and why
market-admin float                    # balance, levels, funding address
market-admin backing                  # how much more PCN can be sold
market-admin send <order>             # send it now from the hot wallet
market-admin deliver <order> <txid>   # record one you sent yourself
market-admin set-password [email]     # admin panel password (prompts)
```

`deliver` records; `send` spends. Separate verbs on purpose — the one that moves
money should not be the one reached for by muscle memory.

### How much may be sold at all

The ladder says what there is to sell. **Backing** says what can actually be
handed over: the owner's own wallet balance, read from the explorer, minus every
PCN already promised on undelivered orders. Both have to say yes.

**That describes only one of two modes, and not the live one.** When
`backingCapPcn` is greater than zero — and on this install it is — that number
*is* the backing: `ownerSpendable()` in `delivery.mjs` returns it and neither the
explorer nor `backingAddresses` is consulted at all. It does not fall on its own
when the coins are spent elsewhere, which makes it the owner's number to keep
honest. Read the live figure with `market-admin backing`, which says whether it
is a cap you set or a wallet reading; never take it from this file.

Only with `backingCapPcn = 0` does the address-summing path below run.

If the explorer cannot be read, the last good balance stands for 30 minutes — a
wallet does not empty by surprise — and past that **the market stops accepting
orders** rather than promise coins nobody has confirmed exist.

## 5a. What a payment callback is worth

`ipn.mjs` follows the policy every rail on the one NOWPayments account shares
(reference: checker.pc.am `src/NowPaymentsIpn.php`, 3ee728c). This rail is the
one whose payout cannot be undone, so where the others credit a balance a human
can correct later, this one **holds the order for a human** instead. Its header
has the full reasoning; in short:

| callback | what happens |
|---|---|
| `confirmed`, `actually_paid >= pay_amount` (no tolerance) | paid: rungs settle, delivery |
| `finished`, `actually_paid >= 99.5%` of `pay_amount` | paid in full |
| `confirmed` short, or its amount unreadable | nothing — `finished` / `partially_paid` follows |
| `partially_paid`, or `finished` below 99.5% | **needs_review**, set to what the money buys at the locked price; Send (reviewed) releases it |
| a CHILD payment (`parent_payment_id` set; null/''/0/'0' = none) | **needs_review** — a child's ratio always reads 100% |
| `price_amount` (whole cents), `price_currency` or `invoice_id` not the stored invoice's, or no invoice id recorded | **needs_review** (for `failed`/`expired`/`refunded`: the order is not closed) |
| paid after its rungs were released | **needs_review**, UNBACKED |
| another payment on an order that already has one, one payment naming two orders, a money callback without a `payment_id` | Telegram; no order changes, nothing sent |
| `refunded` / `failed` / `expired` of the payment the order was paid with | unsent: **needs_review**; sent: nothing reversed; a human is told either way |
| a repeat of anything already decided | duplicate, silent |
| more money on a payment whose REDUCED delivery already went out | duplicate, nothing sent; Telegram once: refund the difference |

`actually_paid_at_fiat` is never used (it is 0 on genuine callbacks).

**One payment, one order, one send.** `orders.paid_payment_id` (UNIQUE) is
written by the statement that takes an order out of the unpaid states, paid or
held, and never moves back: a later callback for that payment is a duplicate
before any alert is considered, any other payment on the order goes to a human,
and once a human has the order nothing on it pays automatically again. The send
itself stays keyed on the order (§ Never send twice), so the two keys meet.

Every signed callback's decision is written on its `ipn_events` row (`outcome`,
`note`); the admin IPN log filters on it. `held` and `needs_human` are the ones
waiting on a person. The row is one per (`payment_id`, status): a later callback
with the same pair that decides something (a short `confirmed` ignored, then the
same `confirmed` in full and paid) replaces the earlier decision, and the note
keeps it as `[earlier: ...]`; a repeat that changes nothing never overwrites.
A callback without a `payment_id` is logged under `(none) <order id>`.

`orders-payment.sql` adds those columns, and the app user has no DDL rights, so
it runs **as root before the code that needs it**. Deployed without it, the
server says so at startup, answers every callback 503 (NOWPayments retries;
nothing is lost) and refuses new orders. The signature is still checked first
(an unsigned request is a 401, as ever), and a signed callback is logged on
`ipn_events` with the columns the table already had before it is answered; its
retry after the migration is decided on that same row.

## 5b. Buying back is closed

`buybackOpen` is **off**. `/api/sell` refuses at the door and the panel is off
the page. Nothing underneath was deleted: the `sells` table, the per-account
daily cap and the AMM buyback in the price oracle are all intact and still
correct, so re-opening is one switch in the admin panel.

The cap, when it does come back, is enforced **inside a transaction with
`FOR UPDATE`**. A transaction alone was not enough: under REPEATABLE READ a
plain `SELECT SUM` is a non-locking consistent read, so two simultaneous
requests both saw the pre-transaction total and both passed — the same race the
move from a JSON file was supposed to have ended.

## 6. HTTP API

Everything read-only is public. Nothing here needs a credential to consume.

| endpoint | what it does |
|---|---|
| `GET /api/price` | proxies the price oracle |
| `GET /api/quote?usd=` | what `$X` buys: `pcn`, `effectivePrice`, `newPrice`, `rungsConsumed`, plus `saleOpen` / `saleBlockedReason` |
| `GET /api/ladder/state` | `marginalPrice`, `nextFillPrice`, sold / reserved / remaining, `pctSold` |
| `GET /api/ladder/calc?pcn=` | the calculator: rungs consumed, total cost, average price, price before and after |
| `GET /api/ladder/gate` | whether selling is open, and why not |
| `POST /api/register` `/api/login` `/api/logout` `GET /api/me` | accounts |
| `POST /api/password/forgot` `/api/password/reset` | password reset by emailed link (see 6a) |
| `POST /api/buy` | reserve rungs, create the order and the invoice |
| `POST /api/sell` | request a buyback payout |
| `POST /ipn` | NOWPayments callback. **HMAC-SHA512 verified before anything is touched** |

The IPN signature is an HMAC-SHA512 over the **raw body bytes as received** —
what NOWPayments was measured to sign (20/20 genuine callbacks, 2026-09-23). The
old check, the JSON re-serialised with keys sorted and each value's source text
preserved, stays as a fallback, as do the two other sorted forms the estate
uses; each is a full HMAC under the secret, so trying several weakens nothing. A
re-serialisation is only ever a guess at the sender's bytes: `JSON.stringify`
renders `10.0` as `10`, and a wrong guess rejects a genuine payment as a bad
signature — silently, looking exactly like an attack.

## 6a. Password reset

One reset covers market.pc.am, the exchange and the wrap desk: the other two have
no passwords and sign in through here. The reasoning is in the header of
`password-reset.mjs`; tests are `node password-reset-test.mjs` (pure, no DB).

* "Forgot your password?" on the sign-in form mails a link to
  `https://market.pc.am/#reset=<token>`. 30 minutes, works once, and spending it
  voids every other open link. Only the token's SHA-256 is stored.
* The request answers the same for an unknown email, and is capped at 3 mails an
  hour per account and 10 requests an hour per connection, behind the captcha.
* A reset writes `users.sessions_valid_after`, which signs out every market
  session minted before it. NULL (never reset) keeps every session good. Open
  EXCHANGE sessions are not ended; the exchange's own 2FA guards withdrawals.
* The ops chat hears of every completed reset; the account gets a "your
  password was changed" mail.

**Off until both halves exist**, and the startup log says which is missing:

1. `mysql pcoin_market < password-reset.sql` as root (done 2026-10-01).
2. A `"mail"` block in `config.json` (`url`, `from`, `name`, `netrc`) and the SMTP
   login in the netrc file, mode 0400, owned by `pcoin-market`. Mail goes out
   through `curl`; the password is never on its command line. See `mailer.mjs`.
   **Done 2026-10-02 — reset is ON.** The sender is the Gmail account
   `pcoinpcn@gmail.com` (owner's choice) with a Google *app password* named
   "market.pc.am" in `/etc/pcoin/market-smtp.netrc`; revoke it at
   myaccount.google.com/apppasswords to cut mail off. The URL is
   **`smtp://smtp.gmail.com:587`**, not `smtps://…:465`: Hetzner blocks outbound
   465 (and 25) from this host, so 465 times out after 30 s. 587 is STARTTLS and
   `mailer.mjs` passes `--ssl-reqd`, so it still refuses to send in clear.
   Gmail allows roughly 500 messages a day from one account.

## 6b. The admin panel

`https://market.pc.am/admin` — orders, ladder rungs, fills, IPN log, users,
settings and an audit trail, all filterable and sortable.

Auth: password (scrypt, set only from the host with `market-admin set-password`)
plus **TOTP two-factor**, enrolled in the panel so the secret is shown once.
Login is rate-limited per account *and* per IP, every write carries a CSRF token
bound to the session, the cookie is `HttpOnly; Secure; SameSite=Strict`, and
every sign-in and change is written to `admin_audit` and announced on Telegram.

What it can change: sales on/off, buyback on/off, order limits, the auto-send
cutoff, float levels, order TTL, divergence limit. What it deliberately
**cannot**: `serviceRate` and the ladder's own prices. Those move money in five
other products; they belong behind the CLI, where a mistyped form cannot reach
them.

Settings live in the `settings` table and are re-read every 30 seconds, so a
change applies without a restart. The code defaults in `settings.mjs` still
define what each setting *means* and its safe range — but remember the rule this
estate keeps rediscovering: **a stored value beats a changed default.** Editing
a default does not move a running install.

### Least privilege

The application database user has **no DDL rights**. Tables are created once, as
root, at install time — so a compromised app cannot reshape its own schema. Both
`ensureTable()` calls therefore treat a privilege error as normal *provided the
table already exists*, and only refuse to start if it genuinely does not.

```sql
-- as root, once, per new table
GRANT SELECT, INSERT, UPDATE, DELETE ON pcoin_market.<table> TO 'pcoin_market'@'localhost';
```

## 7. Operating it

```bash
# regenerate and verify the ladder (prints the full sanity check)
node gen_ladder.mjs --report

# the engine test — 40 cases against the real DB.
# Refuses unless the ladder is pristine; restores it afterwards.
cd /opt/pcoin-market && node ladder-test.mjs

# exercise ladder -> oracle -> serviceRate without spending money (curve mode;
# in index mode a sale moves neither the price nor the credit rate)
node ladder-sim.mjs sell 2000
node ladder-sim.mjs reset      # refuses if any non-TEST fill exists
```

Deploy is a file copy and `systemctl restart pcoin-market`. The service is
`pcoin-market.service`, `WorkingDirectory=/opt/pcoin-market`, behind Caddy.
A change that needs a new column ships its `.sql`, run as root **first**
(`mysql pcoin_market < orders-payment.sql` for the payment callback, §5a).

**The payment callback change (§5a) is deployed with `ipn-deploy.sh`, not by
copying files from `main`.** Other work lands in this directory all the time,
`server.mjs` included; copying from a checkout ships whatever of it has been
merged, undeployed and possibly without the files it needs, and a server that
will not start takes `/ipn` down with it. The script installs exactly the
reviewed commit's `ipn.mjs`, `admin.mjs`, `delivery.mjs`, `server.mjs` and
`orders-payment.sql` (`git show`, whatever is checked out), and only onto a host
that still runs the versions that change was built on; its rollback only puts
the backups back while every file is still exactly what it installed. Its
header has the rules. With `<sha>` the reviewed branch tip, merged and pushed:

```bash
git fetch origin
contrib/market/ipn-deploy.sh <sha> check      # read-only: host files vs. the change, DB state
contrib/market/ipn-deploy.sh <sha> migrate    # orders-payment.sql as root; the old code keeps working
contrib/market/ipn-deploy.sh <sha> install    # refuses before the migration or while an order is
                                              # 'sending'; backs up, installs, restarts, waits for
                                              # "pcoin-market on 127.0.0.1:8789", verifies md5s
contrib/market/ipn-deploy.sh <sha> verify     # read-only, any time later
contrib/market/ipn-deploy.sh <sha> rollback <tag>   # the tag install printed; the columns stay
```

A STOP from `check` or `install` naming a file means the host runs something
this change was not built on: somebody deployed since. Nothing was changed. Put
what is live into git, rebuild the change on it, review, then deploy.

```bash
# the payment callback, against a THROWAWAY database it creates and drops
# (refuses any name not starting pcm_ipn_test; needs a root-capable MariaDB).
# On a development machine, never the production host. Sessions run
# innodb_snapshot_isolation=ON where the server has it, as production does.
PCOIN_IPN_TEST_DB=pcm_ipn_test PCOIN_IPN_TEST_PORT=3306 node ipn-test.mjs
# the same wiring through a copy of server.mjs (database pcm_ipn_test_e2e,
# ports 38789-38790, alerts to stdout, nothing announced)
PCOIN_IPN_TEST_PORT=3306 node ipn-e2e-test.mjs
# ipn-deploy.sh against a fake host and a throwaway repository (no network)
bash ipn-deploy-test.sh
```

**Seeding the ladder is not idempotent and must never run twice.** `ladder.sql`
creates the tables `IF NOT EXISTS` but the rung `INSERT` would reset `qty_sold`
and hand the same inventory out again. Check `SELECT COUNT(*) FROM ladder_rungs`
is 0 first. The guard is deliberately in the caller rather than `INSERT IGNORE`,
because `IGNORE` would silently skip exactly the rungs whose counters had
already moved — the only case that matters.

The application database user needs `SELECT, INSERT, UPDATE, DELETE` on both
ladder tables and **no DDL**; creating the tables requires the root socket.

## 8. Traps

1. **`price` and `buybackPrice` are different numbers.** `price` is the ladder's
   marginal rung — what it costs to *buy* the next coin. `buybackPrice` is the
   AMM curve — what a sell-back *pays*. The page's sell estimate once read
   `price`; left alone it would have promised sellers many times the real payout.
2. **A replica of the price oracle must never be pointed at `https://price.pc.am`.**
   That name is Cloudflare-proxied across all origins including itself, so the
   replica syncs from itself, freezes, and reports `stale: false` while doing it.
   This has happened twice. Point new origins at the primary's address with the
   key pinned.
3. **Reservations must not move the published price.** See §3.
4. **The $10 minimum order jumps 8 rungs** at launch prices. Any reasoning about
   "a small order" is wrong at the bottom of the ladder, where a rung costs under
   a dollar.
5. **`decimalNumbers: false` is deliberate.** DECIMAL columns come back as
   strings; turning a money column into a float is how rounding errors get into
   ledgers.
