#!/usr/bin/env python3
"""pcoin-fork-day: does this node follow the upgrade at block 24,000?

    python test_fork_day.py

No node and no network: the node, the explorers and the notifier are answers this
test makes up. Works on Windows too.
"""
import http.server
import json
import os
import sys
import tempfile
import threading
import time

TMP = tempfile.mkdtemp(prefix="forkday-")
STATE = os.path.join(TMP, "monitor", "fork-day.json")
os.environ.update(PCOIN_FORK_STATE=STATE, ANNOUNCE="1", PCOIN_CLI="unused")
from test_alert_delivery import FAILS, check, load, run_main          # noqa: E402


class World:
    """A chain, three explorers and a channel."""

    def __init__(self):
        self.tip, self.rule, self.ibd, self.down = 22208, {"type": "buried", "active": False, "height": 24000}, False, False
        self.timeoffset, self.ntp = 0, True
        self.peers = ["/PCoin:29.4.0/"] * 3 + ["/Satoshi:29.4.0/"]
        self.paid, self.fork, self.gone, self.stale = {}, {}, set(), set()
        self.sent, self.refuse = [], False

    @staticmethod
    def hash(h, chain="a"):
        return "%s%063x" % (chain, h)

    def node(self, *args):
        if self.down:
            raise m.NoAnswer("connection refused")
        call = args[0]
        if call == "getdeploymentinfo":
            return {"height": self.tip, "deployments": {"segwit": {"active": True, "height": 1}, **({"pqv2": self.rule} if self.rule else {})}}
        if call == "getblockchaininfo":
            return {"blocks": self.tip, "initialblockdownload": self.ibd}
        if call == "getblockhash":
            assert 0 <= args[1] <= self.tip, "asked for a block that does not exist: %r" % (args,)
            return self.hash(args[1])
        if call == "getblockheader":
            return {"time": 1797000000 + int(args[1][1:], 16) * 600}
        if call == "getpeerinfo":
            return [{"subver": s} for s in self.peers]
        if call == "getnetworkinfo":
            return {"timeoffset": self.timeoffset}
        if call == "getblock":
            h = int(args[1][1:], 16)
            outs = [{"value": 50.0, "scriptPubKey": {"hex": "0014" + "11" * 20}}]
            txs = [{"txid": "cb%d" % h, "vout": outs}]
            for txid, value, script in self.paid.get(h, []):
                txs.append({"txid": txid, "vout": outs + [{"value": value, "scriptPubKey": {"hex": script}}]})
            return {"tx": txs}
        raise AssertionError(call)

    def tell(self, subject, body, key):
        if self.refuse:
            return False
        self.sent.append((subject, body, key))
        return True

    def news(self):
        out, self.sent = self.sent, []
        return out


class Explorer(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        _, name, _, _, h = self.path.split("/")
        if name in w.gone:
            self.send_error(502)
            return
        body = json.dumps({"index": {"stale": name in w.stale}, "block": {"hash": w.hash(int(h), w.fork.get(name, "a"))}}).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *a):
        pass


server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Explorer)
threading.Thread(target=server.serve_forever, daemon=True).start()
os.environ["FORK_EXPLORERS"] = " ".join("http://127.0.0.1:%d/%s" % (server.server_port, n) for n in ("one", "two", "three"))
m = load("pcoin-fork-day")
m.EXPLORER_NAMES[:] = [e.split("//")[-1] for e in m.EXPLORERS]
real_node, real_tell = m.node, m.tell
w = None


def fresh():
    global w
    w = World()
    m.node, m.tell = w.node, w.tell
    m.ntp_synced = lambda: w.ntp
    if os.path.exists(STATE):
        os.remove(STATE)
    return w


def go():
    return run_main(m)


print("on the way there")
fresh()
rc, out = go()
check(rc == 0 and not w.sent and "1792 to go: rule known; 3 of 3 explorers have the same block 22202" in out, "quiet: %s" % out.strip())
w.tip = 23100
rc, out = go()
sent = w.news()
check(len(sent) == 1 and "close: block 24,000" in sent[0][0] and "900 blocks, about 6 days to go" in sent[0][1] and "of 4 connections here 1 " in sent[0][1],
      "a week before: one message, with how long")
w.tip = 23200
check(go()[0] == 0 and not w.news(), "and only one")
w.tip = 23998
rc, out = go()
check(rc == 0 and not w.news(), "one block before it takes effect: 'not active' is right")
w.tip, w.rule = 23999, dict(w.rule, active=True)
check(go()[0] == 0 and not w.news(), "active for the next block: nothing to say yet")
w.tip = 24000
rc, out = go()
sent = w.news()
check(rc == 0 and len(sent) == 1 and "Block 24,000 is here" in sent[0][0], "the block is there: said")
w.tip = 24001
check(go()[0] == 0 and not w.news(), "once")

print("a node that does not know the rule")
for rule, words in ((None, "without the post-quantum rule"), ({"height": 25000, "active": False}, "the rule at block 25000")):
    fresh()
    w.rule = rule
    rc, out = go()
    sent = w.news()
    check(rc == 0 and [k for _, _, k in sent if k.startswith("upgrade rule ")] and words in sent[0][1] and "about 12 days" in sent[0][1], words)
key = sent[0][2]
time.sleep(1.1)
go()
check(w.news()[0][2] == key, "ten minutes later it is the same problem, by name")
w.tip, w.refuse = 24100, True
check(go()[0] == 2, "Telegram refuses it: exit 2")
w.refuse = False
go()
check("pay nothing out" in w.news()[0][1], "past the block it asks for more than an update")
w.tip, w.rule = 22300, World().rule
rc, out = go()
sent = w.news()
check(rc == 0 and len(sent) == 1 and "🟢 This node knows the upgrade now" == sent[0][0], "updated: over")
check(go()[0] == 0 and not w.news(), "once")

print("a node that knows it and does not apply it")
fresh()
w.tip = 23999
rc, out = go()
sent = [s for s in w.news() if "does not apply" in s[0]]
check(len(sent) == 1 and "pay nothing out" in sent[0][1], "found at the block before, when it has to be on")

print("two chains")
fresh()
w.fork["two"] = "b"
rc, out = go()
sent = w.news()
check(len(sent) == 1 and "different chains" in sent[0][0] and "/two." in sent[0][1] and "/one" not in sent[0][1] and "2 of 3" in out, "one explorer has another block: said, and which one")
w.fork.clear()
w.gone.add("two")
rc, out = go()
check(rc == 0 and not w.news() and json.load(open(STATE, encoding="utf-8"))["open"], "it stops answering: that is not agreement, the problem stays open")
w.gone.clear()
w.refuse = True
check(go()[0] == 2, "it agrees again, Telegram refuses the news: exit 2")
w.refuse = False
rc, out = go()
sent = w.news()
check(rc == 0 and len(sent) == 1 and "on one chain again" in sent[0][0], "said on the next run")
w.fork["two"] = "b"
w.stale.add("two")
rc, out = go()
check(rc == 0 and not w.news() and "2 of 3" in out, "an explorer that says itself it is behind proves nothing")
w.stale.clear()
w.gone.update(("one", "two", "three"))
rc, out = go()
check(rc == 0 and not w.news() and "0 of 3" in out, "nor do three that do not answer")
w.gone.clear()
w.ibd = True
go()
check(not w.news(), "a node still downloading does not compare chains")

print("the node does not answer")
fresh()
w.down = True
rc, out = go()
check(rc == 3 and not w.sent and not os.path.exists(STATE), "exit 3, nothing said, nothing written")

print("Telegram refuses")
fresh()
w.tip, w.refuse = 23100, True
rc, out = go()
check(rc == 2 and "NOT DELIVERED" in out, "exit 2")
w.refuse = False
check(go()[0] == 0 and len(w.news()) == 1, "the next run says it")

print("coins on addresses nobody can protect")
PQ, V3, P2TR, ANCHOR = "5220" + "ab" * 32, "5320" + "ab" * 32, "5120" + "ab" * 32, "51024e73"
fresh()
w.paid[22205] = [("t1", 5.0, PQ), ("t2", 7.0, P2TR), ("t3", 1.0, ANCHOR), ("t4", 1.0, "6a20" + "ab" * 32), ("t5", 1.0, "52" + "20" + "ab" * 31)]
rc, out = go()
sent = w.news()
check(len(sent) == 1 and "5 PCN" in sent[0][1] and "transaction t1" in sent[0][1] and "Until block 24,000" in sent[0][1], "a pc1z output before the block is told, ordinary ones are not")
check(go()[0] == 0 and not w.news(), "once")
w.tip = 22209
w.paid[22209] = [("t6", 2.5, PQ)]
w.refuse = True
go()
w.refuse = False
w.tip = 22210
go()
check([s[1].split("transaction ")[1] for s in w.news()] == ["t6"], "one that Telegram refused is looked up again")
w.tip, w.rule = 24050, dict(w.rule, active=True)
w.paid.update({23999: [("old", 1.0, PQ)], 24000: [("new", 1.0, PQ), ("v3", 3.0, V3)]})
for _ in range(20):
    go()
keys = {s[2] for s in w.news()}
check(keys == {"upgrade early old", "upgrade early v3", "upgrade active"}, "from block 24,000 on pc1z is fine, unknown versions are not: %s" % sorted(keys))

print("only one host says the good news")
fresh()
m.ANNOUNCE = False
w.tip = 23100
w.paid[23099] = [("t9", 1.0, PQ)]
check(go()[0] == 0 and not w.sent, "the others keep quiet")
w.rule = None
go()
check(len(w.sent) == 1, "but not about trouble")
m.ANNOUNCE = True

print("the state file")
fresh()
os.makedirs(os.path.dirname(STATE), exist_ok=True)
for text in ('{"stage": "post_ok", "activation": 2800, "height": 4000}', "", "[]", '{"activation": 24000'):
    with open(STATE, "w") as fh:
        fh.write(text)
    rc, out = go()
    check(rc == 0 and not w.sent, "%r is not in the way" % text[:40])
w.tip = 23100
with open(STATE, "w") as fh:
    json.dump({"activation": 2800, "told": {"near": 1}, "open": {"rule": {"since": 1, "told": True}}}, fh)
go()
check([k for _, _, k in w.news()] == ["upgrade near"], "what was said about an earlier upgrade does not count for this one")

print("clock skew")
fresh()
w.timeoffset = 360
rc, out = go()
sent = w.news()
check(rc == 0 and len(sent) == 1 and "clock is out of sync" in sent[0][0] and "+360s" in sent[0][1], "peer time offset >= 300s alerts")
w.timeoffset = 0
rc, out = go()
sent = w.news()
check(rc == 0 and len(sent) == 1 and "🟢 This node's clock is back in sync" == sent[0][0], "offset back to 0 clears")
w.ntp = False
rc, out = go()
sent = w.news()
check(rc == 0 and len(sent) == 1 and "NTP is not synchronized" in sent[0][1], "NTP unsynced alerts")
w.ntp = True
rc, out = go()
sent = w.news()
check(rc == 0 and len(sent) == 1 and "🟢 This node's clock is back in sync" == sent[0][0], "NTP back in sync clears")

print("the real calls")
fake = os.path.join(TMP, "node.py")
with open(fake, "w") as fh:
    fh.write("import sys, json\nif sys.argv[1] == 'bad': sys.exit('error: no such call')\n"
             "print(json.dumps({'a': 1}) if sys.argv[1] == 'json' else 'abc' if sys.argv[1] == 'word' else '')\n")
m.CLI[:] = [sys.executable, fake]
check(real_node("json") == {"a": 1} and real_node("word") == "abc", "an object and a word")
try:
    real_node("bad")
    check(False, "an error is no answer")
except m.NoAnswer as e:
    check("no such call" in str(e), "an error is no answer")
note = os.path.join(TMP, "notify.py")
with open(note, "w") as fh:
    fh.write("import os, sys\nopen(%r, 'w', encoding='utf-8').write(os.environ['ALERT_KEY'] + '|' + sys.argv[1])\nsys.exit(int(os.environ.get('RC', 0)))\n" % os.path.join(TMP, "said"))
m.NOTIFY = "%s %s" % (sys.executable.replace("\\", "/"), note.replace("\\", "/"))
check(real_tell("🟢 subject", "body", "k 1") and open(os.path.join(TMP, "said"), encoding="utf-8").read() == "k 1|🟢 subject", "the notifier gets the text and the name of the problem")
os.environ["RC"] = "1"
check(not real_tell("s", "b", "k"), "and its refusal is heard")

print("ALL PASSED" if not FAILS else "%d FAILED" % len(FAILS))
sys.exit(1 if FAILS else 0)
