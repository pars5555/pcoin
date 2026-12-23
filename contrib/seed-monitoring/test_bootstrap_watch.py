#!/usr/bin/env python3
"""pcoin-bootstrap-watch: does each way a new node can be locked out actually FIRE?

    python test_bootstrap_watch.py

Runs the real script with a fake `dig`, a fake notifier and a port that really
listens on this machine, so nothing here asks a real name server or sends
anything. SEEDMON_DIR=<dir> runs it against the copy in that directory, which is
how it is proved to fail on the version before the name-server check.
"""
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading

for _s in (sys.stdout, sys.stderr):
    _s.reconfigure(encoding="utf-8", errors="replace")

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(os.path.abspath(os.environ.get("SEEDMON_DIR") or HERE), "pcoin-bootstrap-watch")
FAILS = []


def check(cond, what):
    print("  %s %s" % ("ok  " if cond else "FAIL", what))
    if not cond:
        FAILS.append(what)


# `dig ... A <name> @<server>`: prints the file answers/<server>/<name>. A file
# called <name>.later holds what the second question gets.
FAKE_DIG = """#!/bin/bash
name=""; server=""
while [ $# -gt 0 ]; do
    case "$1" in
        @*) server="${1#@}" ;;
        A) shift; name="$1" ;;
    esac
    shift
done
echo "$server $name" >> "$FAKE/asked"
f="$FAKE/answers/$server/$name"
[ -f "$f" ] && cat "$f" || echo ";; no servers could be reached"
[ -f "$f.later" ] && mv "$f.later" "$f"
exit 0
"""
FAKE_NOTIFY = """#!/bin/bash
printf '%s\\n%s\\n=====\\n' "$1" "$2" >> "$FAKE/sent"
exit "$(cat "$FAKE/notify-rc" 2>/dev/null || echo 0)"
"""
FAKE_LOGGER = """#!/bin/bash
while [ $# -gt 0 ] && [ "$1" != "--" ]; do shift; done
shift
printf '%s\\n' "$*" >> "$FAKE/log"
"""


class World:
    """One made-up internet: healthy unless a test breaks something."""

    def __init__(self):
        self.dir = tempfile.mkdtemp(prefix="bootwatch-")
        self.listener = socket.socket()
        self.listener.bind(("127.0.0.1", 0))
        self.listener.listen(16)
        self.port = self.listener.getsockname()[1]
        threading.Thread(target=self._accept, daemon=True).start()
        os.mkdir(os.path.join(self.dir, "bin"))
        for name, body in (("dig", FAKE_DIG), ("notify", FAKE_NOTIFY), ("logger", FAKE_LOGGER)):
            path = os.path.join(self.dir, "bin", name)
            with open(path, "w", newline="\n") as f:
                f.write(body)
            os.chmod(path, 0o755)
        for resolver in ("1.1.1.1", "8.8.8.8"):
            self.answer(resolver, "seed.test", "127.0.0.1")
            self.answer(resolver, "ns1.test", "10.0.0.1")
            self.answer(resolver, "ns2.test", "10.0.0.2")
        for ns in ("10.0.0.1", "10.0.0.2"):
            self.answer(ns, "x9.crawler.test", "203.0.113.7\n203.0.113.8")
        self.env = {"EXPECTED": "127.0.0.1"}

    def _accept(self):
        while True:
            try:
                self.listener.accept()[0].close()
            except OSError:
                return

    def answer(self, server, name, text, later=None):
        d = os.path.join(self.dir, "answers", server)
        os.makedirs(d, exist_ok=True)
        path = os.path.join(d, name)
        if text is None:
            if os.path.exists(path):
                os.unlink(path)
        else:
            with open(path, "w", newline="\n") as f:
                f.write(text + "\n")
        if later is not None:
            with open(path + ".later", "w", newline="\n") as f:
                f.write(later + "\n")

    def put(self, name, text):
        with open(os.path.join(self.dir, name), "w", newline="\n") as f:
            f.write(text)

    def read(self, name):
        try:
            with open(os.path.join(self.dir, name), encoding="utf-8") as f:
                return f.read()
        except FileNotFoundError:
            return ""

    def run(self):
        bash = shutil.which("bash") or "bash"
        env = dict(os.environ)
        fwd = self.dir.replace("\\", "/")
        env.update(FAKE=fwd, NOTIFY=fwd + "/bin/notify", NAME="seed.test", PORT=str(self.port),
                   SEEDER="crawler.test", SEEDER_NS="ns1.test ns2.test", RETRY_WAIT="0",
                   PATH=os.path.join(self.dir, "bin") + os.pathsep + env["PATH"], **self.env)
        r = subprocess.run([bash, SCRIPT], env=env, capture_output=True, text=True,
                           encoding="utf-8", errors="replace", timeout=90)
        self.rc, self.out = r.returncode, r.stdout + r.stderr
        self.sent = [m for m in self.read("sent").split("=====\n") if m.strip()]
        self.log = self.read("log") + self.out
        return self

    def stop_listening(self):
        # On Linux close() alone leaves the port open while _accept waits on it.
        try:
            self.listener.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        self.listener.close()

    def close(self):
        self.stop_listening()
        shutil.rmtree(self.dir, ignore_errors=True)


def world(fn):
    print(fn.__doc__.strip().split("\n")[0])
    w = World()
    try:
        fn(w)
    finally:
        w.close()


def healthy(w):
    """everything answers"""
    w.run()
    check(w.rc == 0 and not w.sent, "nothing is said (rc %s, %d messages)" % (w.rc, len(w.sent)))
    check("bootstrap ok" in w.log and "name servers ok" in w.log, "both parts are in the log")
    asked = w.read("asked")
    check("10.0.0.1 x9.crawler.test" in asked and "10.0.0.2 x9.crawler.test" in asked,
          "each name server was asked directly, with the question a node asks")


def one_dead(w):
    """one of the two name servers is silent"""
    w.answer("10.0.0.2", "x9.crawler.test", None)
    w.run()
    check(len(w.sent) == 1, "one message (%d)" % len(w.sent))
    m = w.sent[0] if w.sent else ""
    check("ns2.test (10.0.0.2)" in m and "ns1.test" not in m, "it names the silent one and only that one")
    check("Another one still answers" in m, "and says that new nodes can still join")
    check("What to do:" in m, "and what to do")
    check(w.rc == 0, "delivered, so exit 0 (%s)" % w.rc)
    check("bootstrap ok" in w.log, "the check of the seeds still ran")


def both_dead(w):
    """both name servers are silent"""
    for ns in ("10.0.0.1", "10.0.0.2"):
        w.answer(ns, "x9.crawler.test", None)
    w.run()
    check(len(w.sent) == 1, "one message, not two (%d)" % len(w.sent))
    m = w.sent[0] if w.sent else ""
    check("No name server" in m and "ns1.test (10.0.0.1)" in m and "ns2.test (10.0.0.2)" in m, "it names both")
    check("still answers" not in m, "and does not claim that one still answers")
    check("seed.test" in m, "and says how new nodes still get in")


def empty_list(w):
    """a name server that answers, but knows no node any more"""
    w.answer("10.0.0.1", "x9.crawler.test", "")
    w.run()
    check(len(w.sent) == 1 and "ns1.test" in w.sent[0], "an empty list is as useless as no answer")


def restart(w):
    """a name server that was only restarting"""
    w.answer("10.0.0.2", "x9.crawler.test", "", later="203.0.113.9")
    w.run()
    check(not w.sent and w.rc == 0, "the second question settles it, nothing is said")


def one_restarting_one_dead(w):
    """one name server restarts while the other one is dead"""
    w.answer("10.0.0.1", "x9.crawler.test", None)
    w.answer("10.0.0.2", "x9.crawler.test", "", later="203.0.113.9")
    w.run()
    check(len(w.sent) == 1 and "ns1.test" in w.sent[0] and "Another one still answers" in w.sent[0],
          "only the dead one is named, and the other one counts as answering")


def no_address(w):
    """the record of a name server was deleted"""
    for r in ("1.1.1.1", "8.8.8.8"):
        w.answer(r, "ns2.test", None)
    w.run()
    check(len(w.sent) == 1 and "ns2.test (the name has no address)" in w.sent[0], "it is said, with the reason")


def second_resolver(w):
    """1.1.1.1 does not answer this host"""
    for n in ("seed.test", "ns1.test", "ns2.test"):
        w.answer("1.1.1.1", n, None)
    w.run()
    check(not w.sent and w.rc == 0, "8.8.8.8 is asked instead, nothing is said")


def no_lookups(w):
    """no lookup works from this host"""
    for r in ("1.1.1.1", "8.8.8.8"):
        for n in ("seed.test", "ns1.test", "ns2.test"):
            w.answer(r, n, None)
    w.run()
    check(len(w.sent) == 1 and "seed.test does not resolve" in w.sent[0], "one red message about the seed name")
    check("name server" not in "".join(w.sent), "and no guess about the name servers")


def half_the_lookups(w):
    """lookups fail for the seed name and one name server, and the other one is silent"""
    for r in ("1.1.1.1", "8.8.8.8"):
        for n in ("seed.test", "ns1.test"):
            w.answer(r, n, None)
    w.answer("10.0.0.2", "x9.crawler.test", None)
    w.run()
    check(len(w.sent) == 1 and "does not resolve" in w.sent[0],
          "only the red message: with one server not asked, 'nobody answers' would be a guess")
    check("not every one could be asked" in w.log, "the log says so")


def seed_gone_name_servers_fine(w):
    """seed.pc.am was deleted while the name servers are fine"""
    for r in ("1.1.1.1", "8.8.8.8"):
        w.answer(r, "seed.test", None)
    w.run()
    check(len(w.sent) == 1 and "does not resolve" in w.sent[0], "the red message, and only that")
    w.put("notify-rc", "1")
    w.run()
    check(w.rc == 2, "and exit 2 when it could not be delivered (%s)" % w.rc)


def proxied(w):
    """the seed name was put behind the Cloudflare proxy"""
    for r in ("1.1.1.1", "8.8.8.8"):
        w.answer(r, "seed.test", "104.21.52.61")
    w.run()
    check(len(w.sent) == 1 and "behind the Cloudflare proxy" in w.sent[0], "said")
    w.put("notify-rc", "1")
    w.run()
    check(w.rc == 2, "and exit 2 when it could not be delivered (%s)" % w.rc)


def seed_port_closed(w):
    """the seed does not accept connections"""
    w.stop_listening()
    w.run()
    check(len(w.sent) == 1 and "no seed server accepts connections" in w.sent[0], "said")


def missing_record(w):
    """a seed dropped out of the name"""
    w.env["EXPECTED"] = "127.0.0.1 127.0.0.9"
    w.run()
    check(any("dropped out" in m and "127.0.0.9" in m for m in w.sent), "said, with its address")


def unexpected_record(w):
    """somebody added an address to the seed name"""
    for r in ("1.1.1.1", "8.8.8.8"):
        w.answer(r, "seed.test", "127.0.0.1\n203.0.113.99")
    w.run()
    check(len(w.sent) == 1 and "unexpected server" in w.sent[0] and "203.0.113.99" in w.sent[0], "said")


def not_delivered(w):
    """the notifier refuses the message"""
    w.answer("10.0.0.2", "x9.crawler.test", None)
    w.put("notify-rc", "1")
    w.run()
    check(w.rc == 2, "exit 2, so the unit fails and is seen (%s)" % w.rc)
    check("bootstrap ok" in w.log, "the rest of the check still ran")
    w.put("notify-rc", "0")
    w.run()
    check(w.rc == 0 and len(w.sent) == 2, "the next run says it again")


def no_notifier(w):
    """the notifier is not installed"""
    w.answer("10.0.0.2", "x9.crawler.test", None)
    os.unlink(os.path.join(w.dir, "bin", "notify"))
    w.run()
    check(w.rc == 2, "exit 2, not a silent success (%s)" % w.rc)


for f in (healthy, one_dead, both_dead, empty_list, restart, one_restarting_one_dead, no_address,
          second_resolver, no_lookups, half_the_lookups, seed_gone_name_servers_fine, proxied, seed_port_closed, missing_record, unexpected_record,
          not_delivered, no_notifier):
    world(f)
print()
if FAILS:
    print("%d FAILED" % len(FAILS))
    sys.exit(1)
print("ALL PASSED")
