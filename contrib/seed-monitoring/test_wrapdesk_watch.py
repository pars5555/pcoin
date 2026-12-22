"""pcoin-wrapdesk-watch against a fake chain: nobody is paid twice, and nothing
that is owed goes quiet.

    /opt/wpcn/.venv/bin/python contrib/seed-monitoring/test_wrapdesk_watch.py [path/to/script]

Needs web3 importable (address helpers and exception types). Touches no network,
no real key and no live ledger.
"""
import contextlib
import importlib.machinery
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.abspath(sys.argv[1]) if len(sys.argv) > 1 else os.path.join(HERE, "pcoin-wrapdesk-watch")
WPCN = os.environ.get("TEST_WPCN_DIR", os.path.join(HERE, "..", "wpcn"))
sys.path.insert(0, WPCN)
from web3.exceptions import TransactionNotFound, Web3RPCError  # noqa: E402

KEEPER = "0x477C9793C0d69283d703010500C86f7335B27521"
TOKEN = "0x1111111111111111111111111111111111111111"
CUST = "0x5525B6DC7ed19eC5311A65dd95A9cd0d7a978f50"
ADDR = "pc1qtestdepositaddress"
TX = "ab" * 32
TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"
E8 = 10 ** 8
fails = 0


def check(label, cond, extra=""):
    global fails
    fails += not cond
    print("%s  %s %s" % ("ok  " if cond else "FAIL", label, str(extra)[:230].replace("\n", " | ")))


def load(state=None, lock=True, **env):
    """A fresh copy of the script on its own ledger. state: dict, raw str, or None (no file)."""
    d = tempfile.mkdtemp()
    path = os.path.join(d, "state.json")
    if state is not None:
        with open(path, "w") as f:
            f.write(state if isinstance(state, str) else json.dumps(state))
    if lock:
        open(path + ".lock", "w").close()
    os.environ.update({"WRAPDESK_STATE": path, "WRAPDESK_REQUESTS": os.path.join(d, "requests.json"),
                       "PCOIN_NOTIFY": "/nonexistent", "WPCN_DIR": WPCN, "WRAP_OPENED_AT_HEIGHT": "100",
                       "WRAP_CLOSED_AT_HEIGHT": "0", "WRAP_TOTAL_ALLOC": "15000", "WRAP_PER_PERSON": "250",
                       "KEEPER_KEY_LOCK": os.path.join(d, "key.lock"), **env})
    with open(os.path.join(d, "requests.json"), "w") as f:
        json.dump({"requests": {"1": {"address": ADDR, "bsc": CUST}}}, f)
    argv, sys.argv = sys.argv, ["pcoin-wrapdesk-watch"]
    spec = importlib.util.spec_from_loader("ww", importlib.machinery.SourceFileLoader("ww", SCRIPT))
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    sys.argv = argv
    m.told = []
    m.notify = lambda subj, body: (m.told.append((subj, body)), True)[1]
    m.path = path
    return m


def ledger(m):
    with open(m.path) as f:
        return json.load(f)


def quiet(fn, *a):
    out = io.StringIO()
    code = None
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
        try:
            code = fn(*a)
        except SystemExit as e:
            code = e.code
        except Exception as e:                                  # noqa: BLE001
            code = "%s: %s" % (type(e).__name__, e)
    return code, out.getvalue()


# ---- 1. the ledger --------------------------------------------------------------
paid = {"seen": {f"wrap:{TX}:{ADDR}": {"released": True, "send_wpcn": 237.5, "bsc_txhash": "0x" + "1" * 64}},
        "nagged": {}, "outstanding": {}}
torn = json.dumps(paid)[:60]
m = load(torn)
code, out = quiet(m.load_state)
check("a torn ledger is refused, never read as empty", code == 3, code)
check("...the operator is told", bool(m.told), m.told[:1])
check("...and the file is left exactly as it was", open(m.path).read() == torn)
m = load(None, lock=True)
code, out = quiet(m.load_state)
check("a ledger that has vanished is refused", code == 3, code)
m = load(None, lock=False)
code, out = quiet(m.load_state)
check("a first install (no ledger, never ran) still starts", isinstance(code, dict), code)

# ---- 2. the hourly report ----------------------------------------------------------
dep = {"history": {"items": [{"txid": TX, "confirmations": 500, "received_pcn": "250.0", "height": 200}]},
       "unconfirmed_history": {"items": []}}
PRICE = {"index": {"usd": 0.02, "state": "live", "stale": False}}


def report(m, connect=None):
    m.explorer_get = lambda path, timeout=25: dep if ADDR in path else {"history": {"items": []}}
    m.get = lambda url, timeout=25: PRICE
    if connect is None:
        m.pool_price = lambda: {"price": 0.02, "wpcn": 1.0, "usdt": 0.02}
    else:
        import types
        sys.modules["deploy"] = types.SimpleNamespace(load=lambda: {"PAIR": TOKEN, "TOKEN": TOKEN}, connect=connect)
    return quiet(m.main)


m = load({})
code, out = report(m)
check("a payable wrap is reported", code == 1 and any("Send 237.50" in b for _, b in m.told), code)


def dead_rpc(cfg):
    sys.exit("cannot reach https://bsc")


m = load({})
code, out = report(m, connect=dead_rpc)
check("BSC unreachable: the wrap customer is STILL reported", code == 1 and any("Send 237.50" in b for _, b in m.told), code)
sys.modules.pop("deploy", None)

m = load({"seen": {f"wrap:{'cd' * 32}:{ADDR}": {"released": True, "send_wpcn": 237.5}}})
code, out = report(m)
check("an address that was already paid is WITHHELD, not 'send 237.50 again'",
      "WITHHELD" in out and "ACTION: send" not in out, out)

m = load({})
m.notify = lambda s_, b_: False
report(m)
check("a reminder that was not delivered is tried again next run", not ledger(m)["nagged"], ledger(m)["nagged"])


# ---- 3. paying ------------------------------------------------------------------------
class Signed:
    def __init__(self, n):
        self.hash = bytes([n % 256]) * 32
        self.raw_transaction = b"RAW" + bytes([n % 256])


class Chain:
    def __init__(self, wpcn=1000 * E8):
        self.bal, self.latest, self.gas_price, self.signs = wpcn, 7, 10 ** 9, 0
        self.pool, self.receipts, self.raw, self.on_send = {}, {}, {}, None
        self.eth, self.address = self, KEEPER
        self.auto = True            # mine at once

    def get_transaction_receipt(self, h):
        if h in self.receipts:
            return self.receipts[h]
        raise TransactionNotFound(h)

    def get_transaction_count(self, a, tag="latest"):
        n = self.latest
        while tag == "pending" and any(t["nonce"] == n for t in self.pool.values()):
            n += 1
        return n

    def get_balance(self, a):
        return 10 ** 18

    def estimate_gas(self, tx):
        return 50000

    def sign_transaction(self, tx):
        self.signs += 1
        s = Signed(self.signs)
        self.raw[bytes(s.raw_transaction)] = dict(tx, hash="0x" + s.hash.hex())
        return s

    def send_raw_transaction(self, raw):
        tx = self.raw[bytes(raw)]
        if tx["nonce"] < self.latest:
            raise Web3RPCError("nonce too low")
        if tx["hash"] in self.pool:
            raise Web3RPCError("already known")
        hook, self.on_send = self.on_send, None
        if hook == "refuse":
            raise Web3RPCError("insufficient funds for gas")
        self.pool[tx["hash"]] = tx
        if hook == "lose":
            raise ConnectionError("reset by peer")
        if hook == "kill":
            raise KeyboardInterrupt
        if self.auto:
            self.mine()
        return tx["hash"]

    def mine(self, status=1):
        for h, tx in sorted(self.pool.items(), key=lambda kv: kv[1]["nonce"]):
            if tx["nonce"] != self.latest:
                continue
            self.latest += 1
            if status == 1:
                self.bal -= tx["units"]
            self.receipts[h] = {"status": status, "blockNumber": 99, "gasUsed": 50000, "logs": [] if status != 1 else [
                {"address": TOKEN, "topics": [TOPIC, "0x" + KEEPER[2:].lower().rjust(64, "0"),
                                              "0x" + tx["to"][2:].lower().rjust(64, "0")], "data": hex(tx["units"])}]}
        self.pool = {}


class Token:
    address = TOKEN

    def __init__(self, c):
        class F:
            def balanceOf(self, a):
                return type("C", (), {"call": lambda s: c.bal})()

            def transfer(self, to, units):
                return type("T", (), {"build_transaction": lambda s, d: {"to": to, "units": units}})()
        self.functions = F()


KEY = f"{TX}:{ADDR}"
OUT = {"outstanding": {KEY: {"pcn": 250, "send_wpcn": 237.5, "to": CUST, "address": ADDR}}}


def desk(c, state=None):
    m = load(state or OUT)
    if hasattr(m, "load_bsctx"):
        b = m.load_bsctx()
        b.KEY_LOCK = os.environ["KEEPER_KEY_LOCK"]
        b.witnesses = lambda: [c]
        b.time.sleep = lambda s_: None
        real = b.wait_mined
        b.wait_mined = lambda w3, rec, seconds, every=3.0, real=getattr(b, "_real_wait", real): real(w3, rec, 0)
        b._real_wait = getattr(b, "_real_wait", real)
    m.keeper_connect = lambda: (c, c, Token(c))
    return m


def paid_out(c):
    return (1000 * E8 - c.bal) / E8


if not hasattr(load({}), "send_command"):
    check("the paying path can be tested at all (send_command exists)", False)
else:
    c = Chain(); m = desk(c)
    code, out = quiet(m.send_command, TX, False)
    check("a wrap is paid and closed", code == 0 and paid_out(c) == 237.5
          and ledger(m)["seen"]["wrap:" + KEY]["released"], out)
    code, out = quiet(m.send_command, TX, False)
    check("pressing Send again refuses", code == 2 and paid_out(c) == 237.5, out)

    c = Chain(); c.auto = False; c.on_send = "lose"; m = desk(c)
    code, out = quiet(m.send_command, TX, False)
    rec = ledger(m)["sends"]["wrap:" + KEY]
    check("reply lost: UNKNOWN, with the signed payment on disk", code == 3 and rec["tx"]["raw"].startswith("0x")
          and rec["broadcast"], out)
    code, out = quiet(m.send_command, TX, False); c.mine()
    code, out = quiet(m.send_command, TX, False); c.mine()
    check("...pressed twice more: paid ONCE, then closed", code == 0 and paid_out(c) == 237.5 and c.signs == 1, out)

    c = Chain(); c.auto = False; c.on_send = "kill"; m = desk(c)
    try:
        quiet(m.send_command, TX, False)
    except KeyboardInterrupt:
        pass
    check("killed in the middle of the broadcast: the hash is already on disk",
          bool(ledger(m).get("sends", {}).get("wrap:" + KEY, {}).get("broadcast")))
    m2 = desk(c, ledger(m)); c.mine()
    code, out = quiet(m2.send_command, TX, False)
    check("...the next press finds it and closes the wrap without paying again",
          code == 0 and paid_out(c) == 237.5 and c.signs == 1, out)

    c = Chain(); c.on_send = "refuse"; m = desk(c)
    code, out = quiet(m.send_command, TX, False)
    check("refused by the node: said so, nothing sent, not counted today", code == 2 and "nothing was sent" in out
          and m.sent_today(ledger(m)) == 0, out)
    code, out = quiet(m.send_command, TX, False)
    check("...and the next press pays it, once", code == 0 and paid_out(c) == 237.5, out)

    c = Chain(); c.auto = False; m = desk(c)
    code, out = quiet(m.send_command, TX, False); c.mine(status=0)
    code, out = quiet(m.send_command, TX, False)
    check("reverted: refused with the reason, nothing moved", code == 2 and "REVERTED" in out and paid_out(c) == 0, out)
    c.auto = True
    code, out = quiet(m.send_command, TX, False)
    check("...then paid once", code == 0 and paid_out(c) == 237.5, out)

    c = Chain(); c.auto = False; m = desk(c)
    quiet(m.send_command, TX, False)
    c.pool = {}; c.latest += 1                              # the keeper took that nonce
    code, out = quiet(m.send_command, TX, False)
    check("its nonce went elsewhere: refused first, nothing signed", code == 2 and c.signs == 1, out)
    c.auto = True
    code, out = quiet(m.send_command, TX, False)
    check("...then paid once, passing every limit again", code == 0 and paid_out(c) == 237.5, out)

    # a second deposit on the same address while the first payment is still open
    other = "cd" * 32 + ":" + ADDR
    st = json.loads(json.dumps(OUT)); st["outstanding"][other] = dict(st["outstanding"][KEY])
    c = Chain(); c.auto = False; m = desk(c, st)
    quiet(m.send_command, TX, False)
    code, out = quiet(m.send_command, "cd" * 32, False)
    check("an open payment already uses up the address's allowance", code == 2 and "allowance" in out and c.signs == 1, out)

    st = json.loads(json.dumps(OUT)); st["sends"] = {"wrap:" + KEY: {"broadcast": "0x" + "9" * 64, "confirmed": False, "wpcn": 237.5}}
    c = Chain(); m = desk(c, st)
    code, out = quiet(m.send_command, TX, False)
    check("an unconfirmed payment from before this version: a person looks first", code == 3 and c.signs == 0, out)

    st = json.loads(json.dumps(OUT)); st["seen"] = {"wrap:" + KEY: {"refunded": True, "refund_pcn": 250}}
    c = Chain(); m = desk(c, st)
    code, out = quiet(m.send_command, TX, False)
    check("a wrap that was given back in PCN is never paid in wPCN", code == 2 and c.signs == 0, out)

    c = Chain(); m = desk(c)
    held = m.load_bsctx().key_lock()
    m.load_bsctx().key_lock = lambda wait=0, real=m.load_bsctx().key_lock: real(0)
    code, out = quiet(m.send_command, TX, False)
    check("another tool is signing: nothing signed", code == 3 and c.signs == 0, out)
    held.close()

# ---- 3b. one deposit is settled on ONE chain: a refund and a payment exclude each other ---
def cli(m, *args):
    """The script as a program, on m's own ledger. Returns (exit code, output)."""
    r = subprocess.run([sys.executable, SCRIPT, *args], capture_output=True, text=True, timeout=60,
                       env=dict(os.environ, WRAPDESK_STATE=m.path, WPCN_DIR="/nonexistent"))
    return r.returncode, r.stdout + r.stderr


BACK = "pc1qcustomerownaddress"
m = desk(Chain())
code, out = cli(m, "--refund-start", KEY, "250", BACK)
check("a refund is written down before the PCN moves",
      code == 0 and ledger(m)["seen"].get("wrap:" + KEY, {}).get("refunding", {}).get("to") == BACK, out)
code, out = cli(m, "--refund-start", KEY, "250.00000000", BACK)
check("the same refund may be started again (a retry)", code == 0, out)
code, out = cli(m, "--refund-start", KEY, "250", "pc1qsomebodyelse")
check("...a different address may not", code == 2 and "already open" in out
      and ledger(m)["seen"]["wrap:" + KEY]["refunding"]["to"] == BACK, out)
code, out = cli(m, "--refund-start", KEY, "249", BACK)
check("...nor a different amount", code == 2 and "already open" in out, out)

c = Chain(); m2 = desk(c, ledger(m))
if hasattr(m2, "send_command"):
    code, out = quiet(m2.send_command, TX, False)
    check("while it is open the wPCN cannot be sent", code == 2 and paid_out(c) == 0 and c.signs == 0, out)
code, out = cli(m, "--released", TX, "0x" + "ee" * 32)
check("...nor recorded as sent", code == 2 and "refund" in out and not ledger(m)["seen"]["wrap:" + KEY].get("released"), out)
code, out = cli(m, "--released", TX, "0x" + "ee" * 32, "--force")
check("...not even with --force", code == 2 and not ledger(m)["seen"]["wrap:" + KEY].get("released"), out)

m3 = load({"seen": ledger(m)["seen"]})
code, out = report(m3)
check("the hourly report asks for the refund to be finished, not for wPCN",
      code == 1 and "REASON: a refund of 250.0 PCN to " + BACK in out and "ACTION: send" not in out
      and any("Refund again" in b and "Send 237.50" not in b for _, b in m3.told), out)
if hasattr(m3, "address_used"):
    check("...and it already uses up the address's allowance", m3.address_used(ledger(m), ADDR) == 237.5,
          m3.address_used(ledger(m), ADDR))

code, out = cli(m, "--refund-cancel", KEY)
check("nothing was sent: the wrap is payable again", code == 0 and ledger(m)["seen"] == {}, ledger(m)["seen"])
code, out = cli(m, "--refund-cancel", KEY)
check("cancelling twice changes nothing", code == 0 and ledger(m)["seen"] == {}, out)
cli(m, "--refund-start", KEY, "250", BACK)
code, out = cli(m, "--refunded", KEY, "f" * 64, "250")
rec = ledger(m)["seen"]["wrap:" + KEY]
check("finished: recorded with its transaction, no longer open",
      code == 0 and rec.get("refunded") and rec.get("refund_txid") == "f" * 64 and "refunding" not in rec, rec)
code, out = cli(m, "--refund-start", KEY, "250", BACK)
check("a finished refund is not started again", code == 2 and "already recorded" in out, out)

m = load({"seen": {"wrap:" + KEY: {"released": True, "send_wpcn": 237.5, "bsc_txhash": "0x" + "1" * 64}}})
code, out = cli(m, "--refund-start", KEY, "250", BACK)
check("a wrap paid in wPCN cannot be refunded in PCN", code == 2 and "already paid" in out
      and "refunding" not in ledger(m)["seen"]["wrap:" + KEY], out)
m = load({"outstanding": OUT["outstanding"], "seen": {},
          "sends": {"wrap:" + KEY: {"broadcast": "0x" + "9" * 64, "confirmed": False, "wpcn": 237.5}}})
code, out = cli(m, "--refund-start", KEY, "250", BACK)
check("...nor one whose wPCN payment is still open", code == 2 and "may still go through" in out, out)
for bad in (("nonsense", "250", BACK), (KEY, "0", BACK), (KEY, "-1", BACK), (KEY, "nan", BACK), (KEY, "x", BACK)):
    m = desk(Chain())
    code, out = cli(m, "--refund-start", *bad)
    check("refused: %s %s" % (bad[0][:8], bad[1]), code == 2 and not ledger(m).get("seen"), out)

# ---- 4. one payment closes one wrap ------------------------------------------------------
m = load({"outstanding": OUT["outstanding"],
          "seen": {f"wrap:{'cd' * 32}:{ADDR}": {"released": True, "send_wpcn": 237.5, "bsc_txhash": "0x" + "AA" * 32}}})
p = subprocess.run([sys.executable, SCRIPT, "--released", TX, "0x" + "aa" * 32], capture_output=True, text=True,
                   timeout=60, env=dict(os.environ, WPCN_DIR="/nonexistent"))
check("a hash that already closed another wrap cannot close this one",
      p.returncode == 2 and "already closed" in p.stdout, p.stdout)

print("\n%d failure(s)" % fails)
sys.exit(1 if fails else 0)
