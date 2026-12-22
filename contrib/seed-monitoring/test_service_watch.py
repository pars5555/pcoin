#!/usr/bin/env python3
"""pcoin-service-watch: a report that stopped arriving is a service that is down.

    python test_service_watch.py

No network: only the report checks are run, against a state file this test writes.
"""
import json
import os
import sys
import tempfile
import time

TMP = tempfile.mkdtemp(prefix="servicewatch-")
os.environ.update(SERVICE_STATE=os.path.join(TMP, "state.json"), SERVICE_REPORTS=os.path.join(TMP, "ops.json"),
                  SERVICE_ONLY="report:network,report:pool,report:pool2", SERVICE_MAINT_DIR=TMP)
from test_alert_delivery import FAILS, check, load, run_main          # noqa: E402

m = load("pcoin-service-watch")


def reports(minutes=5, **change):
    """The dashboard's state file, every report `minutes` old unless changed."""
    t = time.time() - minutes * 60
    d = {"peers": {"at": time.strftime("%Y-%m-%d %H:%M UTC", time.gmtime(t))},
         "pools": {"pool.pc.am": {"at": int(t)}, "pool2.pc.am": {"at": int(t * 1000)}}}
    for k, v in change.items():
        if k == "pool":
            d["pools"]["pool.pc.am"] = v
        else:
            d[k] = v
    with open(os.environ["SERVICE_REPORTS"], "w", encoding="utf-8") as fh:
        json.dump(d, fh)


def rounds(n):
    for _ in range(n):
        rc, out = run_main(m)
    return rc, out


reports()
rc, out = rounds(1)
check(rc == 0 and "all 3 services are answering" in out, "three fresh reports, in three ways of writing the time")
reports(pool={"at": int(time.time()) - 8 * 86400})
rc, out = rounds(1)
check(rc == 0 and "BAD" in out, "a report eight days old: the first round only notes it")
rc, out = rounds(1)
check(rc == 1 and "report:pool (no new report for 11520 minutes" in out.strip().split("\n")[-1] + out,
      "the second round fails, and names it")
check("NOT ANSWERING: 1 of 3" in out, "the other two are fine")
reports()
check(rounds(1)[0] == 0, "it arrives again: over")
for what, change in (("without a time", {"pool": {}}), ("with a time that is no date", {"pool": {"at": "soon"}}),
                     ("gone from the file", {"pools": {}}), ("as true instead of a time", {"pool": {"at": True}})):
    reports(**change)
    rc, out = rounds(2)
    check(rc == 1 and "report:pool (" in out, "a report %s is not a fresh one" % what)
    reports()
    rounds(1)
os.remove(os.environ["SERVICE_REPORTS"])
rc, out = rounds(2)
check(rc == 1 and "NOT ANSWERING: 3 of 3" in out, "the state file is gone: all three are named")
m.REPORTS_FILE = ""
rc, out = rounds(1)
check(rc == 0 and "report:" not in out, "a host without SERVICE_REPORTS does not look for them")

print("\n%s" % ("ALL PASSED" if not FAILS else "%d FAILED:\n  %s" % (len(FAILS), "\n  ".join(FAILS))))
sys.exit(1 if FAILS else 0)
