#!/usr/bin/env python3
"""pcoin-github-watch: is everything strangers write on our GitHub page said, once, and nothing else?

    python test_github_watch.py

GitHub is a server on 127.0.0.1 that this test makes up. Nothing is sent anywhere, and nobody
outside is asked. Works on Windows too.
"""
import http.server
import json
import os
import re
import sys
import tempfile
import threading
import time
import types
import urllib.parse

from test_alert_delivery import FAILS, Notifier, check, load, run_main

PAGE = "https://github.com/pars5555/pcoin/"
MINUTE, HOUR = 60, 3600


class GitHub:
    """The repository as api.github.com shows it: issues newest first, the forum oldest first, whatever is asked for."""

    def __init__(self):
        self.asked, self.headers = [], []
        self.empty()
        world = self

        class H(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                world.asked.append(self.path)
                world.headers.append(dict(self.headers))
                code, body, more = world.serve(self.path)
                self.send_response(code)
                for k, v in more.items():
                    self.send_header(k, v)
                self.end_headers()
                self.wfile.write(body if isinstance(body, bytes) else json.dumps(body).encode())

            def log_message(self, *a):
                pass

        s = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=s.serve_forever, daemon=True).start()
        self.base = "http://127.0.0.1:%d" % s.server_address[1]

    def empty(self):
        self.issues, self.comments, self.code, self.posts, self.answers, self.broken = [], [], [], [], {}, {}

    def serve(self, url):
        path, _, query = url.partition("?")
        path = path.replace("/repos/pars5555/pcoin/", "")
        q = dict(urllib.parse.parse_qsl(query))
        for part, answer in self.broken.items():
            if path.startswith(part):
                return answer
        size = int(q["per_page"])
        assert size <= 100, "GitHub gives at most 100"
        if path.startswith("discussions"):
            got = self.posts if path == "discussions" else self.answers.get(int(path.split("/")[1]), [])
        else:
            assert q["sort"] == "created" and q["direction"] == "desc"
            got = {"issues": self.issues, "issues/comments": self.comments, "pulls/comments": self.code}[path][::-1]
            assert path != "issues" or q["state"] == "all", "closed ones count too"
        start = (int(q.get("page", 1)) - 1) * size
        return 200, got[start:start + size], {}

    # What people do. Each returns the address of what was written.
    def thing(self, tail, who, text, **kw):
        return {"id": 1, "created_at": stamp(), "updated_at": stamp(), "user": who and {"login": who}, "body": text,
                "html_url": PAGE + tail, **kw}

    def issue(self, n, who, title="A question", text="Hello", pull=False):
        self.issues.append(self.thing("%s/%d" % ("pull" if pull else "issues", n), who, text, number=n, title=title,
                                      **({"pull_request": {}} if pull else {})))
        return self.issues[-1]["html_url"]

    def comment(self, n, c, who, text="An answer", pull=False):
        self.comments.append(self.thing("%s/%d#issuecomment-%d" % ("pull" if pull else "issues", n, c), who, text))
        return self.comments[-1]["html_url"]

    def on_code(self, n, c, who, text="This line is wrong"):
        self.code.append(self.thing("pull/%d#discussion_r%d" % (n, c), who, text))
        return PAGE + "pull/%d" % n

    def post(self, n, who, title="An idea", text="What about this?"):
        self.posts.append(self.thing("discussions/%d" % n, who, text, number=n, title=title, comments=0))
        return self.posts[-1]["html_url"]

    def answer(self, n, c, who, text="Yes"):
        p = next(p for p in self.posts if p["number"] == n)
        p.update(updated_at=stamp(), comments=p["comments"] + 1)
        self.answers.setdefault(n, []).append(self.thing("discussions/%d#discussioncomment-%d" % (n, c), who, text))
        return self.answers[n][-1]["html_url"]


class Picky(Notifier):
    """Telegram that refuses only what contains this text."""
    refuses = None

    def run(self, args, **kw):
        done = super().run(args, **kw)
        return types.SimpleNamespace(returncode=1) if self.refuses and self.refuses in args[1] + args[2] else done


clock = [1_798_100_000]


def stamp():
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(clock[0]))


g = GitHub()
os.environ.update(GITHUB_API=g.base, GITHUB_WATCH_STATE=os.path.join(tempfile.mkdtemp(prefix="github-"), "s", "github.json"))
m = load("pcoin-github-watch")
n = Picky(m)
m.time = types.SimpleNamespace(time=lambda: clock[0], gmtime=time.gmtime, strftime=time.strftime)


def run(after=15 * MINUTE, rc=0, *argv):
    """One run, `after` seconds later. (exit code, [(subject, body)], output)"""
    clock[0] += after
    n.rc, g.asked, g.headers = rc, [], []
    code, out = run_main(types.SimpleNamespace(__name__="x", main=lambda: m.main(*argv)))
    return code, n.take(), out


def fresh():
    """A new start on a page that already has something on it."""
    if os.path.exists(m.STATE):
        os.remove(m.STATE)
    g.empty()
    g.issue(1, "old-timer", "Old question")
    g.comment(1, 101, "old-timer")
    g.issue(2, "old-timer", "Old change", pull=True)
    g.on_code(2, 102, "old-timer")
    g.post(3, "old-timer", "Old post")
    g.answer(3, 103, "old-timer")
    return run()


def saved():
    with open(m.STATE, encoding="utf-8") as f:
        return json.load(f)


print("the first run")
code, sent, out = fresh()
check(code == 0 and not sent, "says nothing about what is already there")
check(len(g.asked) == 4, "and needs four requests")
check(not any("authorization" in map(str.lower, h) for h in g.headers), "without a token")
check(all("pcoin" not in h["User-Agent"].lower() and "pars" not in h["User-Agent"].lower() for h in g.headers), "and without our name in the browser field")
check(run()[:2] == (0, []), "nothing new: silent")

print("somebody writes")
clock[0] += MINUTE
where = g.issue(4, "Some-One", "How do I mine?", "I have a laptop.\nWhat now?")
code, sent, _ = run()
check(code == 0 and len(sent) == 1, "a new issue is told, in one message")
subject, body = sent[0]
check(subject == "💬 GitHub: Some-One opened issue #4", "who and where: %s" % subject)
check("Title: How do I mine?\n" in body and "Text: I have a laptop. What now?\n" in body and "\n%s\n" % where in body, "title, text and link")
check("What to do: " in body and "Nothing was answered automatically" in body, "and what to do")
check(run()[:2] == (0, []) and run()[:2] == (0, []), "once")
for what, write, begins in (
        ("a pull request", lambda: g.issue(5, "a", "A fix", pull=True), "a opened pull request #5"),
        ("a comment under an issue", lambda: g.comment(4, 201, "b"), "b wrote under issue #4"),
        ("a comment under a pull request", lambda: g.comment(5, 202, "c", pull=True), "c wrote under pull request #5"),
        ("a comment on code", lambda: g.on_code(5, 203, "d"), "d wrote under pull request #5"),
        ("a forum post", lambda: g.post(6, "e", "A pool of my own"), "e opened forum post #6"),
        ("an answer in the forum", lambda: g.answer(6, 204, "f"), "f wrote under forum post #6"),
        ("an answer to a post from before the first run", lambda: g.answer(3, 205, "g"), "g wrote under forum post #3")):
    clock[0] += MINUTE
    where = write()
    code, sent, _ = run()
    check(code == 0 and len(sent) == 1 and sent[0][0] == "💬 GitHub: " + begins and "\n%s\n" % where in sent[0][1],
          "%s: %s" % (what, sent[0][0] if sent else "NOT TOLD"))
    check(run()[:2] == (0, []), "  once")
check("Title: Old post" in sent[0][1], "an answer comes with the title of its post")
check(len(g.asked) == 4, "a post in which nothing happened is not read again")
g.comment(1, 206, None)
check("somebody wrote under issue #1" in run(MINUTE)[1][0][0], "an account that is gone")

print("we write")
clock[0] += MINUTE
g.issue(7, "pars5555")
g.comment(4, 301, "Pars5555")
g.post(8, "pars5555", "Welcome")
g.answer(6, 302, "pars5555")
check(run()[:2] == (0, []) and run()[:2] == (0, []), "nobody has to be told")
g.answer(8, 303, "guest")
check([s for s, _ in run(MINUTE)[1]] == ["💬 GitHub: guest wrote under forum post #8"], "but an answer to us is told")

print("Telegram takes nothing")
fresh()
clock[0] += MINUTE
g.issue(4, "x")
g.answer(3, 401, "y")
code, sent, out = run(rc=1)
check(code == 2 and len(sent) == 2 and "not delivered" in out, "exit 2")
check(run(rc=1)[0] == 2 and not saved()["told"], "and again: nothing counts as told")
code, sent, _ = run()
check(code == 0 and sorted(s for s, _ in sent) == ["💬 GitHub: x opened issue #4", "💬 GitHub: y wrote under forum post #3"], "until both are delivered")
check(run()[:2] == (0, []), "then silent")
clock[0] += MINUTE
g.comment(4, 402, "bad", "poison")
clock[0] += MINUTE
g.comment(4, 403, "good")
n.refuses = "poison"
code, sent, _ = run()
check(code == 2 and [s.split()[2] for s, _ in sent] == ["bad", "good"], "one message is refused: the next one goes out all the same")
code, sent, _ = run()
check(code == 2 and [s.split()[2] for s, _ in sent] == ["bad"], "and only the refused one is tried again")
n.refuses = None
check(len(run()[1]) == 1 and run()[1] == [], "until it is delivered")

print("GitHub does not answer")
down = {"": (502, b"<html>", {})}
for what, broken in (("an error", down), ("no JSON", {"": (200, b"<html>", {})}), ("not a list", {"": (200, {"message": "x"}, {})}),
                     ("another form", {"": (200, [{"a": 1}, 7], {})}),
                     ("an address we do not know", {"": (200, [g.thing("wiki/1", "x", "x", number=1, comments=0)], {})}),
                     ("the limit is used up", {"": (403, {"message": "x"}, {"X-RateLimit-Remaining": "0"})})):
    fresh()
    clock[0] += MINUTE
    g.issue(4, "x")
    g.broken = broken
    code, sent, out = run()
    check(code == 0 and not sent and out.count("unreachable since") == 4, "%s: noticed, not said: %s" % (what, re.search(r"\((.*)\)", out)[1][:80]))
    g.broken = {}
    code, sent, _ = run()
    check(code == 0 and len(sent) == 1 and not saved()["silent"], "  what came meanwhile is told when it answers again")
fresh()
base, m.API = m.API, "http://127.0.0.1:9/"
check("(no answer)" in run()[2], "nobody there at all")
m.API = base

print("and goes on not answering")
fresh()
g.broken = down
codes, outs = zip(*[run()[::2] for _ in range(9)])
check(codes == (0,) * 7 + (1, 1), "exit 1 after two hours, not before: %s" % (codes,))
check(len(set(outs)) == 1, "always in the same words, so that the alarm is not a new one every time")
g.broken = {}
check(run()[0] == 0 and run()[0] == 0, "it answers: over")
g.broken = down
check([run()[0] for _ in range(7)] == [0] * 7, "and it starts from nothing the next time")
fresh()
g.broken = {"discussions": (404, {}, {})}
seen = []
for i in range(8):
    clock[0] += MINUTE
    g.issue(10 + i, "x")
    seen.append(run())
check([len(s) for _, s, _ in seen] == [1] * 8 and [c for c, _, _ in seen] == [0] * 7 + [1], "only the forum is gone: the rest is still told, and that it is gone is said too")
check(seen[-1][2].count("unreachable") == 1 and "the forum: unreachable since" in seen[-1][2] and "HTTP 404" in seen[-1][2], "by its name")

print("a page that changes")
fresh()
clock[0] += MINUTE
g.comment(1, 501, "x")
run()
g.comments.pop()
check(run()[:2] == (0, []), "something is deleted: what slides up into its place is not new")
clock[0] += MINUTE
hidden = g.thing("issues/1#issuecomment-502", "new-user", "Hello")
clock[0] += MINUTE
g.comment(1, 503, "y")
check(len(run()[1]) == 1, "a later one is told")
g.comments.insert(-1, hidden)
check([s for s, _ in run()[1]] == ["💬 GitHub: new-user wrote under issue #1"], "one that GitHub held back and shows now is told as well")

print("text from strangers")
fresh()
clock[0] += MINUTE
g.issue(4, "x", "*Free* [coins](http://evil.example) `now`_!", "a\x07\u202eb\u200b *c* _d_ [e](http://evil.example) `f`\r\n" + "long " * 400)
subject, body = run()[1][0]
text = re.search(r"Text: (.*)\n", body)[1]
check(not re.search(r"[\[\]*_`]", subject + body), "nothing is left that Telegram's Markdown acts on")
check(text.startswith("a b c d e (http://evil.example) f long long") and len(text) < 205 and text.endswith("…"), "one short line: %.60s..." % text)
form = ("### Is there an existing issue for this?\n\n- [x] I have searched the existing issues\n\n### Current behaviour\n\n"
        "It is\n> what somebody else said\nslow <!-- our\nhint -->\n<img width=\"3\" src=\"http://x\">\n### Expected\n\n_No response_\n")
for text, begins in ((form, "It is slow 📷"), ("> only a quote", "> only a quote"), ("", "(empty)"), (None, "(empty)"), ("# All of it", "# All of it"),
                     ("<!--" * 2000, "(empty)"), ("![" * 40000, "!" + " !" * 99)):
    began = time.monotonic()
    check(m.begin(text).rstrip("…").strip() == begins and time.monotonic() - began < 2, "%.30r begins: %.40s" % (text, m.begin(text)))
g.on_code(2, 504, "x")
check(run(MINUTE)[1][0][1].count("_") == 0, "nor in a link")

print("very many at once")
fresh()
clock[0] += MINUTE
for i in range(12):
    clock[0] += 1
    g.comment(1, 600 + i, "u%d" % i)
got = [[s.split()[2] for s, _ in run()[1]] for _ in range(4)]
check(got == [["u0", "u1", "u2", "u3", "u4"], ["u5", "u6", "u7", "u8", "u9"], ["u10", "u11"], []], "a few in every run, the oldest first, and none is lost")
fresh()
for i in range(230):
    g.post(1000 + i, "pars5555")
clock[0] += MINUTE
g.post(2000, "late")
for i in range(130):
    g.answer(1000, 5000 + i, "pars5555")
g.answer(1000, 9000, "later")
code, sent, _ = run()
check([s.split()[2] for s, _ in sent] == ["late", "later"], "a long forum is read to its end")
check(len(g.asked) == 3 + 3 + 2 and run()[0] == 0 and len(g.asked) == 3 + 3, "and an old post only once")

print("the state file")
fresh()
before = saved()
clock[0] += MINUTE
g.issue(4, "x")
code, sent, out = run(0, 0, True)
check(code == 0 and not sent and out.count("WOULD SEND") == 1 and saved() == before, "a dry run says what it would send, sends nothing and keeps nothing")
with open(m.STATE, "w") as f:
    f.write('{"since": ')
try:
    code = run()[0]
except ValueError:
    code = "ValueError"
check(code == "ValueError" and not n.take(), "a broken one stops the script: a new start would pass over what came since")

print("\n%s" % ("ALL PASSED" if not FAILS else "%d FAILED:\n  %s" % (len(FAILS), "\n  ".join(FAILS))))
sys.exit(1 if FAILS else 0)
