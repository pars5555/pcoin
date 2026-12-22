#!/usr/bin/env python3
"""Tests for the answer bot's guard and context -- run: python3 test_answer_guard.py

Needs nothing but python3: it loads pcoin-group-answer and pcoin-group-watch as
modules (their main() is guarded) and never touches the network or a live file.

Every rule is tested in BOTH directions. A guard only ever shown passing good
answers has not been shown to hold anything (CLAUDE.md 8c: a check that cannot
fire is indistinguishable from a check that passes).
"""
import importlib.machinery
import importlib.util
import json
import os
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))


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
check(H("When is my withdrawal paid?", "Withdrawals are sent by hand within 48 hours of the request.", "high", None, {}) == [],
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

print()
print("%d FAILED" % len(FAILS) if FAILS else "ALL PASSED")
sys.exit(1 if FAILS else 0)
