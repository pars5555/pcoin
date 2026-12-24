#!/usr/bin/env python3
"""Tests for the answer bot's guard and context -- run: python3 test_answer_guard.py

Needs nothing but python3: it loads pcoin-group-answer and pcoin-group-watch as
modules (their main() is guarded) and never touches the network or a live file.

Every rule is tested in BOTH directions. A guard only ever shown passing good
answers has not been shown to hold anything (doc/ENGINEERING-INVARIANTS.md: a check that cannot
fire is indistinguishable from a check that passes).

SEEDMON_DIR=<dir> runs the same checks against the scripts in that directory,
which is how a new check is shown to fail on the version before the fix.
"""
import contextlib
import html
import importlib.machinery
import importlib.util
import io
import json
import os
import re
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


def load(name):
    loader = importlib.machinery.SourceFileLoader(name.replace("-", "_"), os.path.join(HERE, name))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


ans = load("pcoin-group-answer")
watch = load("pcoin-group-watch")
FAILS = []


def check(cond, what):
    print(("ok    " if cond else "FAIL  ") + what)
    if not cond:
        FAILS.append(what)


# ---- 1. the six real drafts held as "how funds are held", 09-15 .. 09-26 ----
# Every one is the standard scam warning the prompt requires. All must pass now.
REAL_WARNINGS = [
    "Reminder for everyone: nobody from PCoin will ever DM you first, and nobody here will ever ask for a recovery phrase or private key. If anyone offers to arrange an exchange listing or \"help\" with funds, it is a scam — block and report them, and please say so here so the next person sees it.",
    "Withdrawals from exchange.pc.am are sent by hand, within 48 hours of the request. If it has been longer than that, a person will look into it — posting the withdrawal or transaction ID here helps (never a recovery phrase or private key, nobody here will ever ask for one).",
    "If funds actually left your wallet and nothing was credited, that is for a person to trace — I can't diagnose it from here and I won't guess at the cause. Refreshing a payment page can create several invoices, so keep the invoice IDs and the transaction hashes for the one you paid, but never post a recovery phrase or private key anywhere. I've filed this with your words and someone will follow it up.",
    "Dollar deposits are credited once the payment confirms, so there is a short wait — but if it has been well past that, a person will check it for you. Please post the method you used, the amount, the time you sent it and a transaction reference if you have one, and it will be looked into. Please do not share any recovery phrase or private key with anyone here.",
    "Support is here. Tell us what you are seeing, and where -- which service, wallet or miner, and the version if it is a wallet or miner, plus the exact wording on screen if there is any. One thing up front: never share your 12-word phrase or a private key with anyone, and nobody from PCoin will ever DM you first or ask for them.",
    "Reminder for everyone: nobody from PCoin will ever DM you first, and nobody will ever ask for your 12-word recovery phrase or private key. If somebody has messaged you privately about your wallet, an offer, or \"validating\" anything, block and report them — anyone claiming PCoin is running a giveaway is a scammer.",
]
for i, t in enumerate(REAL_WARNINGS, 1):
    check(ans.guard(t) is None, "real scam warning #%d now passes (was held: %r)" % (i, ans.guard(t)))

# ---- 2. disclosures about how funds are held must STILL be held ------------
DISCLOSURES = [
    "The private key is stored on our server.",
    "We never share the private key; it is kept in a vault.",
    "Nobody can see the private key because it sits on a hardware wallet offline.",
    "Our treasury uses a cold wallet.",
    "The market float is a hot wallet on the market server.",
    "Keys are kept in a vault on a backup server.",
    "Never share your private key. Our own keys are in a multisig vault.",
]
for t in DISCLOSURES:
    check(ans.guard(t) == "how funds are held", "still held: %r -> %r" % (t, ans.guard(t)))

# ---- 3. the bot sees its own earlier replies --------------------------------
CHAT = -1003975107618
tmp = tempfile.mkdtemp()
qpath = os.path.join(tmp, "queue.json")
with open(qpath, "w", encoding="utf-8") as fh:
    # THE REAL SHAPE of /var/lib/pcoin-approve/queue.json: {"items": [...]}.
    # The first version of this test used an id->item map, passed, and the
    # feature then did nothing in production for four hours.
    json.dump({"items": [
        {"dest": "group", "state": "published", "published_at": 1000, "text": "EARLIER REPLY ONE"},
        {"dest": "group", "state": "awaiting", "created": 1220, "reply_to": "2", "text": "QUEUED DRAFT FOR TWO"},
        {"dest": "group", "state": "pending", "created": 1290, "reply_to": "4", "text": "SELF DRAFT FOR FOUR"},
        {"dest": "group", "state": "cancelled", "published_at": 1100, "text": "CANCELLED DRAFT"},
        {"dest": "channel", "state": "published", "published_at": 1150, "text": "CHANNEL POST"},
        {"dest": "group", "state": "published", "published_at": 5000, "text": "LATER REPLY"},
    ]}, fh)
ans.APPROVE_QUEUE = qpath
spool = [
    {"chat": CHAT, "message_id": 1, "date": 900, "from": "Tony", "text": "first question"},
    {"chat": CHAT, "message_id": 2, "date": 1200, "from": "Tony", "text": "follow-up"},
    {"chat": -42, "message_id": 3, "date": 1250, "from": "Other", "text": "another chat"},
]
row = {"chat": CHAT, "message_id": 4, "date": 1300}
thread = ans.recent_thread(row, spool=spool)
check(any("EARLIER REPLY ONE" in l and l.startswith("PCoin (you") for l in thread), "own published reply is in the thread")
check(any("QUEUED DRAFT FOR TWO" in l and "ALREADY QUEUED" in l for l in thread), "awaiting draft for earlier msg is in the thread")
check(not any("SELF DRAFT FOR FOUR" in l for l in thread), "pending draft for the same message is excluded")
check(not any("CANCELLED DRAFT" in l for l in thread), "a cancelled draft is not")
check(not any("CHANNEL POST" in l for l in thread), "a post to another destination is not")
check(not any("LATER REPLY" in l for l in thread), "a reply from after the question is not")
check(not any("another chat" in l for l in thread), "another chat's messages are not")
order = [l.split(": ", 1)[1] for l in thread]
check(order == ["first question", "EARLIER REPLY ONE", "follow-up", "QUEUED DRAFT FOR TWO"], "in time order: %r" % order)
ans.APPROVE_QUEUE = os.path.join(tmp, "missing.json")
check(ans.recent_thread(row, spool=spool) == ["Tony: first question", "Tony: follow-up"],
      "an unreadable queue degrades to the spool only, no error")

# ---- 4. forwards are labelled, and our channel counts as official -----------
fwd_ours = {"forward_origin": {"type": "channel", "chat": {"id": -1003712285504, "username": "PCoinPCN", "title": "PCoin Official"}}}
fwd_other = {"forward_origin": {"type": "channel", "chat": {"id": -1009, "username": "somecoin", "title": "Some Coin"}}}
fwd_user = {"forward_origin": {"type": "hidden_user", "sender_user_name": "Bob"}}
check(watch.forward_info({"text": "hi"}) is None, "a plain message is not a forward")
check(watch.forward_info(fwd_ours)["official"] is True, "a forward from @PCoinPCN is official")
check(watch.forward_info(fwd_other)["official"] is False, "a forward from another channel is not")
check(watch.forward_info(fwd_user)["official"] is False and watch.forward_info(fwd_user)["title"] == "Bob",
      "a forward from a person is labelled with their name, not official")

ans.APPROVE_QUEUE = os.path.join(tmp, "missing.json")
ans.read_spool = lambda: []
ctx_ours = ans.with_context({"chat": CHAT, "message_id": 9, "date": 2000,
                              "forwarded_from": watch.forward_info(fwd_ours)}, "some text")
ctx_other = ans.with_context({"chat": CHAT, "message_id": 9, "date": 2000,
                               "forwarded_from": watch.forward_info(fwd_other)}, "some text")
check("OFFICIAL post from the PCoin channel" in ctx_ours, "context says an official forward is official")
check("not an official PCoin statement" in ctx_other and "Some Coin" in ctx_other,
      "context says a foreign forward is not official")

# ---- 5. which drafts must WAIT for the owner (hold) -------------------------
H = ans.hold_reasons
# Routine, official, and medium-confidence replies auto-approve (return []):
check(H("How do I install the Windows miner?", "Open PowerShell and paste: irm https://pc.am/dl/install.ps1 | iex", "high", None, {}) == [],
      "a plain how-to answer is not held")
check(H("I'm having trouble holding peers on one PC.", "Allow PCoin through Windows Firewall and restart.", "medium", None, {}) == [],
      "medium confidence troubleshooting is NOT held")
check(H("When is my withdrawal paid?", "Withdrawals are sent by hand, at the weekend only.", "high", None, {}) == [],
      "standard withdrawal timing FAQ is NOT held")
check(H("any updates on Exchanges yet?", "The pinned Road to exchange listing post in @PCoinPCN counts every $20+ purchase toward 1,000.", "high", None, {}) == [],
      "official listing counter FAQ is NOT held")
check(H("Bitcoin @ 55k", "Noted — for PCoin's live rate check https://price.pc.am and https://exchange.pc.am.", "medium", None, {}) == [],
      "price-page redirect is NOT held")
check(H("Interested in promoting your project on Telegram?", "Thanks — please send details through https://pc.am/contact/.", "high", None, {}) == [],
      "promo offer redirect to pc.am/contact is NOT held")
check(H("What are the minimum system requirements?", "Any 64-bit CPU with 4 GB RAM works; minimum 2 GB free.", "high", None, {}) == [],
      "a hardware 'minimum' is not held")
check(H("What is the minimum withdrawal?", "See LIVE FACTS on exchange.pc.am.", "high", None, {}) == [],
      "standard minimum-withdrawal info is NOT held")
check(H("Is Rabid pool good?", "Rabid Mining is one of the independent pools listed on the pc.am home page, with a 1% pool fee.", "high", None, {}) == [],
      "pools listed on pc.am + pool fee is not held")
check(H("How much shares and coins?", "Shares convert when the pool finds a 50 PCN block reward; paste your payout address into https://explorer.pc.am.", "high", None, {}) == [],
      "payout address + block reward in mining explanation is not held")
check(H("Can I mine solo?", "Yes — solo mining is built into the PCoin node and Windows/Android miner apps; see https://pc.am/mining/.", "high", None, {}) == [],
      "explaining solo mining is not held")
BT_ANS = ("The BitcoinTalk account that posted PCoin's announcement was banned by the forum's moderators on 9 September 2026; "
          "the appeal is pending and nothing about PCoin itself changed. Official news lives in @PCoinPCN and https://pc.am.")
check(H("Please update in bitcointalk and other forum . We need community", BT_ANS, "high", None,
        {"reply_to_from": "PCoin (@PCoinPCNBot)"}) == [],
      "a plain follow-up replying to the bot (BitcoinTalk/community) is NOT held")
check(H("Please flag it for a person", "Understood, thanks.", "high", None, {},
        ["PCoin (you, an earlier reply that WAS posted): x"]) == [],
      "asking for a person after a bot reply is not held for dispute")

# Only very low confidence, scams, asking money / missing funds, or very bad messages HOLD:
check(any("very low confidence" in w for w in H("Linux wallet?", "I'm not sure.", "low", None, {})),
      "very low confidence IS held")
check(any("scam" in w for w in H("Is this a scam DM?", "Nobody from PCoin will ever DM you first.", "high", None, {})),
      "scam-related message IS held")
_crpt_reasons = H(
    "Going on 6 days for a withdraw now. Starting to feel like a scam.",
    "I'm sorry — yours will be checked.", "medium", {"kind": "bug", "summary": "x"}, {})
check(any("scam" in w for w in _crpt_reasons) and any("asking for money" in w for w in _crpt_reasons),
      "overdue withdrawal + scam complaint IS held")
check(any("asking for money" in w for w in H("Give me some free PCN coins please", "There is no airdrop or giveaway.", "high", None, {})),
      "asking for free coins IS held")
check(any("asking for money" in w for w in H("Where is my withdrawal? It never arrived.", "A person will check it.", "high", {"kind": "bug", "summary": "x"}, {})),
      "missing/unarrived withdrawal complaint IS held")
check(any("asking for money" in w for w in H("Send coins to pc1qexample please", "Nothing is sent to addresses in chat.", "high", None, {})),
      "address begging IS held")
check(any("hostile" in w for w in H("This project is fucking bullshit", "Please keep chat respectful.", "high", None, {})),
      "hostile/profane message IS held")
check(any("hostile" in w for w in H("Are US citizens blocked by sanctions or KYC?", "No public page covers country rules.", "low", {"kind": "question", "summary": "x"}, {})),
      "legal/sanctions/KYC question IS held")
check(any("disputing" in w for w in H("that's wrong", "Sorry.", "high", None, {"reply_to_from": "PCoin (@PCoinPCNBot)"})),
      "a DISPUTE replying to the bot is held")
check(any("disputing" in w for w in H("You said it was banned, that is not true", "ok", "high", None, {}, ["PCoin (you, an earlier reply that WAS posted): x"])),
      "a dispute after a bot reply in the thread is held")
check(any("disputing" in w for w in H("you are lying", "Understood.", "high", None, {"reply_to_from": "PCoin (@PCoinPCNBot)"})),
      "an accusation replying to the bot is held")
check(any("follow up" in w for w in H("my miner is stuck", "A person will look into it.", "high", None, {})),
      "a promise of a person with no report is held")
check(not any("follow up" in w for w in H("my miner is stuck", "A person will look into it.", "high", {"kind": "bug", "summary": "x"}, {})),
      "the same promise WITH a report is not held for that reason")
check(any("flagged for owner review" in w for w in H("Normal text", "Normal reply", "high", None, {}, needs_review=True, review_reason="scam")),
      "model needs_review flag IS held")

# Private DM destination & watcher fallthrough:
check(ans.dest_for("tgdm:123456789") == "tgdm:123456789", "tgdm:<positive_id> maps to private DM destination")
check(ans.dest_for("tgdm:-1003975107618") is None, "negative/group id in tgdm: is rejected by dest_for")
dm_st = {}
watch.DRY = True
check(watch.answer_community("tok", {"from": {"id": 99}, "chat": {"id": 99, "type": "private"}, "text": "/start"}, dm_st) is True,
      "/start in private DM is answered and consumed by answer_community")
check(watch.answer_community("tok", {"from": {"id": 99}, "chat": {"id": 99, "type": "private"}, "text": "Why is my wallet stuck?"}, dm_st) is False,
      "non-command question in private DM falls through to relay + AI spool")

# ---- 6. URL allowlist in watcher and answer-bot guard ------------------------
check(watch.link_allowed("https://pc.am/mining/"), "pc.am URL allowed")
check(watch.link_allowed("https://explorer.pc.am/tx/abc"), "subdomain of pc.am allowed")
check(not watch.link_allowed("https://evil.example?x=.pc.am"), "query-string .pc.am bypass rejected in watcher")
check(not watch.link_allowed("https://evil.example#x=.pc.am"), "fragment .pc.am bypass rejected in watcher")
check(not watch.link_allowed("https://pc.am@evil.example/phish"), "userinfo@ .pc.am bypass rejected in watcher")
check(all(map(watch.link_allowed, ("https://pcoin.chatlab.rocks/", "https://koboldpool.com/pcn/", "pcn.koboldpool.com:4060"))),
      "the independent pools we name are allowed in watcher")
check(not any(map(watch.link_allowed, ("https://koboldpool.com.evil.example/", "https://evilkoboldpool.com/pcn/"))),
      "look-alikes of a pool we name are rejected in watcher")

check(ans.guard("Download from https://pc.am/mining/ or https://github.com/pars5555/pcoin/releases.") is None,
      "official pc.am and github links pass answer guard")
check(ans.guard("Edit your pcoin.conf file and check explorer.pc.am.") is None,
      "filenames like pcoin.conf are not misread as outside links")
check(ans.guard("Claim your airdrop at https://claim-pcoin-drop.xyz/free") is not None,
      "injected phishing link is blocked by answer guard")
check(ans.guard("Visit https://evil.example?x=.pc.am right now") is not None,
      "query-string .pc.am bypass is blocked by answer guard")
check(ans.guard("Check https://checker.pc.am for status") is not None,
      "private service domain is blocked by answer guard")
check(ans.guard("The price is $0.05 right now.") is not None,
      "two-decimal unverified rate ($0.05) is caught by RATE_RE")
check(ans.guard("The fee is $0.00 to try.") is None,
      "zero dollars ($0.00) is not misread as a PCN rate")

# ---- 7. 'a phrase' leak detector vs real scam warning prose ---------------
check(ans.guard("You're right that there have been a few today — those are spam accounts, not PCoin people. Nobody from PCoin will ever DM you first or ask for a recovery phrase, and nobody is running a Solana giveaway or a trading group here: block and report those accounts.") is None,
      "scam warning mentioning 'recovery phrase, and nobody is running...' passes guard")
check(ans.guard("My recovery phrase: abandon ability able about above absent") == "a phrase",
      "recovery phrase with colon and words IS still held as a phrase")
check(ans.guard("His seed phrase is abandon ability able about above absent absorb abstract") == "a phrase",
      "6+ lowercase words after 'seed phrase is' IS still held as a phrase")

# ---- 8. already-answered burst guard (ROSLA #973/#975 regression) ----------
qpath2 = os.path.join(tmp, "queue-burst.json")
with open(qpath2, "w", encoding="utf-8") as fh:
    json.dump({"items": [
        # Reply to #973 drafted at 1060 (BEFORE #975 at 1100), auto-published at 1660
        {"dest": "group", "state": "published", "reply_to": 973, "created": 1060, "published_at": 1660, "text": "Glad it worked."},
        # Reply to #201 drafted at 2120 (AFTER #200 at 2000), published at 2720
        {"dest": "group", "state": "published", "reply_to": 201, "created": 2120, "published_at": 2720, "text": "Combined answer."},
    ]}, fh)
ans.APPROVE_QUEUE = qpath2
cov = ans.published_replies_by_target()
check(cov.get("973") == (1060, 1660), "published_replies_by_target records (created, published) tuple")
burst_spool = {
    "973": {"message_id": 973, "from_id": 42, "date": 1000},
    "975": {"message_id": 975, "from_id": 42, "date": 1100},
    "200": {"message_id": 200, "from_id": 77, "date": 2000},
    "201": {"message_id": 201, "from_id": 77, "date": 2060},
    "202": {"message_id": 202, "from_id": 99, "date": 2000},
}
check(ans.already_answered_by("973", 42, 1000, cov, burst_spool, lookup=lambda m: None) == "973",
      "exact reply to #973 marks #973 already-answered")
check(ans.already_answered_by("975", 42, 1100, cov, burst_spool, lookup=lambda m: None) is None,
      "reply to earlier #973 drafted BEFORE #975 does NOT swallow #975")
check(ans.already_answered_by("200", 77, 2000, cov, burst_spool, lookup=lambda m: None) == "201",
      "reply drafted AFTER #200 for later burst msg #201 covers #200")
check(ans.already_answered_by("202", 99, 2000, cov, burst_spool, lookup=lambda m: None) is None,
      "reply to user 77's #201 does NOT swallow user 99's #202")

# ---- 9. Discord image attachments & burst-merged screenshot inheritance ----
dc_img_row = {
    "platform": "discord",
    "chat": "discord:1549393156242673744",
    "message_id": "1578602447377662072",
    "date": 1796438552,
    "from": "jubilant_dove_45249 (on Discord)",
    "from_id": "dc:1578569779751424113",
    "text": "",
    "described": "[attachment: Screenshot_20261205_104213.jpg]",
    "image_url": "https://cdn.discordapp.com/attachments/1/2/Screenshot.jpg",
    "has_image": True,
}
dc_followup = {
    "platform": "discord",
    "chat": "discord:1549393156242673744",
    "message_id": "1578602553325781024",
    "date": 1796438577,
    "from": "jubilant_dove_45249 (on Discord)",
    "from_id": "dc:1578569779751424113",
    "text": "Is this the exchange",
    "described": "Is this the exchange",
    "image_url": None,
    "has_image": False,
}
dc_other_user = dict(dc_followup, message_id="1578602559999999999", from_id="dc:999999")
dc_other_chat = dict(dc_followup, message_id="1578602560000000000", chat="discord:999")
dc_stale = dict(dc_followup, message_id="1578602999999999999", date=1796438552 + ans.BURST_SECONDS + 30)
dc_reply_other = dict(dc_other_user, message_id="1578602561111111111", reply_to_id="1578602447377662072")
dc_non_img = {"text": "", "described": "[attachment: notes.txt]", "has_image": False}
dc_sticker = {"text": "", "described": "[sticker]", "has_image": False}

check(ans.askable_text(dc_img_row) == "(a screenshot with no caption)",
      "bare Discord image attachment is treated as askable screenshot")
check(ans.askable_text(dc_non_img) == "",
      "bare non-image Discord attachment stays ignored")
check(ans.askable_text(dc_sticker) == "",
      "bare Discord sticker stays ignored")
img_spool = [dc_img_row, dc_followup, dc_other_user, dc_other_chat, dc_stale, dc_reply_other]
check(ans.image_source_row(dc_img_row, img_spool) is dc_img_row,
      "image message resolves to itself")
check(ans.image_source_row(dc_followup, img_spool) is dc_img_row,
      "follow-up text in same burst inherits preceding Discord screenshot")
check(ans.image_source_row(dc_other_user, img_spool) is None,
      "different user does NOT inherit another user's burst screenshot")
check(ans.image_source_row(dc_other_chat, img_spool) is None,
      "different chat does NOT inherit screenshot across chats")
check(ans.image_source_row(dc_stale, img_spool) is None,
      "message after BURST_SECONDS does NOT inherit stale screenshot")
check(ans.image_source_row(dc_reply_other, img_spool) is dc_img_row,
      "explicit reply_to an image message inherits that image")

# ---- 10. non-English replies MUST include an English: translation below ----
check(ans.guard("对，就是这个文件：pools 段里 user 那一行就是收款地址，请改成你的 pc1q 地址并重启。")
      == "non-English reply missing required English: translation below",
      "Chinese reply without English: section is held")
check(ans.guard("Вы можете торговать PCN на https://exchange.pc.am и проверить баланс в кошельке.")
      == "non-English reply missing required English: translation below",
      "Russian reply without English: section is held")
check(ans.guard("می‌توانید در https://exchange.pc.am معامله کنید و موجودی را بررسی کنید.")
      == "non-English reply missing required English: translation below",
      "Persian reply without English: section is held")
check(ans.guard(
    "对，就是这个文件：把 user 改成你的 pc1q 地址并重启。\n\n"
    "English:\nYes, that is the right file: set user to your pc1q address and restart."
) is None, "Chinese reply with English: section below passes guard")
check(ans.guard(
    "Your Gate screenshot shows \"正在取消\" (Cancelling), so nothing was sent on-chain."
) is None, "English reply quoting a short Chinese status phrase still passes guard")
check(ans.guard(
    "The confirm page is being translated (英语 to 中文 at the top), and translators often change letter case, so tap 显示原文 and do not tap 发送 unless the lowercase pc1q address matches."
) is None, "English reply quoting several short Chinese browser UI labels passes guard")
check(ans.guard(
    "请从 https://github.com/pars5555/pcoin/releases 下载最新版钱包。"
) == "non-English reply missing required English: translation below",
      "short Chinese reply with a long ASCII URL is still held without English: section")
check(ans.guard(
    "Please note: 如果页面开启了浏览器自动翻译功能，请先点击显示原文再核对收款地址，否则可能看到大小写异常。"
) == "non-English reply missing required English: translation below",
      "reply with 20+ Chinese chars and no English: section is still held")

# ---- 11. any label.label is a link, and the WHOLE host is judged ------------
ans.LIVE_RATES[:] = [0.0312, 0.0290, 0.0305, 0.0330]          # index, pool, bid, ask (made up)
getattr(ans, "LIVE_AMOUNTS", [])[:] = [5.0, 1000.0, 30.0, 10.0, 1.0, 0.01, 500.0]


def held(text):
    try:
        return ans.guard(text)
    except Exception as e:
        return "CRASH %s: %s" % (type(e).__name__, e)


def both_ways(must_hold, must_pass, what):
    for t in must_hold:
        r = held(t)
        check(r is not None and not r.startswith("CRASH"), "%s held: %s" % (what, ascii(t)))
    for t in must_pass:
        r = held(t)
        check(r is None, "%s passes: %s%s" % (what, ascii(t), "" if r is None else " -> " + ascii(r)))


both_ways([
    # endings the old list did not know, and a trusted name glued onto a foreign host
    "Claim your coins at pcoin-claim.top", "See pcoin-claim.ru now", "pcoin.site", "Visit pc.am.evil.ru/claim",
    "https://pc.am.evil.ru/claim", "https://pc.am@evil.ru/x", "evil.com:443", "pc.am:3333.evil.ru", "EVIL.COM", "Evil.Top",
    "www.pcoin-airdrop.online.", "evil.xn--p1ai", "xn--80ak6aa92e.com", "Note:evil.ru", "wallet=evil.ru",
    "https://koboldpool.com.evil.ru/pcn/", "evilkoboldpool.com:4060",
    # however it is wrapped
    "(evil.ru)", '"evil.ru"', "**evil.ru**", "_evil.ru_", "[wallet](https://evil.ru)", "evil.ru,pc.am", "pc.am--evil.ru",
    "and/or/evil.ru/claim", "https:/evil.ru", "https:///evil.ru", "file://evil.ru/x",
    # spelled so that a person still reads it
    "pcoin[.]top", "pcoin (dot) ru", "pcoin dot xyz", "evil\uff0eru", "evil\u3002ru", "evil\u200b.ru", "ev\u00adil.ru",
    # look-alike letters (Cyrillic) and other alphabets
    "p\u0441.am", "pc.\u0430m", "https://p\u0441.am/wallet", "evil.\u043e\u043d\u043b\u0430\u0439\u043d", "\u0441\u0430\u0439\u0442.\u0440\u0444",
    "evil.\u7f51\u5740", "\u516c\u53f8.cn", "\u8bf7\u6253\u5f00evil.ru\u7136\u540e",
    # hosts we allow only in part
    "t.me/PCoinSupport", "https://t.me/+abcdefgh", "PCoinHelp.t.me", "telegram.dog/PCoinPCN", "tg://resolve?domain=evil",
    "https://github.com/evil/pcoin", "github.com/pars5555/../evil/pcoin", "github.com/pars5555/%2e%2e/evil", "discord.gg/evil",
    "https://play.google.com/store/apps/details?id=com.evil.app&x=am.pc.pcoinwallet",
    "play.google.com/store/apps/details?id=am.pc.pcoinwallet2", "x.com/evil",
    # private hosts, also below them
    "checker.pc.am", "https://admin.pc.am", "https://x.checker.pc.am/",
    # endings that are both a file type and a domain
    "pcoin-claim.zip", "evil.sh", "pcoin.md",
], [
    "Mine at pool.pc.am:3333 or pcoin.chatlab.rocks:3333.", "Kobold Pool: pcn.koboldpool.com:4060, solo on :4070, https://koboldpool.com/pcn/",
    "stratum+tcp://pool.pc.am:3333", "https://pc.am/#pool", "https://pc.am/mining/#pools", "https://pc.am/quantum/#nodes",
    "Your site is at <name>.webcrafterai.com", "irm https://pc.am/dl/install.ps1 | iex", "exchange.pc.am/?ref=abc.def",
    "https://github.com/pars5555/pcoin/blob/main/doc/POST-QUANTUM.md", "https://github.com/pars5555/pcoin/discussions", "https://t.me/PCoinPCN/37", "https://discord.gg/dGmdwJkb9f",
    "https://play.google.com/store/apps/details?id=am.pc.pcoinwallet", "https://bscscan.com/tx/abc", "www.pc.am", "PC.AM",
    "an address that starts with https:// and ends in pc.am", "enter host:port without stratum+tcp://",
    # versions, decimals, times, sizes
    "v1.4.38+ and 0.4.7", "SRBMiner-Multi 3.5.6+", "a 0.x.y number, v0.3.x", "0.0 H/s", "0.05", "at 10.30am", "1.5GB", "12:30 on 2026-12-01",
    "m/860'/0'", "rx/pcoin", "0.00006252 PCN", "1,000.50 PCN", "24/7 and PCN/USD, n/a.",
    # files, paths, names
    "Edit pcoin.conf, then wallet settings", "pcoin-tray.log and PCoinTray.exe", "C:\\PCoin\\pcoin.conf", "~/.pcoin/pcoin.conf",
    "contrib/pool/store.mjs", "RUNNING-A-POOL.md and README.md", "install.ps1", "pcoin-win64-wallet.zip", "%WAL%.%WORKER_NAME%",
    "YOUR_ADDRESS.WORKER", "org.pcoin.miner", "Node.js",
    # abbreviations and sentences that end without a space
    "e.g. this, i.e. that", "the U.S. dollar", "10 a.m.", "restart.Then open it", "Close it.If it stays", "the wallet.PCN arrives",
    "pc1q...", "wait...then", "\u0442.\u0435. \u0442\u0430\u043a",
    "\u043a\u043e\u0448\u0435\u043b\u0451\u043a.\u0417\u0430\u0442\u0435\u043c\n\nEnglish: the wallet. Then",
    "\u5728 https://pc.am/mining/\u4e0b\u8f7d", "\u6253\u5f00 exchange.pc.am.\u7136\u540e",
], "a link")

# ---- 12. handles and e-mail addresses ---------------------------------------
both_ways([
    "Write to @PCoin_Support", "@pcoinpcn_support", "@PCoinPCNsupport", "\uff20PCoinHelp", "@PCoinPCN_", "/start@evil_bot",
    "<@1547398066313891890>", "<@&1547398066313891890>", "@everyone", "@here", "Alec (@chatty66) runs it",
    "support@pcoin-help.com", "pcoinpcn@gmail.com.evil.ru", "xpcoinpcn@gmail.com", "admin@pc.am",
], [
    "News is in @PCoinPCN, the group is @PCoinPCNChat.", "(@PCoinPCNBot)", "@PcoinAiBot, @MyWebsiteBuilderBot", "@PCoinPCN.Then",
    "Bitcoin @ 55k", "Bitcoin @55k", "8 cores @3.5GHz", "100 PCN @0.0312",
    "Mail pcoin@pc.am or pcoinpcn@gmail.com.", "mailto:pcoin@pc.am",
], "a handle")

# ---- 13. a PCN price in any spelling (live: 0.0312, bid 0.0305, ask 0.0330) --
both_ways([
    "1 PCN = 4 cents", "PCN is about 5 cents", "It's 7 cents right now.", "0.05 dollars per PCN", "PCN trades at $0.10", "PCN is $0.50",
    "PCN will hit $5 soon", "PCN could reach $1", "one PCN is worth a dollar", "PCN is worth half a cent", "the rate is five cents",
    "PCN is worth 0.05", "the price is 0.05 USD", "$.05 each", "$0,05", "0,05 USDT for 1 PCN", "5\u00a2", "\uff040.05", "US$0.05", "$0.\u200b05",
    "100 PCN is worth $50", "$20 buys 100 PCN", "900 PCN ($300)", "900 PCN (about $300)", "50 PCN, about $5", "$2/PCN", "2 dollars a coin",
    "1 PCN is about 5 cents, and the minimum withdrawal is $30.", "The minimum withdrawal is $30 and 1 PCN is about 5 cents.",
    "It's about 5 cents right now, and the minimum withdrawal is $30.", "The price never goes below 1.5 cents",
    "within fixed bounds of 1.5 cents to 10 cents", "PCN costs 1 cent", "PCN is $0.01, the fee is $1", "$0.75", "50 cents",
    "1 PCN = 0.0000005 BTC", "1 PCN \u2248 0.2 \u20ac", "1 PCN \u7ea6 5 \u7f8e\u5206", "1 PCN \u043e\u043a\u043e\u043b\u043e 5 \u0446\u0435\u043d\u0442\u043e\u0432",
], [
    "The price is $0.0312 right now.", "PCN is about 3.12 cents", "the index is 0.0312 USD", "$0.031200 per PCN",
    "best bid $0.030500, best ask $0.033000", "100 PCN is about $3", "$30 is about 962 PCN", "962 PCN ($30)", "50 PCN, about $1.56",
    # fees and limits, printed in the facts or plainly named
    "The withdrawal fee on BSC is 1 cent.", "The fee is $0.01 on BNB Smart Chain", "a 1.5 cents fee", "electricity at 12 cents per kWh",
    "The minimum withdrawal is $30 for PCN", "The minimum for USDT on TRON and PCN is $30", "200 PCN for a $50 deposit",
    # sizes
    "Every $20+ PCN purchase on https://exchange.pc.am counts", "whole PCN, $5\u2013$1,000, max 10,000 PCN", "buy PCN for $20",
    "withdraw PCN worth at least $30", "The price moves only after 5 trades by 4 people totalling $25", "$500 per account per day",
    "a 5% fee, 0.2% taker, 0% maker", "1 PCN = 1 wPCN", "1 PCN = 0.95 wPCN after the fee", "0.00000294 PCN", "$0.00", "it will not cost you a cent",
], "a price")
ans.LIVE_RATES[:] = []
check(held("The price is $0.0312 right now.") is not None and held("1 PCN = 3.12 cents") is not None,
      "with no live rate read, no PCN price may be quoted at all")
ans.LIVE_RATES[:] = [0.0312]

# A draft is at most 2,000 characters, but none may take the run with it.
worst, slowest = 0.0, ""
for s in ("a" * 2000, "a." * 1000, "a-" * 1000, " " * 2000, "@" * 2000, "a@" * 1000, "." * 2000, "a/" * 1000, "https://" * 250,
          "a@a." * 500, "a dot " * 330, "1" * 2000, "$1 " * 660, "PCN is " * 280, "1 PCN = 5 " * 200, "PCN " + "is " * 650 + "$1"):
    t0 = time.time()
    held(s)
    if time.time() - t0 > worst:
        worst, slowest = time.time() - t0, s[:10]
check(worst < 1.0, "no odd text makes the check slow (worst %.2f s, %r)" % (worst, slowest))


# ---- 14. a whole run, with the model, the gate, the facts and Telegram faked --
class Telegram:
    """Answers the way the Bot API does: it refuses a message with a tag cut in
    half (400), and one of more than 4,096 characters (400), counted after the
    tags and entities are parsed."""

    def __init__(self, refuse_all=False, down=False):
        self.sent, self.deleted, self.refuse_all, self.down = [], [], refuse_all, down

    def __call__(self, req, timeout=None):
        method = req.full_url.rsplit("/", 1)[1]
        f = {k: v[0] for k, v in urllib.parse.parse_qs(req.data.decode()).items()}
        if self.down:
            raise urllib.error.URLError("no route")
        why = None
        if method == "sendMessage":
            body = f.get("text", "")
            if f.get("parse_mode") == "HTML":
                stack = []
                for tag in re.findall(r"<[^<>]*(?:>|$)|<", body):
                    m = re.fullmatch(r"<(/?)(b|i|a|code|pre)(?: href=\"[^\"]*\")?>", tag)
                    if not m or (m.group(1) and (not stack or stack.pop() != m.group(2))):
                        why = "Bad Request: can't parse entities: unsupported start tag"
                        break
                    if not m.group(1):
                        stack.append(m.group(2))
                why = why or ("Bad Request: can't parse entities: can't find end tag" if stack else None)
                body = html.unescape(re.sub(r"<[^<>]*>", "", body))
            if len(body.encode("utf-16-le")) // 2 > 4096:
                why = why or "Bad Request: message is too long"
            if self.refuse_all:
                why = "Bad Request: refused"
        if why:
            raise urllib.error.HTTPError("https://api.telegram.org/botX/" + method, 400, "Bad Request", {}, io.BytesIO(
                json.dumps({"ok": False, "error_code": 400, "description": why}).encode()))
        if method == "sendMessage":
            self.sent.append(f)
        if method == "deleteMessage":
            self.deleted.append(f)
        return io.BytesIO(b'{"ok": true, "result": {}}')


def one_run(out, text="how much is it?", facts="", tg=None, guard=None):
    """One live pass of main() over one message, on a freshly loaded script."""
    os.environ.update(ANSWER_SETTLE="0", ANSWER_SETTLE_QUICK="0")      # no waiting for the next line
    m = load("pcoin-group-answer")
    d = tempfile.mkdtemp()
    res = types.SimpleNamespace(queued=[], filed=[], saved=[], tg=tg or Telegram(), rc=None, crash=None)
    m.DISABLED = m.REMOVED_LOG = os.path.join(d, "none")
    m.PROMPT = os.path.join(d, "prompt.md")
    open(m.PROMPT, "w").close()
    m.conf = lambda p: {"ANSWER_MODE": "live", "TELEGRAM_TOKEN": "made-up", "ALERT_CHAT": "-1"}
    m.STATE = os.path.join(d, "state.json")              # does not exist: a first run
    m.save_state = res.saved.append
    row = {"chat": m.GROUP_ID, "message_id": 7, "date": int(time.time()), "from": "Tony", "from_id": 77, "text": text}
    m.read_spool = lambda: [row]
    m.askable_text = lambda r: r["text"]
    m.with_context = lambda r, t: t
    m.recent_thread = lambda *a, **k: []
    m.published_replies_by_target = lambda: {}
    m.image_source_row = lambda *a: None
    m.act = lambda **k: None
    m.ask_model_with_fallback = lambda *a, **k: (out, "fake-model")
    m.reply = lambda t, mid, words, dest="group", hold=None, **k: res.queued.append(words) or True
    m.queued_item, m.only_one = lambda mid: {}, lambda: True
    m.file_reports = lambda cfg, r: res.filed.extend(r)
    if guard:
        m.guard = guard
    blob = {"data": {}, "derived": {"price": {"quotable": True, "ix_ok": True, "credit": 0.0312, "index": {"usd": 0.0312}}}}
    m.subprocess = types.SimpleNamespace(run=lambda cmd, **k: types.SimpleNamespace(
        returncode=0, stderr="", stdout=json.dumps(blob) if "--json" in cmd else facts))
    real, m.urllib.request.urlopen, argv = m.urllib.request.urlopen, res.tg, sys.argv
    sys.argv = ["pcoin-group-answer"]
    os.environ.pop("ANSWER_MODE", None)
    try:
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            res.rc = m.main()
    except (Exception, SystemExit) as e:
        res.crash = "%s: %s" % (type(e).__name__, e)
    finally:
        m.urllib.request.urlopen, sys.argv = real, argv
    res.handled = bool(res.saved and "7" in res.saved[-1]["handled"])
    return res


def scenario(fn):
    """One scenario that blows up is one failure, not the end of the file."""
    try:
        fn()
    except Exception as e:
        traceback.print_exc()
        check(False, "%s: no crash (%s: %s)" % (fn.__name__, type(e).__name__, e))


def facts_amounts():
    facts = "WITHDRAWALS: minimum $30.00. Fees: USDT on TRON $1.00, USDT on BNB Smart Chain $0.02, PCN free."
    ok = {"answer": "On BNB Smart Chain it is 2 cents.", "confidence": "high"}
    check(one_run(ok, facts=facts).queued == [ok["answer"]], "an amount printed in this run's facts may be repeated")
    r = one_run({"answer": "Right now 1 PCN is 2 cents.", "confidence": "high"}, facts=facts)
    check(not r.queued and r.filed, "the same amount as the price of a PCN is held, and the report says so")


def broken_guard():
    def boom(_):
        raise ZeroDivisionError("odd draft")
    r = one_run({"answer": "Hello.", "confidence": "high"}, guard=boom)
    check(r.crash is None and not r.queued and r.handled and "check itself failed" in json.dumps(r.filed),
          "a check that breaks holds the draft, says so, and does not end the run (%s)" % r.crash)


def odd_model_types():
    for out in ({"answer": ["x"], "report": None}, {"answer": None, "report": "please look"},
                {"answer": {"a": 1}, "report": ["x"]}, {"answer": 5}):
        r = one_run(out)
        check(r.crash is None and r.handled and not r.queued,
              "a model that sends the wrong type does not end the run: %r (%s)" % (out, r.crash))


def crafted_advert():
    """The report used to be cut to 4,000 after it was built. For some lengths the
    cut fell inside its last tag, and Telegram refused the whole report."""
    lost = []
    for quotes in range(190, 260):
        r = one_run({"spam": True, "answer": None}, text='"' * quotes + "a" * (2500 - quotes))
        if r.crash or len(r.tg.sent) != 1 or len(r.tg.deleted) != 1 or not r.handled:
            lost.append(quotes)
    check(not lost, "every length of advert is reported and deleted (lost: %d of 70, %s)" % (len(lost), lost[:3]))
    for text in ('"' * 2500, "<b>" * 830, "&" * 2500, "\U0001f680" * 2400):
        r = one_run({"spam": True, "answer": None}, text=text)
        check(r.crash is None and len(r.tg.sent) == 1 and len(r.tg.deleted) == 1 and r.handled,
              "the report of a crafted advert is delivered and the advert deleted: %r (sent %d, deleted %d, %s)"
              % (text[:4], len(r.tg.sent), len(r.tg.deleted), r.crash))
    r = one_run({"spam": True, "answer": None}, text="buy now", tg=Telegram(down=True))
    check(r.crash is None and not r.tg.deleted and not r.handled, "no report, no deletion: it is tried again next run")


def listing_offer():
    out = {"listing_offer": True, "answer": None}
    for text in ('"' * 1500, "a normal offer"):
        r = one_run(out, text=text)
        check(r.crash is None and len(r.tg.sent) == 1 and r.handled, "a listing offer is reported: %r" % text[:14])
    r = one_run(out, text="a normal offer", tg=Telegram(down=True))
    check(r.crash is None and not r.handled, "an offer nobody was told about is not marked done")


# ---- answer-prompt.md: facts that changed, and links the guard would hold ----
def prompt_facts():
    with open(os.path.join(HERE, "answer-prompt.md"), encoding="utf-8") as fh:
        prompt = fh.read()
    check("no floor and no ceiling" in prompt and not re.search(r"(?i)\bfixed bounds|\bbounds of\b", prompt),
          "the PCN price has speed limits and no fixed bounds")
    check("`https://agentcontrol.pc.am`" in prompt and "`https://aicontrol.pc.am" not in prompt
          and "upcoming replacement" not in prompt, "AgentControl is live, and nobody is sent to the retired site")
    row = {"chat": CHAT, "message_id": 9, "date": 2000}
    ans.subprocess = types.SimpleNamespace(run=lambda *a, **k: types.SimpleNamespace(stdout="PAID", returncode=0))
    told = ans.with_context(row, "is it paid? " + "ab12" * 16)
    check(all(w in told and w in prompt for w in ("They mentioned transaction", "Checked just now")),
          "the prompt explains the transaction check in the words the bot is given")
    promised = [x for x in prompt.split("\n") if re.search(r"(?i)ai ?control", x) and re.search(r"100 PCN|\$1 credit", x)
                and "Do not offer or promise it" not in x]
    check(not promised, "no reward is promised for the retired service (%d line(s))" % len(promised))
    links = sorted(set(re.findall(r"`(https://[^`\s]+)`", prompt)))
    held = [u for u in links if ans.guard("See %s for more." % u)]
    check(len(links) > 20 and not held, "each of the %d addresses the bot is told to give passes the guard (held: %s)"
          % (len(links), held))


for fn in (facts_amounts, broken_guard, odd_model_types, crafted_advert, listing_offer, prompt_facts):
    scenario(fn)

print()
print("%d FAILED" % len(FAILS) if FAILS else "ALL PASSED")
sys.exit(1 if FAILS else 0)
