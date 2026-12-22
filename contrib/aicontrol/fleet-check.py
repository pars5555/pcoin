import base64
import concurrent.futures
import json
import os
import sys
import urllib.error

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import ac

WIN_PS = r"""
$ErrorActionPreference = 'SilentlyContinue'
$out = @{}
$cfgPath = 'C:\PCoin\pcoin-tray.cfg'
if (Test-Path $cfgPath) {
    $cfg = @{}
    foreach ($line in Get-Content $cfgPath) {
        if ($line -match '^([^=]+)=(.*)$') { $cfg[$matches[1].Trim()] = $matches[2].Trim() }
    }
    $out['cfg'] = $cfg
}
$datadir = 'C:\PCoin\data'
$cookiePath = "$datadir\.cookie"
if (Test-Path $cookiePath) {
    $cookie = (Get-Content $cookiePath -Raw).Trim()
    $parts = $cookie.Split(':', 2)
    $sec = ConvertTo-SecureString $parts[1] -AsPlainText -Force
    $cred = New-Object System.Management.Automation.PSCredential($parts[0], $sec)
    $uri = 'http://127.0.0.1:9443'
    foreach ($m in @('getcpuminerinfo', 'getblockcount')) {
        try {
            $body = '{"jsonrpc":"1.0","id":"c","method":"' + $m + '","params":[]}'
            $r = Invoke-WebRequest -Uri $uri -Method Post -Body $body -ContentType 'application/json' -UseBasicParsing -TimeoutSec 15 -Credential $cred
            $out[$m] = ($r.Content | ConvertFrom-Json).result
        } catch {
            $out[$m + '_err'] = $_.Exception.Message
        }
    }
} else {
    $out['error'] = 'no .cookie file'
}
$out | ConvertTo-Json -Depth 6 -Compress
"""

WIN_ENC = base64.b64encode(WIN_PS.encode("utf-16-le")).decode("ascii")

LINUX_SH = r"""
python3 -c '
import json, os, subprocess
home = os.path.expanduser("~")
cli = os.path.join(home, ".local/share/pcoin/bin/bitcoin-cli")
datadir = os.path.join(home, ".pcoin")
out = {"home": home}
for m in ("getcpuminerinfo", "getblockcount"):
    try:
        p = subprocess.run([cli, "-datadir=" + datadir, m], capture_output=True, text=True, timeout=15)
        if p.returncode == 0:
            try: out[m] = json.loads(p.stdout.strip())
            except Exception: out[m] = p.stdout.strip()
        else:
            out[m + "_err"] = (p.stderr or p.stdout).strip()
    except Exception as e:
        out[m + "_err"] = str(e)
conf_path = os.path.join(home, ".pcoin/miner.conf")
if os.path.exists(conf_path):
    cfg = {}
    for line in open(conf_path):
        line = line.strip()
        if "=" in line and not line.startswith("#"):
            k, _, v = line.partition("=")
            cfg[k.strip()] = v.strip()
    out["cfg"] = cfg
for svc in ("pcoind.service", "pcoin-miner.service"):
    try:
        p = subprocess.run(["systemctl", "--user", "is-active", svc], capture_output=True, text=True, timeout=8)
        out[svc] = p.stdout.strip() or p.stderr.strip()
    except Exception as e:
        out[svc] = str(e)
print(json.dumps(out))
'
"""

WIN_HOSTS = [
    "DESKTOP-AKHQ7BJ",
    "DESKTOP-I5UT4OJ",
    "DESKTOP-5SH2116",
    "DESKTOP-MAKAVST",
    "DESKTOP-VHQ1C8A",
    "DESKTOP-6QIOQ5J",
    "DESKTOP-JTIIJES",
]

LINUX_HOSTS = [
    "cachyos-x8664",
    "parsmint2-HP-Pavilion-Desktop-",
    "pars-mint",
]

devs = ac.devices()
by_name = {}
for d in devs:
    by_name[d.get("device_name") or ""] = d.get("device_id")

def find_dev(name):
    for k, v in by_name.items():
        if name.lower() in k.lower():
            return k, v
    return name, None

def query_win(name):
    full_name, dev_id = find_dev(name)
    if not dev_id:
        return (name, {"status": "not_found"})
    try:
        res = ac.call(dev_id, "run_shell", {
            "command": "powershell -NoProfile -NonInteractive -EncodedCommand " + WIN_ENC,
            "timeout_ms": 60000
        }, timeout=75)
        raw = res.get("result") if isinstance(res, dict) else str(res)
        if not isinstance(raw, str):
            raw = json.dumps(raw)
        # extract JSON line
        for line in raw.splitlines():
            s = line.strip()
            if s.startswith("{") and s.endswith("}"):
                return (name, {"status": "ok", "data": json.loads(s)})
        return (name, {"status": "raw", "raw": raw[:1000]})
    except SystemExit as e:
        return (name, {"status": "offline_or_err", "error": str(e)})
    except Exception as e:
        return (name, {"status": "error", "error": str(e)})

def query_linux(name):
    full_name, dev_id = find_dev(name)
    if not dev_id:
        return (name, {"status": "not_found"})
    try:
        res = ac.call(dev_id, "run_shell", {
            "command": LINUX_SH.strip(),
            "timeout_ms": 60000
        }, timeout=75)
        raw = res.get("result") if isinstance(res, dict) else str(res)
        if not isinstance(raw, str):
            raw = json.dumps(raw)
        for line in raw.splitlines():
            s = line.strip()
            if s.startswith("{") and s.endswith("}"):
                return (name, {"status": "ok", "data": json.loads(s)})
        return (name, {"status": "raw", "raw": raw[:1000]})
    except SystemExit as e:
        return (name, {"status": "offline_or_err", "error": str(e)})
    except Exception as e:
        return (name, {"status": "error", "error": str(e)})

results = {}
with concurrent.futures.ThreadPoolExecutor(max_workers=10) as ex:
    futs = [ex.submit(query_win, h) for h in WIN_HOSTS] + [ex.submit(query_linux, h) for h in LINUX_HOSTS]
    for f in concurrent.futures.as_completed(futs):
        k, v = f.result()
        results[k] = v

ordered = {h: results.get(h) for h in WIN_HOSTS + LINUX_HOSTS}
if "--json" in sys.argv:
    print(json.dumps(ordered, indent=2))
    sys.exit(0)

# Human table. Server: AgentControl (see ac.py / D:\pc.am\AGENTCONTROL.env).
tot_all = tot_win = tot_lin = 0.0
mining = 0
offline = []
rows = []
for h in WIN_HOSTS + LINUX_HOSTS:
    r = ordered[h]
    lin = h in LINUX_HOSTS
    if r["status"] != "ok":
        offline.append(h)
        rows.append((h, "-", "-", "-", "-", "-", "-", "OFFLINE (%s)" % r["status"]))
        continue
    d = r["data"]
    c = d.get("getcpuminerinfo") or {}
    if not c.get("mining"):
        why = d.get("getcpuminerinfo_err") or d.get("error") or "not mining"
        svc = ""
        if lin:
            svc = " pcoind=%s miner=%s" % (d.get("pcoind.service"), d.get("pcoin-miner.service"))
        rows.append((h, "-", "-", "-", "-", "-", "-", "NOT MINING: %s%s" % (str(why)[:70], svc)))
        continue
    mining += 1
    hs = c.get("hashespersec") or 0.0
    tot_all += hs
    if lin: tot_lin += hs
    else: tot_win += hs
    mode = "%s%s" % (c.get("mode"), " LP" if c.get("largepages") else " noLP")
    pool = c.get("poolurl") or "solo"
    sh = "%s/%s" % (c.get("sharesaccepted"), c.get("sharesrejected")) if c.get("pool") else "n/a"
    rows.append((h, mode, pool, c.get("threads"), "%.0f H/s" % hs, sh,
                 d.get("getblockcount") or c.get("poolheight"), "mining"))
print("TOTAL HASHRATE: %.0f H/s (%.2f kH/s)  [Windows %.0f | Linux %.0f]" % (tot_all, tot_all / 1000, tot_win, tot_lin))
print("Mining %d / %d; not mining or offline: %d" % (mining, len(rows), len(rows) - mining))
print()
print("| Machine | Mode | Pool | Threads | Hashrate | Shares acc/rej | Height | Status |")
print("|---|---|---|---|---|---|---|---|")
for r in rows:
    print("| " + " | ".join(str(x) for x in r) + " |")
