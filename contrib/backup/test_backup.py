#!/usr/bin/env python3
"""The backups: a finished copy is a good copy, and a missing one is told.

    python3 test_backup.py [part ...]       parts: run second check vaults vault

Linux only (flock, GNU tar, openssl). Nothing leaves this machine: `ssh` is a
script that runs the command here, the notifier writes to a file, and every path
is in a temporary folder.
"""
import fnmatch
import gzip
import importlib.machinery
import importlib.util
import io
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
import time
import traceback
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

HERE = Path(__file__).resolve().parent
SRC = Path(os.environ.get("BACKUP_SRC", HERE))
FAILS = []
SECRET = "test phrase with 'quotes' and $signs"

FAKE_SSH = r'''#!/bin/bash
printf '%s\n' "$*" >> "$FAKE/ssh.log"
for a; do case $a in root@*) host=${a#root@} ;; esac; cmd=$a; done
if grep -qx "$host" "$FAKE/down" 2>/dev/null; then
    echo "ssh: connect to host $host port 22: Connection timed out" >&2; exit 255
fi
if [ -x "$FAKE/answer" ]; then "$FAKE/answer" "$cmd"; exit; fi
bash -c "$cmd"; rc=$?
[ -s "$FAKE/exit" ] && rc=$(cat "$FAKE/exit")
exit $rc
'''
FAKE_OPENSSL = '''#!/bin/bash
printf '%s\\n' "$*" >> "$FAKE/openssl.log"
exec {openssl} "$@"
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


class Bench:
    """One temporary world: live files, fakes on PATH, and the script loaded against them."""

    def __init__(self, tmp):
        self.tmp = Path(tmp)
        self.live, self.fake, self.dest = self.tmp / "live", self.tmp / "fake", self.tmp / "dest"
        for d in (self.live, self.fake, self.tmp / "bin"):
            d.mkdir()
        openssl = shutil.which("openssl")
        for name, text in (("ssh", FAKE_SSH), ("openssl", FAKE_OPENSSL.replace("{openssl}", openssl)), ("notify", FAKE_NOTIFY)):
            f = self.tmp / "bin" / name
            f.write_text(text)
            f.chmod(0o755)
        conf = self.tmp / "vault.conf"
        conf.write_text("# a comment\nTG_TOKEN=x\nENC_PASS=\"%s\"   # quoted\n" % SECRET.replace("$", "\\$"))
        os.environ.update(FAKE=str(self.fake), PATH="%s:%s" % (self.tmp / "bin", ORIGINAL_PATH), BACKUP_DIR=str(self.dest),
                          BACKUP_CONF=str(conf), PCOIN_NOTIFY=str(self.tmp / "bin" / "notify"), BACKUP_PAUSE="0",
                          BACKUP_OUTBOX=str(self.tmp / "outbox"), BACKUP_PRIVATE=str(self.tmp / "private.json"))
        (self.tmp / "private.json").write_text("[]")
        self.conf = conf
        loader = importlib.machinery.SourceFileLoader("backup_under_test", str(SRC / "pcoin-backup-pull"))
        loader.path_stats = lambda p: (_ for _ in ()).throw(OSError())      # leave no __pycache__ behind
        self.m = m = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
        loader.exec_module(m)
        m.SECOND_DIR = str(self.tmp / "second")
        m.ELSEWHERE = []

        db = sqlite3.connect(self.live / "ledger.sqlite")
        db.executescript("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;"
                         "CREATE TABLE accounts (id INTEGER PRIMARY KEY, name TEXT);"
                         "CREATE TABLE ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, amount INTEGER);"
                         "CREATE INDEX by_amount ON ledger(amount);")
        db.executemany("INSERT INTO accounts (name) VALUES (?)", [("a",), ("b",)])
        db.executemany("INSERT INTO ledger (amount) VALUES (?)", [(i,) for i in range(500)])
        db.commit()
        self.db = db                                # stays open: the newest rows are only in the -wal file
        now = int(time.time() * 1000)
        pool = sqlite3.connect(self.live / "pool.sqlite")
        pool.executescript("CREATE TABLE shares (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, miner TEXT);"
                           "CREATE INDEX shares_at ON shares(at);"
                           "CREATE TABLE blocks (hash TEXT PRIMARY KEY, height INTEGER);"
                           "CREATE TABLE payouts (height INTEGER, miner TEXT, amount INTEGER, PRIMARY KEY (height, miner));"
                           "PRAGMA user_version = 7;")
        pool.executemany("INSERT INTO shares (at, miner) VALUES (?, ?)",
                         [(now - 100000_000, "old")] * 35 + [(now - 18000_000, "mid")] * 5 + [(now - 3600_000, "new")] * 10)
        pool.execute("DELETE FROM shares WHERE id = 50")                    # the counter is past the newest row
        pool.executemany("INSERT INTO blocks VALUES (?, ?)", [("aa", 1), ("bb", 2)])
        pool.executemany("INSERT INTO payouts VALUES (?, ?, ?)", [(1, "m1", 49 * 10**8), (2, "é", 2**53 + 1)])
        pool.commit()
        pool.close()
        (self.live / "desk").mkdir()
        self.put("desk/requests.json", '{"1": {"pcn": 5}}')
        self.put("desk/state.json", '{"seen": ["x"]}')
        self.put("desk/state.json.bak-1", "not json at all")
        self.put("desk/answers.jsonl", '{"a": 1}\n{"b": ')              # a line being written: fine
        rel = str(self.live).lstrip("/")
        m.SETS = [
            dict(name="exchange", says="the exchange", second=True, kind="sqlite", host="h1",
                 path="$(printf %%s \"%s/ledger.sqlite\")" % self.live, rows=("accounts",), grows=("ledger",)),
            dict(name="pool2", says="the second pool", kind="sqlite", host=None, path=str(self.live / "pool.sqlite"),
                 newest={"shares": ("at", 24)}, rows=("blocks", "payouts"), grows=("blocks",)),
            dict(name="wrap-desk", says="the wrap desk", kind="tar", host="h2", paths=rel + "/desk",
                 need=(rel + "/desk/requests.json",)),
            dict(name="labels", says="the labels", kind="json", host="h2", need=("fleet",),
                 program="print('{\"fleet\": {\"a\": 1, \"b\": 2}}')"),
        ]
        self.rel = rel

    def put(self, name, text):
        (self.live / name).write_text(text)

    def go(self, job):
        out = io.StringIO()
        old = os.umask(0o077)
        try:
            with redirect_stdout(out), redirect_stderr(out):
                rc = getattr(self.m, job)()
        finally:
            os.umask(old)
        return rc, out.getvalue()

    def copies(self, name):
        return self.m.finished(self.dest / name)

    def newest(self, name):
        return gzip.decompress((self.dest / name / self.copies(name)[0]).read_bytes())

    def error(self, name, which=".last-error"):
        return self.m.note(self.dest / name, which)

    def sent(self):
        f = self.fake / "sent"
        text = f.read_text() if f.exists() else ""
        f.unlink(missing_ok=True)
        return [t for t in text.split("=====\n") if t]

    def age(self, name, hours):
        """Leave a set with one copy, and that one this old."""
        d, (newest, *older) = self.dest / name, self.copies(name)
        stamp = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime(time.time() - hours * 3600))
        for n in older:
            (d / n).unlink()
        (d / newest).rename(d / ("%s-%s.%s" % (name, stamp, newest.split(".", 1)[1])))
        if (d / ".second").exists():
            (d / ".second").write_text(stamp)


ORIGINAL_PATH = os.environ["PATH"]


def part_run(b):
    print("every set arrives, opened and named")
    rc, out = b.go("run")
    check(rc == 0 and out.count("OK   ") == 4 and "FAIL" not in out, "four sets, four copies: %s" % out.strip().replace("\n", " | ")[:400])
    check(all(len(b.copies(s["name"])) == 1 for s in b.m.SETS), "each under its final name")
    left = [f for f in b.dest.rglob("*") if f.name.endswith(".part") or ".work" in f.name]
    check(not left, "no work files left")
    check(all(oct(f.stat().st_mode)[-2:] == "00" for f in b.dest.rglob("*")), "nobody but root may read them")

    (b.tmp / "back.sqlite").write_bytes(b.newest("exchange"))
    r = sqlite3.connect(b.tmp / "back.sqlite")
    check(r.execute("SELECT count(*), sum(amount) FROM ledger").fetchone() == (500, sum(range(500)))
          and r.execute("SELECT name FROM sqlite_master WHERE type='index'").fetchone() == ("by_amount",),
          "the exchange copy opens as a file of its own, with the rows that were only in the write-ahead log")
    check(r.execute("PRAGMA journal_mode").fetchone()[0] == "delete", "and does not ask for a log it came without")
    r.close()

    (b.tmp / "pool.sqlite").write_bytes(b.newest("pool2"))
    r = sqlite3.connect(b.tmp / "pool.sqlite")
    check(r.execute("SELECT count(*), min(miner) FROM shares").fetchone() == (14, "mid"), "the pool copy has the last day's shares only")
    check(r.execute("SELECT * FROM payouts ORDER BY height").fetchall() == [(1, "m1", 49 * 10**8), (2, "é", 2**53 + 1)],
          "and every payout, to the last digit")
    check(r.execute("SELECT seq FROM sqlite_sequence").fetchall() == [(50,)] and r.execute("PRAGMA user_version").fetchone() == (7,),
          "its row numbers go on where they were")
    r.close()

    with tarfile.open(fileobj=io.BytesIO(b.newest("wrap-desk"))) as t:
        names = {n.rsplit("/", 1)[-1] for n in t.getnames()}
    check({"requests.json", "state.json", "answers.jsonl"} <= names and "state.json.bak-1" not in names, "the archive has the live files, not the old ones")
    check(json.loads(b.newest("labels")) == {"fleet": {"a": 1, "b": 2}}, "the labels are what was printed")

    print("a copy that is not good never gets a good name")
    before = {s["name"]: b.copies(s["name"]) for s in b.m.SETS}

    def refused(name, why, what):
        time.sleep(1.1)                                             # names carry the second
        rc, out = b.go("run")
        check(rc == 0 and b.copies(name) == before[name] and why in b.error(name), "%s -> %s" % (what, b.error(name) or out[:300]))
        for s in b.m.SETS:
            if s["name"] != name:
                now, was, error = b.copies(s["name"]), before[s["name"]], b.error(s["name"])
                fine = now[1:] == was[:len(now) - 1] and not error
                check(fine, "   %s went on as usual%s" % (s["name"], "" if fine else ": %s, now %s, before %s\n%s" % (error, now, was, out)))
            before[s["name"]] = b.copies(s["name"])

    good = (b.live / "desk/requests.json").read_text()
    b.put("desk/requests.json", '{"1": {"pcn"')
    refused("wrap-desk", "does not parse", "half a .json")
    b.put("desk/requests.json", "")
    refused("wrap-desk", "came without", "an empty ledger")
    check(b.error("wrap-desk").split()[1] == "2", "the second failure in a row is counted: %s" % b.error("wrap-desk"))
    (b.live / "desk/requests.json").unlink()
    refused("wrap-desk", "came without", "no ledger")
    b.put("desk/requests.json", good)
    (b.live / "desk").rename(b.live / "moved")
    refused("wrap-desk", "code 2", "the folder is gone")
    (b.live / "moved").rename(b.live / "desk")
    pool = b.live / "pool.sqlite"
    whole = pool.read_bytes()
    pool.write_bytes(whole[:3000] + b"\xff" * 5000 + whole[8000:])
    refused("pool2", "", "a damaged database")
    pool.write_bytes(whole)
    r = sqlite3.connect(pool)
    r.execute("DELETE FROM payouts")
    r.commit()
    r.close()
    refused("pool2", "nothing in: payouts", "a database without payouts")
    pool.write_bytes(whole)
    (b.fake / "down").write_text("h1\n")
    refused("exchange", "did not answer", "a server that is down")
    (b.fake / "down").unlink()
    # Copied page by page, a damaged index arrives without any error. Only opening it shows.
    r = sqlite3.connect(b.live / "index.sqlite")
    r.executescript("CREATE TABLE accounts (id INTEGER PRIMARY KEY, name TEXT); CREATE INDEX by_name ON accounts(name);")
    r.executemany("INSERT INTO accounts (name) VALUES (?)", [("name %05d" % i,) for i in range(3000)])
    r.execute("UPDATE accounts SET name = name")
    r.commit()
    page = r.execute("SELECT rootpage FROM sqlite_master WHERE name = 'by_name'").fetchone()[0]
    r.close()
    raw = bytearray((b.live / "index.sqlite").read_bytes())
    raw[page * 4096 - 60:page * 4096 - 20] = b"\x01" * 40
    (b.live / "index.sqlite").write_bytes(raw)
    b.m.SETS.append(dict(name="broken", says="x", kind="sqlite", host="h2", path=str(b.live / "index.sqlite"), rows=("accounts",)))
    b.go("run")
    check(not b.copies("broken") and "damaged" in b.error("broken"), "a damaged index -> %s" % b.error("broken"))
    b.m.SETS.pop()
    for s in b.m.SETS:
        before[s["name"]] = b.copies(s["name"])

    print("what is not a failure")
    time.sleep(1.1)
    (b.fake / "exit").write_text("1")
    n = len(b.copies("wrap-desk"))
    b.go("run")
    check(len(b.copies("wrap-desk")) == n + 1 and not b.error("wrap-desk"), "tar saying 'a file changed while I read it' (1)")
    (b.fake / "exit").unlink()
    time.sleep(1.1)
    (b.fake / "exit").write_text("2")
    b.go("run")
    check(len(b.copies("wrap-desk")) == n + 1, "but 2 is one")
    (b.fake / "exit").unlink()

    print("one set that breaks the script does not cost the ones after it")
    time.sleep(1.1)
    take, b.m.TAKE["sqlite"] = b.m.TAKE["sqlite"], lambda s: 1 / 0
    n = len(b.copies("wrap-desk"))
    rc, out = b.go("run")
    b.m.TAKE["sqlite"] = take
    check(rc == 1 and len(b.copies("wrap-desk")) == n + 1 and "ZeroDivisionError" in out, "exit 1, so systemd says so, and the rest is done")

    print("two at once")
    import fcntl
    with open(b.dest / ".lock", "w") as fh:
        fcntl.flock(fh, fcntl.LOCK_EX)
        rc, out = b.go("run")
        check(rc == 0 and "still running" in out, "the second one steps back")

    print("what is kept")
    now = b.m.moment("20261222T183000Z")
    stamp = lambda h: time.strftime("%Y%m%dT%H%M%SZ", time.gmtime(now - h * 3600))
    hourly = ["x-%s.tar.gz" % stamp(h) for h in range(24 * 40)]
    keep = [n for n in hourly if n not in b.m.too_many(hourly, now)]
    check(keep[:48] == hourly[:48], "the newest 48")
    days = [n[2:10] for n in keep[48:]]
    check(len(days) == len(set(days)) and all("T00" in n for n in keep[48:]) and 27 <= len(days) <= 29, "then the first of each day, %d of them" % len(days))
    check(b.m.too_many(keep, now) == [], "running it again takes nothing more")
    nightly = ["x-%s.tar.gz" % stamp(24 * d) for d in range(30)]
    check(b.m.too_many(nightly, now) == [], "the 30 nightly copies of the old script stay")
    ancient = ["x-%s.tar.gz" % stamp(24 * d) for d in range(400, 440)]
    check(b.m.too_many(ancient, now) == [], "old copies stay as long as there are no newer ones")
    odd = ["latest.sqlite.gz", "x-20261299T000000Z.tar.gz", "x-%s.tar.gz.part" % stamp(1), "x-%s.tar.gz.plain" % stamp(1), ".last-error"]
    check(b.m.too_many(odd * 60, now) == [] and not any(b.m.when(n) for n in odd), "a name that is not a finished copy is neither counted nor deleted")
    f = b.dest / "labels" / ".work-x.sqlite"
    f.write_text("x")
    young = b.dest / "labels" / "y.part"
    young.write_text("x")
    os.utime(f, (time.time() - 7200,) * 2)
    b.go("run")
    check(not f.exists() and young.exists(), "work files of a killed run go after an hour")


def part_second(b):
    print("the second copy")
    rc, out = b.go("run")
    there = b.tmp / "second" / "exchange"
    names = os.listdir(there)
    check(len(names) == 1 and names[0] == b.copies("exchange")[0] + ".enc" and "second copy arrived, 1 there" in out, "one encrypted file: %s" % names)
    check(not (b.tmp / "second" / "wrap-desk").exists(), "only of the sets that say so")
    check(oct(there.stat().st_mode)[-3:] == "700" and oct((there / names[0]).stat().st_mode)[-3:] == "600", "readable by root only")
    r = subprocess.run("openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass env:ENC_PASS -in %s | gzip -dc" % (there / names[0]),
                       shell=True, capture_output=True, env={**os.environ, "ENC_PASS": SECRET})
    check(r.stdout == b.newest("exchange") and r.stdout.startswith(b"SQLite format 3"), "the command from the README opens it")
    logs = (b.fake / "openssl.log").read_text() + (b.fake / "ssh.log").read_text()
    check(SECRET not in logs and "env:ENC_PASS" in logs, "the passphrase is in nobody's arguments")
    check(b"SQLite" not in (there / names[0]).read_bytes(), "nothing readable in it")

    def no_second(why, what):
        time.sleep(1.1)
        n, m = len(b.copies("exchange")), len(os.listdir(there))
        b.go("run")
        check(len(b.copies("exchange")) == n + 1 and not b.error("exchange"), "%s: the first copy is there all the same" % what)
        check(len([f for f in os.listdir(there) if f.endswith(".enc")]) == m and why in b.error("exchange", ".second-error"),
              "   and it is written down: %s" % b.error("exchange", ".second-error"))

    good = b.conf.read_text()
    b.conf.write_text("TG_TOKEN=x\n")
    no_second("no ENC_PASS", "no passphrase")
    b.conf.write_text(good)
    b.m.SETS[0]["host"], b.m.SECOND_HOST = "h1", "far"
    (b.fake / "down").write_text("far\n")
    no_second("did not answer", "the other host is down")
    (b.fake / "down").unlink()
    sha = b.tmp / "bin" / "sha256sum"
    sha.write_text("#!/bin/bash\nexit 1\n")
    sha.chmod(0o755)
    no_second("code 1", "it arrived damaged")
    sha.unlink()
    time.sleep(1.1)
    b.go("run")
    check(not b.error("exchange", ".second-error") and not [f for f in os.listdir(there) if f.endswith(".part")], "the next good one clears both")

    for d in range(1, 90):                                          # the same rule for what is kept
        (there / ("exchange-%s.sqlite.gz.enc" % time.strftime("%Y%m%dT%H%M%SZ", time.gmtime(time.time() - d * 86400)))).write_text("x")
    (there / "notes.txt").write_text("somebody else's")
    time.sleep(1.1)
    b.go("run")
    left = [f for f in os.listdir(there) if f.endswith(".enc")]
    check(len(left) == 48 and (there / "notes.txt").exists(), "thinned over there too, and nothing else touched (%d left)" % len(left))


def part_check(b):
    print("all fresh")
    b.go("run")
    rc, out = b.go("check")
    check(rc == 0 and not b.sent() and "4 of 4 sets have a fresh copy" in out, "silence: %s" % out.strip())

    print("too old")
    b.age("exchange", 6)
    b.m.note_failure(b.dest / "exchange", "the server h1 did not answer: timed out")
    b.m.note_failure(b.dest / "exchange", "sent, but not there", ".second-error")
    rc, out = b.go("check")
    sent = b.sent()
    check(rc == 0 and len(sent) == 1 and "3 of 4" in out, "one message, exit 0")
    text = sent[0] if sent else ""
    check(all(w in text for w in ("🟡 Backups are behind", "• the exchange\n   last good copy: 6 hours ago\n   why: the server h1 did not answer: timed out",
                                  "(the encrypted second copy)", "why: sent, but not there", "What to do:")), "it says what, since when, why and what to do")
    b.go("check")
    keys = (b.fake / "keys").read_text().splitlines()
    check(len(keys) == 2 and keys[0] == keys[1], "an hour later the same problem has the same name, so the notifier keeps quiet")
    b.age("labels", 5)
    b.go("check")
    keys = (b.fake / "keys").read_text().splitlines()
    check(keys[-1] != keys[0] and "labels" in keys[-1], "one more set is a new problem")
    b.sent()

    print("over")
    time.sleep(1.1)
    b.go("run")
    (b.fake / "refuse").touch()
    rc, out = b.go("check")
    check(rc == 2 and "NOT DELIVERED" in out, "'complete again' was refused: exit 2")
    (b.fake / "refuse").unlink()
    rc, out = b.go("check")
    check(rc == 0 and "🟢" in "".join(b.sent()), "so it is said the next time")
    rc, out = b.go("check")
    check(rc == 0 and not b.sent(), "and once")

    print("an alarm Telegram refuses")
    b.age("wrap-desk", 30)
    (b.fake / "refuse").touch()
    rc, out = b.go("check")
    check(rc == 2 and not (b.dest / ".alarm").exists(), "exit 2, and nothing says that it was told")
    (b.fake / "refuse").unlink()
    rc, out = b.go("check")
    check(rc == 0 and "no reason was written down" in "".join(b.sent()), "sent on the next run; a set nobody tried says so")

    print("no copy at all")
    shutil.rmtree(b.dest / "labels")
    b.go("check")
    check("the labels\n   last good copy: never" in "".join(b.sent()), "is the oldest there is")
    b.m.ELSEWHERE = [dict(name="market", says="the market", max_age_h=14)]
    b.go("run")
    (b.tmp / "outbox" / "market").mkdir()
    for hours, name, late in ((13, "market-%s.sql.gz.enc", False), (15, "market-%s.sql.gz.enc", True), (1, "market-%s.sql.gz.plain", True)):
        for f in (b.dest / "market").iterdir():
            f.unlink()
        (b.dest / "market" / (name % time.strftime("%Y%m%dT%H%M%SZ", time.gmtime(time.time() - hours * 3600)))).write_text("x")
        (b.tmp / "outbox" / "market" / ("market-%s.sql.gz.enc" % time.strftime("%Y%m%dT%H%M%SZ", time.gmtime()))).write_text("x")
        b.go("check")
        check(("the market" in "".join(b.sent())) == late, "the other job's copy, %d h old, %s: %s" % (hours, name[10:], "told" if late else "fine"))

    print("a ledger that got shorter")
    b.m.ELSEWHERE = []
    b.db.execute("DELETE FROM ledger WHERE id > 100")
    b.db.commit()
    time.sleep(1.1)
    rc, out = b.go("run")
    older = b.copies("exchange")[1]
    check(rc == 0 and "WARN exchange" in out and len(b.copies("exchange")) >= 2, "the copy is kept, with a note")
    (b.fake / "refuse").touch()
    check(b.go("check")[0] == 2 and (b.dest / "exchange/.fewer").exists(), "refused by Telegram: not forgotten")
    (b.fake / "refuse").unlink()
    b.sent()
    rc, out = b.go("check")
    text = "".join(b.sent())
    check(rc == 0 and "🔴 A ledger lost rows: exchange" in text and "ledger had 500 rows, now 100" in text and older in text, "told, with the copy that still has them")
    time.sleep(1.1)
    b.go("run")
    b.go("check")
    check("lost rows" not in "".join(b.sent()) and not (b.dest / "exchange/.fewer").exists(), "once")

    print("the list")
    out = b.go("show")[1]
    check(out.count("copies, newest") == 4 and "second copy 0.0 h old" in out, out.split("\n")[0])

    print("the real table")
    fresh = importlib.machinery.SourceFileLoader("backup_table", str(SRC / "pcoin-backup-pull"))
    fresh.path_stats = lambda p: (_ for _ in ()).throw(OSError())
    t = importlib.util.module_from_spec(importlib.util.spec_from_loader(fresh.name, fresh))
    fresh.exec_module(t)
    names = [s["name"] for s in t.SETS + t.ELSEWHERE]
    check(len(names) == len(set(names)) and {"exchange", "pool2", "pool", "market", "wrapdesk", "pcnaibot"} <= set(names), "%d sets, no name twice" % len(names))
    check(all(t.FINISHED.fullmatch("%s-20261222T000000Z.%s" % (s["name"], t.EXT[s["kind"]])) for s in t.SETS), "every name reads back as a finished copy")
    r = subprocess.run(["bash", "-n", "-c", "\n".join('python3 - "%s"' % s["path"] for s in t.SETS if s["kind"] == "sqlite")], capture_output=True, text=True)
    check(r.returncode == 0, "the exchange's path is good shell %s" % r.stderr)
    setups = [s for s in t.SETS if s["name"].startswith("setup-")]
    check(len({s["host"] for s in setups}) == len(setups) >= 6 and all(s["need"] for s in setups), "%d servers with their setup" % len(setups))
    r = subprocess.run(["bash", "-c", "printf '%s\\n' " + t.SETUP], capture_output=True, text=True)
    got = r.stdout.split()
    check(r.returncode == 0 and "etc/systemd/system" in got and "etc/hosts" in got
          and all(Path("/" + g).exists() and not g.startswith("/") for g in got), "it lists what this machine has, and nothing it has not: %d" % len(got))
    named = re.findall(r"(?:etc|var)/[^ )]+", t.SETUP)
    check(all(any(n == p or n.startswith(p + "/") for p in named) for s in setups for n in s["need"]), "what a setup must have is among the files it takes")
    # The folders that hold keys or passwords are not named, nor is anything above them.
    keys = ("etc/caddy/certs/x.key", "etc/caddy/cloudflare.env", "etc/pcoin/keeper.conf", "etc/pcoin/alert.conf", "etc/letsencrypt/live/x/privkey.pem",
            "etc/ssh/ssh_host_ed25519_key", "etc/apache2/certs/x.key", "etc/shadow", "opt/wpcn/wpcn.conf", "root/.ssh/id")
    check(not [k for k in keys if any(k == p or k.startswith(p + "/") or fnmatch.fnmatch(k, p) for p in named)], "no key file and no password file is among them")
    docker = b.tmp / "bin" / "docker"
    for says, want in (("/data/other.sqlite", "/var/lib/pcoin-exchange/data/other.sqlite"), ("", "/var/lib/pcoin-exchange/data/exchange.sqlite")):
        docker.write_text("#!/bin/bash\nprintf %%s '%s'\n[ -n '%s' ]\n" % (says, says))
        docker.chmod(0o755)
        got = subprocess.run(["bash", "-c", 'printf %%s "%s"' % t.EXCHANGE_DB], capture_output=True, text=True).stdout
        check(got == want, "the exchange says %r: %s" % (says, got))


def part_vaults(b):
    print("the daily copy for the vaults")
    box, word = b.tmp / "outbox", "a-password-of-a-service"
    stamp = lambda days: time.strftime("%Y%m%dT%H%M%SZ", time.gmtime(time.time() - days * 86400))
    b.put("desk/service.conf", "TOKEN=%s\n" % word)
    b.put("desk/coins.key", "the key that moves money")
    private = [dict(name="desk", says="the desk", host="h2", paths="--exclude=%s/desk/coins.key %s/desk" % (b.rel, b.rel),
                    need=[b.rel + "/desk/service.conf"])]
    (b.tmp / "private.json").write_text(json.dumps(private))
    b.m.ELSEWHERE = [dict(name="market", says="the market"),
                     dict(name="pool", says="the main pool", for_vault=dict(host=None, newest={"shares": ("at", 3)}, rows=("blocks", "payouts")))]
    for name, file, body in (("market", "market-%s.sql.gz.enc" % stamp(0), b"Salted__" + os.urandom(64)),
                             ("pool", "pool-%s.sqlite.gz" % stamp(0), gzip.compress((b.live / "pool.sqlite").read_bytes()))):
        (b.dest / name).mkdir(parents=True)
        (b.dest / name / file).write_bytes(body)
    b.put("desk/requests.json", '{"1": {"pcn": 5}}')
    rc, out = b.go("run")
    sets = ["exchange", "pool2", "wrap-desk", "labels", "private-desk", "market", "pool"]
    check(rc == 0 and "FAIL" not in out and sorted(os.listdir(box)) == sorted(sets), "one folder a set: %s" % out.strip().replace("\n", " | ")[-300:])
    files = {s: os.listdir(box / s) for s in sets if (box / s).exists()}
    check(all(len(f) == 1 and f[0].endswith(".enc") and (box / s / f[0]).read_bytes()[:8] == b"Salted__" for s, f in files.items()), "one encrypted file in each")
    check(all(oct(f.stat().st_mode)[-2:] == "00" for f in box.rglob("*")), "nobody but root may read them")

    def opened(s):
        r = subprocess.run("openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass env:ENC_PASS -in %s | gzip -dc" % (box / s / sorted(os.listdir(box / s))[-1]),
                           shell=True, capture_output=True, env={**os.environ, "ENC_PASS": SECRET})
        return r.stdout
    check(opened("exchange") == b.newest("exchange") and opened("labels") == b.newest("labels"), "the command from the README opens it, and it is the same copy")
    db = sqlite3.connect(":memory:")
    db.deserialize(opened("pool"))
    check(db.execute("SELECT count(*), min(miner) FROM shares").fetchone() == (9, "new") and db.execute("SELECT count(*) FROM payouts").fetchone() == (2,),
          "of the main pool: the blocks, who is owed, and the shares of the last three hours")
    check((box / "market" / files["market"][0]).read_bytes() == (b.dest / "market" / files["market"][0]).read_bytes(), "the market's is sealed already and goes as it is")
    check(not list((b.dest / "pool").glob(".work*")), "nothing unpacked is left behind")

    print("the servers' own passwords")
    names = tarfile.open(fileobj=io.BytesIO(opened("private-desk"))).getnames()
    check(b.rel + "/desk/service.conf" in names and not [n for n in names if n.endswith(("coins.key", ".bak-1"))], "the settings, without what is left out: %s" % names)

    def readable():
        found = []
        for f in [*b.dest.rglob("*"), *box.rglob("*")]:
            if f.is_file():
                raw = f.read_bytes()
                try:
                    raw += gzip.decompress(raw)
                except (OSError, EOFError):
                    pass
                if word.encode() in raw:
                    found.append(f.parent.name)
        return sorted(set(found))
    check(all(n.endswith(".enc") for n in b.copies("private-desk")) and b.copies("private-desk"), "kept here only encrypted: %s" % b.copies("private-desk"))
    # The wrap desk's own set takes that whole folder in this test, so there the word is expected.
    check(readable() == ["wrap-desk"], "readable in no other place: %s" % readable())

    print("once a day")
    before = {s: sorted(os.listdir(box / s)) for s in sets}
    time.sleep(1.1)
    b.go("run")
    check({s: sorted(os.listdir(box / s)) for s in sets} == before, "an hour later nothing is added")
    for s in ("exchange", "pool"):
        (box / s / before[s][0]).unlink()
        for d in range(1, 9):
            (box / s / re.sub(r"\d{8}T\d{6}Z", stamp(d), before[s][0])).write_bytes(b"Salted__old")
    time.sleep(1.1)
    b.go("run")
    left = {s: sorted(os.listdir(box / s)) for s in ("exchange", "pool")}
    check(all(3 <= len(v) <= 5 and stamp(0)[:8] in v[-1] and (box / s / v[-1]).stat().st_size > 100 for s, v in left.items()), "a new day adds one, and the oldest go: %s" % {s: len(v) for s, v in left.items()})

    print("what cannot be sealed does not go")
    good = b.conf.read_text()
    b.conf.write_text("TG_TOKEN=x\n")
    n, m = len(b.copies("private-desk")), len(b.copies("exchange"))
    (box / "exchange" / left["exchange"][-1]).unlink()
    time.sleep(1.1)
    rc, out = b.go("run")
    check(rc == 0 and len(b.copies("private-desk")) == n and "no ENC_PASS" in b.error("private-desk") and readable() == ["wrap-desk"], "no passphrase: the passwords are not copied at all")
    check(len(b.copies("exchange")) == m + 1 and "no ENC_PASS" in b.error("exchange", ".vault-error"), "a ledger still is, but not for the vaults: %s" % b.error("exchange", ".vault-error"))
    b.conf.write_text(good)
    (b.dest / "market" / ("market-%s.sql.gz.enc" % stamp(-0.01))).write_text("INSERT INTO customers")
    shutil.rmtree(box / "market")
    b.go("run")
    check(not os.listdir(box / "market") and "not encrypted" in b.error("market", ".vault-error"), "a readable file under a sealed name stays here: %s" % b.error("market", ".vault-error"))

    print("the alarm")
    b.go("check")
    b.sent()
    newest = sorted(os.listdir(box / "exchange"))[-1]
    for n in os.listdir(box / "exchange"):
        if n != newest:
            (box / "exchange" / n).unlink()
    (box / "exchange" / newest).rename(box / "exchange" / re.sub(r"\d{8}T\d{6}Z", stamp(1.3), newest))
    b.m.note_failure(b.dest / "exchange", "it could not be sealed", ".vault-error")
    b.go("check")
    text = "".join(b.sent())
    check("the exchange (the daily copy for the vaults)\n   last good copy: 31 hours ago\n   why: it could not be sealed" in text, "a day without one is told")
    for text, what in (("", "is empty"), ("[{}]", "names nothing"), (None, "is gone")):
        (b.tmp / "private.json").unlink(missing_ok=True) if text is None else (b.tmp / "private.json").write_text(text)
        time.sleep(1.1)
        rc, out = b.go("run")
        b.go("check")
        check(rc == 0 and "OK   exchange" in out and "FAIL the private sets" in out and "passwords and settings of the servers" in "".join(b.sent()),
              "the list of private files %s: the rest is copied, and it is told" % what)


VAULT_ANSWER = r'''#!/bin/bash
case "$1" in
    pool) [ -e "$FAKE/nopool" ] && { echo "vault-source: cannot read it" >&2; exit 1; }; cat "$FAKE/pool.sqlite" ;;
    poolsum) cat "$FAKE/poolsum" ;;
    marketdb) echo asked >> "$FAKE/market.log"; cat "$FAKE/market.sql" ;;
esac
'''


def part_vault(b):
    fake, dest = b.fake, b.dest
    db = sqlite3.connect(fake / "pool.sqlite")
    db.executescript("CREATE TABLE shares (id INTEGER PRIMARY KEY, t TEXT); CREATE TABLE blocks (h INTEGER); CREATE TABLE payouts (h INTEGER);"
                     "INSERT INTO blocks VALUES (1); INSERT INTO payouts VALUES (1);")
    db.executemany("INSERT INTO shares (t) VALUES (?)", [(os.urandom(200).hex(),) for _ in range(9000)])
    db.commit()
    db.close()
    (fake / "poolsum").write_text("shares=9000 blocks=1 payouts=1\n")
    (fake / "market.sql").write_text("CREATE TABLE a;\nCREATE TABLE b;\nCREATE TABLE c;\n-- Dump completed on 2026\n")
    (fake / "answer").write_text(VAULT_ANSWER)
    (fake / "answer").chmod(0o755)
    env = {**os.environ, "VAULT": str(dest), "VAULT_CONF": str(b.conf)}

    def go(*args):
        time.sleep(1.1)
        r = subprocess.run(["bash", str(SRC / "pcoin-vault-pull"), *args], capture_output=True, text=True, env=env)
        return r.returncode, r.stdout + r.stderr

    print("the main pool and the market")
    rc, out = go()
    check(rc == 0 and len(b.copies("pool")) == 1 and len(b.copies("market")) == 1, "both arrive, under names the check counts: %s" % out.strip().replace("\n", " | ")[:300])
    raw = b.newest("pool")
    check(raw == (fake / "pool.sqlite").read_bytes(), "the pool's is whole")
    f = dest / "market" / b.copies("market")[0]
    r = subprocess.run("openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass env:ENC_PASS -in %s | gzip -dc" % f, shell=True,
                       capture_output=True, text=True, env={**os.environ, "ENC_PASS": SECRET})
    check("Dump completed" in r.stdout, "the market's opens with the command from the README")
    logs = (fake / "openssl.log").read_text() + (fake / "ssh.log").read_text()
    check(SECRET not in logs, "the passphrase is in nobody's arguments")

    print("the market goes every six hours, by age")
    asked = lambda: len((fake / "market.log").read_text().split())
    go()
    check(asked() == 1, "an hour later: not again")
    os.utime(f, (time.time() - 5 * 3600,) * 2)
    go()
    check(asked() == 1, "after five hours: not yet")
    os.utime(f, (time.time() - 6 * 3600 + 300,) * 2)
    go()
    check(asked() == 2, "after six: yes")
    go("--all")
    check(asked() == 3, "--all: always")

    print("failures")
    n = len(b.copies("pool"))
    (fake / "nopool").touch()
    rc, out = go()
    check(rc == 0 and len(b.copies("pool")) == n and b.error("pool").split(" ", 2)[1:] == ["1", "the snapshot did not arrive: vault-source: cannot read it"],
          "exit 0, no new copy, and why: %s" % b.error("pool"))
    first = b.error("pool").split()[0]
    go()
    check(b.error("pool").split()[:2] == [first, "2"], "two in a row, since the first one")
    b.m.SETS, b.m.ELSEWHERE = [], [dict(name="pool", says="the main pool")]
    b.age("pool", 9)
    b.go("check")
    check("why: the snapshot did not arrive: vault-source: cannot read it" in "".join(b.sent()), "the one check passes the reason on")
    (fake / "nopool").unlink()
    whole = (fake / "pool.sqlite").read_bytes()
    (fake / "pool.sqlite").write_bytes(whole[:len(whole) // 2])
    go()
    check("damaged" in b.error("pool") and not list((dest / "pool").glob("*.part")), "half a database is refused: %s" % b.error("pool"))
    (fake / "pool.sqlite").write_bytes(whole)
    (dest / "pool" / ".last-error").write_text("")
    (fake / "nopool").touch()
    rc, out = go()
    check(rc == 0 and b.error("pool").split()[1] == "1", "an empty note is a first failure, not a crash")
    (fake / "nopool").unlink()
    go()
    check(not b.error("pool"), "a good copy clears the note")

    for f in (dest / "market").glob("market-*"):
        f.unlink()
    (fake / "market.sql").write_text("CREATE TABLE a;\nCREATE TABLE b;\nCREATE TABLE c;\n")
    go()
    check(not b.copies("market") and "cut short" in b.error("market"), "a dump without its last line is refused")
    (fake / "market.sql").write_text("CREATE TABLE a;\nCREATE TABLE b;\nCREATE TABLE c;\n-- Dump completed on 2026\n")
    good = b.conf.read_text()
    b.conf.write_text("TG_TOKEN=x\n")
    rc, out = go()
    plain = list((dest / "market").glob("*.plain"))
    check(rc == 0 and len(plain) == 1 and not b.copies("market") and "no ENC_PASS" in b.error("market"),
          "without a passphrase it is kept in the clear, not counted, and noted: %s" % b.error("market"))
    b.conf.write_text(good)
    go()
    check(len(b.copies("market")) == 1 and not b.error("market"), "and with one it is good again")

    print("a killed run")
    old = dest / "pool" / "pool-x.sqlite.part"
    old.write_text("x")
    os.utime(old, (time.time() - 7200,) * 2)
    go()
    check(not old.exists(), "its half copy goes after an hour")


if __name__ == "__main__":
    parts = sys.argv[1:] or ["run", "second", "check", "vaults", "vault"]
    for p in parts:
        print("== %s" % p)
        tmp = tempfile.mkdtemp(prefix="backup-")
        try:
            globals()["part_" + p](Bench(tmp))
        except Exception as e:
            traceback.print_exc()
            check(False, "part %s: no crash (%s: %s)" % (p, type(e).__name__, e))
        finally:
            shutil.rmtree(tmp, ignore_errors=True)
    print("%s: %s" % (" ".join(parts), "ALL PASSED" if not FAILS else "%d FAILED" % len(FAILS)))
    sys.exit(1 if FAILS else 0)
