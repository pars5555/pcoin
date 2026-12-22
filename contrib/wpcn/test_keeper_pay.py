"""State-machine tests for pcoin-keeper-pay against a fake chain.

    /opt/wpcn/.venv/bin/python contrib/wpcn/test_keeper_pay.py [path/to/pcoin-keeper-pay]

Needs web3 importable (for its address helpers and TransactionNotFound); touches
no network and no real key. The property under test is the one that matters:
one key can never produce two payments, whatever fails and wherever.
"""
import importlib.machinery
import importlib.util
import io
import json
import os
import sys
import tempfile
from contextlib import redirect_stdout, redirect_stderr

HERE = os.path.dirname(os.path.abspath(__file__))
TMP = tempfile.mkdtemp()
os.environ["KEEPER_PAY_LEDGER"] = os.path.join(TMP, "ledger.json")
os.environ["PCOIN_NOTIFY"] = "/nonexistent"
os.environ["KEEPER_PAY_RECEIPT_WAIT"] = "0"
os.environ["KEEPER_PAY_KEY_WAIT"] = "0"
os.environ["KEEPER_KEY_LOCK"] = os.path.join(TMP, "key.lock")
os.environ["WPCN_DIR"] = HERE

TOOL = sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, "pcoin-keeper-pay")
spec = importlib.util.spec_from_loader("kp", importlib.machinery.SourceFileLoader("kp", TOOL))
kp = importlib.util.module_from_spec(spec)
spec.loader.exec_module(kp)
kp.time.sleep = lambda s: None
from web3.exceptions import TransactionNotFound, Web3RPCError  # noqa: E402

KEEPER = "0x477C9793C0d69283d703010500C86f7335B27521"
DEST = "0x5525B6DC7ed19eC5311A65dd95A9cd0d7a978f50"
E18 = 10 ** 18


class Signed:
    def __init__(self, n):
        self.hash = bytes([n % 256]) * 32
        self.raw_transaction = b"RAW" + bytes([n % 256])


class Chain:
    """Just enough of web3 for the tool. Every broadcast is counted."""
    def __init__(self, usdt=100 * E18, bnb=E18):
        self.usdt, self.bnb = usdt, bnb
        self.witness = [self]      # the independent endpoints that answer
        self.latest = 7            # mined nonce count
        self.mempool = {}          # hash -> (nonce, units, to)
        self.receipts = {}
        self.broadcasts = []       # every send_raw_transaction call
        self.refuse_next = None
        self.signs = 0
        self.eth = self
        self.gas_price = 10 ** 9

    # eth
    def get_transaction_receipt(self, h):
        h = h if isinstance(h, str) else "0x" + h.hex()
        if h in self.receipts:
            return self.receipts[h]
        raise TransactionNotFound(h)

    def get_transaction(self, h):
        if h in self.mempool:
            return {"hash": h}
        raise TransactionNotFound(h)

    def get_transaction_count(self, addr, tag):
        n = self.latest
        while tag == "pending" and any(t["nonce"] == n for t in self.mempool.values()):
            n += 1
        return n

    def send_raw_transaction(self, raw):
        self.broadcasts.append(bytes(raw))
        if self.refuse_next:                    # a node read it and said no
            e, self.refuse_next = self.refuse_next, None
            raise Web3RPCError(e)
        tx = self.by_raw[bytes(raw)]
        if tx["nonce"] < self.latest:
            raise Web3RPCError("nonce too low: next nonce %d, tx nonce %d" % (self.latest, tx["nonce"]))
        if tx["hash"] in self.mempool:
            raise Web3RPCError("already known")
        # A dearer transaction at the same nonce takes the place of the old one.
        for h in [h for h, t in self.mempool.items() if t["nonce"] == tx["nonce"]]:
            if tx["price"] < self.mempool[h]["price"] * 1.1:
                raise Web3RPCError("replacement transaction underpriced")
            del self.mempool[h]
        self.mempool[tx["hash"]] = tx
        if self.lose_reply:                     # taken, but the answer never arrives
            self.lose_reply = False
            raise ConnectionError("connection reset by peer")
        return tx["hash"]

    lose_reply = False

    def mine_all(self):
        """Everything the network was ever given gets its chance, in nonce order."""
        for h in sorted(self.mempool, key=lambda h: self.mempool[h]["nonce"]):
            if h in self.mempool and self.mempool[h]["nonce"] == self.latest:
                self.mine(h)

    def estimate_gas(self, tx):
        return 50000

    def get_balance(self, addr):
        return self.bnb

    # mining
    def mine(self, h, status=1, units=None, to=DEST, frm=KEEPER):
        tx = self.mempool.pop(h)
        self.latest += 1
        for o in [o for o, t in self.mempool.items() if t["nonce"] == tx["nonce"]]:
            del self.mempool[o]             # one nonce, one transaction
        units = tx["units"] if units is None else units
        self.receipts[h] = {"status": status, "blockNumber": 100 + self.latest, "logs": [] if status != 1 else [{
            "address": kp.USDT, "topics": [kp.TRANSFER_TOPIC, "0x" + frm.lower()[2:].rjust(64, "0"),
                                           "0x" + to.lower()[2:].rjust(64, "0")],
            "data": hex(units)}]}
        if status == 1:
            self.usdt -= units


class Acct:
    def __init__(self, chain):
        self.address, self.c = KEEPER, chain

    def sign_transaction(self, tx):
        self.c.signs += 1
        s = Signed(tx["nonce"] * 7 + self.c.signs)
        h = "0x" + s.hash.hex()
        self.c.by_raw = getattr(self.c, "by_raw", {})
        self.c.by_raw[bytes(s.raw_transaction)] = {"hash": h, "nonce": tx["nonce"], "units": tx["units"],
                                                   "price": tx["gasPrice"]}
        return s


class Usdt:
    def __init__(self, chain):
        c = chain

        class F:
            def balanceOf(self, a):
                return type("C", (), {"call": lambda s: c.usdt})()

            def transfer(self, to, units):
                return type("T", (), {"build_transaction": lambda s, d: {"from": d["from"], "units": units, "to": to}})()
        self.functions = F()


def run(chain, *argv, busy=None, floor=5.0):
    kp.connect = lambda: (chain, Acct(chain), Usdt(chain))
    kp.keeper_busy = lambda: busy
    kp.min_usdt_floor = lambda: floor
    if hasattr(kp, "bsctx"):
        kp.bsctx.witnesses = lambda: list(chain.witness)
    out, err = io.StringIO(), io.StringIO()
    code = 0
    with redirect_stdout(out), redirect_stderr(err):
        try:
            kp.send(*argv)
        except SystemExit as e:
            code = e.code
    line = out.getvalue().strip().splitlines()[-1]
    return code, json.loads(line)


fails = 0


def check(label, cond, extra=""):
    global fails
    fails += not cond
    print("%s  %s %s" % ("ok  " if cond else "FAIL", label, extra))


def fresh():
    for p in (os.environ["KEEPER_PAY_LEDGER"], os.environ["KEEPER_PAY_LEDGER"] + ".lock"):
        if os.path.exists(p):
            os.remove(p)


def ledger():
    return json.load(open(os.environ["KEEPER_PAY_LEDGER"]))["payouts"]


# 1. the happy path: signed and RECORDED before the broadcast, then confirmed
fresh(); c = Chain()
orig_send = c.send_raw_transaction
seen_before = {}
def spy(raw):
    seen_before["rec"] = ledger().get("k1")
    return orig_send(raw)
c.send_raw_transaction = spy
code, r = run(c, "k1", DEST, "50000000", "wd#1", False)   # receipt wait 0 -> unknown until mined
check("the record exists, state 'signed', BEFORE the broadcast", (seen_before.get("rec") or {}).get("state") == "signed")
check("no receipt yet -> UNKNOWN (exit 3), never 'refused'", code == 3 and r["state"] == "unknown", str(r))
h = r["txid"]
c.mine(h)
code, r = run(c, "k1", DEST, "50000000", "wd#1", False)
check("pressing again after it mined: paid, SAME hash, no new signature", code == 0 and r["txid"] == h and c.signs == 1, str(r))
code, r = run(c, "k1", DEST, "50000000", "wd#1", False)
check("and again: 'already', still one signature, one broadcast", code == 0 and r["state"] == "already" and c.signs == 1 and len(c.broadcasts) == 1, str(r))
check("50 USDT left the keeper exactly once", c.usdt == 50 * E18)

# 2. the node took it but the reply was lost: UNKNOWN, and the retry re-sends the IDENTICAL bytes
fresh(); c = Chain()
c.lose_reply = True
code, r = run(c, "k2", DEST, "20000000", "", False)
check("reply lost -> UNKNOWN, record kept as signed", code == 3 and ledger()["k2"]["state"] == "signed", str(r))
code, r = run(c, "k2", DEST, "20000000", "", False)
check("retry: identical raw bytes re-broadcast, NO second signature", c.signs == 1 and c.broadcasts[-1] == c.broadcasts[0], str(len(c.broadcasts)))
c.mine(r["txid"])
code, r = run(c, "k2", DEST, "20000000", "", False)
check("then it settles as paid, once", code == 0 and c.usdt == 80 * E18 and c.signs == 1, str(r))

# 2b. THE DOUBLE PAYMENT THIS FILE EXISTS FOR. web3 re-sends by itself when a reply is lost; the
# second copy is answered "already known", and the node asked afterwards has never heard of it.
fresh(); c = Chain()
def resend(raw):                      # the first copy is taken, the second one is "already known"
    Chain.send_raw_transaction(c, raw)
    return Chain.send_raw_transaction(c, raw)
c.send_raw_transaction = resend
c.get_transaction = lambda h: (_ for _ in ()).throw(TransactionNotFound(h))   # another node answers
code, r = run(c, "k2b", DEST, "20000000", "", False)
check("'already known' is an acceptance, never 'nothing was sent'", code == 3 and r["state"] == "unknown", str(r))
del c.send_raw_transaction
run(c, "k2b", DEST, "20000000", "", False)
c.mine_all()
code, r = run(c, "k2b", DEST, "20000000", "", False)
c.mine_all()
check("however it is retried, 20 USDT leaves the keeper ONCE", c.usdt == 80 * E18, "left: %d" % ((100 * E18 - c.usdt) // E18))

# 2c. an earlier copy may be out there, and now a node refuses: that is not "nothing was sent"
fresh(); c = Chain()
c.lose_reply = True
code, r = run(c, "k2c", DEST, "20000000", "", False)
c.refuse_next = "transaction underpriced: gas tip cap 1"
code, r = run(c, "k2c", DEST, "20000000", "", False)
check("refused while an earlier copy may still mine -> UNKNOWN", code == 3 and r["state"] == "unknown", str(r))
code, r = run(c, "k2c", DEST, "20000000", "", False)
rec = ledger()["k2c"]
check("the next press signs again at the SAME nonce", c.signs == 2 and rec["nonce"] == 7 and len(rec.get("earlier") or []) == 1, str(rec.get("nonce")))
c.mine_all()
code, r = run(c, "k2c", DEST, "20000000", "", False)
check("...and one of the two is paid, once", code == 0 and c.usdt == 80 * E18, str(r))

# 2d. it sat unmined for too long: replaced at the same nonce; if the OLD one mines after all, that is the payment
fresh(); c = Chain()
code, r = run(c, "k2d", DEST, "20000000", "", False)
first = r["txid"]; old_tx = dict(c.mempool[first])
led = json.load(open(os.environ["KEEPER_PAY_LEDGER"])); led["payouts"]["k2d"]["signed_at"] = 1000; led["payouts"]["k2d"]["created"] = 1000
json.dump(led, open(os.environ["KEEPER_PAY_LEDGER"], "w"))
code, r = run(c, "k2d", DEST, "20000000", "", False)
check("stuck for long: signed again, same nonce, dearer", c.signs == 2 and ledger()["k2d"]["nonce"] == 7
      and ledger()["k2d"]["gas_price"] > 10 ** 9, str(ledger()["k2d"].get("gas_price")))
c.mempool = {first: old_tx}; c.mine(first)
code, r = run(c, "k2d", DEST, "20000000", "", False)
check("the earlier signature mined instead -> paid with THAT hash, once", code == 0 and r["txid"] == first and c.usdt == 80 * E18, str(r))

# 3. the node REFUSED it on the first attempt: nothing sent; the retry signs again at the same nonce
fresh(); c = Chain()
c.refuse_next = "insufficient funds for gas"
code, r = run(c, "k3", DEST, "20000000", "", False)
check("node refusal, first copy ever -> REFUSED, nothing sent", code == 2 and r["state"] == "refused" and not c.mempool, str(r))
code, r = run(c, "k3", DEST, "20000000", "", False)
check("retry after a refusal: a new signature at the SAME nonce", c.signs == 2 and ledger()["k3"]["nonce"] == 7, str(r))
c.mine_all()
code, r = run(c, "k3", DEST, "20000000", "", False)
check("...paid once", code == 0 and c.usdt == 80 * E18, str(r))
fresh(); c = Chain(usdt=1000 * E18)
c.refuse_next = "insufficient funds for gas"
run(c, "k3b", DEST, "300000000", "", False)
code, r = run(c, "k3c", DEST, "300000000", "", False)
check("a refused payment does not use up the daily ceiling", code == 3 and r["state"] == "unknown", str(r))

# 4. a DEAD nonce: another transaction took the slot, ours can never mine
fresh(); c = Chain()
code, r = run(c, "k4", DEST, "20000000", "", False)
dead_hash = r["txid"]
c.mempool.pop(dead_hash)          # dropped from the mempool...
c.latest += 1                     # ...and its nonce consumed by another tx
code, r = run(c, "k4", DEST, "20000000", "", False)
check("dead nonce -> a new one signed with a NEW hash and nonce, the old one kept as evidence",
      ledger()["k4"]["hash"] != dead_hash and c.signs == 2 and ledger()["k4"]["nonce"] == 8
      and dead_hash in json.dumps(ledger()["k4"].get("dead", [])), str(r))
# 4b. ...but only when a second endpoint agrees. One endpoint's "not found" is not proof.
for label, wit in (("no second endpoint answers", []), ("the second endpoint is behind", "behind")):
    fresh(); c = Chain()
    code, r = run(c, "k4b", DEST, "20000000", "", False)
    c.mempool.pop(r["txid"]); c.latest += 1
    c.witness = [] if wit == [] else [Chain()]
    code, r = run(c, "k4b", DEST, "20000000", "", False)
    check("nonce used, %s -> UNKNOWN, nothing signed" % label, code == 3 and c.signs == 1, str(r))
# 4c. the second endpoint HAS the receipt our own node is missing: that is a payment
fresh(); c = Chain()
code, r = run(c, "k4c", DEST, "20000000", "", False)
c.mine(r["txid"]); other = Chain(); other.latest, other.receipts = c.latest, dict(c.receipts); c.receipts = {}
c.witness = [other]
code, r = run(c, "k4c", DEST, "20000000", "", False)
check("receipt only on the second endpoint -> never signed again", c.signs == 1 and c.usdt == 80 * E18, str(r))

# 5. a still-pending transaction is NEVER replaced by a new one
fresh(); c = Chain()
code, r = run(c, "k5", DEST, "20000000", "", False)
for _ in range(3):
    run(c, "k5", DEST, "20000000", "", False)
check("pending: three more presses, still ONE signature", c.signs == 1, str(c.signs))

# 6. reverted: no USDT moved, retry signs fresh
fresh(); c = Chain()
code, r = run(c, "k6", DEST, "20000000", "", False)
c.mine(r["txid"], status=0)
code, r = run(c, "k6", DEST, "20000000", "", False)
check("reverted -> REFUSED with the reason, state 'reverted'", code == 2 and "REVERTED" in r["message"], str(r))
code, r = run(c, "k6", DEST, "20000000", "", False)
check("after a revert a press signs a new transaction", c.signs == 2)

# 7. mined but the Transfer is wrong -> unknown, never 'paid'
fresh(); c = Chain()
code, r = run(c, "k7", DEST, "20000000", "", False)
c.mine(r["txid"], units=19 * E18)
code, r = run(c, "k7", DEST, "20000000", "", False)
check("wrong amount in the log -> UNKNOWN, 'mined_unverified'", code == 3 and ledger()["k7"]["state"] == "mined_unverified", str(r))
code, r = run(c, "k7", DEST, "20000000", "", False)
check("...and it stays refused to act, no new signature", code == 3 and c.signs == 1)

# 8. refusals: nothing signed, nothing broadcast
fresh(); c = Chain(usdt=24 * E18)
code, r = run(c, "k8", DEST, "20000000", "", False, floor=5.0)
check("would cross the keeper's 5 USDT floor -> REFUSED, nothing signed", code == 2 and "floor" in r["message"] and c.signs == 0, str(r))
c = Chain()
if hasattr(kp, "bsctx"):
    held = kp.bsctx.key_lock()
    code, r = run(c, "k9", DEST, "20000000", "", False)
    check("another tool is signing -> REFUSED, nothing signed", code == 2 and c.signs == 0, str(r))
    held.close()
    fresh(); c = Chain(); c.lose_reply = True
    run(c, "k9b", DEST, "20000000", "", False)
    held = kp.bsctx.key_lock()
    code, r = run(c, "k9b", DEST, "20000000", "", False)
    check("...and with an unfinished payment the answer is UNKNOWN, not 'nothing was sent'", code == 3, str(r))
    held.close()
    fresh(); c = Chain()
code, r = run(c, "k10", DEST, "600000000", "", False)
check("above the per-payout ceiling -> REFUSED", code == 2 and c.signs == 0, str(r))
code, r = run(c, "k11", "0xnot-an-address", "1000000", "", False)
check("bad address -> REFUSED", code == 2 and c.signs == 0, str(r))
fresh(); c = Chain(usdt=1000 * E18)
code, r = run(c, "k12", DEST, "300000000", "", False)
c.mine(r["txid"])
code, r = run(c, "k13", DEST, "300000000", "", False)
check("daily ceiling counts today's payouts -> second 300 REFUSED", code == 2 and "daily" in r["message"], str(r))
code, r = run(c, "k12", DEST, "299000000", "", False)
check("a key reused with a different amount -> REFUSED", code == 2 and "already used" in r["message"], str(r))
code, r = run(c, "k12", "0x0db1025b5b3300bF0bf8C38a40EC8ddbDA6302d2", "300000000", "", False)
check("a key reused with a different address -> REFUSED", code == 2 and "already used" in r["message"], str(r))

# 9. dry run signs nothing and writes nothing
fresh(); c = Chain()
code, r = run(c, "k14", DEST, "20000000", "", True)
check("dry run: exit 0, no signature, no ledger entry", code == 0 and c.signs == 0 and not ledger(), str(r))

# 10. a damaged ledger is an error, never an empty ledger
with open(os.environ["KEEPER_PAY_LEDGER"], "w") as fh:
    fh.write("{not json")
c = Chain()
code, r = run(c, "k15", DEST, "20000000", "", False)
check("unparseable ledger -> REFUSED, nothing signed", code == 2 and c.signs == 0, str(r))

# 11. a ledger that has disappeared is not an empty ledger either
fresh(); c = Chain()
code, r = run(c, "k16", DEST, "20000000", "", False)
c.mine(r["txid"])
os.remove(os.environ["KEEPER_PAY_LEDGER"])
c = Chain()
code, r = run(c, "k16", DEST, "20000000", "", False)
check("the ledger is gone -> REFUSED, nothing signed, no new ledger in its place",
      code == 2 and c.signs == 0 and not os.path.exists(os.environ["KEEPER_PAY_LEDGER"]), str(r))

print("\n%d failure(s)" % fails)
sys.exit(1 if fails else 0)
