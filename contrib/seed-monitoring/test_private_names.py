#!/usr/bin/env python3
"""A private service must not be named in public, however the name is spelled.

    python test_private_names.py

Checks the one list and the one function (pcoin-approve, FORBIDDEN_PUBLIC_NAMES
and forbidden_name_in) and both ways to post: `pcoin-approve submit` and
pcoin-group-say, which used to have no check at all.

THIS FILE NAMES NO PRIVATE SERVICE ITSELF. Every spelling is built from the list
in pcoin-approve, so adding a name there tests it here.

NOTHING HERE CAN SEND ANYTHING: urlopen is replaced, tokens and chats are made up.
SEEDMON_DIR=<dir> runs the same checks against the scripts in that directory.
"""
import importlib.machinery
import importlib.util
import io
import json
import os
import shutil
import sys
import tempfile
import types
from contextlib import redirect_stderr, redirect_stdout

for _s in (sys.stdout, sys.stderr):
    _s.reconfigure(encoding="utf-8", errors="replace")     # a Windows console cannot print the emoji in the texts

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.abspath(os.environ.get("SEEDMON_DIR") or HERE)
FAILS = []


def check(cond, what):
    print("  %s %s" % ("ok  " if cond else "FAIL", what))
    if not cond:
        FAILS.append(what)


def load(name):
    path = os.path.join(SRC, name)
    loader = importlib.machinery.SourceFileLoader(name.replace("-", "_") + "_under_test", path)
    mod = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
    loader.exec_module(mod)
    return mod


CYRILLIC = dict(zip("aceopkmthidrsv", "\u0430\u0441\u0435\u043e\u0440\u043a\u043c\u0442"
                                      "\u043d\u0456\u0501\u0433\u0455\u0475"))
GREEK = dict(zip("aoktpinv", "\u03b1\u03bf\u03ba\u03c4\u03c1\u03b9\u03b7\u03bd"))


def swap(name, table):
    return "".join(table.get(ch, ch) for ch in name)


def plural(name):
    """The other number: the first label with its s, or without."""
    first, dot, rest = name.partition(".")
    return (first[:-1] if first.endswith("s") else first + "s") + dot + rest


SPELLINGS = {
    "as it is listed": lambda n: n,
    "in capitals": str.upper,
    "as a link": lambda n: "https://%s/login?x=1" % n,
    "singular / plural": plural,
    "singular / plural, capitals, Cyrillic": lambda n: swap(plural(n), CYRILLIC).upper(),
    "Cyrillic letters": lambda n: swap(n, CYRILLIC),
    "Greek letters": lambda n: swap(n, GREEK),
    "wide letters": lambda n: "".join(chr(ord(c) + 0xFEE0) for c in n),
    "bold mathematical letters": lambda n: "".join(
        chr(0x1D41A + ord(c) - 97) if c.isalpha() else c for c in n),
    "accents": lambda n: n.replace("e", "\u00e9"),
    "zero-width characters": lambda n: "\u200b".join(n),
    "soft hyphens": lambda n: "\u00ad".join(n),
    "digits for letters": lambda n: n.replace("o", "0"),
    "bold in the middle, HTML": lambda n: n[:3] + "<b>" + n[3:] + "</b>",
    "Markdown in the middle": lambda n: n[:3] + "**" + n[3:] + "`",
}
DOTS = {
    " dot ": " dot ", "(dot)": "(dot)", " [dot] ": " [dot] ", "[.]": "[.]", "(.)": "(.)",
    "{.}": "{.}", " . ": " . ", " .": " .", ". everywhere": ". ", "ideographic full stop": "\u3002",
    "one-dot leader": "\u2024", "DOT": " DOT ", "an HTML entity": "&#46;", "%2E": "%2E",
    "_": "_", "-": "-", "Russian": " \u0442\u043e\u0447\u043a\u0430 ",
}

ORDINARY = [
    "The checker retried and then succeeded.",
    "Use a balance checker. pc.am has a link to the explorer.",
    "A spell checker - pc.am does not have one.",
    "Is there an address checker? pc.am/faq/ says so.",
    "Checkers, chess and other games. PC. Am I allowed to mine while playing?",
    "You can make 3D models of a product. PC.am is the project site.",
    "3D model or picture: @PcoinAiBot makes pictures.",
    "Turn a portrait into a video, or a portrait to video, with @PcoinAiBot.",
    "webai.pc.am, pool.pc.am:3333, exchange.pc.am and https://pc.am/wallet/",
    "aicontrol.pc.am was replaced by agentcontrol.pc.am.",
    "\u041f\u0440\u043e\u0432\u0435\u0440\u043a\u0430 \u043f\u0440\u043e\u0448\u043b\u0430, pc.am \u0440\u0430\u0431\u043e\u0442\u0430\u0435\u0442.",
    "",
]


def every_spelling(ap):
    """One list, any spelling"""
    for how, f in SPELLINGS.items():
        missed = [n for n in ap.FORBIDDEN_PUBLIC_NAMES
                  if ap.forbidden_name_in("Please see %s for this." % f(n)) != n]
        check(not missed, "%s: caught for every listed name%s"
              % (how, "" if not missed else " (%d missed)" % len(missed)))
    dotted = [n for n in ap.FORBIDDEN_PUBLIC_NAMES if "." in n]
    for how, sep in DOTS.items():
        missed = [n for n in dotted
                  if ap.forbidden_name_in("Please see %s for this." % n.replace(".", sep)) != n]
        check(not missed, "dots written as %s: caught%s"
              % (how, "" if not missed else " (%d missed)" % len(missed)))
    for text in ORDINARY:
        check(ap.forbidden_name_in(text) is None, "ordinary text passes: %r" % text[:60])


def at_the_gate(ap, tmp):
    """`pcoin-approve submit` refuses it and queues nothing"""
    ap.QUEUE = os.path.join(tmp, "queue.json")
    ops = []
    ap.notify_ops = lambda subject, body: ops.append(subject)
    name = swap(plural(ap.FORBIDDEN_PUBLIC_NAMES[0]), CYRILLIC).replace(".", " dot ")
    for text, refused in (("It is back at %s now." % name, True), ("Withdrawals work again.", False)):
        out, code = io.StringIO(), None
        with redirect_stdout(out), redirect_stderr(out):
            try:
                ap.cmd_submit(types.SimpleNamespace(
                    dest="group", text=text, caption="", photo=None, key="", reply_to="1",
                    source="test", markdown=False, hold=""))
            except SystemExit as e:
                code = str(e.code)
        if refused:
            check(code is not None and "REFUSED" in code, "refused (%s)" % (code or "queued")[:60])
            check(not os.path.exists(ap.QUEUE) and len(ops) == 1, "nothing queued, ops told once")
        else:
            check(code is None and os.path.exists(ap.QUEUE), "an ordinary message is queued")


def by_hand(ap, tmp):
    """pcoin-group-say asks the same function before it posts anywhere"""
    gs = load("pcoin-group-say")
    for attr, body in (("ALERT_CONF", "TELEGRAM_TOKEN=made-up\n"), ("GROUPS_CONF", "GROUP_CHAT_ID=-100777\n"),
                       ("DISCORD_CONF", "DISCORD_BOT_TOKEN=made-up\nDISCORD_CHAT_CHANNEL_ID=5\n")):
        path = os.path.join(tmp, attr)
        with open(path, "w") as fh:
            fh.write(body)
        setattr(gs, attr, path)
    gs.APPROVE = os.path.join(SRC, "pcoin-approve")
    sent = []

    def urlopen(req, timeout=None):
        sent.append(req.full_url)
        return io.BytesIO(json.dumps({"ok": True, "id": "7", "result": {"message_id": 7}}).encode())
    gs.urllib.request.urlopen = urlopen

    def say(*argv):
        del sent[:]
        out, code, old = io.StringIO(), 0, sys.argv
        sys.argv = ["pcoin-group-say"] + list(argv)
        try:
            with redirect_stdout(out), redirect_stderr(out):
                gs.main()
        except SystemExit as e:
            code = e.code
        finally:
            sys.argv = old
        return code, out.getvalue()

    bad = "Look at %s" % ap.FORBIDDEN_PUBLIC_NAMES[0].upper()
    for where, extra in (("Telegram", []), ("Discord", ["--discord"]), ("a dry run", ["--dry-run"])):
        code, _ = say("--text", bad, *extra)
        check(not sent and "REFUSED" in str(code), "%s: refused, nothing sent (%s)"
              % (where, str(code)[:40]))
        code, out = say("--text", "Withdrawals work again.", *extra)
        check(code == 0 and (len(sent) == 1 or "dry run" in out), "%s: ordinary text still goes" % where)

    gs.APPROVE = os.path.join(tmp, "not-there")
    code, _ = say("--text", "Withdrawals work again.")
    check(not sent and "cannot check" in str(code), "no gate to ask on this host: refused, not sent")


ap = load("pcoin-approve")
tmp = tempfile.mkdtemp(prefix="privatenames-")
try:
    for fn, args in ((every_spelling, (ap,)), (at_the_gate, (ap, tmp)), (by_hand, (ap, tmp))):
        print(fn.__doc__.strip().split("\n")[0])
        try:
            fn(*args)
        except Exception as e:                               # noqa: BLE001
            check(False, "%s: no crash (%s: %s)" % (fn.__name__, type(e).__name__, e))
finally:
    shutil.rmtree(tmp, ignore_errors=True)
print()
print("%d FAILED" % len(FAILS) if FAILS else "ALL PASSED")
sys.exit(1 if FAILS else 0)
