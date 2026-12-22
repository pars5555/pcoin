#!/usr/bin/env python3
"""pcoin-fork-watch against a fake node: does each shape of split actually FIRE?

Runs the real script with PCOIN_CLI pointing at a stub that prints canned RPC
answers, so nothing here talks to a node or sends an alert.

    python3 contrib/seed-monitoring/test_fork_watch.py
"""
import json
import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "pcoin-fork-watch")
TIP = 24010
ACTIVE = {"height": TIP, "hash": "aa" * 32, "branchlen": 0, "status": "active"}


def load(path):
    with open(path) as f:
        return json.load(f)


def tip(height, status, branchlen=1, fill="bb"):
    return {"height": height, "hash": fill * 32, "branchlen": branchlen, "status": status}


class ForkWatch(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.state = os.path.join(self.dir.name, "state.json")
        self.addCleanup(self.dir.cleanup)

    def run_watch(self, tips, peers=None, **env):
        d = self.dir.name
        answers = {
            "getchaintips": [ACTIVE] + tips,
            "getblockchaininfo": {"blocks": TIP, "bestblockhash": ACTIVE["hash"]},
            "getpeerinfo": peers if peers is not None else [{"synced_headers": TIP}] * 5,
        }
        for name, body in answers.items():
            with open(os.path.join(d, name), "w") as f:
                json.dump(body, f)
        stub = os.path.join(d, "cli")
        with open(stub, "w", newline="\n") as f:
            f.write('#!/bin/sh\ncat "$(dirname "$0")/$1"\n')
        os.chmod(stub, 0o755)
        e = dict(os.environ, PCOIN_CLI="sh " + stub, PCOIN_FORK_STATE=self.state, **env)
        r = subprocess.run(["bash", SCRIPT], env=e, capture_output=True, text=True, timeout=30)
        return r, load(self.state)

    def test_healthy_chain_is_quiet(self):
        r, st = self.run_watch([tip(500, "valid-fork", 2), tip(2015, "headers-only", 2015)])
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertTrue(st["ok"])
        self.assertEqual(st["refused_recent"], 0)

    def test_a_refused_block_near_the_tip_alerts_on_first_sight(self):
        # What a pc1z rule split looks like on an upgraded node: one invalid
        # tip, one block long, and nothing else wrong.
        r, st = self.run_watch([tip(TIP - 1, "invalid")])
        self.assertEqual(r.returncode, 1)
        self.assertIn("REFUSED 1 recent block", r.stderr)
        self.assertIn("bb" * 32, r.stderr)
        self.assertFalse(st["ok"])
        self.assertEqual(list(st["refused"]), ["bb" * 32])

    def test_the_same_block_is_not_repeated_every_ten_minutes(self):
        self.run_watch([tip(TIP - 1, "invalid")])
        r, st = self.run_watch([tip(TIP - 1, "invalid")])
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("already reported", r.stdout)
        self.assertEqual(st["refused_recent"], 1)
        # A second refused block is news even while the first is being held.
        r, _ = self.run_watch([tip(TIP - 1, "invalid"), tip(TIP, "invalid", fill="cc")])
        self.assertEqual(r.returncode, 1)
        self.assertIn("cc" * 32, r.stderr)
        self.assertNotIn("bb" * 32, r.stderr)

    def test_it_is_repeated_after_the_interval(self):
        self.run_watch([tip(TIP - 1, "invalid")])
        st = load(self.state)
        st["refused"]["bb" * 32] -= 7 * 3600
        with open(self.state, "w") as f:
            json.dump(st, f)
        r, _ = self.run_watch([tip(TIP - 1, "invalid")])
        self.assertEqual(r.returncode, 1)

    def test_an_old_refused_block_is_history(self):
        r, st = self.run_watch([tip(TIP - 500, "invalid")])
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(st["refused"], {})

    def test_an_unreadable_state_file_does_not_hide_a_refused_block(self):
        for junk in ("", "{", "[]", '{"refused": 3}'):
            with open(self.state, "w") as f:
                f.write(junk)
            r, _ = self.run_watch([tip(TIP - 1, "invalid")])
            self.assertEqual(r.returncode, 1, repr(junk) + r.stderr)

    def test_a_growing_competing_branch_still_alerts(self):
        r, _ = self.run_watch([tip(TIP - 2, "valid-fork", 7)])
        self.assertEqual(r.returncode, 1)
        self.assertIn("competing branch", r.stderr)

    def test_a_node_that_does_not_answer_concludes_nothing(self):
        e = dict(os.environ, PCOIN_CLI="false", PCOIN_FORK_STATE=self.state)
        r = subprocess.run(["bash", SCRIPT], env=e, capture_output=True, text=True, timeout=30)
        self.assertEqual(r.returncode, 3)


if __name__ == "__main__":
    sys.exit(unittest.main())
