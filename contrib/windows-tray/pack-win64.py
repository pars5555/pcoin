#!/usr/bin/env python3
r"""Pack the Windows release zip.

    python pack-win64.py --version 1.3.3 --node-zip <old pcoin-win64-miner.zip>

LAYOUT. Only the miner sits at the root; the node binaries move into bin\.
Four .exe files in one folder told a user nothing about which to run -- and the
one to run, PCoinTray.exe, was the smallest and least obvious of them.

    pcoin-<ver>/
      PCoinTray.exe      the thing you double-click
      START HERE.txt
      uninstall.ps1      what Settings > Apps > Uninstall runs
      bin/bitcoind.exe
      bin/bitcoin-cli.exe
      COPYING
      LICENSE-RandomX.txt

THE UNINSTALLER MUST BE IN THE ZIP. install.ps1 writes the Settings > Apps
entry only when uninstall.ps1 is on disk after the copy -- an UninstallString
pointing at a file that was never installed is the v1.2.3 bug over again. This
script did not ship it, while the release it was written against was packed by
hand WITH it, so re-packing from here alone would have quietly removed the
Apps-list entry from every new install and reported success doing it.

FILENAMES DO NOT CHANGE. PCoinTray.exe is named in both installers, the logon
scheduled task and six source files; bitcoin-cli.exe is called by name from
mine.ps1 and the tray. Moving them is safe, renaming them is not.

NEVER Compress-Archive. It writes entry names containing backslashes, so the
whole tree unpacks on Linux and macOS as a few files with \ in their names.
zipfile writes forward slashes; the assert below refuses to ship otherwise.
"""
import argparse, hashlib, os, re, shutil, subprocess, sys, tempfile, zipfile

HERE = os.path.dirname(os.path.abspath(__file__))

# RandomX is compiled into bitcoind.exe under a licence of its own, which asks
# for its text to go along with every copy of the program.
RANDOMX_LICENSE = os.path.normpath(os.path.join(HERE, "..", "..", "src", "randomx", "LICENSE"))

START_HERE = r"""PCoin -- what to run
====================

  Double-click  PCoinTray.exe

That is the miner. It starts the node for you and puts an icon in your system
tray; everything else is driven from there.

  bin\        the node itself (bitcoind) and its command-line tool. You do not
              need to open these -- PCoinTray.exe runs them for you.
  COPYING     licence. RandomX, which the node contains, has its own:
              LICENSE-RandomX.txt.

Prefer one command instead? In PowerShell:

  & ([scriptblock]::Create((irm https://pc.am/dl/mine.ps1)))

That installs, asks whether to mine alone or for a pool and where to pay you, and
starts mining -- no unzipping and nothing to place by hand.
"""

def check_node_release(exe, want):
    """The node must say that it is this release (PCOIN_RELEASE in src/clientversion.h): before a soft
    fork that number is how anybody counts who has upgraded, and a forgotten one makes a new node look
    old. A zip that carries an older node on purpose says which one with --node-release.

    The node is asked, not searched: the Windows compiler stores that text in pieces, so looking for it
    in the file refused a correct node."""
    try:
        out = subprocess.run([exe, "--version"], capture_output=True, text=True, timeout=60).stdout
    except (OSError, subprocess.SubprocessError) as e:
        sys.exit("REFUSING: cannot ask %s which release it is (%s). Pack on Windows, where it runs."
                 % (os.path.basename(exe), type(e).__name__))
    says = re.findall(r"\(PCoin release v(\d+\.\d+\.\d+)\)", out)
    if says != [want]:
        sys.exit("REFUSING: %s says it is PCoin release %s, expected %s. Raise PCOIN_RELEASE and build the "
                 "node again, or pass --node-release if the older node is meant."
                 % (os.path.basename(exe), ", ".join(says) or "(none)", want))
    print("release inside %s: %s" % (os.path.basename(exe), want))

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--version", required=True)
    src_grp = ap.add_mutually_exclusive_group(required=True)
    src_grp.add_argument("--node-zip",
                         help="a previous pcoin-win64-miner.zip to take bitcoind/bitcoin-cli from")
    src_grp.add_argument("--node-dir",
                         help="directory containing freshly built bitcoind.exe and bitcoin-cli.exe")
    ap.add_argument("--tray", default=os.path.join(HERE, "PCoinTray.exe"))
    ap.add_argument("--uninstaller", default=os.path.join(HERE, "uninstall.ps1"))
    ap.add_argument("--node-release", default=None,
                    help="the release bitcoind.exe says it is, when this zip has no new node (default: --version)")
    ap.add_argument("--out", default=None)
    a = ap.parse_args()

    top = "pcoin-%s" % a.version
    out = a.out or os.path.join(HERE, "pcoin-win64-miner.zip")
    if not os.path.isfile(a.tray):
        sys.exit("no PCoinTray.exe at %s -- run build.bat first" % a.tray)
    # Refuse rather than warn: a zip without this installs cleanly, reports
    # success, and leaves the user no way to remove PCoin from Settings.
    if not os.path.isfile(a.uninstaller):
        sys.exit("no uninstall.ps1 at %s" % a.uninstaller)
    if not os.path.isfile(RANDOMX_LICENSE):
        sys.exit("no RandomX licence at %s" % RANDOMX_LICENSE)

    # THE VERSION IN THE BINARY MUST BE THE VERSION ON THE BOX.
    #
    # The tray now answers "am I out of date?" by comparing Build.Version
    # against what pc.am publishes. If that constant is not bumped with the
    # release, every user of the new build is told they are up to date forever
    # -- a silent, self-inflicted denial of every future fix. So this refuses
    # rather than warns: a check that only prints is not a check (doc/ENGINEERING-INVARIANTS.md
    # 7.12).
    vfile = os.path.join(HERE, "Version.cs")
    try:
        vsrc = open(vfile, encoding="utf-8").read()
    except IOError:
        sys.exit("cannot read %s -- the tray's own version is unknown" % vfile)
    vm = re.search(r'Version\s*=\s*"([^"]+)"', vsrc)
    if not vm:
        sys.exit("no Version constant found in %s" % vfile)
    if vm.group(1) != a.version:
        sys.exit("REFUSING: --version is %s but Version.cs says %s. "
                 "Bump Version.cs, install.ps1 $Version and $Sha256 together."
                 % (a.version, vm.group(1)))
    print("version constant in the source: %s (matches --version)" % vm.group(1))

    # AND THE SAME CHECK AGAINST THE ARTIFACT, which is the one that ships.
    #
    # The check above proves what Version.cs SAYS. It does not prove the exe was
    # rebuilt from it. v1.4.29 and v1.4.30 both shipped a PCoinTray.exe still
    # reporting 1.4.28, so every user who installed them was told an update was
    # available for ever -- update, land on the same build, be told again. The
    # source check passed both times; it was aimed at the wrong object.
    #
    # csc writes the constant as a UTF-16 literal in the metadata, so it can be
    # read straight out of the bytes without a decompiler.
    try:
        blob = open(a.tray, "rb").read()
    except IOError:
        sys.exit("cannot read %s -- refusing to pack a binary I cannot inspect" % a.tray)
    text = blob.decode("utf-16-le", "ignore")
    found = sorted(set(re.findall(r"\d+\.\d+\.\d+", text)))
    if a.version not in found:
        sys.exit("REFUSING: %s does not contain the version %s. It contains: %s. "
                 "The exe was not rebuilt after Version.cs was bumped -- run build.bat."
                 % (os.path.basename(a.tray), a.version, ", ".join(found) or "no version at all"))
    print("version inside %s: %s (matches --version)" % (os.path.basename(a.tray), a.version))

    tmp = tempfile.mkdtemp(prefix="pcoinpack")
    try:
        if a.node_dir:
            bitcoind = os.path.join(a.node_dir, "bitcoind.exe")
            bitcoincli = os.path.join(a.node_dir, "bitcoin-cli.exe")
            copying = os.path.normpath(os.path.join(HERE, "..", "..", "COPYING"))
            for p in (bitcoind, bitcoincli, copying):
                if not os.path.isfile(p):
                    sys.exit("missing %s" % p)
        else:
            with zipfile.ZipFile(a.node_zip) as z:
                names = z.namelist()
                def grab(base):
                    hits = [n for n in names if n.rsplit("/", 1)[-1].lower() == base.lower()]
                    if len(hits) != 1:
                        sys.exit("expected exactly one %s in %s, found %d" % (base, a.node_zip, len(hits)))
                    dest = os.path.join(tmp, base)
                    with z.open(hits[0]) as src, open(dest, "wb") as fh:
                        shutil.copyfileobj(src, fh)
                    return dest
                bitcoind = grab("bitcoind.exe")
                bitcoincli = grab("bitcoin-cli.exe")
                copying = grab("COPYING")
        check_node_release(bitcoind, a.node_release or a.version)

        with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
            z.write(a.tray,   "%s/PCoinTray.exe" % top)
            z.write(a.uninstaller, "%s/uninstall.ps1" % top)
            z.writestr("%s/START HERE.txt" % top, START_HERE.replace("\n", "\r\n"))
            z.write(bitcoind,   "%s/bin/bitcoind.exe" % top)
            z.write(bitcoincli, "%s/bin/bitcoin-cli.exe" % top)
            z.write(copying,  "%s/COPYING" % top)
            z.write(RANDOMX_LICENSE, "%s/LICENSE-RandomX.txt" % top)

        with zipfile.ZipFile(out) as z:
            names = z.namelist()
            bad = [n for n in names if "\\" in n]
            assert not bad, "backslashes in entry names: %r" % bad
            roots = {n[len(top) + 1:] for n in names}
            exes_at_root = [n for n in roots if n.lower().endswith(".exe") and "/" not in n]
            assert exes_at_root == ["PCoinTray.exe"], \
                "exactly one exe belongs at the root, found %r" % exes_at_root
            # A check that only prints is not a check (doc/ENGINEERING-INVARIANTS.md).
            assert "uninstall.ps1" in roots, \
                "uninstall.ps1 is missing: every new install would lose its " \
                "Settings > Apps entry, and the install would still say it worked"

        sha = hashlib.sha256(open(out, "rb").read()).hexdigest()
        print("wrote %s" % out)
        for n in sorted(names):
            print("   %s" % n)
        print("\nsha256 %s" % sha)
        print("\nPut this in install.ps1 -- $Version AND $Sha256 move together:")
        print('    [string]$Version = %r,' % a.version)
        print('    [string]$Sha256  = %r,' % sha)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)

main()
