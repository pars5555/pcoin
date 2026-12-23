#!/usr/bin/env python3
"""pcoin-deps-watch: does it see a hole, say it once, and keep saying it until it was delivered?

    python test_deps_watch.py

Imports the real script and replaces what talks to the outside: the servers, the web sources and the
notifier. Nothing is sent and nothing on any server is read.
SEEDMON_DIR=<dir> checks the copy in that directory instead.
"""
import builtins
import importlib.machinery
import importlib.util
import io
import json
import os
import shutil
import sys
import tempfile
import time
from contextlib import redirect_stderr, redirect_stdout

for _s in (sys.stdout, sys.stderr):
    _s.reconfigure(encoding="utf-8", errors="replace")

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(os.path.abspath(os.environ.get("SEEDMON_DIR") or HERE), "pcoin-deps-watch")
DAY = 86400
NOW = int(time.mktime(time.strptime("2026-12-23", "%Y-%m-%d")))
FAILS = []


def check(cond, what):
    print("  %s %s" % ("ok  " if cond else "FAIL", what))
    if not cond:
        FAILS.append(what)


def module():
    loader = importlib.machinery.SourceFileLoader("deps_under_test", SCRIPT)
    m = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
    loader.exec_module(m)
    return m


class Clock:
    def __init__(self):
        self.now = NOW

    def time(self):
        return self.now

    def __getattr__(self, name):
        return getattr(time, name)


class World:
    """Two servers that answer, sources that answer, and nothing wrong. A test breaks one thing."""

    def __init__(self):
        self.m = module()
        self.dir = tempfile.mkdtemp(prefix="deps-")
        self.m.HOSTS = os.path.join(self.dir, "hosts")
        self.m.IGNORE = os.path.join(self.dir, "ignore")
        self.m.STATE = os.path.join(self.dir, "state", "deps.json")
        self.write(self.m.HOSTS, "alpha local\nbeta root@192.0.2.7\n")
        self.clock = self.m.time = Clock()
        self.sent, self.deliver = [], True
        self.m.send = self.send
        self.hosts = {h: self.host() for h in ("alpha", "beta")}
        self.m.ask_host = self.ask_host
        self.releases = [{"version": "v24.24.0", "date": "2026-11-01", "security": True}]
        self.holes = {}             # (package, version) -> [ids]
        self.entries = {}           # id -> OSV entry
        self.advisories = ["/en/2025/01/%02d/disclose-%d/" % (i % 28 + 1, i) for i in range(40)]
        self.broken = set()         # sources that do not answer
        self.m.fetch = self.fetch

    def close(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    def write(self, path, text):
        with open(path, "w", encoding="utf-8") as f:
            f.write(text)

    def host(self):
        return {"services": {"pcoin-market": {"node": "24.24.0", "npm": {"mysql2": "3.27.0"}}},
                "system": {"lists": NOW, "waiting": [], "reboot": False, "up": 10 * DAY}}

    def ask_host(self, target):
        name = "alpha" if target == "local" else "beta"
        if self.hosts[name] is None:
            raise OSError("exit 255")
        a = json.loads(json.dumps(self.hosts[name]))
        a["system"]["lists"] = max(a["system"]["lists"], self.clock.now - DAY)
        return a

    def fetch(self, url, data=None):
        source = url.split("/")[2]
        if source in self.broken:
            raise OSError("timed out")
        if url.endswith("index.json"):
            return json.dumps(self.releases)
        if url.endswith("schedule.json"):
            return json.dumps({"v20": {"end": "2026-04-30"}, "v24": {"end": "2028-04-30"}})
        if url.endswith("querybatch"):
            return json.dumps({"results": [{"vulns": [{"id": i} for i in self.holes.get((q["package"]["name"], q["version"]), [])]}
                                           for q in data["queries"]]})
        if "/v1/vulns/" in url:
            return json.dumps(self.entries[url.rsplit("/", 1)[1]])
        if "bitcoincore.org" in url:
            return "".join('<a href="%s">Disclosure %d</a>\n' % (u, n) for n, u in enumerate(self.advisories))
        raise OSError("unexpected " + url)

    def send(self, dry, subject, body):
        self.sent.append((subject, body))
        return self.deliver

    def run(self, days=0):
        self.clock.now += days * DAY
        before = len(self.sent)
        out = io.StringIO()
        with redirect_stdout(out), redirect_stderr(out):
            self.rc = self.m.main()
        self.out, self.new = out.getvalue(), self.sent[before:]
        return self

    def told(self):
        with open(self.m.STATE, encoding="utf-8") as f:
            return json.load(f).get("told", {})


def quiet():
    print("nothing wrong")
    w = World()
    try:
        w.run()
        check(w.rc == 0 and not w.new, "all current: exit 0, nothing sent")
    finally:
        w.close()


def node_hole():
    print("a Node.js that lacks a security release")
    w = World()
    try:
        w.releases.append({"version": "v24.25.0", "date": "2026-12-20", "security": True})
        w.run()
        check(len(w.new) == 1 and "24.25.0" in w.new[0][1] and "What to do:" in w.new[0][1], "said, with what to do")
        check(w.rc == 0 and w.told(), "and remembered")
        check(not w.run(days=1).new, "not said again the next day")
        check(len(w.run(days=31).new) == 1, "said again after a month")
        w.hosts["alpha"]["services"]["pcoin-market"]["node"] = w.hosts["beta"]["services"]["pcoin-market"]["node"] = "24.25.0"
        w.run(days=1)
        check(len(w.new) == 1 and w.new[0][0].startswith("🟢"), "repaired: the green message, once")
        check(not w.run(days=1).new, "and only once")
    finally:
        w.close()


def not_delivered():
    print("Telegram does not take it")
    w = World()
    try:
        w.releases.append({"version": "v24.25.0", "date": "2026-12-20", "security": True})
        w.deliver = False
        w.run()
        check(w.rc == 2 and not w.told(), "exit 2, nothing remembered as told (got %s)" % w.rc)
        w.deliver = True
        w.run(days=1)
        check(w.rc == 0 and len(w.new) == 1, "the next run says it again")
    finally:
        w.close()


def silent():
    print("a server or a source that stops answering")
    w = World()
    try:
        w.releases.append({"version": "v24.25.0", "date": "2026-12-20", "security": True})
        w.run()
        w.hosts["beta"] = None
        w.hosts["alpha"]["services"]["pcoin-market"]["node"] = "24.25.0"
        w.run(days=1)
        check(not w.new and not any(s.startswith("🟢") for s, _ in w.new), "one silent day: no alarm, and no green either")
        w.run(days=2)
        check(len(w.new) == 1 and "beta has not answered" in w.new[0][1], "after two days it is a finding of its own")
        check(any(k.startswith("node:") for k in w.told()), "what was open on the silent server is not forgotten")
    finally:
        w.close()
    w = World()
    try:
        w.broken.add("bitcoincore.org")
        w.run()
        w.run(days=3)
        check(len(w.new) == 1 and "bitcoincore.org has not answered" in w.new[0][1], "a silent source too")
    finally:
        w.close()


def packages():
    print("published holes in packages")
    w = World()
    try:
        w.holes[("mysql2", "3.27.0")] = ["GHSA-high", "GHSA-low", "GHSA-gone"]
        w.entries = {
            "GHSA-high": {"id": "GHSA-high", "database_specific": {"severity": "HIGH"},
                          "affected": [{"package": {"name": "mysql2"}, "ranges": [{"events": [{"fixed": "3.28.0"}]}]}]},
            "GHSA-low": {"id": "GHSA-low", "database_specific": {"severity": "LOW"}},
            "GHSA-gone": {"id": "GHSA-gone", "database_specific": {"severity": "CRITICAL"}, "withdrawn": "2026-12-01"},
        }
        w.run()
        body = w.new[0][1] if w.new else ""
        check("GHSA-high high" in body and "repaired in 3.28.0" in body, "a high one is said, with the repaired version")
        check("GHSA-low" not in body and "GHSA-gone" not in body, "low and withdrawn ones are not")
        w.write(w.m.IGNORE, "GHSA-high looked at: we do not use the broken part\n")
        w.run(days=1)
        check(len(w.new) == 1 and w.new[0][0].startswith("🟢"), "an accepted one closes it")
    finally:
        w.close()


def core_advisory():
    print("Bitcoin Core publishes a hole")
    w = World()
    try:
        w.run()
        check(not w.new, "the first run only learns the list")
        w.advisories.append("/en/2027/01/05/disclose-new-one/")
        w.run(days=1)
        check(len(w.new) == 1 and w.new[0][0].startswith("🔴") and "disclose-new-one" in w.new[0][1], "a new one is said, loudly")
        check("compare the fix with our code" in w.new[0][1], "and says what to do for the node")
        check(not w.run(days=1).new, "not every day")
        w.write(w.m.IGNORE, "disclose-new-one fixed in v1.5.2\n")
        w.run(days=1)
        check(len(w.new) == 1 and w.new[0][0].startswith("🟢"), "closed by its name in the ignore file")
    finally:
        w.close()
    w = World()
    try:
        w.run()
        w.advisories = w.advisories[:3]
        w.run(days=3)
        w.run(days=3)
        check("bitcoincore.org" in w.out and not any("has published a hole" in b for _, b in w.sent),
              "a page that changed shape is silence, never 'no new holes'")
    finally:
        w.close()


def core_first_run():
    print("the first run does not forget what our base no longer gets")
    w = World()
    try:
        w.advisories.append("/en/2026/11/20/disclose-orphan-inv-stall/")
        w.run()
        check(len(w.new) == 1 and "disclose-orphan-inv-stall" in w.new[0][1] and "disclose-1/" not in w.new[0][1],
              "an advisory after 29.x ended is open at once, older ones are not")
    finally:
        w.close()


def server_state():
    print("updates that wait, and a reboot that is overdue")
    w = World()
    try:
        w.hosts["beta"]["system"].update(waiting=["libssl3"], reboot=True, up=120 * DAY)
        w.run()
        check(len(w.new) == 1 and "needs a restart" in w.new[0][1] and "libssl3" not in w.new[0][1], "the reboot now, the update not yet")
        w.run(days=15)
        check(len(w.new) == 1 and "libssl3" in w.new[0][1], "a security update waiting more than two weeks is said")
    finally:
        w.close()


def no_hosts():
    print("no list of servers")
    w = World()
    try:
        w.m.HOSTS = os.path.join(w.dir, "nothing")
        w.run()
        check(w.rc == 1 and not w.new, "exit 1, so the unit fails and says so (got %s)" % w.rc)
    finally:
        w.close()


def collector():
    print("--collect: versions only, never a command line")
    m = module()
    calls = []

    def out(*cmd, timeout=40):
        calls.append(cmd)
        if cmd[:2] == ("systemctl", "list-unit-files"):
            return "pcoin-x.service enabled\npcoin-bot-box.service enabled\nnginx.service enabled\npcoin-old.service disabled\n"
        if cmd[:2] == ("systemctl", "show") and "WorkingDirectory" in cmd:
            return "WorkingDirectory=/opt/x\nMainPID=0\n"
        if cmd[:2] == ("systemctl", "show"):
            if cmd[2] == "pcoin-bot-box.service":
                return "{ path=/usr/bin/docker ; argv[]=/usr/bin/docker run -e TOKEN=hunter2 node:24 node bot.mjs ; ignore_errors=no ; }"
            return "{ path=/opt/node24/bin/node ; argv[]=/opt/node24/bin/node /opt/x/server.mjs --key=hunter2 ; ignore_errors=no ; }"
        if cmd[:2] == ("docker", "ps"):
            return "pcoin-bot\nsomebody-else\n"
        if cmd[:2] == ("docker", "exec") and cmd[-1] == "--version":
            return "v24.24.0\n"
        if cmd[:2] == ("docker", "inspect"):
            return "/app\n"
        if cmd[:2] == ("docker", "exec"):
            return json.dumps({"packages": {"": {}, "node_modules/ws": {"version": "8.18.0"}}})
        if cmd[0] == "apt":
            return "libssl3/stable-security 3.0.2 amd64 [upgradable from: 3.0.1]\nvim/stable 9 amd64 [upgradable from: 8]\n"
        if cmd[-1] == "--version":
            return "v24.24.0\n"
        return ""

    def fake_open(path, *a, **k):
        if path == "/proc/uptime":
            return io.StringIO("86400.5 100.0\n")
        return builtins.open(path, *a, **k)

    m.out, m.open = out, fake_open
    got = m.collect()
    text = json.dumps(got)
    check("hunter2" not in text and "TOKEN" not in text and "server.mjs" not in text, "nothing from a command line is in the answer")
    check(got["services"].get("pcoin-x", {}).get("node") == "24.24.0", "a service's Node.js version")
    check(got["services"].get("pcoin-bot-box") == {}, "a docker command line is not read as the host's Node.js")
    check("nginx" not in got["services"] and "pcoin-old" not in got["services"] and "somebody-else" not in text,
          "only our own, and only enabled units")
    check(got["services"].get("container pcoin-bot", {}).get("npm") == {"ws": "8.18.0"}, "what a container runs")
    check(got["system"]["waiting"] == ["libssl3"] and got["system"]["up"] == 86400, "waiting security updates and uptime")


if __name__ == "__main__":
    print("file under test: %s" % SCRIPT)
    for part in (quiet, node_hole, not_delivered, silent, packages, core_advisory, core_first_run, server_state, no_hosts, collector):
        part()
    print("\n%s" % ("ALL PASSED" if not FAILS else "%d FAILED:\n  %s" % (len(FAILS), "\n  ".join(FAILS))))
    sys.exit(1 if FAILS else 0)
