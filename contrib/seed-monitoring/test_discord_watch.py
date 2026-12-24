#!/usr/bin/env python3
"""pcoin-discord-watch: a run that could not look, and questions nobody saw.

    python3 test_discord_watch.py        no network, no config, nothing is posted

Discord, Telegram, pcoin-notify and the clock are faked. Every run executes the
script from its first line, as the timer does, and keeps only its state file. It
is executed and not imported because both of its alarms are in the block under
`if __name__ == "__main__"`, which an import leaves out. The two paths written
into the script are replaced by scratch paths first.

    SEEDMON_DIR=/path/to/other/copy      test that copy instead of this folder

Runs anywhere; nothing in it needs Linux.
"""
import contextlib
import html
import http.client
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import traceback
import types
import urllib.error
import urllib.parse
import urllib.request

for _s in (sys.stdout, sys.stderr):
    _s.reconfigure(encoding="utf-8", errors="replace")     # a Windows console cannot print the emoji in the texts

HERE = os.environ.get("SEEDMON_DIR") or os.path.dirname(os.path.abspath(__file__))
SCRATCH = tempfile.mkdtemp(prefix="pcoin-discord-watch-test-")
SCRIPT = os.path.join(HERE, "pcoin-discord-watch")
FAILS = []

GUILD, BOT, CHAT, ROOM, TG_OPS = "4000", "777", "9001", "9002", "-100900"
SECRETS = ("DISCORD-TOKEN-MUST-NOT-LEAK", "TELEGRAM-TOKEN-MUST-NOT-LEAK")
EPOCH_MS = 1420070400000
EVIL = "https://pcoin-claim.top/x"
UNIT_LIMIT = 120                            # TimeoutStartSec= of the unit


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


def refuse(url, code, body):
    raise urllib.error.HTTPError(url, code, "refused", {}, io.BytesIO(json.dumps(body).encode()))


class Answer(io.BytesIO):
    status = 200


class World:
    """One installation: a state folder, a Discord, a Telegram, a clock.

    `discord(method, path)` and `telegram(fields)` may name a failure: "down" (no
    connection), "cut" (dropped while the answer is read), "hang" (waits for the
    whole timeout), an HTTP code, or (code, body)."""

    def __init__(self, channels=(CHAT, ROOM), seen=True):
        self.dir = tempfile.mkdtemp(dir=SCRATCH)
        self.now, self.n = 1_790_000_000.0, 0
        self.channels = {c: [] for c in channels}
        self.dms, self.staff = {}, ["500"]
        self.ops, self.cards, self.deleted, self.notified = [], [], [], []
        self.discord, self.telegram = lambda method, path: None, lambda f: None
        self.notifier = lambda: 0
        self.said, self.took = "", 0
        if seen:                             # a first run, which reads no history
            for c in channels:
                self.say(c, "an old message")
            assert self.run() == 0, self.said
            self.ops.clear()

    def path(self, name):
        return os.path.join(self.dir, name)

    def say(self, channel, text, uid="55", name="ann", **more):
        """Somebody writes something, now."""
        self.now += 1
        self.n += 1
        mid = str(((int(self.now * 1000) - EPOCH_MS) << 22) + self.n)
        m = dict({"id": mid, "type": 0, "content": text, "author": {"id": uid, "username": name}}, **more)
        self.channels.get(channel, self.dms.get(channel)).append(m)
        return mid

    def state(self):
        with open(self.path("state.json"), encoding="utf-8") as fh:
            return json.load(fh)

    def rows(self, name="spool.jsonl"):
        try:
            with open(self.path(name), encoding="utf-8") as fh:
                return [json.loads(x) for x in fh]
        except OSError:
            return []

    # -- what the script can reach --
    def urlopen(self, req, timeout=None):
        url, method, data = req.full_url, req.get_method(), req.data or b""
        to_discord = url.startswith("https://discord.com/api/v10/")
        if not to_discord and not url.startswith("https://api.telegram.org/bot" + SECRETS[1] + "/sendMessage"):
            raise AssertionError("asks for %s" % url.replace(SECRETS[1], "..."))
        f = {k: v[0] for k, v in urllib.parse.parse_qs(data.decode()).items()} if not to_discord else {}
        path = url.split("/api/v10", 1)[-1]
        why = self.discord(method, path) if to_discord else self.telegram(f)
        if why == "down":
            raise urllib.error.URLError(ConnectionRefusedError("no route"))
        if why == "cut":
            raise http.client.RemoteDisconnected("closed")
        if why == "hang":
            self.now += timeout
            raise TimeoutError("the read operation timed out")
        if why:
            refuse(url, *(why if isinstance(why, tuple) else (why, {"message": "no", "code": 0})))
        if to_discord:
            return self.rest(method, path, data)
        text = f["text"]
        if f.get("parse_mode") == "HTML":
            if html_fault(text):
                refuse(url, 400, {"ok": False, "description": html_fault(text)})
            text = html.unescape(re.sub(r"<[^<>]*>", "", text))
        if len(text.encode("utf-16-le")) // 2 > 4096:
            refuse(url, 400, {"ok": False, "description": "Bad Request: message is too long"})
        self.ops.append(f["text"])
        return Answer(b'{"ok": true}')

    def rest(self, method, path, data):
        """The part of Discord's API the watcher uses."""
        path, _, query = path.partition("?")
        q = {k: v[0] for k, v in urllib.parse.parse_qs(query).items()}
        p = path.strip("/").split("/")
        out = None
        if method == "GET" and p == ["guilds", GUILD, "channels"]:
            out = [{"id": c, "type": 0, "name": "room-" + c} for c in self.channels]
        elif method == "GET" and p == ["guilds", GUILD, "threads", "active"]:
            out = {"threads": []}
        elif method == "GET" and p == ["guilds", GUILD]:
            out = {"owner_id": "1"}
        elif method == "GET" and p == ["guilds", GUILD, "roles"]:
            out = [{"id": "r-mod", "permissions": "8"}]
        elif method == "GET" and p[:3] == ["guilds", GUILD, "members"]:
            out = {"roles": ["r-mod"] if p[3] in self.staff else []}
        elif method == "GET" and p == ["users", "@me", "channels"]:
            out = [{"id": c} for c in self.dms]
        elif p[0] == "channels" and p[2] == "messages":
            msgs = self.channels.get(p[1], self.dms.get(p[1]))
            if method == "GET":
                new = [m for m in msgs if int(m["id"]) > int(q.get("after", 0))]
                new = new[:int(q["limit"])] if "after" in q else new[-int(q["limit"]):]
                out = new[::-1]              # newest first, as Discord sends them
            elif method == "POST":
                self.cards.append((p[1], json.loads(data)["content"]))
                out = {"id": "1"}
            elif method == "DELETE":
                self.deleted.append(p[3])
                r = Answer(b"")
                r.status = 204
                return r
        if out is None:
            raise AssertionError("the watcher never uses %s %s" % (method, path))
        return Answer(json.dumps(out).encode())

    def notify(self, args, **kw):
        self.notified.append(args[1])
        return types.SimpleNamespace(returncode=self.notifier())

    def run(self, *args):
        """One run from the timer. Returns its exit code (a text means 1)."""
        for name, lines in (("discord.conf", ["DISCORD_BOT_TOKEN=" + SECRETS[0], "DISCORD_GUILD_ID=" + GUILD,
                                              "DISCORD_APP_ID=" + BOT, "DISCORD_CHAT_CHANNEL_ID=" + CHAT]),
                            ("alert.conf", ["TELEGRAM_TOKEN=" + SECRETS[1], "ALERT_CHAT=" + TG_OPS]),
                            ("pcoin-notify", ["#!/bin/sh"])):
            with open(self.path(name), "w", encoding="utf-8") as fh:
                fh.write("\n".join(lines) + "\n")
        os.chmod(self.path("pcoin-notify"), 0o755)
        os.environ.update(DISCORD_CONF=self.path("discord.conf"), PCOIN_ALERT_CONF=self.path("alert.conf"),
                          DISCORD_WATCH_STATE=self.path("state.json"), GROUP_SPOOL=self.path("spool.jsonl"),
                          DISCORD_WATCH_LOG=self.path("relay.log"))
        with open(SCRIPT, encoding="utf-8", newline="") as fh:
            src = fh.read().replace("\r\n", "\n")
        for real, mine in (("/var/lib/pcoin-group-watch/removed.jsonl", "removed.jsonl"),
                           ("/usr/local/bin/pcoin-notify", "pcoin-notify")):
            assert '"%s"' % real in src, "%s is not where this test replaces it" % real
            src = src.replace('"%s"' % real, repr(self.path(mine)))

        def sleep(s):
            self.now += s
        clock = types.SimpleNamespace(time=lambda: self.now, monotonic=lambda: self.now, sleep=sleep,
                                      strftime=time.strftime, gmtime=time.gmtime)
        keep = sys.argv, urllib.request.urlopen, subprocess.run, getattr(os, "spawnv", None)
        out, began = io.StringIO(), self.now
        try:
            sys.argv, sys.modules["time"] = ["pcoin-discord-watch"] + list(args), clock
            urllib.request.urlopen, subprocess.run = self.urlopen, self.notify
            os.spawnv = lambda mode, path, a: self.notify(a) and 0
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
                exec(compile(src, SCRIPT, "exec"), {"__name__": "__main__", "__file__": SCRIPT})
            code = 0
        except SystemExit as e:
            code = e.code or 0
            if isinstance(code, str):
                out.write(code + "\n")
                code = 1
        finally:
            sys.modules["time"] = time
            sys.argv, urllib.request.urlopen, subprocess.run, os.spawnv = keep
        self.said, self.took = out.getvalue(), self.now - began
        if any(s in self.said + "".join(self.ops) for s in SECRETS):
            check(False, "a token appears in the output")
        self.now += 25
        return code

    def last_line(self):
        return self.said.strip().split("\n")[-1]


# ---- a run that could not look -----------------------------------------------
def refused_everywhere():
    """The token is revoked, or the bot was removed: the run fails at once."""
    for code in (401, 403):
        w = World()
        w.say(CHAT, "is anybody there?")
        good = w.state()
        w.discord = lambda method, path: code
        check(w.run() == 1, "HTTP %d on everything: the first run already fails" % code)
        check("No Discord channel can be read" in w.last_line() and "HTTP %d" % code in w.last_line(),
              "HTTP %d: and says what is wrong" % code)
        check(w.state() == good, "HTTP %d: nothing is recorded, least of all a good run" % code)
        first = w.last_line()
        w.run()
        check(w.last_line() == first, "HTTP %d: the same text again, so it is one alert and not one per run" % code)
        w.discord = lambda method, path: None
        check(w.run() == 0 and len(w.ops) == 1, "HTTP %d: once it is mended the waiting question arrives" % code)


def outage(what, fault):
    w = World()
    w.say(CHAT, "is anybody there?")
    good = w.state()["last_run"]
    w.discord = fault
    began, runs = w.now, []
    while w.now - began < 1800:
        code = w.run()
        runs.append((w.now - 25 - began, code, w.took, w.last_line()))
    check(all(code == 0 for t, code, _, _ in runs if t < 850), "%s: nobody is woken for a quarter of an hour" % what)
    late = [(code, line) for t, code, _, line in runs if t > 1050]
    check(late and all(code == 1 for code, _ in late), "%s: after that every run fails" % what)
    check(len({line for _, line in late}) == 1 and "failing since" in late[0][1], "%s: with one unchanging text" % what)
    check(w.state()["last_run"] == good, "%s: none of them counts as a good run" % what)
    longest = max(took for _, _, took, _ in runs)
    check(longest < UNIT_LIMIT, "%s: no run is killed by its unit (longest %d s of %d)" % (what, longest, UNIT_LIMIT))
    w.discord = lambda method, path: None
    check(w.run() == 0 and len(w.ops) == 1 and "down_since" not in w.state(), "%s: then all is well again" % what)


def discord_is_down():
    """Discord answers 503, or not at all: quiet for 15 minutes, then an alarm."""
    outage("HTTP 503", lambda method, path: 503)
    outage("dropped connections", lambda method, path: "cut")


def discord_hangs():
    """Every request runs into its timeout: the run still ends in time."""
    outage("timeouts", lambda method, path: "hang")


def down_and_refused():
    """While Discord fails, a channel that always says 403 does not page at once."""
    w = World(channels=(ROOM, CHAT))
    w.discord = lambda method, path: 403 if "/channels/%s/" % ROOM in path else 503 if "/messages" in path else None
    check(w.run() == 0 and "down_since" in w.state(), "it counts as an outage: quiet, but the clock runs")


def too_slow_for_all():
    """Discord is so slow that the last channels are never reached."""
    w = World(channels=[str(9001 + i) for i in range(12)])

    def slow(method, path):
        w.now += 9
    w.discord = slow
    good = w.state()["last_run"]
    w.say(CHAT, "first in the list")
    check(w.run() == 0 and w.took < UNIT_LIMIT, "the run ends by itself after %d s" % w.took)
    check(len(w.ops) == 1 and w.state()["cursors"][CHAT] == w.channels[CHAT][-1]["id"], "what it did read is dealt with and saved")
    check(w.state()["last_run"] == good and "down_since" in w.state(), "but it is not a good run: some channels were not read")


def one_channel_refused():
    """One private channel is no fault: the others are read as always."""
    w = World()
    w.discord = lambda method, path: 403 if "/channels/%s/" % ROOM in path else None
    w.say(CHAT, "how do I mine?")
    w.say(ROOM, "not for the bot")
    good = w.state()
    check(w.run() == 0 and len(w.ops) == 1 and w.state()["last_run"] > good["last_run"], "a good run, one question relayed")
    check(w.state()["cursors"][ROOM] == good["cursors"][ROOM], "the place in the unreadable channel is kept")


def history_hidden():
    """Without "Read Message History" Discord answers 200 and an empty list."""
    w = World()
    check(w.run() == 0 and w.run() == 0, "a server where nobody writes is a good run")
    w.say(CHAT, "is anybody there?")
    good = w.state()
    real, w.rest = w.rest, lambda method, path, data: (
        Answer(b"[]") if method == "GET" and "/messages" in path else real(method, path, data))
    check(w.run() == 1 and "Read Message History" in w.last_line(), "no message anywhere, not even an old one: the run fails")
    check(w.state() == good, "and is not recorded as good")
    w.rest = real
    check(w.run() == 0 and len(w.ops) == 1, "with the permission back the question arrives")


def nothing_to_read_yet():
    """A new server with empty channels is not a lost permission."""
    w = World(seen=False)
    check(w.run() == 0 and w.run() == 0, "empty channels, first and second run")
    w.say(CHAT, "the first message ever")
    check(w.run() == 0 and len(w.ops) == 1, "the first message is relayed")


# ---- the card with our links -------------------------------------------------
def only_links_are_consumed():
    """A question that names the bot reaches a person; a bare call gets the card."""
    ping = "<@%s>" % BOT
    named = {"mentions": [{"id": BOT}]}
    for text, more, card, passed_on in (
            (ping, named, True, False),
            ("<@!%s>  !" % BOT, named, True, False),
            (ping + " /links", named, True, False),
            (ping + " links?", named, True, False),
            (ping + " telegram", named, True, False),
            ("/links", {}, True, False),
            ("!discord", {}, True, False),
            ("/help my withdrawal did not arrive", {}, True, True),
            (ping + " my withdrawal did not arrive", named, False, True),
            ("hey %s is the pool down" % ping, named, False, True),
            (ping + " telegram support never answered me", named, False, True),
            ("ok but it is still pending", named, False, True),                    # a reply to the bot
            (ping, dict(named, attachments=[{"filename": "screen.png"}]), False, True),
            ("does anybody know discord bots?", {}, False, True)):
        w = World()
        mid = w.say(CHAT, text, **more)
        code = w.run()
        got = (len(w.cards) == 1, len(w.ops) == 1 and [r["message_id"] for r in w.rows()] == [mid])
        check(code == 0 and got == (card, passed_on) and w.state()["cursors"][CHAT] == mid,
              "%-44s card %-5s passed on %s" % (repr(text)[:44], *got))


def one_card_per_question():
    """While the ops channel is down a question is read again and again."""
    w = World()
    w.say(CHAT, "/help my withdrawal did not arrive")
    w.telegram = lambda f: "down"
    for _ in range(5):
        w.run()
    w.telegram = lambda f: None
    w.run()
    check(len(w.cards) == 1 and len(w.ops) == 1, "one card in the channel, not one per run (%d)" % len(w.cards))


def private_messages():
    """A private message is passed on every time; the card comes once a day."""
    w = World()
    w.dms["8001"] = []
    w.run()
    for text in ("my withdrawal did not arrive", "hello??", "it has been two hours"):
        w.say("8001", text)
        check(w.run() == 0, "read: %s" % text)
    check(len(w.ops) == 3 and [r["text"] for r in w.rows()][-1:] == ["it has been two hours"], "all three reach a person (%d)" % len(w.ops))
    check(len(w.cards) == 1, "one card, not one per message (%d)" % len(w.cards))
    w.say("8001", "/links")
    w.run()
    check(len(w.cards) == 2 and len(w.ops) == 3, "asked for the links, they come at once, and nobody else is bothered")
    w.now += 86400
    w.say("8001", "good morning")
    w.run()
    check(len(w.cards) == 3 and len(w.ops) == 4, "the next day once more")


def what_it_is_a_reply_to():
    """"You sure?" cannot be answered on its own: the message it replies to is passed on."""
    w = World()
    theirs = {"id": "71", "content": "is it a scam?", "author": {"id": "66", "username": "ben"}}
    ours = {"id": "72", "content": "PCoin is an independent chain.", "author": {"id": BOT, "username": "PCoin Assistant", "bot": True}}
    for text, ref in (("no", theirs), ("you sure?", ours), ("hello", None)):
        w.say(CHAT, text, **({"type": 19, "referenced_message": ref} if ref else {}))
    w.run()
    got = [(r["text"], r["reply_to_id"], r["reply_to_from"], r["reply_to_text"]) for r in w.rows()[-3:]]
    check(got[0][:2] == ("no", "71") and "ben" in got[0][2] and "is it a scam?" in got[0][3], "a reply to somebody else (%s)" % (got[0],))
    check(got[1] == ("you sure?", "72", "PCoin (@PCoinPCNBot)", "PCoin is an independent chain."),
          "a reply to our own bot carries the name the answer bot knows itself by")
    check(got[2] == ("hello", None, None, None), "no reply, no fields")


def moderated_first():
    """A bad link does not hide behind the bot's name or a command."""
    for text in ("<@%s> claim your PCN %s" % (BOT, EVIL), "/links " + EVIL):
        w = World()
        mid = w.say(CHAT, text)
        check(w.run() == 0 and w.deleted == [mid] and not w.cards and not w.rows() and len(w.ops) == 1,
              "deleted, reported, no card: %s" % text[:24])
        check([r["text"] for r in w.rows("removed.jsonl")] == [text], "and kept in the removal log")
    w = World()
    w.say(CHAT, "see " + EVIL, uid="500")
    check(w.run() == 0 and not w.deleted and len(w.ops) == 1, "a moderator's link stays")


def listed_pool():
    """The site of an independent pool we list stays, a look-alike of it goes."""
    w = World()
    w.say(CHAT, "see https://koboldpool.com/")
    fakes = [w.say(CHAT, "see " + link) for link in ("https://koboldpool.com.evil.example/", "https://evilkoboldpool.com/")]
    check(w.run() == 0 and w.deleted == fakes, "only the look-alikes are deleted (%d)" % len(w.deleted))


# ---- one message must not stop the rest --------------------------------------
def crafted_reports():
    """No length and no choice of characters stops a report or a relay."""
    lost = []
    for n, body in ([(n, "<" * n + "a" * (1900 - n)) for n in range(0, 1900, 37)]
                    + [(n, "\U0001f600" * n) for n in (900, 1900)] + [(1900, "&" * 1900)]):
        w = World()
        bad, after = w.say(CHAT, body + " " + EVIL, name="'\"<&>" * 6), w.say(CHAT, "hello")
        plain = w.say(ROOM, body or "x")
        w.run()
        w.run()
        c = w.state()["cursors"]
        if (w.deleted != [bad] or len(w.ops) != 3 or c[CHAT] != after or c[ROOM] != plain
                or not all("<b>" in t for t in w.ops)):
            lost.append((body[:1], n))
    check(not lost, "every one is reported with its formatting, deleted and passed (lost: %d, %s)" % (len(lost), lost[:3]))


def telegram_refuses():
    """Telegram refuses the HTML, or the words: plain text, or one fixed line."""
    w = World()
    w.telegram = lambda f: (400, {"ok": False, "description": "can't parse entities"}) if f.get("parse_mode") else None
    bad = w.say(CHAT, "look " + EVIL)
    w.say(CHAT, "my <wallet> is stuck")
    check(w.run() == 0 and w.deleted == [bad] and len(w.ops) == 2, "no HTML: both arrive")
    check("my <wallet> is stuck" in w.ops[-1] and "/%s/%s/" % (GUILD, CHAT) in w.ops[-1] and "<b>" not in w.ops[-1],
          "the words and the link are there, the tags are not")
    w = World()
    w.telegram = lambda f: (400, {"ok": False, "description": "refused"}) if "cursed" in f["text"] else None
    first, last = w.say(CHAT, "cursed words"), w.say(CHAT, "hello")
    check(w.run() == 0 and w.state()["cursors"][CHAT] == last, "refused words do not hold up the channel")
    check(len(w.ops) == 2 and first in w.ops[0], "the owner gets the link to the message instead")


def telegram_is_down():
    """A short failure loses nothing and repeats nothing."""
    for what, fault in (("no network", "down"), ("a timeout", "hang"), ("a 502", 502), ("a flood limit", 429)):
        w = World()
        ids = [w.say(CHAT, "question %d" % i) for i in range(3)] + [w.say(ROOM, "question 3")]
        before = w.state()["cursors"]
        w.telegram = lambda f: fault
        check(w.run() == 0 and w.state()["cursors"] == before, "%s: both channels keep their place" % what)
        w.run()
        check(w.took < UNIT_LIMIT, "%s: the run ends in time (%d s)" % (what, w.took))
        w.telegram = lambda f: None
        w.run()
        w.run()
        got = [re.search(r"question \d", t).group(0) for t in w.ops]
        check(got == ["question %d" % i for i in range(4)], "%s: all four arrive once (%s)" % (what, got))
        check([r["message_id"] for r in w.rows()] == ids, "%s: each is spooled once" % what)
        check(w.state()["members"]["55"][1] == 4, "%s: re-reading makes nobody a regular" % what)


def telegram_stays_down():
    """The ops channel takes nothing for 15 minutes: the run fails."""
    w = World()
    w.say(CHAT, "a question nobody sees")
    w.telegram = lambda f: (403, {"ok": False, "description": "bot was kicked"})
    began, runs = w.now, []
    while w.now - began < 1500:
        code = w.run()
        runs.append((w.now - 25 - began, code, w.last_line()))
    check(all(c == 0 for t, c, _ in runs if t < 850) and all(c == 1 for t, c, _ in runs if t > 950), "quiet first, then every run fails")
    check(len({line for t, _, line in runs if t > 950}) == 1, "with the same text on every run")
    w.telegram = lambda f: None
    check(w.run() == 0 and len(w.ops) == 1 and "untold_since" not in w.state(), "then it arrives, and the alarm ends")


def half_an_emoji():
    """Half of a surrogate pair cannot be written as UTF-8."""
    w = World()
    bad = w.say(CHAT, "\ud83d broken " + EVIL)
    w.say(CHAT, "also \udc00 broken", name="\ud83d")
    check(w.run() == 0 and w.deleted == [bad] and len(w.rows()) == 1 and len(w.ops) == 2, "both are handled")


def not_deleted():
    """A deletion that failed is told; if that cannot be said, it is read again."""
    for what, fault in (("HTTP 403", 403), ("a timeout", "hang")):
        w = World()
        w.discord = lambda method, path: fault if method == "DELETE" else None
        mid = w.say(CHAT, "look " + EVIL)
        check(w.run() == 0 and "still visible" in w.ops[-1] and mid in w.ops[-1], "%s: the owner hears that it is still visible" % what)
        check(w.state()["cursors"][CHAT] == mid and w.run() == 0 and len(w.ops) == 2, "%s: once" % what)
    w = World()
    w.discord = lambda method, path: (404, {"message": "Unknown Message", "code": 10008}) if method == "DELETE" else None
    w.say(CHAT, "look " + EVIL)
    check(w.run() == 0 and len(w.ops) == 1, "already gone is not reported as still visible")
    w = World()
    w.discord = lambda method, path: 403 if method == "DELETE" else None
    w.telegram = lambda f: "down" if "still visible" in f["text"] else None
    before = w.state()["cursors"][CHAT]
    w.say(CHAT, "look " + EVIL)
    check(w.run() == 0 and w.state()["cursors"][CHAT] == before, "nobody could be told: it is read again")


def empty_bodies():
    """Messages without text mean a missing intent; the alert repeats until it is delivered."""
    w = World()
    w.notifier = lambda: 1
    w.say(CHAT, "")
    w.run()
    w.say(CHAT, "")
    w.run()
    check(len(w.notified) == 2 and not w.state()["empty_alerted"], "refused: tried again on the next run (%d)" % len(w.notified))
    w.notifier = lambda: 0
    w.say(CHAT, "")
    w.run()
    w.say(CHAT, "")
    w.run()
    check(len(w.notified) == 3 and w.state()["empty_alerted"], "delivered: not again for six hours (%d)" % len(w.notified))


def looking_changes_nothing():
    """--dry-run and --status send nothing and save nothing."""
    w = World()
    w.say(CHAT, "/help how do I mine?")
    w.say(ROOM, "look " + EVIL)
    w.say(ROOM, "/links")
    before, said = w.state(), []
    for arg in ("--dry-run", "--status"):
        check(w.run(arg) == 0 and w.state() == before and not w.rows() and not w.ops + w.cards + w.deleted + w.notified, arg)
        said.append(w.said)
    check(said[0].count("would answer") == 2 and said[0].count("ann: ") == 1 and "ann: /help how do I mine?" in said[0]
          and said[0].count("would report") == 1,
          "a dry run says what a real one would do: two cards, the question relayed, one removal")


for fn in (refused_everywhere, discord_is_down, discord_hangs, down_and_refused, too_slow_for_all, one_channel_refused,
           history_hidden, nothing_to_read_yet, only_links_are_consumed, one_card_per_question, private_messages,
           what_it_is_a_reply_to, moderated_first, listed_pool, crafted_reports, telegram_refuses, telegram_is_down, telegram_stays_down, half_an_emoji,
           not_deleted, empty_bodies, looking_changes_nothing):
    scenario(fn)

shutil.rmtree(SCRATCH, ignore_errors=True)
print()
print("%d FAILED" % len(FAILS) if FAILS else "ALL PASSED")
sys.exit(1 if FAILS else 0)
