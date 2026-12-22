#!/bin/sh
# PCoin: install and start mining, alone or for a pool, in one command.
#
#   curl -fsSL https://pc.am/dl/mine.sh | sudo sh
#
# It installs if needed and asks which pool to mine for. Enter means none: then
# this machine mines alone, which pcoin-setup configures. For a pool it asks
# where to pay you and saves the pool in miner.conf. The pcoin-miner service does
# the mining in both cases, so it comes back after a reboot.
#
# POOL=host:port in the environment answers the question; POOL=solo means alone.
#
# READS FROM /dev/tty, NOT STDIN. Piped into sh, stdin IS this script -- reading
# it would swallow the rest of the file. install.sh has the same rule.
set -eu

POOL="${POOL:-}"
DATADIR="${DATADIR:-/var/lib/pcoin}"
CLI="/opt/pcoin/bin/bitcoin-cli -datadir=$DATADIR"
CONF=/etc/pcoin/miner.conf
B=$(printf '\033[1m'); N=$(printf '\033[0m'); Y=$(printf '\033[33m'); R=$(printf '\033[31m')

say()  { printf '  %s\n' "$1"; }
warn() { printf '  %s%s%s\n' "$Y" "$1" "$N"; }
die()  { printf '  %s%s%s\n' "$R" "$1" "$N"; exit 1; }

[ "$(id -u)" = 0 ] || die "Run with sudo:  curl -fsSL https://pc.am/dl/mine.sh | sudo sh"
[ -r /dev/tty ] || die "No terminal available. This asks questions; run it interactively."

printf '\n  %sPCoin miner setup%s\n\n' "$B" "$N"

# ---- 1. install if the node is not here ----------------------------------
if [ ! -x /opt/pcoin/bin/bitcoin-cli ]; then
    say "PCoin is not installed yet -- installing first."
    curl -fsSL https://pc.am/dl/install.sh | sh || die "Install failed. Nothing was started."
fi
[ -x /opt/pcoin/bin/bitcoin-cli ] || die "bitcoin-cli still missing after install; stopping."
# Before v1.3.0 the service could only mine solo. It would ignore the pool.
grep -q '^POOL_URL=' /opt/pcoin/bin/pcoin-miner-supervisor 2>/dev/null \
    || die "This PCoin is too old for pool mining. Upgrade it:  curl -fsSL https://pc.am/dl/install.sh | sudo sh"

# ---- 2. node up ----------------------------------------------------------
systemctl is-active --quiet pcoind || {
    say "Starting pcoind..."
    systemctl enable --now pcoind >/dev/null 2>&1 || true
}
say "Waiting for the node to answer RPC..."
i=0
until $CLI getblockchaininfo >/dev/null 2>&1; do
    i=$((i + 1)); [ "$i" -gt 60 ] && die "pcoind is not answering after 5 minutes. Check: journalctl -u pcoind -n 50"
    sleep 5
done
say "Node is up."

# ---- 3. alone or for a pool ----------------------------------------------
OLD_UNIT=/etc/systemd/system/pcoin-poolminer.service
CUR_POOL=$(sed -n 's/^POOL_URL=//p' "$CONF" 2>/dev/null | tail -1)
[ -n "$CUR_POOL" ] || [ ! -f "$OLD_UNIT" ] \
    || CUR_POOL=$(sed -n 's/^POOL=//p' /etc/pcoin/poolminer.conf 2>/dev/null | tail -1)
ASK=no
[ -n "$POOL" ] || ASK=yes
while :; do
    if [ "$ASK" = yes ]; then
        printf '\n  Mine alone (solo), or for a pool? Alone, every block you find is yours,\n'
        printf '  but that is rare. A pool pays small amounts often and takes a fee.\n'
        printf '  Pools that take new miners: https://pc.am/mining/#pools\n'
        if [ -n "$CUR_POOL" ]; then
            printf '  Pool as host:port, solo, or Enter for %s: ' "$CUR_POOL"
        else
            printf '  Pool as host:port, or Enter for solo: '
        fi
        IFS= read -r POOL < /dev/tty || die "No input."
        POOL=$(printf '%s' "$POOL" | tr -d '[:space:]')
        POOL="${POOL:-${CUR_POOL:-solo}}"
    fi
    POOL="${POOL#stratum+tcp://}"
    case "$POOL" in
        solo) break ;;
        *[!A-Za-z0-9.:_-]* | :* | *: | *:*[!0-9]*) : ;;
        *:*) break ;;
    esac
    warn "That is not a pool address. It looks like this: pool.example.com:3333"
    ASK=yes
done

if [ "$POOL" = solo ]; then
    if grep -q '^PAYOUT_ADDRESS=.' "$CONF" 2>/dev/null; then
        # The wizard has been here, perhaps a moment ago. Only the pool can differ.
        sed -i 's/^POOL_URL=.*/POOL_URL=/' "$CONF"
        if [ -f "$OLD_UNIT" ]; then
            systemctl disable --now pcoin-poolminer >/dev/null 2>&1 || true
            rm -f "$OLD_UNIT" /etc/pcoin/poolminer.conf
            systemctl daemon-reload
        fi
        systemctl enable pcoin-miner >/dev/null 2>&1 \
            || warn "Could not enable pcoin-miner, so mining will not start after a reboot."
        systemctl restart pcoin-miner || die "pcoin-miner did not start. Check: journalctl -u pcoin-miner -n 50"
        printf '\n'
        say "This machine mines alone (solo), as soon as its node has synced."
        say "Paid to: $(sed -n 's/^PAYOUT_ADDRESS=//p' "$CONF" | tail -1)"
        say "Watch:   sudo pcoin-mine"
        say "Change:  sudo pcoin-setup"
        printf '\n'
        exit 0
    fi
    exec /opt/pcoin/bin/pcoin-setup </dev/tty >/dev/tty 2>&1
fi

# ---- 4. payout address, validated BY THE NODE ----------------------------
# Coins on a pc1z address (witness v2) can be taken by ANYONE until the network
# switches the pqv2 rules on, at block 24000. Only a clear "active" from the node
# counts; no answer, or a node that does not know the rules, is a no.
pq_active() {
    $CLI getdeploymentinfo 2>/dev/null | tr -d ' \t\r\n' | grep -q '"pqv2":{[^}]*"active":true'
}

# Offer what is configured already, for example by the wizard a moment ago.
CUR_ADDR=$(sed -n 's/^PAYOUT_ADDRESS=//p' "$CONF" 2>/dev/null | tail -1)
CUR_THREADS=$(sed -n 's/^THREADS=//p' "$CONF" 2>/dev/null | tail -1)

ADDR="${ADDRESS:-}"
while :; do
    if [ -z "$ADDR" ]; then
        printf '\n  Where should your mining rewards be paid?\n'
        printf '  Paste a PCoin address you control (starts with pc1q).\n'
        [ -z "$CUR_ADDR" ] || printf '  Enter keeps %s\n' "$CUR_ADDR"
        printf '  Address: '
        IFS= read -r ADDR < /dev/tty || die "No input."
        ADDR=$(printf '%s' "$ADDR" | tr -d '[:space:]')
        ADDR="${ADDR:-$CUR_ADDR}"
    fi
    [ -n "$ADDR" ] || { warn "An address is required -- rewards have to go somewhere."; continue; }

    if ! RES=$($CLI validateaddress "$ADDR" 2>&1); then
        # The CALL failed. That is not a verdict on the address: it is an
        # unanswered question. Retry -- never read it as a yes or a no.
        warn "Could not reach the node to check that address yet. Retrying..."
        sleep 5
        continue
    fi
    # Accept what the pool accepts (contrib/pool/pool.mjs): pc1q with one key, and
    # pc1z once it is active. It refuses every other type when the miner logs in.
    RES=$(printf '%s' "$RES" | tr -d ' \t\r\n')
    case "$RES" in
        *'"isvalid":false'*) warn "The node says that is not a valid PCoin address." ;;
        *'"isvalid":true'*'"isscript":false,"iswitness":true,"witness_version":0,'*) break ;;
        *'"isvalid":true'*'"isscript":false,"iswitness":true,"witness_version":2,'*)
            pq_active && break
            warn "pc1z addresses are not safe yet. Before block 24000 anyone can take coins"
            warn "paid to one. This node is at block $($CLI getblockcount 2>/dev/null || echo '?') and does not report the"
            warn "pc1z rules as active. Use an address that starts with pc1q for now." ;;
        *'"isvalid":true'*)
            warn "The pool cannot pay that type of address. Use an ordinary one: it starts"
            warn "with pc1q and has 42 characters, like the one in the PCoin wallet app." ;;
        *) warn "Unexpected reply from validateaddress; not accepting it." ;;
    esac
    ADDR=""; CUR_ADDR=""
done
say "Address checked by the node, and of a type the pool can pay: $ADDR"

# ---- 5. threads ----------------------------------------------------------
CORES=$(nproc 2>/dev/null || echo 1)
SUGGEST=$(( CORES / 2 )); [ "$SUGGEST" -lt 1 ] && SUGGEST=1
case "$CUR_THREADS" in ''|0|*[!0-9]*) : ;; *) SUGGEST="$CUR_THREADS" ;; esac
THREADS="${THREADS:-}"
if [ -z "$THREADS" ]; then
    printf '\n  How many CPU threads should mine? %s available, Enter for %s: ' "$CORES" "$SUGGEST"
    IFS= read -r THREADS < /dev/tty || THREADS=""
    THREADS=$(printf '%s' "$THREADS" | tr -d '[:space:]')
fi
case "$THREADS" in
    ''|*[!0-9]*) THREADS="$SUGGEST" ;;
esac
[ "$THREADS" -lt 1 ] && THREADS="$SUGGEST"
say "Using $THREADS thread(s) of $CORES."

# ---- 6. mine, and keep mining after a reboot -----------------------------
# Everything is in miner.conf, which the pcoin-miner service reads when it starts.
# No wait for the chain to sync: the pool supplies the block being worked on.
mkdir -p /etc/pcoin
umask 022
cat > "$CONF" <<EOF
# Written by mine.sh. Safe to edit by hand.
# Apply changes with: sudo systemctl restart pcoin-miner
PAYOUT_ADDRESS=$ADDR
THREADS=$THREADS
# The pool to mine for. Empty = mine alone (solo).
POOL_URL=$POOL
EOF

# Older versions of this script kept the pool in a service of its own, which
# never mined again after a reboot. Remove it, so that one service does the job.
if [ -f "$OLD_UNIT" ]; then
    systemctl disable --now pcoin-poolminer >/dev/null 2>&1 || true
    rm -f "$OLD_UNIT" /etc/pcoin/poolminer.conf
fi

say "Starting pool mining on $POOL ..."
systemctl daemon-reload
systemctl enable pcoin-miner >/dev/null 2>&1 \
    || warn "Could not enable pcoin-miner, so mining will not start after a reboot."
$CLI stopmining >/dev/null 2>&1 || true   # so the state read below is the new one
systemctl restart pcoin-miner || die "pcoin-miner did not start. Check: journalctl -u pcoin-miner -n 50"

# "mining": true only means that the threads exist. poolstate says whether the
# pool gives them work, and poolstatus says in words why it does not.
i=0; STATE=''; INFO=''
while [ "$i" -lt 15 ]; do
    i=$((i + 1)); sleep 2
    INFO=$($CLI getcpuminerinfo 2>/dev/null) || continue
    STATE=$(printf '%s' "$INFO" | sed -n 's/.*"poolstate": *"\([a-z]*\)".*/\1/p')
    case "$STATE" in mining|refused) break ;; esac
done

printf '\n'
if [ "$STATE" = mining ]; then
    printf '  %sMINING%s  pool=%s  threads=%s\n' "$B" "$N" "$POOL" "$THREADS"
else
    warn "NOT MINING YET: the pool gives no work (state: ${STATE:-unknown})."
    WHY=$(printf '%s' "$INFO" | sed -n 's/.*"poolstatus": *"\(.*\)",*$/\1/p')
    [ -z "$WHY" ] || say "$WHY"
    say "If that lasts 5 minutes, this machine mines alone to the same address as soon"
    say "as its node has synced, and asks the pool again every 15 minutes."
    say "For another pool, change POOL_URL in $CONF and restart pcoin-miner."
fi
say "Paid to: $ADDR"
say "Watch:   sudo pcoin-mine"
say "Log:     sudo journalctl -u pcoin-miner -f"
say "Stop:    sudo systemctl disable --now pcoin-miner"
printf '\n'
