#!/usr/bin/env python3
"""Paying once from the keeper's wallet. Shared by every tool that signs with it.

Three tools sign with the same key on BNB Smart Chain:

    pcoin-wpcn-keeper               swaps on the wPCN/USDT pool
    pcoin-wrapdesk-watch --send     pays a wrap in wPCN
    pcoin-keeper-pay --send         pays an exchange withdrawal in USDT

They have to agree on two things, and until 2026-12-22 each had its own answer.

1. IS SOMEBODY ELSE SIGNING RIGHT NOW? -- key_lock(). Two signers reading the
   next nonce at the same moment pick the same one, and one of the two payments
   silently replaces the other.

2. WHAT BECAME OF THAT TRANSACTION? -- fate(). Signing a second transaction for
   a payment is only safe when the first can no longer mine, and "the node said
   no" does not prove that:

     * web3 RE-SENDS eth_sendRawTransaction by itself when a reply is lost. The
       second copy is answered "already known", which is an acceptance that
       looks like a refusal.
     * the public endpoint is many nodes behind one name. The node asked "do
       you have it?" need not be the node that took it.

   pcoin-keeper-pay used to combine the two: refusal + "never heard of it" was
   recorded as `rejected`, and the next press signed a new transaction at a NEW
   nonce. With the first one waiting in another node's pool, both would mine.

THE RULE HERE IS THE NONCE. Two transactions with one nonce cannot both mine. So
while the nonce of a payment is still free, a retry re-sends the same bytes, or
signs again AT THE SAME NONCE; a new nonce is taken only when the old one has
provably gone to a different transaction, and that needs a second, independent
endpoint to agree.
"""
import os
import time

KEY_LOCK = os.environ.get("KEEPER_KEY_LOCK", "/var/lib/pcoin-wrapdesk/keeper-key.lock")

# Independent of the deploy RPC. "It was never mined" is only believed when one
# of these says so too, and is itself caught up past the nonce in question.
WITNESS_RPCS = [u.strip() for u in os.environ.get(
    "BSC_WITNESS_RPCS",
    "https://bsc-rpc.publicnode.com,https://bsc.drpc.org").split(",") if u.strip()]

# A payment still unmined after this long was dropped or priced too low: sign it
# again at the same nonce, dearer.
RESIGN_AFTER = int(os.environ.get("BSC_RESIGN_AFTER", "600"))
PRICE_BUMP = 1.15           # nodes want at least 10% more to replace a transaction


class KeyBusy(Exception):
    """Another tool is signing with the keeper's key."""


class Refused(Exception):
    """A node read the transaction and said no.

    `nothing_out` is True when no copy of this payment had ever left this machine
    before, so "nothing was sent" is a fact and not a guess.
    """
    def __init__(self, message, nothing_out):
        super().__init__(message)
        self.nothing_out = nothing_out


class Unknown(Exception):
    """It may have been accepted. Never sign a new payment on this answer."""


# ---- one signer at a time ----------------------------------------------------

def key_lock(wait=0.0):
    """Take the keeper's key. Keep the returned handle: closing it lets go.

    KeyBusy when somebody else still holds it after `wait` seconds. A lock file
    that cannot be opened raises OSError -- not being able to tell is not the
    same as nobody signing.
    """
    import fcntl
    fh = open(KEY_LOCK, "a")
    end = time.time() + wait
    while True:
        try:
            fcntl.flock(fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return fh
        except BlockingIOError:
            if time.time() >= end:
                fh.close()
                raise KeyBusy("another payment is being signed with the keeper's key")
            time.sleep(0.5)


# ---- one payment, however many times it is retried -----------------------------
#
# A payment's record is a plain dict the caller stores in its own ledger:
#
#   hash, raw, nonce, gas_price, signed_at   the current signature
#   earlier   signatures it replaced AT THE SAME NONCE; any of them may still mine
#   dead      signatures whose nonce went to something else, or that reverted
#   out       True once a copy may have left this machine
#   refused   the last refusal, if the last attempt was refused

def _hex(x):
    s = x.hex() if hasattr(x, "hex") else str(x)
    return s if s.startswith("0x") else "0x" + s


def hashes(rec):
    return [rec["hash"]] + [e["hash"] for e in rec.get("earlier") or []]


def sign(acct, tx, rec):
    """Sign `tx` into `rec`, keeping whatever signature it replaces.

    The caller saves its ledger between this and push(): a payment that is on its
    way and written down nowhere is the one that gets paid twice.
    """
    signed = acct.sign_transaction(tx)
    h = _hex(signed.hash)
    if rec.get("hash") and rec["hash"] != h:
        rec.setdefault("earlier", []).append(
            {"hash": rec["hash"], "raw": rec.get("raw"), "gas_price": rec.get("gas_price")})
    rec.update(hash=h, raw="0x" + bytes(signed.raw_transaction).hex(), nonce=int(tx["nonce"]),
               gas_price=int(tx["gasPrice"]), signed_at=int(time.time()))
    rec.pop("refused", None)
    return h


def retire(rec):
    """These signatures are finished (nonce gone, or reverted). Keep the evidence,
    and clear the way for a payment at a new nonce."""
    if rec.get("hash"):
        rec.setdefault("dead", []).append(
            {"nonce": rec.get("nonce"), "hashes": hashes(rec), "at": int(time.time())})
    for k in ("hash", "raw", "nonce", "gas_price", "signed_at", "earlier", "out", "refused"):
        rec.pop(k, None)


def needs_new_signature(rec):
    """True when sending the same bytes again would not help: they were refused,
    or they have sat unmined for too long. Only ask while fate() is "pending"."""
    signed_at = int(rec.get("signed_at") or rec.get("created") or 0)
    return bool(rec.get("refused")) or not rec.get("raw") or time.time() - signed_at > RESIGN_AFTER


def dearer(rec, gas_price):
    """The price a replacement has to offer to be taken instead of rec's current one."""
    old = int(rec.get("gas_price") or 0)
    if not old:                         # not recorded: assume it was today's price
        old = int(gas_price)
    return max(int(gas_price), int(old * PRICE_BUMP) + 1)


_KNOWN = ("already known", "known transaction", "already_exists", "alreadyknown", "already imported")


def push(w3, rec, save):
    """Broadcast rec's current bytes. Returns once a node has them.

    Raises Refused or Unknown. `save` stores the caller's ledger and is called
    BEFORE anything leaves this machine, so a crash in between reads as "may have
    been sent" and never as "was not sent".
    """
    from web3.exceptions import Web3RPCError
    first = not rec.get("out")
    rec["out"] = True
    save()
    prov = getattr(w3, "provider", None)
    # No silent re-send: a lost reply has to look like a lost reply.
    had = getattr(prov, "exception_retry_configuration", None)
    try:
        if prov is not None:
            prov.exception_retry_configuration = None
        w3.eth.send_raw_transaction(bytes.fromhex(rec["raw"][2:]))
    except Web3RPCError as e:
        said = str(e)
        low = said.lower()
        if any(k in low for k in _KNOWN):
            return
        if "replacement transaction underpriced" in low and rec.get("earlier"):
            return                              # our own earlier signature is still in the pool
        if "nonce too low" in low:
            raise Unknown("the nonce of this payment was just used; whether by this payment "
                          "or by another one will be clear in a minute")
        if first:
            rec["out"] = False
        rec["refused"] = said[:300]
        save()
        raise Refused(said[:300], nothing_out=first)
    except Exception as e:                                      # noqa: BLE001
        raise Unknown(f"the broadcast got no answer ({type(e).__name__}: {str(e)[:200]})")
    finally:
        if prov is not None:
            prov.exception_retry_configuration = had


def _receipt(conn, rec):
    """The receipt of whichever of rec's signatures mined, or None if this
    endpoint has none of them. Any other failure is raised, never read as None."""
    from web3.exceptions import TransactionNotFound
    for h in hashes(rec):
        try:
            r = conn.eth.get_transaction_receipt(h)
        except TransactionNotFound:
            continue
        if r is not None:
            if h != rec["hash"]:
                # An earlier signature won the nonce. It is the payment now.
                cur = {"hash": rec["hash"], "raw": rec.get("raw"), "gas_price": rec.get("gas_price")}
                rec["earlier"] = [e for e in rec["earlier"] if e["hash"] != h] + [cur]
                rec["hash"] = h
            return r
    return None


def wait_mined(w3, rec, seconds, every=3.0):
    """The receipt, or None if none of rec's signatures mined within `seconds`."""
    end = time.time() + seconds
    while True:
        try:
            r = _receipt(w3, rec)
            if r is not None:
                return r
        except Exception:                                       # noqa: BLE001
            pass                    # unreadable is not "not mined"; ask again
        if time.time() >= end:
            return None
        time.sleep(every)


def witnesses():
    """Connections to the independent endpoints that answer right now."""
    from web3 import Web3
    from web3.middleware import ExtraDataToPOAMiddleware
    out = []
    for url in WITNESS_RPCS:
        try:
            c = Web3(Web3.HTTPProvider(url, request_kwargs={"timeout": 15}))
            c.middleware_onion.inject(ExtraDataToPOAMiddleware, layer=0)
            if c.eth.chain_id == 56:
                out.append(c)
        except Exception:                                       # noqa: BLE001
            continue
    return out


def fate(w3, address, rec, rounds=4, pause=2.0):
    """What became of this payment? -> (state, detail)

      ("mined", receipt)   one of its signatures is in a block; rec["hash"] names it
      ("pending", None)    its nonce is still free. The same bytes, or a new
                           signature at the SAME nonce, cannot pay twice
      ("dead", None)       its nonce went to a different transaction, and an
                           independent endpoint agrees none of these ever mined
      ("unknown", why)     cannot tell. Do not sign anything new

    A node that is a block behind answers "pending", which is the safe mistake.
    """
    nonce = int(rec["nonce"])
    used_up, why = False, ""
    for i in range(rounds):
        if i:
            time.sleep(pause)
        try:
            r = _receipt(w3, rec)
            if r is not None:
                return "mined", r
            if w3.eth.get_transaction_count(address, "latest") <= nonce:
                return "pending", None
            used_up = True
        except Exception as e:                                  # noqa: BLE001
            why = f"BNB Smart Chain could not be read ({type(e).__name__}: {str(e)[:160]})"
    if not used_up:
        return "unknown", why or "no answer"
    agreed = 0
    for c in witnesses():
        try:
            if c.eth.get_transaction_count(address, "latest") <= nonce:
                continue            # behind: its "not found" proves nothing
            r = _receipt(c, rec)
        except Exception:                                       # noqa: BLE001
            continue
        if r is not None:
            return "mined", r
        agreed += 1
    if agreed:
        return "dead", None
    return "unknown", ("its nonce has been used, but no second endpoint could confirm that it was by a "
                       "different transaction")
