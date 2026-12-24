#!/bin/sh
# PCoin on a Linux desktop: the node, the miner and the PCoin Miner window.
#
#     curl -fsSL https://pc.am/dl/install-desktop.sh | sh
#
# No sudo. Everything goes into the home folder of the person who runs it, and
# the node and the miner are systemd services of that person. The same line again
# updates the programs and keeps every setting. This one takes them away, but
# never ~/.pcoin, which holds the chain and any wallet:
#
#     curl -fsSL https://pc.am/dl/install-desktop.sh | sh -s -- --remove
#
# ONE SETTINGS FILE: ~/.config/pcoin/miner.conf. The window writes it and the
# terminal miner reads it, so the service must read it too; its unit says so with
# PCOIN_CONF. Before this script existed our own Linux PCs were set up by hand,
# with a service that read another file: a new address or pool typed into the
# window changed nothing, and nothing said so.
#
# Every download is checked before anything on the computer is touched.
# ADDRESS=pc1q... and CORES=4 in the environment answer the questions.
#
# Pinned to a release, like install.sh, and for the same reason. Raise VER when a
# Linux release ships. test_install.sh tests all of this on a pretend computer.
set -eu

VER=v1.5.1
REL=https://github.com/pars5555/pcoin/releases/download/$VER
TGZ=pcoin-linux-x86_64-miner.tar.gz
SITE=https://pc.am

HOME=${HOME:?HOME is not set}
BIN=$HOME/.local/share/pcoin/bin
DATA=$HOME/.pcoin
CONF=$HOME/.config/pcoin/miner.conf
UNITS=$HOME/.config/systemd/user
QUOTA=$HOME/.config/systemd/user.control/pcoind.service.d/50-CPUQuota.conf
ICON=$HOME/.local/share/icons/hicolor/256x256/apps/pcoin-miner.png
MENU=$HOME/.local/share/applications/pcoin-miner.desktop
AUTO=$HOME/.config/autostart/pcoin-miner.desktop
LINK=$HOME/.local/bin/pcoin-miner
LINGER=$HOME/.local/share/pcoin/linger-was-off
PROGRAMS="bitcoind bitcoin-cli pcoin-miner-supervisor pcoin-miner pcoin-miner-gui"
TTY=/dev/tty

if [ -t 1 ]; then
    B=$(printf '\033[1m'); G=$(printf '\033[32m'); Y=$(printf '\033[33m')
    R=$(printf '\033[31m'); N=$(printf '\033[0m')
else
    B=''; G=''; Y=''; R=''; N=''
fi

say()  { printf '  %s\n' "$*"; }
warn() { printf '  %s%s%s\n' "$Y" "$*" "$N"; }
fail() {
    printf '\n  %s%s%s\n' "$R" "$1" "$N" >&2; shift
    for LINE in "$@"; do printf '  %s\n' "$LINE" >&2; done
    printf '\n' >&2
    exit 1
}
have() { command -v "$1" >/dev/null 2>&1; }
user() { systemctl --user "$@"; }
cli()  { "$BIN/bitcoin-cli" -datadir="$DATA" "$@" 2>/dev/null; }
field() { sed -n "s/.*\"$1\": *\"\{0,1\}\([^\",]*\).*/\1/p" | head -1; }
setting() { sed -n "s/^$1=//p" "$CONF" 2>/dev/null | tail -1; }

# --- can this computer do it? -------------------------------------------------
check_computer() {
    [ "$(id -u)" != 0 ] || fail "Run this as yourself, without sudo." \
        "It installs PCoin into your own home folder." \
        "For a server, use the package: curl -fsSL https://pc.am/dl/install.sh | sudo sh"
    case "$HOME" in
        *[!A-Za-z0-9/._@+-]*) fail "The name of your home folder has a character the miner cannot handle:" "$HOME" ;;
    esac
    case "$(uname -s) $(uname -m)" in
        "Linux x86_64" | "Linux amd64") : ;;
        *) fail "The ready-made programs are for 64-bit Linux PCs. This is $(uname -s) on $(uname -m)." \
               "Build PCoin from source instead: https://github.com/pars5555/pcoin" ;;
    esac
    for T in curl tar gzip sha256sum awk sed install python3 systemctl; do
        have "$T" || fail "This needs the program '$T', and it is not installed here."
    done
    user show-environment >/dev/null 2>&1 || fail "systemd does not run services for you here." \
        "Log in as yourself, on the desktop or over SSH, and run this again." \
        "It does not work after su or sudo, or on a Linux without systemd."
}

# Two nodes on one computer fight for the same ports.
check_other_node() {
    if user is-active --quiet pcoind.service; then return 0; fi     # ours: an update
    if systemctl is-active --quiet pcoind.service 2>/dev/null; then
        fail "PCoin runs on this computer already, from the Debian package." \
             "Keep it, and watch it with:  sudo pcoin-mine" \
             "Or change over to the desktop version. Switch the package off, then run this again:" \
             "  sudo systemctl disable --now pcoin-miner pcoind"
    fi
    if have ss && ss -Hltn 2>/dev/null | awk '{ print $4 }' | grep -q ':944[34]$'; then
        fail "Another program uses port 9443 or 9444. That is probably another PCoin node." \
             "Stop it, then run this again."
    fi
}

# The command that installs what is missing. $1: libs, or window.
how() {
    if have apt-get; then
        if [ "$1" = libs ]; then
            echo "sudo apt install libevent-core-2.1-7t64 libevent-extra-2.1-7t64 libevent-pthreads-2.1-7t64 libsqlite3-0"
        else echo "sudo apt install python3-gi python3-gi-cairo gir1.2-gtk-4.0"; fi
    elif have dnf; then
        if [ "$1" = libs ]; then echo "sudo dnf install libevent sqlite-libs"
        else echo "sudo dnf install python3-gobject python3-cairo gtk4"; fi
    elif have pacman; then
        if [ "$1" = libs ]; then echo "sudo pacman -S --needed libevent sqlite"
        else echo "sudo pacman -S --needed python-gobject python-cairo gtk4"; fi
    elif have zypper; then
        if [ "$1" = libs ]; then echo "sudo zypper install libevent-2_1-7 libsqlite3-0"
        else echo "sudo zypper install python3-gobject python3-gobject-cairo typelib-1_0-Gtk-4_0"; fi
    elif [ "$1" = libs ]; then echo "(your package manager) libevent 2.1 and SQLite 3"
    else echo "(your package manager) PyGObject with cairo, and GTK 4"; fi
}

# --- download and check, before anything changes ------------------------------
get() {
    curl -fsSL --retry 3 --connect-timeout 20 -o "$2" "$1" \
        || fail "Download failed: $1" "Nothing on this computer was changed. Try again in a moment."
}

download() {
    # Not in /tmp: some systems forbid to run a program from there.
    mkdir -p "$HOME/.cache"
    TMP=$(mktemp -d "$HOME/.cache/pcoin-install.XXXXXX")
    trap 'rm -rf "$TMP"' EXIT
    trap 'exit 1' HUP INT TERM
    say "Downloading PCoin $VER..."
    get "$REL/$TGZ" "$TMP/$TGZ"
    get "$REL/SHA256SUMS" "$TMP/SHA256SUMS"
    WANT=$(awk -v f="$TGZ" '$2 == f || $2 == "*" f { print $1; exit }' "$TMP/SHA256SUMS")
    GOT=$(sha256sum "$TMP/$TGZ" | awk '{ print $1 }')
    [ -n "$WANT" ] || fail "The release does not list $TGZ. Nothing was installed."
    [ "$WANT" = "$GOT" ] || fail "CHECKSUM MISMATCH. Nothing was installed." "published $WANT" "got       $GOT"

    for F in pcoin-miner-supervisor pcoin-miner pcoin-miner-gui; do
        get "$SITE/dl/$F" "$TMP/$F"
        # An error page or a hotel's login page is not a program.
        case "$(head -n 1 "$TMP/$F")" in
            '#!/bin/sh' | '#!/usr/bin/env python3') : ;;
            *) fail "$SITE/dl/$F is not a program. Nothing was installed." ;;
        esac
    done
    get "$SITE/brand/pcoin-round-256.png" "$TMP/icon.png"

    tar -xzf "$TMP/$TGZ" -C "$TMP"
    NEW=$(dirname "$(ls "$TMP"/*/bitcoind)")
    mkdir "$TMP/empty"
    for F in bitcoind bitcoin-cli; do
        WHY=$("$NEW/$F" -datadir="$TMP/empty" --version 2>&1) && continue
        case "$WHY" in
            *GLIBC*) fail "This Linux is too old for the ready-made PCoin programs." \
                "They need a system from the end of 2023 or newer: Ubuntu 24.04, Debian 13," \
                "Linux Mint 22, Fedora 39, or anything newer. Nothing was installed." ;;
            *"shared object file"*) fail "PCoin needs libraries that are missing here. Install them, then run this again:" \
                "$(how libs)" ;;
            *) fail "The PCoin programs do not start on this computer:" "$WHY" ;;
        esac
    done
    say "${G}checksum verified, and the programs run here$N"
}

# --- put it into place --------------------------------------------------------
close_window() { ! have pkill || pkill -u "$(id -u)" -f '^[^ ]*python3 [^ ]*/pcoin-miner-gui' || true; }

# A node that is killed has to check its files at the next start: ask it to stop, and wait.
stop_old() {
    user stop pcoin-miner.service >/dev/null 2>&1 || true
    user is-active --quiet pcoind.service || return 0
    say "Stopping the PCoin that runs now..."
    PID=$(user show -p MainPID --value pcoind.service 2>/dev/null) || PID=0
    cli stop >/dev/null || true
    I=0
    while [ "${PID:-0}" -gt 0 ] && [ -d "/proc/$PID" ] && [ $I -lt 150 ]; do sleep 1; I=$((I + 1)); done
    user stop pcoind.service >/dev/null 2>&1 || true
}

# Never half a file, and a program that still runs can be replaced.
put() { install -m "$1" "$2" "$3.new" && mv -f "$3.new" "$3"; }

cores() {
    ALL=$(nproc 2>/dev/null) || ALL=1
    USE=$(setting THREADS)
    [ -n "$USE" ] || USE=${CORES:-$(((ALL + 1) / 2))}      # half of the computer, as on Windows
    case "$USE" in '' | *[!0-9]* | 0) USE=1 ;; esac
    [ "$USE" -le "$ALL" ] || USE=$ALL
}

# Somebody who switched the mining off, in the window or by hand, wants it off
# after an update too.
switched_off() {
    [ -e "$UNITS/pcoin-miner.service" ] && [ -n "$(setting PAYOUT_ADDRESS)" ] || return 1
    ! user is-enabled --quiet pcoin-miner.service 2>/dev/null
}

put_files() {
    mkdir -p "$BIN" "$UNITS/pcoind.service.d" "$(dirname "$CONF")" "$(dirname "$ICON")" \
             "$(dirname "$MENU")" "$(dirname "$AUTO")" "$(dirname "$LINK")"
    [ -d "$DATA" ] || mkdir -m 700 "$DATA"
    for F in bitcoind bitcoin-cli; do put 755 "$NEW/$F" "$BIN/$F"; done
    for F in pcoin-miner-supervisor pcoin-miner pcoin-miner-gui; do put 755 "$TMP/$F" "$BIN/$F"; done
    put 644 "$TMP/icon.png" "$ICON"
    if [ ! -e "$LINK" ] || [ -L "$LINK" ]; then ln -sf "$BIN/pcoin-miner" "$LINK"; fi

    # pcoin.conf, not bitcoin.conf: the node ignores that name without a word.
    [ -e "$DATA/pcoin.conf" ] || cat > "$DATA/pcoin.conf" <<'X'
# Written by install-desktop.sh, once. Safe to edit.
server=1
listen=1
dbcache=300
maxconnections=40
# This chain is too young to estimate fees. Without these two a send fails.
fallbackfee=0.00001
changetype=bech32
addnode=35.239.156.16:9444
addnode=152.53.171.190:9444
addnode=178.105.3.51:9444
X

    cat > "$UNITS/pcoind.service" <<'X'
# Written by install-desktop.sh, and again at every update. Your own changes
# belong into the folder pcoind.service.d beside this file.
[Unit]
Description=PCoin full node

[Service]
ExecStart=%h/.local/share/pcoin/bin/bitcoind -datadir=%h/.pcoin -printtoconsole
ExecStop=%h/.local/share/pcoin/bin/bitcoin-cli -datadir=%h/.pcoin stop
Restart=always
RestartSec=10
# A node that is killed has to check its files at the next start.
TimeoutStopSec=300

[Install]
WantedBy=default.target
X
    # Not BindsTo or PartOf: a restart of the node would stop the miner for good.
    cat > "$UNITS/pcoin-miner.service" <<'X'
# Written by install-desktop.sh, and again at every update. Your own changes
# belong into a folder pcoin-miner.service.d beside this file.
[Unit]
Description=PCoin miner
After=pcoind.service
Wants=pcoind.service

[Service]
Environment=PCOIN_BIN=%h/.local/share/pcoin/bin
Environment=PCOIN_DATADIR=%h/.pcoin
# The settings file of the PCoin Miner window. Another one here, and the window
# changes nothing.
Environment=PCOIN_CONF=%h/.config/pcoin/miner.conf
Environment="PCOIN_SETUP=the PCoin Miner window"
ExecStart=%h/.local/share/pcoin/bin/pcoin-miner-supervisor
Restart=always
RestartSec=15

[Install]
WantedBy=default.target
X
    # The window writes this file too, whenever the number of cores changes.
    [ -e "$UNITS/pcoind.service.d/nice.conf" ] || cat > "$UNITS/pcoind.service.d/nice.conf" <<X
# Written by install-desktop.sh.
[Service]
# $USE mining cores plus 20% of a core of headroom for the
# node itself; systemd counts one whole core as 100%.
CPUQuota=$((USE * 100 + 20))%
CPUWeight=20
Nice=15
IOSchedulingClass=idle
MemoryHigh=4G
X
    user daemon-reload
}

start_node() {
    say "Starting the node..."
    user enable pcoind.service >/dev/null 2>&1 || true
    user start pcoind.service || true
    I=0
    until BLOCK=$(cli getblockcount); do
        I=$((I + 1))
        [ $I -lt 90 ] || fail "The node gives no answer. See why:" "journalctl --user -u pcoind -n 40"
        sleep 2
    done
}

# --- the one question ---------------------------------------------------------
# THE NODE decides whether an address is good, through the terminal miner, which
# knows the rules. A check that failed is not a yes.
ask_address() {
    ADDR=$(setting PAYOUT_ADDRESS)
    [ -z "$ADDR" ] || return 0
    ADDR=${ADDRESS:-}
    while :; do
        if [ -z "$ADDR" ]; then
            (: < "$TTY") 2>/dev/null || return 0        # nobody there to ask
            printf '\n  %sWhere should your mining rewards be paid?%s\n' "$B" "$N"
            say "Paste a PCoin address of yours. It starts with pc1q."
            say "No address yet? Get one from the wallet: https://pc.am/wallet/"
            printf '  Address, or Enter to do this later: '
            IFS= read -r ADDR < "$TTY" || ADDR=''
            ADDR=$(printf '%s' "$ADDR" | tr -d '[:space:]')
            [ -n "$ADDR" ] || return 0
        fi
        WHY=$(python3 "$BIN/pcoin-miner" --cli "$BIN/bitcoin-cli" --datadir "$DATA" \
              --check-address "$ADDR" 2>&1) && break
        warn "${WHY:-That address could not be checked.}"
        ADDR=''
    done
    POOL=$(setting POOL_URL)        # the window lets people choose one before the address
    {
        echo "# PCoin miner. The PCoin Miner window writes this file too."
        echo "PAYOUT_ADDRESS=$ADDR"
        echo "THREADS=$USE"
        echo "# A pool as host:port. Empty: mine alone. https://pc.am/mining/#pools"
        echo "POOL_URL=$POOL"
    } > "$CONF"
}

start_miner() {
    # Without an address the service would only give up and start again, for ever.
    [ -n "$ADDR" ] && [ "$OFF" = no ] || return 0
    user enable pcoin-miner.service >/dev/null 2>&1 || true
    user restart pcoin-miner.service || true
}

# Keep mining after a logout, and start with the computer.
keep_running() {
    have loginctl || return 0
    [ "$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null)" = yes ] && return 0
    if loginctl --no-ask-password enable-linger >/dev/null 2>&1; then : > "$LINGER"; fi
}

# --- the window ---------------------------------------------------------------
put_window() {
    WINDOW=no
    python3 - >/dev/null 2>&1 <<'X' || return 0
import gi
gi.require_version("Gtk", "4.0")
gi.require_foreign("cairo")
from gi.repository import Gtk
X
    WINDOW=yes
    for F in "$MENU" "$AUTO"; do
        cat > "$F" <<X
[Desktop Entry]
Type=Application
Name=PCoin Miner
Comment=Mine PCoin with this computer
Exec=$BIN/pcoin-miner-gui$([ "$F" = "$MENU" ] || echo ' --hidden')
Icon=pcoin-miner
Terminal=false
Categories=Network;
StartupWMClass=am.pc.pcoin.miner
X
    done
    [ -n "${WAYLAND_DISPLAY:-}${DISPLAY:-}" ] || return 0
    nohup "$BIN/pcoin-miner-gui" >/dev/null 2>&1 < /dev/null &
}

# --- what came out of it ------------------------------------------------------
report() {
    INFO=$(cli getblockchaininfo) || INFO=''
    BLOCK=$(printf '%s\n' "$INFO" | field blocks)
    ALL_BLOCKS=$(printf '%s\n' "$INFO" | field headers)
    BEHIND=$(printf '%s\n' "$INFO" | field initialblockdownload)
    POOL=$(setting POOL_URL)
    ON=$(setting THREADS)

    printf '\n  %sPCoin %s is installed.%s\n\n' "$G$B" "$VER" "$N"
    if [ "${ALL_BLOCKS:-0}" = 0 ]; then say "Node      started, and looking for other nodes"
    else say "Node      block ${BLOCK:-?} of $ALL_BLOCKS$([ "$BEHIND" != true ] || echo ', still catching up')"; fi
    if [ -n "$ADDR" ]; then
        say "Paid to   $ADDR"
        if [ "$OFF" = yes ]; then
            say "Mining    off, as you left it. Start it in the window, or with:"
            say "          systemctl --user enable --now pcoin-miner"
        else say "Mining    ${POOL:-alone (solo)}, with ${ON:-1} of $ALL cores"; fi
        if [ "$OFF" = no ] && [ -z "$POOL" ] && [ "$BEHIND" != false ]; then
            say "          It begins by itself when the node has caught up. The first time"
            say "          takes a while. You can close this terminal."
        fi
    else
        warn "Nothing is mining yet: it needs your address. Enter it in the PCoin Miner"
        warn "window, or run this again."
    fi
    printf '\n'
    if [ "$WINDOW" = yes ]; then
        say "The window is in your applications menu: ${B}PCoin Miner$N. Cores, pool, address and"
        say "fast mode are set there. Closing it does not stop the mining."
    else
        say "The PCoin Miner window needs two packages that are missing here. Install them,"
        say "then run this again:  $(how window)"
        say "Without the window, watch it with:  $LINK"
    fi
    if [ -n "$ADDR" ] && [ "$OFF" = no ]; then say "Stop mining:   systemctl --user disable --now pcoin-miner"; fi
    say "Remove PCoin:  curl -fsSL $SITE/dl/install-desktop.sh | sh -s -- --remove"
    printf '\n'
}

remove() {
    say "Removing PCoin from $HOME..."
    close_window
    stop_old
    user disable pcoin-miner.service pcoind.service >/dev/null 2>&1 || true
    rm -f "$UNITS/pcoin-miner.service" "$UNITS/pcoind.service" "$UNITS/pcoind.service.d/nice.conf" \
          "$QUOTA" "$MENU" "$AUTO" "$ICON"
    [ ! -L "$LINK" ] || rm -f "$LINK"
    for F in $PROGRAMS; do rm -f "$BIN/$F"; done
    if [ -e "$LINGER" ]; then loginctl --no-ask-password disable-linger >/dev/null 2>&1 || true; rm -f "$LINGER"; fi
    rmdir "$UNITS/pcoind.service.d" "$(dirname "$QUOTA")" "$BIN" "$(dirname "$BIN")" 2>/dev/null || true
    user daemon-reload || true
    printf '\n'
    say "${G}PCoin is removed.$N These are still here, because only you may delete them:"
    say "  $DATA   the chain, and any wallet"
    say "  $CONF   your settings"
    printf '\n'
}

# Everything is in functions, so that a download that breaks off runs nothing.
main() {
    case "${1:-}" in
        --remove) [ "$(id -u)" != 0 ] || fail "Run this as yourself, without sudo."; remove; exit 0 ;;
        '') : ;;
        *) fail "Unknown option: $1" "The only one is --remove." ;;
    esac
    printf '\n  %sPCoin for the Linux desktop%s\n\n' "$B" "$N"
    check_computer
    check_other_node
    download
    cores
    if switched_off; then OFF=yes; else OFF=no; fi
    close_window
    stop_old
    put_files
    start_node
    ask_address
    start_miner
    keep_running
    put_window
    report
}
main "$@"
