#!/bin/bash
# Tests for miner-watchdog.sh with a fake node, systemctl and journal. Linux only: it reads /proc.
#
#   bash contrib/fleet-health/test_miner_watchdog.sh [another-copy-of-the-script]
set -u
SCRIPT="${1:-$(cd "$(dirname "$0")" && pwd)/miner-watchdog.sh}"
T="$(mktemp -d)" || exit 1
trap 'rm -rf "$T"' EXIT
export FAKE="$T/fake"
H="$T/home"
LOG="$H/.local/state/pcoin-watchdog.log"
mkdir -p "$FAKE/bin" "$H/.local/share/pcoin/bin" "$H/.pcoin"

cat > "$FAKE/bin/systemctl" <<'EOF'
#!/bin/bash
case "$2" in
    is-active) s="$(cat "$FAKE/state-$3")"; echo "$s"; [ "$s" = active ] ;;
    restart)   echo "$3" >> "$FAKE/restarted" ;;
esac
EOF
printf '#!/bin/bash\ncat "$FAKE/pid"\n' > "$FAKE/bin/pgrep"
printf '#!/bin/bash\ncat "$FAKE/journal"\n' > "$FAKE/bin/journalctl"
cat > "$H/.local/share/pcoin/bin/bitcoin-cli" <<'EOF'
#!/bin/bash
[ "$1" = "-datadir=$HOME/.pcoin" ] && [ "$2" = getblockchaininfo ] && cat "$FAKE/chain"
EOF
chmod +x "$FAKE/bin/"* "$H/.local/share/pcoin/bin/bitcoin-cli"

fails=0
# what, the units it has to restart, what the log's new part has to say ('' = nothing at all)
check() {
    : > "$FAKE/restarted"
    before="$(stat -c %s "$LOG" 2>/dev/null || echo 0)"
    HOME="$H" PATH="$FAKE/bin:$PATH" PCOIN_DATADIR='' PCOIN_CONF='' PCOIN_WATCHDOG_LOG='' bash "$SCRIPT"
    got="$(tr '\n' ' ' < "$FAKE/restarted")"
    said="$(tail -c +"$((before + 1))" "$LOG" 2>/dev/null)"
    if [ "${got% }" = "$2" ] && { [ -n "$3" ] && [[ "$said" == *"$3"* ]] || [ -z "$3$said" ]; }; then
        echo "  ok   $1"
    else
        echo "  FAIL $1: restarted '${got% }', said '$said'"
        fails=$((fails + 1))
    fi
}
solo() { printf 'PAYOUT_ADDRESS=pc1qtest\nTHREADS=2\n' > "$H/.pcoin/miner.conf"; }
pool() { solo; echo 'POOL_URL=pool.example:3333' >> "$H/.pcoin/miner.conf"; }
chain() { printf '{\n  "blocks": 5,\n  "initialblockdownload": %s,\n  "pruned": false\n}\n' "$1" > "$FAKE/chain"; }

echo active > "$FAKE/state-pcoind.service"
echo active > "$FAKE/state-pcoin-miner.service"
echo 999999999 > "$FAKE/pid"        # no such process: nothing hashes
: > "$FAKE/journal"

solo; chain true;           check 'solo and still syncing: left alone' '' 'still syncing'
rm "$FAKE/chain";           check 'solo and the node does not answer: left alone' '' 'does not answer'
chain false;                check 'solo, synced, nothing hashes: the supervisor is restarted' pcoin-miner.service 'restarted pcoin-miner'
                            check 'and not again within 30 minutes' '' 'waiting rather than looping'
rm "$LOG"
pool; chain true;           check 'pool, still syncing, nothing hashes: restarted all the same' pcoin-miner.service 'restarted pcoin-miner'
rm "$LOG"
echo inactive > "$FAKE/state-pcoin-miner.service"
                            check 'the miner was switched off: it stays off' '' '0 threads and pcoin-miner is inactive - not starting'
echo active > "$FAKE/state-pcoin-miner.service"
bash -c 'printf b-pcminer > /proc/$$/comm; read -r -t 60 _ <> <(:)' & miner=$!
for _ in $(seq 1 50); do [ "$(cat "/proc/$miner/comm" 2>/dev/null)" = b-pcminer ] && break; sleep 0.1; done
echo "$miner" > "$FAKE/pid";    check 'it is hashing: nothing done, nothing said' '' ''
kill "$miner" 2>/dev/null

echo failed > "$FAKE/state-pcoind.service"
                            check 'the node is down for another reason: left to systemd' '' 'pcoind is failed and the log'
echo 'Error: Invalid or corrupt peers.dat (...)' > "$FAKE/journal"
echo x > "$H/.pcoin/peers.dat"
                            check 'a corrupt peers.dat is moved away and the node restarted' pcoind.service 'quarantined it'
[ ! -e "$H/.pcoin/peers.dat" ] && ls "$H/.pcoin/" | grep -q '^peers.dat.corrupt-' || { echo '  FAIL the file is still in the way'; fails=$((fails + 1)); }

[ "$fails" = 0 ] && echo 'ALL PASSED' || echo "$fails FAILED"
exit "$((fails > 0))"
