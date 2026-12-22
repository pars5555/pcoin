#!/usr/bin/env python3
"""A public message goes out once, or the owner is asked. Never twice by itself.

    python test_approve_publish.py

pcoin-approve used to write its queue once, at the end of a tick. A tick that was
killed after a post had gone out, or that found the disk full, forgot the post,
and the next minute posted it again; and a post whose answer timed out was sent
up to twenty times. These checks run the real sending code against a fake
network: every request that ARRIVES is counted, whatever happens to the answer.

NOTHING HERE CAN SEND ANYTHING: urlopen is replaced before the first call, the
queue is in a temp directory, and tokens, chats and owner are made up. Works on
Windows (the file lock is stubbed there; on Linux it is the real one).

SEEDMON_DIR=<dir> runs the same checks against the scripts in that directory.
"""
import http.client
import importlib.machinery
import importlib.util
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import traceback
import types
import urllib.error
import urllib.parse
from contextlib import redirect_stderr, redirect_stdout

for _s in (sys.stdout, sys.stderr):
    _s.reconfigure(encoding="utf-8", errors="replace")     # a Windows console cannot print the emoji in the texts

try:
    import fcntl                                             # noqa: F401
except ImportError:                                          # Windows
    sys.modules["fcntl"] = types.SimpleNamespace(
        LOCK_EX=2, LOCK_NB=4, LOCK_UN=8, flock=lambda fd, op: None)

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.abspath(os.environ.get("SEEDMON_DIR") or HERE)
FAILS = []
TOKEN = "1111:made-up-token"
HOOK = "https://discord.com/api/webhooks/1/made-up"
OWNER = 4242


def check(cond, what):
    print("  %s %s" % ("ok  " if cond else "FAIL", what))
    if not cond:
        FAILS.append(what)


def scenario(fn):
    """One scenario that blows up is one failure, not the end of the file."""
    print(fn.__doc__.strip().split("\n")[0])
    tmp = tempfile.mkdtemp(prefix="approvepublish-")
    try:
        fn(tmp)
    except Exception as e:
        traceback.print_exc()
        check(False, "%s: no crash (%s: %s)" % (fn.__name__, type(e).__name__, e))
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def load(name):
    path = os.path.join(SRC, name)
    loader = importlib.machinery.SourceFileLoader(
        name.replace("-", "_").replace(".", "_") + "_under_test", path)
    mod = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
    loader.exec_module(mod)
    return mod


class Killed(BaseException):
    """The unit's time limit, or a reboot: nothing after this line runs."""


class Answer(io.BytesIO):
    status = 200


class Net:
    """Stands in for urlopen. `arrived` holds every request the service got.

    `next_[where]` is a list of what the next requests to `where` meet. An
    exception is raised AFTER the request is recorded; one wrapped in lost() is
    raised without it, the way urllib reports a connection that never came up.
    """

    def __init__(self):
        self.arrived, self.next_, self.at_send = [], {}, None

    def __call__(self, req, timeout=None):
        url = req.full_url
        if "api.telegram.org" in url:
            method = url.rsplit("/", 1)[-1]
            p = {k: v[0] for k, v in urllib.parse.parse_qs((req.data or b"").decode()).items()}
            where = "%s:%s" % (method, p.get("chat_id"))
            ok = {"ok": True, "result": {"message_id": 1000 + len(self.arrived), "type": "private"}}
        else:
            method, p = "discord", json.loads((req.data or b"{}").decode())
            where, ok = "discord", {"id": "9%03d" % len(self.arrived)}
        if self.at_send:
            self.at_send(where)
        todo = self.next_.get(where) or []
        act = todo.pop(0) if todo else ok
        if isinstance(act, tuple):                      # lost(): never got there
            raise act[0]
        self.arrived.append((where, p))
        if isinstance(act, BaseException):
            raise act
        return Answer(act if isinstance(act, bytes) else json.dumps(act).encode())

    def posts(self, where):
        return len([1 for w, _ in self.arrived if w == where])

    def dms(self, needle):
        return [p for w, p in self.arrived
                if w == "sendMessage:%d" % OWNER and needle in p.get("text", "")]


def lost(exc):
    return (exc,)


def http_error(code):
    return urllib.error.HTTPError("https://x/bot%s/y" % TOKEN, code, "said %d" % code, {},
                                  io.BytesIO(b'{"ok":false}'))


GROUP = "sendMessage:-100777"
CHANNEL = "sendMessage:-100888"


def gate(tmp):
    """A fresh gate with its own queue, made-up destinations and a fake network."""
    ap = load("pcoin-approve")
    ap.QUEUE = os.path.join(tmp, "queue", "queue.json")
    os.makedirs(os.path.dirname(ap.QUEUE))
    ap.CONF = os.path.join(tmp, "alert.conf")
    ap.DISCORD_CONF = os.path.join(tmp, "discord.conf")
    with open(ap.CONF, "w") as fh:
        fh.write("TELEGRAM_TOKEN=%s\n" % TOKEN)
    with open(ap.DISCORD_CONF, "w") as fh:
        fh.write("HOOK=%s\n" % HOOK)
    ap.OWNER = OWNER
    ap.DESTS = {
        "group": {"chat": "-100777", "label": "the test group"},
        "channel": {"chat": "-100888", "discord": "webhook:HOOK", "label": "test channel + Discord"},
    }
    ap.ops = []
    ap.notify_ops = lambda subject, body: ap.ops.append(subject)
    net = Net()
    ap.urllib.request.urlopen = net
    return ap, net


def quiet(fn, *a):
    out = io.StringIO()
    with redirect_stdout(out), redirect_stderr(out):
        fn(*a)
    return out.getvalue()


def submit(ap, dest="group", text="Hello there.", key="k1", source="pcoin-payout-announce"):
    """`pcoin-payout-announce` is one of the sources that publish without a review."""
    return quiet(ap.cmd_submit, types.SimpleNamespace(
        dest=dest, text=text, caption="", photo=None, key=key, reply_to="", source=source,
        markdown=False, hold=""))


def tick(ap, times=1):
    out = ""
    for _ in range(times):
        try:
            out += quiet(ap.cmd_tick, None)
        except (Killed, SystemExit, OSError) as e:
            out += "TICK ENDED BY %s" % type(e).__name__
    return out


def items(ap):
    with open(ap.QUEUE, encoding="utf-8") as fh:
        return json.load(fh)["items"]


def decide(ap, decision):
    return quiet(ap.cmd_decide, types.SimpleNamespace(
        id=items(ap)[0]["id"], decision=decision, by=str(OWNER), no_prompt=True))


# ── a post whose answer never came ─────────────────────────────────────────
def timeout_after_delivery(tmp):
    """The post arrives and the answer times out: one post, one question"""
    ap, net = gate(tmp)
    submit(ap)
    net.next_[GROUP] = [TimeoutError("The read operation timed out") for _ in range(9)]
    tick(ap, 5)
    check(net.posts(GROUP) == 1, "one post in five ticks (%d)" % net.posts(GROUP))
    i = items(ap)[0]
    check(i["state"] == "awaiting", "it waits for the owner (state %s)" % i["state"])
    asked = net.dms("MAY ALREADY BE PUBLIC")
    check(len(asked) == 1, "he is asked exactly once (%d)" % len(asked))
    if asked:
        data = [b["callback_data"] for row in json.loads(asked[0]["reply_markup"])["inline_keyboard"]
                for b in row]
        check(data == ["pa:%s:c" % i["id"], "pa:%s:x" % i["id"]],
              "with the buttons the poller already understands (%s)" % data)
        check("Hello there." in asked[0]["text"] and "the test group" in asked[0]["text"],
              "and he can see which post it is and where to look")
    check("ALREADY BE PUBLIC" in (i.get("error") or ""), "the admin panel shows the same warning")
    check(TOKEN not in json.dumps(items(ap)), "the bot token is not in the queue")


def his_answer(tmp):
    """'It is there' closes it for good; 'send it again' sends it exactly once more"""
    ap, net = gate(tmp)
    submit(ap)
    net.next_[GROUP] = [TimeoutError("timed out")]
    tick(ap, 2)
    decide(ap, "cancel")
    tick(ap, 3)
    i = items(ap)[0]
    check(net.posts(GROUP) == 1, "closed: nothing more is sent (%d posts)" % net.posts(GROUP))
    check(i["state"] == "published" and i.get("published_tg_at"),
          "recorded as published, so the answer bot knows it was said (%s)" % i["state"])
    out = submit(ap)
    tick(ap, 2)
    check("already queued" in out and net.posts(GROUP) == 1,
          "and the same key cannot be queued for a second post")

    ap, net = gate(os.path.join(tmp, "again"))
    submit(ap)
    net.next_[GROUP] = [TimeoutError("timed out")]
    tick(ap, 2)
    decide(ap, "confirm")
    tick(ap, 3)
    check(net.posts(GROUP) == 2 and items(ap)[0]["state"] == "published",
          "'send it again' posts once more and is done (%d posts)" % net.posts(GROUP))


def nothing_moves_it(tmp):
    """Neither the ten-minute timeout nor the automatic sources send it again"""
    ap, net = gate(tmp)
    submit(ap)
    net.next_[GROUP] = [http.client.RemoteDisconnected("closed without a response")]
    tick(ap)
    d = ap.load()
    d["items"][0]["dm_at"] = d["items"][0]["created"] = ap.now() - 30 * 3600
    ap.save(d)
    tick(ap, 4)
    check(net.posts(GROUP) == 1, "30 hours later there is still one post (%d)" % net.posts(GROUP))
    check(not net.dms("STILL WAITING"), "and no six-hourly reminders: he was told once")
    d = ap.load()
    d["items"][0]["created"] = ap.now() - 60 * 3600
    ap.save(d)
    tick(ap)
    i = items(ap)[0]
    check(i["state"] == "expired" and "public" in i["error"],
          "expired after two days, and it says it may be public (%s)" % i["error"])
    check("already queued" in submit(ap), "an expired item that may be public keeps its key")


def asked_until_told(tmp):
    """A question that could not be delivered is asked again until it is"""
    ap, net = gate(tmp)
    submit(ap)
    net.next_[GROUP] = [TimeoutError("timed out")]
    net.next_["sendMessage:%d" % OWNER] = [lost(urllib.error.URLError("no route")),
                                           lost(urllib.error.URLError("no route"))]
    tick(ap, 6)
    check(len(net.dms("MAY ALREADY BE PUBLIC")) == 1, "delivered on the third try, then no more")
    check(net.posts(GROUP) == 1, "and still one post")


# ── a tick that is stopped ─────────────────────────────────────────────────
def killed_after_the_post(tmp):
    """The tick is killed right after the post went out: the next tick does not repeat it"""
    ap, net = gate(tmp)
    submit(ap)
    seen = []
    net.at_send = lambda where: where == GROUP and seen.append(items(ap)[0].get("sending"))
    net.next_[GROUP] = [Killed()]
    out = tick(ap)
    check("Killed" in out, "the tick really was cut off")
    check(bool(seen and seen[0] and seen[0].get("side") == "tg"),
          "the queue on disk said `sending` before the request left (%s)" % seen)
    net.at_send = None
    tick(ap, 4)
    check(net.posts(GROUP) == 1, "still one post after four more ticks (%d)" % net.posts(GROUP))
    check(len(net.dms("MAY ALREADY BE PUBLIC")) == 1, "the owner is asked once")


def killed_after_a_finished_post(tmp):
    """A post that is known to be out stays known when the same tick is killed later"""
    ap, net = gate(tmp)
    submit(ap, text="First.", key="k1")
    net.next_[GROUP] = [TimeoutError("timed out")]
    net.next_["sendMessage:%d" % OWNER] = [lost(urllib.error.URLError("no route")), Killed()]
    tick(ap)                            # First.: no answer, and the question about it is lost too
    submit(ap, text="Second.", key="k2")
    out = tick(ap)                      # Second. goes out; the tick dies asking about First.
    check("Killed" in out and net.posts(GROUP) == 2, "the tick was cut off after the second post")
    tick(ap, 4)
    check(net.posts(GROUP) == 2, "one post each (%d)" % net.posts(GROUP))
    second = items(ap)[1]
    check(second["state"] == "published" and not second.get("maybe_sent"),
          "the second is recorded as published (%s)" % second["state"])
    check(not [p for p in net.dms("MAY ALREADY BE PUBLIC") if "Second." in p["text"]],
          "and nobody is asked about a post whose answer had arrived")


def killed_between_two_questions(tmp):
    """The tick dies on the second draft to review: the first is not put to him again"""
    ap, net = gate(tmp)
    submit(ap, text="First.", key="k1", source="answer-bot")
    submit(ap, text="Second.", key="k2", source="answer-bot")
    net.next_["sendMessage:%d" % OWNER] = [{"ok": True, "result": {"message_id": 7}}, Killed()]
    out = tick(ap)
    check("Killed" in out, "the tick really was cut off")
    tick(ap, 3)
    check(len(net.dms("First.")) == 1, "one question about the first (%d)" % len(net.dms("First.")))
    check([i["state"] for i in items(ap)] == ["awaiting", "awaiting"], "both wait for his answer")
    check(net.posts(GROUP) == 0, "and nothing was posted")


def killed_between_the_sides(tmp):
    """Telegram had it, the tick died on Discord: Telegram is not posted again"""
    ap, net = gate(tmp)
    submit(ap, dest="channel")
    net.next_["discord"] = [Killed()]
    tick(ap)
    tick(ap, 4)
    check(net.posts(CHANNEL) == 1, "one Telegram post (%d)" % net.posts(CHANNEL))
    check(net.posts("discord") == 1, "Discord got it once and is not sent it again (%d)"
          % net.posts("discord"))
    asked = net.dms("MAY ALREADY BE PUBLIC")
    check(len(asked) == 1 and "Telegram: posted" in asked[0]["text"]
          and "Discord: sent, but no answer" in asked[0]["text"],
          "he is told what is known about each platform")
    decide(ap, "cancel")
    tick(ap, 2)
    check((net.posts(CHANNEL), net.posts("discord")) == (1, 1) and items(ap)[0]["state"] == "published",
          "'it is there' closes it with one post on each")


def killed_on_the_first_side(tmp):
    """The tick died on Telegram: Discord still gets its copy, Telegram is asked about"""
    ap, net = gate(tmp)
    submit(ap, dest="channel")
    net.next_[CHANNEL] = [Killed()]
    tick(ap)
    tick(ap, 4)
    check((net.posts(CHANNEL), net.posts("discord")) == (1, 1),
          "one post on each platform (%d, %d)" % (net.posts(CHANNEL), net.posts("discord")))
    check(len(net.dms("MAY ALREADY BE PUBLIC")) == 1, "one question")


def other_side_down_then_closed(tmp):
    """'It is there' for one platform does not lose the copy the other never got"""
    ap, net = gate(tmp)
    submit(ap, dest="channel")
    net.next_[CHANNEL] = [TimeoutError("timed out")]
    net.next_["discord"] = [http_error(500)]
    tick(ap, 3)
    check((net.posts(CHANNEL), len(net.dms("MAY ALREADY BE PUBLIC"))) == (1, 1),
          "Telegram once, one question")
    decide(ap, "cancel")
    tick(ap, 3)
    i = items(ap)[0]
    check(net.posts(CHANNEL) == 1 and i.get("published_dc_at") and i["state"] == "published",
          "Telegram still once, and Discord has it now")


def disk_full(tmp):
    """A queue that cannot be written stops the post, instead of repeating it every minute"""
    ap, net = gate(tmp)
    submit(ap)
    real = ap.save

    def full(d):
        raise OSError(28, "No space left on device")
    ap.save = full
    out = tick(ap, 4)
    check(net.posts(GROUP) == 0, "nothing goes out while nothing can be written down (%d posts)"
          % net.posts(GROUP))
    check("OSError" in out, "and the tick fails out loud, so OnFailure= pages")
    ap.save = real
    tick(ap, 2)
    check(net.posts(GROUP) == 1 and items(ap)[0]["state"] == "published",
          "posted once when the disk has room again")


def tick_budget(tmp):
    """A tick that is already late starts no new post"""
    ap, net = gate(tmp)
    submit(ap)
    ap.TICK_SEND_SECONDS = -1
    out = tick(ap)
    check(net.posts(GROUP) == 0 and "wait for the next one" in out, "left for the next tick")
    ap.TICK_SEND_SECONDS = 40
    tick(ap)
    check(net.posts(GROUP) == 1, "which posts it")


# ── what is NOT a maybe ────────────────────────────────────────────────────
def definite_failures(tmp):
    """A post that certainly did not go out is still retried by itself"""
    for name, act in (("HTTP 400", http_error(400)), ("HTTP 429", http_error(429)),
                      ("no connection", lost(urllib.error.URLError("refused")))):
        ap, net = gate(os.path.join(tmp, name.replace(" ", "")))
        submit(ap)
        net.next_[GROUP] = [act]
        tick(ap)
        check(items(ap)[0]["state"] == "confirmed" and not net.dms("MAY ALREADY"),
              "%s: retried without a question" % name)
        tick(ap)
        check(items(ap)[0]["state"] == "published", "%s: posted on the next tick" % name)

    for name, act in (("HTTP 504", http_error(504)), ("an answer that is not JSON", b"<html>"),
                      ("connection reset", ConnectionResetError(104, "reset"))):
        ap, net = gate(os.path.join(tmp, "m" + name.replace(" ", "")))
        submit(ap)
        net.next_[GROUP] = [act]
        tick(ap, 3)
        check(net.posts(GROUP) == 1 and items(ap)[0]["state"] == "awaiting",
              "%s: may have been posted, so he is asked" % name)

    ap, net = gate(os.path.join(tmp, "dc"))
    submit(ap, dest="channel")
    net.next_["discord"] = [b"{}"]
    tick(ap, 3)
    check(net.posts("discord") == 1 and items(ap)[0]["state"] == "awaiting",
          "Discord said yes without a message id: not sent again (%d)" % net.posts("discord"))


def private_chat_check(tmp):
    """A timeout while only ASKING about a private chat is not a post that may be out"""
    ap, net = gate(tmp)
    submit(ap, dest="tgdm:123456789")
    net.next_["getChat:123456789"] = [TimeoutError("timed out")]
    tick(ap)
    check(items(ap)[0]["state"] == "confirmed" and net.posts("sendMessage:123456789") == 0,
          "nothing was posted and nobody is asked")
    tick(ap)
    check(net.posts("sendMessage:123456789") == 1 and items(ap)[0]["state"] == "published",
          "the next tick posts it once")


def gave_up_wording(tmp):
    """Twenty certain failures still end as `failed`, and a new submission is allowed"""
    ap, net = gate(tmp)
    submit(ap)
    net.next_[GROUP] = [http_error(400) for _ in range(ap.MAX_PUBLISH_ATTEMPTS)]
    tick(ap, ap.MAX_PUBLISH_ATTEMPTS)
    check(items(ap)[0]["state"] == "failed" and ap.ops == ["approval gate gave up on an item"],
          "given up once, with one alert")
    check("already queued" not in submit(ap), "a post that never went out can be queued again")


# ── the rest of the way in ─────────────────────────────────────────────────
def payout_announce(tmp):
    """pcoin-payout-announce starts the gate's unit and never runs a tick itself"""
    for how in ("fine", "timeout", "missing"):
        os.environ["PAYOUT_ANNOUNCE_STATE"] = os.path.join(tmp, how, "state.json")
        pa = load("pcoin-payout-announce.py")
        os.makedirs(os.path.join(tmp, how))
        with open(pa.STATE, "w") as fh:
            json.dump({"announced": ["1"], "started": True}, fh)
        ran = []

        def run(cmd, **kw):
            ran.append(cmd)
            if cmd[1] != "submit" and how == "timeout":
                raise subprocess.TimeoutExpired(cmd, 15)
            if cmd[1] != "submit" and how == "missing":
                raise FileNotFoundError(cmd[0])
            return types.SimpleNamespace(returncode=0, stdout="abc", stderr="")
        pa.subprocess = types.SimpleNamespace(run=run, SubprocessError=subprocess.SubprocessError,
                                              TimeoutExpired=subprocess.TimeoutExpired)
        pa.read_feed = lambda: {"payouts": [{"id": 2, "asset": "USD", "sent": "5.00", "network": "BEP20",
                                             "txid": "0x00", "waitedSeconds": 60}], "total": {}}
        try:
            quiet(pa.main)
            crashed = None
        except Exception as e:
            crashed = type(e).__name__
        check(not crashed, "%s: finishes (%s)" % (how, crashed))
        check([c[:2] for c in ran if c[1] != "submit"] == [["systemctl", "start"]]
              and ran[-1][-1] == "pcoin-approve.service" and "--no-block" in ran[-1],
              "%s: it starts the unit without waiting for it (%s)" % (how, ran[-1][:2]))
        with open(pa.STATE) as fh:
            check(json.load(fh)["announced"] == ["1", "2"], "%s: the payout is recorded as queued" % how)


def built_in_selftest(tmp):
    """`pcoin-approve selftest` passes and covers the new case"""
    ap, net = gate(tmp)
    ap.DESTS["selftest"] = {"chat": str(OWNER), "label": "self-test"}
    out = io.StringIO()
    with redirect_stdout(out):
        rc = ap.cmd_selftest(None)
    check(rc == 0 and "selftest PASSED" in out.getvalue(), "PASSED")
    check("10. a post that was never answered" in out.getvalue(), "with the unanswered post in it")
    check(not net.arrived, "without one request")


for fn in (timeout_after_delivery, his_answer, nothing_moves_it, asked_until_told,
           killed_after_the_post, killed_after_a_finished_post, killed_between_two_questions,
           killed_between_the_sides, killed_on_the_first_side,
           other_side_down_then_closed, disk_full, tick_budget, definite_failures,
           private_chat_check, gave_up_wording, payout_announce, built_in_selftest):
    scenario(fn)
print()
print("%d FAILED" % len(FAILS) if FAILS else "ALL PASSED")
sys.exit(1 if FAILS else 0)
