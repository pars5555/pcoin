"""pcoin-redeem-watch against a fake chain: everybody who is owed PCN stays on the
list until they are paid, and nobody is put back on it afterwards.

    /opt/wpcn/.venv/bin/python contrib/wpcn/test_redeem_watch.py [path/to/script]

Needs web3 importable. Touches no network but a server of its own on 127.0.0.1,
and no live ledger.
"""
import contextlib
import http.server
import importlib.machinery
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import threading
import types

import web3
from web3.exceptions import TransactionNotFound

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.abspath(sys.argv[1]) if len(sys.argv) > 1 else os.path.join(HERE, "pcoin-redeem-watch")
TOKEN = "0x1111111111111111111111111111111111111111"
WHO = "0x5525B6DC7ed19eC5311A65dd95A9cd0d7a978f50"
DEST = "pc1qw508d6qejxtdg4y5r3zarvary0c5xw7k0000000"
PAY = "7e" * 32
fails = 0


def check(label, cond, extra=""):
    global fails
    fails += not cond
    print("%s  %s %s" % ("ok  " if cond else "FAIL", label, str(extra)[:210].replace("\n", " | ")))


# ---- a small explorer ------------------------------------------------------------
TXS = {PAY: [{"address": DEST, "value_sat": 5 * 10 ** 8}]}
HEIGHT = {"h": 22000}


class Explorer(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        ix = {"node_height": HEIGHT["h"], "stale": False}
        if self.path.startswith("/api/tx/"):
            outs = TXS.get(self.path.rsplit("/", 1)[1])
            code, body = (404, {}) if outs is None else (200, {"index": ix, "tx": {"outputs": outs}})
        elif self.path == "/api/status":
            code, body = 200, {"index": ix}
        else:
            code, body = 200, {"index": ix, "balance": {"confirmed": {"onchain_unspent_sat": 10 ** 12}}}
        raw = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("content-length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def log_message(self, *a):
        pass


srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Explorer)
threading.Thread(target=srv.serve_forever, daemon=True).start()
EXPLORER = "http://127.0.0.1:%d" % srv.server_port


# ---- a small BSC -----------------------------------------------------------------
class BSC:
    chain_id = 56

    def __init__(self, final=1000, head=None):
        self.final, self.head = final, head or final
        self.burns, self.inbound, self.fail_transfer, self.on_logs = [], [], False, None

    def burn(self, n, pcn, block, to=DEST):
        self.burns.append({"transactionHash": HB(n),
                           "logIndex": 5, "blockNumber": block,
                           "args": {"value": int(pcn * 10 ** 8), "pcoinAddress": to, "from": WHO}})
        return ("%02x" % n) * 32 + ":5"

    def get_block(self, tag):
        return {"number": self.final}

    def get_transaction_receipt(self, h):
        evs = [e for e in self.burns if "0x" + e["transactionHash"].hex() == h]
        if not evs:
            raise TransactionNotFound(h)
        return {"evs": evs, "status": 1, "logs": [], "blockNumber": evs[0]["blockNumber"]}

    def contract(self, address=None, abi=None):
        b = self

        class Call:
            def __init__(self, f):
                self.f = f

            def call(self, block_identifier=None):
                return self.f(b.head if block_identifier is None else block_identifier)

        class Redeem:
            def get_logs(self, from_block, to_block):
                if b.on_logs:
                    hook, b.on_logs = b.on_logs, None
                    hook()
                return [e for e in b.burns if from_block <= e["blockNumber"] <= to_block]

            def process_receipt(self, rc, errors=None):
                return rc["evs"]

        class Transfer:
            def get_logs(self, from_block, to_block, argument_filters=None):
                if b.fail_transfer:
                    raise RuntimeError("limit exceeded")
                return [e for e in b.inbound if from_block <= e["blockNumber"] <= to_block]

        return types.SimpleNamespace(
            functions=types.SimpleNamespace(
                issuedSupply=lambda: Call(lambda at: 50000 * 10 ** 8),
                totalSupply=lambda: Call(lambda at: 50000 * 10 ** 8 - sum(
                    e["args"]["value"] for e in b.burns if e["blockNumber"] <= at))),
            events=types.SimpleNamespace(Redeem=Redeem, Transfer=Transfer))


class HB(bytes):
    def __new__(cls, n):
        return super().__new__(cls, bytes([n]) * 32)


class FakeWeb3:
    now = None

    def __init__(self, provider=None):
        self.eth = FakeWeb3.now
        self.middleware_onion = types.SimpleNamespace(inject=lambda *a, **k: None)

    HTTPProvider = staticmethod(lambda url, request_kwargs=None: url)
    to_checksum_address = staticmethod(lambda a: a)


web3.Web3 = FakeWeb3


def env(state=None, returns=None):
    d = tempfile.mkdtemp()
    path = os.path.join(d, "redeem.json")
    if state is not None:
        with open(path, "w") as f:
            f.write(state if isinstance(state, str) else json.dumps(state))
    if returns is not None:
        with open(os.path.join(d, "returns.json"), "w") as f:
            json.dump({"claims": returns}, f)
    os.environ.update({"REDEEM_STATE": path, "RETURNS_FILE": os.path.join(d, "returns.json"),
                       "PCOIN_NOTIFY": "/nonexistent", "PCOIN_EXPLORER": EXPLORER, "REDEEM_PACE": "0",
                       "REDEEM_FROM_BLOCK": "1", "WPCN_DIR": HERE})
    return path


def load(path):
    spec = importlib.util.spec_from_loader("rw", importlib.machinery.SourceFileLoader("rw", SCRIPT))
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    m.EXPLORERS = [EXPLORER]
    m.told = []
    m.notify = lambda s, b: (m.told.append((s, b)), True)[1]
    m.time = types.SimpleNamespace(time=__import__("time").time, monotonic=__import__("time").monotonic,
                                   sleep=lambda s: None)
    return m


def run(path, bsc, connect=None, deliver=True):
    """One timer run, in a fresh copy of the script, as the timer does it."""
    FakeWeb3.now = bsc
    sys.modules["deploy"] = types.SimpleNamespace(
        load=lambda: {"TOKEN": TOKEN, "RESERVE": "pc1qreserve"}, connect=connect or (lambda cfg: (FakeWeb3(), None)))
    m = load(path)
    if not deliver:
        m.notify = lambda s, b: False
    out, code = io.StringIO(), None
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
        try:
            code = m.main()
        except SystemExit as e:
            code = e.code
        except Exception as e:                                  # noqa: BLE001
            code = "%s: %s" % (type(e).__name__, e)
    fh = getattr(m, "_LOCK_FH", None)
    if fh:
        fh.close()
    return code, out.getvalue(), m


def cmd(*args):
    p = subprocess.run([sys.executable, SCRIPT, *args], capture_output=True, text=True, timeout=60)
    return p.returncode, p.stdout + p.stderr


def led(path):
    with open(path) as f:
        return json.load(f)


# 1. listed on every run until paid
path = env({}); b = BSC(); k = b.burn(0xa1, 5, 900)
code, out, m = run(path, b, deliver=False)
check("a burn is found and listed", code == 1 and "ACTION: send 5.0" in out, code)
b.final = b.head = 1400
code, out, m = run(path, b)
check("...and is still listed by the next run, which scans newer blocks", code == 1 and "ACTION: send 5.0" in out, out)
check("...which delivers the message the first run could not", any("5.0" in t[1] for t in m.told), m.told[:1])

# 2. --paid is checked
c, o = cmd("--paid", "ff" * 32 + ":5", PAY)
check("--paid with a key that does not exist is refused", c == 2 and not led(path)["paid"], o)
c, o = cmd("--paid", k, "not-a-txid")
check("--paid without a real transaction id is refused", c == 2 and not led(path)["paid"], o)
TXS["6d" * 32] = [{"address": "pc1qsomebodyelse", "value_sat": 5 * 10 ** 8}]
c, o = cmd("--paid", k, "6d" * 32)
check("--paid with a payment to somebody else is refused", c == 2 and not led(path)["paid"], o)
c, o = cmd("--paid", "0x" + k, PAY)
check("--paid with the right payment is recorded (0x or not)", c == 0 and led(path)["paid"].get(k, {}).get("pcoin_txid") == PAY, o)
c, o = cmd("--paid", k, "5c" * 32)
check("marking it paid a second time, with another transaction, is refused", c == 2 and led(path)["paid"][k]["pcoin_txid"] == PAY, o)
code, out, m = run(path, b)
check("a paid burn is off the list, and the books balance", code == 0 and not m.told, out)
k2 = b.burn(0xa2, 5, 1450); b.final = b.head = 1500
run(path, b)
c, o = cmd("--paid", k2, PAY)
check("one payment of 5 PCN cannot settle two debts of 5 PCN", c == 2 and k2 not in led(path)["paid"], o)

# 3. a burn that is not final yet
path = env({}); b = BSC(final=1000, head=1003); b.burn(0xa3, 7, 1002)
code, out, m = run(path, b)
check("a burn a few seconds old is not called a MISSED REDEMPTION", code == 0 and "MISSED" not in out, out)
b.final = b.head = 1010
code, out, m = run(path, b)
check("...and is listed as soon as it is final", code == 1 and "ACTION: send 7.0" in out, out)

# 4. a burn the scan really never saw is still caught
path = env({"scanned_to": 950, "seen": {}, "paid": {}}); b = BSC(); b.burn(0xa4, 9, 500)
code, out, m = run(path, b)
check("a burn outside every scan is still announced as MISSED", code == 1 and "MISSED" in out and m.told, out)

# 5. the ledger
torn = '{"paid": {"aa": {"at": 1'
path = env(torn); code, out, m = run(path, BSC())
check("a torn ledger: refused, announced, left as it was", code == 3 and m.told and open(path).read() == torn, code)
path = env({}); run(path, BSC()); os.remove(path)
code, out, m = run(path, BSC())
check("a ledger that has vanished: refused and announced", code == 3 and bool(m.told), code)

# 6. BSC unreachable
def dead(cfg):
    sys.exit("cannot reach https://bsc")


path = env({}); code, out, m = run(path, BSC(), connect=dead)
check("BSC unreachable: announced, never silent", code == 2 and bool(m.told), code)

# 7. half an answer is not an answer
path = env({"scanned_to": 500}); b = BSC(); b.fail_transfer = True
code, out, m = run(path, b)
check("transfers unreadable: the range is not counted as read", led(path)["scanned_to"] == 500, led(path)["scanned_to"])

# 8. addresses nobody can be paid at (yet)
path = env({}); b = BSC(); b.burn(0xa5, 3, 900, "pc1z" + "q" * 58)
code, out, m = run(path, b)
check("pc1z before block 24,000: DO NOT SEND YET", "DO NOT SEND YET" in out and "ACTION: send" not in out, out)
HEIGHT["h"] = 24000; code, out, m = run(path, b)
check("pc1z from block 24,000: payable", "ACTION: send 3.0" in out, out)
HEIGHT["h"] = 22000
path = env({}); b = BSC(); b.burn(0xa6, 3, 900, "pc1r" + "q" * 58)
code, out, m = run(path, b)
check("a witness version nobody uses is a BAD DESTINATION", "BAD DESTINATION" in out, out)

# 9. a burn recorded before details were kept
b = BSC(); k = b.burn(0xa7, 4, 400)
path = env({"scanned_to": 900, "seen": {k: 4.0}, "paid": {}})
code, out, m = run(path, b)
check("an unpaid burn known only by its key is recovered from its receipt", code == 1 and "ACTION: send 4.0" in out, out)

# 10. --paid recorded while a run is scanning
path = env({}); b = BSC(); k = b.burn(0xa8, 5, 900); run(path, b)
b.final = b.head = 1500; child = []
b.on_logs = lambda: (child.append(subprocess.Popen([sys.executable, SCRIPT, "--paid", k, PAY], stdout=subprocess.PIPE,
                                                   stderr=subprocess.STDOUT)), __import__("time").sleep(2.5))
run(path, b)
child[0].communicate(timeout=30)
check("a payment recorded during a run is not overwritten by that run", k in led(path)["paid"], led(path)["paid"])

# 11. one damaged claim
path = env({}, returns={"0x" + "bb" * 32 + ":1": {"txhash": "0x" + "bb" * 32, "logIndex": 1, "pcoin": DEST, "from": WHO, "wpcn": "abc"}})
b = BSC(); b.burn(0xa9, 5, 900)
code, out, m = run(path, b)
check("a damaged return claim does not stop the others from being listed", code == 1 and "ACTION: send 5.0" in out, code)

# 12. inbound wPCN nobody claimed, and --ignore
path = env({}); b = BSC()
b.inbound.append({"transactionHash": HB(0xc1), "logIndex": 2, "blockNumber": 900, "args": {"from": WHO, "value": 10 ** 8}})
code, out, m = run(path, b)
check("unclaimed wPCN is listed", code == 2 and "UNCLAIMED" in out, out)
c, o = cmd("--ignore", "0x" + "dd" * 32 + ":2", "x")
check("--ignore with a key that is not on the list is refused", c == 2 and not led(path)["ignored"], o)
c, o = cmd("--ignore", "0x" + "c1" * 32 + ":2", "our own move")
b.final = b.head = 1300
code, out, m = run(path, b)
check("--ignore with the right key silences it", c == 0 and code == 0, out)

print("\n%d failure(s)" % fails)
sys.exit(1 if fails else 0)
