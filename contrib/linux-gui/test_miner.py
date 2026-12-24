#!/usr/bin/env python3
"""Run pcoin-miner, the terminal miner, against a pretend node. Linux only.

    python3 contrib/linux-gui/test_miner.py

No node, no systemd and no network: a fake bitcoin-cli and a fake systemctl in a
temp folder write down what they are asked to do, and the program runs in a real
terminal of its own. Its pauses are cut short, so everything takes some seconds.
"""
import importlib.machinery
import importlib.util
import os
import pty
import re
import select
import signal
import stat
import sys
import tempfile
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
PROGRAM = os.path.join(sys.argv[1] if len(sys.argv) > 1 else HERE, "pcoin-miner")
ADDRESS = "pc1q" + "q" * 38
POOL = "pool.example:3333"
REFUSED = "pool refused this address: closed to NEW miners"
results, lock = [], threading.Lock()

CLI = r'''#!/bin/sh
M=%s
while :; do case "$1" in -*) shift ;; *) break ;; esac; done
IBD=false PEERS=8 STATE=mining STATUS=
. "$M/world"
MODE=$(cat "$M/mode")
case "$1" in
    getblockcount) echo 100 ;;
    getconnectioncount) echo $PEERS ;;
    getblockchaininfo) echo "{\"blocks\": 100, \"headers\": 200, \"initialblockdownload\": $IBD}" ;;
    validateaddress) echo '{"isvalid": true, "isscript": false, "iswitness": true, "witness_version": 0}' ;;
    startmining) shift; echo "solo $*" >> "$M/calls"; echo solo > "$M/mode" ;;
    startpoolmining) shift; echo "pool $*" >> "$M/calls"; echo pool > "$M/mode" ;;
    stopmining) echo stop >> "$M/calls"; echo off > "$M/mode" ;;
    getcpuminerinfo)
        case $MODE in
            off)  echo '{"mining": false, "threads": 0, "cores": 4, "mode": "fast", "pool": false}' ;;
            solo) echo '{"mining": true, "threads": 2, "cores": 4, "mode": "fast", "hashespersec": 900.5, "pool": false}' ;;
            pool) echo "{\"mining\": true, \"threads\": 2, \"cores\": 4, \"mode\": \"fast\", \"hashespersec\": 0, \"pool\": true, \"poolstate\": \"$STATE\", \"poolstatus\": \"$STATUS\"}" ;;
        esac ;;
esac
'''
SYSTEMCTL = r'''#!/bin/sh
M=%s
case "$*" in
    "--user is-active pcoin-miner") cat "$M/service" ;;
    *is-active*) echo inactive ;;
    "--user stop pcoin-miner") echo inactive > "$M/service"; echo "service stop" >> "$M/calls" ;;
    "--user start pcoin-miner") echo active > "$M/service"; echo "service start" >> "$M/calls" ;;
esac
'''
# The program itself, with every pause cut to a fraction.
QUICK = ("import runpy, sys, time; real = time.sleep; "
         "time.sleep = lambda s: real(min(s, 0.05)); "
         "sys.argv = sys.argv[1:]; runpy.run_path(sys.argv[0], run_name='__main__')")


class Pc:
    """A pretend PC, and the program running on it."""

    def __init__(self, world="", service="active", conf=""):
        self.dir = tempfile.mkdtemp(prefix="mt-", dir=ROOT)
        os.makedirs(self.path(".config/pcoin"))
        os.mkdir(self.path("bin"))
        self.put("world", world)
        self.put("mode", "off")
        self.put("calls", "")
        self.put("service", service)
        if conf:
            self.put(".config/pcoin/miner.conf", conf)
        for name, text in (("bitcoin-cli", CLI), ("systemctl", SYSTEMCTL)):
            self.put("bin/" + name, text % self.dir)
            os.chmod(self.path("bin/" + name), stat.S_IRWXU)
        self.screen = ""

    def path(self, name):
        return os.path.join(self.dir, name)

    def put(self, name, text):
        with open(self.path(name + ".new"), "w") as fh:
            fh.write(text)
        os.replace(self.path(name + ".new"), self.path(name))

    def calls(self):
        with open(self.path("calls")) as fh:
            return fh.read().splitlines()

    def run(self, *args):
        env = {"PATH": self.path("bin") + ":" + os.environ.get("PATH", "/usr/bin:/bin"),
               "HOME": self.dir, "TERM": "xterm", "LANG": "C.UTF-8",
               "COLUMNS": "120", "LINES": "30"}
        argv = [sys.executable, "-c", QUICK, PROGRAM, "--cli", self.path("bin/bitcoin-cli"),
                *args]
        with lock:      # fork from one thread at a time
            self.pid, self.tty = pty.fork()
            if self.pid == 0:
                os.execve(sys.executable, argv, env)
        self.code = None

    def read(self, seconds=0.0):
        end = time.time() + seconds
        while True:
            ready, _, _ = select.select([self.tty], [], [], max(0.0, min(0.1, end - time.time())))
            if ready:
                try:
                    data = os.read(self.tty, 65536)
                except OSError:     # the program has ended
                    return False
                if not data:
                    return False
                self.screen += data.decode("utf-8", "replace")
            elif time.time() >= end:
                return True

    def until(self, test, seconds=15.0):
        """Wait for something to be true. The screen is read meanwhile."""
        end = time.time() + seconds
        while time.time() < end:
            self.read(0.05)
            if test():
                return True
        return False

    def shows(self, words):
        text = re.sub(r"\x1b\[[0-9;?]*[A-Za-z]|\x1b\(B", " ", self.screen)
        return words in re.sub(r"\s+", " ", text)

    def ended(self, seconds=15.0):
        end = time.time() + seconds
        while time.time() < end:
            self.read(0.05)
            pid, status = os.waitpid(self.pid, os.WNOHANG)
            if pid:
                self.code = os.waitstatus_to_exitcode(status)
                self.read(0.1)
                return True
        os.kill(self.pid, signal.SIGKILL)
        os.waitpid(self.pid, 0)
        return False


def check(what, ok, pc=None):
    with lock:
        results.append(bool(ok))
        print("%s %s" % ("ok  " if ok else "FAIL", what))
        if not ok and pc is not None:
            print("     calls: %s\n     screen: %r" % (pc.calls(), pc.screen[-700:]))


def case_waits_for_the_sync():
    pc = Pc("IBD=true")
    pc.run("-a", ADDRESS, "-c", "2", "--no-ui")
    check("alone: waits while the node is syncing, and says so",
          pc.until(lambda: pc.shows("not mining alone yet: the node is still syncing (block 100 of 200)")), pc)
    check("alone: the service keeps its job until then", pc.calls() == [], pc)
    pc.put("world", "IBD=false PEERS=0")
    check("alone: then waits for a first connection",
          pc.until(lambda: pc.shows("not connected to any other node")), pc)
    pc.put("world", "")
    ended = pc.ended()
    check("alone: mines alone when nothing else is set, and gives the service its job back",
          ended and pc.code == 0 and pc.calls() == [
              "service stop", "solo %s 2 45" % ADDRESS, "stop", "service start"], pc)


def case_ctrl_c_while_waiting():
    pc = Pc("IBD=true")
    pc.run("-a", ADDRESS, "-c", "2")
    pc.until(lambda: pc.shows("not mining alone yet"))
    os.write(pc.tty, b"\x03")
    check("alone: Ctrl-C while waiting changes nothing", pc.ended() and pc.calls() == [], pc)


def case_pool_from_the_settings():
    conf = "PAYOUT_ADDRESS=%s\nTHREADS=1\nPOOL_URL=%s\n" % (ADDRESS, POOL)
    pc = Pc(conf=conf)
    pc.run("-c", "2", "--no-ui")
    check("takes the address and the pool from miner.conf",
          pc.ended() and "pool %s %s 2 45" % (POOL, ADDRESS) in pc.calls(), pc)
    pc = Pc(conf=conf)
    pc.run("--no-ui")
    check("and the cores too, instead of a long benchmark",
          pc.ended() and "pool %s %s 1 45" % (POOL, ADDRESS) in pc.calls(), pc)
    pc = Pc(conf=conf)
    pc.run("-c", "2", "--pool", "", "--no-ui")
    check("--pool '' mines alone although miner.conf names a pool",
          pc.ended() and "solo %s 2 45" % ADDRESS in pc.calls(), pc)
    pc = Pc("IBD=true")
    pc.run("-a", ADDRESS, "-c", "2", "--pool", POOL, "--no-ui")
    check("a pool needs no synced node",
          pc.ended() and "pool %s %s 2 45" % (POOL, ADDRESS) in pc.calls(), pc)


def case_refused():
    pc = Pc('STATE=refused STATUS="%s"' % REFUSED)
    pc.run("-a", ADDRESS, "--pool", POOL, "-c", "auto")
    ended = pc.ended()
    check("a pool that refuses: ends at once, with the pool's words",
          ended and pc.code != 0 and pc.shows(REFUSED) and pc.shows("https://pc.am/mining/#pools"), pc)
    check("a pool that refuses: nothing is left running, the service has its job back",
          pc.calls()[-2:] == ["stop", "service start"], pc)


def case_leaves_tidy():
    for how, act in (("q", lambda pc: os.write(pc.tty, b"q")),
                     ("Ctrl-C", lambda pc: os.write(pc.tty, b"\x03")),
                     ("a kill", lambda pc: os.kill(pc.pid, signal.SIGTERM)),
                     ("a closed terminal", lambda pc: os.kill(pc.pid, signal.SIGHUP))):
        pc = Pc()
        pc.run("-a", ADDRESS, "-c", "2")
        up = pc.until(lambda: pc.shows("MINING"))
        act(pc)
        check("after %s: mining stops and the service has its job back" % how,
              up and pc.ended() and pc.calls()[-2:] == ["stop", "service start"], pc)


def case_node_restart():
    pc = Pc()
    pc.run("-a", ADDRESS, "-c", "2")
    pc.until(lambda: pc.shows("MINING"))
    pc.put("mode", "off")
    check("mines again after the node was restarted",
          pc.until(lambda: pc.calls().count("solo %s 2 45" % ADDRESS) == 2), pc)
    os.write(pc.tty, b"q")
    pc.ended()


def case_pool_stops_giving_work():
    pc = Pc("IBD=true")
    pc.run("-a", ADDRESS, "-c", "2", "--pool", POOL)
    pc.until(lambda: pc.shows("MINING"))
    pc.put("world", 'IBD=true STATE=refused STATUS="%s"' % REFUSED)
    check("shows that the pool gives no work, and the pool's words",
          pc.until(lambda: pc.shows("NO WORK") and pc.shows(REFUSED)), pc)
    os.write(pc.tty, b"p")
    pc.until(lambda: pc.shows("pool host:port (empty = solo)"))
    os.write(pc.tty, b"\r")
    check("switched to solo on a node that has not synced: does not mine yet",
          pc.until(lambda: pc.shows("not mining alone yet"))
          and not any(c.startswith("solo") for c in pc.calls()), pc)
    pc.put("world", "")
    check("and mines alone when the node has synced",
          pc.until(lambda: "solo %s 2 45" % ADDRESS in pc.calls(), 20), pc)
    os.write(pc.tty, b"q")
    pc.ended()


def questions():
    """The two answers the program works out itself."""
    loader = importlib.machinery.SourceFileLoader("pcoin_miner", PROGRAM)
    sys.dont_write_bytecode = True
    module = importlib.util.module_from_spec(importlib.util.spec_from_loader("pcoin_miner", loader))
    loader.exec_module(module)
    synced = {"blocks": 9, "headers": 9, "initialblockdownload": False}
    for what, chain, peers, may in (
            ("synced and connected", synced, 3, True),
            ("syncing", dict(synced, initialblockdownload=True), 3, False),
            ("an answer without that field", {"blocks": 9}, 3, False),
            ("no answer about the chain", None, 3, False),
            ("no answer about the connections", synced, None, False),
            ("no connections", synced, 0, False)):
        answers = {"getblockchaininfo": chain, "getconnectioncount": peers}
        why = module.solo_problem(lambda method: answers[method])
        check("may mine alone, %s: %s" % (what, "yes" if may else "no"), (why == "") == may)
    for what, info, words in (
            ("alone", {"mining": True, "pool": False}, ""),
            ("working", {"pool": True, "poolstate": "mining", "poolstatus": ""}, ""),
            ("an old node that does not say", {"pool": True}, ""),
            ("refused", {"pool": True, "poolstate": "refused", "poolstatus": REFUSED}, REFUSED),
            ("no words", {"pool": True, "poolstate": "connecting", "poolstatus": ""}, "state: connecting")):
        check("pool, %s: %r" % (what, words), module.pool_problem(info) == words)


with tempfile.TemporaryDirectory(prefix="miner-test-") as ROOT:
    questions()
    threads = [threading.Thread(target=f) for n, f in sorted(globals().items()) if n.startswith("case_")]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
print("%d of %d ok" % (sum(results), len(results)))
sys.exit(0 if results and all(results) else 1)
