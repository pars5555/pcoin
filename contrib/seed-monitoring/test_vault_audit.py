#!/usr/bin/env python3
"""pcoin-vault-audit: are the sealed keys there, and is the credentials bundle old?

    python test_vault_audit.py

Runs the real script against a made-up vault and a fake notifier: no real vault is
read and nothing is sent. SEEDMON_DIR=<dir> runs it against the copy in that
directory, which is how it is proved to fail on the version before the age check.
"""
import os
import shutil
import subprocess
import sys
import tempfile

for _s in (sys.stdout, sys.stderr):
    _s.reconfigure(encoding="utf-8", errors="replace")

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(os.path.abspath(os.environ.get("SEEDMON_DIR") or HERE), "pcoin-vault-audit")
FAILS = []
DAY = 86400
NOW = 1798000000


def check(cond, what):
    print("  %s %s" % ("ok  " if cond else "FAIL", what))
    if not cond:
        FAILS.append(what)


class World:
    """A complete vault with a ten-day-old bundle, unless a test changes it."""

    def __init__(self):
        self.dir = tempfile.mkdtemp(prefix="vaultaudit-")
        self.vault = os.path.join(self.dir, "vault")
        os.makedirs(self.vault)
        os.makedirs(os.path.join(self.dir, "bin"))
        self.write("rails.conf", "# made-up rails\nalpha\nbeta   # with a comment\n\n")
        for r in ("alpha", "beta"):
            self.write("vault/%s-seed.enc.json" % r, "{}")
        self.bundle(10)
        self.write("bin/notify", '#!/bin/bash\nprintf \'%s\\n%s\\n=====\\n\' "$1" "$2" >> "$FAKE/sent"\n'
                                 'exit "$(cat "$FAKE/notify-rc" 2>/dev/null || echo 0)"\n')
        self.write("bin/logger", '#!/bin/bash\nwhile [ $# -gt 0 ] && [ "$1" != "--" ]; do shift; done\nshift\n'
                                 'printf \'%s\\n\' "$*" >> "$FAKE/log"\n')
        for f in ("notify", "logger"):
            os.chmod(os.path.join(self.dir, "bin", f), 0o755)

    def path(self, name):
        return os.path.join(self.dir, *name.split("/"))

    def write(self, name, text):
        with open(self.path(name), "w", newline="\n") as f:
            f.write(text)

    def read(self, name):
        try:
            with open(self.path(name), encoding="utf-8") as f:
                return f.read()
        except FileNotFoundError:
            return ""

    def bundle(self, days, now=NOW):
        self.write("vault/pcoin-bundle.enc.json", "{}")
        t = now - days * DAY
        os.utime(self.path("vault/pcoin-bundle.enc.json"), (t, t))

    def run(self, *args, now=NOW, **env):
        fwd = self.dir.replace("\\", "/")
        e = dict(os.environ, FAKE=fwd, NOTIFY=fwd + "/bin/notify", VAULT_DIR=fwd + "/vault",
                 MANIFEST=fwd + "/rails.conf", VAULT_AUDIT_STATE=fwd + "/state/told", NOW=str(now),
                 PATH=os.path.join(self.dir, "bin") + os.pathsep + os.environ["PATH"], **env)
        before = len(self.messages())
        r = subprocess.run([shutil.which("bash") or "bash", SCRIPT, *args], env=e, capture_output=True,
                           text=True, encoding="utf-8", errors="replace", timeout=60)
        self.rc, self.out = r.returncode, r.stdout + r.stderr
        self.new = self.messages()[before:]
        return self

    def messages(self):
        return [m for m in self.read("sent").split("=====\n") if m.strip()]

    def close(self):
        shutil.rmtree(self.dir, ignore_errors=True)


def world(fn):
    print(fn.__doc__.strip().split("\n")[0])
    w = World()
    try:
        fn(w)
    finally:
        w.close()


def complete(w):
    """everything is there and fresh"""
    w.run()
    check(w.rc == 0 and not w.new, "nothing is said (rc %s, %d messages)" % (w.rc, len(w.new)))
    check("10 days old" in w.read("log"), "the age of the bundle is in the log")


def rails(w):
    """missing, unlisted and empty seeds"""
    os.unlink(w.path("vault/beta-seed.enc.json"))
    w.write("vault/gamma-seed.enc.json", "{}")
    w.write("vault/alpha-seed.enc.json", "")
    w.run()
    text = "".join(w.new)
    check(len(w.new) == 3, "three messages (%d)" % len(w.new))
    check("NOT in the vault" in text and "beta" in text, "the missing one")
    check("EMPTY" in text and "alpha" in text, "the empty one")
    check("stale" in text and "gamma" in text, "the one nobody listed")


def old_bundle(w):
    """a bundle that was not packed for a long time"""
    w.bundle(93)
    w.run()
    check(len(w.new) == 1, "one message (%d)" % len(w.new))
    m = "".join(w.new)
    check("93 days old" in m, "it says how old")
    check("pack --root D:\\pc.am" in m and "push-bundles.sh" in m, "and the two commands")
    check(w.rc == 0, "exit 0 (%s)" % w.rc)
    w.run(now=NOW + DAY)
    check(not w.new, "not again the next day")
    w.run(now=NOW + 13 * DAY)
    check(not w.new, "nor after 13 days")
    w.run(now=NOW + 14 * DAY)
    check(len(w.new) == 1 and "107 days old" in w.new[0], "but after 14 days, with the new age")


def limit(w):
    """just below and at the limit of 45 days"""
    w.bundle(44)
    w.run()
    check(not w.new, "44 days: nothing")
    w.bundle(45)
    w.run()
    check(len(w.new) == 1, "45 days: said")


def packed_again(w):
    """packed again after the reminder, then old once more"""
    w.bundle(60)
    w.run()
    check(len(w.new) == 1, "said once")
    w.bundle(0, now=NOW + DAY)
    w.run(now=NOW + DAY)
    check(not w.new, "a fresh bundle is quiet")
    w.bundle(50, now=NOW + 2 * DAY)
    w.run(now=NOW + 2 * DAY)
    check(len(w.new) == 1, "another old bundle is news, whatever was said about the first one")


def not_delivered(w):
    """the notifier refuses the reminder"""
    w.bundle(93)
    w.write("notify-rc", "1")
    w.run()
    check(w.rc == 2, "exit 2, so the unit fails and is seen (%s)" % w.rc)
    check(w.read("state/told") == "", "and it is not written down as said")
    w.write("notify-rc", "0")
    w.run(now=NOW + DAY)
    check(len(w.new) == 1 and w.rc == 0, "the next run says it")


def no_bundle(w):
    """there is no bundle at all, or an empty one"""
    os.unlink(w.path("vault/pcoin-bundle.enc.json"))
    w.run()
    check(len(w.new) == 1 and "missing" in w.new[0], "said")
    w.write("vault/pcoin-bundle.enc.json", "")
    w.run()
    check(len(w.new) == 1 and "missing" in w.new[0], "an empty file is not a bundle")


def broken_state(w):
    """the state file is damaged"""
    os.makedirs(w.path("state"))
    w.write("state/told", "garbage here\n")
    w.bundle(93)
    w.run()
    check(len(w.new) == 1, "the reminder is sent, not lost (%s)" % w.out[:80])


def dry_run(w):
    """--dry-run sends nothing and remembers nothing"""
    w.bundle(93)
    w.run("--dry-run")
    check(not w.new and "WOULD ALERT" in w.out and "93 days old" in w.out, "it only prints")
    check(w.read("state/told") == "" and w.rc == 0, "no state, exit 0 (%s)" % w.rc)


def not_configured(w):
    """no list of rails"""
    os.unlink(w.path("rails.conf"))
    w.run()
    check(len(w.new) == 1 and "NOT CONFIGURED" in w.new[0], "said")
    w.write("notify-rc", "1")
    w.run()
    check(w.rc == 2, "exit 2 when it could not be delivered (%s)" % w.rc)


for f in (complete, rails, old_bundle, limit, packed_again, not_delivered, no_bundle, broken_state, dry_run,
          not_configured):
    world(f)
print()
if FAILS:
    print("%d FAILED" % len(FAILS))
    sys.exit(1)
print("ALL PASSED")
