#!/usr/bin/env python3
"""pcoin-group-watch: who is moderated, and what may stop the queue.

    python3 test_group_watch.py        no network, no config, no approval gate

Telegram, the approval gate and the clock are faked. Each run loads the script
again and keeps only its state file, like a run from the timer.

    SEEDMON_DIR=/path/to/other/copy    test that copy instead of this folder

Runs anywhere; nothing in it needs Linux.
"""
import contextlib
import html
import importlib.machinery
import importlib.util
import io
import json
import os
import re
import shutil
import sys
import tempfile
import time
import traceback
import types
import urllib.error
import urllib.parse

for _s in (sys.stdout, sys.stderr):
    _s.reconfigure(encoding="utf-8", errors="replace")     # a Windows console cannot print the emoji in the texts

HERE = os.environ.get("SEEDMON_DIR") or os.path.dirname(os.path.abspath(__file__))
SCRATCH = tempfile.mkdtemp(prefix="pcoin-group-watch-test-")
FAILS = []

GROUP, TEST, OPS, OWNER = -100500, -100600, "-100900", "508669931"
OURS = -1003712285504                       # @PCoinPCN, as in the script
LOCKED = "could not get the queue lock within 30s -- nothing was written. Try again."


def check(cond, what):
    print(("ok    " if cond else "FAIL  ") + what)
    if not cond:
        FAILS.append(what)


def scenario(fn):
    """One scenario that blows up is one failure, not the end of the file."""
    print("\n-- %s" % (fn.__doc__ or fn.__name__).split("\n")[0])
    try:
        fn()
    except (Exception, SystemExit) as e:
        traceback.print_exc()
        check(False, "%s: no crash (%s: %s)" % (fn.__name__, type(e).__name__, e))


# ---- the fakes ---------------------------------------------------------------
def html_fault(body):
    """Why Telegram would refuse this HTML, or None. The limit of 4,096 counts
    what is left AFTER the tags and entities are parsed."""
    stack = []
    for tag in re.findall(r"<[^<>]*(?:>|$)|<", body):
        m = re.fullmatch(r"<(/?)(b|i|a|code|pre)(?: href=\"[^\"]*\")?>", tag)
        if not m or (m.group(1) and (not stack or stack.pop() != m.group(2))):
            return "Bad Request: can't parse entities: unsupported start tag"
        if not m.group(1):
            stack.append(m.group(2))
    return "Bad Request: can't parse entities: can't find end tag" if stack else None


class Telegram:
    """The part of the Bot API the watcher uses. `fault(method, fields)` may name
    a failure: "down" for no network, or (code, description) for a refusal."""
    ALLOWED = {"getUpdates", "sendMessage", "forwardMessage", "deleteMessage", "getChatAdministrators",
               "answerCallbackQuery", "editMessageText"}

    def __init__(self):
        self.updates, self.done, self.admins, self.fault = [], [], [999], lambda method, f: None

    def add(self, **kind):
        self.updates.append(dict(update_id=1000 + len(self.updates), **kind))

    def __call__(self, req, timeout=None):
        method = req.full_url.rsplit("/", 1)[1]
        f = {k: v[0] for k, v in urllib.parse.parse_qs((req.data or b"").decode()).items()}
        if method not in self.ALLOWED:
            check(False, "the watcher never uses %s: the rule is delete and report, nothing else" % method)
        why = self.fault(method, f)
        if why == "down":
            raise urllib.error.URLError("no route")
        if method == "sendMessage" and not why:
            text = f.get("text", "")
            if f.get("parse_mode") == "HTML":
                why = html_fault(text)
                text = html.unescape(re.sub(r"<[^<>]*>", "", text))
            if not why and len(text.encode("utf-16-le")) // 2 > 4096:
                why = "Bad Request: message is too long"
            why = why and (400, why)
        if why:
            raise urllib.error.HTTPError("https://api.telegram.org/botX/" + method, why[0], "refused", {}, io.BytesIO(
                json.dumps({"ok": False, "error_code": why[0], "description": why[1]}).encode()))
        self.done.append((method, f))
        result = {}
        if method == "getUpdates":
            result = [u for u in self.updates if u["update_id"] >= int(f["offset"])][:100]
        if method == "getChatAdministrators":
            result = [{"user": {"id": i}} for i in self.admins]
        return io.BytesIO(json.dumps({"ok": True, "result": result}).encode())

    def to(self, chat):
        return [f["text"] for m, f in self.done if m == "sendMessage" and f["chat_id"] == str(chat)]

    def count(self, method):
        return sum(1 for m, _ in self.done if m == method)

    def deleted(self):
        return [int(f["message_id"]) for m, f in self.done if m == "deleteMessage"]


class World:
    """One installation: a state folder, a Telegram, an approval gate, a clock."""

    def __init__(self):
        self.dir = tempfile.mkdtemp(dir=SCRATCH)
        self.tg, self.now, self.decided = Telegram(), 1_790_000_000.0, []
        self.gate = lambda item, decision: (0, "%s -> %sed" % (item, decision))
        self.said = ""
        self.save(offset=1000, seen=0, last_run=0)

    def path(self, name):
        return os.path.join(self.dir, name)

    def save(self, **state):
        with open(self.path("state.json"), "w", encoding="utf-8") as fh:
            json.dump(state, fh)

    def state(self):
        with open(self.path("state.json"), encoding="utf-8") as fh:
            return json.load(fh)

    def rows(self, name):
        try:
            with open(self.path(name), encoding="utf-8") as fh:
                return [json.loads(x) for x in fh]
        except OSError:
            return []

    def approve(self, cmd, **kw):
        """pcoin-approve and systemctl, as the watcher calls them."""
        if "decide" in cmd:
            item, decision = cmd[cmd.index("--id") + 1], cmd[cmd.index("--decision") + 1]
            self.decided.append((item, decision))
            code, line = self.gate(item, decision)
            return types.SimpleNamespace(returncode=code, stdout="" if code else line + "\n", stderr=line if code else "")
        return types.SimpleNamespace(returncode=0, stdout="", stderr="")

    def run(self, *args, before=None, minutes=1, listen=0):
        """One run from the timer. Returns its exit code (a text means 1).

        `listen` is how many seconds it keeps listening; 0 is one request to Telegram.
        Each request lets the clock run on by twenty seconds, as a real one may."""
        os.environ.update(GROUP_WATCH_STATE=self.path("state.json"), GROUP_WATCH_LOG=self.path("relay.log"),
                          GROUP_SPOOL=self.path("spool.jsonl"), GROUP_CHAT_ID=str(GROUP),
                          GROUP_TEST_CHAT_ID=str(TEST), GROUP_WATCH_POLL_SECONDS="0",
                          GROUP_WATCH_LISTEN_SECONDS=str(listen))
        argv, sys.argv = sys.argv, ["pcoin-group-watch", *args]
        path = os.path.join(HERE, "pcoin-group-watch")
        loader = importlib.machinery.SourceFileLoader("group_watch", path)
        m = importlib.util.module_from_spec(importlib.util.spec_from_loader("group_watch", loader))
        loader.exec_module(m)
        m.conf = lambda: {"TELEGRAM_TOKEN": "TOKEN-MUST-NOT-LEAK", "ALERT_CHAT": OPS}
        m.REMOVED_LOG = self.path("removed.jsonl")
        m.subprocess = types.SimpleNamespace(run=self.approve)
        m.time = types.SimpleNamespace(time=lambda: self.now, sleep=lambda s: None,
                                       strftime=time.strftime, gmtime=time.gmtime)
        if before:
            before(m)
        def network(req, timeout=None):
            self.now += 20 if listen and req.full_url.endswith("/getUpdates") else 0
            return self.tg(req, timeout)
        real, m.urllib.request.urlopen, out = m.urllib.request.urlopen, network, io.StringIO()
        try:
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
                code = m.main()
        except SystemExit as e:
            code = e.code
            out.write(str(e.code))
        finally:
            m.urllib.request.urlopen, sys.argv = real, argv
            self.now += 60 * minutes
        self.said = out.getvalue()
        return code if isinstance(code, int) or code is None else 1


def person(uid=55, name="Ann", **more):
    return dict(id=uid, is_bot=False, first_name=name, **more)


# What Telegram puts in `from` when a message is posted as ANY channel at all.
CHANNEL_BOT = {"id": 136817688, "is_bot": True, "first_name": "Channel", "username": "Channel_Bot"}
ANON_ADMIN = {"id": 1087968824, "is_bot": True, "first_name": "Group", "username": "GroupAnonymousBot"}


def msg(mid, text, frm=None, chat=GROUP, link=None, at=1_790_000_000, **more):
    """A message; `link` is marked in it the way Telegram marks an address."""
    m = {"message_id": mid, "date": at, "text": text, "from": frm or person(),
         "chat": {"id": chat, "type": "private" if chat > 0 else "supergroup"}}
    if link:
        start = len(text[:text.index(link)].encode("utf-16-le", "surrogatepass")) // 2
        m["entities"] = [{"type": "url", "offset": start, "length": len(link.encode("utf-16-le")) // 2}]
    return dict(m, **more)


def as_channel(cid, title, username=None):
    c = {"id": cid, "title": title, "type": "channel"}
    return dict(frm=CHANNEL_BOT, sender_chat=dict(c, username=username) if username else c)


EVIL = "https://pcoin-claim.top/x"


# ---- C. who is moderated -----------------------------------------------------
def phishing_as_a_channel():
    """A bad link posted under a channel's name is reported and deleted."""
    w = World()
    w.tg.add(message=msg(11, "Claim your PCN airdrop " + EVIL, link=EVIL, **as_channel(-100777, "PCoin Drops", "pcoindrops")))
    w.tg.add(message=msg(12, "hello there"))
    check(w.run() == 0 and w.tg.deleted() == [11], "the message is deleted, and nothing else")
    rep = " ".join(w.tg.to(OPS)[:1])
    check("PCoin Drops" in rep and "@pcoindrops" in rep and "-100777" in rep and EVIL in rep,
          "the report names the channel, its handle, its id and the link")
    check("Channel_Bot" not in rep and "136817688" not in rep, "and not Telegram's stand-in account")
    check(w.tg.count("forwardMessage") == 1, "the original is forwarded first, as for a member")
    check([r["text"] for r in w.rows("spool.jsonl")] == ["hello there"], "it never reaches the answer bot")
    log = w.rows("removed.jsonl")
    check(len(log) == 1 and log[0]["user_id"] == -100777 and log[0]["deleted"] is True, "it is in the removal log")


def question_as_a_channel():
    """An ordinary message posted as a channel is relayed like a member's."""
    w = World()
    w.tg.add(message=msg(11, "How do I mine PCN?", **as_channel(-100777, "Miner News", "minernews")))
    w.tg.add(message=msg(12, "/links", **as_channel(-100777, "Miner News", "minernews")))
    check(w.run() == 0 and len(w.tg.to(OPS)) == 1 and "Miner News" in w.tg.to(OPS)[0] and not w.tg.deleted(),
          "it is relayed under the channel's name and stays in the chat")
    rows = w.rows("spool.jsonl")
    check(len(rows) == 1 and rows[0]["from_id"] == -100777 and "Miner News" in rows[0]["from"],
          "the answer bot sees it, keyed on the channel's own id")
    check(len(w.tg.to(GROUP)) == 1, "a command is answered too")


def passed_over():
    """Our own channel and an admin posting as the group are left alone."""
    ours = {"id": OURS, "title": "PCoin", "username": "PCoinPCN", "type": "channel"}
    tg_acct = {"id": 777000, "is_bot": False, "first_name": "Telegram"}
    for what, more in (
            ("the automatic copy of our own post", dict(frm=tg_acct, sender_chat=ours, is_automatic_forward=True)),
            ("the same without sender_chat", dict(frm=tg_acct, is_automatic_forward=True,
                                                  forward_origin={"type": "channel", "chat": ours})),
            ("@PCoinPCN writing in the group", dict(frm=CHANNEL_BOT, sender_chat=ours)),
            ("an anonymous admin", dict(frm=ANON_ADMIN, sender_chat={"id": GROUP, "title": "PCoin Chat", "type": "supergroup"})),
            ("the test group's own channel", dict(frm=tg_acct, chat=TEST, is_automatic_forward=True,
                                                  sender_chat={"id": -100888, "title": "Test", "type": "channel"}))):
        w = World()
        w.tg.add(message=msg(11, "News on " + EVIL, link=EVIL, **more))
        check(w.run() == 0 and w.tg.count("sendMessage") == 0 and not w.tg.deleted() and w.state()["offset"] == 1001,
              "%s: not deleted, not relayed" % what)


def foreign_automatic_copy():
    """The group linked to somebody else's channel: its posts are not ours."""
    w = World()
    w.tg.add(message=msg(11, "Look: " + EVIL, link=EVIL, frm={"id": 777000, "is_bot": False, "first_name": "Telegram"},
                         is_automatic_forward=True, sender_chat={"id": -100777, "title": "Other", "type": "channel"}))
    check(w.run() == 0 and w.tg.deleted() == [11] and len(w.tg.to(OPS)) == 1, "it is moderated")


def two_channels_are_two_senders():
    """A trusted channel does not vouch for the next one."""
    w = World()
    old = 1_790_000_000 - 3 * 86400
    for i in range(3):
        w.tg.add(message=msg(10 + i, "hello %d" % i, at=old, **as_channel(-100701, "Good Channel")))
    shop = "https://some-shop.example/pcn"
    w.tg.add(message=msg(20, "see " + shop, link=shop, **as_channel(-100702, "New Channel")))
    w.tg.add(message=msg(21, "see " + shop, link=shop, **as_channel(-100701, "Good Channel")))
    check(w.run() == 0 and w.tg.deleted() == [20], "the newcomer's link goes, the regular's stays (deleted: %s)" % w.tg.deleted())
    check(sum("outside link from a regular" in t for t in w.tg.to(OPS)) == 1, "and the regular's is reported as such")


def listed_pool():
    """The site of an independent pool we list stays, a look-alike of it goes."""
    w = World()
    for i, link in enumerate(("https://koboldpool.com/", "https://koboldpool.com.evil.example/", "https://evilkoboldpool.com/")):
        w.tg.add(message=msg(11 + i, "see " + link, link=link, frm=person(60 + i, "New")))
    check(w.run() == 0 and w.tg.deleted() == [12, 13], "only the look-alikes are deleted (deleted: %s)" % w.tg.deleted())


def admin_list_unreadable():
    """No admin list: people are left alone as before, a channel is not on it anyway."""
    w = World()
    w.tg.fault = lambda method, f: (500, "Internal") if method == "getChatAdministrators" else None
    w.tg.add(message=msg(11, "look " + EVIL, link=EVIL))
    w.tg.add(message=msg(12, "look " + EVIL, link=EVIL, **as_channel(-100777, "Drops")))
    check(w.run() == 0 and w.tg.deleted() == [12], "only the channel's message is deleted (deleted: %s)" % w.tg.deleted())


def members_and_bots():
    """A member and an admin as before; a bot's links are checked, its words not relayed."""
    w = World()
    w.tg.admins = [55]
    w.tg.add(message=msg(11, "look " + EVIL, link=EVIL, frm=person(55, "Admin")))
    w.tg.add(message=msg(12, "look " + EVIL, link=EVIL, frm=person(56, "Eve")))
    w.tg.add(message=msg(13, "look " + EVIL, link=EVIL, frm={"id": 57, "is_bot": True, "first_name": "Spam Bot"}))
    w.tg.add(message=msg(14, "I am a bot", frm={"id": 57, "is_bot": True, "first_name": "Spam Bot"}))
    check(w.run() == 0 and w.tg.deleted() == [12, 13], "deleted: the member's and the bot's (%s)" % w.tg.deleted())
    check([r["message_id"] for r in w.rows("spool.jsonl")] == [11], "a bot is never handed to the answer bot")
    check(not any("I am a bot" in t for t in w.tg.to(OPS)), "nor relayed")


def command_with_a_question():
    """"/help my withdrawal did not arrive" gets the card, and a person sees it."""
    for chat, to in ((GROUP, GROUP), (55, 55)):
        for text, passed_on in (("/help my withdrawal did not arrive", 1), ("/buy@PCoinPCNBot 500 PCN please", 1),
                                ("/links", 0), ("/links@PCoinPCNBot !", 0), ("/start", 0), ("/start ref_ab-12", 0)):
            w = World()
            w.tg.add(message=msg(11, text, chat=chat))
            w.run()
            check((len(w.tg.to(to)), len(w.tg.to(OPS)), len(w.rows("spool.jsonl"))) == (1, passed_on, passed_on),
                  "%s in the %s: one card, %s" % (text, "group" if chat < 0 else "private chat",
                                                  "and passed on" if passed_on else "and that is all"))
    w = World()
    w.tg.add(message=msg(11, "/help my withdrawal did not arrive"))
    w.tg.fault = lambda method, f: "down" if f.get("chat_id") == OPS else None
    for _ in range(5):
        w.run()
    w.tg.fault = lambda method, f: None
    w.run()
    check(len(w.tg.to(GROUP)) == 1 and len(w.tg.to(OPS)) == 1, "one card, not one per run while the ops channel is down (%d)" % len(w.tg.to(GROUP)))


# ---- D. one message must not stop the rest -----------------------------------
def crafted_lengths():
    """For some lengths the old cut fell inside a tag, and the report was refused."""
    lost = []
    for quotes in range(150, 260):
        w = World()
        body = '"' * quotes + "a" * (2500 - quotes - len(EVIL) - 1) + " " + EVIL
        w.tg.add(message=msg(11, body, link=EVIL))
        w.tg.add(message=msg(12, "hello"))
        w.run()
        w.run()
        if w.tg.deleted() != [11] or len(w.tg.to(OPS)) != 2 or not all("<b>" in t for t in w.tg.to(OPS)):
            lost.append(quotes)
    check(not lost, "every length is reported with its formatting and deleted, the next message relayed (lost: %d of 110, %s)"
          % (len(lost), lost[:3]))
    w = World()
    name = person(56, '"<&>"' * 12, last_name='"' * 64, username="x" * 32, language_code="<b>")
    w.tg.add(message=msg(11, "&" * 2400 + " " + EVIL, link=EVIL, frm=name))
    w.run()
    check(w.tg.deleted() == [11], "a name and a language made of markup do not stop the report either")


def html_refused():
    """Telegram refuses the HTML: the same words go as plain text."""
    w = World()
    w.tg.fault = lambda method, f: (400, "Bad Request: can't parse entities") if f.get("parse_mode") else None
    w.tg.add(message=msg(11, "look " + EVIL, link=EVIL))
    w.tg.add(message=msg(12, "my <wallet> is stuck"))
    check(w.run() == 0 and w.tg.deleted() == [11], "the report arrives and the message is deleted")
    last = w.tg.to(OPS)[-1:]
    check(last and "my <wallet> is stuck" in last[0] and "https://t.me/PCoinPCNChat/12" in last[0] and "<b>" not in last[0],
          "the relay keeps its words and its link, without the tags")


def words_refused():
    """Telegram refuses the words themselves: one fixed line goes instead."""
    w = World()
    w.tg.fault = lambda method, f: ((400, "Bad Request: refused") if method == "sendMessage" and "cursed" in f["text"] else None)
    w.tg.add(message=msg(11, "cursed words"))
    w.tg.add(message=msg(12, "hello"))
    check(w.run() == 0 and w.state()["offset"] == 1002, "the queue goes on")
    said = w.tg.to(OPS)
    check(len(said) == 2 and "PCoinPCNChat/11" in said[0] and "hello" in said[1], "the owner gets the link, then the next message")


def first_in_line():
    """A short Telegram error must not cost a message."""
    for what, fault in (("no network", "down"), ("a 502", (502, "Bad Gateway")), ("a flood limit", (429, "Too Many Requests"))):
        w = World()
        for i in range(3):
            w.tg.add(message=msg(11 + i, "question %d" % i))
        w.tg.fault = lambda method, f: fault if method == "sendMessage" else None
        w.run()
        check(w.state()["offset"] == 1000, "%s: the offset stays (is %s)" % (what, w.state()["offset"]))
        w.run()
        w.tg.fault = lambda method, f: None
        w.run()
        w.run()
        got = [re.search(r"question \d", t).group(0) for t in w.tg.to(OPS)]
        check(got == ["question 0", "question 1", "question 2"], "%s: all three arrive once, in order (%s)" % (what, got))
        check([r["message_id"] for r in w.rows("spool.jsonl")] == [11, 12, 13], "%s: each is spooled once" % what)
        check(w.state()["members"]["55"][1] == 3, "%s: re-reading does not make anybody a regular" % what)


def held_for_long():
    """The ops channel is gone: after ten minutes the run fails and the owner is told."""
    w = World()
    w.tg.fault = lambda method, f: ((403, "Forbidden: bot was kicked") if method == "sendMessage" and f["chat_id"] == OPS else None)
    w.tg.add(message=msg(11, "a report nobody sees"))
    codes = [w.run() for _ in range(15)]
    check(codes[:10] == [0] * 10 and codes[10:] == [1] * 5, "exit 0 for ten minutes, then 1 on every run (%s)" % codes)
    check(w.state()["offset"] == 1000, "the message is still waiting")
    dms = w.tg.to(OWNER)
    check(len(dms) == 1 and "STUCK" in dms[0], "one private message to the owner, not one per run (%d)" % len(dms))
    first = w.said.strip().split("\n")[-1]
    w.run()
    check(first and w.said.strip().split("\n")[-1] == first and "STUCK" in first, "the last line is the same on every run")
    w.tg.fault = lambda method, f: None
    check(w.run() == 0 and len(w.tg.to(OPS)) == 1 and not w.state()["held"], "when it works again the message arrives and the alarm ends")
    # Progress, however slow, is not a stop.
    w = World()
    for i in range(20):
        w.tg.add(message=msg(100 + i, "m%d" % i))
    sent = {"n": 0}

    def one_per_run(method, f):
        if method != "sendMessage":
            return None
        sent["n"] += 1
        return None if sent["n"] % 2 else (429, "Too Many Requests")
    w.tg.fault = one_per_run
    check([w.run() for _ in range(15)] == [0] * 15, "a queue that moves by one message a minute pages nobody")


def code_trips():
    """A message this code cannot handle is reported, written down and passed."""
    def trip(m):
        real = m.moderation_reason

        def reason(message, regular=False):
            if message.get("text") == "BOOM":
                raise ValueError("https://api.telegram.org/botTOKEN-MUST-NOT-LEAK/x")
            return real(message, regular)
        m.moderation_reason = reason
    w = World()
    w.tg.add(message=msg(11, "before"))
    w.tg.add(message=msg(12, "BOOM"))
    w.tg.add(message=msg(13, "after"))
    code = w.run(before=trip)
    said = w.tg.to(OPS)
    check(code == 0 and w.state()["offset"] == 1003 and len(said) == 3, "the message before and the one after both arrive, once")
    check(len(said) == 3 and "ValueError" in said[1] and "PCoinPCNChat/12" in said[1], "the owner is told which one was not checked")
    check("TOKEN-MUST-NOT-LEAK" not in "".join(said) + w.said, "the text of the error, which can hold the token, goes nowhere")
    check([r["update"]["message"]["text"] for r in w.rows("skipped.jsonl")] == ["BOOM"], "the whole update is kept")
    w = World()
    w.tg.fault = lambda method, f: "down" if method == "sendMessage" else None
    w.tg.add(message=msg(12, "BOOM"))
    w.run(before=trip)
    check(w.state()["offset"] == 1000 and not w.rows("skipped.jsonl"), "nobody could be told: it is read again")


def listens_for_a_minute():
    """One start takes what comes while it is busy; a failure ends it."""
    def polls(w):
        return [int(f["offset"]) for m, f in w.tg.done if m == "getUpdates"]
    w = World()
    w.tg.add(message=msg(11, "first"))

    def and_then(method, f):
        if method == "getUpdates" and len(polls(w)) == 1 and len(w.tg.updates) == 1:
            w.tg.add(message=msg(12, "second"))
    w.tg.fault = and_then
    check(w.run(listen=60) == 0 and polls(w) == [1000, 1001, 1002], "three requests in a minute, each from where the last one ended (%s)" % polls(w))
    check([r["text"] for r in w.rows("spool.jsonl")] == ["first", "second"] and len(w.tg.to(OPS)) == 2, "both messages arrive, once")
    w = World()
    w.tg.add(message=msg(11, "first"))
    w.tg.fault = lambda method, f: "down" if method == "sendMessage" else None
    check(w.run(listen=60) == 0 and polls(w) == [1000], "a message that nobody could be told about is not read again at once")
    w = World()
    w.gate = lambda item, decision: (1, LOCKED)
    w.tg.add(callback_query=press("pa:ab12:c"))
    w.run(listen=60)
    check(len(w.decided) == 1, "nor is a press tried three times within the minute (%d)" % len(w.decided))
    w = World()
    w.tg.fault = lambda method, f: "down" if method == "getUpdates" else None
    check(w.run(listen=60) == 0 and "staying quiet" in w.said, "Telegram out of reach: the run ends, the timer tries again")
    w = World()
    w.tg.fault = lambda method, f: (409, "Conflict") if method == "getUpdates" else None
    check(w.run(listen=60) == 1, "a second reader of the same bot is still an error")


def half_an_emoji():
    """Half of a surrogate pair cannot be written as UTF-8."""
    w = World()
    w.tg.add(message=msg(11, "\ud83d broken " + EVIL, link=EVIL))
    w.tg.add(message=msg(12, "also \udc00 broken", frm=person(56, "\ud83d")))
    check(w.run() == 0 and w.tg.deleted() == [11] and w.state()["offset"] == 1002 and len(w.rows("spool.jsonl")) == 1,
          "both are handled, and the link is still found at its place")


def not_deleted():
    """A deletion that failed is told; one that was not needed is not."""
    w = World()
    w.tg.fault = lambda method, f: (400, "Bad Request: message can't be deleted") if method == "deleteMessage" else None
    w.tg.add(message=msg(11, "look " + EVIL, link=EVIL))
    check(w.run() == 0 and "still visible" in w.tg.to(OPS)[-1], "the owner hears that it is still visible")
    w = World()
    w.tg.fault = lambda method, f: (400, "Bad Request: message to delete not found") if method == "deleteMessage" else None
    w.tg.add(message=msg(11, "look " + EVIL, link=EVIL))
    check(w.run() == 0 and len(w.tg.to(OPS)) == 1, "already gone is not reported as still visible")
    w = World()
    w.tg.fault = lambda method, f: ((400, "Bad Request: message can't be deleted") if method == "deleteMessage" else
                                    "down" if "still visible" in f.get("text", "") else None)
    w.tg.add(message=msg(11, "look " + EVIL, link=EVIL))
    w.run()
    check(w.state()["offset"] == 1000, "if that cannot be said, the message is read again")


# ---- the owner's buttons -----------------------------------------------------
def press(data, uid=int(OWNER)):
    return {"id": "77", "data": data, "from": {"id": uid}, "message": {"message_id": 5, "text": "APPROVAL NEEDED: private draft"}}


def press_survives_a_locked_queue():
    """A press that cannot be recorded now is tried again, and holds up nobody."""
    w = World()
    w.gate = lambda item, decision: (1, LOCKED) if len(w.decided) < 2 else (0, "%s -> confirmed" % item)
    w.tg.add(callback_query=press("pa:ab12:c"))
    w.tg.add(message=msg(11, "hello"))
    check(w.run() == 0 and len(w.tg.to(OPS)) == 1, "the message behind it is relayed at once")
    check(w.decided == [("ab12", "confirm")] and len(w.tg.to(OWNER)) == 1, "one try, and the owner hears that it failed")
    check("private draft" not in json.dumps(w.state()), "the text of the private message is not kept")
    w.run()
    check(w.decided == [("ab12", "confirm")] * 2 and w.tg.count("editMessageText") == 1, "the next run records it")
    w.run()
    check(len(w.decided) == 2 and len(w.tg.to(OWNER)) == 1 and w.tg.count("answerCallbackQuery") == 1,
          "and that is all: no third try, no second message, one answer to the button")


def press_that_never_works():
    """Three tries, two messages, then it is over."""
    w = World()
    w.gate = lambda item, decision: (1, "disk full")
    w.tg.add(callback_query=press("pa:ab12:x"))
    for _ in range(6):
        w.run()
    dms = w.tg.to(OWNER)
    check(len(w.decided) == 3 and len(dms) == 2, "%d tries, %d messages" % (len(w.decided), len(dms)))
    check(len(dms) == 2 and "press it again" in dms[1] and "can still go out" in dms[1],
          "the last one says what to do, and that a post that publishes itself still can")


def two_presses_one_lock():
    """While the queue is locked only one press is tried per run."""
    w = World()
    w.gate = lambda item, decision: (1, LOCKED) if len(w.decided) < 2 else (0, "%s -> confirmed" % item)
    w.tg.add(callback_query=press("pa:first:c"))
    w.tg.add(callback_query=press("pa:second:c"))
    w.run()
    check(w.decided == [("first", "confirm")], "run 1 tries the first only")
    w.run()
    w.run()
    check([i for i, _ in w.decided] == ["first", "first", "second"], "then both are recorded, in order (%s)" % w.decided)


def presses_that_need_no_retry():
    """An item that is gone, a wrong account, a button that is not ours."""
    w = World()
    w.gate = lambda item, decision: (1, "no such item: %s" % item)
    w.tg.add(callback_query=press("pa:old1:c"))
    w.run()
    w.run()
    check(len(w.decided) == 1 and len(w.tg.to(OWNER)) == 1, "a cleaned-up item: one try, one message")
    w = World()
    w.tg.add(callback_query=press("pa:ab12:c", uid=666))
    w.tg.add(callback_query=press("something else"))
    w.run()
    w.run()
    check(not w.decided and w.tg.count("answerCallbackQuery") == 2, "a stranger's press never reaches the gate")


def words_of_a_decision():
    """What the owner reads after a press is what the gate answered."""
    w = World()
    w.gate = lambda item, decision: (0, "%s is already published; decision ignored" % item)
    w.tg.add(callback_query=press("pa:ab12:x"))
    w.run()
    edits = [f["text"] for m, f in w.tg.done if m == "editMessageText"]
    toast = [f["text"] for m, f in w.tg.done if m == "answerCallbackQuery"]
    check(len(edits) == 1 and "already published" in edits[0], "an old button says that it changed nothing")
    check(toast and "Nothing will be published" not in toast[0] + "".join(edits),
          "Cancel does not claim that nothing is public: it is also the button for a post that may be")


def take_an_answer_back():
    """The button under an answer that went out by itself."""
    w = World()
    w.gate = lambda item, decision: (0, "%s -> will be deleted" % item)
    w.tg.add(callback_query=press("pa:ab12:d"))
    w.run()
    toast = [f["text"] for m, f in w.tg.done if m == "answerCallbackQuery"]
    check(w.decided == [("ab12", "delete")] and toast == ["Deleting it now."], "the press reaches the gate")
    check(not w.tg.to(OWNER) and not w.tg.count("editMessageText"), "the gate writes the outcome into that message, not the watcher")
    w = World()
    w.gate = lambda item, decision: (0, "%s is not an answer that can be deleted (awaiting)" % item)
    w.tg.add(callback_query=press("pa:ab12:d"))
    w.run()
    check(len(w.tg.to(OWNER)) == 1 and "nothing to delete" in w.tg.to(OWNER)[0], "nothing to delete: the owner is told")
    w = World()
    w.gate = lambda item, decision: (1, LOCKED)
    w.tg.add(callback_query=press("pa:ab12:d"))
    for _ in range(5):
        w.run()
    said = w.tg.to(OWNER)
    check(len(w.decided) == 3 and len(said) == 2 and all("still there" in t and "NOTHING was published" not in t for t in said),
          "not recorded: three tries, and it says that the answer is still there")
    w = World()
    w.tg.add(callback_query=press("pa:ab12:d", uid=666))
    w.run()
    check(not w.decided, "nobody else can delete")


def broken_state():
    """A damaged state file never stops the only poller."""
    for state in ({"offset": 1000, "seen": 0, "last_run": 0, "presses": [1, {"cb": 5}, None], "held": 7},
                  {"offset": 1000, "seen": 0, "last_run": 0, "held": {"offset": 1000}, "members": []}):
        w = World()
        w.save(**state)
        w.tg.add(message=msg(11, "hello"))
        check(w.run() == 0 and len(w.tg.to(OPS)) == 1, "runs with %s" % json.dumps(state)[:90])


def looking_changes_nothing():
    """--dry-run and --status send nothing, decide nothing and save nothing."""
    w = World()
    w.save(offset=1000, seen=0, last_run=0, presses=[{"tries": 1, "cb": press("pa:waits:c")}])
    w.tg.add(message=msg(11, "look " + EVIL, link=EVIL))
    w.tg.add(message=msg(12, "/help how do I mine?"))
    w.tg.add(callback_query=press("pa:ab12:x"))
    w.tg.add(message=msg(13, "hello"))
    before, looks = w.state(), {"getUpdates", "getChatAdministrators", "answerCallbackQuery"}
    for arg in ("--dry-run", "--status"):
        code = w.run(arg)
        # The relay log takes every message read, on a dry run too; pcoin-report
        # counts it by message id.
        left = sorted(set(os.listdir(w.dir)) - {"state.json", "relay.log"})
        check(code == 0 and w.state() == before and not w.decided and {m for m, _ in w.tg.done} <= looks and not left,
              "%s (left behind: %s)" % (arg, left or "nothing"))
        if arg == "--dry-run":
            check(w.said.count("would report, then remove") == 1 and w.said.count("would answer") == 1
                  and w.said.count("would confirm") == 1 and w.said.count("would cancel") == 1,
                  "a dry run says what a real one would do: one removal, one card, two decisions")


for fn in (phishing_as_a_channel, question_as_a_channel, passed_over, foreign_automatic_copy, two_channels_are_two_senders,
           listed_pool, admin_list_unreadable, members_and_bots, command_with_a_question, crafted_lengths, html_refused, words_refused,
           first_in_line, held_for_long, code_trips, listens_for_a_minute, half_an_emoji, not_deleted,
           press_survives_a_locked_queue, press_that_never_works, two_presses_one_lock, presses_that_need_no_retry,
           words_of_a_decision, take_an_answer_back, broken_state, looking_changes_nothing):
    scenario(fn)

shutil.rmtree(SCRATCH, ignore_errors=True)
print()
print("%d FAILED" % len(FAILS) if FAILS else "ALL PASSED")
sys.exit(1 if FAILS else 0)
