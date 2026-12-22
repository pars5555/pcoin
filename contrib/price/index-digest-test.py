#!/usr/bin/env python3
"""pcoin-index-shadow: the digest counts as sent when it is in the channel, and it
says when the price has stopped following the market.   python index-digest-test.py"""
import contextlib
import csv
import importlib.machinery
import importlib.util
import io
import json
import os
import shutil
import sys
import tempfile
import time

SRC = os.environ.get("INDEX_SHADOW") or os.path.join(os.path.dirname(os.path.abspath(__file__)), "pcoin-index-shadow")
FAILS = []


def check(cond, what):
    print("  %s %s" % ("ok  " if cond else "FAIL", what))
    if not cond:
        FAILS.append(what)


tmp = tempfile.mkdtemp(prefix="index-digest-")
loader = importlib.machinery.SourceFileLoader("index_shadow_t", SRC)
m = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
loader.exec_module(m)
m.DIR, m.CSV, m.STATE = tmp, os.path.join(tmp, "shadow.csv"), os.path.join(tmp, "state.json")
NOON = int(time.time()) // 86400 * 86400 + 12 * 3600
now = {"t": NOON}


class Clock:
    def __getattr__(self, k):
        return getattr(time, k)

    def time(self):
        return now["t"]


class Sub:
    SubprocessError = m.subprocess.SubprocessError
    rc, texts = 0, []

    def run(self, cmd, **kw):
        self.texts.append(cmd[2])
        return type("R", (), {"returncode": self.rc})


sub = Sub()
m.time, m.subprocess = Clock(), sub
feed = {"index": 0.02, "last": 0.0138, "use": True}
m.price_full = lambda: {"creditRateUsd": feed["index"], "sellPriceUsd": 0.03,
                        "index": {"usd": feed["index"], "state": "held", "seq": 7, "inUse": feed["use"]}}
m.get = lambda url: ({"points": []} if "history" in url
                     else {"stats": {"bestBidUsd": "0.009", "bestAskUsd": "0.0138", "lastPriceUsd": str(feed["last"])}})


def history(days_ago_moved):
    with open(m.CSV, "w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=m.COLS)
        w.writeheader()
        for d in range(60, 0, -1):
            w.writerow({"at": NOON - d * 86400, "index_usd": 0.02 if d <= days_ago_moved else 0.021,
                        "index_state": "held", "credit_rate_usd": 0.02, "ex_last_usd": 0.0138})


def run():
    del sub.texts[:]
    old, sys.argv = sys.argv, ["x"]
    try:
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            return m.main() or 0
    finally:
        sys.argv = old


def day():
    try:
        return json.load(open(m.STATE, encoding="utf-8")).get("last_digest_day")
    except OSError:
        return None


try:
    history(50)
    sub.rc = 1
    rc = run()
    check(rc != 0 and len(sub.texts) == 1 and day() is None, "refused: the run fails and the day is not done")
    sub.rc = 0
    rc = run()
    check(rc == 0 and len(sub.texts) == 1 and day(), "the next run sends it")
    text = sub.texts[0]
    check("50 days ago" in text and "STUCK" in text and "31% below" in text and "What to do" in text,
          "50 days without a move and the exchange 31% lower: it says the price is stuck")
    check("Exit criteria" not in text and "shadow day" not in text, "nothing about the trial that ended in September")
    check(run() == 0 and not sub.texts, "once a day")
    now["t"] += 86400
    history(3)
    check(run() == 0 and "STUCK" not in sub.texts[0] and "Last moved" in sub.texts[0], "moved lately: not stuck")
    now["t"] += 86400
    history(50)
    feed["last"] = 0.0195
    check(run() == 0 and "STUCK" not in sub.texts[0], "the exchange trades close to it: not stuck")
    now["t"] += 86400
    feed["use"] = False
    check(run() == 0 and "Exit criteria" in sub.texts[0], "not in use: the trial's own text")
finally:
    shutil.rmtree(tmp, ignore_errors=True)
print("%d failed" % len(FAILS) if FAILS else "all passed")
sys.exit(1 if FAILS else 0)
