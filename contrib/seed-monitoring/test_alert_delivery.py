#!/usr/bin/env python3
"""An alert counts as sent only when it really was: pcoin-notify and the monitors.

    python test_alert_delivery.py [part ...]        parts: notify solvency disk
                                                    majority thirdparty concentration

Until 2026-12-22 several monitors wrote "already said" into their state file
whatever the notifier answered. One refused message was then never repeated, and
pcoin-solvency-watch followed a lost "the main reserve wallet went DOWN" with a
green "wPCN backing is whole again".

NOTHING HERE CAN SEND ANYTHING. The Python monitors get a fake `subprocess`, the
bash scripts a fake curl / df / notifier on PATH, and every check is about what
would have been sent. Works on Windows too, with Git Bash for the bash parts.

SEEDMON_DIR=<dir> runs the same checks against the copies of the scripts in that
directory. That is how they are proved to fail on the version before the fix.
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
import traceback
import types
from contextlib import redirect_stderr, redirect_stdout

for _s in (sys.stdout, sys.stderr):
    _s.reconfigure(encoding="utf-8", errors="replace")     # a Windows console cannot print the emoji in the texts

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.abspath(os.environ.get("SEEDMON_DIR") or HERE)
FAILS = []
RED, YELLOW, GREEN = "\U0001F534", "\U0001F7E1", "\U0001F7E2"


def check(cond, what):
    print("  %s %s" % ("ok  " if cond else "FAIL", what))
    if not cond:
        FAILS.append(what)


def scenario(fn):
    """One scenario that blows up is one failure, not the end of the file."""
    print(fn.__doc__.strip().split("\n")[0])
    tmp = tempfile.mkdtemp(prefix="alertdelivery-")
    try:
        fn(tmp)
    except Exception as e:
        traceback.print_exc()
        check(False, "%s: no crash (%s: %s)" % (fn.__name__, type(e).__name__, e))
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def load(name):
    path = os.path.join(SRC, name)
    loader = importlib.machinery.SourceFileLoader(name.replace("-", "_") + "_under_test", path)
    mod = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
    loader.exec_module(mod)
    return mod


class Notifier:
    """Stands in for `subprocess` inside one module: records, never runs."""

    def __init__(self, mod):
        self.sent, self.rc, self.exc = [], 0, None
        mod.NOTIFY = os.path.abspath(__file__)      # any file that exists
        mod.subprocess = types.SimpleNamespace(
            run=self.run, SubprocessError=subprocess.SubprocessError,
            TimeoutExpired=subprocess.TimeoutExpired)

    def run(self, args, **kw):
        self.sent.append((args[1], args[2]))
        if self.exc:
            raise self.exc
        return types.SimpleNamespace(returncode=self.rc)

    def take(self):
        got, self.sent = self.sent, []
        return got


def run_main(mod, *argv):
    """mod.main() as the timer runs it. Returns (exit code, output)."""
    out, old = io.StringIO(), sys.argv
    sys.argv = [mod.__name__] + list(argv)
    try:
        with redirect_stdout(out), redirect_stderr(out):
            rc = mod.main()
    except SystemExit as e:
        rc = e.code
    finally:
        sys.argv = old
    return (rc or 0), out.getvalue()


# ---------------------------------------------------------------- bash helpers
def find_bash():
    """Not the first `bash` Windows offers: System32\\bash.exe is WSL."""
    for c in (os.environ.get("SEEDMON_BASH"), shutil.which("bash"),
              "C:/Program Files/Git/usr/bin/bash.exe", "/bin/bash"):
        if c and os.path.isfile(c) and "system32" not in c.lower() and "windowsapps" not in c.lower():
            return c
    return None


def posix(p):
    return p.replace("\\", "/")


def write(path, text, exe=False):
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        f.write(text)
    if exe:
        os.chmod(path, 0o755)


def read(path, default=""):
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            return f.read()
    except OSError:
        return default


def run_bash(bindir, script, args=(), env=None, timeout=50):
    """Run a script with bindir first on PATH. Returns (exit code, output)."""
    e = dict(os.environ)
    e.update(env or {})
    p = subprocess.run(
        [find_bash(), "-c", 'cd "$1" && PATH="$PWD:$PATH" && export PATH && shift && exec bash "$@"',
         "_", posix(bindir), posix(script)] + list(args),
        env=e, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=timeout)
    return p.returncode, p.stdout.decode("utf-8", "replace")


# ==================================================================== pcoin-notify
FAKE_CURL = r"""#!/bin/bash
n=$(( $(cat "$FAKE/n" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$FAKE/n"
printf '%s\n' "$@" > "$FAKE/call.$n"
case " $* " in *" --config - "*) cat > "$FAKE/config.$n" ;; esac
[ -f "$FAKE/slow" ] && command -p sleep "$(cat "$FAKE/slow")"
f="$FAKE/answer.$n"; [ -f "$f" ] || f="$FAKE/answer"
cat "$f"
[ -f "$FAKE/curlrc" ] && exit "$(cat "$FAKE/curlrc")"
exit 0
"""
FAKE_SLEEP = '#!/bin/bash\necho "$1" >> "$FAKE/slept"\n'
FAKE_TGLOG = '#!/bin/bash\nprintf \'%s \' "$@" >> "$FAKE/tglog.out"; echo >> "$FAKE/tglog.out"\n'
OK = '{"ok":true,"result":{"message_id":77,"text":"x"}}'


def flood(n):
    return ('{"ok":false,"error_code":429,"description":"Too Many Requests: retry after %d",'
            '"parameters":{"retry_after":%d}}' % (n, n))


class NotifyBox:
    """pcoin-notify with its three fixed paths moved into a temp directory."""

    def __init__(self, tmp, conf="TELEGRAM_TOKEN=1:test\nALERT_CHAT=-1\n"):
        self.fake = os.path.join(tmp, "fake")
        self.bin = os.path.join(tmp, "bin")
        os.makedirs(self.fake)
        os.makedirs(self.bin)
        write(os.path.join(self.bin, "curl"), FAKE_CURL, True)
        write(os.path.join(self.bin, "sleep"), FAKE_SLEEP, True)
        write(os.path.join(tmp, "tglog"), FAKE_TGLOG, True)
        if conf is not None:
            write(os.path.join(tmp, "alert.conf"), conf)
        src = read(os.path.join(SRC, "pcoin-notify"))
        for old, new in (("CONF=/etc/pcoin/alert.conf\n", "CONF=%s/alert.conf\n"),
                         ("SEEN_DIR=/var/lib/pcoin-monitor/sent\n", "SEEN_DIR=%s/sent\n"),
                         ("TGLOG=/usr/local/bin/pcoin-telegram-log\n", "TGLOG=%s/tglog\n")):
            assert src.count(old) == 1, "pcoin-notify no longer has the line %r" % old
            src = src.replace(old, new % posix(tmp))
        self.script = os.path.join(tmp, "pcoin-notify")
        write(self.script, src, True)
        self.tmp = tmp
        self.answers(OK)

    def answers(self, *texts):
        """The last text is what every further call gets."""
        for f in os.listdir(self.fake):
            os.remove(os.path.join(self.fake, f))
        for i, t in enumerate(texts[:-1], 1):
            write(os.path.join(self.fake, "answer.%d" % i), t)
        write(os.path.join(self.fake, "answer"), texts[-1])

    def run(self, *args, **env):
        return run_bash(self.bin, self.script, args, dict(env, FAKE=posix(self.fake)))

    def calls(self):
        n = int(read(os.path.join(self.fake, "n"), "0") or 0)
        return [read(os.path.join(self.fake, "call.%d" % i)) for i in range(1, n + 1)]

    def slept(self):
        return read(os.path.join(self.fake, "slept")).split()

    def stamps(self):
        d = os.path.join(self.tmp, "sent")
        return os.listdir(d) if os.path.isdir(d) else []


def notify_basics(tmp):
    """pcoin-notify: 0 means it is in the channel, and a repeat still counts as that"""
    box = NotifyBox(tmp)
    rc, _ = box.run("subject", "body")
    check(rc == 0 and len(box.calls()) == 1 and len(box.stamps()) == 1, "delivered: exit 0, one call, one stamp")
    rc, _ = box.run("subject", "body")
    check(rc == 0 and len(box.calls()) == 1, "the same text again within 6 hours: exit 0, nothing sent")
    rc, out = box.run("--help")
    check(rc == 0 and len(box.calls()) == 1 and "usage" in out, "--help: exit 0, nothing sent (a caller probes with it)")


def notify_unconfigured(tmp):
    """pcoin-notify: a host that cannot send says so with its exit code"""
    box = NotifyBox(tmp, conf=None)
    rc, _ = box.run("subject", "body")
    check(rc != 0 and not box.calls(), "no alert.conf: non-zero (got %d), nothing sent" % rc)
    write(os.path.join(tmp, "alert.conf"), "ALERT_CHAT=-1\n")
    rc, _ = box.run("subject", "body")
    check(rc != 0 and not box.calls(), "alert.conf without a token: non-zero (got %d), nothing sent" % rc)


def notify_flood_short(tmp):
    """pcoin-notify: a short flood wait is waited out"""
    box = NotifyBox(tmp)
    box.answers(flood(2), OK)
    rc, _ = box.run("subject", "body")
    check(rc == 0 and len(box.calls()) == 2, "429 'retry after 2', then accepted: exit 0 after 2 calls (rc %d, %d calls)"
          % (rc, len(box.calls())))
    check(box.slept() == ["2"], "it waited the 2 seconds Telegram asked for (slept %s)" % box.slept())
    check(len(box.stamps()) == 1, "and the message is stamped as sent")


def notify_flood_long(tmp):
    """pcoin-notify: a long or endless flood wait is a failed delivery, quickly"""
    box = NotifyBox(tmp)
    box.answers(flood(40))
    rc, _ = box.run("subject", "body")
    check(rc != 0 and len(box.calls()) == 1 and not box.slept(), "429 'retry after 40': not waited for, non-zero")
    check(not box.stamps(), "no stamp: the next run sends it")
    box.answers(flood(12))
    rc, _ = box.run("subject", "body")
    check(rc != 0 and len(box.calls()) == 1 and not box.slept(), "'retry after 12' is too long as well (slept %s)" % box.slept())
    box.answers(flood(1))
    rc, _ = box.run("subject", "body")
    check(rc != 0 and 2 <= len(box.calls()) <= 4, "429 every time: a few tries, then non-zero (%d calls)" % len(box.calls()))
    box.answers(OK)
    rc, _ = box.run("subject", "body")
    check(rc == 0 and len(box.calls()) == 1, "and the next run delivers it")


def notify_budget(tmp):
    """pcoin-notify: the whole script has one time limit, however many parts"""
    box = NotifyBox(tmp)
    write(os.path.join(box.fake, "slow"), "1")
    body = "\n".join("line %d %s" % (i, "x" * 60) for i in range(60))
    t = time.time()
    rc, _ = box.run("subject", body, ALERT_BUDGET_SECONDS="2", ALERT_MAX_CHARS="400")
    took, calls = time.time() - t, box.calls()
    limits = [int(m) for c in calls for m in re.findall(r"--max-time\n(\d+)", c)]
    check(rc != 0 and not box.stamps(), "out of time: non-zero and no stamp")
    check(1 <= len(calls) <= 3, "it stopped asking once the 2 s were used (%d calls, %.1f s)" % (len(calls), took))
    check(limits and max(limits) <= 2, "no single call may outlast what is left (--max-time %s)" % limits)


def notify_no_answer(tmp):
    """pcoin-notify: no answer at all is a failure with a reason in the log"""
    box = NotifyBox(tmp)
    box.answers("")
    write(os.path.join(box.fake, "curlrc"), "28")
    rc, _ = box.run("subject", "body")
    log = read(os.path.join(box.fake, "tglog.out"))
    check(rc != 0 and not box.stamps(), "curl timed out: non-zero, no stamp")
    check("--status failed" in log and "curl exit 28" in log, "the telegram log says why")


def notify_markdown(tmp):
    """pcoin-notify: the plain-text fallback still works, and only when it is needed"""
    box = NotifyBox(tmp)
    box.answers('{"ok":false,"error_code":400,"description":"Bad Request: can\'t parse entities"}', OK)
    rc, _ = box.run("subject", "a_b")
    calls = box.calls()
    check(rc == 0 and len(calls) == 2 and "parse_mode=Markdown" in calls[0] and "parse_mode" not in calls[1],
          "Markdown refused: sent again as plain text")
    box.answers('{"ok":true,"result":{"message_id":5,"text":"Telegram said: can\'t parse entities"}}')
    rc, _ = box.run("subject", "Telegram said: can't parse entities")
    check(rc == 0 and len(box.calls()) == 1, "an alert ABOUT that error, accepted: sent once, not twice")


def notify_named_problem(tmp):
    """pcoin-notify: ALERT_KEY names a problem whose text changes on every run"""
    box = NotifyBox(tmp)
    box.run("stopped", "for 16 min", ALERT_KEY="watch:stopped:1000")
    rc, _ = box.run("stopped", "for 21 min", ALERT_KEY="watch:stopped:1000")
    check(rc == 0 and len(box.calls()) == 1, "the same problem, another figure: held back, exit 0")
    rc, _ = box.run("stopped", "for 16 min", ALERT_KEY="watch:stopped:2000")
    check(rc == 0 and len(box.calls()) == 2, "it began again: sent, although the text is an old one")
    rc, _ = box.run("stopped", "for 16 min", ALERT_KEY="")
    check(rc == 0 and len(box.calls()) == 3, "an empty key means: compare the text")


def notify_token(tmp):
    """pcoin-notify: the bot token is never an argument, where every local user could read it"""
    box = NotifyBox(tmp, conf="TELEGRAM_TOKEN=12:secrettoken\nALERT_CHAT=-1\n")
    box.run("subject", "body")
    check("secrettoken" not in "".join(box.calls()), "not among the arguments of curl")
    check(read(os.path.join(box.fake, "config.1")) == 'url = "https://api.telegram.org/bot12:secrettoken/sendMessage"\n',
          "it reaches curl on standard input")


# =========================================================== pcoin-solvency-watch
class Solvency:
    """The watcher with a reserve, a supply and a clock this test sets."""

    def __init__(self, tmp):
        os.environ["SOLVENCY_RESERVE"] = "pc1qtestreserve"
        self.mod = m = load("pcoin-solvency-watch")
        self.n = Notifier(m)
        m.STATE_FILE = os.path.join(tmp, "solvency.json")
        m.PLANS_FILE = os.path.join(tmp, "plans.json")
        self.core, self.sent_total, self.supply, self.broken = 50100.0, 0.0, 49990.0, False
        self.now = 1_800_000_000.0

        def balance(addr):
            if self.broken:
                raise m.Unknown("explorer down")
            return self.core, self.sent_total
        m.addr_balance = balance
        m.total_supply = lambda: self.supply
        m.allocated_addresses = lambda: []
        m.time = types.SimpleNamespace(time=lambda: self.now, gmtime=time.gmtime, strftime=time.strftime)

    def run(self, *argv, later=600):
        """One timer run, `later` seconds after the previous one."""
        self.now += later
        rc, self.out = run_main(self.mod, *argv)
        self.rc = rc
        return self.n.take()

    def spend(self, pcn):
        self.core -= pcn
        self.sent_total += pcn

    def state(self):
        return json.loads(read(self.mod.STATE_FILE, "{}") or "{}")

    def plan(self, pcn, note="surplus to market-hot"):
        plans = json.loads(read(self.mod.PLANS_FILE, '{"plans":[]}'))
        plans["plans"].append({"id": "p%d" % len(plans["plans"]), "pcn": pcn, "created": int(self.now),
                               "until": int(self.now) + 86400, "note": note})
        write(self.mod.PLANS_FILE, json.dumps(plans))


def colours(sent):
    return "".join("R" if s.startswith(RED) else "Y" if s.startswith(YELLOW) else "G" if s.startswith(GREEN) else "?"
                   for s, _ in sent)


def solvency_lost_alert(tmp):
    """solvency: 'the reserve went DOWN' that Telegram refused is said again, and no green follows"""
    w = Solvency(tmp)
    check(w.run() == [], "a healthy first run is silent")
    w.spend(30)
    w.n.rc = 1
    check(colours(w.run()) == "R" and w.rc != 0, "a fall of the reserve pages red; undelivered makes the run fail (rc %s)" % w.rc)
    got = w.run()
    check(colours(got) == "R" and "went DOWN" in got[0][1], "still refused: the next run says it again (%s)" % colours(got))
    w.n.rc = 0
    got = w.run()
    check(colours(got) == "R" and "30.00000000 PCN" in got[0][1], "and again until it is delivered (%s)" % colours(got))
    w.n.exc = subprocess.TimeoutExpired("pcoin-notify", 60)
    w.spend(5)
    check(colours(w.run()) == "R" and w.rc != 0, "a notifier that hangs is a failed delivery, not a crash")


def solvency_stays_open(tmp):
    """solvency: a delivered fall is not followed by an all-clear, and is repeated daily"""
    w = Solvency(tmp)
    w.run()
    w.spend(30)
    check(colours(w.run()) == "R", "the fall pages red")
    got = w.run()
    check(got == [], "ten minutes later: nothing, and above all no green 'whole again' (sent %s)" % (colours(got) or "nothing"))
    check(sum((w.run() for _ in range(20)), []) == [], "the next hours are silent")
    got = w.run(later=86400)
    check(colours(got) == "R" and "STILL OPEN" in got[0][1] and "30.00000000 PCN" in got[0][1], "a day later: said again")
    check(colours(w.run(later=86400)) == "R", "and the day after")
    check(w.run("--digest") == [], "no green daily digest while it is open")
    w.core += 29.9999
    got = w.run()
    check(colours(got) == "G", "the PCN is back (less the fee): all-clear")
    check(w.run() == [] and w.run(later=86400) == [], "and it is over")


def solvency_second_fall(tmp):
    """solvency: a second fall right after the first is its own alert"""
    w = Solvency(tmp)
    w.run()
    w.spend(30)
    w.run()
    w.spend(20)
    got = w.run()
    check(colours(got) == "R" and "20.00000000 PCN" in got[0][1] and "50.00000000 PCN" in got[0][1],
          "the next run falls again: said at once, with the total missing")
    w.spend(0.005)
    check(colours(w.run()) == "R" and w.run() == [], "even a tiny spend is said, and is not taken for a returned fee")


def solvency_tiny_fall(tmp):
    """solvency: a fall smaller than a network fee is a fall like any other"""
    w = Solvency(tmp)
    w.run()
    w.spend(0.005)
    check(colours(w.run()) == "R", "0.005 PCN gone: red")
    got = w.run()
    check(got == [], "not taken for the fee of a move that came back: no green (sent %s)" % (colours(got) or "nothing"))
    check(colours(w.run(later=86400)) == "R", "said again a day later")
    w.core += 0.005
    check(colours(w.run()) == "G", "back: all-clear")


def solvency_acknowledged(tmp):
    """solvency: a move registered on the admin panel closes the open fall, before or after"""
    w = Solvency(tmp)
    w.run()
    w.spend(30)
    w.run()
    w.plan(12)
    check(w.run() == [], "a registered move of another amount explains nothing")
    w.plan(30)
    w.n.rc = 1
    check(colours(w.run()) == "G" and w.state().get("plans_used") == {}, "registered afterwards: explained; undelivered, so still open")
    w.n.rc = 0
    got = w.run()
    check(colours(got) == "G" and "30.00000000 PCN" in got[0][1] and "p1" in w.state()["plans_used"],
          "delivered: closed, the plan is used up")
    check(w.run() == [] and w.run(later=2 * 86400) == [], "and never mentioned again")
    w.spend(30)
    check(colours(w.run()) == "R", "the used plan does not cover a second move")


def solvency_planned(tmp):
    """solvency: a planned move whose notice was refused stays planned"""
    w = Solvency(tmp)
    w.run()
    w.plan(40)
    w.spend(40)
    w.n.rc = 1
    got = w.run()
    check(colours(got) == "G" and "planned move" in got[0][0], "the matching move is reported as planned")
    w.n.rc = 0
    got = w.run()
    check(colours(got) == "G" and "planned move" in got[0][0], "undelivered: the next run reports it again, still planned (%s)" % colours(got))
    check(w.run() == [] and w.run() == [], "delivered once, then silent")


def solvency_other_alerts(tmp):
    """solvency: the unreadable, backing, supply, all-clear and digest messages follow the same rule"""
    w = Solvency(tmp)
    w.run()
    w.broken, w.n.rc = True, 1
    w.run(), w.run()
    check(colours(w.run()) == "Y" and w.rc != 0, "three unreadable runs: 'could not be checked'")
    w.n.rc = 0
    check(colours(w.run()) == "Y", "undelivered: said again on the next run")
    check(w.run() == [], "delivered: silent")
    check(colours(w.run(later=86400)) == "Y", "still blind a day later: said again")
    w.broken, w.n.rc = False, 1
    check(colours(w.run()) == "G", "readable again: all-clear")
    w.n.rc = 0
    check(colours(w.run()) == "G", "undelivered all-clear: said again")
    w.n.rc = 1
    check(colours(w.run("--digest")) == "G", "the daily digest")
    w.n.rc = 0
    check(colours(w.run("--digest")) == "G" and w.run("--digest") == [], "undelivered digest: sent by the next run, then once")
    w.supply = 50200.0
    got = w.run()
    check(colours(got) == "R" and "went UP" in got[0][1], "supply up and reserve short: red")
    check(w.run() == [], "silent while nothing changes")
    check(colours(w.run(later=86400)) == "R", "repeated the next day")
    w.supply = 49990.0
    check(colours(w.run()) == "G", "supply back: all-clear")
    w.sent_total += 10
    check(colours(w.run()) == "Y" and w.run() == [], "a surplus withdrawal that was topped up: one yellow, no 'whole again' after it")


def solvency_low_supply(tmp):
    """solvency: one wrong low supply answer does not turn the true supply into a mint"""
    w = Solvency(tmp)
    w.run()
    w.supply = 12.0
    check(w.run() == [], "a supply that fell: nothing to say")
    w.supply = 49990.0
    check(w.run() == [] and w.rc == 0, "the true figure again: no 'the number of wPCN went UP'")
    w.supply = 49900.0
    w.run(), w.run()
    check(w.state().get("supply") == 49900.0, "read twice, a redemption is accepted")
    w.supply = 49950.0
    got = w.run()
    check(colours(got) == "R" and "went UP" in got[0][1], "and a rise from there is a mint")


def solvency_dry_run(tmp):
    """solvency: --dry-run writes nothing, also when the reserve cannot be read"""
    w = Solvency(tmp)
    w.run()
    before = w.state()
    w.broken = True
    for _ in range(4):
        w.run("--dry-run")
    w.broken = False
    w.spend(30)
    check(w.run("--dry-run") == [] and w.state() == before, "state untouched, nothing sent")
    w.run()
    write(w.mod.STATE_FILE, json.dumps({"core_pcn": 50100.0, "core_sent": 0.0, "last_alert": "ok"}))
    w.core, w.sent_total = 50100.0, 0.0
    check(w.run() == [] and w.rc == 0, "a state file from the version before loads and stays quiet")


# =============================================================== pcoin-disk-watch
FAKE_DF = r"""#!/bin/bash
case " $* " in
  *" -i "*) echo "Filesystem Inodes IUsed IFree IUse% Mounted on"; echo "/dev/vda1 1000 100 900 10% /data1" ;;
  *) echo "Filesystem Size Used Avail Use% Mounted on"; echo "/dev/vda1 38G 1G 2G $(cat "$FAKE/pct")% /data1" ;;
esac
"""
FAKE_NOTIFIER = '#!/bin/bash\nprintf \'%s\\n\' "$2" >> "$FAKE/sent"\nexit "$(cat "$FAKE/rc")"\n'


def disk(tmp):
    """disk-watch: a change is recorded only when the alert about it was delivered"""
    fake, bindir = os.path.join(tmp, "fake"), os.path.join(tmp, "bin")
    os.makedirs(fake)
    os.makedirs(bindir)
    write(os.path.join(bindir, "df"), FAKE_DF, True)
    write(os.path.join(bindir, "du"), "#!/bin/bash\nexit 0\n", True)
    notifier = os.path.join(tmp, "notifier")
    write(notifier, FAKE_NOTIFIER, True)
    state = os.path.join(tmp, "state")

    def run(pct, rc=0, notify=notifier):
        write(os.path.join(fake, "pct"), str(pct))
        write(os.path.join(fake, "rc"), str(rc))
        write(os.path.join(fake, "sent"), "")
        code, _ = run_bash(bindir, os.path.join(SRC, "pcoin-disk-watch"), (),
                           {"FAKE": posix(fake), "DISK_STATE": posix(state), "PCOIN_NOTIFY": posix(notify)})
        return code, read(os.path.join(fake, "sent"))

    code, sent = run(50)
    check(code == 0 and not sent and "/data1 ok" in read(state), "50%: silent, exit 0, state recorded")
    code, sent = run(95, rc=1)
    check("CRIT /data1 at 95%" in sent and code != 0, "95%%, delivery refused: the run fails (exit %d)" % code)
    code, sent = run(95)
    check("CRIT /data1 at 95%" in sent and code == 0, "the next run says it again")
    code, sent = run(95)
    check(not sent and code == 0, "delivered: silent while nothing changes")
    code, sent = run(50, notify=notifier + "-missing")
    check(not sent and code != 0 and "/data1 crit" in read(state), "no notifier on the host: the recovery is not recorded")
    code, sent = run(50)
    check("RECOVERED /data1" in sent and code == 0, "and is said once there is one")


# ======================================================= pcoin-majority-line-watch
def majority(tmp):
    """majority-line-watch: the channel hears about every crossing, also after a refused message"""
    m = load("pcoin-majority-line-watch")
    n = Notifier(m)
    src, state = os.path.join(tmp, "dist.json"), os.path.join(tmp, "s", "state.json")

    def run(share):
        write(src, json.dumps({
            "generated_utc": m.datetime.datetime.now(m.UTC).isoformat(), "blocks": 4000, "window_days": 30,
            "parties": [{"id": "project", "share": share, "ci_low": share - 1, "ci_high": share + 1}], "daily": []}))
        rc, _ = run_main(m, "--file", src, "--state", state)
        return rc, [s for s, _ in n.take()]

    check(run(40) == (0, []), "40%: silent")
    n.rc = 1
    rc, sent = run(50.4)
    check(rc != 0 and len(sent) == 1 and "reached the 50% line" in sent[0], "50.4%, delivery refused: the run fails")
    since = json.loads(read(state)).get("line_since")
    n.rc = 0
    rc, sent = run(49.5)
    check(rc == 0 and len(sent) == 1 and "reached the 50% line" in sent[0],
          "the next run says it, even with the figure wobbling to 49.5%% (%s)" % sent)
    check(since and json.loads(read(state)).get("line_since") == since, "and the seven days count from the first crossing")
    check(run(50.2) == (0, []), "delivered: silent until the daily reminder")
    n.rc = 1
    rc, sent = run(48.5)
    n.rc = 0
    rc, sent = run(48.5)
    check(len(sent) == 1 and "back under the 50% line" in sent[0], "back under the line: also said again after a refusal")
    check(run(48.5) == (0, []), "and then silent")
    n.rc = 1
    run(40)
    n.rc = 0
    check(len(run(40)[1]) == 1 and run(40) == (0, []), "the way down: the same")


# ===================================================== pcoin-thirdparty-pool-watch
def thirdparty(tmp):
    """thirdparty-pool-watch: a step nobody was told about is not marked as said"""
    m = load("pcoin-thirdparty-pool-watch")
    n = Notifier(m)
    m.STATE = os.path.join(tmp, "s", "pools.json")
    api = {"pools": [{"poolStats": {"poolHashrate": 1200, "connectedMiners": 2}, "totalBlocks": 0}]}
    m.fetch = lambda url: api
    n.rc = 1
    rc, _ = run_main(m)
    check(len(n.take()) == 2 and rc != 0, "pool active and hashing, both messages refused: the run fails")
    n.rc = 0
    rc, _ = run_main(m)
    check(len(n.take()) == 2 and rc == 0, "the next run sends both")
    rc, _ = run_main(m)
    check(n.take() == [] and rc == 0, "and then it is silent")
    api["pools"][0]["totalBlocks"] = 1
    m.NOTIFY = os.path.join(tmp, "nothing-here")
    n.exc = FileNotFoundError(2, "no notifier")
    rc, _ = run_main(m)
    m.NOTIFY, n.exc = os.path.abspath(__file__), None
    n.take()
    run_main(m)
    check([s for s, _ in n.take() if "first PCN block" in s] != [], "a host without the notifier did not swallow the first block")


# ======================================================== pcoin-concentration-watch
def concentration(tmp):
    """concentration-watch: 'suppressed: unchanged' only after a delivered message"""
    m = load("pcoin-concentration-watch")
    n = Notifier(m)
    state = os.path.join(tmp, "conc.json")
    world = {}
    m.find_cli = lambda: ["cli"]
    m.pool_miner_counts = lambda: [("pool.pc.am", 5)]
    m.classify = lambda blk, ours, custom_ours=False: blk

    def rpc(cli, *args):
        if args[0] == "getblockcount":
            return "10"
        if args[0] == "getblockhash":
            return args[1]
        return ("solo", "pc1qbig") if int(args[1]) <= world["big"] else \
               ("ours", "pool.pc.am") if int(args[1]) <= world["big"] + world["ours"] else ("solo", "a%s" % args[1])
    m.rpc = rpc

    def run(big, ours, rc):
        world.update(big=big, ours=ours)
        n.rc = rc
        code, _ = run_main(m, "--window", "10", "--state", state)
        return code, [s for s, _ in n.take()]

    code, sent = run(6, 0, 1)
    check(len(sent) == 1 and code != 0, "one miner has 60%%, delivery refused: the run fails (%s, rc %s)" % (sent, code))
    code, sent = run(6, 0, 0)
    check(len(sent) == 1 and code == 0, "the next run says it again")
    check(run(6, 0, 0) == (0, []), "delivered: suppressed until something changes")
    run(0, 0, 1)
    code, sent = run(0, 0, 0)
    check(len(sent) == 1 and GREEN in sent[0], "the all-clear, refused once, is said by the next run")
    check(run(0, 0, 0) == (0, []), "and then it is over")
    run(0, 6, 1)
    code, sent = run(0, 6, 0)
    check(len(sent) == 1 and "Our pools" in sent[0] and run(0, 6, 0) == (0, []), "the same for our own pools' share")
    run(0, 1, 1)
    code, sent = run(0, 1, 0)
    check(len(sent) == 1 and "back under half" in sent[0], "and for its all-clear")


PARTS = {
    "notify": [notify_basics, notify_unconfigured, notify_flood_short, notify_flood_long, notify_budget,
               notify_no_answer, notify_markdown, notify_named_problem, notify_token],
    "solvency": [solvency_lost_alert, solvency_stays_open, solvency_second_fall, solvency_tiny_fall,
                 solvency_acknowledged, solvency_planned, solvency_other_alerts, solvency_low_supply, solvency_dry_run],
    "disk": [disk], "majority": [majority], "thirdparty": [thirdparty], "concentration": [concentration],
}

if __name__ == "__main__":
    wanted = sys.argv[1:] or list(PARTS)
    print("scripts under test: %s" % SRC)
    for part in wanted:
        if part in ("notify", "disk") and not find_bash():
            check(False, "%s needs bash (set SEEDMON_BASH)" % part)
            continue
        for fn in PARTS[part]:
            scenario(fn)
    print("\n%s" % ("ALL PASSED" if not FAILS else "%d FAILED:\n  %s" % (len(FAILS), "\n  ".join(FAILS))))
    sys.exit(1 if FAILS else 0)
