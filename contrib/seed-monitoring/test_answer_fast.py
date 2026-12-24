#!/usr/bin/env python3
"""How fast the bot answers, and what may still not go out by itself.

    python test_answer_fast.py

2026-12-24, the owner: "why it reply very very slow". A question took eleven minutes,
also in a private chat. These checks cover what was changed for that: the waiting times
the gate reads from the owner's settings, answers that go out at once and the button that
deletes them, models asked as a race, one run that goes on until nothing is left, and the
note to somebody whose question needs a person.

NOTHING HERE CAN SEND ANYTHING: Telegram, Discord, the models and the clock are fakes, and
the files are in a temp folder. Works on Windows too (the file lock is a stub there).

SEEDMON_DIR=<dir> runs the same checks against the scripts in that directory.
"""
import contextlib
import importlib.machinery
import importlib.util
import io
import json
import os
import shutil
import sys
import tempfile
import threading
import time
import traceback
import types
import urllib.error

for _s in (sys.stdout, sys.stderr):
    _s.reconfigure(encoding="utf-8", errors="replace")     # a Windows console cannot print the emoji in the texts

try:
    import fcntl                                             # noqa: F401
except ImportError:                                          # Windows
    sys.modules["fcntl"] = types.SimpleNamespace(
        LOCK_EX=2, LOCK_NB=4, LOCK_UN=8, flock=lambda fd, op: None)

SRC = os.path.abspath(os.environ.get("SEEDMON_DIR") or os.path.dirname(os.path.abspath(__file__)))
FAILS = []
OWNER, GROUP = 508669931, -1003975107618
ANN, BEN = "tgdm:70001", "tgdm:70002"


def check(cond, what):
    print("  %s %s" % ("ok  " if cond else "FAIL", what))
    if not cond:
        FAILS.append(what)


def scenario(fn):
    """One scenario that blows up is one failure, not the end of the file."""
    print("-- %s" % fn.__doc__.strip().split("\n")[0])
    tmp = tempfile.mkdtemp(prefix="answerfast-")
    try:
        fn(tmp)
    except (Exception, SystemExit) as e:
        traceback.print_exc()
        check(False, "%s: no crash (%s: %s)" % (fn.__name__, type(e).__name__, e))
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def load(name, **env):
    old = {k: os.environ.get(k) for k in env}
    os.environ.update(env)
    try:
        loader = importlib.machinery.SourceFileLoader(name.replace("-", "_") + "_fast", os.path.join(SRC, name))
        mod = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
        loader.exec_module(mod)
        return mod
    finally:
        for k, v in old.items():
            os.environ.pop(k) if v is None else os.environ.update({k: v})


def quiet(fn, *a, **k):
    """(what it returned, what it printed). sys.exit("text") is returned as that text."""
    out = io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
        try:
            res = fn(*a, **k)
        except SystemExit as e:
            res = e.code
    return res, out.getvalue()


# ---- the gate ----------------------------------------------------------------
class Gate:
    """pcoin-approve with a queue of its own, a fake Telegram and a clock."""

    def __init__(self, tmp, settings=None, **env):
        self.conf = os.path.join(tmp, "group-answer.conf")
        self.set(settings or {})
        self.m = load("pcoin-approve", APPROVE_QUEUE=os.path.join(tmp, "queue.json"),
                      GROUP_ANSWER_CONF=self.conf, GROUP_ANSWER_SYNC=os.path.join(tmp, "sync.json"),
                      DISCORD_CONF=os.path.join(tmp, "none.conf"), **env)
        self.sent, self.fault, self.at, self.n = [], {}, 1_800_000_000, 0
        self.m.api, self.m.now = self.api, lambda: self.at
        self.m.conf = lambda: {"TELEGRAM_TOKEN": "made-up"}
        self.m.notify_ops = lambda *a, **k: None

    def set(self, settings):
        with open(self.conf, "w", encoding="utf-8") as fh:
            fh.write("# the owner's\nOONA_API_KEY=keep-me\n" + "".join("%s=%s\n" % kv for kv in settings.items()))

    def api(self, token, method, params, files=None, timeout=40):
        why = self.fault.get(method)
        if why:
            raise why
        self.n += 1
        self.sent.append((method, dict(params)))
        return {"ok": True, "result": {"message_id": 9000 + self.n, "type": "private"}}

    def submit(self, dest, text="An answer.", key=None, source="pcoin-group-answer", **more):
        self.n += 1
        a = dict(dest=dest, text=text, caption="", photo=None, key=key or "k%d" % self.n, reply_to="", source=source,
                 markdown=False, hold="", direct=False, asked="")
        res, said = quiet(self.m.cmd_submit, types.SimpleNamespace(**dict(a, **more)))
        return self.items()[-1] if res == 0 else res

    def tick(self, seconds=0, at_once=False):
        self.at += seconds
        return quiet(self.m.cmd_tick, types.SimpleNamespace(at_once=at_once))[1]

    def press(self, item, decision, by=OWNER):
        return quiet(self.m.cmd_decide, types.SimpleNamespace(id=item["id"], decision=decision, by=str(by), no_prompt=True))

    def items(self):
        return self.m.load()["items"]

    def item(self, i):
        return [x for x in self.items() if x["id"] == i["id"]][0]

    def to(self, chat):
        return [p for m, p in self.sent if m == "sendMessage" and str(p["chat_id"]) == str(chat)]


def waits(tmp):
    """the gate reads the waiting time from the owner's settings, and only from there"""
    g = Gate(tmp, {"ANSWER_WAIT_PRIVATE": "0", "ANSWER_WAIT_DIRECT": "60", "ANSWER_WAIT_GROUP": "300"})
    w = g.m.answer_wait
    check((w(ANN), w("group", True), w("dcchat", True), w("group"), w("dc:123456789012345678")) == (0, 60, 60, 300, 300),
          "private, asked directly, and everything else: three settings")
    check(w("tgdm:%d" % OWNER) == 0, "the owner never waits for their own yes")
    for bad in ("", "soon", "-1", "3601", "1e3"):
        g.set({"ANSWER_WAIT_PRIVATE": bad})
        check(w(ANN) == 600, "a setting of %r is the usual ten minutes, never 'at once'" % bad)
    os.remove(g.conf)
    check(w(ANN) == 600 and w("group", True) == 600, "no settings file: ten minutes")
    g.set({"ANSWER_WAIT_PRIVATE": "0", "ANSWER_WAIT_DIRECT": "0", "ANSWER_WAIT_GROUP": "0"})
    check(g.submit("group", source="pcoin-announce")["wait"] == 600, "somebody else's post does not get the bot's times")
    i = g.submit("channel")
    check(i["hold"] and g.m.wait_of(i) is None, "a post for the channel waits for a press, whatever the settings say")


def at_once(tmp):
    """a private answer goes out at once and is shown to the owner afterwards"""
    g = Gate(tmp, {"ANSWER_WAIT_PRIVATE": "0"})
    i = g.submit(ANN, "Your coins are safe.", asked="Ann: are my coins safe?")
    g.tick()
    i = g.item(i)
    check(i["state"] == "published" and "NOT reviewed" in i["decided_by"], "out in the first tick, and recorded as not reviewed")
    check([p["text"] for p in g.to("70001")] == ["Your coins are safe."], "the person gets the answer, once")
    seen = g.to(OWNER)
    check(len(seen) == 1 and "Your coins are safe." in seen[0]["text"] and "are my coins safe?" in seen[0]["text"]
          and seen[0].get("disable_notification") == "true" and ":d" in seen[0]["reply_markup"],
          "the owner sees question and answer, without a sound, with a button to delete it")
    g.tick()
    check(len(g.to(OWNER)) == 1, "and only once")
    held = g.submit(ANN, "We will refund you.", hold="asking for money")
    g.tick()
    check(g.item(held)["state"] == "awaiting" and "WAITS FOR YOUR DECISION" in g.to(OWNER)[-1]["text"],
          "a doubtful draft still waits for the owner, also in a private chat")
    g.tick(7200)
    check(g.item(held)["state"] == "awaiting", "for hours, if it has to")
    own = g.submit("tgdm:%d" % OWNER, "Hello.", hold="flagged for owner review")
    n = len(g.to(OWNER))
    g.tick()
    check(g.item(own)["state"] == "published" and [p["text"] for p in g.to(OWNER)[n:]] == ["Hello."],
          "the owner's own question is answered at once, without a prompt or a notice about it")


def not_at_once(tmp):
    """what stops answers from going out at once"""
    g = Gate(tmp, {"ANSWER_WAIT_PRIVATE": "0"}, APPROVE_AUTO_SECONDS="0")
    i = g.submit(ANN)
    g.tick()
    check(g.item(i)["state"] == "awaiting", "APPROVE_AUTO_SECONDS=0: nothing without a press")
    g.tick(90000)
    check(not g.to("70001"), "not later either")
    os.remove(g.m.QUEUE)
    g = Gate(tmp, {"ANSWER_WAIT_PRIVATE": "0"}, APPROVE_AT_ONCE_PER_HOUR="3")
    for n in range(4):
        i = g.submit(ANN, "Answer %d." % n)
    g.tick()
    check(len(g.to("70001")) == 3 and g.item(i)["state"] == "awaiting", "the fourth in an hour waits for the owner")
    g.at += 3600
    check(g.submit(ANN, "Later.")["wait"] == 0, "an hour later it is at once again")


def two_minutes(tmp):
    """an answer in the group goes out after the owner's own number of minutes"""
    g = Gate(tmp, {"ANSWER_WAIT_GROUP": "120", "ANSWER_WAIT_DIRECT": "0"})
    i = g.submit("group", "Mine with the Windows app.")
    g.tick()
    check("Publishes itself in 2 min" in g.to(OWNER)[-1]["text"], "the prompt says two minutes")
    g.tick(100)
    check(g.item(i)["state"] == "awaiting", "not after 100 seconds")
    g.set({"ANSWER_WAIT_GROUP": "3600"})
    g.tick(30)
    check(g.item(i)["state"] == "published", "after 130 seconds it is out, also when the setting changed meanwhile")
    edit = [p for m, p in g.sent if m == "editMessageText"][-1]
    check("AFTER 2 min" in edit["text"] and "Mine with the Windows app." in edit["text"] and ":d" in edit["reply_markup"],
          "the prompt then shows what went out, with the button to delete it")
    i = g.submit("group", "Yes.", direct=True)
    check(i["wait"] == 600, "asked directly, but that setting is gone from the file: ten minutes")


def delete(tmp):
    """the button that takes an answer back"""
    g = Gate(tmp, {"ANSWER_WAIT_PRIVATE": "0", "ANSWER_WAIT_GROUP": "0"})
    i = g.submit("group", "Wrong answer.")
    check(g.press(i, "delete")[0] == 0 and not g.item(i).get("delete_asked_at"), "nothing to delete before it is out")
    g.tick()
    mid = g.item(i)["published_message_id"]
    check("refusing" in str(g.press(i, "delete", by=999)[0]), "nobody but the owner can delete")
    g.press(i, "delete")
    g.fault["deleteMessage"] = urllib.error.URLError("no route")
    g.tick()
    check(not g.item(i).get("deleted_at") and not g.item(i).get("delete_error"), "no network: it is tried again")
    g.fault.clear()
    g.tick()
    gone = [p for m, p in g.sent if m == "deleteMessage"]
    check(gone == [{"chat_id": str(GROUP), "message_id": mid}] and g.item(i)["deleted_at"], "the right message is deleted, once")
    last = [p for m, p in g.sent if m == "editMessageText"][-1]
    check("DELETED" in last["text"] and "reply_markup" not in last, "the owner reads it where the button was")
    g.press(i, "delete")
    g.tick()
    check(len([1 for m, _ in g.sent if m == "deleteMessage"]) == 1, "a second press does nothing")

    def refused(text, code=400):
        return urllib.error.HTTPError("x", code, "no", {}, io.BytesIO(json.dumps({"description": text}).encode()))
    j = g.submit("group", "Another.")
    g.tick()
    g.press(j, "delete")
    g.fault["deleteMessage"] = refused("Bad Request: message to delete not found")
    g.tick()
    check(g.item(j).get("deleted_at"), "already gone counts as deleted")
    k = g.submit("group", "A third.")
    g.tick()
    g.press(k, "delete")
    g.fault["deleteMessage"] = refused("Bad Request: message can't be deleted")
    g.tick()
    last = [p for m, p in g.sent if m == "editMessageText"][-1]
    check(g.item(k).get("delete_error") and "COULD NOT DELETE" in last["text"], "Telegram says no: the owner is told to do it by hand")
    g.fault.clear()
    d = g.submit("dc:123456789012345678", "On Discord.")
    g.m.dc_publish = lambda dest, it: "777"
    g.m.dc_conf = lambda: {"DISCORD_BOT_TOKEN": "made-up"}
    asked = []
    real, g.m.urllib.request.urlopen = g.m.urllib.request.urlopen, lambda req, timeout=None: asked.append(req) or io.BytesIO(b"")
    try:
        g.tick()
        g.press(d, "delete")
        g.tick()
    finally:
        g.m.urllib.request.urlopen = real
    check([(r.get_method(), r.full_url) for r in asked]
          == [("DELETE", "https://discord.com/api/v10/channels/123456789012345678/messages/777")] and g.item(d)["deleted_at"],
          "on Discord the same way")
    c = g.submit("channel", "Announcement.", source="pcoin-announce")
    g.press(c, "confirm")
    g.m.dc_publish = lambda dest, it: "778"
    g.tick()
    g.press(c, "delete")
    check(g.item(c)["state"] == "published" and not g.item(c).get("delete_asked_at"), "an announcement cannot be deleted this way")


def too_late(tmp):
    """the owner's decision counts until the answer is really out"""
    g = Gate(tmp, {"ANSWER_WAIT_GROUP": "120"})
    i = g.submit("group", "Wrong answer.")
    g.tick()
    g.tick(130, at_once=True)
    check(g.item(i)["state"] == "awaiting" and not g.to(GROUP),
          "a tick started by the answering program sends nothing that waits for the owner: only the timer reads the panel first")
    g.fault["sendMessage"] = urllib.error.URLError("no route")
    g.tick()
    check(g.item(i)["state"] == "confirmed" and g.item(i)["attempts"] == 1, "the timer does, but Telegram does not take it")
    said = g.press(i, "delete")[1]
    g.fault.clear()
    g.tick()
    last = [p for m, p in g.sent if m == "editMessageText"][-1]
    check(g.item(i)["state"] == "cancelled" and not g.to(GROUP), "Delete is pressed before it is out: it never goes out")
    check("delete" in said and "can be deleted" not in said and "CANCELLED" in last["text"] and "reply_markup" not in last,
          "and the owner reads that where the button was")
    n = len(g.sent)
    g.tick()
    check(len(g.sent) == n, "once")


def outage(tmp):
    """Telegram is away for a quarter of an hour, or one post hangs"""
    g = Gate(tmp, {"ANSWER_WAIT_PRIVATE": "0"})
    g.fault["sendMessage"] = urllib.error.URLError("no route")
    i = g.submit(ANN, "First.")
    for _ in range(60):
        g.tick(15)
    check(g.item(i)["state"] == "confirmed" and g.item(i)["attempts"] == 60, "after 15 minutes it is still tried")
    g.fault.clear()
    g.submit(BEN, "Second.")
    g.tick(15)
    order = [p["text"] for m, p in g.sent if m == "sendMessage" and str(p["chat_id"]) != str(OWNER)]
    check(order == ["Second.", "First."], "then both go out, and what failed before does not hold up the others (%s)" % order)


def full_queue(tmp):
    """a queue full of undecided drafts stops only what the owner has to decide"""
    g = Gate(tmp, {"ANSWER_WAIT_PRIVATE": "0"}, APPROVE_MAX_PENDING="3")
    for n in range(3):
        held = g.submit("group", "Doubtful %d." % n, key="held-%d" % n, hold="asking for money")
    g.tick()
    check("REFUSED" in str(g.submit("group", "One more.")), "the next draft for the owner is refused")
    check("REFUSED" in str(g.submit(ANN, "We refund you.", hold="asking for money")), "also a doubtful one from a private chat")
    i = g.submit(ANN, "Your coins are safe.")
    g.tick()
    check(g.item(i)["state"] == "published", "an answer that needs no decision still goes out")
    check(g.submit("channel", "Withdrawal paid.", source="exchange-purchase")["state"] == "pending", "and so does a payment announcement")
    n = len(g.items())
    g.submit("group", "Doubtful 2.", key="held-2", hold="asking for money")
    check(len(g.items()) == n and held["key"] == "held-2", "a draft that is in the queue already is not refused, it is there")


def handed_over(tmp):
    """whatever people are called and write arrives at the gate as it is"""
    g = Gate(tmp, {"ANSWER_WAIT_PRIVATE": "0"})
    m = load("pcoin-group-answer")
    m.APPROVE, cmds = sys.executable, []

    def run(cmd, **k):
        cmds.append(cmd[1:])
        if cmd[1] != "submit":
            return types.SimpleNamespace(returncode=0, stdout="", stderr="")
        argv, sys.argv = sys.argv, ["pcoin-approve"] + cmd[1:]
        try:
            res, said = quiet(g.m.main)
        finally:
            sys.argv = argv
        return types.SimpleNamespace(returncode=res if isinstance(res, int) else 1 if res else 0, stdout=said, stderr=str(res))
    m.subprocess = types.SimpleNamespace(run=run)
    for name in ("-h", "-=Max=-", "--dest", "--", "Ann", "\ud83d half an emoji"):
        ok, said = quiet(m.reply, "", ANN + ":%d" % len(cmds), "-1 is fine. --hold on.", dest=ANN, hold=["-x", "y"], asked="%s: hello" % name)
        i = g.items()[-1] if g.items() else {}
        check(ok is True and i.get("text") == "-1 is fine. --hold on." and i.get("hold") == "-x; y"
              and i.get("asked") == ("%s: hello" % name).replace("\ud83d", "?"), "somebody called %r (%s)" % (name, said.strip()[-80:] if ok is not True else "ok"))
    check(["tick", "--at-once"] in cmds, "and the gate is told that this is not its own timer")


def passed_on(tmp):
    """somebody whose question needs a person is told so"""
    g = Gate(tmp)

    def tell(dest):
        return quiet(g.m.cmd_passed_on, types.SimpleNamespace(dest=dest, reply_to=dest + ":5"))
    res, said = tell(ANN)
    check(res == 0 and said.strip() == "told" and len(g.to("70001")) == 1, "the person gets a note")
    text = g.to("70001")[0]["text"]
    check("recovery phrase" in text and "a person has to answer" in text and g.to("70001")[0]["reply_to_message_id"] == "5",
          "that says a person will answer, and warns of thieves")
    check(tell(ANN)[1].strip() != "told" and len(g.to("70001")) == 1, "once an hour at most")
    g.at += 3601
    check(tell(ANN)[1].strip() == "told", "after an hour again")
    for dest in ("group", "channel", "tgdm:%d" % OWNER, "tgdm:-100123", ""):
        before = len(g.sent)
        check(tell(dest)[0] != 0 and len(g.sent) == before, "never to %r" % dest)
    g.fault["sendMessage"] = TimeoutError("no answer")
    check(tell(BEN)[0] == 1 and "told" != tell(BEN)[1].strip(), "a note that may have arrived is not sent twice")


def panel(tmp):
    """the settings from the admin panel"""
    g = Gate(tmp, {"ANSWER_WAIT_PRIVATE": "0", "ANSWER_PER_HOUR": "10"})
    base = {"rev": "r1", "models": ["a", "b"], "mode": "live", "per_hour": 30}
    apply = lambda **more: quiet(g.m._apply_group_answer_controls, {"group_answer_config": dict(base, **more)})
    apply()
    kv = g.m._ga_read_kv(g.conf)
    check(kv["ANSWER_PER_HOUR"] == "30" and kv["ANSWER_WAIT_PRIVATE"] == "0" and "ANSWER_WAIT_GROUP" not in kv,
          "an older panel: what it does not know stays as it is")
    apply(rev="r2", wait_private=30, wait_direct=0, wait_group=600, second_after=12, private_per_user_hour=25, private_cooldown=3)
    kv = g.m._ga_read_kv(g.conf)
    check([kv.get(k) for k in ("ANSWER_WAIT_PRIVATE", "ANSWER_WAIT_DIRECT", "ANSWER_WAIT_GROUP", "ANSWER_SECOND_AFTER",
                               "ANSWER_PRIVATE_PER_USER_HOUR", "ANSWER_PRIVATE_COOLDOWN")] == ["30", "0", "600", "12", "25", "3"],
          "the new settings arrive in the file")
    check(kv["OONA_API_KEY"] == "keep-me", "the key in the same file is untouched")
    for field, bad in (("wait_group", 3601), ("wait_private", -1), ("second_after", 4), ("private_per_user_hour", 0), ("wait_direct", "x")):
        apply(rev="bad-" + field, **{field: bad})
        check(g.m._ga_read_kv(g.conf) == kv and g.m._ga_load_sync()["config_error"], "%s=%r is refused, nothing changes" % (field, bad))


# ---- the answering program -----------------------------------------------------
class Bot:
    """pcoin-group-answer with a spool, a clock that runs when it sleeps, and fake models."""

    def __init__(self, tmp, **conf):
        self.m = m = load("pcoin-group-answer")
        self.at, self.spool, self.queued, self.told, self.acts, self.reports = 1_800_000_000.0, [], [], [], [], []
        self.typing, self.asked, self.facts_read, self.items, self.alarms = [], [], 0, {}, []
        self.answers, self.while_asked = {}, None
        self.conf = dict({"ANSWER_MODE": "live", "TELEGRAM_TOKEN": "made-up", "ANSWER_WAIT_PRIVATE": "0",
                          "ANSWER_MAX_PER_RUN": "20", "ANSWER_USER_COOLDOWN": "0", "ANSWER_PER_USER_HOUR": "6"}, **conf)
        m.DISABLED, m.STATE = os.path.join(tmp, "off"), os.path.join(tmp, "state.json")
        m.PROMPT, m.APPROVE_QUEUE = os.path.join(tmp, "prompt.md"), os.path.join(tmp, "queue.json")
        open(m.PROMPT, "w").close()
        m.conf, m.read_spool = lambda p: self.conf, lambda: [dict(r) for r in self.spool if r["date"] <= self.at]
        m.act = lambda **k: self.acts.append(k)
        m.image_source_row = lambda *a: None
        m.file_reports = lambda cfg, r: self.reports.extend(r)
        m.reply, m.passed_on = self.reply, lambda row: self.told.append(row["chat"]) or True
        m.queued_item = lambda mid: self.items.get(str(mid), {})
        m.ask_model_with_fallback = self.model
        m.Typing = lambda token, chat: self.typing.append(chat) or types.SimpleNamespace(stop=lambda: None)
        m.time = types.SimpleNamespace(time=lambda: self.at, monotonic=lambda: self.at, strftime=time.strftime,
                                       gmtime=time.gmtime, sleep=self.sleep)
        m.subprocess = types.SimpleNamespace(run=self.run_facts)

    def sleep(self, seconds):
        self.at += seconds

    def run_facts(self, cmd, **k):
        if cmd[0].endswith("notify"):
            self.alarms.append((k["env"]["ALERT_KEY"], cmd[2]))
            return types.SimpleNamespace(returncode=0, stderr="", stdout="")
        self.facts_read += "--json" not in cmd
        return types.SimpleNamespace(returncode=0, stderr="", stdout="{}" if "--json" in cmd else "FACTS")

    def model(self, cfg, system, message, author, image=None, place="group"):
        question = message.split("\n\n--- context")[0].replace("\n", " / ")
        self.asked.append((place, question, self.at))
        self.at += 4
        if self.while_asked:
            self.while_asked, hook = None, self.while_asked
            hook()
        for part, out in self.answers.items():
            if part in question:
                if isinstance(out, Exception):
                    raise type(out)(*out.args)      # a new one: a kept one keeps main() and its file lock alive
                return out, "fake"
        return {"answer": "Sure.", "confidence": "high"}, "fake"

    def reply(self, token, mid, text, dest="group", hold=None, direct=False, asked=""):
        self.queued.append((str(mid), dest, bool(hold), direct, self.at, asked))
        self.items[str(mid)] = {"state": "awaiting" if hold else "published", "hold": "; ".join(hold or ()), "wait": 0}
        return True

    def say(self, mid, text, chat=GROUP, who=1, after=0.0, **more):
        private = str(chat).startswith("tgdm:")
        self.spool.append(dict({"chat": chat, "message_id": "%s:%d" % (chat, mid) if private else mid, "date": int(self.at + after),
                                "from": "P%s" % who, "from_id": int(chat[5:]) if private else who, "text": text}, **more))

    def run(self):
        self.began = self.at
        return quiet(self.m.main)[1]


def quick_and_slow(tmp):
    """a private question is answered in seconds, the group is given time to finish"""
    b = Bot(tmp)
    b.say(1, "how do I mine?", chat=ANN)
    b.run()
    place, _, when = b.asked[0]
    check(place == "private" and when - b.began <= 5, "a private question: the model is asked after %.0f s" % (when - b.began))
    check(b.typing == ["70001"], "and the person sees 'typing' meanwhile")
    check(b.queued[0][:4] == (ANN + ":1", ANN, False, False), "the answer goes to that chat")
    a = [x for x in b.acts if x["action"] == "queued-for-approval"][0]
    check(a["where"] == "private" and a["wait"] == 0 and 4 <= a["took"] <= 9, "the log says where, how long and what wait: %s" % a["took"])
    b = Bot(tmp + "/b") if os.makedirs(tmp + "/b") is None else None
    b.say(2, "how do I mine?")
    b.run()
    check(45 <= b.asked[0][2] - b.began <= 47 and not b.typing, "in the group it waits 45 s for the next line")
    b = Bot(tmp + "/c", ANSWER_WAIT_DIRECT="0") if os.makedirs(tmp + "/c") is None else None
    b.say(3, "@PCoinPCNBot how do I mine?")
    b.say(4, "and me?", who=2, reply_to_from="PCoin (@PCoinPCNBot)")
    b.say(5, "I am new here", who=3)
    b.run()
    check([q[3] for q in b.queued] == [True, True, False] and b.asked[1][2] - b.began < 15,
          "whoever asks the bot itself is marked so, and is quick when the owner set it so")


def bursts(tmp):
    """several lines of one person are one question"""
    b = Bot(tmp)
    b.say(1, "hi", chat=ANN)
    b.say(2, "my miner", chat=ANN, after=2)
    b.say(3, "does not start", chat=ANN, after=5)
    b.say(7, "hello all", who=70001)
    b.run()
    check([a[1] for a in b.asked] == ["hi / my miner / does not start", "hello all"],
          "three lines, one question; the group is another conversation (%s)" % [a[1] for a in b.asked])
    check(sum(1 for a in b.acts if a["action"] == "merged") == 2, "the first two are merged")
    os.makedirs(tmp + "/b")
    b = Bot(tmp + "/b")
    for n in range(30):
        b.say(n, "line %d" % n, chat=ANN, after=n * 3)
    b.run()
    check(b.asked[0][2] - b.began <= 21 and len(b.asked) > 2, "somebody who never stops typing is answered all the same")


def goes_on(tmp):
    """a message that comes while the bot is busy is answered in the same run"""
    b = Bot(tmp)
    b.say(1, "first", chat=ANN)
    b.while_asked = lambda: (b.say(2, "second", chat=ANN), b.say(1, "from Ben", chat=BEN))
    b.run()
    check([a[1] for a in b.asked] == ["first", "second", "from Ben"], "all three (%s)" % [a[1] for a in b.asked])
    check(b.facts_read == 1, "the live numbers were read once")
    reads = b.facts_read
    b.run()
    check(b.facts_read == reads and len(b.asked) == 3, "a run without a question reads no numbers and asks no model")
    os.makedirs(tmp + "/b")
    b = Bot(tmp + "/b")
    for n in range(3):
        b.say(n + 1, "group %d" % n, who=n + 1)
    b.while_asked = lambda: b.say(9, "alone with the bot", chat=ANN)
    b.at += 60
    b.run()
    check([a[1] for a in b.asked] == ["group 0", "group 1", "alone with the bot", "group 2"],
          "a private question goes before the rest of the group (%s)" % [a[1] for a in b.asked])


def limits(tmp):
    """limits: a private chat has its own, and nothing is lost or logged twice"""
    b = Bot(tmp, ANSWER_PER_USER_HOUR="2", ANSWER_PRIVATE_PER_USER_HOUR="4")
    for n in range(6):
        b.say(n, "question %d" % n, chat=ANN)
        b.run()
        b.at += 200
    check(len(b.asked) == 4, "four private answers in the hour, the owner's number (%d)" % len(b.asked))
    b.at += 60
    b.run()
    b.run()
    late = [(a["action"], a["message_id"][-1]) for a in b.acts if a["action"] in ("deferred", "superseded")]
    check(late == [("deferred", "4"), ("superseded", "4"), ("deferred", "5")],
          "over the limit only the newest question is kept, and each is noted once (%s)" % late)
    typed = len(b.typing)
    b.run()
    check(len(b.typing) == typed, "nobody sees 'typing' for a question that has to wait")
    b.at += 3600
    b.run()
    check(len(b.asked) == 5 and b.asked[-1][1] == "question 5", "when the hour is over it is answered")
    os.makedirs(tmp + "/b")
    b = Bot(tmp + "/b", ANSWER_PER_USER_HOUR="1")
    b.say(1, "one", who=5)
    b.run()
    b.at += 200
    b.say(2, "two", who=5)
    b.say(3, "someone else", who=6)
    b.run()
    check([a[1] for a in b.asked] == ["one", "someone else"], "one person at the limit does not hold up the others")


def trouble(tmp):
    """what happens when the model fails, or a person has to answer"""
    b = Bot(tmp)
    b.answers = {"broken": RuntimeError("no model answered"), "refund": {"answer": "We refund you.", "confidence": "high"},
                 "bug": {"answer": None, "report": {"kind": "bug", "summary": "x"}}, "leak": {"answer": "See /etc/pcoin/x.conf", "confidence": "high"}}
    b.say(1, "broken", chat=ANN)
    said = b.run()
    check(len(b.asked) == 1 and "model failed" in said, "no answer from any model: asked once in this run, not for ever")
    b.answers.pop("broken")
    b.at += 40
    b.run()
    check(len(b.queued) == 1, "and answered by the next run")
    b.say(2, "I want a refund", chat=ANN)
    b.at += 10
    b.run()
    check(b.queued[-1][2] and b.told == [ANN], "a draft that waits for the owner: the person is told")
    b.say(3, "there is a bug", chat=BEN)
    b.run()
    check(b.told[-1] == BEN and b.reports[-1]["kind"] == "bug", "a report without an answer: the person is told as well")
    b.say(4, "a leak please", chat=BEN)
    n = len(b.queued)
    b.run()
    check(len(b.queued) == n and b.told == [ANN, BEN, BEN], "an answer the guard refuses does not go out, and the person is told")
    b.say(5, "refund me", chat="tgdm:%d" % OWNER)
    b.run()
    check(len(b.told) == 3, "the owner gets no such note")
    b.say(6, "I want a refund", who=9)
    b.run()
    check(len(b.told) == 3, "and nobody in the group")


def two_lines(tmp):
    """a doubtful question in two lines is as doubtful as in one"""
    b = Bot(tmp)
    b.say(1, "I was hacked", chat=ANN)
    b.say(2, "What should I do?", chat=ANN, after=3)
    b.run()
    check(b.queued[0][2] and b.queued[0][5] == "P1: I was hacked / What should I do?", "it waits for the owner, who sees both lines")
    b.at += 60
    b.say(3, "And now?", chat=ANN)
    b.run()
    check(b.queued[1][2] and b.asked[1][1] == "And now?", "also what they write a minute later, although that is a question of its own")
    b.at += 200
    b.say(4, "How do I mine?", chat=ANN)
    b.run()
    check(not b.queued[2][2], "but not for ever")
    os.makedirs(tmp + "/b")
    b = Bot(tmp + "/b")
    for n, text in enumerate(("I was hacked", "yesterday", "in the evening", "at home", "on my PC", "what now?")):
        b.say(n + 1, text, after=40 * n)
    b.at += 200
    b.run()
    check(len(b.asked) == 1 and b.queued[0][2] and b.asked[0][1].startswith("I was hacked / yesterday"),
          "six lines in more than three minutes: still one question, and the first line counts (%s)" % b.asked[0][1])
    os.makedirs(tmp + "/c")
    b = Bot(tmp + "/c", ANSWER_WAIT_DIRECT="0")
    b.say(1, "@PCoinPCNBot")
    b.say(2, "how do I mine?", after=2)
    b.run()
    check(b.queued[0][3] and b.asked[0][2] - b.began < 10, "called by name in the first line counts for the second")


def advert(tmp):
    """an advert in two lines is two messages to take away"""
    b = Bot(tmp)
    b.answers = {"moon": {"spam": True, "answer": None}}
    gone, b.fail = [], True

    def remove(tg, row, author, text, model):
        if b.fail and len(gone) == 1:
            return None
        gone.append((row["message_id"], text))
        return True
    b.m.remove_advert = remove
    b.say(1, "Join my group")
    b.say(2, "to the moon", after=5)
    b.run()
    check(gone == [(1, "Join my group")], "the second report did not get through: that line stays for now")
    b.fail = False
    b.at += 31
    b.run()
    check(gone == [(1, "Join my group"), (2, "to the moon")], "then it goes too, and the first one is not reported twice (%s)" % gone)


def always_fails(tmp):
    """questions no model can answer do not cost everybody else theirs"""
    b = Bot(tmp, ANSWER_MAX_PER_RUN="3")
    b.answers = {"broken": RuntimeError("model returned no text (stop_reason=max_tokens)")}
    for n in range(4):
        b.say(n + 1, "broken %d" % n, who=n + 1)
    b.at += 60
    b.run()
    tries = lambda who: [a[2] for a in b.asked if a[1] == "broken %d" % who]
    b.say(9, "how do I mine?", chat=ANN)
    b.say(10, "is it open source?", who=9)
    b.at += 46
    b.run()
    check(sorted(q[0] for q in b.queued) == ["10", ANN + ":9"], "the others are answered before anything is tried again")
    while b.at < b.spool[0]["date"] + 6 * 3600 + 600:
        b.run()
        b.at += 30
    gaps = [int(y - x) for x, y in zip(tries(0), tries(0)[1:])]
    check(all(len(tries(n)) < 45 for n in range(4)) and gaps[1] >= 60 and gaps[4] >= 480 and max(gaps) < 800,
          "tried again with longer and longer pauses: %d times in six hours, %s ..." % (len(tries(0)), gaps[:6]))
    check(b.alarms and {k for k, _ in b.alarms} == {"answer-bot-fails"} and "What to do" in b.alarms[0][1]
          and "max tokens" in b.alarms[0][1] and "_" not in b.alarms[0][1], "after the third try the owner gets an alarm, one that names a reason")
    check(not b.told, "nobody in the group gets a note")
    os.makedirs(tmp + "/b")
    b = Bot(tmp + "/b")
    b.answers = {"broken": RuntimeError("no")}
    b.say(1, "broken", chat=ANN)
    for _ in range(10):
        b.run()
        b.at += 30
    check(b.told == [ANN], "somebody alone with the bot is told, once, that a person will answer")
    b.answers = {}
    b.at += 600
    b.run()
    b.run()
    check(len(b.queued) == 1 and not b.m.load_state()["failed"], "and gets the answer when the models are back")


def one_answer(tmp):
    """a line that failed is asked together with the next one, not beside it"""
    b = Bot(tmp)
    b.answers = {"no peers": {"answer": "Open the firewall.", "confidence": "high"}, "my miner": RuntimeError("no")}
    b.say(1, "hello")
    b.say(2, "my miner stops", after=2)
    b.while_asked = lambda: b.say(3, "it says no peers")
    b.run()
    check([a[1] for a in b.asked] == ["hello / my miner stops", "hello / my miner stops / it says no peers"] and len(b.queued) == 1,
          "in the same run (%s)" % [a[1] for a in b.asked])
    b.at += 700
    b.run()
    check(len(b.queued) == 1, "and there is no second answer later")
    os.makedirs(tmp + "/b")
    b = Bot(tmp + "/b")
    b.answers = {"first": RuntimeError("no")}
    b.say(1, "first question", chat=ANN)
    b.run()
    b.answers = {}
    b.at += 300
    b.say(2, "hello?", chat=ANN)
    b.run()
    check(b.asked[-1][1] == "first question / hello?" and len(b.queued) == 1, "also five minutes later (%s)" % b.asked[-1][1])


def switched_off(tmp):
    """the off switch works in the middle of a run"""
    b = Bot(tmp)
    for n in range(3):
        b.say(n + 1, "question %d" % n, who=n + 1)
    b.while_asked = lambda: open(b.m.DISABLED, "w").close()
    b.at += 60
    said = b.run()
    check(len(b.asked) == 1 and "switched off" in said, "the question at hand is the last one")
    os.remove(b.m.DISABLED)
    b.run()
    check(len(b.asked) == 3, "the others wait until it is switched on again")


def nothing_lost(tmp):
    """reports the panel did not take, and private messages without an answer"""
    b = Bot(tmp)
    down, tried = [True], []

    def file_reports(cfg, reports):
        tried.append([r["id"] for r in reports])
        return False if down[0] else b.reports.extend(reports)
    b.m.file_reports = file_reports
    b.answers = {"bug": {"answer": None, "report": {"kind": "bug", "summary": "x"}}, "spam?": {"answer": None}}
    b.say(1, "a bug", who=1)
    b.say(2, "another bug", who=2)
    b.at += 60
    b.run()
    check(len(tried) == 2 and len(b.asked) == 2 and not b.reports, "the panel is down: each report is tried once, and no model is asked again")
    b.at += 100
    b.run()
    check(len(tried) == 2, "not again after two minutes")
    b.at += 300
    down[0] = False
    b.run()
    b.run()
    check(sorted(r["id"] for r in b.reports) == ["tg-1", "tg-2"] and len(tried) == 3, "but later, both, once (%s)" % tried)
    b.say(3, "spam?", chat=ANN)
    b.run()
    check([a["reason"] for a in b.acts if a["action"] == "no-answer"] == ["the model gave neither an answer nor a report"],
          "a private message the model leaves without an answer is in the log")
    b.say(4, "", chat=BEN, described="a voice message")
    b.say(5, "", chat="tgdm:70003", described="[a message this watcher does not render]")
    b.say(6, "", who=7, described="a voice message")
    b.at += 60
    b.run()
    check(b.asked[-1][:2] == ("private", "(a voice message, with nothing written)") and [q[1] for q in b.queued] == [BEN],
          "a voice message in a private chat gets an answer, one in the group does not")
    check(b.acts[-1]["action"] == "no-answer" or any(a.get("reason") == "nothing in it that can be read" for a in b.acts),
          "what cannot be read at all is in the log")


def race(tmp):
    """the models are asked as a race"""
    m = load("pcoin-group-answer")
    m.SECOND_AFTER, m.MODEL_SECONDS = 0.25, 3
    m.models_for = lambda cfg: ["one", "two", "three"]
    ok, asked = {"answer": "Fine.", "confidence": "high"}, []

    def models(**how):
        del asked[:]
        begin = time.monotonic()

        def ask(cfg, system, message, author, model, image=None, place="group"):
            asked.append((model, time.monotonic() - begin))
            wait, out = how[model]
            time.sleep(wait)
            if isinstance(out, Exception):
                raise out
            return out
        m.ask_model = ask
        try:
            out, said = quiet(m.ask_model_with_fallback, {}, "", "", "")
        except Exception as e:
            out = e
        return out, time.monotonic() - begin

    res, took = models(one=(0, ok), two=(0, ok), three=(0, ok))
    check(res[1] == "one" and len(asked) == 1, "a quick first model: nobody else is asked")
    res, took = models(one=(1.5, ok), two=(0.1, ok), three=(0, ok))
    check(res[1] == "two" and took < 1.2, "a slow one gets company, and the first good answer wins (%.1f s)" % took)
    res, took = models(one=(0, RuntimeError("full")), two=(0, ok), three=(0, ok))
    check(res[1] == "two" and took < 0.2, "one that fails is replaced at once")
    leak = {"answer": "Look at /etc/pcoin/alert.conf", "confidence": "high"}
    res, took = models(one=(0, leak), two=(0, ok), three=(0, ok))
    check(res[1] == "two", "an answer that must not go out is no answer: the next model is asked")
    res, took = models(one=(0, leak), two=(0, RuntimeError("full")), three=(0, leak))
    check(res[0] == leak and res[1] == "one", "if there is nothing better it is returned, and the caller holds it")
    res, took = models(one=(0, {"answer": None}), two=(0, ok), three=(0, ok))
    check(res[1] == "one" and res[0]["answer"] is None, "'nothing to answer' is a good answer")
    res, took = models(one=(0, RuntimeError("a")), two=(0, RuntimeError("b")), three=(0, RuntimeError("c")))
    check(isinstance(res, RuntimeError) and str(res) == "c" and len(asked) == 3, "all of them failed: an error, and each was asked once")
    m.MODEL_SECONDS = 0.6
    res, took = models(one=(2, ok), two=(2, ok), three=(2, ok))
    check(isinstance(res, RuntimeError) and took < 1.2, "nobody answers in time: it ends (%.1f s)" % took)


def told_where(tmp):
    """the model knows where the question was asked, and what was said before"""
    m = load("pcoin-group-answer")
    seen = []

    def urlopen(req, timeout=None):
        seen.append(json.loads(req.data)["messages"][0]["content"][-1]["text"])
        return io.BytesIO(json.dumps({"content": [{"type": "text", "text": '{"answer": null}'}]}).encode())
    real, m.urllib.request.urlopen = m.urllib.request.urlopen, urlopen
    try:
        for place in ("group", "discord", "private"):
            m.ask_model({"OONA_API_KEY": "made-up"}, "", "hi", "Ann", "x", place=place)
    finally:
        m.urllib.request.urlopen = real
    check("Telegram group" in seen[0] and "Discord" in seen[1] and "PRIVATE" in seen[2] and "ALWAYS answer" in seen[2], "three places, three introductions")
    m.APPROVE_QUEUE = os.path.join(tmp, "queue.json")
    long = "word " * 100
    with open(m.APPROVE_QUEUE, "w", encoding="utf-8") as fh:
        json.dump({"items": [{"dest": ANN, "state": "published", "published_at": 1000 + n, "text": "answer %d %s" % (n, long),
                              "deleted_at": 1 if n == 2 else None} for n in range(4)]}, fh)
    thread = m.recent_thread({"chat": ANN, "message_id": ANN + ":9", "date": 1100}, spool=[])
    check(len(thread) == 3 and all(len(x) > 450 for x in thread), "in a private chat it remembers whole answers, not one that was deleted")
    items = [{"dest": ANN, "state": "published", "published_at": 1105, "reply_to": ANN + ":8", "text": "Use the Windows app."},
             {"dest": ANN, "state": "awaiting", "created": 1106, "reply_to": ANN + ":7", "hold": "money", "text": "We refund you."}]
    with open(m.APPROVE_QUEUE, "w", encoding="utf-8") as fh:
        json.dump({"items": items}, fh)
    thread = m.recent_thread({"chat": ANN, "message_id": ANN + ":9", "date": 1100}, spool=[])
    check("Use the Windows app." in thread[0], "also the answer it gave while this question was already on its way")
    check(len(thread) == 2 and "waits for a person" in thread[1] and "refund" not in thread[1], "a draft that waits for the owner is mentioned, without its words")
    covered = {ANN + ":8": (1050, 1060)}
    rows = {ANN + ":8": {"chat": ANN, "message_id": ANN + ":8", "from_id": 70001, "date": 1040}}
    ask = lambda chat: m.already_answered_by("55", 70001, 1000, covered, rows, lookup=lambda mid: None, chat=chat)
    check(ask(ANN) and ask(GROUP) is None, "an answer in a private chat does not answer what the same person asks in the group")
    looked = []
    m.subprocess = types.SimpleNamespace(run=lambda cmd, **k: looked.append(cmd) or types.SimpleNamespace(stdout="FOUND: paid.", returncode=0))
    said = m.with_context({"chat": ANN, "message_id": ANN + ":9", "date": 1}, "where is it?\n%s, sent today" % ("ab12" * 16))
    check(looked == [["/usr/local/bin/pcoin-facts", "--txid", "ab12" * 16]] and "FOUND: paid." in said, "a transaction id in a question is looked up")


# ---- the numbers and the report ---------------------------------------------------
def facts(tmp):
    """the live numbers are read side by side"""
    m = load("pcoin-facts")
    lock, now, most = threading.Lock(), [0], [0]

    def slow(res):
        with lock:
            now[0] += 1
            most[0] = max(most[0], now[0])
        time.sleep(0.1)
        with lock:
            now[0] -= 1
        return res
    m.get = lambda url: slow((None, "down") if "pool2" in url else ({"url": url}, None))
    m.get_text, m.get_once = lambda url: slow(("New wrap requests are paused", None)), lambda url: slow({"index": {}})
    t = time.monotonic()
    c = m.collect()
    took = time.monotonic() - t
    check(took < 1.0 and most[0] > 8, "%d questions at the same time, %.1f s" % (most[0], took))
    check(set(c["unreadable"]) == {"pool2"} and set(c["data"]) == set(m.SOURCES) - {"pool2"} | {"price_detail"},
          "one source that is down is named, the others are there")
    check(c["text"]["wrapdesk"] == {"intake": "paused"}, "pages are read too")
    m.get_text = lambda url: 1 / 0
    check(m.collect(c)["text"] == c["text"], "a page read a minute ago is not read again")
    m.get = lambda url: ({"found": True, "amount": "5", "asset": "PCN", "network": "PCN", "status": "paid", "requestedAt": 1798000000,
                          "paidAt": 1798000500, "verifyDetail": "verified at 1798000600: PCN, 3 confirmations: exact"}, None)
    said = m.txid_line("ab12" * 16)
    check("WITHDRAWAL FOUND: 5 PCN" in said and "verified at 2026-12-23 " in said and "17980" not in said, "a withdrawal is told with times people can read")


def report(tmp):
    """what the admin page is told about the speed"""
    m = load("pcoin-ai-report")
    q, s = os.path.join(tmp, "q.json"), os.path.join(tmp, "s.jsonl")
    t = int(time.time()) - 5000
    items = [{"source": "pcoin-group-answer", "key": "answer-%d" % n, "dest": "group", "created": t + 10 * n, "state": "published",
              "published_at": t + 100 * n} for n in range(1, 11)]
    items += [{"source": "pcoin-group-answer", "key": "answer-tgdm:7:1", "dest": "tgdm:7", "created": t + 8, "state": "cancelled"},
              {"source": "pcoin-group-answer", "key": "answer-old", "dest": "group", "created": 50, "state": "published", "published_at": 60},
              {"source": "pcoin-announce", "key": "answer-1", "dest": "channel", "created": t, "state": "published", "published_at": t}]
    with open(q, "w", encoding="utf-8") as fh:
        json.dump({"items": items}, fh)
    with open(s, "w", encoding="utf-8") as fh:
        for mid in list(range(1, 11)) + ["tgdm:7:1"]:
            fh.write(json.dumps({"message_id": mid, "date": t}) + "\n")
        fh.write('broken\n{"message_id": "old", "date": 40}\n')
    r = m.speed(q, s)
    check(r["group"] == {"n": 10, "draft_p50": 60, "draft_p90": 100, "answer_p50": 600, "answer_p90": 1000}, "the group: %s" % r["group"])
    check(r["private"] == {"n": 1, "draft_p50": 8, "draft_p90": 8, "answer_p50": None, "answer_p90": None} and r["all"]["n"] == 11,
          "a draft that never went out has no answer time, not a zero")
    check(m.speed(os.path.join(tmp, "none"), s) is None, "an unreadable queue is 'unknown'")


PARTS = (waits, at_once, not_at_once, two_minutes, delete, too_late, outage, full_queue, handed_over, passed_on, panel,
         quick_and_slow, bursts, two_lines, advert, goes_on, limits, trouble, always_fails, one_answer, switched_off, nothing_lost,
         race, told_where, facts, report)

if __name__ == "__main__":
    print("files under test: %s" % SRC)
    for part in PARTS:
        scenario(part)
    print("\n%s" % ("ALL PASSED" if not FAILS else "%d FAILED:\n  %s" % (len(FAILS), "\n  ".join(FAILS))))
    sys.exit(1 if FAILS else 0)
