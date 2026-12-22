"""What pcoin-wpcn-keeper does with its money when something goes wrong.

    /opt/wpcn/.venv/bin/python contrib/wpcn/test_keeper_trade.py [path/to/pcoin-wpcn-keeper]

Runs the keeper's own main() with --live against a fake chain: no network, no real
key. test_keeper_anchor.py and test_keeper_decide.py cover WHAT it decides; this
covers what it writes down, and whether it can spend past its daily limit, trade
without knowing what it already spent, or stop without anybody hearing about it.

Linux only (the key lock is fcntl).
"""
import importlib.machinery
import importlib.util
import io
import json
import os
import stat
import sys
import tempfile
import types
from contextlib import redirect_stderr, redirect_stdout

HERE = os.path.dirname(os.path.abspath(__file__))
TMP = tempfile.mkdtemp()
STATE = os.path.join(TMP, "keeper.json")
SENT = os.path.join(TMP, "sent")
RC = os.path.join(TMP, "rc")
NOTIFY = os.path.join(TMP, "notify")
with open(NOTIFY, "w") as f:
    f.write("#!/bin/sh\nprintf '%%s\\n' \"$1\" >> %s\nexit $(cat %s)\n" % (SENT, RC))
os.chmod(NOTIFY, os.stat(NOTIFY).st_mode | stat.S_IXUSR)

for v in [v for v in os.environ if v.startswith("KEEPER_")]:
    del os.environ[v]
TUNING = os.path.join(TMP, "tuning.json")
os.environ.update(KEEPER_STATE=STATE, KEEPER_TUNING=TUNING, KEEPER_EFFECTIVE=os.path.join(TMP, "eff.json"),
                  KEEPER_CONF=os.path.join(TMP, "keeper.conf"), PCOIN_NOTIFY=NOTIFY,
                  KEEPER_KEY_LOCK=os.path.join(TMP, "key.lock"), WPCN_DIR=os.environ.get("TEST_WPCN_DIR", HERE))
# One full step uses up the whole daily limit, so a trade that was not counted
# shows up as a second trade.
json.dump({"anchor_index": True, "buy_floor_usd": 0.015, "target_discount_pct": 0, "dead_band": 0.03,
           "daily_usdt_cap": 10, "daily_wpcn_cap": 400, "max_usdt_per_run": 10, "max_wpcn_per_run": 400,
           "min_wpcn": 1500, "min_usdt": 5, "buy": True, "sell": True}, open(TUNING, "w"))
open(os.environ["KEEPER_CONF"], "w").write("KEEPER_PRIVATE_KEY=not-a-real-key\n")

from web3.exceptions import TimeExhausted, TransactionNotFound, Web3RPCError  # noqa: E402

E18 = 10 ** 18
PAIR, TOKEN = "0x" + "11" * 20, "0x" + "22" * 20
USDT, ROUTER = "0x" + "33" * 20, "0x" + "44" * 20
ME = "0x477C9793C0d69283d703010500C86f7335B27521"
PRICE = 0.0200


def call(v):
    return types.SimpleNamespace(call=lambda *a, **k: v)


class Chain:
    """Just enough of web3. `next` is what happens to the next swap."""
    chain_id, gas_price, provider = 56, 10 ** 9, None

    def __init__(self, price):
        self.w, self.u = 20000.0, 20000.0 * price
        self.usdt, self.wpcn = 100 * E18, 9000 * 10 ** 8
        self.latest, self.receipts, self.swaps, self.next, self.up = 7, {}, [], None, True
        self.eth = self
        self.account = types.SimpleNamespace(from_key=lambda k: self)
        self.address, self.by_raw, self.signs = ME, {}, 0

    # account
    def sign_transaction(self, tx):
        self.signs += 1
        h = bytes([self.signs]) * 32
        self.by_raw[b"RAW" + h] = dict(tx, hash="0x" + h.hex())
        return types.SimpleNamespace(hash=h, raw_transaction=b"RAW" + h)

    # node
    def get_transaction_count(self, a, tag="latest"):
        return self.latest

    def estimate_gas(self, tx):
        return 100000

    def send_raw_transaction(self, raw):
        tx = self.by_raw[bytes(raw)]
        what, self.next = (self.next, None) if tx["kind"] == "swap" else (None, self.next)
        if what and what.startswith("refuse:"):
            raise Web3RPCError(what[7:])
        assert tx["nonce"] == self.latest
        if tx["kind"] == "swap":
            self.swaps.append(tx)
        if what != "stuck":
            self.latest += 1
            ok = what != "revert"
            self.receipts[tx["hash"]] = r = Receipt(status=int(ok), blockNumber=1000 + self.latest, gasUsed=90000)
            if tx["kind"] == "swap" and ok:
                self.trade(tx)
            assert r
        if what == "lost":
            raise ConnectionError("connection reset by peer")
        return bytes.fromhex(tx["hash"][2:])

    def trade(self, tx):
        if tx["buy"]:
            x = tx["amt"] / E18
            out = x * .9975 * self.w / (self.u + x * .9975)
            self.u, self.w, self.usdt, self.wpcn = self.u + x, self.w - out, self.usdt - tx["amt"], self.wpcn + int(out * 1e8)
        else:
            x = tx["amt"] / 1e8
            out = x * .9975 * self.u / (self.w + x * .9975)
            self.w, self.u, self.wpcn, self.usdt = self.w + x, self.u - out, self.wpcn - tx["amt"], self.usdt + int(out * E18)

    def get_transaction_receipt(self, h):
        h = h if isinstance(h, str) else "0x" + bytes(h).hex()
        if h not in self.receipts:
            raise TransactionNotFound(h)
        return self.receipts[h]

    def wait_for_transaction_receipt(self, h, timeout=0):
        try:
            return self.get_transaction_receipt(h)
        except TransactionNotFound:
            raise TimeExhausted("not in the chain after %s seconds" % timeout)

    # contracts
    def contract(self, address, abi):
        c = self

        def build(**kw):
            return types.SimpleNamespace(build_transaction=lambda d: dict(d, gas=100000, **kw))
        if address.lower() == PAIR:
            f = types.SimpleNamespace(
                getReserves=lambda: call((int(c.w * 1e8), int(c.u * E18), 0)), token0=lambda: call(token_sum()))
        elif address.lower() == ROUTER:
            f = types.SimpleNamespace(swapExactTokensForTokens=lambda amt, low, path, to, end: build(
                kind="swap", amt=amt, buy=path[0].lower() == USDT))
        else:
            f = types.SimpleNamespace(
                balanceOf=lambda o: call(c.usdt if address.lower() == USDT else c.wpcn),
                allowance=lambda o, s: call(0), approve=lambda s, v: build(kind="approve"))
        return types.SimpleNamespace(functions=f)


class Receipt(dict):
    __getattr__ = dict.__getitem__


def token_sum():
    from web3 import Web3
    return Web3.to_checksum_address(TOKEN)


# deploy.py, with the real one's behaviour where the keeper depends on it.
def connect(cfg):
    if not CHAIN.up:
        sys.exit("cannot reach https://bsc-dataseed.example")
    return CHAIN, CHAIN


def send(w3, acct, tx, label):
    tx.setdefault("nonce", w3.eth.get_transaction_count(acct.address))
    tx.setdefault("gasPrice", w3.eth.gas_price)
    h = w3.eth.send_raw_transaction(acct.sign_transaction(tx).raw_transaction)
    r = w3.eth.wait_for_transaction_receipt(h, timeout=300)
    if r.status != 1:
        sys.exit("  %s: REVERTED in block %s -- stopping" % (label, r.blockNumber))
    return r


deploy = types.ModuleType("deploy")
deploy.load = lambda: {"PAIR": PAIR, "TOKEN": TOKEN}
deploy.connect, deploy.send, deploy.ROUTER, deploy.USDT, deploy.USDT_DECIMALS = connect, send, ROUTER, USDT, 18
sys.modules["deploy"] = deploy

TOOL = sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, "pcoin-wpcn-keeper")
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_loader("keeper", importlib.machinery.SourceFileLoader("keeper", TOOL))
k = importlib.util.module_from_spec(spec)
spec.loader.exec_module(k)
sys.path.insert(0, os.environ["WPCN_DIR"])
import bsctx  # noqa: E402


class Clock:
    """Waiting for a receipt that never comes must not take four real minutes."""
    now = 0.0

    def time(self):
        return self.now

    def sleep(self, s):
        Clock.now += s


bsctx.time = Clock()
k.posted_rate = lambda: (PRICE, {"anchor": "index", "anchor_usd": PRICE, "index": {"state": "held", "seq": 1}})


def run():
    """One timer run. -> (exit code, alerts sent, everything it printed)"""
    open(SENT, "w").close()
    out = io.StringIO()
    argv, sys.argv = sys.argv, ["pcoin-wpcn-keeper", "--live"]
    try:
        with redirect_stdout(out), redirect_stderr(out):
            try:
                code = k.main()
            except SystemExit as e:
                code = e.code if isinstance(e.code, int) else 1
            except Exception as e:                              # noqa: BLE001
                code = 1                    # what the interpreter does with it
                print("%s: %s" % (type(e).__name__, e))
    finally:
        sys.argv = argv
    return code, open(SENT).read().splitlines(), out.getvalue()


def fresh(price, rc=0):
    global CHAIN
    CHAIN = Chain(price)
    if os.path.exists(STATE):
        os.remove(STATE)
    open(RC, "w").write(str(rc))
    return CHAIN


def state():
    try:
        return json.load(open(STATE))
    except FileNotFoundError:
        return {"usdt_spent": None, "wpcn_spent": None, "trades": [], "nagged": {}}


def about(alerts, *words):
    return [a for a in alerts if any(w in a for w in words)]


fails = 0


def check(label, cond, extra=""):
    global fails
    fails += not cond
    print("%s  %s %s" % ("ok  " if cond else "FAIL", label, extra if not cond else ""))


HIGH, LOW = 0.0220, 0.0140          # above the index: it sells. Under the $0.015 floor: it buys

c = fresh(HIGH)
code, sent, out = run()
s = state()
check("a normal sale: one swap, counted, with its block", code == 0 and len(c.swaps) == 1
      and s["wpcn_spent"] == 400 and s["trades"][-1]["block"] == 1000 + c.latest and about(sent, "sold"), out)
code, sent, out = run()
check("the next run stops at the daily limit", code == 1 and len(c.swaps) == 1, out)

c = fresh(HIGH)
c.next = "lost"
run()
code, sent, out = run()
check("the reply was lost but the swap mined: it still counts, nothing is spent past the limit",
      len(c.swaps) == 1 and state()["wpcn_spent"] == 400, f"{len(c.swaps)} swaps, {state()['wpcn_spent']} counted")

c = fresh(HIGH)
c.next = "stuck"
code, first, out = run()
n = state()["wpcn_spent"]
check("no receipt: counted, marked unconfirmed, and said out loud",
      n == 400 and state()["trades"][-1].get("unconfirmed") and about(first, "not confirmed"), f"{n} {first}")
code, sent, out = run()
check("... and the next run does not trade past the limit", len(c.swaps) == 1, f"{len(c.swaps)} swaps")

c = fresh(HIGH)
c.next = "revert"
code, sent, out = run()
s = state()
check("a reverted swap is not counted, and is reported", s["wpcn_spent"] == 0 and s["trades"] == []
      and about(sent, "did not go through"), f"{s} {sent}")
code, sent, out = run()
check("... and the next run trades normally", code == 0 and state()["wpcn_spent"] == 400, out)

c = fresh(HIGH)
c.next = "refuse:insufficient funds for gas * price + value"
code, sent, out = run()
s = state()
check("a refused swap is not counted, and is reported", s["wpcn_spent"] == 0 and s["trades"] == []
      and about(sent, "did not go through"), f"{s} {sent}")

for name, text in (("half-written", '{"day": "2026-12-22", "usdt_sp'), ("empty", ""), ("a list", "[]"),
                   ("no amount", '{"day": "x", "wpcn_spent": null}'), ("negative", '{"wpcn_spent": -4000}')):
    c = fresh(HIGH)
    open(STATE, "w").write(text)
    code, sent, out = run()
    check("its own record is %s: no trade, file untouched, exit 3, alert" % name,
          not c.swaps and open(STATE).read() == text and code == 3 and about(sent, "record cannot be read"),
          f"{len(c.swaps)} swaps, exit {code}, {sent}")

import fcntl  # noqa: E402
c = fresh(HIGH)
held = open(os.environ["KEEPER_KEY_LOCK"], "a")
fcntl.flock(held, fcntl.LOCK_EX)
code, sent, out = run()
check("a payment is being signed with the same key: wait for the next run", code == 0 and not c.swaps, out)
held.close()
code, sent, out = run()
check("... which trades", code == 0 and len(c.swaps) == 1, out)

c = fresh(HIGH)
c.up = False
heard, codes = [], set()
for _ in range(25):
    code, sent, out = run()
    codes.add(code)
    heard += sent
check("BNB Smart Chain unreachable for 25 runs: said once, and not for the first hiccup",
      len(about(heard, "not been able to run")) == 1 and codes == {2}, f"{heard} {codes}")
c.up = True
code, sent, out = run()
check("... and a good run clears it", code == 0 and "failing" not in state(), out)

c = fresh(LOW)
k.MAX_USDT_PER_RUN = 2
heard = []
for _ in range(3):
    code, sent, out = run()
    heard += about(sent, "floor")
check("defending the floor over three trades is announced once", len(c.swaps) == 3 and len(heard) == 1,
      f"{len(c.swaps)} swaps, {len(heard)} alerts")
check("... and each buy was counted", abs(state()["usdt_spent"] - 6) < 1e-9, state()["usdt_spent"])

c = fresh(LOW, rc=1)
run()
open(RC, "w").write("0")
code, sent, out = run()
check("an alert Telegram refused is given again", len(about(sent, "floor")) == 1
      and "floor_defence" in state()["nagged"], f"{sent} {state()['nagged']}")
k.MAX_USDT_PER_RUN = 10

c = fresh(HIGH)
run()
s = state()
s["day"] = "2020-01-01"
json.dump(s, open(STATE, "w"))
code, sent, out = run()
s = state()
check("a new day starts a new limit and keeps the trades", len(c.swaps) == 2 and s["wpcn_spent"] == 400
      and len(s["trades"]) == 2, f"{len(c.swaps)} swaps, {s['wpcn_spent']}")

print("\n%d failed" % fails)
sys.exit(1 if fails else 0)
