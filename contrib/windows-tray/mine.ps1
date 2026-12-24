<#
  PCoin: install and start mining, alone or for a pool, in one command.

    & ([scriptblock]::Create((irm https://pc.am/dl/mine.ps1)))

  It asks for what it is not told. This asks nothing:

    & ([scriptblock]::Create((irm https://pc.am/dl/mine.ps1))) -Address pc1qyour... -Threads 4 -Pool solo

  -Pool takes host:port of any pool, or solo for mining alone.

  WHY THIS EXISTS. install.ps1 installs; the pc.am page then shows a
  bitcoin-cli line to start mining. Run the second without the first and you get
  "is not recognized as the name of a cmdlet" pointing at a path that was never
  created -- the fallback location, which only looks wrong. This does both, in
  order, and refuses to skip the parts that matter.

  THE APP DOES THE MINING. Pool and payout address go into the app's own
  settings and the app is started on them. This script used to start mining
  through bitcoin-cli instead: the app knew nothing of it, so the next restart
  went back to whatever the app had, which on a new PC was solo mining to an
  address of its own.

  ADMIN IS OPTIONAL AND THAT IS DELIBERATE. Admin gets you C:\PCoin; without it
  everything lands in %LOCALAPPDATA%\PCoin and works identically. A one-liner
  that demands elevation is a one-liner most people will not run, so the
  installer asks once and carries on after a no.

  WHAT IT WILL NOT DO:
    * mine alone before the node has synced. That builds blocks on a chain nobody
      else has -- they are orphaned and pay nothing. The app waits for the sync by
      itself, also when this window is closed. A pool supplies the block, so
      mining for one does not wait.
    * choose a pool. PCoin's own take no new miners, and which other one to trust
      is for the person at the keyboard to say.
    * accept a payout address the NODE has not validated. No regex: a typo that
      passes a pattern check still sends every reward somewhere unspendable.
    * accept a pc1z address before the network protects it (block 24,000).
#>
param(
    [string]$Address = '',
    [int]$Threads = 0,
    [string]$Pool = '',                # host:port, or solo; asks when empty
    [int]$SyncTimeoutMin = 0,          # how long to watch the node catch up; 0 = to the end
    [switch]$SkipInstall
)
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

function Say  ($m) { Write-Host "  $m" }
function Warn ($m) { Write-Host "  $m" -ForegroundColor Yellow }
# Not "exit": in the window this was pasted into, that closes the window and the
# reason with it.
function Die  ($m) { throw $m }

function Rpc {
    param([Parameter(ValueFromRemainingArguments = $true)]$Args)
    $out = & $cli "-datadir=$data" @Args 2>&1
    if ($LASTEXITCODE -ne 0) { throw ($out | Out-String).Trim() }
    return ($out | Out-String).Trim()
}

# The app's settings: one name=value per line, UTF-8.
function Get-Setting([string]$Name) {
    foreach ($line in @(Get-Content -LiteralPath $cfg -Encoding UTF8)) {
        if ($line -match '^\s*(\w+)\s*=\s*(.*?)\s*$' -and $Matches[1] -eq $Name) { return $Matches[2] }
    }
    return ''
}

# Every line that is not named here stays as it is.
function Set-Settings([Collections.IDictionary]$New, [string[]]$Drop) {
    $names = @($New.Keys) + $Drop
    $lines = @(Get-Content -LiteralPath $cfg -Encoding UTF8 | Where-Object { $names -notcontains ($_ -split '=')[0].Trim() })
    foreach ($k in $New.Keys) { $lines += "$k=$($New[$k])" }
    Set-Content -LiteralPath $cfg -Value $lines -Encoding UTF8
}

# A pool the way the app wants it (host:port), "solo", or nothing when the text is
# neither. The app mines SOLO when it cannot read what stands in its settings.
function Read-Pool([string]$Text) {
    $p = ($Text.Trim() -replace '^(stratum\+)?tcp://', '').Trim().TrimEnd('/')
    if ($p -eq 'solo') { return 'solo' }
    if ($p -match '^([A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?|\[[0-9A-Fa-f:.]+\]):([0-9]{1,5})$' -and
        [int]$Matches[3] -ge 1 -and [int]$Matches[3] -le 65535) { return $p }
    return ''
}

function Test-Running { return [bool](Get-Process PCoinTray -ErrorAction SilentlyContinue) }

# Ends the node on our data folder, whoever started it, and waits until it has
# let go of the folder: the app would otherwise find it half gone.
function Stop-Node {
    try { Rpc stop | Out-Null } catch { }
    $lock = Join-Path $data '.lock'
    for ($i = 0; $i -lt 90 -and (Test-Path -LiteralPath $lock); $i++) {
        try { [IO.File]::Open($lock, 'Open', 'ReadWrite', 'None').Close(); return } catch { Start-Sleep -Seconds 1 }
    }
}

# Through the sign-in task when that starts this copy, because then the app has
# the rights it has after every sign-in (large pages need them). Else directly.
function Start-App {
    $exe = Join-Path $root 'PCoinTray.exe'
    foreach ($way in 'task', 'directly') {
        try {
            if ($way -eq 'directly') { Start-Process -FilePath $exe -WorkingDirectory $root }
            elseif ("$((Get-ScheduledTask -TaskName PCoinMiner -ErrorAction Stop).Actions.Execute)".Trim('"') -eq $exe) {
                Start-ScheduledTask -TaskName PCoinMiner -ErrorAction Stop
            } else { continue }
        } catch { continue }
        for ($i = 0; $i -lt 10; $i++) {
            if (Test-Running) { return $true }
            Start-Sleep -Seconds 1
        }
    }
    return $false
}

$isAdmin = ([Security.Principal.WindowsPrincipal] `
    [Security.Principal.WindowsIdentity]::GetCurrent()
  ).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

$given = $Pool.Trim()
$Pool = Read-Pool $given
if ($given -and -not $Pool) { Die "-Pool must be solo or host:port, for example pool.example.com:3333. Not: $given" }

Write-Host ''
Say ("Running {0}." -f $(if ($isAdmin) { 'as administrator' }
                         else { 'without administrator rights; the installer asks for them, and works without' }))

# ---- 1. install -----------------------------------------------------------
$homes = @('C:\PCoin', (Join-Path $env:LOCALAPPDATA 'PCoin'))
if (-not $SkipInstall) {
    Say 'Installing PCoin (downloads the release zip and verifies its SHA-256)...'
    $installer = 'https://pc.am/dl/install.ps1'
    try   { $src = (Invoke-WebRequest $installer -UseBasicParsing).Content }
    catch { Die "Could not fetch $installer -- $($_.Exception.Message)" }
    # Install only; the app is started below, on the settings made here. A PC
    # that mines already keeps its level until then: -NoMine writes "off" into
    # its settings, and that would stay if this were stopped half-way.
    $new = -not ($homes | Where-Object { Test-Path (Join-Path $_ 'pcoin-tray.cfg') })
    & ([scriptblock]::Create($src)) -NoMine:$new -NoStart -Wait
    Say 'Install step finished.'
}

# ---- 2. locate what we just installed -------------------------------------
$root = $homes | Where-Object { Test-Path (Join-Path $_ 'bitcoin-cli.exe') } | Select-Object -First 1
if (-not $root) {
    Die ('bitcoin-cli.exe is not in C:\PCoin or ' + $env:LOCALAPPDATA + '\PCoin. ' +
         'The install did not complete -- scroll up for its error, and do not re-run the mining command yet.')
}
$cli  = Join-Path $root 'bitcoin-cli.exe'
$cfg  = Join-Path $root 'pcoin-tray.cfg'
# Now, and not after an hour of syncing.
try { [IO.File]::Open($cfg, 'OpenOrCreate', 'ReadWrite', 'ReadWrite').Close() }
catch { Die "This window may not change $cfg. Run the same command in PowerShell as administrator." }
$data = Get-Setting 'datadir'
if (-not $data) { $data = Join-Path $root 'data' }
Say "Using $root"

# The app keeps its settings in memory and writes the file from there, so it
# must not run while this script changes the file.
Get-Process PCoinTray -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
for ($i = 0; $i -lt 20 -and (Test-Running); $i++) { Start-Sleep -Seconds 1 }
if (Test-Running) {
    Die ('PCoin Miner is running with administrator rights, so this window cannot close it. Right-click its icon ' +
         'near the clock, choose "Stop mining and exit", and run this again.')
}

$up = $false
try {
    # ---- 3. a node of our own until everything is known -------------------
    Say 'Waiting for the node to answer...'
    $deadline = (Get-Date).AddMinutes(3)
    $tried = $false
    while ($true) {
        try { Rpc getblockchaininfo | Out-Null; break } catch {
            if (-not $tried) {
                $tried = $true
                Start-Process -FilePath (Join-Path $root 'bitcoind.exe') -ArgumentList "`"-datadir=$data`"" -WorkingDirectory $root -WindowStyle Hidden
            }
            if ((Get-Date) -gt $deadline) { Die "The node is not answering RPC after 3 minutes. The reason is at the end of $data\debug.log" }
            Start-Sleep -Seconds 5
        }
    }
    Say 'Node is up.'

    # ---- 4. alone or for a pool -------------------------------------------
    $had = Read-Pool (Get-Setting 'poolurl')
    while (-not $Pool) {
        Write-Host ''
        Say 'Mine alone (solo), or for a pool? Alone, every block you find is yours, but that is rare.'
        Say 'A pool pays small amounts often and takes a fee.'
        Say 'Pools that take new miners: https://pc.am/mining/#pools'
        if ($had) { $answer = Read-Host "  Pool as host:port, solo, or press Enter for $had" }
        else      { $answer = Read-Host '  Pool as host:port, or press Enter for solo' }
        if (-not "$answer".Trim()) { $answer = if ($had) { $had } else { 'solo' } }
        $Pool = Read-Pool $answer
        if (-not $Pool) { Warn 'That is not a pool address. It looks like this: pool.example.com:3333' }
    }
    $solo = $Pool -eq 'solo'

    # ---- 5. payout address, validated BY THE NODE -------------------------
    while ($true) {
        if (-not $Address) {
            Write-Host ''
            Say 'Where should your mining rewards be paid?'
            Say 'Paste a PCoin address you control -- it starts with pc1q. The node checks it before we start.'
            $Address = (Read-Host '  Payout address').Trim()
        }
        if (-not $Address) { Warn 'An address is required -- block rewards have to go somewhere.'; continue }
        try {
            $v = Rpc validateaddress $Address | ConvertFrom-Json
            if (-not $v.isvalid) {
                Warn "The node says that is not a valid PCoin address: $Address"
                $Address = ''; continue
            }
            if ($v.witness_version -gt 2) {
                Warn "The network does not know that kind of address, so nothing would protect what is paid to it: $Address"
                $Address = ''; continue
            }
            if ($v.witness_version -eq 2) {
                # pc1z. "isvalid" is only about the spelling. Until block 24,000 the
                # network does not check who spends from such an address, so
                # anybody could take the rewards. No clear yes means no.
                $active = $false
                try { $active = (Rpc getdeploymentinfo | ConvertFrom-Json).deployments.pqv2.active -eq $true } catch { }
                if (-not $active) {
                    Warn 'A pc1z address cannot be used yet: until block 24,000 anybody could take what is paid to it.'
                    Warn "This node is at block $(Rpc getblockcount) and does not report the protection as active."
                    Warn 'Use a pc1q address now. To change it later, run this again.'
                    $Address = ''; continue
                }
            }
            Say "Payout address validated by the node: $Address"; break
        } catch {
            # An RPC that FAILED has not told us the address is bad. Retry; never
            # treat an unanswered question as a rejection, or as an acceptance.
            Warn "Could not check the address yet ($($_.Exception.Message.Split([char]10)[0])). Retrying..."
            Start-Sleep -Seconds 5
        }
    }

    # ---- 6. cores ---------------------------------------------------------
    # A number is kept by the app. Enter leaves it to the app: it starts with half
    # the cores and measures at every start which number is fastest on this PC.
    $cores = [Environment]::ProcessorCount
    $picked = $Threads
    if ($Threads -le 0) {
        $picked = 0
        $answer = (Read-Host "  How many CPU cores should mine? 1 to $cores, or press Enter and the app finds the fastest number").Trim()
        if ($answer -match '^[0-9]{1,5}$' -and [int]$answer -ge 1) { $picked = [int]$answer }
        elseif ($answer) { Warn "'$answer' is not a number of cores. The app finds the fastest number." }
    }
    if ($picked -gt $cores) {
        Warn "$picked is more than the $cores this PC has. Using $cores."
        $picked = $cores
    }
    $Threads = if ($picked) { $picked } else { [math]::Max(1, [math]::Floor($cores / 2)) }

    # ---- 7. save ----------------------------------------------------------
    # The app stores the level as a percentage: the one nearest to the wanted
    # count that comes out as exactly that count again.
    $exact = 100.0 * $Threads / $cores
    $percent = 1..100 | Where-Object { [math]::Round([double]($cores * $_ / 100), [MidpointRounding]::AwayFromZero) -eq $Threads } |
               Sort-Object { [math]::Abs($_ - $exact) } | Select-Object -First 1
    if (-not $percent) { $percent = [int][math]::Max(1, [math]::Round($exact)) }
    Set-Settings ([ordered]@{ address = $Address; poolurl = $(if ($solo) { '' } else { $Pool }); percent = $percent; cores = $picked }) @('threads')
    Say "Saved for this PC: $(if ($solo) { 'mining alone (solo)' } else { $Pool }), paid to $Address"
} finally {
    # Whatever happened, and after Ctrl+C too, the app gets this PC back: on the
    # new settings when they were saved, otherwise as it was. It starts a node of
    # its own, with the fast mode this one does not have.
    Stop-Node
    $up = Start-App
}

# ---- 8. is it mining? -----------------------------------------------------
if (-not $up) { Die 'Everything is saved, but the app did not start. Start PCoin from its desktop icon; it mines on its own then.' }
Say 'Starting the app...'
$s = $null
$i = $null
$ok = $false
$deadline = (Get-Date).AddMinutes(5)
$syncDeadline = if ($SyncTimeoutMin -gt 0) { (Get-Date).AddMinutes($SyncTimeoutMin) } else { [datetime]::MaxValue }
while (-not $ok -and (Get-Date) -lt $deadline) {
    Start-Sleep -Seconds 5
    if ($solo) {
        # The app holds mining alone back until the node has caught up. This only
        # shows how far that is; the five minutes count from its end.
        try { $now = Rpc getblockchaininfo | ConvertFrom-Json } catch { continue }
        if ($now.initialblockdownload) {
            if (-not $i) {
                Say 'The node is catching up with the chain first. The app starts mining by itself when that is done,'
                Say 'so you can close this window.'
            }
            $i = $now
            Say ("  syncing... height {0}, {1}% verified" -f $i.blocks, [math]::Round(100 * [double]$i.verificationprogress, 2))
            if ((Get-Date) -gt $syncDeadline) { break }
            $deadline = (Get-Date).AddMinutes(5)
            Start-Sleep -Seconds 15
            continue
        }
        $i = $null
    }
    try { $s = Rpc getcpuminerinfo | ConvertFrom-Json } catch { continue }
    # With a pool, "mining" only means that the threads exist; "poolstate" says
    # whether the pool gives them work. A pool that says no is asked again only
    # after a quarter of an hour, so waiting for that helps nobody.
    if ($s.mining -and $solo) { $ok = -not $s.pool }
    elseif ($s.mining) { $ok = $s.poolstate -eq 'mining' }
    if ($s.poolstate -eq 'refused' -and -not $solo) { break }
}
# Somebody else's text: one line, nothing in it that a window could obey.
$why = ("$($s.poolstatus)" -replace '\p{C}+', ' ').Trim()
if ($why.Length -gt 200) { $why = $why.Substring(0, 200) + '...' }
Write-Host ''
if ($ok -and $solo) { Say "MINING alone (solo) with $($s.threads) thread(s). Every block this PC finds is paid to you in full." }
elseif ($ok) { Say "MINING on $Pool with $($s.threads) thread(s)" }
elseif ($i) { Warn "Not mining yet: the node is at block $($i.blocks) and still catching up. The app starts mining by itself after that." }
elseif ($s.poolstate -eq 'refused' -and -not $solo) {
    Warn "NOT MINING: $Pool does not take this PC."
    if ($why) { Warn "It says: $why" }
    Warn 'Run this again with another pool or with solo, or change it in the app under Mining mode.'
} else {
    Warn 'Not mining yet. The app keeps trying; its window says what it is waiting for.'
    if ($why) { Warn "The miner says: $why" }
}
Say "Paid to: $Address"
if ($picked) { Say "This goes on after a restart, with $picked of $cores cores. To change that, or to stop: the PCoin icon near the clock." }
else {
    Say 'This goes on after a restart. The app measures at each start how many cores are fastest here and'
    Say 'then uses that many. To choose a number yourself, or to stop: the PCoin icon near the clock.'
}
Write-Host ''
