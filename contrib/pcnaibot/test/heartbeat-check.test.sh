#!/bin/sh
# Tests for heartbeat-check.sh's Stars books and PCN books rules. Sends nothing: NOTIFY is a fake
# that records what WOULD have been sent. Run on any box with python3:  sh test/heartbeat-check.test.sh
set -u
HERE=$(cd "$(dirname "$0")/.." && pwd)
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
cat > "$T/notify" <<'EOF'
#!/bin/sh
printf '%s\n' "$1" >> "$(dirname "$0")/sent"
EOF
chmod +x "$T/notify"
now=$(date +%s)
fail=0

# run <name> <expected subject regex or NONE> <stars_books json> <started_at>
run() {
  name=$1; want=$2; books=$3; started=$4
  rm -f "$T/sent" "$T/stars-books.alerted"
  printf '{"at": %s, "stars_parked": 0, "stars_books": %s, "started_at": %s}\n' "$now" "$books" "$started" > "$T/bot.json"
  printf '{"at": %s, "pcn_books": {"state": "ok"}}\n' "$now" > "$T/watch.json"
  NOTIFY="$T/notify" BOT_HB="$T/bot.json" WATCH_HB="$T/watch.json" STATE_DIR="$T" sh "$HERE/heartbeat-check.sh" >/dev/null 2>&1
  got=$(cat "$T/sent" 2>/dev/null || true)
  if [ "$want" = NONE ]; then
    [ -z "$got" ] && echo "ok   $name" || { echo "FAIL $name: sent '$got'"; fail=1; }
  else
    printf '%s' "$got" | grep -qE "$want" && echo "ok   $name" || { echo "FAIL $name: wanted /$want/, sent '$got'"; fail=1; }
  fi
}

H=3600
run "fresh ok check is quiet"                 NONE        "{\"state\":\"ok\",\"checked_at\":$((now - 600))}"   "$((now - 5*H))"
run "last check 4 h ago is stopped"           "has stopped" "{\"state\":\"ok\",\"checked_at\":$((now - 4*H))}" "$((now - 9*H))"
run "pending, bot up 1 h: given time"         NONE        '{"state":"pending","checked_at":null}'              "$((now - H))"
run "pending, bot up 4 h: stopped"            "has stopped" '{"state":"pending","checked_at":null}'            "$((now - 4*H))"
run "no books field, bot up 4 h: stopped"     "has stopped" 'null'                                             "$((now - 4*H))"
run "no books field, no started_at: silent"   NONE        'null'                                               'null'
run "mismatch still alerts"                   "DO NOT MATCH" "{\"state\":\"mismatch\",\"checked_at\":$((now - 60)),\"problems\":[\"x\"]}" "$((now - 5*H))"

# pcn <name> <expected subject regex or NONE> <the watcher's pcn_books json, or empty for no field>
# Runs one after the other over the same state file, so "sent once, then once more when it clears"
# is what is tested.
rm -f "$T/pcn-books.alerted" "$T/stars-books.alerted"
printf '{"at": %s, "stars_parked": 0, "stars_books": {"state":"ok","checked_at":%s}}\n' "$now" "$now" > "$T/bot.json"
pcn() {
  name=$1; want=$2; books=$3
  rm -f "$T/sent"
  if [ -n "$books" ]; then printf '{"at": %s, "pcn_books": %s}\n' "$now" "$books" > "$T/watch.json"
  else printf '{"at": %s}\n' "$now" > "$T/watch.json"; fi
  NOTIFY="$T/notify" BOT_HB="$T/bot.json" WATCH_HB="$T/watch.json" STATE_DIR="$T" sh "$HERE/heartbeat-check.sh" >/dev/null 2>&1
  got=$(cat "$T/sent" 2>/dev/null || true)
  if [ "$want" = NONE ]; then
    [ -z "$got" ] && echo "ok   $name" || { echo "FAIL $name: sent '$got'"; fail=1; }
  else
    printf '%s' "$got" | grep -qE "$want" && echo "ok   $name" || { echo "FAIL $name: wanted /$want/, sent '$got'"; fail=1; }
  fi
}
one='{"state":"mismatch","problems":[{"key":"1000:5","text":"address #1000 (pc1qaa..aaaa): 0.00000005 PCN received"}]}'
more='{"state":"mismatch","problems":[{"key":"1000:5","text":"address #1000 (pc1qaa..aaaa): 0.00000005 PCN received, and it goes on receiving"}]}'
two='{"state":"mismatch","problems":[{"key":"1000:5","text":"a"},{"key":"1001:9","text":"b"}]}'
pcn "pcn: a matching check is quiet"          NONE             '{"state":"ok"}'
pcn "pcn: not finished yet is quiet"          NONE             '{"state":"pending"}'
pcn "pcn: a mismatch alerts"                  "DO NOT MATCH"   "$one"
pcn "pcn: the same mismatch alerts once"      NONE             "$more"
pcn "pcn: another address alerts again"       "DO NOT MATCH"   "$two"
pcn "pcn: 'cannot check' is its own alert"    "cannot be checked" '{"state":"unknown"}'
pcn "pcn: and is sent once"                   NONE             '{"state":"unknown"}'
pcn "pcn: a match again says so"              "match the chain again" '{"state":"ok"}'
pcn "pcn: and only once"                      NONE             '{"state":"ok"}'
pcn "pcn: a heartbeat without the check is not a match" "cannot be checked" ''

# Telegram refuses (pcoin-notify exits non-zero). Under `set -e` the first refusal used to end the
# whole check, and an alert nobody received was written down as told.
ok() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: wanted '$3', got '$2'"; fail=1; fi; }
once() {
  rm -f "$T/sent" "$T/tried"; rc=0
  NOTIFY="$1" BOT_HB="$T/bot.json" WATCH_HB="$T/watch.json" STATE_DIR="$T" sh "$HERE/heartbeat-check.sh" >/dev/null 2>&1 || rc=$?
}
told() { ls "$T" | grep -c alerted; }
lines() { cat "$1" 2>/dev/null | wc -l | tr -d ' '; }
cat > "$T/refuse" <<'EOF'
#!/bin/sh
printf '%s\n' "$1" >> "$(dirname "$0")/tried"
exit 1
EOF
chmod +x "$T/refuse"
rm -f "$T/pcn-books.alerted" "$T/stars-books.alerted"
printf '{"at": %s, "stars_parked": 2, "stars_books": {"state":"mismatch","checked_at":%s,"problems":["x"]}}\n' "$((now - 7200))" "$now" > "$T/bot.json"
printf '{"at": %s, "pcn_books": %s}\n' "$((now - 7200))" "$one" > "$T/watch.json"
once "$T/refuse"
ok "refused: all five alerts are tried"        "$(lines "$T/tried")" 5
ok "refused: the run fails, with 2"            "$rc" 2
ok "refused: nothing is written down as told"  "$(told)" 0
once "$T/nobody-home"
ok "no notifier on this host: the same"        "$rc $(told)" "2 0"
once "$T/notify"
ok "the next run sends all five"               "$(lines "$T/sent") $rc" "5 0"
once "$T/notify"
ok "and then not the two that are on record"   "$(grep -c 'DO NOT MATCH' "$T/sent")" 0
printf '{"at": %s, "stars_parked": 0, "stars_books": {"state":"ok","checked_at":%s}}\n' "$now" "$now" > "$T/bot.json"
printf '{"at": %s, "pcn_books": {"state": "ok"}}\n' "$now" > "$T/watch.json"
once "$T/refuse"
ok "an all-clear that is refused is kept"      "$rc $(told)" "2 2"
once "$T/notify"
ok "and sent by the next run"                  "$(grep -c 'again' "$T/sent") $(told)" "2 0"
once "$T/notify"
ok "a healthy bot: exit 0, nothing sent"       "$rc $(lines "$T/sent")" "0 0"

exit $fail
