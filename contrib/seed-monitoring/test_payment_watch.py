#!/usr/bin/env python3
"""pcoin-deposit-watch and pcoin-payment-report: what they run, say and hide.

    python test_payment_watch.py [part ...]     parts: login deposit report
                                                (slow on Windows, name one there)

Both read the database logins of the websites they watch, as root, from files
that belong to the web server's user. Until 2026-12-23 they did it with `eval`,
so a login of the right shape was a command run as root. They also skipped a
check they could not do, and counted an alert nobody received as sent.

NOTHING HERE TOUCHES A DATABASE, A CONTAINER OR TELEGRAM. mysql, sqlite3, docker,
curl and pcoin-notify are scripts on PATH that write down how they were called
and answer from a table. The fixed paths are moved into a temp directory.

SEEDMON_DIR=<dir> runs the same checks against the copies in that directory.
"""
import json
import os
import shutil
import sys
import tempfile
import time

from test_alert_delivery import (FAILS, SRC, YELLOW, check, find_bash, posix, read, run_bash,
                                 scenario, write)

NOW = int(time.time())
RAILS = "checker webbuilderbot aicontrol 3dmodels.pc.am portrait2video webai pcnaibot"

# One fake for every client: the first rule whose words are all in the call wins.
# A rule is "word|word<TAB>answer"; the answer "FAIL" is an error without output.
FAKE_CLIENT = r"""#!/bin/bash
me="${0##*/}"
all="$*"
{ printf 'CALL %s\n' "$me"; printf 'ARG %s\n' "$@"; printf 'PWD_ENV %s\n' "${MYSQL_PWD-}"; printf 'HOME_ENV %s\n' "$HOME"; } >> "$FAKE/calls"
case " $* " in *" --config - "*) { printf 'CONFIG '; cat; } >> "$FAKE/calls" ;; esac
while IFS=$'\t' read -r want answer; do
    ok=1
    IFS='|' read -ra words <<< "$want"
    for w in "${words[@]}"; do case "$me $all" in *"$w"*) ;; *) ok=0; break ;; esac; done
    [ "$ok" = 1 ] || continue
    [ "$answer" = FAIL ] && exit 1
    printf '%b\n' "$answer"
    exit 0
done < "$FAKE/rules"
exit 0
"""
FAKE_NOTIFY = r"""#!/bin/bash
{ printf 'KEY %s\n' "${ALERT_KEY-}"; printf 'SUBJ %s\n' "$1"; printf 'BODY %s\n' "$2"; echo END; } >> "$FAKE/sent"
exit "$(cat "$FAKE/notify-rc" 2>/dev/null || echo 0)"
"""
PATHS = {
    "pcoin-deposit-watch": [
        ("CHK=/var/www/checker_pc_am/config/config.json\n", "CHK=%s/checker.json\n"),
        ("WBB=${WBB-/var/www/ai-bots/bots/webbuilderbot/config.json}\n", "WBB=%s/wbb.json\n"),
        ("AIC=/var/www/ai-control-server/.env\n", "AIC=%s/aic.env\n"),
        ("WEBAI=/var/www/webai-server/.env\n", "WEBAI=%s/webai.env\n"),
        ("M3D_LOG=/var/www/3dmodels.pc.am/logs/pcn.log\n", "M3D_LOG=%s/m3d.log\n"),
        ("M3D_DIR=/var/www/3dmodels.pc.am/code\n", "M3D_DIR=%s/m3d\n"),
    ],
    "pcoin-payment-report": [
        ("CHK=/var/www/checker_pc_am/config/config.json\n", "CHK=%s/checker.json\n"),
        ("WBB=${WBB-/var/www/ai-bots/bots/webbuilderbot/config.json}\n", "WBB=%s/wbb.json\n"),
        ("AIC=/var/www/ai-control-server/.env\n", "AIC=%s/aic.env\n"),
        ("M3D=/var/www/3dmodels.pc.am/code\n", "M3D=%s/m3d\n"),
        ("SEEN=/var/lib/pcoin-monitor/reported-credits\n", "SEEN=%s/seen\n"),
    ],
}


class Box:
    def __init__(self, tmp, script):
        self.tmp, self.fake, self.bin = tmp, os.path.join(tmp, "fake"), os.path.join(tmp, "bin")
        os.makedirs(self.fake)
        os.makedirs(self.bin)
        for name in ("mysql", "mariadb", "sqlite3", "docker", "curl"):
            write(os.path.join(self.bin, name), FAKE_CLIENT, True)
        # Windows has no python3; the scripts call it by that name.
        write(os.path.join(self.bin, "python3"), '#!/bin/bash\nexec "%s" "$@"\n' % posix(sys.executable), True)
        write(os.path.join(self.bin, "logger"), '#!/bin/bash\nshift 3 2>/dev/null; echo "$*" >> "$FAKE/log"\n', True)
        write(os.path.join(self.bin, "notify"), FAKE_NOTIFY, True)
        src = read(os.path.join(SRC, script)).replace("\r\n", "\n")
        for old, new in PATHS[script]:
            assert src.count(old) == 1, "%s no longer has the line %r" % (script, old)
            src = src.replace(old, new % posix(tmp))
        self.script = os.path.join(tmp, script)
        write(self.script, src, True)
        write(os.path.join(tmp, "conf"), "")
        self.rules = []
        self.env = {}

    # ---- the world
    def rule(self, words, answer):
        """Later rules win, so a test can break one thing in a healthy world."""
        self.rules.insert(0, (words, str(answer)))

    def healthy(self):
        login = {"db_user": "app", "db_pass": "pw", "db_name": "appdb"}
        write(os.path.join(self.tmp, "checker.json"), json.dumps(login))
        write(os.path.join(self.tmp, "wbb.json"), json.dumps(login))
        for f in ("aic.env", "webai.env"):
            write(os.path.join(self.tmp, f), "PORT=1\nDB_USER=app\nDB_PASS=pw=1\nDB_NAME=appdb\n")
        os.makedirs(os.path.join(self.tmp, "m3d"), exist_ok=True)
        tick = "[x] seen=17 recorded=0 credited=0\n"
        write(os.path.join(self.tmp, "m3d.log"), tick * 400)
        write(os.path.join(self.tmp, "pcnai.log"), tick * 400)
        write(os.path.join(self.tmp, "pcnai.db"), "x")
        write(os.path.join(self.tmp, "pcnai.conf"), "x")
        self.beat()
        hb = json.dumps({"at": NOW - 30, "ok": True, "last_error": None, "summary": {"skipped": []}})
        self.rule("mysql|last_poll_at", NOW - 30)
        self.rule("mysql|pcoin_watcher_heartbeat", hb)
        for words in ("mysql|COUNT(*)", "sqlite3|COUNT(*)", "docker|COUNT(*)"):
            self.rule(words, 0)
        self.rule("docker|compose ps -q db", "c0ffee")
        self.rule("docker|inspect", "MARIADB_ROOT_PASSWORD_FILE=/run/secrets/root\\nMARIADB_DATABASE=models")
        self.p2v()
        self.env.update(P2V_MONITOR_URL="https://p2v.test/status", P2V_MONITOR_TOKEN="p2vsecret",
                        RAILS_EXPECTED=RAILS)

    def p2v(self, **change):
        d = {"ok": True, "enabled": True, "heartbeat_age_s": 48, "stuck": 0, "reorged": 0}
        for k, v in change.items():
            d.pop(k) if v is None else d.update({k: v})
        self.rule("curl", json.dumps(d))

    def beat(self, **change):
        d = {"at": NOW - 30, "ok": True, "last_error": None, "summary": {"skipped": []}}
        d.update(change)
        write(os.path.join(self.tmp, "hb.json"), json.dumps(d))

    # ---- one run
    def run(self, *args, notify_rc=0, **env):
        for f in ("calls", "sent", "log"):
            p = os.path.join(self.fake, f)
            if os.path.exists(p):
                os.remove(p)
        write(os.path.join(self.fake, "notify-rc"), str(notify_rc))
        write(os.path.join(self.fake, "rules"), "".join("%s\t%s\n" % r for r in self.rules))
        t = posix(self.tmp)
        e = dict(self.env, FAKE=posix(self.fake), CONF=t + "/conf", NOTIFY=t + "/bin/notify", STATE_DIR=t + "/state",
                 PCNAI_CONF=t + "/pcnai.conf", PCNAI_DB=t + "/pcnai.db", PCNAI_HB=t + "/hb.json",
                 PCNAI_LOG=t + "/pcnai.log", PYTHONUTF8="1")
        e.update(env)
        self.rc, self.out = run_bash(self.bin, self.script, args, e, timeout=110)
        self.sent = []
        for block in read(os.path.join(self.fake, "sent")).split("END\n"):
            if block.strip():
                key, rest = block.split("\n", 1)
                subj, body = rest.split("\n", 1)
                self.sent.append((key[4:], subj[5:], body[5:]))
        self.calls = read(os.path.join(self.fake, "calls"))
        self.args = "\n".join(l for l in self.calls.split("\n") if l.startswith("ARG "))
        self.log = read(os.path.join(self.fake, "log"))
        return self.sent

    def subjects(self):
        return [s for _, s, _ in self.sent]


def deposit(tmp):
    b = Box(tmp, "pcoin-deposit-watch")
    b.healthy()
    return b


# ===================================================================== both
HOSTILE = ["x; touch PWNED; #", "$(touch PWNED)", "`touch PWNED`", "'$(touch PWNED)", "a'b\"c$HOME", "p w&d|1>2"]


def hostile_login(tmp):
    """A login from a website's settings file is text, whatever is in it"""
    for script in ("pcoin-deposit-watch", "pcoin-payment-report"):
        ran, wrong, shown = [], [], []
        for i, pw in enumerate(HOSTILE):
            b = Box(os.path.join(tmp, "%s-%d" % (script, i)), script)
            b.healthy()
            for f in ("checker.json", "wbb.json"):
                write(os.path.join(b.tmp, f), json.dumps({"db_user": "app", "db_pass": pw, "db_name": "appdb"}))
            b.run()
            if any("PWNED" in files for _, _, files in os.walk(b.tmp)) or os.path.exists("PWNED"):
                ran.append(pw)
            if "PWD_ENV %s\n" % pw not in b.calls:
                wrong.append(pw)
            if pw in b.args:
                shown.append(pw)
        check(not ran, "%s: no password was run as a command %s" % (script, ran))
        check(not wrong, "%s: the database got every password exactly as written %s" % (script, wrong))
        check(not shown, "%s: and never as an argument %s" % (script, shown))
        homes = {l for c in b.calls.split("CALL ")[1:] if c.startswith("mysql")
                 for l in c.split("\n") if l.startswith("HOME_ENV ")}
        check(homes == {"HOME_ENV /nonexistent"}, "%s: root's own ~/.my.cnf cannot override it (%s)" % (script, homes))
    if os.path.exists("PWNED"):
        os.remove("PWNED")


# ===================================================================== pcoin-deposit-watch
def dw_healthy(tmp):
    """All seven rails healthy: nothing sent, exit 0, and it says how many it looked at"""
    b = deposit(tmp)
    b.run()
    check(b.sent == [] and b.rc == 0, "no alert, exit 0 (rc %s, %s)" % (b.rc, b.subjects()))
    check("all PCN deposit watchers healthy (7 rails checked)" in b.log + b.out, "the log says 7 rails were checked")
    check("p2vsecret" not in b.args and "p2vsecret" in b.calls, "the status page's token is not an argument")
    check("PWD_ENV pw=1\n" in b.calls, "a password with '=' in it arrives whole")


def dw_unreadable(tmp):
    """Every check that cannot run says so; none of them passes for a healthy one"""
    b = deposit(tmp)

    def broken(label, what, n=1):
        b.run()
        got = [s for s in b.subjects() if label in s and ("cannot be checked" in s or "cannot tell" in s)]
        check(len(got) == n and b.rc == 0, "%s (%s)" % (what, b.subjects()))
        b.rules = list(rules)

    rules = list(b.rules)
    login = read(os.path.join(tmp, "checker.json"))
    write(os.path.join(tmp, "checker.json"), "{not json")
    broken("checker.pc.am", "checker: settings file is not JSON")
    write(os.path.join(tmp, "checker.json"), login)
    env = read(os.path.join(tmp, "aic.env"))
    write(os.path.join(tmp, "aic.env"), "DB_PASS=x\n")
    broken("aicontrol", "aicontrol: no database user in its settings")
    write(os.path.join(tmp, "aic.env"), env)
    b.rule("mysql|pcoin_watcher_heartbeat", "")
    broken("webai", "webai: the heartbeat is empty")
    b.rule("mysql|pcoin_watcher_heartbeat", json.dumps({"at": "soon", "ok": True}))
    broken("webai", "webai: the heartbeat time is not a number")
    b.rule("mysql|last_poll_at", (NOW - 30) * 1000)
    broken("checker.pc.am", "checker: the heartbeat is in milliseconds, so it could never become old")
    b.rule("docker|compose ps -q db", "")
    broken("3dmodels.pc.am", "3dmodels: the database container is gone")
    b.rule("docker|inspect", "OTHER=1")
    broken("3dmodels.pc.am", "3dmodels: the container's settings have other names")
    b.rule("docker|COUNT(*)", "FAIL")
    broken("3dmodels.pc.am", "3dmodels: the query fails")
    b.p2v(stuck=None)
    broken("portrait2video", "portrait2video: the status has no 'stuck' any more")
    b.p2v(reorged="none", enabled=None)
    broken("portrait2video", "portrait2video: 'reorged' is not a number and 'enabled' is missing")
    b.rule("curl", "<html>502</html>")
    broken("portrait2video", "portrait2video: the answer is not JSON", 2)
    b.rule("sqlite3|chat_id IS NULL", "FAIL")
    broken("pcnaibot", "pcnaibot: the orphan query fails")
    b.rule("sqlite3|flagged_reason", "FAIL")
    broken("pcnaibot", "pcnaibot: the flagged query fails")
    b.rule("mysql|pcoin_watcher_heartbeat", json.dumps({"at": NOW - 30, "ok": True, "summary": {"skipped": ["disabled"]}}))
    b.rule("mysql|pcn_addresses", "FAIL")
    broken("webai", "webai: switched off, and whether anyone holds an address cannot be read")
    b.beat(summary={"skipped": ["disabled"]})
    b.rule("sqlite3|pcn_addresses", "FAIL")
    broken("pcnaibot", "pcnaibot: the same")
    b.beat()
    os.remove(os.path.join(tmp, "pcnai.log"))
    broken("pcnaibot", "pcnaibot: its log is gone, so 'alive and crediting nothing' cannot be seen")
    write(os.path.join(tmp, "pcnai.log"), "a line of another shape\n" * 400)
    broken("pcnaibot", "pcnaibot: its log changed shape")
    write(os.path.join(tmp, "pcnai.log"), "[x] seen=1\n" * 4)
    b.run()
    check(b.sent == [], "a log that was just rotated is not a problem (%s)" % b.subjects())


def dw_faults(tmp):
    """The faults it was written for still alert"""
    b = deposit(tmp)
    rules = list(b.rules)
    b.rule("mysql|last_poll_at", NOW - 3600)
    b.run()
    check(sorted(b.subjects()) == ["\U0001F534 checker.pc.am has stopped crediting PCN payments",
                                   "\U0001F534 webbuilderbot has stopped crediting PCN payments"],
          "two stopped checkers, two alerts (%s)" % b.subjects())
    b.rules = list(rules)
    b.rule("mysql|'seen','confirming'|COUNT(*)", 2)
    b.run()
    check(len(b.sent) == 4 and all("2 PCN payment(s) stuck" in s for s in b.subjects()), "stuck payments on the four MySQL rails")
    b.rules = list(rules)
    b.p2v(stuck=1, reorged=2)
    b.run()
    check(len(b.sent) == 2, "portrait2video: one held and two reorged (%s)" % b.subjects())
    b.rules = list(rules)
    b.p2v(enabled=False)
    b.run()
    check(len(b.sent) == 1 and "DISABLED" in b.subjects()[0], "portrait2video: switched off (%s)" % b.subjects())
    b.rules = list(rules)
    write(os.path.join(tmp, "m3d.log"), "[x] seen=17 credited=0 skipped=index_unhealthy\n" * 40)
    b.run()
    check(len(b.sent) == 1 and "holding" in b.subjects()[0], "3dmodels: alive and holding (%s)" % b.subjects())


def dw_one_message(tmp):
    """One problem is one message: the figure in it moves, its name does not"""
    b = deposit(tmp)
    rules = list(b.rules)
    b.env["RAILS_EXPECTED"] = RAILS
    keys = []
    for age in (3600, 3900):
        b.rules = list(rules)
        b.rule("mysql|last_poll_at", NOW - age)
        b.run()
        keys.append([k for k, s, _ in b.sent if "checker" in s])
    check(keys[0] == keys[1] and keys[0] and keys[0][0], "still stopped 5 min later: the same key (%s)" % keys)
    b.rules = list(rules)
    b.run()
    check(b.sent == [] and b.rc == 0, "it runs again: quiet")
    time.sleep(1.1)
    b.rule("mysql|last_poll_at", NOW - 3600)
    b.run()
    again = [k for k, s, _ in b.sent if "checker" in s]
    check(again and again != keys[0], "it stops a second time: a new key, so it is told at once")
    b.rules = list(rules)
    b.run()
    b.rule("mysql|'seen','confirming'|COUNT(*)", 1)
    one = [k for k, s, _ in b.run() if "checker" in s]
    b.rule("mysql|'seen','confirming'|COUNT(*)", 2)
    two = [k for k, s, _ in b.run() if "checker" in s]
    check(one and two and one != two, "a second stuck payment is told at once")
    b.rules = list(rules)
    b.beat(ok=False, last_error="explorer -> HTTP 502")
    quiet = b.run()
    first = [k for k, _, _ in b.run()]
    second = [k for k, _, _ in b.run()]
    check(quiet == [] and first and first == second, "a failing checker: quiet once, then one key (%s %s)" % (first, second))


def dw_undelivered(tmp):
    """An alert Telegram refused is not an alert that was sent"""
    b = deposit(tmp)
    b.rule("mysql|last_poll_at", NOW - 3600)
    b.run(notify_rc=1)
    check(b.rc == 2, "refused: exit 2 (got %s)" % b.rc)
    b.run()
    check(b.rc == 0 and len(b.sent) == 2, "the next run says it again, exit 0")
    b = deposit(os.path.join(tmp, "gap"))
    b.env.update(P2V_MONITOR_URL="", RAILS_EXPECTED=RAILS)
    b.run(notify_rc=1)
    check(b.rc == 2 and len(b.sent) == 1 and "not being watched" in b.subjects()[0], "a rail nobody watches, refused (%s)" % b.subjects())
    b.run()
    check(b.rc == 0 and len(b.sent) == 1, "is said again")
    b.run()
    check(b.rc == 0 and b.sent == [], "and then once a day")


# ===================================================================== pcoin-payment-report
ROW = "7\\tkim\\tpc1qexampleaddress\\t123000000\\t0.02\\t0.0207\\t2\\t%s\\t22000\\t3\\t2026-12-22 10:00:00"


def report(tmp):
    b = Box(tmp, "pcoin-payment-report")
    b.healthy()
    b.rules = []
    for words in ("mysql|-e", "docker|-e"):
        b.rule(words, "")
    write(os.path.join(tmp, "conf"), 'RAILS_EXPECTED="checker.pc.am webbuilderbot aicontrol 3dmodels.pc.am"\n')
    return b


def pr_reports(tmp):
    """A credit is reported once, and again when the first report did not arrive"""
    b = report(tmp)
    b.run()
    check(b.sent == [] and b.rc == 0, "a quiet day: nothing sent, exit 0 (rc %s, %s)" % (b.rc, b.subjects()))
    b.rule("mysql|LEFT JOIN users|username", ROW % ("ab" * 32))
    b.rule("docker|-e", ROW % ("cd" * 32))
    b.run(notify_rc=1)
    check(len(b.sent) == 2 and b.rc == 2, "two credits, both refused: exit 2 (rc %s, %d sent)" % (b.rc, len(b.sent)))
    b.run()
    check(len(b.sent) == 2 and b.rc == 0 and any("1.23 PCN" in s for s in b.subjects()), "the next run sends both (%s)" % b.subjects())
    b.run()
    check(b.sent == [] and b.rc == 0, "and then never again")
    check("PWD_ENV pw\n" in b.calls and "ARG -ppw" not in b.calls, "the password is not an argument")


def pr_blind(tmp):
    """A database that no longer answers is not a quiet day"""
    b = report(tmp)
    b.rule("mysql|-e", "FAIL")
    b.run()
    check(sorted(s.split(" for ")[1] for s in b.subjects()) == ["aicontrol are missing", "checker.pc.am are missing", "webbuilderbot are missing"],
          "three rails whose login stopped working are named (%s)" % b.subjects())
    b.rule("docker|-e", "FAIL")
    b.run(notify_rc=1)
    check(len(b.sent) == 4 and b.rc == 2, "a fourth, and Telegram refuses: exit 2 (rc %s, %d)" % (b.rc, len(b.sent)))


PARTS = {
    "login": [hostile_login],
    "deposit": [dw_healthy, dw_unreadable, dw_faults, dw_one_message, dw_undelivered],
    "report": [pr_reports, pr_blind],
}

if __name__ == "__main__":
    if not find_bash():
        sys.exit("this test needs bash (set SEEDMON_BASH)")
    print("scripts under test: %s" % SRC, flush=True)
    for part in sys.argv[1:] or list(PARTS):
        for fn in PARTS[part]:
            scenario(fn)
            sys.stdout.flush()
    print("\n%s" % ("ALL PASSED" if not FAILS else "%d FAILED:\n  %s" % (len(FAILS), "\n  ".join(FAILS))))
    sys.exit(1 if FAILS else 0)
