#!/usr/bin/env python3
"""The pool's watchers when the alert does not get through, and when it does; and which
pool gets the credit for a block.

    python watchers-test.py            the scripts in this folder
    POOL_DIR=<dir> python watchers-test.py    the copies in that directory

An alert that Telegram refused used to be recorded as sent: the watcher then stayed
quiet, and a lost block, a pool that records no shares or a DNS flip was never
reported at all. Here pcoin-notify is a fake that refuses or accepts on demand, the
clock is ours, and nothing leaves this machine.
"""
import contextlib
import csv
import decimal
import importlib.machinery
import importlib.util
import io
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.abspath(os.environ.get("POOL_DIR") or HERE)
FAILS = []


def check(cond, what):
    print("  %s %s" % ("ok  " if cond else "FAIL", what))
    if not cond:
        FAILS.append(what)


def load(name):
    loader = importlib.machinery.SourceFileLoader(name.replace("-", "_") + "_t", os.path.join(SRC, name))
    m = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
    loader.exec_module(m)
    return m


class Done:
    def __init__(self, rc=0, out="", err=""):
        self.returncode, self.stdout, self.stderr = rc, out, err


class World:
    """Stands in for subprocess: pcoin-notify, logger, systemctl and bitcoin-cli."""
    TimeoutExpired, SubprocessError = subprocess.TimeoutExpired, subprocess.SubprocessError
    CompletedProcess, PIPE, DEVNULL = subprocess.CompletedProcess, subprocess.PIPE, subprocess.DEVNULL

    def __init__(self, notify):
        self.notify, self.answer, self.sent, self.refused, self.restarts = notify, 0, [], [], 0

    def run(self, cmd, **kw):
        if cmd[0] == self.notify:
            if isinstance(self.answer, Exception):
                self.refused.append(cmd[1:3])
                raise self.answer
            (self.refused if self.answer else self.sent).append(cmd[1:3])
            return Done(self.answer)
        if cmd[0] == "systemctl":
            return Done(0, "%d\n" % self.restarts)
        if "getblocktemplate" in cmd:
            return Done(0, json.dumps({"bits": "1d0ae495"}))
        return Done(0)

    def take(self):
        got, self.sent = self.sent, []
        return got


class Clock:
    def __init__(self):
        self.t = time.time()

    def __getattr__(self, k):
        return getattr(time, k)

    def time(self):
        return self.t


def run(mod, argv=()):
    """→ exit code, whichever way the script ends."""
    old, sys.argv = sys.argv, ["x", *argv]
    try:
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            return mod.main() or 0
    finally:
        sys.argv = old


def state(path):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except OSError:
        return {}


def submit_watch(tmp):
    print("pcoin-pool-submit-watch")
    m = load("pcoin-pool-submit-watch")
    notify = sys.executable                      # any file that exists and is executable
    w, clock = World(notify), Clock()
    m.subprocess, m.time, m.NOTIFY = w, clock, notify
    m.LOG, m.DB, m.STATE = (os.path.join(tmp, n) for n in ("pool.log", "pool.sqlite", "submit.json"))
    db = sqlite3.connect(m.DB)
    db.execute("CREATE TABLE blocks(found_at)")
    db.execute("CREATE TABLE shares(at, weight, is_block)")
    db.execute("INSERT INTO blocks VALUES(?)", (int(clock.t * 1000) - 60_000,))
    db.commit()

    def log(*lines):
        with open(m.LOG, "a", encoding="utf-8", newline="\n") as f:
            f.write("".join(l + "\n" for l in lines))

    def step(minutes=5):
        clock.t += minutes * 60
        rc = run(m)
        return rc, w.take()

    log("submitblock threw: an old one, from before this watcher was installed")
    rc, got = step()
    check(rc == 0 and not got, "first run: history is not reported")
    log("height 100 block REJECTED by node: bad-cb-amount")
    w.answer = 1
    rc, got = step()
    check(rc != 0 and not got, "a lost block, Telegram refuses it: the run fails (exit %s)" % rc)
    w.answer = 0
    rc, got = step()
    check(rc == 0 and len(got) == 1 and "1 block(s)" in got[0][1] and "height 100" in got[0][1],
          "the next run finds the same lost block again and sends it")
    log("height 101 block REJECTED by node: bad-cb-amount")
    rc, got = step()
    check(rc == 0 and not got, "a second one five minutes later is kept back")
    log("height 102 block REJECTED by node: bad-cb-amount")
    step(20)
    rc, got = step(40)
    check(rc == 0 and len(got) == 1 and "2 block(s)" in got[0][1] and "height 101" in got[0][1]
          and "height 102" in got[0][1], "an hour after the first message the next one counts both")
    w.answer = subprocess.TimeoutExpired("x", 60)
    rc, got = step()
    check(rc != 0 and state(m.STATE).get("last_alert") not in ("", "ok"),
          "'finding blocks again' that does not arrive leaves the alert open")
    w.answer = 0
    rc, got = step()
    check(rc == 0 and len(got) == 1 and "again" in got[0][0], "and is sent by the next run")
    rc, got = step()
    check(rc == 0 and not got, "once")

    w.restarts, w.answer = 1, 1
    step()
    w.answer = 0
    rc, got = step()
    check(len(got) == 1 and "restarted 1 time" in got[0][1], "a restart whose alert was refused is reported by the next run")
    rc, got = step()
    check(rc == 0 and not got, "a restart alone needs no 'finding blocks again'")

    log("height 103 block REJECTED by node: at the end of the day")
    shutil.copy(m.LOG, m.LOG + ".1")             # logrotate, copytruncate
    open(m.LOG, "w").close()
    log("height 104 block REJECTED by node: in the new file")
    rc, got = step(61)
    check(len(got) == 1 and "height 103" in got[0][1] and "height 104" in got[0][1],
          "blocks lost around the log rotation are both found")
    step()

    os.rename(m.LOG, m.LOG + ".gone")
    w.answer = 1
    rcs = [step()[0] for _ in range(4)]
    check(rcs[:2] == [0, 0] and all(rcs[2:]), "an unreadable log: refused from the third run on, tried every time")
    w.answer = 0
    rc, got = step()
    check(rc == 0 and len(got) == 1 and "cannot see" in got[0][0], "then told once")
    rc, got = step()
    check(rc == 0 and not got, "and not repeated")
    db.close()


def share_watch(tmp):
    print("pcoin-pool-share-watch")
    m = load("pcoin-pool-share-watch")
    notify = sys.executable
    w, clock = World(notify), Clock()
    m.subprocess, m.time, m.NOTIFY = w, clock, notify
    m.STATE = os.path.join(tmp, "share.json")
    now = {"age": 5, "miners": 9}
    m.read_db = lambda: (clock.t - now["age"], 1000)
    m.read_miners = lambda: now["miners"]

    def step():
        clock.t += 120
        return run(m), w.take()

    check(step() == (0, []), "a healthy pool: quiet, exit 0")
    now["age"], w.answer = 900, 1
    rc, got = step()
    check(rc == 2 and state(m.STATE).get("verdict") == "ok", "not recording, Telegram refuses it: exit 2, still to be told")
    w.answer = 0
    rc, got = step()
    check(rc == 0 and len(got) == 1 and "NOT RECORDING" in got[0][0], "the next run tells it, exit 0")
    check(step() == (0, []), "the same verdict is not repeated and is not a failed unit")
    now["age"], w.answer = 5, 1
    rc, got = step()
    check(rc == 2 and state(m.STATE).get("verdict") == "stalled", "an all-clear that was refused stays to be told")
    w.answer = 0
    rc, got = step()
    check(rc == 0 and len(got) == 1 and "RECOVERED" in got[0][0], "and comes with the next run")


def window_watch(tmp):
    print("pcoin-pool-window-watch")
    m = load("pcoin-pool-window-watch")
    w = World(m.NOTIFY)
    m.subprocess, m.STATE = w, os.path.join(tmp, "window.json")
    cov = {"x": 3.0}
    m.read_window_n = lambda: (1_000_000, 500_000, 2)
    m.read_db = lambda: (int(cov["x"] * 1_000_000), True, 72.0)

    def step(x):
        cov["x"] = x
        return run(m), w.take()

    check(step(3.0) == (0, []), "enough shares: quiet")
    w.answer = 1
    rc, got = step(1.9)
    check(rc == 2 and state(m.STATE).get("verdict") == "ok", "thin, Telegram refuses it: exit 2, still to be told")
    w.answer = 0
    rc, got = step(1.9)
    check(rc == 0 and len(got) == 1 and "thin" in got[0][0], "the next run tells it, exit 0")
    quiet = [step(x) for x in (1.8, 1.7)]
    check(quiet == [(0, []), (0, [])], "a small move is not repeated")
    rc, got = step(1.6)
    check(rc == 0 and len(got) == 1 and "1.60x" in got[0][1], "a slow slide is told again once it adds up to a step")


def failover(tmp):
    print("pcoin-pool-failover")
    m = load("pcoin-pool-failover")
    w = World(m.NOTIFY)
    m.subprocess, m.STATE = w, os.path.join(tmp, "failover", "state.json")
    up, dns, slept = {m.PRIMARY: False, m.STANDBY: False}, {"content": m.PRIMARY}, []
    m.probe = lambda ip: up[ip]
    m.record = lambda st: dict(dns)

    def point(st, ip, dry):
        dns["content"] = ip
    m.point = point

    def step():
        rc = run(m, ["--once"])
        return w.take()

    w.answer = 1
    for _ in range(m.FAILS + 1):
        step()
    check(any("BOTH POOLS DOWN" in s for s, _ in w.refused), "both pools down: tried to say so")
    w.answer = 0
    got = step()
    check([s for s, _ in got] == ["BOTH POOLS DOWN"], "said once Telegram takes messages again (got %r)" % [s for s, _ in got])
    check(step() == [], "and only once")
    up[m.STANDBY], w.answer = True, 1
    step()
    check(dns["content"] == m.STANDBY, "the name moves whether or not the message arrives")
    w.answer = 0
    got = step()
    check([s for s, _ in got] == ["pool.pc.am FAILED OVER to pool2"], "the flip is reported by the next cycle")
    up[m.PRIMARY] = True
    got = []
    for _ in range(m.RECOVER + 1):
        got += step()
    check(dns["content"] == m.PRIMARY and [s for s, _ in got] == ["pool.pc.am back on the primary"]
          and "could not be delivered" not in got[0][1], "back on the primary, told at once")


class Node:
    """A node whose chain is the blocks we give it: [[(PCN, address), ...], ...]."""
    def __init__(self, blocks):
        self.blocks = [{"time": 1_790_000_000 + 600 * h, "tx": [{"vout": vout(outs)}]} for h, outs in enumerate(blocks)]

    def call(self, method, *p):
        if method == "getblockcount":
            return len(self.blocks) - 1
        if method == "getblockhash":
            return "%064x" % p[0]
        return self.blocks[int(p[0], 16)]        # getblockheader and getblock

    def batch(self, method, params):
        return [self.call(method, *p) for p in params]


def vout(outs):
    """What the node says about a coinbase, the empty witness commitment included."""
    return [{"value": decimal.Decimal(v), "scriptPubKey": {"address": a}} for v, a in outs] + [
        {"value": decimal.Decimal(0), "scriptPubKey": {"type": "nulldata"}}]


def distribution(tmp):
    print("pool-distribution and pcoin-pool-live")
    # In the repo they end in .py, on the server they are called pcoin-pool-distribution and pcoin-pool-live.
    here = [n for n in ("pool-distribution.py", "pcoin-pool-distribution", "pcoin-pool-live.py", "pcoin-pool-live")
            if os.path.exists(os.path.join(SRC, n))]
    os.environ["POOL_DISTRIBUTION"] = os.path.join(SRC, here[0])
    live = load(here[1])
    gen = live.gen
    kobold = "pc1q0e04zykd2pjk49l0q7kw35r509r9j45z07p8pq"
    chatlab = "pc1qrqzj8amev57ecsu7txcg69zthdwrhx45q0lkum"
    rabid = "pc1q85lry2j8n5yphq44mk86vc6u3rwygwlnc5ryc7"
    one, two = "pc1qminerone", "pc1qminertwo"
    cases = [
        ("the whole block to Kobold's address is Kobold's", [("50", kobold)], ("pool", "Kobold Pool", "kobold")),
        ("the whole block to anybody else is a solo block", [("50", one)], ("solo", "solo miners", "solo")),
        ("a 1% fee to ChatLab", [("31.2", one), ("18.3", two), ("0.5", chatlab)], ("pool", "ChatLab pool", "chatlab")),
        ("a 1% fee to Rabid Mining", [("31.2", one), ("18.3", two), ("0.5", rabid)], ("pool", "Rabid Mining pool", "rabid")),
        ("Rabid Mining's address alone is still a solo block", [("50", rabid)], ("solo", "solo miners", "solo")),
        ("the treasury alone is the project's own machine", [("50", gen.TREASURY)],
         ("solo", "project miners (solo, paid straight to the treasury address)", "own")),
        ("one satoshi to Kobold names nobody", [("49.99999999", one), ("0.00000001", kobold)], ("solo", "solo miners", "solo")),
        ("a fee to an address nobody has claimed", [("31.2", one), ("18.3", two), ("0.5", "pc1qnobody")],
         ("pool_unlabelled", "unlabelled pool, fee address pc1qnobody...nobody", "other")),
    ]
    for what, outs, want in cases:
        kind, label, _, _ = gen.classify(gen.coinbase_outputs({"tx": [{"vout": vout(outs)}]}), gen.KNOWN)
        got = (kind, label, live.party_id(kind, label))
        check(got == want, what if got == want else "%s (got %r)" % (what, got))
    names = {v[0] for v in list(gen.KNOWN.values()) + list(gen.WHOLE_BLOCK.values())}
    check(all(live.party_id("pool", n) != "other" for n in names) and
          {live.party_id("pool", n) for n in names} <= set(live.COLOR), "every named pool has its own line in the chart")

    gen.connect = lambda a: Node([outs for _, outs, _ in cases] * 7)
    rc = run(gen, ["--from-height", "0", "--to-height", "55", "--out-dir", tmp])
    with open(os.path.join(tmp, "summary.csv"), encoding="utf-8", newline="") as f:
        row = {r["party"]: r for r in csv.DictReader(f)}.get("Kobold Pool", {})
    check(rc == 0 and row.get("blocks") == "7" and row.get("kind") == "pool" and row.get("fee_address") == kobold
          and "issues/12" in row.get("attribution", ""), "the report counts Kobold's blocks and says where the name is from")
    check("issues/12" in state(os.path.join(tmp, "meta.json"))["labels_used"].get(kobold, {}).get("source", ""),
          "and so does meta.json")
    rc = run(live, ["--out-dir", tmp])
    doc = state(os.path.join(tmp, "distribution.json"))
    check(rc == 0 and {p["id"]: p["blocks"] for p in doc["parties"]} ==
          {"solo": 21, "kobold": 7, "chatlab": 7, "rabid": 7, "own": 7, "other": 7}, "the chart's numbers are the same")
    with open(os.path.join(tmp, "distribution-bars.svg"), encoding="utf-8") as f:
        check("Kobold Pool" in f.read(), "and Kobold is in the picture")


def main():
    for t in (submit_watch, share_watch, window_watch, failover, distribution):
        tmp = tempfile.mkdtemp(prefix="pool-watchers-")
        try:
            t(tmp)
        except Exception as e:
            check(False, "%s stopped: %s: %s" % (t.__name__, type(e).__name__, e))
        finally:
            shutil.rmtree(tmp, ignore_errors=True)
    print("%d failed" % len(FAILS) if FAILS else "all passed")
    return 1 if FAILS else 0


if __name__ == "__main__":
    sys.exit(main())
