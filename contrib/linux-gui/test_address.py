#!/usr/bin/env python3
"""Which payout addresses the two Linux miner programs accept.

    python3 contrib/linux-gui/test_address.py

Takes the check out of each program (they need curses or GTK to load whole) and
runs it against a pretend node. Both must hold the same check, word for word.
"""
import ast
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = {}
for name in ("pcoin-miner", "pcoin-miner-gui"):
    text = open(os.path.join(HERE, name), encoding="utf-8").read()
    for node in ast.parse(text).body:
        if isinstance(node, ast.FunctionDef) and node.name == "address_problem":
            SRC[name] = ast.get_source_segment(text, node)
scope = {}
exec(SRC["pcoin-miner"], scope)
check = scope["address_problem"]

Q = {"isvalid": True, "isscript": False, "iswitness": True, "witness_version": 0}
Z = dict(Q, witness_version=2)
ON = {"deployments": {"pqv2": {"active": True, "height": 24000}}}
OFF = {"deployments": {"pqv2": {"active": False, "height": 24000}}}


def node(address, deployments=None):
    answers = {"validateaddress": address, "getdeploymentinfo": deployments}
    return lambda method, *_: answers[method]


# (what, the node's answer, its deployments, words the refusal must contain or None = accepted)
CASES = [
    ("pc1q", Q, None, None),
    ("pc1p", dict(Q, isscript=True, witness_version=1), None, None),
    ("a legacy address", {"isvalid": True, "isscript": False, "iswitness": False}, None, None),
    ("pc1z, active", Z, ON, None),
    ("pc1z, not active yet", Z, OFF, "block 24000"),
    ("pc1z, the node does not answer", Z, None, "block 24000"),
    ("pc1z, an old node without the rules", Z, {"deployments": {}}, "block 24000"),
    ("pc1z, an answer that is not a clear yes", Z, {"deployments": {"pqv2": {"active": "true"}}}, "block 24000"),
    ("pc1z of another length", {"isvalid": True, "iswitness": True, "witness_version": 2}, ON, "Anyone could take"),
    ("a later witness version", {"isvalid": True, "iswitness": True, "witness_version": 3}, ON, "Anyone could take"),
    ("pay-to-anchor", {"isvalid": True, "isscript": True, "iswitness": True}, ON, "Anyone could take"),
    ("not an address", {"isvalid": False, "error": "Invalid"}, ON, "not a valid"),
    ("no answer at all", None, ON, "Could not reach"),
    ("an answer that is only text", "error", ON, "Could not reach"),
]
failed = 0
if SRC["pcoin-miner"] != SRC["pcoin-miner-gui"]:
    failed += 1
    print("FAIL the two programs hold different checks")
for what, address, deployments, words in CASES:
    got = check(node(address, deployments), "pc1example")
    ok = got is None if words is None else (got is not None and words in got)
    if not ok:
        failed += 1
        print("FAIL %s: %r" % (what, got))
print("%d of %d ok" % (len(CASES) + 1 - failed, len(CASES) + 1))
sys.exit(1 if failed else 0)
