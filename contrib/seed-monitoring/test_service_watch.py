#!/usr/bin/env python3
"""pcoin-service-watch: a report that stopped arriving is a service that is down,
and a server that stopped sending its list of jobs may have stopped every alarm.

    python test_service_watch.py

No network: only the report checks are run, against files this test writes.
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

# The list of jobs every server sends the admin panel every half hour.
m.SERVICES, m.REPORTS, m.ONLY = [], [], []
m.JOBS_FILE = os.path.join(TMP, "jobs.json")


def jobs(minutes=5, raw=None, **hosts):
    """What the panel has from two servers, `minutes` old unless changed."""
    iso = lambda ago: time.strftime("%Y-%m-%dT%H:%M:%S.123Z", time.gmtime(time.time() - ago * 60))
    d = {"198.51.100.1": {"at": iso(minutes), "timers": []}, "198.51.100.2": {"at": iso(minutes), "timers": []}}
    d.update({k.replace("_", "."): ({"at": iso(v)} if isinstance(v, (int, float)) else v) for k, v in hosts.items()})
    with open(m.JOBS_FILE, "w", encoding="utf-8") as fh:
        fh.write(json.dumps(d) if raw is None else raw)


jobs()
rc, out = rounds(1)
check(rc == 0 and "all 2 services are answering" in out and "jobs:198.51.100.2" in out, "every server in the file is looked at")
jobs(125)
check(rounds(2)[0] == 0, "a report two hours old can be bad luck")
jobs(**{"198.51.100.2": 135})
rc, out = rounds(1)
check(rc == 0 and "BAD" in out, "over the limit: the first round only notes it")
rc, out = rounds(1)
check(rc == 1 and "NOT ANSWERING: 1 of 2 -- jobs:198.51.100.2 (no new report for 135 minutes" in out,
      "the second round fails and names the server")
jobs()
check(rounds(1)[0] == 0, "it reports again: over")
jobs(**{"203.0.113.7": 5})
check("all 3 services" in rounds(1)[1], "a new server is expected as soon as it has reported once")
for what, entry in (("without a time", {"timers": []}), ("with a time that is no date", {"at": "yesterday"}), ("that is null", None)):
    jobs(**{"198.51.100.1": entry})
    rc, out = rounds(2)
    check(rc == 1 and "jobs:198.51.100.1 (" in out, "a server's entry %s is not a fresh report" % what)
    jobs()
    rounds(1)
for what, raw in (("empty", "{}"), ("damaged", '{"198.51.100.1": {"at"'), ("a number", "7"), ("null", "null")):
    jobs(raw=raw)
    rc, out = rounds(2)
    check(rc == 1 and "jobs:file (no such report in " in out, "the file is %s: that is a failure, not zero servers to check" % what)
    jobs()
    rounds(1)
os.remove(m.JOBS_FILE)
rc, out = rounds(2)
check(rc == 1 and "jobs:file (" in out, "the file is gone: said")
m.JOBS_FILE = ""
m.SERVICES = []
rc, out = rounds(1)
check(rc == 0 and "jobs:" not in out, "a host without SERVICE_JOBS does not look for it")

print("\n%s" % ("ALL PASSED" if not FAILS else "%d FAILED:\n  %s" % (len(FAILS), "\n  ".join(FAILS))))
sys.exit(1 if FAILS else 0)
