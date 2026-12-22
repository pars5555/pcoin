#!/usr/bin/env python3
"""What pcoin-miner-gui, the desktop app, shows and saves. Needs GTK 4.

On a machine without a desktop, in a container:

    docker run --rm --init --network none -v "$PWD/contrib/linux-gui:/t:ro" IMAGE \\
        xvfb-run -a dbus-run-session -- python3 /t/test_gui.py

--init matters: as the first process of a container xvfb-run waits for ever.

IMAGE is debian:trixie with python3-gi python3-gi-cairo gir1.2-gtk-4.0 xvfb
xauth dbus. With SHOTS=folder it also saves a picture of the screen at each step
(needs imagemagick). No node and no systemd: both are faked in a temp home.
"""
import importlib.machinery
import importlib.util
import os
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
PROGRAM = os.path.join(sys.argv[1] if len(sys.argv) > 1 else HERE, "pcoin-miner-gui")
HOME = tempfile.mkdtemp(prefix="gui-test-")
os.environ["HOME"] = HOME
os.environ["PATH"] = HOME + "/bin:" + os.environ["PATH"]
ADDRESS = "pc1q" + "q" * 38
REFUSED = "pool refused this address: closed to NEW miners"


def put(name, text, mode=0o644):
    path = os.path.join(HOME, name)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path + ".new", "w") as fh:
        fh.write(text)
    os.chmod(path + ".new", mode)
    os.replace(path + ".new", path)


def miner(fields):
    put("miner.json", '{"mining": true, "threads": 2, "mode": "fast", "largepages": true, '
                      '"hashespersec": %s}' % fields)


def pool_url():
    with open(os.path.join(HOME, ".config/pcoin/miner.conf")) as fh:
        return [line.strip()[9:] for line in fh if line.startswith("POOL_URL=")][-1]


put(".local/share/pcoin/bin/bitcoin-cli", """#!/bin/sh
case "$2" in
    getcpuminerinfo) cat %s/miner.json ;;
    getblockchaininfo) echo '{"blocks": 22210, "headers": 22210, "initialblockdownload": false, "difficulty": 0.08}' ;;
    getconnectioncount) echo 8 ;;
esac
""" % HOME, 0o755)
put("bin/systemctl", "#!/bin/sh\ncase \"$*\" in *is-active*) echo active ;; esac\n", 0o755)
put(".config/pcoin/miner.conf", "PAYOUT_ADDRESS=%s\nTHREADS=2\nPOOL_URL=\n" % ADDRESS)
miner('900.0, "pool": false')

loader = importlib.machinery.SourceFileLoader("gui", PROGRAM)
sys.dont_write_bytecode = True
gui = importlib.util.module_from_spec(importlib.util.spec_from_loader("gui", loader))
loader.exec_module(gui)
app = gui.App()
results = []


def check(what, ok, got=""):
    results.append(bool(ok))
    print("%s %s%s" % ("ok  " if ok else "FAIL", what, "" if ok else "  got: %r" % (got,)))


def buttons(widget):
    child = widget.get_first_child()
    while child is not None:
        if isinstance(child, gui.Gtk.Button) and child.get_label():
            yield child
        yield from buttons(child)
        child = child.get_next_sibling()


def press(label):
    for button in buttons(app.win):
        if button.get_label() == label:
            button.emit("clicked")
            return
    check("there is a button %r" % label, False, [b.get_label() for b in buttons(app.win)])


def row(name):
    return app.win.rows[name].get_text()


def alone():
    check("alone: MINING", app.win.pill.get_text() == "MINING", app.win.pill.get_text())
    check("alone: the pool row says solo", row("Pool") == "solo", row("Pool"))
    names = [b.get_label() for b in buttons(app.win)]
    check("no button for a pool that takes no new miners",
          not any(n and "pc.am" in n for n in names), names)
    press("ChatLab")


def chosen():
    check("a pool button saves that pool", pool_url() == "pcoin.chatlab.rocks:3333", pool_url())
    miner('0, "pool": true, "poolstate": "refused", "poolstatus": "%s", '
          '"sharesaccepted": 0, "sharesrejected": 0' % REFUSED)


def refused():
    check("refused: NO WORK, not MINING", app.win.pill.get_text() == "NO WORK", app.win.pill.get_text())
    check("refused: the pool's words are on the screen",
          REFUSED in app.win.phint.get_text(), app.win.phint.get_text())
    miner('900.0, "pool": false')


def fallen_back():
    check("the service mines alone meanwhile: MINING again", app.win.pill.get_text() == "MINING",
          app.win.pill.get_text())
    check("and the pool row says so",
          row("Pool") == "solo until pcoin.chatlab.rocks:3333 gives work", row("Pool"))
    check("the pool's words are gone", "gives no work" not in app.win.phint.get_text(),
          app.win.phint.get_text())
    miner('900.0, "pool": true, "poolstate": "mining", "poolstatus": "", '
          '"sharesaccepted": 7, "sharesrejected": 0')


def working():
    check("the pool gives work: MINING", app.win.pill.get_text() == "MINING", app.win.pill.get_text())
    check("the pool row names it", row("Pool") == "pcoin.chatlab.rocks:3333", row("Pool"))
    press("solo")


def solo_again():
    check("the solo button takes the pool out", pool_url() == "", pool_url())


steps = [alone, chosen, refused, fallen_back, working, solo_again]


def step():
    if not steps:
        app.quit()
        return False
    current = steps.pop(0)
    if os.environ.get("SHOTS"):
        subprocess.run(["import", "-window", "root",
                        os.path.join(os.environ["SHOTS"], current.__name__ + ".png")])
    current()
    return True


gui.GLib.timeout_add_seconds(5, step)       # the app reads the node every 2 seconds
gui.GLib.timeout_add_seconds(60, app.quit)
app.run(None)
print("%d of %d ok" % (sum(results), len(results)))
sys.exit(0 if results and all(results) and not steps else 1)
