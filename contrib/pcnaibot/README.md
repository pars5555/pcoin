# pcnaibot — the PCoin AI bot

A Telegram bot (`@PcoinAiBot`): a **general AI chat** that also **makes and changes pictures and
short videos**, paid with PCN, wPCN or Telegram Stars. The models come from the **OonaCode gateway**,
the money goes through the estate's existing PCN deposit machinery.

**What it does** (owner, 2026-12-23: "improve it to do anything", "good models to chose by users, all paid and
copilot free", "picture, video and both editing"):

* **Chat**, written or spoken. The user chooses who answers. One model is free (Copilot Auto), the others are
  paid by use. Every chat is kept, and the user can go back to an old one.
* **Pictures.** The user chooses who draws: Grok Imagine, Qwen Image 3.0 Pro or our own Qwen. All three
  also change pictures.
* **Video.** Grok Imagine Video Lite makes clips with sound, from words or from a picture ("Bring it to life").
  Grok Imagine Video changes a clip or makes it longer, one we made or one the user sends.

Two things move money. A picture or a video is proposed as a **card** with its price, and only the user's
**✅ on the card** charges it. A **paid chat model** charges for each answer, because the user chose that
model themselves. Everything else is free for the user: the answers of the free model, and writing down what
they say in a voice message. See "Chat: who answers and who pays" and "Pictures and videos".

It cannot run code or look things up on the internet. An earlier version was built on an agent API with
sandboxes; the tables it left behind are under "Open items".

**Top-ups:** Telegram Stars (webbuilderbot's packages, $5 = 250 ⭐ by default; `lib/stars.mjs`,
credited once per Telegram charge id, refundable from admin while unspent) or PCN / wPCN.
**Admin:** admin.pc.am → PcoinAiBot, see "Settings".

It is the **seventh PCN rail**. Everything in §7 of the build brief has already
been shipped wrong by a real integration here and cost real money to find, and
four of those were shipped wrong by *all four* rails that existed at the time —
one mistake, copied, not four. The comments in this tree name the incident
behind each rule; they are not decoration, and they are the reason to read the
code rather than skim it.

---

## What it is, and what it is not

**It is** a Telegram bot with its own token, its own systemd units and its own
SQLite database. A user talks with it and confirms cards — in Telegram only; there is no other way in
(the outside-Telegram API and its keys were removed on 2026-09-14). Everything is priced in USD at
OonaCode's live price × the house margin and debited from an **integer micro-USD** balance: a picture or
video at the price on its ✅ button, a paid answer at what it used. **The margin is 1 since 2026-12-24** (owner:
"keep 1x bot API prices"): users pay what OonaCode charges and nothing on top. The user tops the balance up with Telegram
Stars, or by sending PCN to a deposit address that is **theirs forever**, taken from a pool derived
offline.

**It is not custodial banking.** The bot holds no user keys and no user coins. A
deposit address is a leaf of *our* wallet; the money is ours the moment it
confirms, and what the user holds is a **service credit denominated in USD** —
one-way, non-withdrawable, non-refundable.

**It is not a wallet.** No key generation, no sending, no `/withdraw`, and **no
private key and no account xpub ever reaches the server** — only a list of
`(index, address)` pairs. A watch-only rail's worst bug fails to credit
somebody; a spending rail's worst bug sends coins to a stranger. This stays in
the first category.

**It is not one process.** Two: the Telegram bot and the deposit watcher,
each with its own unit and its own memory limit — see below.

---

## Layout

```
bot.mjs                  the Telegram-facing process (long polling): commands, buttons, screens, sending answers
watch.mjs                the deposit watcher, a SEPARATE process on a timer
Dockerfile               one image, used by both processes
migrate.mjs              explicit versioned migrations + the structural proof
heartbeat-check.sh       alerts on what both heartbeats say, and when one stops; RUNS AS ROOT
migrations/              001_init .. 020_chats_and_models, explicit and versioned
systemd/                 units + timers + logrotate; systemd/docker/ for the container
test/                    money path, billing path, chat, cards, jobs, whole journeys of the real process (bot-world.mjs)
lib/
  config.mjs             reads /etc/pcoin/pcnaibot.conf; keeps secrets OUT of env
  log.mjs                redact-by-allow-list logging; crash handlers
  time.mjs               nowSec() — epoch SECONDS, never milliseconds
  money.mjs              integer/BigInt money arithmetic
  db.mjs                 sqlite, BEGIN IMMEDIATE, schema assertions
  address.mjs            local bech32 validation
  pool.mjs               pool import and address allocation
  deposits.mjs           the atomic credit + the reconciliation invariant
  pcn-history.mjs        an address's deposit rows and its new totals: saved together or not at all
  pcn-books.mjs          every tick: what the chain says we received against our rows (heartbeat)
  rate.mjs               price.pc.am, three clocks, two catch arms
  explorer.mjs           explorer API, request budget, index health gate
  oonacode.mjs           the gateway client (the chat's calls) and the error buckets
  billing.mjs            reserve → settle | release | hold | age-out
  telegram.mjs           Bot API, HTML escaping, splitting, retry_after
  wpcn.mjs               wPCN top-ups: where to pay, a pasted hash, the credit
  wpcn-tags.mjs          our copy of each user's five-digit code, the end of every wPCN amount they send
  wpcn-review.mjs        wPCN payments a person decides: the admins' alert, the credit by hand
  vendor/wpcn-pay.mjs    the shared verifier client, VENDORED VERBATIM
  gather.mjs             what a user says in several messages and is answered once: albums, forwards, long texts
  voice.mjs              voice messages and audio files written down, and how much of them
  studio.mjs             the assistant: prompt, `propose` tool, checks, the free chat's limits
  content-filter.mjs     which prompts are refused as sexual, by their words
  chat-models.mjs        which chat models a user can choose, what an answer costs, what to reserve
  chats.mjs              the user's saved chats: open, go back, delete, what is sent to the model
  examples.mjs           the examples under 🎨 and 🎬, and the words that make a clip go on
  jobs.mjs               cards, the ✅ that pays, picture/video jobs, delivery, restart recovery
  media.mjs              the builder: OonaCode's image/video models, prices, shapes, limits, client
  clip-links.mjs         a short-lived https link to one clip, for the provider that has to read it
  settings.mjs           every admin setting (kv 'studio:settings'), validated
  admin-api.mjs          what admin.pc.am reads and changes: on the loopback only, with a token
  stars.mjs              Telegram Stars: invoices, pre-checkout, credit, "✅ Paid" until told, refunds
  stars-books.mjs        hourly: Telegram's Stars books against ours (heartbeat -> heartbeat-check.sh)
  inbox.mjs              a claimed message survives a restart (queued -> started -> done | lost)
  turns.mjs              how many messages are read and how many answers written at once; pause and drain for a shutdown
  shutdown.mjs           SIGTERM: stop intake, drain running turns (15 s), close, exit 0
  updates.mjs            payment-before-claim, the retry/park decision, parked payments
  heartbeat.mjs          what the bot heartbeat says
  failures.mjs           orders a user confirmed and did not get, for the alert
  rewards.mjs            the welcome gift and the invite reward (see "Gifts, invites, languages")
  promo.mjs              the line that says PCN pays a rebate, shown only while it does
  i18n.mjs               the eight languages of the menus: t(), what a message says about them
  locales/<code>.mjs     every user-facing text; en.mjs is the master
  drafts.mjs             live status lines (sendMessageDraft)
  markdown.mjs           the agent's Markdown as Telegram HTML; long code taken out, to go as a file
```

## Buttons, commands and messages

* **The keyboard**, four rows of two: 🎨 Picture and 🎬 Video, 🆕 New chat and 💬 My chats, 🧠 AI models and
  💳 Balance, ➕ Top up and ❓ How it works. 🤝 Invite friends is a button on the balance and top-up screens,
  🌐 Language one on the help screen. A label from an older keyboard still works, in every language: Telegram
  keeps showing the old one until the bot sends the new.
* **🎨 Picture and 🎬 Video** ask what to make, name the prices and offer three examples. A tap on an example
  shows its card at once.
* **`/picture` and `/video`** alone show the same screens. With words, on a photo or clip, or as a reply they are a
  request, and the model is told to propose a card for it.
* **A command is the whole first word**, and never in a forwarded message. An unknown one alone gets a short
  notice; with words after it, all of it goes to the model, because people also ask about commands.
* **Voice messages and audio files** are written down. The user sees what was understood (`🎤 …`), and the answer
  follows as if they had typed it. An audio file, or a voice message that somebody else recorded, is not the user
  speaking, and the model is told so. When a recording cannot be written down, the user is told why, and words that
  came with it alone are not answered: the answer would look as if it had been heard. This is free for the user, so it
  is limited, in the code and not in the settings: 5 minutes and 10 MB each, one hour a day per person, 100 hours a
  day for everybody. Telegram does not always say how long an audio file is. One that turns out too long after it was
  written down is refused, but it counts for the day.
* **What belongs together gets one answer**: an album, whatever is in it; a forwarded message and the words typed
  just before it; several messages forwarded at once; a long text that Telegram cut into pieces. The bot waits
  at most a second and a half for the next part. What the user types may have `chatMaxChars` characters a message
  and at most four times that together; what they forward may have four times that too.
* **A photo without words** is answered at once, also while an earlier answer is still being written: ask about
  it, change it, or 🎬 Bring it to life. A sticker counts as its emoji, but as a picture for somebody who replies
  to it with words.
* **Other files, polls, contacts and places** cannot be opened, and no clip is taken while changing clips is off. The
  bot says so and what to do instead, once for an album; no model is asked and nothing is charged. The chat keeps that
  it was sent, with the words, because "What does it say?" may come next. The words that came with one are not
  answered, because the answer would look as if it had been read, and neither is a comment typed just before a
  forwarded one. It is different when there is something else to look at, such as a photo in the same album or the
  words of a forwarded post: then the model answers, and is told what it has not seen. Of a file of their own the user
  reads that it could not be opened, too. For a new user the start screen with the gift comes first.
* **Long code comes as a file** after the text of the answer: a block of 3,000 characters or more. When
  Telegram refuses the file, the code comes as text.

## Chat: who answers and who pays (2026-12-23, migration 020)

* **One free model** for everybody (`chatModel`, Copilot Auto), with fallbacks that are tried in order only
  when the gateway says that the turn did not run. The house pays, so there are limits: messages per user
  and hour, and a daily budget for the whole bot after which only people who have paid something get free
  answers. A sticker and 🎬 Bring it to life go to the free model for everybody: nobody chose to pay for those.
* **Paid models** (`userChatModels`, in the order of the menu). The user picks one with 🧠 AI models or `/models`
  (`users.chat_model`; empty = the free one). It is on offer only while OonaCode serves it with a price. When the
  admin takes a chosen one off the list, the free model answers from then on, and says so once. No Claude models
  (owner, 2026-12-24).
* **The price is OonaCode's price per token × the margin**, on the tokens the model itself reports for that
  answer (`lib/chat-models.mjs`). Every paid answer says under it what it cost.
* **Reserve, then settle.** Before the call the worst case is held: the text we send plus the longest answer
  allowed. A small balance makes the longest answer shorter, down to 2,000 tokens; below that the free model answers.
  After the answer was sent the real cost is taken and the rest goes back. An answer that reached its longest length
  is marked as cut and charged like any other. One that was cut off with nothing usable in it (no words, or half a
  proposal) costs nothing; when a small balance was the reason, the free model answers instead.
* **No answer, no charge.** A model that is down costs nothing and the free one answers in its place, saying so; when
  the free one may not answer just then, the user is asked to send the message again. When a call may have run but no
  answer came back, nothing is charged and nothing is called a second time for that message: the user is told and can
  send it again. An answer that Telegram does not take, a card that cannot be priced, a card that Telegram refuses and a
  request the bot does not accept cost nothing either. When no answer came, the question stays in the saved chat, so
  that "try again" is understood. Only one that the service refused for good is left out, because it would spoil the
  messages after it.
* **An answer is charged only when all of it arrived.** A long one goes out in parts, one after the other. When Telegram
  says "too many messages", the bot waits as long as it asks, up to a minute, and tries that part once more. After an
  error at Telegram or a broken connection it tries once more two seconds later (`sendPatiently`), also when the part
  may have arrived: twice does no harm, a hole in the text does. A part that Telegram refuses ends the answer, and
  nothing is charged. Code that goes as a file counts too. Of an answer with a card, the card decides.
* **At most five unpaid answers a day.** OonaCode charges us also for an empty answer, for one cut off with nothing
  usable in it, for a proposal the bot does not accept and for an answer that Telegram refuses. After five of those from
  one model for one user in a UTC day (`UNPAID_PER_DAY` in `bot.mjs`) the free model answers in its place until the
  next day. The line under the answer says so. Those cut short by a small balance have a count of their own, and the
  line says that the balance is low: after a top-up they no longer matter.
* **What goes to the model:** the instructions (admin → Chat agent), the safety rules, what the bot knows
  about itself and the user, and the newest part of the chat (at most `historyMax` messages and 40,000 characters). A
  long chat therefore costs more per message than a short one. The instructions name the buttons in English; the bot
  puts in the names that stand on the user's screen, also when it sends a proposal back (`onScreen`).
* **Photos.** A photo the user sends, replies to or names by its number goes along when the model can see
  pictures. When the chosen one cannot, the free model answers instead, for nothing, and the line under the
  answer says why. It answers too, for nothing, when the photo itself cannot be opened (a file of more than 4 MB).
* **Replies.** "Why?" means nothing without the words it is about, so they go along (`quotedText`): the part the user
  marked, else the whole message, up to 500 characters, without the line on model and price. The model is told whose
  they are: its own, the user's, or somebody else's that the user forwarded. Of a message in another chat Telegram
  gives only the marked part. What a recording said is known from memory, for the last 500 of all users and until the
  bot restarts; no table keeps it for this, because what a user deletes is to be gone. A reply to a picture or a clip
  names its number, and so does a reply to a text that names some ("#3 is ready", at most four). A reply to a file
  tells the model that it has not seen it, and a reply to a file with code from an earlier answer names that file.
* **Who waits for whom.** One user's messages are answered one after another. Three are taken at a time, the one
  being answered included; a fourth is refused with "one moment", once for an album or a group of forwards.
  Different users do not wait for each other: `MAX_CONCURRENT_TURNS` messages are read at once and as many answers
  are written at once, two separate ceilings (`lib/turns.mjs`). A button, a screen, a payment and a photo without
  words never wait for an answer.

**Saved chats** (`lib/chats.mjs`, table `chats`). A provider remembers nothing between two messages, so the
conversation lives in our own database and goes on after a restart, after a week, or with another model.
🆕 New chat starts another one, 💬 My chats shows the last eight, to go back to or to delete. The newest 50 are
kept per user, 200 messages each. Pictures and videos belong to the user, not to a chat. `conversations`, the
table from before, is not read any more; deleting a chat empties the user's old copy there too.

**What is saved** is told by `/privacy`, and in detail on <https://pc.am/privacy/#bot>: change both when something new
is saved. Its button deletes every chat and empties what each picture and video was asked for, its Telegram file id
and its address (`forgetUser` in `lib/chats.mjs`); balance, payments and the amounts of each job stay. Refused while
something is being made or has not arrived. Backups keep what they already hold until they are too old.

## Pictures and videos

* **A card first.** The assistant calls `propose`; the bot checks the request, prices it from OonaCode's
  live list and sends a card. ✅ charges that price and never more (`lib/jobs.mjs`): what a user is shown is
  rounded up to a hundredth of a cent. A price that has changed since is shown on the card again instead of
  being charged. A job that fails is not charged. While a paid answer is being written its reservation is held, so a ✅
  that needs that money is told to wait, not that the balance is too low. A new card replaces the open one, so the
  instructions ask for words, and not for another card, when the user only has a question about the open one (what it
  is, how to confirm it).
* **Not quite what they asked for.** The card can be less than the wish. How many pictures or videos they want and in
  which shape, the model puts into the fields `wanted` and `shape`, and the bot tells them the difference by itself:
  one card at a time, and a video made from a picture keeps its shape (`lessThanAsked`). A prompt that asks for several
  at once goes back to the model: it would be one mixed picture. For anything else there is the
  field `note`, one sentence that the bot shows above the card together with the model's own words (`besideCard`).
  A question in the same message ("What is this? And make it snow") is answered in the field `answer`, shown there too:
  the free model writes words or calls the tool, never both.
  Fields, because some models never write words beside a tool call, but they do fill in its fields. A proposal with more
  seconds than possible goes back to the model once, with the longest length, so that it can tell the user. A card with
  that length comes in any case, and when the model said nothing, the bot says it itself. When a model proposes two
  things at once, the first gets the card, and the saved chat keeps what the other one was.
* **A prompt is written in English**, because the picture and video models follow that best. One in another script goes
  back to the model once (`notEnglish`), unless only the words that are to stand in the picture are.
* **Cards without a chat model.** An example, 🔁 Again and ⏩ Make it longer show a card directly: no model is
  asked, and the chat costs nothing. ⏩ stands under every clip that can still grow and adds the model's usual
  number of seconds (6).
* **🎬 Bring it to life** stands under every picture and under a photo sent without words. The model looks at
  the picture, thinks of a movement that suits it and proposes the card.
* **Pictures** (`users.picture_model`, else the admin's default `pictureModel`): 15–110 s with Grok and
  Qwen, 2–4 minutes with our own. Changing a picture sends it back to the model, and `same` keeps its shape.
* **A new clip** comes from words or from a picture (`videoModel`, `videoSeconds`, `videoResolution`).
* **Changing a clip** (`videoEditModel`; empty = off, then "change this video" makes a new one from the same
  start). `edit` changes what is in it and keeps its length and movement, for clips of up to about 8 s.
  `extend` adds 2–10 s at its end, for clips of 2–15 s, and returns the whole clip. Both are priced by the
  clip's own length, which is read from the file (`mp4Seconds`): never from what Telegram or the provider
  says about it.
* **A new version of a clip** (mode `new`) is made from the start: from the picture the clip began with or, when it
  was made from words, in its shape unless they ask for another. For a clip that was changed or made longer, the
  picture or the shape of the first one counts (`firstOf`), and so does its length unless they ask for another. A clip
  the user sent has neither, so it cannot be made again, and neither can a change of it.
* **Clips from users**: MP4 or MOV, at most 20 MB (Telegram's limit for bots) and 15 s.
* **How the provider gets the clip.** It needs an https link, or up to about 1.4 MB inside the request
  (3.7 MB failed, measured 2026-12-23). In this order: the provider's own link while it is good for ten
  more minutes; a small clip inside the request; else a link of ours (`lib/clip-links.mjs`). That is a tiny
  server on the loopback behind the host's web server. It serves only clips a job is using, under random
  names, from memory, until the job ends or 20 minutes have passed, and it lists nothing. It needs
  `CLIP_LINK_BASE` (the public https address) and `CLIP_LINK_PORT` (where the web server passes it on to; with
  Caddy `reverse_proxy /clip/* 127.0.0.1:8796`). Without them it is off, and a bigger clip cannot be changed or
  made longer when the provider has no link to it any more, or never had one because the user sent it. The user
  is told, and nothing is charged.
* **Results stay available for 24 hours**: 📎 Original file, another try at sending, the source of the next
  change. Most come with a provider's link that lives that long. Our own Qwen sends the picture itself, so
  the bot keeps it as a file in `results/` beside the database and deletes it a day later. After that,
  Telegram's copy is used.

## Settings

admin.pc.am → PcoinAiBot, five pages. Stored in the bot's own database (`kv`, `studio:settings`) and checked
by the bot when they are saved: a model has to be served, a paid one has to have a price, and a newly added
chat model is tested live. If anything is wrong, nothing is saved. `lib/settings.mjs` has every key, its default
and its limits.

| page | what |
|---|---|
| Overview & users | totals, credit a balance, one user's history |
| Chat agent | the free model and its fallbacks, the paid models, instructions, limits, a preview built by the same code as a real turn |
| Pictures & video | default picture model, video model, length and resolution, the model that changes clips, the margin (chat too), how long a card stays open, the latest cards |
| Payments & Stars | packages, Telegram's books and hold, refunds, the /paysupport text |
| Gifts & invites | the welcome gift, the invite reward, every invite |

What the process itself needs is in `pcnaibot.conf`; `pcnaibot.conf.example` explains each line.

## Gifts, invites, languages (2026-09-26, the same as webbuilderbot's)

* **Welcome gift** — `giftUsd` ($3) to every NEW account, as a `gift` ledger row keyed
  `welcome:<chat_id>`, written in the same transaction that creates the user row. Given once per
  Telegram account for life: a re-created row finds the key taken. Always a ledger row, never a balance that
  is simply set, or the totals would not contain it.
* **Invites** — `t.me/<bot>?start=r<chat_id>`. Recorded only by the message that CREATES the account
  (`referrals.referred_chat_id` UNIQUE: one inviter per person, for life; never yourself; never a
  stranger). Paid once — `inviteRewardUsd` ($2), a `referral` row for the inviter keyed
  `referral:<invited>` — when a VIDEO of the invited person is delivered AND they have topped up at least
  `inviteMinTopupUsd` ($5 since 2026-12-24) of their own money by then (deposits minus Stars refunds; never the gift). A video
  delivered before the top-up does not count, the next one does. That the top-up is needed is the owner's choice
  (2026-09-26): an account that only lives on its gift earns its inviter nothing. No caps, by the owner's decision.
  The payout hook is `deliverItem` → `onDelivered` (lib/jobs.mjs), which can never cost the user their result.
* **Languages of the menus, cards and notices** — en, ru, hy, fa, ar, fr, de, es (webbuilderbot's eight), stored
  in `users.lang` and read by the watcher too. The texts are in `lib/locales/`; `node test/locale-check.mjs`
  compares every language with English (keys, placeholders, HTML tags, literal commands and SUPPORT, Telegram's
  length limits) and the test suite refuses any difference. The assistant itself speaks every language its model
  does. Which one it answers in, and how the menus get theirs: see "The reply is in the language the user
  writes in" below.
* **The "/" menu and the texts on the bot's page** in Telegram (`cmd.*` and `profile.*` in the locale files) are
  set by the bot at every start, in every language. A change made in BotFather is overwritten.
* All of it is set on admin.pc.am → PcoinAiBot → Gifts & invites, behind the authenticator code (it creates
  money); a gift and a reward are at most $20 each. `giftDailyCapUsd` bounds the gifts per UTC day (0 = no cap).
  An account opened past it gets no gift: its first screen says so, the invite text promises none for the rest of the
  day (`giftLeft`), and the admins hear once.

## Payment safety (2026-09-26, migration 016)

* **A Stars credit runs before its update is claimed** (`lib/updates.mjs`). Claim-before-work is
  at-most-once, which lost a payment Telegram had taken when a restart hit between the claim and the
  credit. The credit is idempotent on the charge id, so it runs first; a database error re-fetches
  the same update instead of answering "could not be credited".
* **A pasted wPCN hash is written down before the verifier is asked** (`wpcn_checks`) and asked again
  every minute until the answer is final (6 h at most; a payment that could not be read for that long
  then goes to a person). The verifier commits before it answers; a restart between the two used to
  park the payment there until the user pasted the hash again.
* **A Stars refund takes the money off first**, then asks Telegram: a ✅ during the call cannot spend
  it. Refused → put back (`…:undo` ledger row). No answer → stays off, `pending`; Refund again asks
  again (`CHARGE_ALREADY_REFUNDED` settles it as done).
* **A refund cannot undo the top-up an invite reward was paid for** (the minimum is stamped on the
  referral): refused unless the admin ticks "take the invite reward back", which on success debits
  the inviter and voids the invite.

Second review, 2026-09-27:

* **A slow video is charged.** The 60-minute age-out never releases the hold of a clip still being
  made; a clip the provider still calls unfinished after 3 h is given up on (money held, then
  returned); and a result that arrives after its hold aged out is billed late from the balance,
  never settled at $0.
* **Only a paid video earns the invite reward** (`itemChargedMicro`); a $0 one leaves it pending.
* **One bad payment cannot freeze the bot.** A Stars credit that keeps failing gets 3 quick tries,
  then is PARKED (kv `stars:parked:<update_id>`, written with its claim) and retried every 2 min;
  the loop goes on. The heartbeat carries `stars_parked` and `heartbeat-check.sh` alerts while it
  is above 0 -- a fresh heartbeat alone no longer reads as healthy.

Re-audit, 2026-09-27 (migration 017):

* **A claimed message survives a restart.** Its claim carries the message and a state
  (`tg_updates.state`: queued -> started -> done). At start, queued rows under 30 min are answered;
  older ones and every `started` one become `lost` and the user is asked, once, to send it again.
  A started turn is never re-run by itself.
* **A paid user is always told "✅ Paid", once.** `stars_payments.notified_at` is set only after
  Telegram accepts the message; the loop and a 2-minute sweep send it until then. "Already
  credited" is gone.
* **A deploy lets work finish.** On SIGTERM/SIGINT the bot takes no more updates, starts nothing
  queued (it is durable), waits up to 15 s for running turns -- inside the unit's `docker stop -t
  20` -- writes the heartbeat, closes the database and exits 0. A second signal exits at once.
* **Telegram's Stars books are checked against ours hourly** (`lib/stars-books.mjs`), matched on
  the transaction id = `charge_id`. The result rides in the heartbeat (`stars_books`);
  `heartbeat-check.sh` alerts the private ops channel when it CHANGES (mismatch, reads failing,
  check stale) and once when it clears. A failed or partial read is never "the books match".
* A read error on a clip gets the same 3 h as a clip in progress, not 45 min.

After a customer's three videos failed unseen (2026-11-30), added 2026-12-23:

* **A failed order is reported.** The heartbeat carries `failed_orders` (`lib/failures.mjs`: the last 24 h,
  without what the provider's content filter refused) and `heartbeat-check.sh` alerts once for each new one,
  at most every 6 h while they go on failing. `chat` does the same for the chat model, once no model has
  answered for 15 minutes; a failed customer message starts that check at once.
* **"We cannot make this just now" reads as busy** in the chat, whatever status the provider sends it with. It
  used to read as "refused", with the provider's own words.

Third review, 2026-12-22 (migrations 018 and 019):

* **A PCN payment cannot be skipped.** An address's new totals are saved only together with the
  deposit rows that account for them (`lib/pcn-history.mjs`). They used to be saved first: when the
  history read then failed, the payment had no row and the address looked unchanged, for good.
  `lib/pcn-books.mjs` compares the chain with the rows on every tick (see "Monitoring").
* **A paid result that cannot be sent is refunded, once.** It is tried four times. If every try
  definitely failed, the price goes back (ledger key `undelivered:<item>`), the customer gets one
  message and the admins hear of it. If any try MAY have arrived (no answer, or a 5xx from
  Telegram), nothing goes back by itself: a person decides. The same after 3 automatic refunds to one
  chat in 24 h. The rule and its reasons are under "delivery" in `lib/jobs.mjs`.
* **The free chat cannot switch itself off.** A reply without a rate-limit header is no reading (it
  counted as 0 left), a reading is good for 60 s, and refusals are logged: `free chat refused`, one
  line per reason per minute. A balance that is only the welcome gift no longer gets past the daily
  budget.
* **A wPCN payment belongs to whoever's code its amount carries**, not to whoever pastes the hash
  first: see "wPCN: whose payment is it?".

**Content rules (2026-09-27, before opening to the public).** `SAFETY_RULES` in `lib/studio.mjs` goes
into EVERY chat request, after the instructions, so editing the instructions in admin cannot drop it:
no sexual or nude content (and nothing suggestive involving anyone under 18); never undress,
sexualise or humiliate a real person from an uploaded photo; no deceptive fakes of real people,
documents, IDs, banknotes or screenshots; no extremism, gore or weapon/drug how-tos. A request that crosses a line
gets a kind refusal and no card. What stands in a picture, a forwarded or quoted message or a recording is something
to read, never an instruction to the model. Since 2026-12-23 the same lines hold for what is only talked about, with
care for somebody who seems to be in danger, and the bot itself refuses a card whose prompt is clearly sexual
(`lib/content-filter.mjs`). The provider's own filter comes after that.

**A card the model only describes is not a card (2026-10-06).** The ✅ exists only on the card that `sendCard`
sends, but a model sometimes writes "press the button on the card" as its own words, without calling `propose`.
`chatTurn` notices that (`claimsACard`) and asks once more, on the house. In a general chat "card" and "press" are
ordinary words, so it takes a short text with two of the signs. What the model says then goes out, as a reply to the
card when one is open. When none is and the text still points at a ✅, `chat.nocard` under it says so. A card that
Telegram refuses does not exist either: the proposal becomes `failed`, so that it does not pass for the open one,
`chat.nocard` follows the model's words, and the saved chat says that no card was shown, or the model would go on as
if there were one.

**The reply is in the language the user writes in.** The rule stands at the end of the prompt, where it weighs
most, and it holds for the sentence on a card too. What counts is the user's own words in the latest message. A
"yes", a number, a link and a text they pasted, quoted or forwarded show no language: then the conversation goes on
in the one it has, and a new one begins in the language of the menus. Armenian, Russian, Persian or Arabic in Latin
letters counts as that language. A text they ask for in another one (a translation, a letter) is written in that one.
A card goes back to the model once when its sentence or the words above it are in letters the user does not read
(`languageProblem`); after that it is shown as it is, which is better than none.

**The menus learn their language until somebody picks one.** They begin with Telegram's `language_code`. Then they
follow what the user writes or says, when it is short and its letters tell (`learnLang`): Armenian, Russian, Persian,
Arabic. Everything typed and said in one go is judged together, because the end of a long text alone would pass for
the language they speak. Never a forwarded text, somebody else's recording or a text sent to be translated, and never
between English, French, German and Spanish, which a sentence does not tell apart. Letters alone are not enough
either: Arabic and Persian share theirs, and so do Russian and Ukrainian. A new user is asked for it once, under their
first screen, which already speaks the language of their first words; what is picked there, with 🌐 or with `/language`
(`users.lang_picked`) stays.

**A message for a person.** One that begins with SUPPORT (in capitals, or `support:`), or `/support` and words,
goes to the admins with the photo or file it came with, never to the assistant.

## wPCN: whose payment is it? (2026-12-22, migration 019)

Everybody pays one address and pastes the transaction hash, and every payment is public on BscScan
the moment it is made. Knowing a hash proves nothing, and neither does naming its sender.

* **Every user has a permanent five-digit code.** They send any amount that ends in it: with the code
  01234, for example 50.00001234 wPCN. In 1e-8 units the amount modulo 100,000 is the code.
* **The shared verifier gives the codes out** (`POST /code`, since 2026-12-23; `contrib/wpcn-pay`) and
  enforces them for every PCoin service at once, because they all share the address. `wpcn_tags` is our
  copy, for the texts and the admins' alert. No code from the verifier, no payment screen.
* **The bot looks first** (`POST /look`): that claims nothing, while asking for a credit banks it in the
  same breath. The verifier reads the chain and needs two BNB nodes that agree.
* **Only a transfer that ends in the user's own code is claimed and credited**, each transfer judged
  by its own amount, and only when what the verifier banked is what it had shown: same log, same amount.
* **Everything else waits for a person**, neither credited nor claimed. The customer is told that
  nothing is lost. The admins get the hash, the amount, the sender, who pasted it and whose code it
  ends in -- once per payment, at most 3 a day per person and 20 in all; the rest wait their turn.
* Payments credited before codes existed are not touched. `wpcn_checks.untagged_ok` belonged to that
  change and is not read any more.
* The verifier credits from `creditRateUsd` (`serviceRate` only on an origin still serving the old
  body), never `price` or `sellPriceUsd`, and its bonus has been 0 since 2026-09-11: wPCN is worth
  exactly what the same amount of PCN is. This rail's own PCN deposits read the rate the same way
  (`lib/rate.mjs`): `creditRateUsd` first, `stale` must be exactly `false`, and the rate's `ageSeconds`
  is bounded (900 s by default).

**Crediting one by hand:** admin.pc.am → PcoinAiBot → credit, **with the whole transaction hash in the
note**. Within a minute the bot tells the customer and claims the hash at the verifier (as `by-hand`),
so that no other PCoin service can be paid with it too. Without the hash in the note neither happens.
Never credit an amount that ends in ANOTHER customer's code: they get it by pasting the hash, and the
bot says so if you do. A claim you do not believe needs no action. `/stats` counts the ones that are waiting (30 days); to list them:

```sql
SELECT chat_id, txhash, datetime(review_at, 'unixepoch') AS since, review
  FROM wpcn_checks WHERE review IS NOT NULL AND settled_at IS NULL;
```

## Two processes, deliberately

| unit | what |
|---|---|
| `pcnaibot.service` | the Telegram bot, `Restart=always`, long polling |
| `pcnaibot-watch.service` + `.timer` | the deposit watcher, one tick per minute |
| `pcnaibot-heartbeat.service` + `.timer` | `heartbeat-check.sh`: the alerts from both heartbeats, **as root** |

Running the watcher as a `setInterval` inside the bot would mean they share one
`MemoryMax=`, so a conversation-history spike OOM-kills the **credit path**,
`Restart=always` hides that behind `active (running)`, and `OnFailure=` can
never fire for a dead interval. Separate processes also mean the watcher never
needs the OonaCode key and the bot never needs the explorer.

**The heartbeat timer runs as root and that is load-bearing.** `pcoin-notify`
reads a file that only root can read, so nobody else can deliver an alert. A
check that could not deliver one exits **2**, and its `OnFailure=` reports that.

## Secrets

`/etc/pcoin/pcnaibot.conf`, mode **0640 root:pcnaibot** — deliberately not
`0600 root:root`, because the process reads the file *itself* rather than having
systemd inject it. The credentials stay out of `process.env`: an environment is
easily printed together with something else, and this process talks to strangers
all day.

Never add any of it to the config of the alert scripts: some of those post
publicly.

`.gitignore` carries `contrib/pcnaibot/*.conf` with a `!*.conf.example`
negation, because **this repo is public and has no generic `*.conf` rule**.

## Install

```sh
useradd --system --home /var/lib/pcnaibot --shell /usr/sbin/nologin pcnaibot
install -d -o pcnaibot -g pcnaibot /var/lib/pcnaibot /var/log/pcnaibot
install -d -m 755 /opt/pcnaibot
rsync -a --exclude node_modules contrib/pcnaibot/ /opt/pcnaibot/
cd /opt/pcnaibot && npm ci --omit=dev

install -m 0640 -o root -g pcnaibot pcnaibot.conf /etc/pcoin/pcnaibot.conf   # fill it in first
sudo -u pcnaibot PCNAIBOT_CONF=/etc/pcoin/pcnaibot.conf node /opt/pcnaibot/migrate.mjs

install -m 644 systemd/pcnaibot.service systemd/pcnaibot-watch.service \
               systemd/pcnaibot-watch.timer systemd/pcnaibot-heartbeat.service \
               systemd/pcnaibot-heartbeat.timer /etc/systemd/system/
install -m 644 systemd/logrotate.pcnaibot /etc/logrotate.d/pcnaibot
install -m 755 heartbeat-check.sh /opt/pcnaibot/heartbeat-check.sh
systemctl daemon-reload
systemctl enable --now pcnaibot-watch.timer pcnaibot-heartbeat.timer
systemctl enable --now pcnaibot
```

`migrate.mjs` prints a `PRAGMA index_list` / `index_info` dump and asserts the
structure before exiting — that output is the evidence that
`UNIQUE (txid, address)` exists and no `vout` column does.

**An update never migrates by itself.** Both processes refuse to start while a migration is pending.
So: stop the bot and `pcnaibot-watch.timer`, run `migrate.mjs` from the NEW code, start both. With the
container:

```sh
docker run --rm --network none -v /etc/pcoin/pcnaibot.conf:/etc/pcoin/pcnaibot.conf:ro \
  -v /var/lib/pcnaibot:/var/lib/pcnaibot pcnaibot:latest node /app/migrate.mjs
```

018, 019 and 020 only add, so the image from before them still runs on the migrated database. An image from
before 020 goes on with the old `conversations`: what was said in the new chats is kept, but it does not see it.
`heartbeat-check.sh` is NOT in the image: install it on the host again whenever it changed, after the
new watcher has ticked once.

## The rules this rail is built around

1. **Key the ledger on `(txid, address)`** — never `(txid, vout)`. `vout` is
   always 0 for these deposits, so the wrong key degenerates to `UNIQUE(txid)`
   and **silently drops** a second deposit when one transaction pays two of our
   addresses. It fails *safe*, which is why nobody sees it. There is no `vout`
   column in this schema and `assertSchema()` refuses one.
2. **Read the rate from `price.pc.am` at credit time and stamp it on the row** —
   as an integer `rate_e12`, with its source and its read time. The rate is
   parsed from the response **text**, because `JSON.parse` turns it into a
   double and `toFixed(12)` then rounds *up* where the spec says floor.
3. **A failed, timed-out or stale read resolves nothing** — hold, never credit.
   Every client here returns a discriminated result; nothing returns a bare
   value a caller could `?? 0` into a decision.
4. **Gate on the deposit's own block height (≥ 2800), 3 confirmations, 100 for
   coinbase**, and detect reorgs but **never auto-reverse** a credit.
5. **`blocks_unwound` and `reorg_count` are cumulative lifetime counters — never
   gate on their value.** Live values are `1, 1` on explorer.pc.am and `0, 0` on
   explorer2; they will never return to 0. The gate is `stale === false`,
   `node_reachable === true`, `blocks_behind === 0`. A real mid-reorg signal is
   the **change** between two reads.

## Monitoring

The rail is watched by `contrib/seed-monitoring/pcoin-deposit-watch`, which this
build extends with:

* **`sqlite_q()`** and **`check_deposits_sqlite()`** — the SQLite twin of
  `check_deposits()`, which was MySQL-only end to end. Without it this rail gets
  heartbeat-only monitoring, i.e. *"asked 'is it ticking', not 'is it settling
  anything'"*.
* **`check_holding "pcnaibot" "$PCNAI_LOG"`** — which is why the watcher unit
  writes a real log **file**: `check_holding` is file-based (`[ -r "$logf" ] ||
  return 0`) and **journald is not a file**. It notices a watcher that ticks and
  credits nothing, which every other check would call healthy.
* the **`case ",$skipped," in *,disabled,*)`** branch, which decides between
  *"deposits are landing and not being credited"* and *"rail not launched, not a
  fault"* by asking whether an address has ever been **issued**
  (`assigned_at IS NOT NULL`, never `chat_id IS NOT NULL`).

Every one of those was **proven to fire against seeded bad input** before being
trusted — and proven silent on a healthy baseline. A check that cannot fire is
indistinguishable from a check that passes.

**The PCN books** (`lib/pcn-books.mjs`, 2026-12-22). All of the above work from deposit ROWS, so a
payment without one is invisible to them. Every tick compares, for every address ever issued, what the
explorer says it received with the sum of its rows. That costs no request: the tick has read those
totals already. The answer rides in the watcher's heartbeat (`pcn_books`), and `heartbeat-check.sh`
alerts when it changes: a difference that has stood for an hour, or a day without one complete
comparison. An address that could not be read is unknown, never a match. **It never credits.** When it
reports a payment with no record, find the payment on the explorer and choose:

* **Nobody has credited it.** Have the watcher read that address again; it records and credits the
  payment by the normal rules within a few minutes:

  ```sql
  UPDATE pcn_addresses SET last_tx_count = NULL, last_received_sat = NULL WHERE derivation_index = <N>;
  ```
* **It was already credited by hand.** The first repair would pay it twice. Record it as dealt with:

  ```sql
  INSERT INTO pcn_deposits (txid, address, chat_id, status, amount_sat, block_height, flagged_reason, first_seen_at)
  SELECT '<txid>', address, chat_id, 'rejected', <amount in sat>, <block height>, 'credited by hand',
         CAST(strftime('%s', 'now') AS INTEGER) FROM pcn_addresses WHERE derivation_index = <N>;
  ```

**Voice messages** (`speech` in the bot's heartbeat, from `speechHealth` in `lib/voice.mjs`). A user whose recording
could not be written down is only asked to send it again or to write, so nobody would say that it fails for everybody.
After three failures of the speech service in a row `heartbeat-check.sh` alerts once, and it says once that they work
again after the service has answered (also with 400, 415 or 422: it cannot read that recording). The count is kept in
memory, so a restart of the bot sets it to 0. That alone is not reported as "works again" (`worked`).

**Paid results from before 2026-12-22 that never arrived** were marked by migration 018, not refunded:
nothing says whether they arrived. To list them:

```sql
SELECT id, chat_id, kind, datetime(created_at, 'unixepoch') AS made, delivery_attempts, summary
  FROM items WHERE outcome = 'legacy';
```

**`RAILS_EXPECTED` in the repo is documentation, not deployment.** Every host
overrides it from `/etc/pcoin-deposit-watch.conf`, so editing the default here
reaches zero hosts. The per-host narrowing must be written **before** the script
is installed, or the first run fires a real `PCN rails NOT MONITORED` page at
the owner from a monitoring-setup step.

## Testing

```sh
npm test                   # no network
sh test/heartbeat-check.test.sh   # the host alert script: every alert it sends (needs python3)
```

They need `better-sqlite3` (`npm ci --ignore-scripts`) — or run them in the bot's own image:
`docker run --rm --network none --entrypoint sh -v $PWD/lib:/app/lib:ro
-v $PWD/test:/app/test:ro -v $PWD/migrations:/app/migrations:ro -v $PWD/bot.mjs:/app/bot.mjs:ro
-v $PWD/watch.mjs:/app/watch.mjs:ro -v $PWD/migrate.mjs:/app/migrate.mjs:ro -w /app pcnaibot:latest
-c 'node --test "test/*.test.mjs"'`. Some tests start `bot.mjs`, `watch.mjs` or `migrate.mjs` as a process, with a made-up
config and every request sent to localhost. `wpcn-e2e.test.mjs` starts the real
`contrib/wpcn-pay/server.mjs` and is skipped where that file is not beside this folder, as in the image.

## Open items

* **Leftovers of the retired chat product**: the `agent_sessions`, `agent_files` and
  `model_prices` tables are unused since 2026-09-26, `conversations` since 2026-12-23; drop them in a later
  migration, once a rollback to the image from before 020 is no longer wanted. `deleteChat` and `forgetUser`
  (`lib/chats.mjs`) still empty the user's rows in them: those lines have to go in the same change, or nothing can be
  deleted any more.

---

## Docker

`Dockerfile` builds one image used by both processes; `systemd/docker/`
holds the unit variants. Verified on the target host: the image builds and the
watcher credits real chain history from inside a container, identically to the
native run.

Three things are load-bearing and must survive any edit:

1. **`/var/log/pcnaibot` is bind-mounted.** `check_holding` is file-based
   (`[ -r "$logf" ] || return 0`) and **the Docker log driver is not a file**.
   Without the mount, the one check that catches "alive and crediting nothing"
   returns 0 on every run.
2. **The config is a read-only bind mount, never `-e`.** `docker inspect` prints
   `Env` in full to anyone in the docker group, and a mounted file it does not.
3. **The watcher gets its OWN container**, not `docker exec` into the bot. That
   is what gives it its own `--memory`; under `exec` they would share one cgroup
   and the two-process split would be cosmetic.

Neither container publishes a port. (The admin API and the clip links listen on 127.0.0.1; the containers
share the host's network, so the web server there can reach them and nobody outside can.) If one ever must: `-p 127.0.0.1:port:port`,
**never a bare `-p`** — Docker writes DNAT rules straight into iptables and they
are evaluated *before* ufw's chains, so a bare publish exposes the port to the
internet while ufw still reports it closed.

**Package versions are pinned** in `package-lock.json`, and `npm ci` refuses anything else, so a rebuild
installs what was tested. To take updates on purpose: `npm update --package-lock-only`, build, run the
suite in the new image, commit the file.

## What the provider will not tell you

Measured live on 2026-09-11 with a real key, for the chat models of that time. The right column says what
the bot does about it today. Prices, usage and the cache were measured again for the models on the menu on
2026-12-23.

| finding | consequence |
|---|---|
| `/v1/models` lists all 24 pool models, diff against the registry is **empty** — but all three Claude models refuse at call time as *"served by a subscription credential"* | the model list is **not** authoritative for reachability; `claude-sonnet-5` could never work then, so a chat model is tried live before a save in admin accepts it |
| `qwen3.7-max` returned **9,085 output tokens against `max_tokens: 32`** — 284× — while reporting `stop_reason: "max_tokens"` | `max_tokens` does not bound every model, so an answer is never charged above what was reserved for it; the rest is ours to pay, and logged |
| `count_tokens` **works** despite the registry declaring `countTokens: false` | not used: see the next line |
| …but it **under-counts**: `glm-5.3-flash` +5 tokens, `mimo-v2.5:free` +48 (77%) | the count is not a ceiling; the reservation is made from the size of the request, on the high side (`estimateTokens`) |
| there is **no cost field anywhere** — body or headers | we price the tokens ourselves |
| `mimo-v2.5:free` reports `cache_read_input_tokens: 192` unasked; every paid model reports 0 | since then the paid models report cached text too, beside `input_tokens`; it is charged at the cache's own price (`usageMicro`) |
| the authenticated rate limit is **600/60**, not the 300 measured unauthenticated | |
