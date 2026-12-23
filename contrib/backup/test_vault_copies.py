#!/usr/bin/env python3
"""The copies in the vaults: they arrive, they stay as they are, and a missing one is told.

    python3 test_vault_copies.py

Linux only (rsync with rrsync). Nothing leaves this machine: `ssh` is a script that
runs the same read-only rrsync here that the backup server runs for this key.
"""
import importlib.machinery
import importlib.util
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from contextlib import redirect_stdout
from pathlib import Path

SRC = Path(os.environ.get("BACKUP_SRC", Path(__file__).resolve().parent))
FAILS = []
FAKE_SSH = r'''#!/bin/bash
[ -e "$FAKE/down" ] && { echo "ssh: connect to host far port 22: Connection timed out" >&2; exit 255; }
while [ $# -gt 0 ]; do case $1 in -i|-o|-l) shift 2 ;; -*) shift ;; *) shift; break ;; esac; done
SSH_ORIGINAL_COMMAND="$*" exec rrsync -ro "$FAKE/outbox"
'''
FAKE_NOTIFY = '''#!/bin/bash
[ -e "$FAKE/refuse" ] && exit 1
printf '%s\\n' "$ALERT_KEY" >> "$FAKE/keys"
printf '%s\\n%s\\n=====\\n' "$1" "$2" >> "$FAKE/sent"
'''


def check(cond, what):
    print("  %s %s" % ("ok  " if cond else "FAIL", what))
    if not cond:
        FAILS.append(what)


def stamp(days):
    return time.strftime("%Y%m%dT%H%M%SZ", time.gmtime(time.time() - days * 86400))


with tempfile.TemporaryDirectory(prefix="vault-") as tmp:
    tmp = Path(tmp)
    (tmp / "bin").mkdir()
    (tmp / "outbox").mkdir(mode=0o700)
    for name, text in (("ssh", FAKE_SSH), ("notify", FAKE_NOTIFY)):
        (tmp / "bin" / name).write_text(text)
        (tmp / "bin" / name).chmod(0o755)
    first = dict(dir=str(tmp / "vault" / "server-copies"), name="first vault", key="/no/key", **{"from": "root@far"})
    conf = tmp / "conf.json"
    conf.write_text(json.dumps(first))
    os.environ.update(FAKE=str(tmp), PATH="%s:%s" % (tmp / "bin", os.environ["PATH"]), VAULT_COPIES_CONF=str(conf),
                      VAULT_COPIES_STATE=str(tmp / "state" / "told"), PCOIN_NOTIFY=str(tmp / "bin" / "notify"))
    loader = importlib.machinery.SourceFileLoader("copies_under_test", str(SRC / "pcoin-vault-copies"))
    loader.path_stats = lambda p: (_ for _ in ()).throw(OSError())      # leave no __pycache__ behind
    m = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
    loader.exec_module(m)
    top, outbox = Path(first["dir"]), tmp / "outbox"

    def go(job):
        out = io.StringIO()
        old = os.umask(0o077)
        try:
            with redirect_stdout(out):
                rc = m.main(job)
        finally:
            os.umask(old)
        return rc, out.getvalue()

    def sent():
        f = tmp / "sent"
        text = f.read_text() if f.exists() else ""
        f.unlink(missing_ok=True)
        return text

    def put(name, days, body=b"Salted__" + b"x" * 50, ext="sqlite.gz.enc"):
        (outbox / name).mkdir(exist_ok=True)
        f = outbox / name / ("%s-%s.%s" % (name, stamp(days), ext))
        f.write_bytes(body)
        return f.name

    print("they arrive")
    a, b = put("exchange", 0.1), put("private-market", 0.1, ext="tar.gz.enc")
    (outbox / "exchange" / "half.part").write_text("x")
    rc, out = go("run")
    check(rc == 0 and "2 new copies" in out and not sent(), "both, and nothing is said: %s" % out.strip())
    check(sorted(p.name for p in top.rglob("*") if p.is_file()) == sorted([a, b]), "only finished copies")
    check(all(oct(p.stat().st_mode)[-2:] == "00" for p in [top, *top.rglob("*")]), "readable by root only")

    print("what is here stays as it is")
    (outbox / "exchange" / a).write_bytes(b"Salted__somebody else wrote this")
    (outbox / "private-market" / b).unlink()
    rc, out = go("run")
    check((top / "exchange" / a).read_bytes().endswith(b"xxx") and (top / "private-market" / b).exists(), "a changed copy does not replace it, a deleted one stays")
    r = subprocess.run(["rsync", "-t", "-e", "ssh", str(conf), "root@far:/exchange/"], capture_output=True, text=True)
    check(r.returncode != 0 and not (outbox / "exchange" / "conf.json").exists(), "that key cannot write to the backup server: %s" % r.stderr.strip().splitlines()[0][:80])

    print("only encrypted files")
    c = put("exchange", 0, b"SQLite format 3\0 customers")
    rc, out = go("run")
    text = sent()
    check(rc == 0 and not (top / "exchange" / c).exists() and c in text and "without encryption" in text, "a readable one is removed again and told")
    (outbox / "exchange" / c).unlink()

    print("one that stops arriving")
    for p in list(top.rglob("*.enc")):
        p.rename(p.with_name(re.sub(r"\d{8}T\d{6}Z", stamp(3), p.name)))
    rc, out = go("list")
    check(rc == 0 and out.count("3 days old") == 2, "both are three days old now: %s" % out.split("\n")[0])
    for p in outbox.rglob("*"):
        p.is_file() and p.unlink()
    put("private-market", 0, ext="tar.gz.enc")
    (tmp / "refuse").touch()
    rc, out = go("run")
    check(rc == 2 and "NOT DELIVERED" in out, "Telegram refuses: exit 2")
    (tmp / "refuse").unlink()
    rc, out = go("run")
    text = sent()
    check(rc == 0 and "🟡 Copies in the first vault are missing" in text and "• exchange: newest copy 3 days old" in text
          and "private-market" not in text and "nothing newer" in text and "What to do:" in text, "the next run says which, since when, why")
    (tmp / "down").touch()
    go("run")
    check("Connection timed out" in sent(), "the backup server is down: that is the reason given")
    (tmp / "down").unlink()
    put("exchange", 0)
    rc, out = go("run")
    check(rc == 0 and "🟢" in sent(), "over: said")
    rc, out = go("run")
    check(rc == 0 and not sent(), "once")
    (tmp / "down").touch()
    rc, out = go("run")
    check(rc == 0 and not sent() and "Connection timed out" in out, "one failed night is written down, not told")
    (tmp / "down").unlink()

    print("the second vault")
    conf.write_text(json.dumps(dict(dir=str(top), name="second vault")))
    before = sorted(p.name for p in top.rglob("*.enc"))
    put("exchange", -0.001)
    rc, out = go("check")
    check(rc == 0 and sorted(p.name for p in top.rglob("*.enc")) == before and not sent(), "only looks: %s" % out.strip())
    shutil.move(top / "exchange", top / "exchange.retired")
    (top / "labels").mkdir()
    go("check")
    text = sent()
    check("exchange" not in text and "• labels: no copy at all" in text and "vault-mirror.log" in text, "an empty folder is told, a retired set is not")
    shutil.move(top, tmp / "gone")
    go("check")
    check("there is not one copy here" in sent(), "a folder that is gone is not 'nothing to check'")
    check(go("run")[0] == 1, "no server to fetch from: 'run' is not configured there")
    conf.unlink()
    rc, out = go("check")
    check(rc == 1 and "NOT CONFIGURED" in out, "no settings file at all: %s" % out.strip()[-40:])

    print("what is kept")
    names = sorted(("pool-%s.sqlite.gz.enc" % stamp(d + 0.01) for d in range(0, 400)), key=m.when, reverse=True)
    drop = m.not_needed(names, time.time())
    keep = [n for n in names if n not in drop]
    old = [n for n in keep if time.time() - m.when(n) > 60 * 86400]
    months = [n[5:11] for n in old]
    check(keep[:60] == names[:60] and len(months) == len(set(months)) and 10 <= len(months) <= 13, "60 days, then one a month: %d of 400" % len(keep))
    check(m.not_needed(keep, time.time()) == [] and m.not_needed(names[300:330], time.time()) == [], "running it again takes nothing more, and the last 30 always stay")

print("%s" % ("ALL PASSED" if not FAILS else "%d FAILED" % len(FAILS)))
sys.exit(1 if FAILS else 0)
