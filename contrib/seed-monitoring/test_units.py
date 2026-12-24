#!/usr/bin/env python3
"""A monitor that breaks has to say so: OnFailure= in every unit, and honest exit codes.

    python test_units.py

1. Every .service in this folder names pcoin-alert@%n.service in OnFailure=, in
   [Unit]. Under [Service] systemd ignores the line without a word, which is how
   two monitors here could never alert until 2026-09-24. The one exception is
   pcoin-alert@.service itself: it is what OnFailure= starts, and an OnFailure= of
   its own would make a failed alert start another alert, for ever.
2. pcoin-chain-heartbeat fails when it posted nothing. It used to end "no usable
   bitcoin-cli on this host" with exit 0, which systemd calls a success.
3. The normal, nothing-to-report run of a unit that got OnFailure= exits 0, so the
   line cannot page for nothing. (The other units' normal runs are checked in
   test_alert_delivery.py.)
4. The same OnFailure= in every unit a timer starts anywhere under contrib/, and a
   text in pcoin-unit-failed for each of them: "pcoin-x is one of the PCoin
   background checks" tells the owner nothing.
5. What pcoin-unit-failed says about a message Telegram refused and about a Discord
   token that was taken away.
6. The answer bot is started by the file the watchers write, and nothing that is
   started every few seconds runs into systemd's limit of five starts in ten.

Nothing is sent: Telegram, the node and systemctl are fakes.
SEEDMON_DIR=<dir> checks the copies in that directory instead.
"""
import glob
import importlib.machinery
import importlib.util
import io
import os
import re
import shutil
import subprocess
import sys
import tempfile
from contextlib import redirect_stderr, redirect_stdout

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.abspath(os.environ.get("SEEDMON_DIR") or HERE)
WANT = "OnFailure=pcoin-alert@%n.service"
FAILS = []


def check(cond, what):
    print("  %s %s" % ("ok  " if cond else "FAIL", what))
    if not cond:
        FAILS.append(what)


def onfailure_lines(path):
    """[(section, line)] for every OnFailure= in a unit file, comments left out."""
    section, out = None, []
    with open(path, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if line.startswith("[") and line.endswith("]"):
                section = line
            elif line.startswith("OnFailure="):
                out.append((section, line))
    return out


def units():
    print("every unit reports its own failure")
    files = sorted(glob.glob(os.path.join(SRC, "*.service")))
    check(len(files) > 10, "found the unit files (%d)" % len(files))
    for path in files:
        name = os.path.basename(path)
        got = onfailure_lines(path)
        if name == "pcoin-alert@.service":
            check(got == [], "%s: has none, a failed alert must not start another" % name)
        else:
            check(got == [("[Unit]", WANT)], "%s: %s in [Unit]%s" % (name, WANT, "" if got else " -- MISSING"))
    for path in sorted(glob.glob(os.path.join(SRC, "*.service.d", "*.conf"))):
        got = onfailure_lines(path)
        check(all(s == "[Unit]" for s, _ in got), "%s: nothing under the wrong section" % os.path.relpath(path, SRC))


def timers_everywhere():
    contrib = os.path.dirname(HERE)
    if SRC != HERE or os.path.basename(contrib) != "contrib":
        return
    print("every unit that a timer starts, in all of contrib/")
    with open(os.path.join(SRC, "pcoin-unit-failed"), encoding="utf-8") as f:
        text = f.read()
    cases = text[text.index('case "${UNIT%.service}" in'):text.index("in_list()")]
    named = {n for m in re.finditer(r"^    ([a-z0-9|-]+)\)$", cases, re.M) for n in m.group(1).split("|")}
    seen = 0
    for timer in sorted(glob.glob(os.path.join(contrib, "**", "*.timer"), recursive=True)):
        unit = timer[:-len("timer")] + "service"
        rel = os.path.relpath(unit, contrib).replace(os.sep, "/")
        if rel.startswith("fleet-health/") or not os.path.exists(unit):
            continue                    # a desktop miner's own watchdog: no ops channel there
        seen += 1
        name = os.path.basename(unit)[:-len(".service")]
        check(onfailure_lines(unit) == [("[Unit]", WANT)] and name in named,
              "%s: %s" % (rel, "reports its failure, in words" if name in named else "NO TEXT in pcoin-unit-failed"))
    check(seen > 30, "found them (%d)" % seen)


def started_by_the_spool():
    print("the answer bot starts when a message arrives")

    def settings(name):
        with open(os.path.join(SRC, name), encoding="utf-8") as f:
            return dict(x.strip().split("=", 1) for x in f if "=" in x and not x.startswith("#"))
    path = settings("pcoin-group-answer.path")
    check(path.get("Unit", "pcoin-group-answer.service") == "pcoin-group-answer.service" and path.get("WantedBy"), "its .path unit starts it")
    for watcher in ("pcoin-group-watch", "pcoin-discord-watch"):
        with open(os.path.join(SRC, watcher), encoding="utf-8") as f:
            check('"%s"' % path.get("PathChanged") in f.read(), "%s writes the file it looks at" % watcher)
    quick = []
    for timer in glob.glob(os.path.join(SRC, "*.timer")):
        name = os.path.basename(timer)[:-len(".timer")]
        t = settings(name + ".timer")
        every = re.fullmatch(r"(\d+)s?", t.get("OnUnitInactiveSec") or t.get("OnUnitActiveSec") or "")
        if every and int(every.group(1)) < 60:
            quick.append(name)
            check(int(every.group(1)) > 2 or settings(name + ".service").get("StartLimitIntervalSec") == "0",
                  "%s: every %s s, at most five starts in ten seconds" % (name, every.group(1)))
    check("pcoin-group-watch" in quick, "found the quick ones (%d)" % len(quick))
    check(settings("pcoin-group-answer.service").get("StartLimitIntervalSec") == "0", "the answer bot has two starters, so no limit")


def heartbeat():
    print("pcoin-chain-heartbeat: posting nothing is a failure")
    loader = importlib.machinery.SourceFileLoader("heartbeat_under_test", os.path.join(SRC, "pcoin-chain-heartbeat"))
    hb = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
    loader.exec_module(hb)
    sent = []
    hb.send_telegram = lambda token, chat, text: sent.append(text)
    hb.build_report = lambda cli, window, hours: "all fine"
    hb.load_conf = lambda path: conf
    conf = {"TELEGRAM_TOKEN": "1:test", "ALERT_CHAT": "-1"}

    def run():
        del sent[:]
        old, sys.argv = sys.argv, ["pcoin-chain-heartbeat"]
        try:
            with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
                return hb.main() or 0
        finally:
            sys.argv = old

    hb.find_cli = lambda: ["cli"]
    check(run() == 0 and len(sent) == 1, "node there, delivered: exit 0")
    hb.find_cli = lambda: None
    rc = run()
    # 1 would be worded "a background process looks stuck" by pcoin-unit-failed.
    check(rc == 2 and not sent, "no node on this host: exit 2 (got %s)" % rc)
    hb.find_cli = lambda: ["cli"]
    conf = {}
    rc = run()
    check(rc == 2 and not sent, "nowhere to send it: exit 2 (got %s)" % rc)
    conf = {"TELEGRAM_TOKEN": "1:test", "ALERT_CHAT": "-1"}

    def refuse(token, chat, text):
        raise RuntimeError("HTTP 429")
    hb.send_telegram = refuse
    rc = run()
    check(rc == 2, "Telegram refused it: exit 2 (got %s)" % rc)


def find_bash():
    for c in (os.environ.get("SEEDMON_BASH"), shutil.which("bash"),
              "C:/Program Files/Git/usr/bin/bash.exe", "/bin/bash"):
        if c and os.path.isfile(c) and "system32" not in c.lower() and "windowsapps" not in c.lower():
            return c
    return None


FAKE_SYSTEMCTL = r"""#!/bin/bash
# One timer. $FAKE_NEXT is its next run; empty means systemd scheduled none.
# $FAKE_STATE is what its service does: one word, or one for each time it is asked.
case "$1" in
  list-units) echo "pcoin-x.timer loaded active waiting" ;;
  show)
    if [ "$2" = pcoin-x.service ]; then
      n=$(wc -l < "$FAKE_LOG.asked"); echo >> "$FAKE_LOG.asked"
      states=(${FAKE_STATE:-inactive}); echo "${states[n]:-${states[-1]}}"; exit 0
    fi
    case " $* " in
      *" --value "*) echo pcoin-x.service ;;
      *) echo "ActiveState=active"; echo "TimersMonotonic={ OnUnitActiveUSec=1h ; next_elapse=0 }"
         echo "NextElapseUSecRealtime="; echo "NextElapseUSecMonotonic=$FAKE_NEXT" ;;
    esac ;;
  start) echo "$*" >> "$FAKE_LOG" ;;
esac
"""


FAKE_JOURNAL = r"""#!/bin/bash
cat "$FAKE_JOURNAL_TEXT"
"""


def unit_failed():
    print("pcoin-unit-failed: what it says")
    bash = find_bash()
    if not bash:
        check(False, "needs bash (set SEEDMON_BASH)")
        return
    tmp = tempfile.mkdtemp(prefix="units-")
    try:
        for name, text in (("systemctl", "#!/bin/bash\n"), ("logger", "#!/bin/bash\n"), ("journalctl", FAKE_JOURNAL),
                           ("say", '#!/bin/bash\nprintf "%s\\n%s\\n" "$1" "$2"\n>&2 printf "%s\\n%s\\n" "$1" "$2" > "$FAKE_SAID"\n')):
            p = os.path.join(tmp, name)
            with open(p, "w", encoding="utf-8", newline="\n") as f:
                f.write(text)
            os.chmod(p, 0o755)

        def said(unit, *lines):
            journal, out = os.path.join(tmp, "journal"), os.path.join(tmp, "said")
            with open(journal, "w", encoding="utf-8", newline="\n") as f:
                f.write("\n".join(lines) + "\n")
            env = dict(os.environ, FAKE_JOURNAL_TEXT=journal.replace("\\", "/"), FAKE_SAID=out.replace("\\", "/"))
            subprocess.run([bash, "-c", 'cd "$1" && PATH="$PWD:$PATH" NOTIFY="$PWD/say" && export PATH NOTIFY && exec bash "$2" "$3"',
                            "_", tmp.replace("\\", "/"), os.path.join(SRC, "pcoin-unit-failed").replace("\\", "/"), unit],
                           env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=50)
            with open(out, encoding="utf-8") as f:
                return f.read()

        t = said("pcoin-pool-share-watch.service", "NOT DELIVERED (1): alert went to syslog only; the next run sends it again.",
                 "pcoin-pool-share-watch.service: Main process exited, code=exited, status=2/INVALIDARGUMENT",
                 "pcoin-pool-share-watch.service: Failed with result 'exit-code'.")
        check("Telegram did not take" in t and "Pool share check" in t, "an alert that was refused is not called a broken check")
        t = said("pcoin-discord-watch.service", "Discord HTTP 401 on /channels/1/messages",
                 "pcoin-discord-watch.service: Main process exited, code=exited, status=1/FAILURE",
                 "pcoin-discord-watch.service: Failed with result 'exit-code'.")
        check("does not come back by itself" in t and "clears by itself" not in t, "a revoked Discord token is not called temporary")
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def timer_rearm():
    print("pcoin-timer-rearm: exits 0 with nothing to do, and when it re-armed something")
    bash = find_bash()
    if not bash:
        check(False, "needs bash (set SEEDMON_BASH)")
        return
    tmp = tempfile.mkdtemp(prefix="units-")
    try:
        for name, text in (("systemctl", FAKE_SYSTEMCTL), ("sleep", "#!/bin/bash\n")):
            p = os.path.join(tmp, name)
            with open(p, "w", encoding="utf-8", newline="\n") as f:
                f.write(text)
            os.chmod(p, 0o755)
        log = os.path.join(tmp, "started")

        with open(os.path.join(tmp, "say"), "w", encoding="utf-8", newline="\n") as f:
            f.write('#!/bin/bash\necho "$2" >> "$FAKE_LOG.said"\nexit "$FAKE_RC"\n')
        os.chmod(os.path.join(tmp, "say"), 0o755)

        def said():
            try:
                with open(log + ".said", encoding="utf-8") as f:
                    text = f.read()
                os.remove(log + ".said")
                return text
            except OSError:
                return ""

        def run(nxt, state="inactive", rc=0):
            unix = tmp.replace("\\", "/")
            open(log + ".asked", "w").close()
            env = dict(os.environ, FAKE_NEXT=nxt, FAKE_LOG=log.replace("\\", "/"), FAKE_STATE=state, FAKE_RC=str(rc),
                       NOTIFY=unix + "/say", REARM_UNSENT=unix + "/unsent")
            return subprocess.run(
                [bash, "-c", 'cd "$1" && PATH="$PWD:$PATH" && export PATH && exec bash "$2"', "_",
                 tmp.replace("\\", "/"), os.path.join(SRC, "pcoin-timer-rearm").replace("\\", "/")],
                env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=50).returncode

        check(run("5d 1h") == 0 and not os.path.exists(log), "the timer has a next run: exit 0, nothing started")
        rc = run("infinity")
        check(rc == 0 and os.path.exists(log), "it has none: its service is started, exit 0 (got %s)" % rc)
        os.remove(log)
        check(run("infinity", "activating") == 0 and not os.path.exists(log), "its service is running right now: left alone")
        for states in ("activating inactive", "inactive activating"):
            check(run("infinity", states) == 0 and not os.path.exists(log), "it ended or began between two questions (%s): left alone" % states)
        said()
        rc = run("infinity", "failed", rc=1)
        check(os.path.exists(log), "its last run failed: started all the same")
        check(rc == 2, "and when Telegram refuses the news, the run fails (got %s)" % rc)
        said()
        check(run("5d 1h") == 0 and "pcoin-x" in said(), "the next run tells it, although nothing is stuck any more")
        check(run("5d 1h") == 0 and said() == "", "once")
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    print("files under test: %s" % SRC)
    for part in (units, timers_everywhere, started_by_the_spool, heartbeat, unit_failed, timer_rearm):
        part()
    print("\n%s" % ("ALL PASSED" if not FAILS else "%d FAILED:\n  %s" % (len(FAILS), "\n  ".join(FAILS))))
    sys.exit(1 if FAILS else 0)
