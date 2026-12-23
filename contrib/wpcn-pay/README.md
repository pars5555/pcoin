# Accepting wPCN — the shared payment verifier

One small service that lets every PCoin project take **wPCN** on BNB Smart Chain
alongside PCN. A project hands it a customer's transaction hash; it proves the
payment on chain, checks that it belongs to this customer, records the claim so no
two projects can bank the same one, and answers with an amount in USD. The project
credits its own user.

It never holds a key, never moves money, and never touches a user balance.

---

## Why a transaction hash, and not an address per customer

The PCN rails give every customer their own address and watch the chain for
deposits. That design does not survive the move to BEP-20:

| | PCN | wPCN on BSC |
|---|---|---|
| tell payers apart | one address each | **no memo field exists** |
| move funds out | free | each address first needs **BNB for gas** |
| watch for deposits | explorer index | `eth_getLogs`, which public BSC RPCs **refuse** |

That last row is not a guess. Measured 2026-09-08 against
`bsc-dataseed.binance.org`, filtering on the wPCN contract alone:

```
span 1     -> ERROR: limit exceeded
span 50    -> ERROR: limit exceeded
span 500   -> ERROR: limit exceeded
span 5000  -> ERROR: limit exceeded
```

**Even a single block is refused.** Address-watching on BSC therefore means a
paid RPC subscription or running our own node, and per-customer addresses mean
funding thousands of them with BNB before a single payment can be swept.

`eth_getTransactionReceipt` for one hash is still served by every public
endpoint, free. So the customer pastes the hash. It is one extra field in a
form, and it removes the gas problem, the sweeping problem and the indexing
problem together.

---

## Whose payment is it

A hash is public the moment the payment is made, and every service is paid at the
same address, so a pasted hash does not say who paid.

Since 2026-12-23 every customer has **five digits of their own** (`POST /code`) and sends an
amount that ends in them: wPCN has 8 decimals, so code `04217` is paid as
`50.00004217`. The amount is the one thing only the payer chooses. A payment that
carries a code is credited to that code's owner and to nobody else, **also at a
service that has never heard of codes**; `require_code: true` refuses everything
that does not carry the asking customer's code. The codes are given out here, not
by each service, because the address is shared. `codes.mjs` has the details, and
`INTEGRATION.md` §3 what a service has to do.

A service from before that day keeps working unchanged until it is updated.

## No single node is believed

A payment is accepted when **two** BNB Smart Chain nodes name the same block, the
same outcome and the same transfers (`chain.mjs`). They are free public nodes run
by strangers, and one of them alone could invent a payment or hide one. `pending`
needs two as well. `/health` says how many of the listed nodes can be used, and
`pcoin-wpcnpay-watch` reports when they are fewer than needed.

---

## The rules this service exists to enforce

`docs.pc.am` states four for PCN. Every one has cost real money at least once,
and every one carries over with a twist:

1. **Key on `(txhash, logIndex)`** — never the hash alone. One transaction can
   contain several `Transfer` logs, and keying on the hash silently **drops**
   the second rather than erroring. This is the BEP-20 shape of the
   `(txid, address)` rule that all four original PCN rails shipped wrong.
2. **Read the rate at credit time and stamp it on the row.** `credited_rate_usd`
   is written once and never recomputed. A hardcoded rate is how one
   service credited a batch at one fifteenth of value.
3. **A failed, timed-out or stale read resolves nothing.** There is no `?? 0`
   anywhere in this file on a value that decides money. An unreadable chain is
   `503 unreadable`, never `no_payment`.
4. **Gate on confirmations; detect reorgs but never auto-reverse a credit.**

And a fifth, learned the expensive way:

5. **Never gate on a cumulative counter.** One ordinary 1-block reorg set
   `blocks_unwound` to 1 on 2026-08-30, and all six PCN rails refused to credit
   anything for three and a half days while exiting clean every tick. Health
   here means "the node answered and this receipt is buried deep enough" — never
   "nothing has ever gone wrong".

---

## What is tested

```bash
node server-test.mjs       # the whole service, against invented nodes and an invented price
node rate-test.mjs         # the credit-rate rule alone
python3 watch-test.py      # the monitor
```

`server-test.mjs` starts the real server and asks it, over HTTP and through both
clients (the PHP one when there is a `php`): a stranger pastes the hash first, at
the same service and at another one; no code; a code of nobody; one node that lies,
is silent, is behind or knows nothing; two transfers in one transaction; the price
feed failing; two services asking at the same moment; a damaged claim file; a
restart in between. `WPCN_PAY_SRC=<folder>` runs it against another copy of the
service, which is how a change here is compared with what came before it, and
`VERBOSE=1` lists every check.

A verifier that credits when it cannot read is worse than no verifier, and a
failure path that has never been exercised has not been tested — *a check that
cannot fire is indistinguishable from a check that passes*. So before a change
here goes live, break the new rule on purpose and see the test go red.

---

## How the ledger is stored

One JSON file per claim, named `<txhash>-<logIndex>.json`, in `dbDir`. The payment
codes are kept the same way beside it, in `../codes`: `codes/<code>.json` says whose
a code is, `users/<hash>.json` finds a customer's code again.

The uniqueness guarantee is the **filesystem's**. A record is written in full to a
file of its own, `fsync`ed, and only then given its name with `link()`, which either
does it or fails with `EEXIST`, atomically, with no read-then-write window
(`records.mjs`). Two projects racing on the same hash, or one project retrying after
a lost response, both aim at the same name and exactly one wins. So a record that is
there is there completely, also after a power cut; one that cannot be read is an
error to look at and never "not claimed".

**Both folders belong in the backup.** Without the claims a payment can be credited a
second time; without the codes a payment that carries one belongs to nobody.

This deliberately does **not** use `node:sqlite`. That API is still flagged
experimental and prints a warning on every start; a financial ledger should not
be one node upgrade away from behaving differently. It also confined the service
to hosts running node >= 22.5 — two of five — which is an absurd constraint for
an append-only set of small records. A directory of files is greppable, backs up
with `rsync`, and needs no dependency at all.

## Install

```bash
sudo useradd --system --home /var/lib/pcoin-wpcn-pay --shell /usr/sbin/nologin pcoinpay
sudo install -d -o pcoinpay -g pcoinpay -m 750 /var/lib/pcoin-wpcn-pay /opt/pcoin-wpcn-pay
sudo install -m 644 server.mjs chain.mjs codes.mjs records.mjs rate.mjs /opt/pcoin-wpcn-pay/

sudo install -d -m 755 /etc/pcoin
sudo install -m 600 wpcn-pay.example.json /etc/pcoin/wpcn-pay.json
sudoedit /etc/pcoin/wpcn-pay.json          # set payTo and generate the client tokens

sudo install -m 644 pcoin-wpcn-pay.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now pcoin-wpcn-pay
curl -s http://127.0.0.1:8792/health
```

Generate each project token with `openssl rand -hex 32`. The service **refuses
to start** if `payTo`, `decimals`, `minConfirmations`, `bonusPercent`, `rpcUrls`
or `clients` is unset — it will not run on a default that could be mistaken for
a decision. That is not pedantry: `pcoin-wrapdesk-watch` defaulted a height
floor to `0` when run outside its unit, re-read the reserve's own founding
deposit as a customer owed 50,000 PCN, and paged the owner with an alert
indistinguishable from a real one.

Bind stays on **loopback**, behind the web server each host already runs. Three
services on `116.203.221.42` were reachable from the internet because nobody
checked; do not add a fourth.

### `payTo` must be its own address

Do **not** point it at the wPCN inventory wallet. Revenue and float sharing one
balance means you cannot tell what you have sold from what you have not issued.
A fresh address, in the custody scheme, recorded in the runbook.

---

## Using it from a project

Read **`INTEGRATION.md`**: it is the complete brief for a service. In short, all with
`Authorization: Bearer <this project's token>`:

```
POST /code          { "user_ref": "<your user id>" }                  the customer's code, for the payment page
POST /verify        { "txhash": "0x…", "user_ref": "<your user id>", "require_code": true }
POST /look          { "txhash": "0x…", "user_ref": "<your user id>" }  what is in it; claims nothing
GET  /claims?user_ref=<your user id>                                   what was banked for one customer
GET  /health                                                           no token: is it up, how many nodes can be used
```

| HTTP | `state` | what the project should do |
|---|---|---|
| 200 | `credited` | credit `usd_total`; the row is now banked to you |
| 200 | `already_claimed` | credit **nothing**; check `yours` to see if it was you |
| 200 | `pending` | not visible yet — tell the customer to wait, retry later |
| 200 | `confirming` | seen, too shallow — show `confirmations/required` |
| 200 | `no_payment` | the hash is real but paid us nothing |
| 200 | `wrong_code` | it paid us, but not with this customer's code; nothing was claimed — a person has to look |
| 200 | `wrong_payer` | it did not come from the `expected_payer` you named; nothing was claimed |
| 200 | `reverted` | the transaction failed on chain |
| 200 | `reorged` | the block is no longer canonical — do not credit |
| 400 | `bad_request` | malformed hash |
| 401 | — | bad or missing bearer token |
| **503** | `unreadable` | **we could not look. Resolve nothing. Retry.** |

`503` is the one that matters. It is not a failure to display to a customer as
"payment not found" — it means the question is unanswered, and the only correct
response is to ask again.

Use one of the two clients in `clients/` and do not write the call yourself. They
exist so that every service has the same idea of what a failure means: there is no
`?? 0`, no `@` and no cast of a failed call into a number in them, because each of
those turns "unknown" into an answer.

---

## The bonus is ZERO, and the story of why is worth keeping

`bonusPercent` is **0**. One wPCN credits exactly what one PCN credits, at
`price.pc.am/credit-rate`, because that is what wPCN *is*: a 1:1 claim on PCN in
a public reserve, redeemable 1:1. An asset whose entire proposition is parity
should not be credited at anything other than parity.

**It was 10 until 2026-09-11, and the reasoning was sound while it lasted.** The
flow was one-directional — wrap PCN, sell it on PancakeSwap, and
`pcoin-wpcn-keeper` buys it back out of a small float to defend the peg. A
discount for paying in wPCN was meant to reverse the arrow: to pay a PCoin
service at the best rate you would have to **buy wPCN on PancakeSwap**, which is
a buy the pool has never seen, from someone who is not us.

**It never worked, because our own wrap desk undercut it.** The desk sells wPCN
for a 5% fee, so nobody ever had to buy anything: wrap PCN you already hold, pay
with the wPCN, collect a bonus worth more than the fee. Measured on the day it
was removed, that round trip paid **+9.50%** — and it created exactly zero
demand, because no purchase took place. A demand lever that can be satisfied by
your own machinery is not a lever.

The lesson generalises: **before pricing an incentive, check every route to the
thing you are incentivising, including your own.** If wPCN needs demand, it
needs something that cannot be arbitraged from inside the estate.

---

## What this does not do

* **No per-customer addresses.** See the top of this file.
* **No auto-reversal on reorg.** It refuses to credit a non-canonical block and
  says so. Unwinding something already credited is a human decision.
* **No user balances.** Each project keeps its own. This service owns only the
  claim ledger, which is what stops two projects banking one payment.
* **No key, no custody, no outbound transaction.** Ever.

---

## What the rollout taught — September 2026

A service proves its token works with `GET /claims?user_ref=…`: a good one is
answered `{"ok":true,"project":"<name>","claims":[]}`, a wrong one with 401. That
401 is what makes *accepted* distinguishable from merely *reachable*, and it is the
check to run before believing any report — including one from the project itself.

### Two things worth carrying forward

**Every one of these rails shipped a `claims()` that could never work**, because
they all vendored the same broken client (fixed in `891bac4`: the PHP copy set
`CURLOPT_POSTFIELDS` unconditionally, which switches curl to POST even when the
body is null and which `CURLOPT_POST => false` does not undo; both copies then
demanded a `state` field that a `/claims` reply does not carry). One mistake,
copied six times — the same shape as the `blocks_unwound` gate that stopped
every PCN rail for three and a half days. **A shared client is a shared bug, and
vendoring means upstream fixes do not reach you either.** The projects that
handled this best added an assertion against *what their copy actually puts on
the wire* — one stood up a loopback HTTP server and checked the request line —
and then proved it fires by restoring the old client and watching it go red.

**It failed safe, which is why nobody saw it.** A broken `claims()` refuses
rather than double-credits, so the rails looked quiet instead of wrong. It would
have surfaced at the worst moment: the heal path that returns a customer's money
after a lost write could never heal, and the token-install probe would have
rejected a perfectly valid token while blaming the token.
