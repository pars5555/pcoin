#!/usr/bin/env python3
"""pcoin-thirdparty-pool-watch: do the pools pc.am sends newcomers to take one, on our chain?

    python test_thirdparty_pools.py

The pools are real servers on 127.0.0.1 that this test makes up, and so are the page and the
explorer. Nothing is sent anywhere, and nobody outside is asked. Works on Windows too.
"""
import http.server
import json
import os
import socketserver
import sys
import tempfile
import threading

from test_alert_delivery import FAILS, HERE, GREEN, RED, YELLOW, Notifier, check, load, run_main

TIP = 22224
HOUR = 3600


def block(h):
    return "%064x" % (0xabc0000 + h)


def blob(prev):
    """80 bytes of a header that builds on that block, as a pool sends it."""
    return "00000020" + bytes.fromhex(prev)[::-1].hex() + "11" * 32 + "22" * 12


def job(**kw):
    return {"id": 1, "result": {"id": "x", "status": "OK", "job": {"algo": "rx/pcoin", "blob": blob(block(TIP)), "height": TIP + 1, "job_id": "1", "target": "ffff", **kw}}}


class Pool(socketserver.ThreadingTCPServer):
    allow_reuse_address = daemon_threads = True

    def __init__(self):
        self.answer, self.heard = job(), []
        super().__init__(("127.0.0.1", 0), Miner)
        threading.Thread(target=self.serve_forever, daemon=True).start()
        self.address = "127.0.0.1:%d" % self.server_address[1]


class Miner(socketserver.StreamRequestHandler):
    def handle(self):
        self.server.heard.append(json.loads(self.rfile.readline()))
        a = self.server.answer
        if a is not None:
            self.wfile.write(a if isinstance(a, bytes) else json.dumps(a).encode() + b"\n")
            self.wfile.flush()
            more = self.rfile.readline()              # whatever else a client sends: there must be nothing
            if more:
                self.server.heard.append(more)


class World:
    """The page and the explorer."""

    def __init__(self):
        self.pools, self.page_down, self.stale, self.explorer_down, self.orphans, self.html = {}, False, False, False, set(), None
        world = self

        class H(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                code, body = world.serve(self.path.split("?")[0])
                self.send_response(code)
                self.end_headers()
                self.wfile.write(body.encode())

            def log_message(self, *a):
                pass

        s = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=s.serve_forever, daemon=True).start()
        self.base = "http://127.0.0.1:%d" % s.server_address[1]

    def serve(self, path):
        if path == "/mining/":
            if self.page_down:
                return 502, ""
            rows = "".join('<li><code>%s</code> — %s, 1%% fee,\n <a href="#">statistics</a></li>' % x for x in self.pools.items())
            return 200, self.html if self.html is not None else (
                '<ul><li><code>127.0.0.1:11</code> — Not A Pool, x</li></ul><h2 id="pools">Solo or pool</h2><ul>%s</ul>'
                '<p>Our own <code>pool.pc.am</code></p><h2>Next</h2><li><code>127.0.0.1:12</code> — Neither, x</li>' % rows)
        if self.explorer_down:
            return 503, ""
        index = {"stale": self.stale, "indexed_height": TIP}
        if path == "/api/status":
            return 200, json.dumps({"index": index})
        h = int(path.rsplit("/", 1)[1], 16) - 0xabc0000
        if not 0 <= h <= TIP:
            return 404, "{}"
        return 200, json.dumps({"index": index, "block": {"height": h, "hash": block(h), "orphaned": h in self.orphans}})


w = World()
os.environ.update(POOLS_PAGE=w.base + "/mining/", POOLS_EXPLORER=w.base,
                  THIRDPARTY_POOL_STATE=os.path.join(tempfile.mkdtemp(prefix="outsidepools-"), "s", "pools.json"))
m = load("pcoin-thirdparty-pool-watch")
n = Notifier(m)
clock = [1_798_000_000]


class Time:
    """The script's clock, and a real one for its timeouts."""
    monotonic = staticmethod(__import__("time").monotonic)
    time = staticmethod(lambda: clock[0])


m.time = Time


def run(after=0, rc=0):
    """One run, `after` seconds later. (exit code, [(subject, body)], output)"""
    clock[0] += after
    n.rc = rc
    code, out = run_main(m)
    return code, n.take(), out


def fresh(*names):
    """A new start with these pools on the page, all of them well."""
    if os.path.exists(m.STATE):
        os.remove(m.STATE)
    w.page_down = w.stale = w.explorer_down = False
    w.orphans, w.html = set(), None
    pools = [Pool() for _ in names]
    w.pools = {p.address: name for p, name in zip(pools, names)}
    code, sent, out = run()
    check(code == 0 and not sent and out.count(": ok -- ") == len(names), "all well: silent %s" % (out if ": ok" not in out else ""))
    return pools


def saved():
    with open(m.STATE, encoding="utf-8") as f:
        return json.load(f)


print("the list")
page = os.path.join(HERE, "..", "..", "site", "mining", "index.html")
if os.path.exists(page):
    with open(page, encoding="utf-8") as f:
        real = m.listed(f.read())
    check(real and all(a and b.strip() == b for a, b in real.items()) and not any("pc.am" in a for a in real), "the real page names %s" % real)
a, b = fresh("Alpha", "Beta Pool")
check(saved()["listed"] == {a.address: "Alpha", b.address: "Beta Pool"}, "only what stands under Solo or pool, with its name")
check([x["method"] for x in a.heard] == ["login"] and a.heard[0]["params"]["algo"] == ["rx/pcoin"], "one login, and never a share")

print("a pool that takes nobody")
a.answer = {"id": 1, "error": {"code": -1, "message": "closed.\n[Click](http://evil.example) " + "x" * 500}}
check(run()[:2] == (0, []) and run(1 * HOUR)[:2] == (0, []), "for an hour: silent")
code, sent, _ = run(1 * HOUR)
check(code == 0 and len(sent) == 1 and sent[0][0].startswith(YELLOW) and "Alpha" in sent[0][0], "after two hours: said, once")
body = sent[0][1]
check("closed. Click http://evil.example" in body and "[" not in body and "x" * 200 not in body, "its own words, without a hidden link and cut short")
check("For 2 hours" in body and "work: Beta Pool" in body and "What to do: nothing today" in body, "how long, what still works, and what to do")
check(run(HOUR)[1] == [] and run(60 * HOUR)[1] == [], "then silent")
check(len(run(12 * HOUR)[1]) == 1 and run(HOUR)[1] == [], "and again after three days")
a.answer = job()
check(run(rc=1)[0] == 2, "it works again, and Telegram takes nothing: exit 2")
code, sent, _ = run(HOUR)
check(code == 0 and len(sent) == 1 and sent[0][0].startswith(GREEN) and "Alpha" in sent[0][0], "the next run says that it works again")
check(run(HOUR)[1] == [] and saved()["bad"] == {}, "and then it is over")

print("Telegram takes nothing")
a.answer = None
run()
check(run(2 * HOUR, rc=1)[0] == 2 and run(HOUR, rc=1)[0] == 2, "exit 2, every time")
code, sent, _ = run(HOUR)
check(code == 0 and len(sent) == 1 and "For 4 hours" in sent[0][1] and "hangs up without a word" in sent[0][1], "until it is delivered")
a.answer = job()
check(len(run()[1]) == 1, "fine again")

print("a short trouble")
for bad in (None, b"hello\n", b"[" * 60000 + b"\n", {"id": 1, "result": None}, {"id": 1, "result": {"job": {}}}, job(algo="rx/0"), job(blob="00"), job(blob=blob(block(TIP - 9))), []):
    a.answer = bad
    code, sent, out = run(600)
    check(code == 0 and not sent and saved()["bad"][a.address]["kind"] in ("down", "work", "behind"), "%.60s: noticed, not said: %s" % (bad, saved()["bad"][a.address]["kind"]))
a.answer = job(blob=blob(block(TIP - 3)))
check(run(600)[:2] == (0, []) and saved()["bad"] == {}, "three blocks behind is fine, and a trouble nobody heard of ends in silence")

print("another chain")
a.answer = job(blob=blob("77" * 32))
check(run()[1] == [], "a block our explorer does not have: seen once, it can simply be new")
code, sent, _ = run(1800)
check(code == 0 and len(sent) == 1 and sent[0][0].startswith(RED) and "another chain" in sent[0][0] and "What to do" in sent[0][1], "twice in a row: said at once")
check(run(1800)[1] == [], "once")
w.orphans = {TIP}
a.answer = job()
check(run(1800)[1] == [] and saved()["bad"][a.address]["kind"] == "chain", "a block that was thrown out is no better")
w.orphans = set()
w.stale = True
a.answer = job(blob=blob("77" * 32))
code, sent, out = run(1800)
check(not sent and out.count(": unknown -- ") == 2, "our own explorer is behind: that says nothing")
w.stale = False
w.explorer_down = True
a.answer = job()
check(run(1800)[1] == [] and saved()["bad"] != {}, "it does not answer: that ends nothing either")
w.explorer_down = False
check(len(run(1800)[1]) == 1, "back on our chain: said")

print("from one trouble into another")
a.answer = None
run()
check(len(run(2 * HOUR)[1]) == 1, "it was down, and we said so")
a.answer = job(blob=blob("77" * 32))
check(run(600)[1] == [], "now it is on another chain")
a.answer = job()
check([s[:1] for s, _ in run(600)[1]] == [GREEN], "fine before the second message was due: the all-clear still comes")
a.answer = None
run()
run(2 * HOUR)
a.answer = job(blob=blob("77" * 32))
run(600)
check([s[:1] for s, _ in run(1800)[1]] == [RED], "another chain is said although we had said that it was down")
a.answer = job()
run()

print("nobody left to send newcomers to")
a.answer = b.answer = None
run()
sent = run(2 * HOUR)[1]
check(len(sent) == 2 and all("nowhere to go but solo" in t for _, t in sent), "both down: said so")
b.answer = job()
w.pools.pop(a.address)
sent = run()[1]
check(len(sent) == 1 and "Beta" in sent[0][0] and list(saved()["listed"]) == [b.address] and saved()["bad"] == {}, "taken off the page: forgotten, and no all-clear for it")

print("the page")
a, b = fresh("Alpha", "Beta Pool")
w.page_down = True
a.answer = None
run()
check(len(run(2 * HOUR)[1]) == 1, "the page does not answer: the list from before still counts")
base, m.PAGE = m.PAGE, "http://127.0.0.1:9/"
b.answer = None
code, sent, out = run(3 * HOUR)
check(code == 0 and not sent and b.address not in saved()["bad"], "nothing answers at all, not even our page: that is us, not the pools")
m.PAGE, w.page_down, w.html = base, False, "<h2 id='nothing'>"
before = saved()
code, sent, out = run()
check(code == 1 and not sent and "did the page change" in out and saved() == before, "a page without pools: this script says that it cannot do its job")
os.remove(m.STATE)
m.PAGE = "http://127.0.0.1:9/"
check(run()[0] == 1, "no page and no list from before: the same")
with open(m.STATE, "w") as f:
    f.write('{"Rabid Mining": {"active": 1}}')
m.PAGE, w.html = base, None
check(run()[0] == 0 and set(saved()) == {"listed", "bad"}, "the state file of the old script is replaced")

print("\n%s" % ("ALL PASSED" if not FAILS else "%d FAILED:\n  %s" % (len(FAILS), "\n  ".join(FAILS))))
sys.exit(1 if FAILS else 0)
