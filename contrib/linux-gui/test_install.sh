#!/bin/bash
# Run install-desktop.sh on a pretend computer. No node, systemd, root or network.
#
#   bash contrib/linux-gui/test_install.sh [folder with the program files to test]
#
# Every case has a home folder of its own, and fakes of curl, systemctl, the node
# and so on that write down what they are asked. It needs python3 and takes some
# seconds. The cases run at the same time.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
DIR=$(cd "${1:-$HERE}" && pwd) || exit 1
DEB=$HERE/../linux-deb
SH=$(command -v dash || command -v sh)      # sh is dash on Debian and Ubuntu
PY=$(command -v python3) || { echo "needs python3" >&2; exit 1; }
W=$(mktemp -d) || exit 1
trap 'rm -rf "$W"' EXIT

rep() { printf "%$2s" '' | tr ' ' "$1"; }
KEY=pc1q$(rep q 38)
OTHER=pc1q$(rep o 38)
PQ=pc1z$(rep z 58)

# --- the pretend computer -----------------------------------------------------
fake() { { echo '#!/bin/sh'; echo "M=$M"; cat; } > "$M/bin/$1"; chmod +x "$M/bin/$1"; }

computer() {
    M=$(mktemp -d "$W/m.XXXXXX"); H=$M/home
    mkdir -p "$M/bin" "$M/web/dl" "$M/web/brand" "$M/rel/pcoin-9" "$H"
    : > "$M/systemctl"; : > "$M/node"; : > "$M/tty"; : > "$M/pkill"
    echo 1000 > "$M/uid"; echo no > "$M/linger"; touch "$M/gtk"

    fake id <<'X'
case "$1" in -u) cat "$M/uid" ;; -un) echo tester ;; esac
X
    fake uname <<'X'
case "$1" in -s) echo Linux ;; -m) echo x86_64 ;; esac
X
    fake nproc <<'X'
echo 8
X
    fake sleep <<'X'
exit 0
X
    fake ss <<'X'
cat "$M/ports" 2>/dev/null
X
    fake pkill <<'X'
echo "$*" >> "$M/pkill"
X
    fake nohup <<'X'
echo "$*" >> "$M/windows"
X
    fake loginctl <<'X'
case "$*" in
    show-user*) cat "$M/linger" ;;
    *enable-linger) echo yes > "$M/linger" ;;
    *disable-linger) echo no > "$M/linger" ;;
esac
X
    # A person's own systemd, with --user; without it, the computer's.
    fake systemctl <<'X'
echo "$*" >> "$M/systemctl"
case "$*" in
    "--user show-environment") [ ! -e "$M/no-systemd" ] ;;
    "--user is-active --quiet pcoind.service") [ -e "$M/node-up" ] ;;
    "is-active --quiet pcoind.service") [ -e "$M/package-node" ] ;;
    "--user start pcoind.service") touch "$M/node-up" ;;
    "--user stop pcoind.service") rm -f "$M/node-up" ;;
    "--user is-enabled --quiet pcoin-miner.service") [ ! -e "$M/miner-off" ] ;;
    *MainPID*) echo 0 ;;
esac
X
    # "python3 -" is the question whether the window can run here.
    fake python3 <<X
[ "\$1" != - ] || { [ -e "$M/gtk" ]; exit; }
exec "$PY" "\$@"
X
    fake curl <<'X'
while [ $# -gt 1 ]; do [ "$1" = -o ] && OUT=$2; shift; done
echo "$1" >> "$M/urls"
case "$1" in
    https://pc.am/*) F=$M/web/${1#https://pc.am/} ;;
    *) F=$M/web/${1##*/} ;;
esac
[ -e "$F" ] && cp "$F" "$OUT"
X
    # The release: a node that only answers questions.
    cat > "$M/rel/pcoin-9/bitcoind" <<X
#!/bin/sh
[ ! -e "$M/broken" ] || { cat "$M/broken" >&2; exit 1; }
echo "the new node"
X
    cat > "$M/rel/pcoin-9/bitcoin-cli" <<X
#!/bin/sh
M=$M
X
    cat >> "$M/rel/pcoin-9/bitcoin-cli" <<'X'
while :; do case "$1" in --version) echo new; exit 0 ;; -*) shift ;; *) break ;; esac; done
echo "$*" >> "$M/node"
case "$1" in
    getblockcount) echo 100 ;;
    getconnectioncount) echo 8 ;;
    getblockchaininfo) printf '{\n  "chain": "main",\n  "blocks": 100,\n  "headers": %s,\n  "initialblockdownload": %s\n}\n' "$(cat "$M/headers" 2>/dev/null || echo 200)" "$(cat "$M/ibd" 2>/dev/null || echo true)" ;;
    getdeploymentinfo) printf '{\n  "height": 100,\n  "deployments": {\n    "pqv2": {\n      "active": false,\n      "height": 24000\n    }\n  }\n}\n' ;;
    validateaddress)
        case "$2" in
            pc1q*) V=0 ;;
            pc1z*) V=2 ;;
            *) printf '{\n  "isvalid": false\n}\n'; exit 0 ;;
        esac
        printf '{\n  "isvalid": true,\n  "isscript": false,\n  "iswitness": true,\n  "witness_version": %s,\n  "witness_program": "00"\n}\n' $V ;;
    startmining) echo solo > "$M/mode" ;;
    getcpuminerinfo) printf '{\n  "mining": true\n}\n' ;;
esac
X
    chmod +x "$M"/rel/pcoin-9/*
    pack
    cp "$DIR/pcoin-miner" "$DIR/pcoin-miner-gui" "$DEB/pcoin-miner-supervisor" "$M/web/dl/"
    echo icon > "$M/web/brand/pcoin-round-256.png"
}
pack() {
    tar -C "$M/rel" -czf "$M/web/pcoin-linux-x86_64-miner.tar.gz" pcoin-9
    echo "$(sha256sum "$M/web/pcoin-linux-x86_64-miner.tar.gz" | cut -d' ' -f1)  pcoin-linux-x86_64-miner.tar.gz" > "$M/web/SHA256SUMS"
}

# Run it the way people do, piped into sh. NAME=value sets the environment.
install_it() {
    sed "s|^TTY=/dev/tty|TTY=$M/tty|" "$DIR/install-desktop.sh" > "$M/install"
    env -i PATH="$M/bin:/usr/bin:/bin" HOME="$H" "$@" timeout 60 "$SH" < "$M/install" > "$M/out" 2>&1
    CODE=$?
}
remove_it() {
    env -i PATH="$M/bin:/usr/bin:/bin" HOME="$H" timeout 60 "$SH" -s -- --remove < "$M/install" > "$M/out" 2>&1
    CODE=$?
}

# --- what to look at ----------------------------------------------------------
ck() { local what=$1; shift; if "$@" > /dev/null 2>&1; then echo "    ok   $what"; else echo "    FAIL $what"; fi; }
not() { ! "$@"; }
printed() { grep -q -- "$1" "$M/out"; }
asked() { grep -qx -- "--user $1" "$M/systemctl"; }
has() { grep -qx -- "$2" "$H/$1"; }
BIN=.local/share/pcoin/bin CONF=.config/pcoin/miner.conf UNITS=.config/systemd/user
MENU=.local/share/applications/pcoin-miner.desktop AUTO=.config/autostart/pcoin-miner.desktop
untouched() { [ -z "$(find "$H" -mindepth 1 ! -name .cache)" ] && ! grep -q -E 'stop|start|enable' "$M/systemctl"; }

case_01_new() {
    computer; install_it ADDRESS="$KEY" DISPLAY=:0
    ck "new: ends well" [ "$CODE" = 0 ]
    ck "new: all five programs are there and can run" \
        eval 'for f in bitcoind bitcoin-cli pcoin-miner-supervisor pcoin-miner pcoin-miner-gui; do [ -x "$H/$BIN/$f" ] || exit 1; done'
    ck "new: the address, half of the cores, no pool" \
        eval 'has $CONF PAYOUT_ADDRESS=$KEY && has $CONF THREADS=4 && has $CONF POOL_URL='
    ck "new: the node gets 4 cores and a bit" has "$UNITS/pcoind.service.d/nice.conf" CPUQuota=420%
    ck "new: the node's settings are in pcoin.conf, and private" \
        eval 'has .pcoin/pcoin.conf fallbackfee=0.00001 && [ "$(stat -c %a "$H/.pcoin")" = 700 ]'
    ck "new: both services start, now and with the computer" \
        eval 'asked "enable pcoind.service" && asked "start pcoind.service" && asked "enable pcoin-miner.service" && asked "restart pcoin-miner.service"'
    ck "new: they keep running after a logout" grep -qx yes "$M/linger"
    ck "new: the window is in the menu, and opens" \
        eval 'has $MENU "Exec=$H/$BIN/pcoin-miner-gui" && grep -q "bin/pcoin-miner-gui" "$M/windows"'
    ck "new: at login it starts hidden" has "$AUTO" "Exec=$H/$BIN/pcoin-miner-gui --hidden"
    ck "new: the terminal miner is on the PATH" [ "$(readlink "$H/.local/bin/pcoin-miner")" = "$H/$BIN/pcoin-miner" ]
    ck "new: says where the coins go, that the node is catching up, and how to stop" \
        eval 'printed "Paid to   $KEY" && printed "block 100 of 200, still catching up" && printed "4 of 8 cores" && printed "Stop mining:"'
    ck "new: leaves no temp folder" [ -z "$(ls "$H/.cache")" ]
    computer; echo 0 > "$M/headers"; install_it ADDRESS="$KEY"
    ck "new: a node that has just started looks for others" printed "looking for other nodes"
}

# THE trap this script exists for: the window writes one file and the service reads another.
case_02_one_settings_file() {
    computer; install_it ADDRESS="$KEY"
    local unit=$H/$UNITS/pcoin-miner.service window
    window=$(sed -n 's/^MINCONF = os.path.join(HOME, "\(.*\)")$/\1/p' "$DIR/pcoin-miner-gui")
    ck "one settings file: the service reads what the window writes" \
        eval '[ -n "$window" ] && grep -qx "Environment=PCOIN_CONF=%h/$window" "$unit"'
    ck "one settings file: the terminal miner reads it too" grep -q "~/$window" "$DIR/pcoin-miner"
    # The service itself, with the environment that its unit gives it.
    echo "PAYOUT_ADDRESS=$OTHER
THREADS=2
POOL_URL=" > "$H/$window"
    echo false > "$M/ibd"; : > "$M/node"
    local e=(); while read -r line; do e+=("$line"); done < <(
        sed -n 's/^Environment=//p' "$unit" | tr -d '"' | sed "s|%h|$H|g")
    env -i PATH="/usr/bin:/bin" HOME="$H" "${e[@]}" timeout 3 "$SH" "$H/$BIN/pcoin-miner-supervisor" > "$M/log" 2>&1
    ck "one settings file: an address from the window is the one that gets mined to" \
        grep -qx "startmining $OTHER 2 120" "$M/node"
}

case_03_question() {
    computer; echo "  $KEY " > "$M/tty"; install_it
    ck "question: takes the address that is typed" eval 'printed "rewards be paid" && has $CONF PAYOUT_ADDRESS=$KEY'
    computer; echo "$KEY" > "$M/tty"; install_it ADDRESS=nonsense
    ck "question: a wrong address is refused, with the reason, and it asks again" \
        eval 'printed "not a valid PCoin address" && has $CONF PAYOUT_ADDRESS=$KEY'
    computer; echo "$KEY" > "$M/tty"; install_it ADDRESS="$PQ"
    ck "question: pc1z is refused before block 24000" \
        eval 'printed "not safe before block 24000" && has $CONF PAYOUT_ADDRESS=$KEY'
}

case_04_later() {
    computer; echo > "$M/tty"; install_it
    ck "Enter: the node runs, nothing mines, and it says why" \
        eval '[ "$CODE" = 0 ] && asked "start pcoind.service" && printed "needs your address" && ! printed "Stop mining:"'
    ck "Enter: the miner service stays off" not grep -q 'enable pcoin-miner\|start pcoin-miner' "$M/systemctl"
    ck "Enter: no settings file without an address" [ ! -e "$H/$CONF" ]
    computer; rm "$M/tty"; install_it
    ck "nobody to ask: the same" eval '[ "$CODE" = 0 ] && printed "needs your address" && [ ! -e "$H/$CONF" ]'
    # The window saves a pool and the cores before there is an address.
    printf 'PAYOUT_ADDRESS=\nTHREADS=6\nPOOL_URL=pool.example:3333\n' > "$H/$CONF"
    touch "$M/miner-off"; install_it ADDRESS="$KEY" CORES=2
    ck "an address after that: the pool and the cores of the window stay" \
        eval 'has $CONF PAYOUT_ADDRESS=$KEY && has $CONF THREADS=6 && has $CONF POOL_URL=pool.example:3333'
    ck "an address after that: and the mining starts" \
        eval 'asked "enable pcoin-miner.service" && asked "restart pcoin-miner.service"'
}

case_05_update() {
    computer; install_it ADDRESS="$KEY"
    printf 'PAYOUT_ADDRESS=%s\nTHREADS=3\nPOOL_URL=pool.example:3333\n' "$OTHER" > "$H/$CONF"
    echo randomxfastmode=1 >> "$H/.pcoin/pcoin.conf"
    printf '[Service]\nCPUQuota=320%%\n' > "$H/$UNITS/pcoind.service.d/nice.conf"
    echo coins > "$H/.pcoin/wallet.dat"; echo old > "$H/$BIN/bitcoind"; echo "[Unit]" > "$H/$UNITS/pcoin-miner.service"
    local before after; keep() { sha256sum "$H/$CONF" "$H/.pcoin/pcoin.conf" "$H/.pcoin/wallet.dat" "$H/$UNITS/pcoind.service.d/nice.conf"; }
    before=$(keep); : > "$M/systemctl"; : > "$M/node"
    install_it ADDRESS="$KEY" DISPLAY=:0; after=$(keep)
    ck "update: every setting stays, above all the address" eval '[ "$CODE" = 0 ] && [ "$before" = "$after" ]'
    ck "update: says what it kept" eval 'printed "Paid to   $OTHER" && printed "pool.example:3333, with 3 of 8"'
    ck "update: the node is new, and so is the service" \
        eval 'grep -q "the new node" "$H/$BIN/bitcoind" && grep -q PCOIN_CONF "$H/$UNITS/pcoin-miner.service"'
    ck "update: asks the old node to stop, before systemd does" \
        eval 'grep -qx stop "$M/node" && asked "stop pcoin-miner.service" && asked "stop pcoind.service"'
    ck "update: the old window closes and the new one opens" eval 'grep -q pcoin-miner-gui "$M/pkill" && [ -s "$M/windows" ]'
    touch "$M/miner-off"; : > "$M/systemctl"; install_it
    ck "update: mining that was switched off stays off, and it says so" \
        eval '[ "$CODE" = 0 ] && printed "off, as you left it" && ! printed "Stop mining:" && ! grep -q "enable pcoin-miner\|start pcoin-miner" "$M/systemctl"'
    ck "update: the node starts all the same" asked "start pcoind.service"
}

case_06_bad_downloads() {
    computer; echo x >> "$M/web/pcoin-linux-x86_64-miner.tar.gz"; install_it ADDRESS="$KEY"
    ck "wrong checksum: refused, nothing is touched" eval '[ "$CODE" = 1 ] && printed "CHECKSUM MISMATCH" && untouched'
    computer; echo "00  another-file" > "$M/web/SHA256SUMS"; install_it ADDRESS="$KEY"
    ck "no checksum: refused, nothing is touched" eval '[ "$CODE" = 1 ] && printed "does not list" && untouched'
    computer; rm "$M/web/dl/pcoin-miner-supervisor"; install_it ADDRESS="$KEY"
    ck "a download fails: refused, nothing is touched" eval '[ "$CODE" = 1 ] && printed "Download failed" && untouched'
    computer; echo '<!DOCTYPE html>' > "$M/web/dl/pcoin-miner-gui"; install_it ADDRESS="$KEY"
    ck "a web page instead of the program: refused, nothing is touched" \
        eval '[ "$CODE" = 1 ] && printed "is not a program" && untouched'
    # The script itself breaks off: sh runs what it got.
    computer
    head -c $(($(wc -c < "$DIR/install-desktop.sh") * 9 / 10)) "$DIR/install-desktop.sh" > "$M/install"
    env -i PATH="$M/bin:/usr/bin:/bin" HOME="$H" ADDRESS="$KEY" "$SH" < "$M/install" > "$M/out" 2>&1
    ck "half of this script: does nothing" eval 'untouched && [ ! -e "$M/urls" ]'
}

case_07_old_or_bare_linux() {
    computer; echo "bitcoind: /lib/x86_64-linux-gnu/libc.so.6: version \`GLIBC_2.38' not found" > "$M/broken"
    install_it ADDRESS="$KEY"
    ck "an old Linux: says which ones are new enough" eval '[ "$CODE" = 1 ] && printed "Ubuntu 24.04" && untouched'
    local m want
    for m in "apt-get:sudo apt install libevent" "dnf:sudo dnf install libevent" "pacman:sudo pacman -S --needed libevent" "zypper:sudo zypper install libevent"; do
        want=${m#*:}; m=${m%%:*}
        computer
        echo "bitcoind: error while loading shared libraries: libevent_extra-2.1.so.7: cannot open shared object file: No such file or directory" > "$M/broken"
        # Only this package manager exists here.
        mkdir "$M/few"; local t; for t in $(ls /usr/bin); do case "$t" in apt-get | dnf | pacman | zypper) : ;; *) ln -s "/usr/bin/$t" "$M/few/$t" ;; esac; done
        fake "$m" <<< 'exit 0'
        sed "s|^TTY=/dev/tty|TTY=$M/tty|" "$DIR/install-desktop.sh" > "$M/install"
        env -i PATH="$M/bin:$M/few" HOME="$H" ADDRESS="$KEY" "$SH" < "$M/install" > "$M/out" 2>&1; CODE=$?
        ck "missing libraries: the command for $m" eval '[ "$CODE" = 1 ] && printed "$want" && untouched'
    done
}

case_08_not_here() {
    computer; echo 0 > "$M/uid"; install_it ADDRESS="$KEY"
    ck "with sudo: refused" eval '[ "$CODE" = 1 ] && printed "without sudo" && untouched'
    computer; touch "$M/package-node"; install_it ADDRESS="$KEY"
    ck "the Debian package mines already: refused, and says how to change over" \
        eval '[ "$CODE" = 1 ] && printed "sudo systemctl disable --now pcoin-miner pcoind" && untouched'
    computer; echo "LISTEN 0 128 0.0.0.0:9444 0.0.0.0:*" > "$M/ports"; install_it ADDRESS="$KEY"
    ck "another node uses the ports: refused" eval '[ "$CODE" = 1 ] && printed "another PCoin node" && untouched'
    computer; echo "LISTEN 0 128 127.0.0.1:19443 0.0.0.0:*" > "$M/ports"; install_it ADDRESS="$KEY"
    ck "a port that only looks like it does not matter" [ "$CODE" = 0 ]
    computer; touch "$M/no-systemd"; install_it ADDRESS="$KEY"
    ck "no systemd for this person: refused" eval '[ "$CODE" = 1 ] && printed "su or sudo" && untouched'
}

case_09_no_window() {
    computer; rm "$M/gtk"; install_it ADDRESS="$KEY" DISPLAY=:0
    ck "no GTK: the mining works all the same" eval '[ "$CODE" = 0 ] && asked "restart pcoin-miner.service"'
    ck "no GTK: says which packages the window needs" printed "needs two packages"
    ck "no GTK: no menu entry that does nothing" eval '[ ! -e "$H/$MENU" ] && [ ! -e "$H/$AUTO" ] && [ ! -e "$M/windows" ]'
}

case_10_remove() {
    computer; install_it ADDRESS="$KEY"; echo coins > "$H/.pcoin/wallet.dat"
    mkdir -p "$H/.config/systemd/user.control/pcoind.service.d"; echo x > "$H/.config/systemd/user.control/pcoind.service.d/50-CPUQuota.conf"
    : > "$M/systemctl"; remove_it
    ck "remove: the wallet, the chain and the settings stay" \
        eval '[ "$CODE" = 0 ] && has .pcoin/wallet.dat coins && [ -e "$H/.pcoin/pcoin.conf" ] && has $CONF PAYOUT_ADDRESS=$KEY'
    ck "remove: everything else is gone" \
        [ "$(cd "$H" && find . \( -type f -o -type l \) | sort | tr '\n' ' ')" = "./.config/pcoin/miner.conf ./.pcoin/pcoin.conf ./.pcoin/wallet.dat " ]
    ck "remove: both services are switched off" \
        eval 'asked "stop pcoin-miner.service" && asked "stop pcoind.service" && asked "disable pcoin-miner.service pcoind.service"'
    ck "remove: nothing runs after a logout any more" grep -qx no "$M/linger"
    sed -i s/^THREADS=.*/THREADS=7/ "$H/$CONF"; install_it
    ck "installed again: the node may use the cores that are in the settings" \
        has "$UNITS/pcoind.service.d/nice.conf" CPUQuota=720%
    computer; echo yes > "$M/linger"; install_it ADDRESS="$KEY"; remove_it
    ck "remove: but leaves that as it is when it was on before" grep -qx yes "$M/linger"
    computer; mkdir -p "$H/.local/bin"; echo mine > "$H/.local/bin/pcoin-miner"; install_it ADDRESS="$KEY"; remove_it
    ck "a pcoin-miner that somebody downloaded is never replaced or removed" has .local/bin/pcoin-miner mine
}

for c in $(declare -F | awk '$3 ~ /^case_/ { print $3 }'); do
    ( "$c" ) > "$W/$c.txt" 2>&1 &
done
wait

cat "$W"/case_*.txt
PASS=$(cat "$W"/case_*.txt | grep -c '^    ok ')
FAIL=$(cat "$W"/case_*.txt | grep -c '^    FAIL ')
echo "total: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ] && [ "$PASS" -gt 0 ]
