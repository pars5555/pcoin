#!/usr/bin/env python3
"""pcoin-wpcnpay-watch: an outage is on record as told only once it was told.   python watch-test.py"""
import contextlib
import importlib.machinery
import importlib.util
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time

SRC = os.environ.get("WPCNPAY_WATCH") or os.path.join(os.path.dirname(os.path.abspath(__file__)), "pcoin-wpcnpay-watch")
FAILS = []


def check(cond, what):
    print("  %s %s" % ("ok  " if cond else "FAIL", what))
    if not cond:
        FAILS.append(what)


tmp = tempfile.mkdtemp(prefix="wpcnpay-watch-")
loader = importlib.machinery.SourceFileLoader("wpcnpay_watch_t", SRC)
m = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
loader.exec_module(m)
m.STATE, m.CONF, m.NOTIFY = os.path.join(tmp, "state.json"), os.path.join(tmp, "none"), sys.executable
clock = {"t": 1_800_000_000}
health = {"v": ("up", 200, "ok")}
sent, answer = [], {"rc": 0}


class Clock:
    def __getattr__(self, k):
        return getattr(time, k)

    def time(self):
        return clock["t"]

    def sleep(self, s):
        pass


def fake_run(cmd, **kw):
    if answer["rc"]:
        return type("R", (), {"returncode": answer["rc"]})
    sent.append((cmd[1], cmd[2]))
    return type("R", (), {"returncode": 0})


m.time, m.probe = Clock(), lambda url, timeout=0: health["v"]


def step():
    """Two minutes later: → (exit code, what was sent)."""
    clock["t"] += 120
    del sent[:]
    real, subprocess.run = subprocess.run, fake_run
    old, sys.argv = sys.argv, ["x"]
    try:
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            return m.main() or 0, list(sent)
    finally:
        subprocess.run, sys.argv = real, old


def state():
    return json.load(open(m.STATE, encoding="utf-8"))


try:
    check(step() == (0, []), "up: quiet")
    health["v"], answer["rc"] = ("down", 521, "the origin refuses"), 1
    rc, got = step()
    check(rc != 0 and state()["state"] == "up", "down, Telegram refuses it: the run fails, still to be told")
    for _ in range(4):
        step()
    answer["rc"] = 0
    rc, got = step()
    check(rc == 0 and len(got) == 1 and "DOWN" in got[0][0], "told by the first run that gets through")
    check(step() == (0, []), "and not repeated while it stays down")
    health["v"] = ("up", 200, "ok")
    rc, got = step()
    check(len(got) == 1 and "back" in got[0][0] and "after 14 minute(s)" in got[0][1],
          "the all-clear counts from when it went down, not from when the alert got through (%r)"
          % (got[0][1][:80] if got else None))
    check(step() == (0, []) and "seen" not in state(), "then quiet again")
finally:
    shutil.rmtree(tmp, ignore_errors=True)
print("%d failed" % len(FAILS) if FAILS else "all passed")
sys.exit(1 if FAILS else 0)
