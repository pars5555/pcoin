#!/usr/bin/env python3
"""What pcoin-miner-gui, the desktop app, shows, saves and starts. Needs GTK 4.

On a machine without a desktop, in a container:

    docker run --rm --init --network none -v "$PWD/contrib/linux-gui:/t:ro" IMAGE \\
        xvfb-run -a dbus-run-session -- python3 /t/test_gui.py

--init matters: as the first process of a container xvfb-run waits for ever.

IMAGE is debian:trixie with python3-gi python3-gi-cairo gir1.2-gtk-4.0 xvfb
xauth dbus. With SHOTS=folder it also saves a picture of the screen at each step
(needs imagemagick); CORES=32 shows it on a bigger computer. No node and no
systemd: both are faked in a temp home.
"""
import importlib.machinery
import importlib.util
import os
import re
import subprocess
import sys
import tempfile
import time
import traceback

HERE = os.path.dirname(os.path.abspath(__file__))
PROGRAM = os.path.join(sys.argv[1] if len(sys.argv) > 1 else HERE, "pcoin-miner-gui")
HOME = tempfile.mkdtemp(prefix="gui-test-")
os.environ["HOME"] = HOME
os.environ["PATH"] = HOME + "/bin:" + os.environ["PATH"]
CONF = ".config/pcoin/miner.conf"
ADDRESS = "pc1q" + "q" * 38
OTHER = "pc1q" + "p" * 38
REFUSED = "pool refused this address: closed to NEW miners"


def put(name, text, mode=0o644):
    path = os.path.join(HOME, name)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path + ".new", "w") as fh:
        fh.write(text.replace("HOME", HOME))
    os.chmod(path + ".new", mode)
    os.replace(path + ".new", path)


def miner(fields):
    put("miner.json", '{"mining": true, "threads": 2, "mode": "fast", "largepages": false, '
                      '"largepagesreason": "no hugetlb pool", "hashespersec": %s}' % fields)


NODE = """#!/bin/sh
case "$2" in
    getcpuminerinfo) if [ -e HOME/on ]; then cat HOME/miner.json; else echo '{"mining": false, "pool": false}'; fi ;;
    getblockchaininfo) echo '{"blocks": 22210, "headers": 22210, "initialblockdownload": false, "difficulty": 0.08}' ;;
    getconnectioncount) echo 8 ;;
    validateaddress) case "$3" in
        pc1q*) echo '{"isvalid": true, "isscript": false, "iswitness": true, "witness_version": 0}' ;;
        *) echo '{"isvalid": false}' ;; esac ;;
esac
"""
put("bin/systemctl", """#!/bin/sh
echo "$*" >> HOME/asked
case "$*" in
    "--user is-active pcoin-miner") if [ -e HOME/on ]; then echo active; else echo inactive; fi ;;
    "--user start pcoin-miner" | "--user restart pcoin-miner") touch HOME/on ;;
    "--user try-restart pcoin-miner") : ;;      # only what runs
    "--user enable --now pcoin-miner") touch HOME/on ;;
    "--user disable --now pcoin-miner") rm -f HOME/on ;;
    *CPUQuotaPerSecUSec*) echo 2.200000s ;;
esac
""", 0o755)
put("asked", "")
miner('900.0, "pool": false')

loader = importlib.machinery.SourceFileLoader("gui", PROGRAM)
sys.dont_write_bytecode = True
gui = importlib.util.module_from_spec(importlib.util.spec_from_loader("gui", loader))
loader.exec_module(gui)
gui.CORES = int(os.environ.get("CORES", 8))
app = gui.App()
results = []


def check(what, ok, got=""):
    results.append(bool(ok))
    print("%s %s%s" % ("ok  " if ok else "FAIL", what, "" if ok else "  got: %r" % (got,)), flush=True)


# --- what to look at ---------------------------------------------------------
def buttons(widget):
    child = widget.get_first_child()
    while child is not None:
        if isinstance(child, gui.Gtk.Button) and child.get_label():
            yield child
        yield from buttons(child)
        child = child.get_next_sibling()


def names():
    return [b.get_label() for b in buttons(app.win)]


def pill():
    return app.win.pill.get_text()


def hint():
    return app.win.phint.get_text()


def busy():
    return app.win.busy


def screen_height():
    return app.win.get_display().get_monitors().get_item(0).get_geometry().height


def row(name):
    return lambda: app.win.rows[name].get_text()


def wheel_turns(widget):
    """Does the mouse wheel change this one, instead of scrolling the window?"""
    listeners = widget.observe_controllers()
    return any(isinstance(c, gui.Gtk.EventControllerScroll)
               and c.get_propagation_phase() != gui.Gtk.PropagationPhase.NONE
               for c in map(listeners.get_item, range(listeners.get_n_items())))


def conf(key):
    def read():
        try:
            with open(os.path.join(HOME, CONF)) as fh:
                return dict(line.strip().split("=", 1) for line in fh if "=" in line).get(key, "")
        except OSError:
            return None
    return read


MINING = "(start|restart|enable|enable --now) pcoin-miner"


def asked(what):
    """How often systemd was asked to do exactly this."""
    with open(HOME + "/asked") as fh:
        return len(re.findall("^--user %s$" % what, fh.read(), re.M))


# --- what a person does ------------------------------------------------------
def press(label):
    for button in buttons(app.win):
        if button.get_label() == label:
            button.emit("clicked")
            return
    check("there is a button %r" % label, False, names())


def fast_mode():
    app.win.fast.set_active(not app.win.fast.get_active())


def enter(address):
    app.win.addr.set_text(address)
    app.win.addr.get_next_sibling().emit("clicked")      # the Set beside it


# Each yield is (what, read, wanted): wait until read() gives what is wanted.
def story():
    # The window alone, without the rest.
    yield "no node: NOT INSTALLED", pill, "NOT INSTALLED"
    check("no node: says how to install it", "pc.am/dl/install-desktop.sh | sh" in hint(), hint())
    press("Start mining")
    yield "no node: the button gives an answer", busy, False
    check("no node: and starts nothing", hint() == gui.NO_NODE and not asked(MINING), hint())
    fast_mode()
    yield "no node: fast mode gives the same answer", app.win.fhint.get_text, gui.NO_NODE

    # What install-desktop.sh leaves when nobody gave it an address.
    put(".pcoin/pcoin.conf", "server=1\n")
    put(".local/share/pcoin/bin/bitcoin-cli", NODE, 0o755)
    yield "no address: NO ADDRESS", pill, "NO ADDRESS"
    check("no address: says what to do", hint() == gui.NO_ADDRESS, hint())
    yield "no address: the line about installing it is gone", app.win.fhint.get_text, ""
    press("Start mining")
    yield "no address: the button gives an answer", busy, False
    press("Rabid Mining")
    yield "no address: a pool is saved", conf("POOL_URL"), "pcn.rabidmining.com:6333"
    yield "no address: and the answer stands", busy, False
    app.win.scale.set_value(2)
    yield "no address: the cores are saved", conf("THREADS"), "2"
    yield "no address: with an answer too", busy, False
    fast_mode()
    yield "no address: fast mode is saved", gui.fast_requested, True
    yield "no address: with an answer as well", busy, False
    check("no address: but nothing is started", gui.NO_ADDRESS in hint() and not asked(MINING), hint())
    enter("nonsense")
    yield ("a wrong address: refused, with the reason", app.win.ahint.get_text,
           "The node says that is not a valid PCoin address. Nothing was changed.")
    check("a wrong address: is not saved, and starts nothing",
          conf("PAYOUT_ADDRESS")() == "" and not asked(MINING), conf("PAYOUT_ADDRESS")())

    enter(ADDRESS)
    yield "the first address: MINING", pill, "MINING"
    check("the first address: is saved, and the pool and the cores stay",
          (conf("PAYOUT_ADDRESS")(), conf("POOL_URL")(), conf("THREADS")())
          == (ADDRESS, "pcn.rabidmining.com:6333", "2"), conf("PAYOUT_ADDRESS")())
    check("the first address: the miner starts with the computer from now on",
          asked("enable pcoin-miner") == 1 and asked("restart pcoin-miner") == 1)
    check("the request for an address is gone", gui.NO_ADDRESS not in hint(), hint())
    enter(OTHER)
    yield "another address: is saved", conf("PAYOUT_ADDRESS"), OTHER
    yield "another address: with an answer", app.win.ahint.get_text, "Saved. Rewards now go to this address."
    check("another address: whether the miner starts with the computer is left alone",
          asked("enable pcoin-miner") == 1, asked("enable pcoin-miner"))

    press("solo")
    yield "the solo button takes the pool out", conf("POOL_URL"), ""
    yield "alone: the pool row says solo", row("Pool"), "solo"
    yield "alone: MINING", pill, "MINING"
    check("fast mode: how to get more, in plain words; the node's own words are the tooltip",
          "pc.am/mining" in app.win.fhint.get_text() and app.win.fhint.get_tooltip_text() == "no hugetlb pool",
          app.win.fhint.get_text())
    check("no button for a pool that takes no new miners",
          not any("pc.am" in n for n in names()), names())
    size, screen = (app.win.get_width(), app.win.get_height()), screen_height()
    check("the window is as wide as it was made, and not taller than the screen",
          size[0] == 430 and size[1] <= screen, (size, screen))

    check("the mouse wheel over the slider leaves the cores alone",
          wheel_turns(gui.Gtk.Scale()) and not wheel_turns(app.win.scale))

    press("ChatLab")
    yield "a pool button saves that pool", conf("POOL_URL"), "pcoin.chatlab.rocks:3333"
    miner('0, "pool": true, "poolstate": "refused", "poolstatus": "%s", '
          '"sharesaccepted": 0, "sharesrejected": 0' % REFUSED)
    yield "refused: NO WORK, not MINING", pill, "NO WORK"
    check("refused: the pool's words are on the screen", REFUSED in hint(), hint())
    miner('900.0, "pool": false')
    yield "the service mines alone meanwhile: MINING again", pill, "MINING"
    yield "and the pool row says so", row("Pool"), "solo until pcoin.chatlab.rocks:3333 gives work"
    check("the pool's words are gone", "gives no work" not in hint(), hint())
    miner('900.0, "pool": true, "poolstate": "mining", "poolstatus": "", '
          '"sharesaccepted": 7, "sharesrejected": 0')
    yield "the pool gives work: the row names it", row("Pool"), "pcoin.chatlab.rocks:3333"
    check("the pool gives work: MINING", pill() == "MINING", pill())

    press("Stop mining")
    yield "stopped: PAUSED", pill, "PAUSED"
    yield "stopped: the button offers to start", app.win.onoff.get_label, "Start mining"
    check("stopped: also after a restart of the computer", asked("disable --now pcoin-miner") == 1)
    check("stopped: the address stays", conf("PAYOUT_ADDRESS")() == OTHER, conf("PAYOUT_ADDRESS")())
    press("solo")
    yield "stopped: another pool is saved", conf("POOL_URL"), ""
    yield "stopped: with an answer", busy, False
    fast_mode()
    yield "stopped: fast mode is saved", gui.fast_requested, False
    yield "stopped: with an answer too", busy, False
    enter(ADDRESS)
    yield "stopped: another address is saved", conf("PAYOUT_ADDRESS"), ADDRESS
    yield "stopped: with an answer as well", busy, False
    check("stopped: none of these starts it again", pill() == "PAUSED" and not os.path.exists(HOME + "/on"), pill())
    press("Start mining")
    yield "started again: MINING", pill, "MINING"
    check("started again: also after a restart of the computer", asked("enable --now pcoin-miner") == 1)


tale, now = story(), []


def look():
    """Four times a second: is it there yet?"""
    try:
        if app.win is None:
            return True
        if now:
            what, read, wanted, until = now
            got = read()
            if got != wanted and time.monotonic() < until:
                return True
            check(what, got == wanted, got)
            if os.environ.get("SHOTS"):
                time.sleep(0.1)
                while gui.GLib.MainContext.default().iteration(False):
                    pass
                subprocess.run(["import", "-window", "root", "%s/%02d-%s.png" % (
                    os.environ["SHOTS"], len(results), re.sub("[^a-z]+", "-", what.lower()))])
        now[:] = [*next(tale), time.monotonic() + 12]
        return True
    except StopIteration:
        now.clear()
    except Exception:
        traceback.print_exc()
        results.append(False)
    app.quit()
    return False


gui.GLib.timeout_add(250, look)
app.run(None)
print("%d of %d ok" % (sum(results), len(results)))
sys.exit(0 if results and all(results) and not now else 1)
