#!/bin/sh
# Heartbeat staleness check for the PCoin AI bot.
#
# WHY THIS EXISTS SEPARATELY FROM OnFailure=:
# with Restart=always, a bot that dies and restarts every 30 seconds reports
# `active (running)` forever and OnFailure= never fires. A crash loop is
# invisible to systemd's own notion of failure. This notices.
#
# WHY IT RUNS AS ROOT:
# pcoin-notify reads /etc/pcoin/alert.conf, which is -rw------- root root. A
# non-root caller cannot deliver anything.
#
# AN ALERT COUNTS AS SENT ONLY WHEN pcoin-notify EXITED 0 (2026-12-22). One that
# did not arrive must not stop the checks after it -- under `set -e` it used to --
# and what keeps an alert from being repeated (the two *.alerted files) is written
# only after delivery, so the next run says it again. This run then exits 2.
set -eu

NOTIFY="${NOTIFY:-/usr/local/bin/pcoin-notify}"
BOT_HB="${BOT_HB:-/var/lib/pcnaibot/bot-heartbeat.json}"
WATCH_HB="${WATCH_HB:-/var/lib/pcnaibot/heartbeat.json}"
STALE_SECONDS="${STALE_SECONDS:-900}"
STATE_DIR="${STATE_DIR:-/var/lib/pcnaibot}"

now=$(date +%s)
problems=0
undelivered=0

log() { logger -t pcnaibot-heartbeat -- "$*" 2>/dev/null || printf '%s\n' "$*"; }

# tell <subject> <body> -- sets told=1 when the message is in the channel, else 0.
# Always returns 0: under `set -e` a failed send would end the whole check.
tell() {
    told=0
    if [ -x "$NOTIFY" ] && "$NOTIFY" "$1" "$2" >/dev/null 2>&1; then
        told=1
    else
        undelivered=$((undelivered + 1))
        log "NOT DELIVERED, the next run sends it again: $1"
    fi
}

alert() {
    problems=$((problems + 1))
    log "ALERT: $1 -- $2"
    tell "$1" "$2"
}

# read_at <file> -- prints the `at` value, or nothing if unreadable.
read_at() {
    [ -r "$1" ] || return 0
    python3 -c "import json,sys
try:
    print(json.load(open(sys.argv[1])).get('at',''))
except Exception:
    pass" "$1" 2>/dev/null
}

check() {
    label="$1"; file="$2"; hint="$3"
    at=$(read_at "$file")

    if [ -z "$at" ]; then
        # UNREADABLE IS NOT HEALTHY AND NOT DEAD. It is unknown, and it gets its
        # own message -- collapsing it into either direction is the mistake this
        # whole codebase is written against.
        alert "PCN bot heartbeat unreadable: $label" \
              "Could not read $label's heartbeat at $file. This is NOT proof it is down and NOT proof it is up -- the check itself failed. $hint"
        return
    fi

    age=$((now - at))

    # `at` is UNIX SECONDS. If it is ever milliseconds the age goes hugely
    # negative, which is never greater than STALE_SECONDS, so the staleness
    # check CANNOT FIRE and a dead process reads as healthy. That is webai's
    # 2026-09-06 bug; refuse to be quiet about it.
    if [ "$age" -lt -86400 ]; then
        alert "PCN monitor BROKEN: $label" \
              "$label's heartbeat 'at' is $at, which is far in the future -- almost certainly milliseconds instead of seconds. While that is true the staleness check CANNOT fire. Treat $label as unmonitored until fixed."
        return
    fi

    if [ "$age" -gt "$STALE_SECONDS" ]; then
        # Keep the VARYING QUANTITY out of the deduped text: pcoin-notify dedupes
        # on sha256(SUBJECT+BODY) with REPEAT_HOURS=6, so embedding a
        # minute-count that increments every run means the stamp never matches
        # and a genuinely down rail posts EVERY FIVE MINUTES until fixed --
        # which is how people learn to mute the channel.
        alert "PCN bot STOPPED: $label" \
              "No heartbeat for over $((STALE_SECONDS / 60)) min. $hint"
    fi
}

# A fresh heartbeat is not a healthy bot (review, 2026-09-27): a Stars payment Telegram took and the
# bot could not credit is PARKED and retried, and the bot says so here. Alert every run until it
# is credited. Unreadable is not zero -- read_field prints nothing and nothing is concluded.
read_field() {
    [ -r "$1" ] || return 0
    python3 -c "import json,sys
try:
    v=json.load(open(sys.argv[1])).get(sys.argv[2])
    print('' if v is None else v)
except Exception:
    pass" "$1" "$2" 2>/dev/null
}
parked=$(read_field "$BOT_HB" stars_parked)
case "$parked" in
    ''|0) ;;
    *[!0-9]*) ;;
    *) alert "PCN bot: $parked Stars payment(s) NOT CREDITED" \
             "Telegram took the Stars and the bot could not credit them; they are parked and retried every 2 min. journalctl -u pcnaibot | grep -i parked -- and see kv 'stars:parked:%' in the bot's database." ;;
esac

# Telegram's Stars books against ours (lib/stars-books.mjs, hourly, review 2026-09-27 item D).
# Alerts when the answer CHANGES -- a new mismatch, reads failing, or the check going stale -- and
# once more when it is ok again. STALE = no completed check for 3 h: either the last one is older
# than that, or none has completed since the bot started 3+ h ago ('pending' or a missing field
# from a bot that has been up that long -- follow-up to the 2026-09-27 review). A bot that has only
# just started is given the 3 h. The bot's own staleness is checked below.
BOOKS_SENT="$STATE_DIR/stars-books.alerted"
books=$(python3 -c "
import json, sys, time, hashlib
STALE = 3 * 3600
try:
    hb = json.load(open(sys.argv[1]))
except Exception:
    sys.exit(0)
b = hb.get('stars_books')
started = hb.get('started_at')
up = time.time() - started if isinstance(started, (int, float)) else None
if not isinstance(b, dict):
    if up is not None and up > STALE:
        print('stale|stale|no Stars books check has completed since the bot started %d h ago' % int(up / 3600))
    sys.exit(0)
st = b.get('state') or ''
ca = b.get('checked_at')
if st in ('ok', 'mismatch') and isinstance(ca, (int, float)) and time.time() - ca > STALE:
    st = 'stale'
elif st == 'pending' and ca is None and up is not None and up > STALE:
    print('stale|stale|no Stars books check has completed since the bot started %d h ago' % int(up / 3600))
    sys.exit(0)
probs = [str(p) for p in (b.get('problems') or [])]
detail = ''
sig = st
if st == 'mismatch':
    detail = '; '.join(probs[:5]) + (' (+%d more)' % (len(probs) - 5) if len(probs) > 5 else '')
    sig = 'mismatch:' + hashlib.sha256(json.dumps(sorted(probs)).encode()).hexdigest()[:16]
elif st == 'unknown':
    detail = '%s failed reads in a row: %s' % (b.get('failures'), b.get('last_error'))
elif st == 'stale':
    detail = 'the last completed check was %d h ago' % int((time.time() - ca) / 3600)
print(st + '|' + sig + '|' + detail.replace('|', '/').replace('\n', ' '))
" "$BOT_HB" 2>/dev/null || true)
if [ -n "$books" ]; then
    b_state=${books%%|*}; b_rest=${books#*|}; b_sig=${b_rest%%|*}; b_detail=${b_rest#*|}
    b_last=$(cat "$BOOKS_SENT" 2>/dev/null || true)
    case "$b_state" in
        mismatch|unknown|stale)
            if [ "$b_sig" != "$b_last" ]; then
                case "$b_state" in
                    mismatch) alert "PCN bot: Stars books DO NOT MATCH Telegram" \
                                    "$b_detail. Telegram has Stars our records do not show, or the reverse. admin.pc.am -> PcoinAiBot -> Payments shows both sides." ;;
                    unknown)  alert "PCN bot: Stars books check cannot read Telegram" \
                                    "$b_detail. This is NOT 'the books match' -- nothing is being compared." ;;
                    stale)    alert "PCN bot: Stars books check has stopped" \
                                    "$b_detail; it runs hourly. The comparison is not being made." ;;
                esac
                [ "$told" = 0 ] || printf '%s\n' "$b_sig" > "$BOOKS_SENT" 2>/dev/null || true
            fi ;;
        ok)
            if [ -n "$b_last" ]; then
                tell "PCN bot: Stars books match Telegram again" "The earlier Stars books alert has cleared."
                log "stars books match again (was: $b_last)"
                [ "$told" = 0 ] || rm -f "$BOOKS_SENT"
            fi ;;
    esac
fi

# What the chain says our PCN addresses received, against our own rows (lib/pcn-books.mjs, every
# watcher tick, 2026-12-22). A payment with NO row is invisible to every other check on this rail.
# Same shape as the Stars books above: an alert when the answer CHANGES, one more when it clears.
# 'unknown' is the watcher's own word for "no complete comparison for a day", and a heartbeat that
# does not carry the check at all is the same thing. A stopped watcher is caught by check() below.
PCN_SENT="$STATE_DIR/pcn-books.alerted"
pcn=$(python3 -c "
import json, sys, hashlib
try:
    hb = json.load(open(sys.argv[1]))
except Exception:
    sys.exit(0)
b = hb.get('pcn_books')
if not isinstance(b, dict):
    b = {'state': 'unknown'}
st = str(b.get('state') or 'unknown')
sig, detail = st, ''
if st == 'mismatch':
    probs = [p for p in (b.get('problems') or []) if isinstance(p, dict)]
    sig = 'mismatch:' + hashlib.sha256(json.dumps(sorted(str(p.get('key')) for p in probs)).encode()).hexdigest()[:16]
    detail = '; '.join(str(p.get('text')) for p in probs[:5]) + (' (+%d more)' % (len(probs) - 5) if len(probs) > 5 else '')
print(st + '|' + sig + '|' + detail.replace('|', '/').replace('\n', ' '))
" "$WATCH_HB" 2>/dev/null || true)
if [ -n "$pcn" ]; then
    p_state=${pcn%%|*}; p_rest=${pcn#*|}; p_sig=${p_rest%%|*}; p_detail=${p_rest#*|}
    p_last=$(cat "$PCN_SENT" 2>/dev/null || true)
    case "$p_state" in
        mismatch|unknown)
            if [ "$p_sig" != "$p_last" ]; then
                case "$p_state" in
                    mismatch) alert "PCN bot: PCN payments DO NOT MATCH the chain" \
                                    "$p_detail. Nothing was credited or changed by this check; a person must look. The repair is in contrib/pcnaibot/README.md, Monitoring." ;;
                    unknown)  alert "PCN bot: PCN payments cannot be checked against the chain" \
                                    "No complete comparison for a day. This is NOT 'everything matches' -- a payment with no record would not be noticed. See skipped= and unsettled= in the watcher's log." ;;
                esac
                [ "$told" = 0 ] || printf '%s\n' "$p_sig" > "$PCN_SENT" 2>/dev/null || true
            fi ;;
        ok)
            if [ -n "$p_last" ]; then
                tell "PCN bot: PCN payments match the chain again" "The earlier alert about PCN payments and the chain has cleared."
                log "pcn books match again (was: $p_last)"
                [ "$told" = 0 ] || rm -f "$PCN_SENT"
            fi ;;
    esac
fi

# Orders customers confirmed and did not get (lib/failures.mjs). One alert for each NEW one; while
# more keep failing, pcoin-notify holds the repeats back for 6 hours (ALERT_KEY). The file keeps the
# numbers already told; they leave the heartbeat after 24 hours by themselves.
ORDERS_SENT="$STATE_DIR/failed-orders.alerted"
orders=$(python3 -c "
import json, sys
try:
    f = json.load(open(sys.argv[1])).get('failed_orders')
    ids = [int(i) for i in f['ids']]
except Exception:
    sys.exit(0)
try:
    told = set(open(sys.argv[2]).read().split())
except Exception:
    told = set()
if [i for i in ids if str(i) not in told]:
    print(' '.join(map(str, ids)) + '|' + str(int(f['count'])) + '|' + str(f.get('last')).replace('|', '/').replace(chr(10), ' '))
" "$BOT_HB" "$ORDERS_SENT" 2>/dev/null || true)
if [ -n "$orders" ]; then
    o_ids=${orders%%|*}; o_rest=${orders#*|}; o_count=${o_rest%%|*}; o_last=${o_rest#*|}
    export ALERT_KEY="pcnaibot-failed-orders"
    alert "PCoin AI bot: a customer did not get an order" \
          "Orders that failed in the last 24 hours: $o_count. The newest: $o_last. A failed order is not charged. What to do: order the same thing yourself in the bot. If it fails too, the model is down at OonaCode: choose another one on admin.pc.am, PcoinAiBot."
    unset ALERT_KEY
    [ "$told" = 0 ] || printf '%s\n' "$o_ids" > "$ORDERS_SENT" 2>/dev/null || true
fi

# No chat model answers, the fallbacks included, for 15 minutes or more (the bot asks again every 10
# minutes while it fails): nobody can order anything. Once when it starts and once when it is over.
CHAT_SENT="$STATE_DIR/chat-model.alerted"
chat=$(python3 -c "
import json, sys, time
try:
    c = json.load(open(sys.argv[1])).get('chat')
    ok = c['ok']
except Exception:
    sys.exit(0)
if ok is True:
    print('ok|')
elif ok is False and time.time() - float(c.get('since') or 0) >= 900:
    print('down|' + str(c.get('why')).replace('|', '/').replace(chr(10), ' ')[:200])
" "$BOT_HB" 2>/dev/null || true)
case "$chat" in
    down*)
        if [ ! -f "$CHAT_SENT" ]; then
            alert "PCoin AI bot: the chat does not answer" \
                  "No chat model answers, the reserve models included (${chat#*|}). Customers get 'not available' and cannot order. What to do: test the models on admin.pc.am, PcoinAiBot, and put one that answers first. If none does, OonaCode is down or our key there is out of credit."
            [ "$told" = 0 ] || printf 'down\n' > "$CHAT_SENT" 2>/dev/null || true
        fi ;;
    ok*)
        if [ -f "$CHAT_SENT" ]; then
            tell "PCoin AI bot: the chat answers again" "The earlier alert about the chat has cleared. Nothing to do."
            [ "$told" = 0 ] || rm -f "$CHAT_SENT"
        fi ;;
esac

# Voice messages: three recordings one after the other that the speech service did not take. Each customer is only
# asked to send it again, so nobody would say that it is broken for all of them.
SPEECH_SENT="$STATE_DIR/speech.alerted"
speech=$(python3 -c "
import json, sys
try:
    s = json.load(open(sys.argv[1])).get('speech')
    n = int(s['failures'])
except Exception:
    sys.exit(0)
if n == 0 and s.get('worked'):
    print('ok|')
elif n >= 3:
    print('down|' + str(n) + '|' + str(s.get('why')).replace('|', '/').replace(chr(10), ' ')[:200])
" "$BOT_HB" 2>/dev/null || true)
case "$speech" in
    down*)
        if [ ! -f "$SPEECH_SENT" ]; then
            s_rest=${speech#*|}
            alert "PCoin AI bot: voice messages do not work" \
                  "The last ${s_rest%%|*} recordings could not be written down (${s_rest#*|}). Customers are asked to write instead. What to do: check that OonaCode still offers the speech model named in lib/media.mjs, and that our key there has credit."
            [ "$told" = 0 ] || printf 'down\n' > "$SPEECH_SENT" 2>/dev/null || true
        fi ;;
    ok*)
        if [ -f "$SPEECH_SENT" ]; then
            tell "PCoin AI bot: voice messages work again" "The earlier alert about voice messages has cleared. Nothing to do."
            [ "$told" = 0 ] || rm -f "$SPEECH_SENT"
        fi ;;
esac

check "pcnaibot (telegram)" "$BOT_HB" \
      "systemctl status pcnaibot -- note Restart=always means a crash loop still reports active (running)."
check "pcnaibot (watcher)" "$WATCH_HB" \
      "systemctl list-timers pcnaibot-watch.timer -- 'systemctl start pcnaibot-watch.service' runs one tick."

[ "$problems" -gt 0 ] || log "pcnaibot heartbeats healthy"
# 2 and not 1: pcoin-unit-failed reads 1 from this unit as "found something stuck".
[ "$undelivered" -eq 0 ] || exit 2
exit 0
