#!/usr/bin/env python3
"""Unit tests for contrib/wpcn/pcoin-price-watch (no network, no BSC RPC)."""
import importlib.machinery
import importlib.util
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
PATH = os.path.join(HERE, "pcoin-price-watch")
loader = importlib.machinery.SourceFileLoader("pcoin_price_watch", PATH)
spec = importlib.util.spec_from_loader(loader.name, loader)
m = importlib.util.module_from_spec(spec)
loader.exec_module(m)

fails = 0


def check(ok, msg):
    global fails
    if ok:
        print("  ok  ", msg)
    else:
        fails += 1
        print("  FAIL", msg)


now = 1800000000
day = 86400

print("check_index_move")
pct, ref, hist = m.check_index_move([], now, 0.020)
check(pct is None and ref is None and hist == [[now, 0.020]], "first sample records baseline quietly")

pct, ref, hist = m.check_index_move(hist, now + 600, 0.020)
check(pct is None and len(hist) == 1, "unchanged sample within 1h does not bloat history")

pct, ref, hist = m.check_index_move(hist, now + 3700, 0.020)
check(pct is None and len(hist) == 2, "unchanged sample after 1h appends")

pct, ref, hist = m.check_index_move(hist, now + day, 0.024)
check(pct is None, "+20% move stays quiet (under 25%)")

pct, ref, hist = m.check_index_move(hist, now + 2 * day, 0.026)
check(pct is not None and abs(pct - 30.0) < 0.01 and ref == 0.020, "+30% rise within 7d fires")

pct, ref, hist = m.check_index_move([[now - day, 0.020]], now, 0.014)
check(pct is not None and abs(pct - (-30.0)) < 0.01 and ref == 0.020, "-30% drop within 7d fires")

pct, ref, hist = m.check_index_move([[now - 8 * day, 0.040], [now - day, 0.020]], now, 0.019)
check(pct is None and len(hist) == 2 and hist[0][1] == 0.020, "entries older than 7d are pruned")

pct, ref, hist = m.check_index_move([[now - day, 0.020]], now, None)
check(pct is None and len(hist) == 1, "None price keeps history intact")

print("ALL PASSED" if not fails else "%d FAILED" % fails)
sys.exit(1 if fails else 0)
