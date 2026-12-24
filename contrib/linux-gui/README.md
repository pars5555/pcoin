# PCoin on a Linux desktop

One line installs everything into the home folder of the person who runs it, without
`sudo`. The same line again updates it, and `--remove` takes it away:

```bash
curl -fsSL https://pc.am/dl/install-desktop.sh | sh
curl -fsSL https://pc.am/dl/install-desktop.sh | sh -s -- --remove
```

For a server there is the Debian package, `contrib/linux-deb`. A computer runs one of
the two, never both: they want the same ports, and the installer refuses.

| file | what it is |
|---|---|
| `install-desktop.sh` | the line above: checks the release, installs it, asks for the address |
| `pcoin-miner-gui` | the PCoin Miner window and its tray icon (GTK 4, Python) |
| `pcoin-miner` | the terminal miner (Python, standard library only); it also works alone, with any node |
| `../linux-deb/pcoin-miner-supervisor` | what the miner service runs, shared with the package |

## What is where afterwards

| | |
|---|---|
| programs | `~/.local/share/pcoin/bin`; `~/.local/bin/pcoin-miner` is a link into it |
| **settings** | `~/.config/pcoin/miner.conf`: `PAYOUT_ADDRESS`, `THREADS`, `POOL_URL` |
| node | `~/.pcoin`: the chain, `pcoin.conf`, and any wallet |
| services | `pcoind` and `pcoin-miner`, as services of that person: `systemctl --user status pcoin-miner` |

Four rules that should survive any rewrite.

**One settings file.** The window writes `~/.config/pcoin/miner.conf`, the terminal miner
reads it, and the unit points the service at it with `PCOIN_CONF`. Without that line the
service reads another file: a new address typed into the window then changes nothing, and
nothing says so.

**No address, no mining.** The miner service is switched on by the first valid address,
in the installer or in the window. The node decides what a valid address is.

**Off means off.** *Stop mining* disables the service, so it stays off after a restart of
the computer and after an update. Other settings are saved but do not start it.

**`~/.pcoin` is never deleted,** because a wallet may be in it.

The node may use as many cores as are set, plus 20% of one (`CPUQuota`). It does its first
sync and builds the fast mode table within that limit, so with one or two cores both take
minutes. `pcoin-miner --cores auto` cannot measure more cores than that either.

## Testing a change

None of these needs a node, root or a network. They run on any Linux computer; the last
one takes about a minute, the others some seconds:

```bash
bash    contrib/linux-gui/test_install.sh    # the installer, on pretend computers
python3 contrib/linux-gui/test_miner.py      # the terminal miner, in a real terminal
python3 contrib/linux-gui/test_address.py    # which addresses the two programs refuse
bash    contrib/linux-deb/test-all.sh        # the supervisor, and the package
```

`test_gui.py` opens the real window and needs GTK 4. Its first lines say how to run it in
a container. Run it with `SHOTS=folder` and look at the pictures: it finds a wrong word,
not an ugly window.

## On a release

1. Raise `VER` in `install-desktop.sh` once the release is out. The line then downloads
   that release and checks it against its `SHA256SUMS`.
2. Copy to `/var/www/pc.am/dl` on the web server, which no website deploy touches:
   `install-desktop.sh`, `pcoin-miner`, `pcoin-miner-gui` and, from `contrib/linux-deb`,
   `pcoin-miner-supervisor`. Copy all four together: the installer takes the other three
   from there.
3. `python contrib/deploy/drift-audit.py dl` compares that folder with this repo.

The programs need glibc 2.34: Ubuntu 22.04, Linux Mint 21, Debian 12, Fedora 35, or newer.
If a new build needs a newer one, change the message in the installer and the list on
pc.am/mining as well.
