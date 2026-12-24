# PCoin Engineering Invariants

Public reference for the operational and safety invariants cited in comments across
this repository. Every rule below exists because breaking it caused a real failure
or an incorrect alert in production.

## 1. Unknown is not zero

A failed RPC, unreadable file, timeout, or missing field resolves **nothing**.
Never coerce an unanswered question into `0`, `false`, `[]`, or `"ok"`.
Model `unknown` as its own state and refuse or report unknown explicitly.

## 2. Defaults must be unknown-shaped, not answer-shaped

Uninitialized variables, fallback values, and missing config keys must look
clearly unset (`null`, `None`, empty) rather than resembling a valid zero,
`false`, or passing state.

## 3. A lost response is not a failure

On any transport that can drop a response (RPC broadcast, HTTP POST, Telegram API,
remote command), a timeout or network error does not prove the action did not happen.
Compute deterministic identifiers (such as txids) or idempotency keys before sending,
and verify state on the target instead of retrying blind.

## 4. A check that only prints is not a check

Preflight and build checks must **fail** (exit non-zero or refuse to ship) rather
than printing a warning that nobody reads.

## 5. Manual runs must match systemd runs

Any script invoked by a systemd timer or service must read the same defaults and
configuration files when run by hand as when started by systemd. Do not rely solely
on `Environment=` / `EnvironmentFile=` in the unit file for critical guards.

## 6. Never broadcast through a spending wallet

Public explorers, broadcast relays, and read-only services must point at a node
running with `-disablewallet`, never at a node with loaded spending keys.

## 7. Deposit accounting keys on `(txid, address)`

Per-user payment rails and deposit watchers key incoming credits on `(txid, address)`
rather than `(txid, vout)` or `txid` alone, so a single transaction paying multiple
deposit addresses never collides or silently drops a credit.

## 8. Chain rules and reorgs

- Legacy difficulty retarget arithmetic (blocks 2016..2799) is part of consensus;
  see `PCOIN.md`.
- Block timestamps are not strictly monotonic in height.
- Short reorgs happen routinely on a live PoW chain; indexers, pools, and payout
  tracks must unwind and verify confirmations rather than assuming tip finality.
- Solo mining must not start while a node is behind the network tip.
- Public figures and banners are promises: compute from live data or verify before publishing.
