#!/bin/bash
# Test the scripts in this folder without a node, systemd, root or network.
#
#   bash contrib/linux-deb/test-all.sh [folder with the scripts to test]
#
# Every case runs a script on a pretend machine: a temp folder, with a fake
# bitcoin-cli, systemctl and so on, and a fake clock. `sleep 300` only moves that
# clock forward, so the real waiting times pass in seconds. The cases run at the
# same time, together with test-miner-supervisor.sh, which needs 45 real seconds.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
DIR=$(cd "${1:-$HERE}" && pwd) || exit 1
SH=$(command -v dash || command -v sh)      # sh is dash on Debian and Ubuntu
W=$(mktemp -d) || exit 1
trap 'rm -rf "$W"' EXIT
START=1000000                               # the clock at the start of a case

rep() { printf "%$2s" '' | tr ' ' "$1"; }
KEY=pc1q$(rep q 38)         # an ordinary address: 42 characters
SCRIPT=pc1q$(rep s 58)      # pays to a script (multi-signature)
TAPROOT=pc1p$(rep t 58)
PQ=pc1z$(rep z 58)          # post-quantum, witness v2
SHORT=pc1z$(rep y 38)       # witness v2 of another length: has no rules, ever
FUTURE=pc1r$(rep f 58)      # witness v3: no rules either
ANCHOR=pc1pfees             # pay-to-anchor: made to be spendable by anyone
LEGACY=P$(rep x 33)
POOL=pool.pc.am:3333

# --- the pretend machine -----------------------------------------------------
fake() { { echo '#!/bin/sh'; echo "M=$M"; cat; } > "$M/bin/$1"; chmod +x "$M/bin/$1"; }

machine() {
    M=$(mktemp -d "$W/m.XXXXXX")
    mkdir -p "$M/bin" "$M/tmp" "$M/opt/pcoin/bin" "$M/var/lib/pcoin" "$M/etc/pcoin" \
             "$M/etc/systemd/system"
    echo "$START" > "$M/clock"; echo $((START + 4000)) > "$M/end"; echo off > "$M/mode"
    : > "$M/calls"; : > "$M/systemctl"; : > "$M/world"; : > "$M/tty"

    # Moves the clock. Fails when the time is up, which ends a `set -e` script.
    fake sleep <<'X'
T=$(( $(cat "$M/clock") + ${1%.*} )); echo $T > "$M/clock"
[ $T -lt "$(cat "$M/end")" ]
X
    fake date <<'X'
cat "$M/clock"
X
    fake id <<'X'
echo 0
X
    fake nproc <<'X'
echo 8
X
    fake uname <<'X'
echo x86_64
X
    fake systemctl <<'X'
echo "$*" >> "$M/systemctl"
case "$*" in
    *is-enabled*pcoin-poolminer) [ -e "$M/old-unit-enabled" ] ;;
    "restart pcoin-miner")
        if grep -q '^POOL_URL=.' "$M/etc/pcoin/miner.conf"; then echo pool; else echo solo; fi > "$M/mode" ;;
esac
X
    # Answers in the shape of the real node. $M/world can change the state below;
    # it sees T, the seconds since the start.
    fake bitcoin-cli <<'X'
while :; do case "$1" in -*) shift ;; *) break ;; esac; done
T=$(( $(cat "$M/clock") - 1000000 ))
TIP=22190 IBD=false PEERS=8 PQ=false STATE=mining STATUS='' DOWN=no
. "$M/world"
[ $DOWN = no ] || { echo off > "$M/mode"; echo "error: Could not connect to the server" >&2; exit 1; }
address() { printf '{\n  "isvalid": true,\n  "address": "%s",\n  "scriptPubKey": "00",%s\n}\n' "$1" "$2"; }
old_style() { address "$1" '
  "isscript": false,
  "iswitness": false'; }
witness() { address "$1" "
  \"isscript\": $2,
  \"iswitness\": true,
  \"witness_version\": $3,
  \"witness_program\": \"00\""; }
no_rules() { address "$1" "
  \"iswitness\": true,
  \"witness_version\": $2,
  \"witness_program\": \"00\""; }
case "$1" in
    getblockcount) echo $TIP ;;
    getconnectioncount) echo $PEERS ;;
    getblockchaininfo)
        printf '{\n  "chain": "main",\n  "blocks": %s,\n  "headers": %s,\n  "initialblockdownload": %s,\n  "warnings": [\n  ]\n}\n' $TIP $TIP $IBD ;;
    getdeploymentinfo)
        [ $PQ != error ] || exit 1
        printf '{\n  "hash": "00",\n  "height": %s,\n  "deployments": {\n    "segwit": {\n      "type": "buried",\n      "active": true,\n      "height": 0\n    }' $TIP
        [ $PQ = unknown ] || printf ',\n    "pqv2": {\n      "type": "buried",\n      "active": %s,\n      "height": 24000\n    }' $PQ
        printf ',\n    "taproot": {\n      "type": "buried",\n      "active": true,\n      "height": 0\n    }\n  }\n}\n' ;;
    validateaddress)
        case "$2" in
            pc1q*) if [ ${#2} = 42 ]; then witness "$2" false 0; else witness "$2" true 0; fi ;;
            pc1z*) if [ ${#2} = 62 ]; then witness "$2" false 2; else no_rules "$2" 2; fi ;;
            pc1r*) no_rules "$2" 3 ;;
            pc1pfees) address "$2" '
  "isscript": true,
  "iswitness": true' ;;
            pc1p*) witness "$2" true 1 ;;
            P*) old_style "$2" ;;
            *) printf '{\n  "isvalid": false,\n  "error_locations": [\n  ],\n  "error": "Invalid"\n}\n' ;;
        esac ;;
    startmining)     echo "$T SOLO $2 $3" >> "$M/calls"; echo solo > "$M/mode" ;;
    startpoolmining) echo "$T POOL $2 $3 $4" >> "$M/calls"; echo pool > "$M/mode" ;;
    stopmining)      echo "$T STOP" >> "$M/calls"; echo off > "$M/mode" ;;
    getcpuminerinfo)
        case "$(cat "$M/mode")" in
            off)  printf '{\n  "mining": false,\n  "threads": 0,\n  "pool": false\n}\n' ;;
            solo) printf '{\n  "mining": true,\n  "threads": 2,\n  "pool": false\n}\n' ;;
            pool) printf '{\n  "mining": true,\n  "threads": 2,\n  "pool": true,\n  "poolstate": "%s",\n  "poolstatus": "%s",\n  "sharessubmitted": 0\n}\n' "$STATE" "$STATUS" ;;
        esac ;;
esac
X
    fake curl <<'X'
while [ $# -gt 1 ]; do [ "$1" = -o ] && OUT=$2; shift; done
case "$1" in
    */install.sh) cat "$M/installer" ;;
    *.deb) echo "a package" > "$OUT" ;;
    */SHA256SUMS) echo "$(echo "a package" | sha256sum | cut -d' ' -f1)  pcoin-linux-amd64-miner.deb" > "$OUT" ;;
esac
X
    fake apt-get <<'X'
exit 0
X
    cp "$M/bin/apt-get" "$M/bin/dpkg"
}
installed() { cp "$M/bin/bitcoin-cli" "$M/opt/pcoin/bin/"; cp "$DIR/pcoin-miner-supervisor" "$M/opt/pcoin/bin/"; }
world() { cat > "$M/world"; }
conf() { printf 'PAYOUT_ADDRESS=%s\nTHREADS=2\nPOOL_URL=%s\n' "$1" "${2:-}" > "$M/etc/pcoin/miner.conf"; }
old_unit() {   # what mine.sh left behind until now
    echo '[Unit]' > "$M/etc/systemd/system/pcoin-poolminer.service"
    printf 'POOL=%s\nADDRESS=%s\nTHREADS=2\n' "$1" "$KEY" > "$M/etc/pcoin/poolminer.conf"
}

# --- run a script on it ------------------------------------------------------
# A copy of the script, with this machine's folders in place of the real ones.
copy() {
    sed -e "s|/opt/pcoin|$M/opt/pcoin|g" -e "s|/var/lib/pcoin|$M/var/lib/pcoin|g" \
        -e "s|/etc/|$M/etc/|g" -e "s|/dev/tty|$M/tty|g" "$DIR/$1" > "$M/$1"
}
on() { PATH="$M/bin:$PATH" TMPDIR="$M/tmp" timeout 60 "$@"; }
supervise() {   # for $1 seconds of the fake clock
    echo $((START + $1)) > "$M/end"
    on env PCOIN_BIN="$M/bin" PCOIN_DATADIR="$M/var/lib/pcoin" PCOIN_CONF="$M/etc/pcoin/miner.conf" \
        "$SH" "$DIR/pcoin-miner-supervisor" > "$M/log" 2>&1
}
mine() { copy mine.sh; on env "$@" "$SH" "$M/mine.sh" > "$M/out" 2>&1; }
wizard() {      # stands in for pcoin-setup, which has its own tests below
    printf '#!/bin/sh\ntouch "%s"\n' "$M/wizard-ran" > "$M/opt/pcoin/bin/pcoin-setup"
    chmod +x "$M/opt/pcoin/bin/pcoin-setup"
}
setup() { copy pcoin-setup; printf '%s\n' "$@" | on "$SH" "$M/pcoin-setup" > "$M/out" 2>&1; }

# --- what to look at ---------------------------------------------------------
ck() { local what=$1; shift; if "$@" > /dev/null 2>&1; then echo "    ok   $what"; else echo "    FAIL $what"; fi; }
not() { ! "$@"; }
said() { grep -q -- "$1" "$M/log"; }
printed() { grep -q -- "$1" "$M/out"; }
has() { grep -qx -- "$1" "$M/etc/pcoin/miner.conf"; }
pays() { grep -rq -- "ADDRESS=$1\$" "$M/etc"; }
asked() { grep -qx -- "$1" "$M/systemctl"; }
when() { awk -v w="$1" '$2 == w { print $1; exit }' "$M/calls"; }     # time of the first such call
never() { [ -z "$(when "$1")" ]; }
at() { local t; t=$(when "$1"); [ -n "$t" ] && [ "$t" -ge "$2" ] && [ "$t" -le "$3" ]; }

# --- pcoin-miner-supervisor --------------------------------------------------
case_01_pc1z_solo() {
    machine; conf "$PQ"
    world <<'X'
[ $T -lt 300 ] || TIP=23899
[ $T -lt 600 ] || TIP=23900
X
    supervise 700
    ck "supervisor: pc1z waits until block 23900, then mines by itself" at SOLO 600 690
    ck "supervisor: the log says why it waits, and until which block" said 'NOT MINING.*24000.*23900'
}
case_02_pc1z_pool() {
    machine; conf "$PQ" $POOL
    world <<'X'
[ $T -lt 200 ] || TIP=23950
[ $T -lt 400 ] || { TIP=24010; PQ=true; }
X
    supervise 500
    ck "supervisor: pc1z with a pool waits until the rules are active" at POOL 400 490
}
case_03_pc1z_no_answer() {
    machine; conf "$PQ"
    world <<'X'
TIP=24500 PQ=unknown
[ $T -lt 200 ] || PQ=error
[ $T -lt 400 ] || PQ=true
X
    supervise 500
    ck "supervisor: pc1z waits while the node does not know the rules, or fails" at SOLO 400 490
}
case_04_address_types() {
    local a
    for a in "$SHORT" "$FUTURE" "$ANCHOR"; do
        machine; conf "$a"; world <<< 'TIP=24010 PQ=true'; supervise 100
        ck "supervisor: always refuses ${a:0:8}, ${#a} characters: anyone could spend it" never SOLO
        ck "supervisor: and says so" said 'REFUSING TO MINE'
    done
    for a in "$KEY" "$SCRIPT" "$TAPROOT" "$LEGACY"; do
        machine; conf "$a"; supervise 60
        ck "supervisor: still mines to ${a:0:4}, ${#a} characters" at SOLO 0 0
    done
}
case_05_solo_start() {
    machine; conf "$KEY"
    world <<'X'
[ $T -ge 200 ] || IBD=true
[ $T -ge 400 ] || PEERS=0
X
    supervise 500
    ck "supervisor: solo waits for the sync and for a first peer" at SOLO 400 490
}
case_06_solo_after_node_restart() {
    machine; conf "$KEY"
    world <<'X'
if [ $T -ge 100 ] && [ $T -lt 200 ]; then DOWN=yes; fi
if [ $T -ge 200 ] && [ $T -lt 400 ]; then IBD=true; fi
X
    supervise 500
    ck "supervisor: mines solo at once when the node is ready" at SOLO 0 0
    sed -i 1d "$M/calls"
    ck "supervisor: after a node restart it waits for the sync again" at SOLO 400 490
}
case_07_fallback() {
    machine; conf "$KEY" $POOL; world <<< 'STATE=refused'
    supervise 500
    ck "supervisor: a pool that refuses means solo after 5 minutes" at SOLO 300 400
}
case_08_fallback_unsynced() {
    machine; conf "$KEY" $POOL
    world <<'X'
STATE=disconnected
[ $T -ge 600 ] || IBD=true
[ $T -ge 800 ] || PEERS=0
X
    supervise 900
    ck "supervisor: no solo fallback before the node has synced and has a peer" at SOLO 800 890
    ck "supervisor: until then it leaves the pool client running" at STOP 800 890
    ck "supervisor: and says why" said 'not mining alone yet: the node is still syncing'
}

# --- mine.sh -----------------------------------------------------------------
case_11_mine() {
    machine; installed; old_unit $POOL; conf "$LEGACY"
    mine POOL=$POOL ADDRESS="$KEY" THREADS=3
    ck "mine.sh: writes the pool, the address and the threads into miner.conf" \
        eval 'has "POOL_URL=$POOL" && has "PAYOUT_ADDRESS=$KEY" && has THREADS=3'
    ck "mine.sh: enables and starts pcoin-miner" eval 'asked "enable pcoin-miner" && asked "restart pcoin-miner"'
    ck "mine.sh: stops and removes the old pcoin-poolminer unit" \
        eval 'asked "disable --now pcoin-poolminer" && [ ! -e "$M/etc/systemd/system/pcoin-poolminer.service" ] && [ ! -e "$M/etc/pcoin/poolminer.conf" ]'
    ck "mine.sh: says MINING when the pool gives work" printed 'MINING.*pool=pool.pc.am:3333'
    # The reboot: nothing left but the files, and the service starts.
    : > "$M/calls"; echo off > "$M/mode"; echo "$START" > "$M/clock"; world <<< 'IBD=true'
    supervise 60
    ck "after a reboot: mines for the pool again, without waiting for the sync" \
        grep -qx "0 POOL $POOL $KEY 3" "$M/calls"
}
case_12_mine_new_pc() {
    machine
    # install.sh ends in the wizard, which sets up and enables solo mining.
    echo "cp $M/bin/bitcoin-cli $DIR/pcoin-miner-supervisor $M/opt/pcoin/bin/
printf 'PAYOUT_ADDRESS=$KEY\nTHREADS=5\nPOOL_URL=\n' > $M/etc/pcoin/miner.conf" > "$M/installer"
    echo > "$M/tty"         # Enter at every question
    cp -r "$M" "$M.pool"
    mine
    ck "mine.sh on a new PC: Enter means solo, as the wizard set it up" \
        eval 'has POOL_URL= && has "PAYOUT_ADDRESS=$KEY" && has THREADS=5 && asked "restart pcoin-miner"'
    ck "mine.sh: and says so" printed 'mines alone'
    M=$M.pool; sed -i "s|^M=.*|M=$M|" "$M"/bin/*; sed -i "s|${M%.pool}/|$M/|g" "$M/installer"
    mine POOL=$POOL
    ck "mine.sh on a new PC: with a pool, turns the wizard's solo setup into pool mining" \
        eval 'has "POOL_URL=$POOL" && has "PAYOUT_ADDRESS=$KEY" && has THREADS=5'
}
case_16_mine_which_pool() {
    machine; installed; conf "$KEY" other.example:4444; echo > "$M/tty"
    mine
    ck "mine.sh: Enter keeps the pool that is set" has POOL_URL=other.example:4444
    machine; installed; conf "$KEY"; old_unit $POOL; echo > "$M/tty"
    mine
    ck "mine.sh: Enter keeps the pool of an old mine.sh" has "POOL_URL=$POOL"
    machine; installed; conf "$KEY" $POOL; old_unit $POOL
    mine POOL=solo
    ck "mine.sh: solo takes the pool out of the settings" eval 'has POOL_URL= && has "PAYOUT_ADDRESS=$KEY"'
    ck "mine.sh: solo removes the old unit too" \
        eval 'asked "disable --now pcoin-poolminer" && [ ! -e "$M/etc/systemd/system/pcoin-poolminer.service" ]'
    machine; installed; wizard
    mine POOL=solo
    ck "mine.sh: solo on a PC that was never set up starts the wizard" [ -e "$M/wizard-ran" ]
    local p
    for p in pool.example.com pool.example.com: :3333 pool.example.com:33x3 'a b:3333' 'x;reboot:1'; do
        machine; installed; echo other.example:4444 > "$M/tty"
        mine POOL="$p" ADDRESS="$KEY" THREADS=3
        ck "mine.sh: does not take '$p' for a pool, and asks" has POOL_URL=other.example:4444
    done
    machine; installed
    mine POOL=stratum+tcp://other.example:4444 ADDRESS="$KEY" THREADS=3
    ck "mine.sh: takes a stratum+tcp:// address" has POOL_URL=other.example:4444
}
case_13_mine_addresses() {
    local a
    for a in "$PQ" "$SHORT" "$SCRIPT" "$TAPROOT" "$LEGACY" "$FUTURE" "$ANCHOR" nonsense; do
        machine; installed; echo "$KEY" > "$M/tty"
        mine POOL=$POOL ADDRESS="$a" THREADS=3
        ck "mine.sh: refuses ${a:0:8}, ${#a} characters, and asks again" \
            eval 'pays "$KEY" && not grep -rq -- "$a" "$M/etc" "$M/calls"'
    done
    machine; installed; world <<< 'TIP=24010 PQ=true'
    mine POOL=$POOL ADDRESS="$PQ" THREADS=3
    ck "mine.sh: accepts pc1z when the rules are active" pays "$PQ"
}
case_14_mine_refused() {
    machine; installed
    world <<< 'STATE=refused STATUS="pool refused this address: This pool is closed to NEW miners"'
    mine POOL=$POOL ADDRESS="$KEY" THREADS=3
    ck "mine.sh: shows the pool's reason and does not claim to mine" \
        eval 'printed "closed to NEW miners" && not printed "MINING.*pool="'
}
case_15_mine_old_package() {
    machine; installed
    echo '# solo only' > "$M/opt/pcoin/bin/pcoin-miner-supervisor"
    mine POOL=$POOL ADDRESS="$KEY" THREADS=3
    ck "mine.sh: asks for an upgrade when the service cannot use a pool" \
        eval 'printed "too old for pool mining" && [ ! -e "$M/etc/pcoin/miner.conf" ]'
}

# --- pcoin-setup -------------------------------------------------------------
case_21_setup_addresses() {
    local a
    for a in "$PQ" "$SHORT" "$FUTURE" "$ANCHOR"; do
        machine; installed; setup "$a" "$KEY" 2 '' ''
        ck "pcoin-setup: refuses ${a:0:8}, ${#a} characters, and asks again" has "PAYOUT_ADDRESS=$KEY"
    done
    for a in "$KEY" "$SCRIPT" "$TAPROOT" "$LEGACY"; do
        machine; installed; setup "$a" 2 '' ''
        ck "pcoin-setup: still accepts ${a:0:4}, ${#a} characters" has "PAYOUT_ADDRESS=$a"
    done
    machine; installed; world <<< 'TIP=24010 PQ=true'
    setup "$PQ" 2 '' ''
    ck "pcoin-setup: accepts pc1z when the rules are active" has "PAYOUT_ADDRESS=$PQ"
}
case_22_setup_old_unit() {
    machine; installed; old_unit pool2.pc.am:3333; touch "$M/old-unit-enabled"
    setup "$KEY" 2 '' ''
    ck "pcoin-setup: takes the pool over from an old mine.sh" has POOL_URL=pool2.pc.am:3333
    ck "pcoin-setup: and removes its unit" [ ! -e "$M/etc/systemd/system/pcoin-poolminer.service" ]
    machine; installed; old_unit pool2.pc.am:3333
    setup "$KEY" 2 '' ''
    ck "pcoin-setup: but not from a unit that was switched off" has POOL_URL=
}

# --- install.sh --------------------------------------------------------------
case_31_install() {
    machine; copy install.sh
    # Stands in for the wizard, and looks for what install.sh left behind.
    printf '#!/bin/sh\nls "%s" > "%s"\n' "$M/tmp" "$M/left" > "$M/opt/pcoin/bin/pcoin-setup"
    chmod +x "$M/opt/pcoin/bin/pcoin-setup"
    cat "$M/install.sh" | on "$SH" > "$M/out" 2>&1
    ck "install.sh: piped into sh, starts the wizard" [ -e "$M/left" ]
    ck "install.sh: and leaves no temp folder" eval '[ -e "$M/left" ] && [ ! -s "$M/left" ]'
}

# --- build-deb.sh ------------------------------------------------------------
case_41_build_deb() {
    machine; mkdir "$M/src"; echo x > "$M/src/bitcoin-cli"
    # The builder asks the node which release it is; this is how the real one answers.
    printf '#!/bin/sh\necho "PCoin Core daemon version v29.4.0 (PCoin release v9.9.9)"\n' > "$M/src/bitcoind"
    chmod +x "$M/src/bitcoind"
    fake objdump <<'X'
[ "$1" = -T ] && echo '0000 DF *UND* GLIBC_2.35 memcpy'
exit 0
X
    fake dpkg-deb <<'X'
exit 0
X
    fake ln <<'X'
exit 0
X
    on bash "$DIR/build-deb.sh" 9.9.9 "$M/src" "$M/deb" > "$M/out" 2>&1
    local code=$? c=$M/deb/pkg/usr/share/doc/pcoin/copyright
    ck "build-deb.sh: builds a package" [ "$code" = 0 ]
    ck "build-deb.sh: the package has PCoin's and RandomX's licence" \
        eval 'grep -q "The Bitcoin Core developers" "$c" && grep -q tevador "$c" && grep -q "Redistributions in binary form" "$c"'
    # The same script in a tree without the licence texts.
    mkdir -p "$M/tree/contrib/linux-deb"; cp "$DIR"/* "$M/tree/contrib/linux-deb/"
    on bash "$M/tree/contrib/linux-deb/build-deb.sh" 9.9.9 "$M/src" "$M/deb2" > "$M/out" 2>&1; code=$?
    ck "build-deb.sh: refuses to build without the licence texts" \
        eval '[ $code != 0 ] && printed "missing licence text"'
    on bash "$DIR/build-deb.sh" 9.9.8 "$M/src" "$M/deb3" > "$M/out" 2>&1; code=$?
    ck "build-deb.sh: refuses a node that says it is another release" \
        eval '[ $code != 0 ] && printed "REFUSING TO BUILD"'
}

case_00_syntax() {
    local f
    for f in install.sh mine.sh pcoin-miner-supervisor pcoin-setup; do ck "syntax: $f" "$SH" -n "$DIR/$f"; done
    for f in build-deb.sh pcoin-mine; do ck "syntax: $f" bash -n "$DIR/$f"; done
}

for c in $(declare -F | awk '$3 ~ /^case_/ { print $3 }'); do
    ( "$c" ) > "$W/$c.txt" 2>&1 &
done
bash "$HERE/test-miner-supervisor.sh" "$DIR/pcoin-miner-supervisor" > "$W/case_99.txt" 2>&1 &
wait

cat "$W"/case_*.txt
PASS=$(cat "$W"/case_*.txt | grep -c '^    ok ')
FAIL=$(cat "$W"/case_*.txt | grep -c '^    FAIL ')
echo "total: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ] && [ "$PASS" -gt 0 ]
