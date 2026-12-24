# PCoin Windows installer.
#
# Installs the node, CLI and miner tray app, configures them, and starts the
# tray app in the current desktop session.
#
# The published one-liner is the shortest thing that actually works:
#
#   irm https://pc.am/dl/install.ps1 | iex
#
# `irm` on its own only DOWNLOADS the script -- PowerShell has no way to run a
# remote script without piping it somewhere, so `| iex` is the floor, and that
# pipeline cannot carry arguments. Everything a normal install needs must
# therefore be the DEFAULT: mining is on unless -NoMine, and a new PC mines
# alone (solo). The older form still works and still takes switches, which
# matters because copies of it are already published:
#
#   & ([scriptblock]::Create((irm https://pc.am/dl/install.ps1))) -Mine
#   powershell -ExecutionPolicy Bypass -File install.ps1 -Threads 4
#
# Mining starts immediately, and with solo as the default that is safe only
# because the tray REFUSES to solo-mine until the chain is current: three
# consecutive full polls saying so, re-checked every tick. Do not remove that
# gate. A fresh solo install once began at height 16 of 6,806 and found three
# blocks on its own fork before the first chain read landed, which is why the
# check treats "we have not looked yet" as unsafe rather than as "not syncing".

param(
    [int]$Threads = 0,
    # C:\PCoin when it already exists or we can create it; otherwise a
    # per-user location, because creating a folder at the root of C: needs
    # administrator rights and a one-liner that demands elevation is a one-liner
    # most people will not run.
    [string]$InstallDir = '',
    [string]$DataDir = '',
    # Bump both together on a WINDOWS release. $Version also selects the release
    # tag the zip is fetched from, so the URL and the hash move as one and a
    # half-applied bump is impossible. The hash is of pcoin-win64-miner.zip
    # and the install aborts on a mismatch, so a forgotten bump here breaks
    # every new install rather than failing quietly.
    [string]$Version = '1.5.2',
    [string]$Sha256 = '8434f80dc0ede73b0c28ff6da215966328f4a5a1f3514bb637dd399ae3b9ee07',
    # All three seeds, not just one. The node also carries them compiled in as
    # of v1.2.1, so this is belt and braces rather than the only route in.
    [string[]]$AddNode = @('35.239.156.16:9444', '178.105.3.51:9444', '152.53.171.190:9444'),
    [switch]$NoStart,
    # Set by the elevated relaunch so it cannot ask again and loop.
    [switch]$NoElevate,
    # Install from a local zip instead of downloading the release (offline /
    # testing a build before it is published). Its SHA-256 is still verified
    # against $Sha256, so a stale local file is caught exactly like a bad download.
    [string]$ZipPath = '',
    # Do NOT migrate-and-remove a previous install found in a different folder.
    # The default (single install) is what you want in production; this is for
    # testing a build side-by-side without disturbing an existing install, and for
    # the tray's Update button, which updates its own folder and no other.
    [switch]$NoCleanup,
    # Accepted and ignored: mining is the default now, so this switch has
    # nothing left to turn on. It stays because the previous published one-liner
    # passed it and copies of that command are saved in people's notes, in this
    # repo's docs and in the fleet scripts -- dropping the parameter would turn
    # every one of them into "a parameter cannot be found that matches -Mine".
    [switch]$Mine,
    # Install the node and wallet without starting the miner.
    [switch]$NoMine,
    # Re-download and re-extract even when this exact version is already installed.
    # Without it the install skips the 9 MB download when C:\PCoin already holds
    # this $Version, and only re-applies config / restarts the tray.
    [switch]$Force,
    # Accepted, and chooses nothing by itself any more. It meant PCoin's own
    # pool, and that takes no new miners (since December 2026): the PC would sit
    # there refused and mine nothing. A pool that is saved already stays, with
    # this switch or without; any other is chosen in the tray's Mining-mode
    # panel, or with mine.ps1 -Pool host:port.
    [switch]$Pool,
    # Accepted and now redundant: solo is the default. It stays because the
    # published one-liner carrying it is in people's notes and in this repo's
    # docs, and dropping the parameter would turn every copy into "a parameter
    # cannot be found that matches -Solo".
    [switch]$Solo,
    # Come back only when the elevated window is done, and fail if it failed.
    # For scripts that carry on with what was installed (mine.ps1).
    [switch]$Wait
)

$ErrorActionPreference = 'Stop'

# --- helpers -------------------------------------------------------------

function Get-FullPath([string]$Path) {
    $full = [IO.Path]::GetFullPath([IO.Path]::Combine((Get-Location -PSProvider FileSystem).ProviderPath, $Path))
    if ($full.Length -gt 3) { $full = $full.TrimEnd('\') }
    return $full
}

# Parameters as text, for the elevated copy of this script. PowerShell reads
# five different characters as a single quote and a folder name may hold any of
# them, so each one is doubled.
function ConvertTo-ArgText([Collections.IDictionary]$Given) {
    $text = ''
    foreach ($k in $Given.Keys) {
        $v = $Given[$k]
        if ($v -is [switch]) { if ($v) { $text += " -$k" }; continue }
        $parts = @($v | ForEach-Object {
            if ($_ -is [int]) { "$_" } else { "'" + ($_ -replace "['\u2018\u2019\u201A\u201B]", '$0$0') + "'" }
        })
        $text += " -$k " + $(if ($parts.Count) { $parts -join ',' } else { '@()' })
    }
    return $text
}

# pcoin-tray.cfg as a table. The tray writes it as UTF-8; read any other way, a
# folder under a user name with letters outside ASCII comes back wrong.
function Read-TrayConfig([string]$Dir) {
    $h = @{}
    $p = Join-Path $Dir 'pcoin-tray.cfg'
    if (Test-Path -LiteralPath $p) {
        foreach ($line in (Get-Content -LiteralPath $p -Encoding UTF8)) {
            $eq = $line.IndexOf('=')
            if ($eq -gt 0) { $h[$line.Substring(0, $eq).Trim()] = $line.Substring($eq + 1).Trim() }
        }
    }
    return $h
}

# The data folder the copy in $Dir uses now, or '' when there is none to keep.
function Get-KeptDataDir([string]$Dir) {
    $keep = Read-TrayConfig $Dir
    if ($keep.Count -eq 0) { return '' }
    $d = "$($keep['datadir'])"
    if ($d) {
        # Installers up to v1.5.0 wrote this file as ASCII, so a letter they
        # could not write is a question mark now and the path leads nowhere.
        if ($d.IndexOfAny([char[]]'*?"<>|') -ge 0) { return '' }
        return Get-FullPath $d
    }
    # No folder in the settings: the tray then starts the node on its own default.
    $d = Join-Path $env:LOCALAPPDATA 'PCoin'
    if ($env:APPDATA -and (Test-Path -LiteralPath (Join-Path $env:APPDATA 'PCoin'))) { $d = Join-Path $env:APPDATA 'PCoin' }
    if (Test-Path -LiteralPath (Join-Path $d 'blocks')) { return $d }
    return ''
}

function Get-DataDirArg([string]$CommandLine) {
    if ($CommandLine -match '"--?datadir=([^"]+)"' -or
        $CommandLine -match '--?datadir="([^"]+)"' -or
        $CommandLine -match '--?datadir=(\S+)') { return $Matches[1] }
    return ''
}

# The bitcoind and bitcoin-cli processes that run from one of these program
# folders or on one of these data folders. Never by name alone: PCoin Wallet and
# Bitcoin Core each run a bitcoind.exe of their own.
function Get-OurNode([string[]]$Folders, [string[]]$DataFolders) {
    foreach ($p in @(Get-CimInstance Win32_Process -Filter "Name = 'bitcoind.exe' OR Name = 'bitcoin-cli.exe'" -ErrorAction SilentlyContinue)) {
        $from = @()
        if ($p.ExecutablePath) {
            $from += Split-Path $p.ExecutablePath -Parent
            if ((Split-Path $from[0] -Leaf) -eq 'bin') { $from += Split-Path $from[0] -Parent }
        }
        $on = Get-DataDirArg $p.CommandLine
        if ($on) { try { $on = Get-FullPath $on } catch { } }
        if (@($from | Where-Object { $Folders -contains $_ }).Count -gt 0 -or ($on -and $DataFolders -contains $on)) { $p }
    }
}

# Ask first, then insist. A clean stop writes the chain state to disk, and on a
# node that has just caught up a few hundred blocks that takes tens of seconds.
function Stop-OurNode([string[]]$Folders, [string[]]$DataFolders) {
    for ($i = 0; $i -lt 90; $i++) {
        $live = @(Get-OurNode $Folders $DataFolders)
        if ($live.Count -eq 0) { return }
        if ($i % 10 -eq 0) {
            foreach ($p in $live) {
                if ($p.Name -ne 'bitcoind.exe' -or -not $p.ExecutablePath) { continue }
                # Through that node's own data folder, which also selects its port.
                $on = Get-DataDirArg $p.CommandLine
                $words = @($(if ($on) { "-datadir=$on" }), '-rpcclienttimeout=20', 'stop') | Where-Object { $_ }
                try { & (Join-Path (Split-Path $p.ExecutablePath -Parent) 'bitcoin-cli.exe') @words 2>&1 | Out-Null } catch { }
            }
        }
        Start-Sleep -Seconds 1
    }
    Write-Host '  the node did not stop when asked; ending it'
    foreach ($p in @(Get-OurNode $Folders $DataFolders)) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
    for ($i = 0; $i -lt 30 -and @(Get-OurNode $Folders $DataFolders).Count -gt 0; $i++) { Start-Sleep -Seconds 1 }
}

# WAIT FOR THE PROCESS TO ACTUALLY BE GONE, don't sleep a guess.
# Stop-Process -Force is asynchronous: it returns before Windows has torn the
# process down and released its file handles. The fixed sleeps here were a
# guess at how long that takes, and on 2026-09-12 the guess was wrong -- a node
# that had just caught up 456 blocks was still flushing, held bitcoind.exe, and
# every one of the six copy retries below hit a sharing violation. The install
# aborted having already verified the download, leaving the machine on the old
# version with its tray stopped.
function Wait-Gone {
    param([string[]]$Names, [int]$Seconds = 90)
    for ($i = 0; $i -lt $Seconds; $i++) {
        $live = @(Get-Process -Name $Names -ErrorAction SilentlyContinue)
        if ($live.Count -eq 0) { return $true }
        Start-Sleep -Seconds 1
    }
    return $false
}

# False only when Windows says this account may not change the file. A program
# that is running counts as replaceable: it is stopped before the copy.
function Test-Replaceable([string]$File) {
    if (-not (Test-Path -LiteralPath $File)) { return $true }
    try { [IO.File]::Open($File, 'Open', 'Write', 'ReadWrite').Close(); return $true }
    catch { return -not ($_.Exception.InnerException -is [UnauthorizedAccessException]) }
}

# Locked by an earlier install: rights of its own, and owned by Administrators.
function Test-Locked([string]$Dir) {
    try {
        $a = Get-Acl -LiteralPath $Dir
        return ($a.AreAccessRulesProtected -and $a.GetOwner([Security.Principal.SecurityIdentifier]).Value -eq 'S-1-5-32-544')
    } catch { return $false }
}

# True for a folder that is PCoin's alone and outside everybody's profile. Only
# such a folder is locked, left out of Defender's scans and started with
# administrator rights at sign-in. The Update button hands over whatever folder
# the app was started from, and that can be Downloads or a whole drive.
function Test-OwnFolder([string]$Dir) {
    try {
        if ($Dir.Length -le 3) { return $false }
        $users = if ($env:PUBLIC) { Split-Path $env:PUBLIC -Parent } else { Join-Path $env:SystemDrive 'Users' }
        if ("$Dir\".StartsWith("$users\", [StringComparison]::OrdinalIgnoreCase)) { return $false }
        if ($Dir -eq 'C:\PCoin' -or -not (Test-Path -LiteralPath $Dir) -or (Test-Locked $Dir)) { return $true }
        $in = @(Get-ChildItem -LiteralPath $Dir -Force -ErrorAction Stop | ForEach-Object { $_.Name })
        if ($in.Count -eq 0) { return $true }
        $ours = '^(PCoinTray\.exe|bitcoin(d|-[a-z]+)\.exe|pcoin\.ico|pcoin-.+\.(cfg|log|json|dat|info|txt|tmp)|' +
                'COPYING|LICENSE.*|START HERE\.txt|uninstall\.ps1|\.pcoin_version|\.stage-.*|bin|data)$'
        return ($in -contains 'PCoinTray.exe' -and @($in | Where-Object { $_ -notmatch $ours }).Count -eq 0)
    } catch { return $false }
}

# PowerShell 7 has the two calls on folder rights below in a class of its own.
$aclCalls = 'System.IO.FileSystemAclExtensions' -as [type]

# A new folder nobody else can look into or change. With administrator rights
# that means SYSTEM and administrators only, set in the same step that makes the
# folder; without them it is one in this user's own temp folder.
function New-PrivateFolder([string]$In) {
    $name = '.stage-' + [guid]::NewGuid().ToString('N')
    if (-not $script:IsAdmin) { return (New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) $name)).FullName }
    $only = New-Object Security.AccessControl.DirectorySecurity
    $only.SetSecurityDescriptorSddlForm('D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)')
    $d = New-Object IO.DirectoryInfo (Join-Path $In $name)
    if ($aclCalls) { $aclCalls::Create($d, $only) } else { $d.Create($only) }
    return $d.FullName
}

function Set-FolderRights([string]$Dir, [string]$Sddl) {
    $a = New-Object Security.AccessControl.DirectorySecurity
    $a.SetSecurityDescriptorSddlForm($Sddl, 'Access')
    $d = New-Object IO.DirectoryInfo $Dir
    if ($aclCalls) { $aclCalls::SetAccessControl($d, $a) } else { $d.SetAccessControl($a) }
}

# Add the lines pcoin.conf does not have yet and leave the rest of it alone: the
# file may hold what its owner added (a proxy, an rpcuser, more addnode lines) or
# changed.
function Add-MissingConf([string]$File, [string[]]$Lines) {
    $have = @{}; $section = 'main'; $old = @(); $start = @()
    if (Test-Path -LiteralPath $File) { $old = @(Get-Content -LiteralPath $File) }
    foreach ($line in $old) {
        $t = ($line -replace '#.*$', '').Trim()
        if ($t -match '^\[(.+)\]$') { $section = $Matches[1]; continue }
        if ($section -eq 'main' -and $t -match '^(main\.)?([^=]+?)\s*=\s*(.*)$') {
            $have[$Matches[2]] = 1; $have[$Matches[2] + '=' + $Matches[3]] = 1
        }
    }
    $add = @($Lines | Where-Object {
        $key = $_.Split('=')[0]
        if ($key -eq 'addnode') { -not $have[$_] } else { -not ($have[$key] -or $have["no$key"]) }
    })
    if ($add.Count -eq 0) { return }
    if ($old.Count -gt 0) { $start += '' }                  # the last line may have no line end
    if ($section -ne 'main') { $start += '[main]' }         # a line counts for the heading above it
    Add-Content -LiteralPath $File -Value ($start + $add) -Encoding ascii
}

# The person using this PC, as a security id: an account name can be in any
# language, and icacls refuses the whole command when it cannot resolve one.
function Get-SignedInSid {
    $names = @()
    try { $names += (Get-CimInstance Win32_ComputerSystem -ErrorAction Stop).UserName } catch { }
    if ($env:USERDOMAIN -and $env:USERNAME) { $names += "$env:USERDOMAIN\$env:USERNAME" }
    foreach ($n in $names) {
        if (-not $n -or $n -match '(\\(SYSTEM|LOCAL SERVICE|NETWORK SERVICE)|\$)$') { continue }
        try {
            return (New-Object Security.Principal.NTAccount($n)).Translate([Security.Principal.SecurityIdentifier]).Value
        } catch { }
    }
    return ''
}

# Let the signed-in person change the files the app keeps beside itself.
#
# They may add files to the locked folder and get to use what they add. But the
# app also runs with administrator rights - this script and the sign-in task
# start it that way - and a file it makes then belongs to Administrators: the
# same app, opened from the desktop icon, could read that file and never save to
# it again. That stopped forwarding for good on real PCs. So the files whose
# empty form is known are made here ($Empty), and each one that exists gets the
# right. Nothing is granted on the folder.
function Grant-StateFiles([string]$Dir, [string]$Sid, [hashtable]$Empty, [string[]]$Others) {
    foreach ($n in @($Empty.Keys) + $Others) {
        try {
            $p = Join-Path $Dir $n
            if ($Empty.ContainsKey($n) -and -not (Test-Path -LiteralPath $p)) { New-Item -ItemType File -Path $p -Value $Empty[$n] | Out-Null }
            foreach ($f in @($p, "$p.tmp")) {       # .tmp: left behind by a save that was cut off
                $i = Get-Item -LiteralPath $f -Force -ErrorAction SilentlyContinue
                # A link would hand out rights on whatever it points to.
                if (-not $i -or $i.LinkType) { continue }
                & icacls $f /grant "*${Sid}:(M)" | Out-Null
                if ($LASTEXITCODE -ne 0) { throw "icacls answered $LASTEXITCODE" }
            }
        } catch { Write-Host ("  warning: the app may not be able to save $n (" + $_.Exception.Message + ')') }
    }
}

# Through the desktop session of whoever uses this PC.
function Start-TrayViaTask {
    param([string]$Exe)
    try {
        $who = (Get-CimInstance Win32_ComputerSystem).UserName
        if (-not $who) { return $false }
        schtasks /create /tn PCoinTrayLaunch /tr $Exe /sc once /st 23:59 /ru $who /it /f | Out-Null
        schtasks /run /tn PCoinTrayLaunch | Out-Null
        Start-Sleep -Seconds 8
        schtasks /delete /tn PCoinTrayLaunch /f | Out-Null
        return $true
    } catch { return $false }
}

# Start the miner in the session the person using this PC is logged into. True
# when it is really running.
#
# Windows puts services, and everything they launch, in session 0 - which
# has no desktop and no notification area. Installing over a remote
# management tool that runs as a service therefore produces a miner that
# works perfectly and is completely invisible, with no tray icon to show
# the machine is mining or to stop it with. The app now refuses to start
# there at all, so without this the install would simply end with nothing
# running.
#
# Launch it, THEN CHECK IT IS ACTUALLY RUNNING, and fall back to the
# interactive task if it is not.
#
# The session check below only fires when Get-Process explorer finds
# something. When it does not -- no interactive shell at that moment, or the
# query fails under an elevated remote session -- this falls through to a
# plain Start-Process, which from an elevated remote install lands in
# session 0. The tray REFUSES to run there (PCoinTray.cs:75-99), so the
# install ended reporting success with nothing running at all. That is what
# happened to one machine on 2026-09-12; it sat idle until someone noticed
# and triggered the logon task by hand.
function Start-Tray([string]$Exe) {
    # The local MUST NOT be called $mine: PowerShell variables are
    # case-insensitive, so $mine would BE the installer's -Mine switch, and
    # assigning a session id (1) to a [switch] throws
    # "Cannot convert 1 to SwitchParameter" -- aborting the install right before
    # the tray launches (which is why -NoStart, skipping this, never saw it).
    $target = $null
    try { $target = (Get-Process explorer -ErrorAction SilentlyContinue | Select-Object -First 1).SessionId } catch { }
    $mySession = [System.Diagnostics.Process]::GetCurrentProcess().SessionId
    if ($null -ne $target -and $mySession -ne $target) {
        if (Start-TrayViaTask -Exe $Exe) { Write-Host "  started in desktop session $target" }
        else { Write-Host '  could not reach the desktop session' }
    } else {
        Start-Process -FilePath $Exe -WorkingDirectory (Split-Path $Exe -Parent)
    }

    # Verify. "I called Start-Process" is not "the tray is running" - the tray
    # exits by design in session 0, so the only honest check is to look.
    $up = $false
    for ($i = 0; $i -lt 15; $i++) {
        if (@(Get-Process PCoinTray -ErrorAction SilentlyContinue).Count -gt 0) { $up = $true; break }
        Start-Sleep -Seconds 1
    }
    if (-not $up) {
        Write-Host '  tray did not start (session 0 refuses it); retrying through the desktop session'
        if (Start-TrayViaTask -Exe $Exe) {
            for ($i = 0; $i -lt 15; $i++) {
                if (@(Get-Process PCoinTray -ErrorAction SilentlyContinue).Count -gt 0) { $up = $true; break }
                Start-Sleep -Seconds 1
            }
        }
        if ($up) { Write-Host '  tray started' }
        else {
            Write-Host '  WARNING: the tray is NOT running. The node and miner are installed;'
            Write-Host '           sign in to this PC, or run:  schtasks /run /tn PCoinMiner'
        }
    }
    return $up
}

Write-Output "PCoin $Version installer"

$script:IsAdmin = ([Security.Principal.WindowsPrincipal] `
    [Security.Principal.WindowsIdentity]::GetCurrent()
  ).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

# Whole paths from here on: the elevated window starts in another folder.
if ($InstallDir) { $InstallDir = Get-FullPath $InstallDir }
if ($DataDir) { $DataDir = Get-FullPath $DataDir }
if ($ZipPath) { $ZipPath = Get-FullPath $ZipPath }
# An update stays on the data folder of the copy that is here. Its wallet is in
# that folder; a node started on another one is a new, empty wallet.
if (-not $DataDir) { $DataDir = Get-KeptDataDir $(if ($InstallDir) { $InstallDir } else { 'C:\PCoin' }) }

# Elevate straight to a UAC prompt -- the UAC dialog IS the yes/no, so a separate
# Read-Host before it was pure friction. Declining UAC (or no interactive desktop)
# drops through to an unelevated install, which still mines. Everything essential
# works without admin; elevation only ADDS the Defender exclusion, firewall rule,
# logon autostart and C:\PCoin. -NoElevate keeps it non-interactive for scripts.
#
# BEFORE anything is stopped or changed. This window used to stop the miner
# first, so a prompt nobody answered left a PC that had stopped earning.
if (-not $script:IsAdmin -and -not $NoElevate) {
    Write-Output ''
    Write-Output '  Elevating for the full install (Defender exclusion, firewall rule,'
    Write-Output '  logon autostart, C:\PCoin). Approve the UAC prompt -- or decline it'
    Write-Output '  to install unelevated (mining still works).'
    # Pass on what was given, and only that. A bare "-Threads 0" is
    # indistinguishable from someone typing it: the elevated copy once read it as
    # an instruction and skipped the "keep the existing thread count" branch.
    $pass = @{}
    foreach ($k in $PSBoundParameters.Keys) { if ($k -ne 'Wait') { $pass[$k] = $PSBoundParameters[$k] } }
    if ($InstallDir) { $pass['InstallDir'] = $InstallDir }
    if ($DataDir) { $pass['DataDir'] = $DataDir }
    if ($ZipPath) { $pass['ZipPath'] = $ZipPath }
    $extra = ConvertTo-ArgText $pass
    # No -NoExit: the elevated window closes when the install finishes and leaves
    # only the tray app running. It lingers 10 s ONLY on an error.
    $inner = "try { & ([scriptblock]::Create((irm https://pc.am/dl/install.ps1))) -NoElevate$extra; exit 0 } catch { Write-Host `$_.Exception.Message -ForegroundColor Red; Start-Sleep 10; exit 1 }"
    $window = $null
    try {
        # In double quotes, or two spaces in a folder name arrive as one.
        $window = Start-Process powershell -Verb RunAs -PassThru -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-Command',"`"$inner`""
    } catch {
        # UAC declined, or no interactive desktop. Carry on unelevated --
        # refusing here would leave the machine with nothing installed.
        Write-Output '  Elevation declined; continuing without it.'
    }
    if ($window) {
        if (-not $Wait) {
            Write-Output '  Continuing in the elevated window. You can close this one.'
            return
        }
        Write-Output '  Installing in the elevated window; waiting for it...'
        $window.WaitForExit()
        $code = 0
        try { $code = $window.ExitCode } catch { }
        if ($code -ne 0) { throw 'the installer in the elevated window did not finish' }
        return
    }
    Write-Output ''
}

# UNTIL THE NEW COPY IS IN PLACE, a failure of any kind puts back what was there:
# the files, the rights on the folder and a running miner (see the catch below).
# The download is fetched, checked and unpacked before anything is stopped, so
# the usual failures - no connection, a wrong hash, an antivirus - never get
# that far.
$stage = ''; $rights = ''; $copying = $false; $trays = @()
$oldDirs = New-Object System.Collections.Generic.HashSet[string]([StringComparer]::OrdinalIgnoreCase)
try {

if (-not $InstallDir) {
    $InstallDir = 'C:\PCoin'
    if (-not (Test-Path $InstallDir)) {
        try {
            New-Item -ItemType Directory -Path $InstallDir -Force -ErrorAction Stop | Out-Null
        } catch {
            $InstallDir = Join-Path $env:LOCALAPPDATA 'PCoin'
            Write-Output "  C:\PCoin needs admin; installing to $InstallDir instead"
        }
    }
}
if (-not $DataDir) { $DataDir = Get-KeptDataDir $InstallDir }
# Keep the data directory beside the program by default. Remote management
# tools often launch with a service's environment block, so %LOCALAPPDATA% can
# point at system32\config\systemprofile instead of the real user - an explicit
# path makes the install identical on every machine.
$newData = -not $DataDir
if ($newData) { $DataDir = Join-Path $InstallDir 'data' }
if (-not (Test-Path -LiteralPath ([IO.Path]::GetPathRoot($DataDir)))) {
    throw ("the data folder $DataDir is on a drive that is not connected. Connect it and run this again, " +
           'or name another folder with -DataDir. Nothing was changed.')
}

# Pinned to the tag $Version names, NOT /releases/latest/. Components ship
# separately now, so "latest" is whatever released last -- an Android-only
# release has no Windows asset and this would 404 for everyone. A stale pin
# serves the previous working miner instead, which is the failure worth having.
# It also makes $Version drive both the URL and which $Sha256 is correct, so the
# two can no longer disagree.
$name = "pcoin-win64-miner.zip"
$url = "https://github.com/pars5555/pcoin/releases/download/v$Version/$name"

# Same-version skip: don't re-download the 9 MB zip when this exact $Version is
# already installed. -Force overrides; -ZipPath (local/testing) always installs.
$verFile = Join-Path $InstallDir '.pcoin_version'
$sameVer = (-not $ZipPath) -and (-not $Force) -and (Test-Path $verFile) -and `
    ((Get-Content $verFile -ErrorAction SilentlyContinue) -eq $Version) -and `
    (Test-Path (Join-Path $InstallDir 'bitcoind.exe')) -and `
    (Test-Path (Join-Path $InstallDir 'PCoinTray.exe'))
$own = Test-OwnFolder $InstallDir

# --- download and verify -------------------------------------------------
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
if ($sameVer) {
    Write-Output "  already at v$Version -- skipping download (use -Force to reinstall)"
} else {
    # The files of an elevated install cannot be replaced without administrator
    # rights. Find that out now: it used to surface as six failed copies, after
    # the miner had been stopped.
    foreach ($f in @('PCoinTray.exe', 'bitcoind.exe', 'bitcoin-cli.exe')) {
        if (-not (Test-Replaceable (Join-Path $InstallDir $f))) {
            throw "updating the copy in $InstallDir needs administrator rights. Run this again and approve the prompt. Nothing was changed."
        }
    }
    # No unprivileged process may swap a file between the check and the copy, so
    # all of it happens in a folder only administrators can open: inside a
    # folder an earlier install already locked, or else in Windows' own Temp.
    $stage = New-PrivateFolder $(if (Test-Locked $InstallDir) { $InstallDir } else { Join-Path $env:SystemRoot 'Temp' })
    $zip = Join-Path $stage $name
    $tmp = Join-Path $stage 'unpack'
    $ready = Join-Path $stage 'ready'
    if ($ZipPath) {
        if (-not (Test-Path $ZipPath)) { throw "ZipPath not found: $ZipPath" }
        Write-Output "  using local zip: $ZipPath"
        Copy-Item -LiteralPath $ZipPath -Destination $zip -Force
    } else {
        Invoke-WebRequest -Uri $url -OutFile $zip -UseBasicParsing
    }
    $got = (Get-FileHash $zip -Algorithm SHA256).Hash.ToLower()
    if ($Sha256 -and $got -ne $Sha256.ToLower()) { throw "SHA256 mismatch: got $got" }
    Write-Output "  sha256 ok"

    Expand-Archive -Path $zip -DestinationPath $tmp -Force

    # The release archive lays the binaries out as pcoin-<ver>\bin\*.exe, but every
    # line below this one -- and the tray app, and the scheduled task -- expects
    # them directly in $InstallDir. Copying the tree verbatim buried them one level
    # down and produced an install that looked complete and could not start a node.
    # So find bitcoind.exe wherever it is and flatten from there, which also copes
    # with a flat archive if the layout ever changes back.
    $src = Get-ChildItem -Path $tmp -Filter 'bitcoind.exe' -Recurse -File |
           Select-Object -First 1
    if (-not $src) { throw "bitcoind.exe not found in $name -- archive layout unexpected" }
    New-Item -ItemType Directory -Path $ready | Out-Null
    Copy-Item (Join-Path $src.DirectoryName '*') $ready -Force -Recurse
    # These sit ABOVE the node binaries in the nested layout, so the copy above
    # misses them. uninstall.ps1 was once only picked up by accident, and the one
    # symptom was a line saying the Apps-list entry was skipped, on an install
    # that otherwise reported success.
    foreach ($f in @('PCoinTray.exe', 'uninstall.ps1', 'START HERE.txt', 'COPYING', 'LICENSE-RandomX.txt')) {
        Get-ChildItem -Path $tmp -Filter $f -Recurse -File | Select-Object -First 1 |
            ForEach-Object { Copy-Item $_.FullName $ready -Force }
    }
    # The tray app must actually be here. Until v1.2.4 the release zip contained
    # only bitcoind.exe, bitcoin-cli.exe and COPYING, so this script produced a node
    # with no miner UI, a desktop shortcut pointing at a file that was never
    # installed, and a scheduled task launching the same missing exe -- an install
    # that reported success and could not mine. Fail loudly instead.
    if (-not (Test-Path (Join-Path $ready 'PCoinTray.exe'))) {
        throw ("PCoinTray.exe is missing from $name. This archive predates the tray " +
               "being bundled; use the Windows installer from https://pc.am, or a " +
               "release from v1.2.4 onward.")
    }
}

# --- exactly one install, wherever it was -------------------------------
# If a previous copy sits somewhere other than where we are installing (admin
# C:\PCoin vs non-admin %LOCALAPPDATA%\PCoin, or a hand-picked -InstallDir), it
# is stopped with the rest here, and migrated and removed further down once the
# new files are in place.
$normNew = [IO.Path]::GetFullPath($InstallDir).TrimEnd('\')
if (-not $NoCleanup) {
    foreach ($cand in @('C:\PCoin', (Join-Path $env:LOCALAPPDATA 'PCoin'))) {
        if (Test-Path (Join-Path $cand 'PCoinTray.exe')) {
            $n = [IO.Path]::GetFullPath($cand).TrimEnd('\')
            if ($n -ne $normNew) { [void]$oldDirs.Add($n) }
        }
    }
    try {
        $act = (Get-ScheduledTask -TaskName PCoinMiner -ErrorAction SilentlyContinue).Actions.Execute
        if ($act) {
            $d = Split-Path ($act.Trim('"')) -Parent
            if ($d -and (Test-Path (Join-Path $d 'PCoinTray.exe'))) {
                $n = [IO.Path]::GetFullPath($d).TrimEnd('\')
                if ($n -ne $normNew) { [void]$oldDirs.Add($n) }
            }
        }
    } catch { }
}

# A copy that is moved here but keeps its data on another disk stays on that
# folder: it is not part of the old install folder, so nothing would move it.
if ($newData -and -not (Test-Path -LiteralPath $DataDir)) {
    foreach ($o in $oldDirs) {
        $d = Get-KeptDataDir $o
        if ($d -and (Test-Path -LiteralPath $d) -and -not "$d\".StartsWith("$o\", [StringComparison]::OrdinalIgnoreCase)) { $DataDir = $d; break }
    }
}

# --- stop the running copy -----------------------------------------------
# Otherwise the copy fails with a sharing violation. The tray app first: it runs
# bitcoin-cli every few seconds and would start the node again. Only one tray
# runs on a PC, whichever folder it is in, so that one goes by name; the node
# goes by folder.
$trays = @(Get-CimInstance Win32_Process -Filter "Name = 'PCoinTray.exe'" -ErrorAction SilentlyContinue)
Get-Process PCoinTray -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
if (-not (Wait-Gone -Names 'PCoinTray' -Seconds 30)) {
    throw ('PCoin Miner is running with administrator rights, so this window cannot close it. Right-click its icon ' +
           'near the clock, choose "Stop mining and exit", and run this again. Nothing was changed.')
}
$folders = @($InstallDir) + @($oldDirs) + @($trays | Where-Object { $_.ExecutablePath } | ForEach-Object { Split-Path $_.ExecutablePath -Parent })
$dataFolders = @($DataDir) + @($folders | ForEach-Object { Join-Path $_ 'data'; Get-KeptDataDir $_ } | Where-Object { $_ })
Stop-OurNode $folders $dataFolders
try {
    $other = Get-NetTCPConnection -LocalPort 9443 -State Listen -ErrorAction Stop | Select-Object -First 1
    Write-Output ('  warning: ' + (Get-Process -Id $other.OwningProcess).ProcessName + ' (process ' + $other.OwningProcess +
                  ") uses port 9443. The miner's node cannot start until that program is closed.")
} catch { }     # nobody does, which is what is wanted

# --- put the new files in place ------------------------------------------
New-Item -ItemType Directory -Force $InstallDir | Out-Null
if (-not $sameVer) {
    if ($script:IsAdmin -and $own) {
        # Lock the folder before the copy, so no unprivileged local process can
        # plant a link or swap a program while this runs.
        $rights = (Get-Acl -LiteralPath $InstallDir).GetSecurityDescriptorSddlForm('Access')
        & icacls $InstallDir /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)(F)' '*S-1-5-32-544:(OI)(CI)(F)' '*S-1-5-32-545:(OI)(CI)(RX)' | Out-Null
    }
    $before = Join-Path $stage 'before'
    New-Item -ItemType Directory -Path $before | Out-Null
    foreach ($f in (Get-ChildItem -LiteralPath $ready -File)) {
        $was = Join-Path $InstallDir $f.Name
        if (Test-Path -LiteralPath $was) { Copy-Item -LiteralPath $was -Destination $before }
    }
    # A file can stay locked briefly after its process exits, so retry rather than
    # aborting a half-finished install.
    $copying = $true
    foreach ($attempt in 1..6) {
        try {
            Copy-Item (Join-Path $ready '*') $InstallDir -Force -Recurse
            break
        } catch {
            if ($attempt -eq 6) { throw }
            Get-Process PCoinTray -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
            Stop-OurNode $folders $dataFolders
            Start-Sleep -Seconds 2
        }
    }
    $copying = $false
    Write-Output "  installed to $InstallDir"
    Set-Content -Path $verFile -Value $Version -Encoding ascii
}
# Made by this script, or inside a folder that is PCoin's alone.
$dataIsOurs = (-not (Test-Path -LiteralPath $DataDir)) -or
              ($own -and "$DataDir\".StartsWith("$InstallDir\", [StringComparison]::OrdinalIgnoreCase))

# --- migrate and remove a copy in another folder -------------------------
# Its recovery seed and its data directory come along, so nothing is lost or
# re-synced. Its autostart is replaced below regardless, so two tray icons can
# never come back at the next logon.
if (-not $NoCleanup) {
foreach ($old in $oldDirs) {
    Write-Output "  previous install found at $old -- migrating and removing it"
    # BOTH FILES, NOT JUST THE ENCRYPTED ONE. pcoin-seed.dat holds the phrase;
    # pcoin-seed.info is its plain sidecar (address, derivation path, network)
    # and is what SeedWallet.cs reads to know WHICH address the phrase backs.
    # Migrating only the .dat left the new install with a phrase it could not
    # place, so it behaved like a machine with no phrase at all and mining
    # payouts went somewhere other than the phrase-backed wallet.
    foreach ($seedFile in @('pcoin-seed.dat', 'pcoin-seed.info')) {
        $oldSeed = Join-Path $old $seedFile
        $newSeed = Join-Path $InstallDir $seedFile
        if ((Test-Path $oldSeed) -and -not (Test-Path $newSeed)) {
            try { Copy-Item $oldSeed $newSeed -Force -ErrorAction Stop; Write-Output ('    migrated ' + $seedFile) }
            catch { Write-Output ('    WARNING could not migrate ' + $seedFile + ': ' + $_.Exception.Message + ' -- keep ' + $oldSeed) }
        }
    }
    $oldData = Join-Path $old 'data'
    if ((Test-Path $oldData) -and -not (Test-Path $DataDir)) {
        try { Move-Item $oldData $DataDir -Force -ErrorAction Stop; Write-Output '    moved the data directory (no re-sync)' }
        catch {
            # NOT just a re-sync. This folder can hold wallet.dat, and the
            # rescue below is what stands between a failed move and a deleted
            # key. Say the expensive half out loud -- the old wording named
            # only the cheap one, which is how a wallet delete gets reported as
            # a benign inconvenience.
            Write-Output ('    could not move the data dir (' + $_.Exception.Message + ')')
            Write-Output '    the node will re-sync, and any wallet in there is rescued below'
        }
    }

    # --- RESCUE ANYTHING THAT DID NOT MIGRATE, BEFORE DELETING ANYTHING ------
    #
    # Both migrations above are CONDITIONAL: the seed moves only if the
    # destination has none, and the data folder moves only if the destination
    # does not exist. The delete underneath them was not conditional on
    # anything. So a machine with two installs, each holding its own seed and
    # its own wallet.dat, would migrate NEITHER and then remove the old folder
    # outright -- and for a miner whose owner never wrote down a recovery
    # phrase, which is the default state, that file IS the coins.
    #
    # uninstall.ps1 grew exactly this rescue after it deleted a wallet in the
    # field. The installer, one file away, never got it. Copy, never move; check
    # the copy is non-empty BEFORE any delete; and if anything was found, KEEP
    # the old folder and print where the copy went. An install that leaves a
    # stale directory behind is a small annoyance. The other outcome is not.
    $leftBehind = @()
    $oldSeedStill = Join-Path $old 'pcoin-seed.dat'
    if (Test-Path $oldSeedStill) { $leftBehind += $oldSeedStill }
    $oldCfg = Join-Path $old 'pcoin-tray.cfg'
    if (Test-Path $oldCfg) { $leftBehind += $oldCfg }
    # Where the node keeps the wallet is NOT fixed: Core uses <datadir>\wallets\
    # only when that folder already existed at first start, so on a fresh
    # install each wallet sits directly at data\<name>\wallet.dat. Guessing one
    # path is what cost uninstall.ps1 its whole purpose once. Take every wallet
    # wherever it is.
    if (Test-Path $oldData) {
        foreach ($d in (Get-ChildItem $oldData -Directory -ErrorAction SilentlyContinue)) {
            if (Test-Path (Join-Path $d.FullName 'wallet.dat')) { $leftBehind += $d.FullName }
        }
        foreach ($w in (Get-ChildItem (Join-Path $oldData 'wallets') -Directory -ErrorAction SilentlyContinue)) {
            if (Test-Path (Join-Path $w.FullName 'wallet.dat')) { $leftBehind += $w.FullName }
        }
    }

    if ($leftBehind.Count -gt 0) {
        $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
        $dest = Join-Path $env:USERPROFILE "PCoin-wallet-backup-$stamp"
        $saved = $false
        try {
            New-Item -ItemType Directory -Path $dest -Force -ErrorAction Stop | Out-Null
            foreach ($item in $leftBehind) { Copy-Item $item -Destination $dest -Recurse -Force -ErrorAction Stop }
            # Count AFTER copying, so the message can only claim a rescue that
            # actually happened.
            $n = @(Get-ChildItem $dest -Recurse -File -ErrorAction SilentlyContinue).Count
            if ($n -lt 1) { throw 'the copy is empty' }
            $saved = $true
        } catch {
            Write-Output ('    WARNING could not copy them out: ' + $_.Exception.Message)
        }
        Write-Output ''
        if ($saved) {
            Write-Output "    KEY MATERIAL WAS LEFT IN THE OLD INSTALL AND HAS BEEN COPIED TO:"
            Write-Output "      $dest"
        } else {
            Write-Output '    KEY MATERIAL IS STILL IN THE OLD INSTALL AND COULD NOT BE COPIED OUT.'
        }
        Write-Output "    $old has NOT been removed. Check the copy, then delete it yourself."
        Write-Output ''
        continue
    }

    try { Remove-Item $old -Recurse -Force -ErrorAction Stop; Write-Output "    removed $old" }
    catch { Write-Output ('    could not fully remove ' + $old + ' (' + $_.Exception.Message + ') -- delete it by hand') }
}
# Tear down any stale autostart so the new one (created below) is the only one.
# schtasks /delete on a task that does not exist writes to stderr, which
# PowerShell 5.1 wraps in a NativeCommandError and THROWS under ErrorAction Stop
# (2>$null does not stop it). Delete only when the task actually exists, and
# swallow anything anyway.
# THE TASK IS NO LONGER TORN DOWN HERE, and that is the fix for a real
# incident. It used to be deleted at this line and recreated ~500 lines later,
# after the download, hash check, copy, config, Defender exclusions, firewall
# and shortcuts. Anything that interrupted the install in that window -- a
# dropped connection, a failed download, antivirus, a reboot -- left the
# machine with NO autostart task and no message saying so.
#
# That happened on fleet PC DESKTOP-AKHQ7BJ on 2026-09-10. The install
# self-elevated (silently, because that box sets ConsentPromptBehaviorAdmin=0),
# the elevated child deleted the task here, copied the new build, and was then
# cut off before recreating it. What was left was the task's XML file gone and
# its TaskCache\Tree registry entry orphaned, so schtasks answered "cannot find
# the file specified" and even an administrator could not recreate it by name.
#
# The delete was redundant anyway: the create below passes /f, which replaces
# an existing task. Turning autostart OFF still removes it -- that now happens
# in the autostart section, next to the shortcut removal it belongs with.
foreach ($sd in @([Environment]::GetFolderPath('Startup'), (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Startup'))) {
    if ($sd) { $stale = Join-Path $sd 'PCoinTray.lnk'; if (Test-Path $stale) { Remove-Item $stale -Force -ErrorAction SilentlyContinue } }
}
} # end if (-not $NoCleanup)

# --- node configuration --------------------------------------------------
New-Item -ItemType Directory -Force $DataDir | Out-Null
# fallbackfee: Core's default is 0 and PCoin has no fee history to estimate
# from, so without this EVERY send fails with "Fee estimation failed".
# changetype: a recovery-phrase wallet holds only wpkh descriptors, so change
# for a payment to a taproot address cannot be allocated without it.
$conf = @('server=1', 'listen=1', 'dbcache=300', 'maxconnections=40', 'par=2',
          'fallbackfee=0.00001', 'changetype=bech32')
foreach ($n in $AddNode) { $conf += "addnode=$n" }
Add-MissingConf (Join-Path $DataDir 'pcoin.conf') $conf
Write-Output "  data directory: $DataDir"

# Keep the payout address that is already configured. Blanking it would make
# the tray app hand out a fresh one on the next start, orphaning the address
# whoever runs this machine has already written down. pcoin-seed.dat and
# pcoin-seed.info are not touched at all - they hold the recovery phrase.
$trayCfg = Join-Path $InstallDir 'pcoin-tray.cfg'
$keep = Read-TrayConfig $InstallDir
$addr = ''
if ($keep.ContainsKey('address')) { $addr = $keep['address'] }
$addrWallet = ''
if ($keep.ContainsKey('addresswallet')) { $addrWallet = $keep['addresswallet'] }
if ($addr) { Write-Output "  keeping existing payout address $addr" }

# Carry over every key the tray owns, not just the address.
#
# This rewrote the file wholesale and kept only two keys, so an upgrade silently
# discarded `seedprompt` -- bringing the recovery-phrase dialog back on a machine
# whose owner had already answered it -- and would have discarded `fastmode` the
# same way. The installer only has an opinion about datadir and threads; every
# other setting belongs to the user and must survive.
$seedPrompt = ''
if ($keep.ContainsKey('seedprompt')) { $seedPrompt = $keep['seedprompt'] }
$fastMode = '1'   # default ON for a NEW install; an upgrade keeps whatever is already set, just below
if ($keep.ContainsKey('fastmode')) { $fastMode = $keep['fastmode'] }

# Autostart is a USER CHOICE and an upgrade must not overturn it -- the same
# rule -Threads already carries a warning about further down. Someone who
# turned 'Start with Windows' off in the tray had, before this, to turn it
# off again after every upgrade, with nothing saying why it came back.
# Absent means ON, so existing installs are unchanged.
$autostart = '1'
if ($keep.ContainsKey('autostart')) { $autostart = $keep['autostart'] }
if ($autostart -eq '0') { Write-Output '  autostart stays OFF (your setting from the tray)' }
# What the tray has MEASURED about this machine, and the questions it has
# already put to its owner. `optimal` and `hashrate` are the result of an
# auto-tune that costs a couple of minutes of mining to redo; `soloprompt`
# records that the solo-vs-pool question has been asked and answered here.
# Dropping them is the same failure this block exists to stop for `seedprompt`:
# an upgrade that re-asks a person who has already decided.
$optimal = ''
if ($keep.ContainsKey('optimal')) { $optimal = $keep['optimal'] }
$hashrate = ''
if ($keep.ContainsKey('hashrate')) { $hashrate = $keep['hashrate'] }
$soloPrompt = ''
if ($keep.ContainsKey('soloprompt')) { $soloPrompt = $keep['soloprompt'] }
# Default a NEW install to SOLO. Changed 2026-09-10, on the owner's instruction,
# and the arithmetic had moved under the old default: at difficulty 0.0557 an
# ordinary 500 H/s desktop finds a block every 5.5 days, a 2,000 H/s machine
# every 1.4 days, and a measured fleet PC at 5,967 H/s finds about two a DAY.
# "Waiting days for a rare solo block" described a harder chain than this one.
#
# The real reason is not the payout though, it is concentration: our own pool
# mines ~71% of blocks, which is the single thing every exchange conversation
# dies on. A pool miner's blocks are attributed to the pool; a solo miner's are
# attributed to that miner. Defaulting to solo is the only lever we have that
# makes the chain measurably less ours without asking anybody to do anything.
#
# Safe because the tray refuses to solo-mine until the chain is current -- three
# consecutive full polls, re-checked every tick (SoloBlockedBySync). That guard
# exists because a fresh solo install once mined three blocks onto its own fork
# from height 16, so it is proven rather than assumed.
#
# An EXISTING install keeps whatever it already had: nobody is moved silently.
$poolUrl = ''
if ($keep.ContainsKey('poolurl')) { $poolUrl = $keep['poolurl'] }
if ($Solo) { $poolUrl = '' }
elseif ($Pool -and -not $poolUrl) {
  Write-Output "  -Pool: PCoin's own pools take no new miners, so this PC mines alone (solo)."
  Write-Output '  For another pool, choose one in the app under Mining mode. The list: https://pc.am/mining/#pools'
}
$percent = ''
if ($keep.ContainsKey('percent')) { $percent = $keep['percent'] }
# The number of cores somebody PICKED in the app; 0 = the app measures at every
# start. Settings from before v1.5.2 have no such line and must not get one here:
# the app then works out from `percent` and `optimal` whether it was picked.
$picked = ''
if ($keep.ContainsKey('cores') -and $keep['cores'] -match '^\d{1,5}$') { $picked = $keep['cores'] }

# -Threads not passed means 'leave this machine as it is', NOT 'stop mining'.
#
# The parameter defaults to 0, and 0 means OFF: LoadConfig turns threads=0
# into _mining=false. So every upgrade that did not repeat -Threads silently
# stopped a machine that had been mining, and the one-liner published on
# pc.am does not include -Threads -- the advertised way to upgrade was also
# the way to stop earning. Only an EXPLICIT -Threads is an instruction.
$cores = [Math]::Max(1, [Environment]::ProcessorCount)

# THE TRAY STORES THE MINING LEVEL AS `percent`, NOT `threads`.
#
# SaveConfig has not written a `threads` key since August 2026 -- grep
# PCoinTray.cs, there is no `threads=` in it -- so on any machine whose tray has
# saved its config even once, `$keep['threads']` is absent and the branch that
# read it was dead. Every ordinary upgrade therefore fell straight through to
# the default below, which set half the cores and recomputed `percent` to 50.
#
# That silently overturned the owner's choice on every upgrade: a deliberate
# 10% or 25% became 50%, and `percent=0` -- "I switched mining off in the tray"
# -- became mining ON at half the machine. Measured 2026-09-19 on a fleet PC
# that went from 33% to 50% during a routine upgrade.
#
# Same shape as the -Threads and autostart incidents documented above: the
# installer only has an opinion about datadir; the mining level belongs to the
# person at the keyboard.
$threadsOut = $Threads
$keptPercent = $null
if ($keep.ContainsKey('percent') -and $keep['percent'] -match '^\d+$') { $keptPercent = [int]$keep['percent'] }
if (-not $PSBoundParameters.ContainsKey('Threads')) {
  if ($keep.ContainsKey('threads') -and $keep['threads'] -match '^\d+$' -and [int]$keep['threads'] -gt 0) {
    $threadsOut = [int]$keep['threads']
    Write-Output "  keeping existing thread count ($threadsOut)"
  } elseif ($null -ne $keptPercent) {
    $threadsOut = [int][Math]::Round($cores * $keptPercent / 100.0)
    if ($keptPercent -gt 0 -and $threadsOut -lt 1) { $threadsOut = 1 }
    Write-Output "  keeping existing mining level ($keptPercent% = $threadsOut of $cores threads)"
  }
} else {
  # Typed on purpose, and up to v1.5.1 lost at the first start: the app measured
  # and used its own number. -Threads 0 is automatic.
  $threadsOut = [Math]::Max(0, [Math]::Min($cores, $Threads))
  $picked = "$threadsOut"
}

# -Mine forces mining ON; -NoMine forces it off; otherwise an upgrade leaves the
# machine as it is. BOTH threads= and percent= must agree, or the tray's percent
# line wins and cancels mining.
if ($NoMine) {
  $threadsOut = 0
  $percent = 0
  Write-Output '  -NoMine: installed, not mining'
} elseif ($null -ne $keptPercent -and $keptPercent -eq 0 -and -not $Mine -and -not $PSBoundParameters.ContainsKey('Threads')) {
  $threadsOut = 0
  $percent = 0
  Write-Output '  mining stays OFF (your setting from the tray)'
} else {
  if ($threadsOut -le 0 -and "$picked" -ne '') { $threadsOut = [Math]::Min($cores, [int]$picked) }
  if ($threadsOut -le 0) {
    $threadsOut = [Math]::Max(1, [int]($cores / 2))
    # Nobody chose this number, so the app must not take it for a choice.
    if ("$picked" -eq '') { $picked = '0' }
  }
  $percent = [int][Math]::Round($threadsOut * 100.0 / $cores)
  if ($percent -lt 1) { $percent = 50 }
  if ("$picked" -ne '' -and [int]$picked -gt 0) { Write-Output "  mining ON with $threadsOut of $cores cores, the number that was chosen" }
  else { Write-Output "  mining ON; the app starts with $threadsOut of $cores cores and measures which number is fastest, unless you chose one in it" }
}

$settings = @("address=$addr",
  "addresswallet=$addrWallet",
  "datadir=$DataDir",
  "threads=$threadsOut",
  "seedprompt=$seedPrompt",
  "soloprompt=$soloPrompt",
  "fastmode=$fastMode",
  "poolurl=$poolUrl",
  "optimal=$optimal",
  "hashrate=$hashrate",
  # PERSIST THE AUTOSTART CHOICE. Reading $keep['autostart'] above and then
  # writing a config without it is worse than never having supported it: this
  # file rewrites the config WHOLESALE, so the key vanished on every upgrade,
  # the tray read "absent" as ON, saved autostart=1, and the NEXT upgrade
  # dutifully recreated the shortcut and the task. Autostart turned itself back
  # on after one upgrade and a restart -- the exact bug v1.4.11 was written to
  # prevent, and the same shape as the -Threads incident documented above.
  # Caught end-to-end on a real desktop 2026-09-10, not by reading the code.
  "autostart=$autostart",
  "percent=$percent")
if ("$picked" -ne '') { $settings += "cores=$picked" }
$settings | Set-Content -Encoding UTF8 $trayCfg
if ($threadsOut -gt 0) { Write-Output "  configured to mine with $threadsOut cores" }
else { Write-Output '  configured; mining is OFF' }
} catch {
    $failure = $_
    Write-Output ''
    if ($copying) {
        # Some of the files may be new and some old. The old ones go back.
        foreach ($f in (Get-ChildItem -LiteralPath $before -File)) {
            $at = Join-Path $InstallDir $f.Name
            try {
                if ((Get-FileHash -LiteralPath $at).Hash -ne (Get-FileHash -LiteralPath $f.FullName).Hash) { Copy-Item -LiteralPath $f.FullName -Destination $at -Force }
            } catch { Write-Output ("  could not put back ${at}: " + $_.Exception.Message) }
        }
    }
    if ($rights) {
        try { Set-FolderRights $InstallDir $rights }
        catch { Write-Output ('  could not put the folder rights back: ' + $_.Exception.Message) }
    }
    # A tray from before this version closes itself when it starts an update, so
    # "it was not running" does not mean that nobody wants it running.
    if (($trays.Count -gt 0 -or -not $NoStart) -and -not (Get-Process PCoinTray -ErrorAction SilentlyContinue)) {
        $was = @($trays | ForEach-Object { $_.ExecutablePath }) +
               @(@($InstallDir) + @($oldDirs) | Where-Object { $_ } | ForEach-Object { Join-Path $_ 'PCoinTray.exe' }) |
               Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -First 1
        try { if ($was -and (Start-Tray $was)) { Write-Output '  The miner that was on this PC is running again.' } } catch { }
    }
    throw $failure
} finally {
    if ($stage) { Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue }
}

# --- best-effort host tweaks (need admin; not fatal) ---------------------
$locked = $false
$sid = Get-SignedInSid
if ($script:IsAdmin -and -not $own) {
    Write-Output "  $InstallDir also holds other files, or belongs to one user: its rights are left alone"
} elseif ($script:IsAdmin) {
    # C:\ inherits Authenticated-Users-Modify by default, while the logon task
    # below runs PCoinTray.exe with /rl HIGHEST. Strip inherited Modify, lock
    # every binary/script to SYSTEM + Administrators (Users read/execute only,
    # no DeleteChild on $InstallDir), and restrict $DataDir and config/state
    # files to SYSTEM, Administrators, and the interactive owner account.
    try {
        if (-not $sid) {
            # Locked without a way in for the person using it, the app could not
            # save anything at all.
            if ($rights) { Set-FolderRights $InstallDir $rights }
            throw 'could not tell which account uses this PC'
        }
        $dirGrants = @('*S-1-5-18:(OI)(CI)(F)', '*S-1-5-32-544:(OI)(CI)(F)', '*S-1-5-32-545:(OI)(CI)(RX)', '*S-1-3-0:(OI)(CI)(IO)(M)',
                       "*${sid}:(RX,WD,AD)")
        & icacls $InstallDir /setowner '*S-1-5-32-544' | Out-Null
        & icacls $InstallDir /inheritance:r /grant:r @dirGrants | Out-Null
        foreach ($bin in (Get-ChildItem -Path $InstallDir -File -ErrorAction SilentlyContinue |
                          Where-Object { $_.Extension -in @('.exe', '.dll', '.ps1') -or $_.Name -eq '.pcoin_version' })) {
            & icacls $bin.FullName /setowner '*S-1-5-32-544' | Out-Null
            & icacls $bin.FullName /inheritance:r /grant:r '*S-1-5-18:(F)' '*S-1-5-32-544:(F)' '*S-1-5-32-545:(RX)' | Out-Null
        }
        # A data folder somewhere else that was already there keeps its rights:
        # it can hold more than the node's files.
        if ($dataIsOurs) {
            & icacls $DataDir /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)(F)' '*S-1-5-32-544:(OI)(CI)(F)' "*${sid}:(OI)(CI)(M)" | Out-Null
        }
        $locked = $true
        Write-Output '  install folder and binaries locked to Administrators'
    } catch {
        Write-Output ('  folder ACL hardening skipped: ' + $_.Exception.Message)
    }
}
if ($script:IsAdmin -and $sid) {
    # Not the phrase files: whether they exist tells the app something. It gives
    # itself the right when it makes them.
    Grant-StateFiles $InstallDir $sid @{ 'pcoin-forward.json' = '{"version":1,"state":"HOLDING"}'; 'pcoin-tray.log' = '' } `
        @('pcoin-tray.cfg', 'pcoin-seed.dat', 'pcoin-seed.info', 'pcoin-addressbook.json', 'pcoin-addressbook.corrupt.json')
}

try {
    # Never a folder that holds anything but PCoin.
    $skip = @($(if ($own) { $InstallDir }), $(if ($dataIsOurs) { $DataDir })) | Where-Object { $_ }
    if ($skip) {
        Add-MpPreference -ExclusionPath $skip -ErrorAction Stop
        Write-Output '  defender exclusions added'
    }
} catch { Write-Output '  defender exclusions skipped (needs admin)' }

try {
    $fwProg = Join-Path $InstallDir 'bitcoind.exe'
    $fwRule = Get-NetFirewallRule -DisplayName 'PCoin P2P 9444' -ErrorAction SilentlyContinue
    if ($fwRule) {
        $fwRule | Set-NetFirewallRule -Program $fwProg -ErrorAction Stop | Out-Null
    } else {
        New-NetFirewallRule -DisplayName 'PCoin P2P 9444' -Direction Inbound `
            -Protocol TCP -LocalPort 9444 -Program $fwProg -Action Allow -ErrorAction Stop | Out-Null
    }
    Write-Output '  firewall rule ok'
} catch { Write-Output '  firewall rule skipped (needs admin)' }

# --- autostart -----------------------------------------------------------
# GetFolderPath('Startup') comes back empty when this runs without a fully
# loaded user profile (e.g. from a service or an elevated remote session), so
# fall back to composing the path, and never let this step fail the install.
try {
    $tail = 'AppData\Roaming\Microsoft\Windows\Start Menu\Programs\Startup'
    # Prefer a path built from the actual account name: the environment block
    # may belong to a service rather than the logged-on user.
    $startup = ''
    if ($env:USERNAME) {
        $p = Join-Path (Join-Path $env:SystemDrive 'Users') (Join-Path $env:USERNAME $tail)
        if (Test-Path $p) { $startup = $p }
    }
    if (-not $startup) {
        $c = [Environment]::GetFolderPath('Startup')
        if ($c -and (Test-Path $c) -and $c -notmatch 'systemprofile') { $startup = $c }
    }
    if (-not $startup -and $env:APPDATA -and $env:APPDATA -notmatch 'systemprofile') {
        $p = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Startup'
        if (Test-Path $p) { $startup = $p }
    }
    if ($autostart -eq '0') {
        # Honour the tray's 'Start with Windows' switch, and remove EVERY
        # shortcut in Startup that launches our exe -- matched by TARGET, not by
        # name. A fleet PC carried both 'PCoin Miner.lnk' and 'PCoin.lnk' (the
        # desktop icon, copied there by somebody) and each started the app just
        # as well, so deleting only the one we happen to create left autostart
        # working while the tray's tick said it was off.
        if ($startup) {
            $wsOff = New-Object -ComObject WScript.Shell
            # NOT $mine. PowerShell variables are case-insensitive, so $mine IS
            # the -Mine switch parameter, and assigning a path to a [switch]
            # throws "Cannot convert ... to SwitchParameter" -- which aborts
            # this whole try block and silently leaves every shortcut in place.
            # This file already carries that warning further down, about the
            # session-id local, and I walked into it anyway. Measured on a real
            # machine 2026-09-10: both shortcuts survived an autostart=0 install
            # and the log said only "autostart skipped: Cannot convert...".
            $mineExe = (Join-Path $InstallDir 'PCoinTray.exe')
            foreach ($f in (Get-ChildItem $startup -Filter *.lnk -ErrorAction SilentlyContinue)) {
                try {
                    if ($wsOff.CreateShortcut($f.FullName).TargetPath -eq $mineExe) {
                        Remove-Item $f.FullName -Force -ErrorAction SilentlyContinue
                        Write-Output ('  removed autostart shortcut ' + $f.Name)
                    }
                } catch { }
            }
        }
        Write-Output '  autostart shortcut not created (switched off in the tray)'
    } elseif ($startup) {
        $ws = New-Object -ComObject WScript.Shell
        $lnk = $ws.CreateShortcut((Join-Path $startup 'PCoin Miner.lnk'))
        $lnk.TargetPath = (Join-Path $InstallDir 'PCoinTray.exe')
        # --minimized is LOAD-BEARING, not cosmetic. It is how the app knows it
        # was started by autostart rather than by a person, and therefore how it
        # knows to close again when autostart has been switched off. On a real
        # machine the scheduled task cannot be removed by a non-admin user, so
        # this flag is the only thing that keeps the promise.
        $lnk.Arguments = '--minimized'
        $lnk.WorkingDirectory = $InstallDir
        $lnk.Description = 'PCoin node and miner'
        $lnk.Save()
        Write-Output "  autostart shortcut created in $startup"
    } else {
        Write-Output '  autostart skipped: could not locate the user Startup folder'
    }

    # A desktop shortcut, because an app with no icon anywhere is an app the
    # owner cannot find again. The installer .exe has always made one; this
    # script never did, which is why script-installed machines looked
    # half-installed even while they were mining perfectly.
    $desk = [Environment]::GetFolderPath('Desktop')
    if (-not $desk -or $desk -match 'systemprofile') {
        if ($env:USERNAME) {
            $c = Join-Path (Join-Path $env:SystemDrive 'Users') (Join-Path $env:USERNAME 'Desktop')
            if (Test-Path $c) { $desk = $c }
        }
    }
    if ($desk -and (Test-Path $desk)) {
        $ws2 = New-Object -ComObject WScript.Shell
        $d = $ws2.CreateShortcut((Join-Path $desk 'PCoin.lnk'))
        $d.TargetPath = (Join-Path $InstallDir 'PCoinTray.exe')
        $d.WorkingDirectory = $InstallDir
        $d.Description = 'PCoin node and miner'
        $ic = Join-Path $InstallDir 'pcoin.ico'
        if (Test-Path $ic) { $d.IconLocation = $ic }
        $d.Save()
        Write-Output ('  desktop shortcut created in ' + $desk)
    } else {
        Write-Output '  desktop shortcut skipped: no Desktop folder found'
    }
} catch {
    Write-Output ('  autostart skipped: ' + $_.Exception.Message)
}

# --- Add/Remove Programs entry -------------------------------------------
# Without this, PCoin installs but is not in Settings > Apps, so the only way
# to remove it is to know which folder, which scheduled task, which firewall
# rule and which shortcuts to delete by hand. Software that cannot be
# uninstalled the ordinary way reads as something that did not want to be.
#
# HKLM when elevated so every account on the PC sees it; HKCU otherwise, which
# is the same place a per-user install belongs anyway.
#
# The entry is written ONLY when the uninstaller is actually on disk. An
# UninstallString pointing at a file that was never installed is the exact
# shape of the v1.2.3 bug where the zip shipped without PCoinTray.exe and the
# shortcut pointed at nothing: the install still reported success, and the
# failure surfaced later, to the user, as a button that does nothing.
try {
    $unins = Join-Path $InstallDir 'uninstall.ps1'
    if (Test-Path $unins) {
        $arpRoot = if ($script:IsAdmin) { 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\PCoinMiner' }
                   else                 { 'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\PCoinMiner' }
        if (-not (Test-Path $arpRoot)) { New-Item -Path $arpRoot -Force | Out-Null }
        $ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
        $q  = '"' + $unins + '"'
        $kb = 0
        if ($own) {
            try { $kb = [int](((Get-ChildItem $InstallDir -Recurse -File -ErrorAction SilentlyContinue |
                                Measure-Object Length -Sum).Sum) / 1024) } catch { }
        }
        $vals = @{
            DisplayName     = 'PCoin Miner'
            DisplayVersion  = $Version
            Publisher       = 'PCoin'
            InstallLocation = $InstallDir
            URLInfoAbout    = 'https://pc.am'
            # -File, not -Command: a path with a space in it (%LOCALAPPDATA% on
            # an account whose name has one) survives -File and does not
            # survive being pasted into -Command.
            UninstallString = "$ps -NoProfile -ExecutionPolicy Bypass -File $q"
            QuietUninstallString = "$ps -NoProfile -ExecutionPolicy Bypass -File $q -Yes"
            NoModify        = 1
            NoRepair        = 1
            InstallDate     = (Get-Date -Format 'yyyyMMdd')
        }
        if ($kb -gt 0) { $vals['EstimatedSize'] = $kb }
        $ico = Join-Path $InstallDir 'PCoinTray.exe'
        if (Test-Path $ico) { $vals['DisplayIcon'] = $ico }
        foreach ($k in $vals.Keys) {
            $t = if ($vals[$k] -is [int]) { 'DWord' } else { 'String' }
            New-ItemProperty -Path $arpRoot -Name $k -Value $vals[$k] -PropertyType $t -Force | Out-Null
        }
        Write-Output ('  listed in Settings > Apps (' + $(if ($script:IsAdmin) { 'all users' } else { 'this user' }) + ')')
    } else {
        Write-Output '  Apps-list entry skipped: uninstall.ps1 is not in this build'
    }
} catch {
    Write-Output ('  Apps-list entry skipped: ' + $_.Exception.Message)
}

# Second, independent autostart: a scheduled task with an AtLogOn trigger.
#
# The Startup shortcut is run by Explorer, which staggers startup items and can
# take several minutes to get to them - measured on one of these machines, where
# the tray did not appear for a good while after a reboot and the PC contributed
# nothing in the meantime. Task Scheduler starts it directly at logon instead.
#
# Both may fire. That is harmless: the app takes a per-session single-instance
# mutex, so whichever arrives second exits immediately.
#
# /IT puts it in the interactive desktop session, the only place a tray icon can
# exist. The run level depends on admin:
#   - Elevated: grant this account the "Lock pages in memory" right and create the
#     task at /RL HIGHEST, so the miner runs with that right and can use LARGE
#     PAGES (a big speed-up -- every core keeps adding hash rate instead of the
#     cores fighting over the TLB; see -randomxlargepages). A HIGHEST task runs
#     elevated at logon with NO UAC prompt. The right takes effect at the next
#     sign-in, so large pages activate then.
#   - Not elevated: /RL LIMITED, no large pages (fast mode still works, just capped
#     to the L3/hyperthread peak as in v1.3.7).

# Grant SeLockMemoryPrivilege ("Lock pages in memory") to $account via secedit --
# built-in, works on every Windows edition (secpol.msc is Pro-only). Idempotent.
function Grant-LockPagesRight([string]$account) {
    $sid = (New-Object System.Security.Principal.NTAccount($account)).Translate(
        [System.Security.Principal.SecurityIdentifier]).Value
    # What is written here becomes the policy of this PC, so nobody else may be
    # able to change it in between.
    $work = New-PrivateFolder (Join-Path $env:SystemRoot 'Temp')
    try {
    $inf = Join-Path $work 'lp.inf'; $sdb = Join-Path $work 'lp.sdb'
    # Run secedit via cmd so its stderr can never be wrapped into a thrown
    # NativeCommandError under ErrorAction Stop (the PS 5.1 trap that aborts the
    # whole install). Paths are quoted for cmd.
    cmd /c "secedit /export /areas USER_RIGHTS /cfg `"$inf`" >nul 2>nul" | Out-Null
    if (-not (Test-Path $inf)) { throw 'secedit could not read the current user-rights policy' }
    $lines = Get-Content $inf; $hit = $false
    for ($i = 0; $i -lt $lines.Count; $i++) {
        if ($lines[$i] -match '^SeLockMemoryPrivilege') {
            if ($lines[$i] -notmatch [regex]::Escape($sid)) { $lines[$i] = $lines[$i].TrimEnd() + ',*' + $sid }
            $hit = $true
        }
    }
    if (-not $hit) {
        $o = @(); foreach ($x in $lines) { $o += $x; if ($x -match '\[Privilege Rights\]') { $o += "SeLockMemoryPrivilege = *$sid" } }
        $lines = $o
    }
    Set-Content -Path $inf -Value $lines -Encoding Unicode
    # CHECK WHAT secedit ACTUALLY DID. Both calls used to be piped to Out-Null
    # with no look at the exit code, so an import or configure that refused --
    # policy locked by Group Policy, a corrupt database, no privilege -- was
    # reported upstream as "granted Lock pages in memory". The machine then
    # silently ran without large pages, which on this workload is worth roughly
    # a third of its hash rate, with nothing anywhere saying why.
    cmd /c "secedit /import /db `"$sdb`" /cfg `"$inf`" /areas USER_RIGHTS >nul 2>nul" | Out-Null
    $rcImport = $LASTEXITCODE
    cmd /c "secedit /configure /db `"$sdb`" /areas USER_RIGHTS >nul 2>nul" | Out-Null
    $rcConfig = $LASTEXITCODE
    } finally { Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue }
    if ($rcImport -ne 0 -or $rcConfig -ne 0) {
        throw ("secedit refused to apply the policy (import=$rcImport configure=$rcConfig). " +
               "Lock pages in memory was NOT granted, so fast mode will run without large pages.")
    }
}

try {
    $who = (Get-CimInstance Win32_ComputerSystem).UserName
    if ($autostart -eq '0') {
        # Autostart is off, so remove the task rather than merely skip creating
        # it -- otherwise the setting only works for people who never had one.
        # This is the ONLY place the task is deleted now, immediately beside the
        # branch that would have created it, so there is no window in which the
        # machine is left without one.
        if ($script:IsAdmin -and (Get-ScheduledTask -TaskName PCoinMiner -ErrorAction SilentlyContinue)) {
            try {
                cmd /c 'schtasks /delete /tn PCoinMiner /f >nul 2>nul' | Out-Null
                Write-Output '  autostart task removed (switched off in the tray)'
            } catch { }
        }
        $who = $null
    }
    if ($who) {
        $exePath = Join-Path $InstallDir 'PCoinTray.exe'
        # Do not CALL schtasks without admin. It writes a bare
        #   ERROR: Access is denied.
        # to stderr, and redirecting that with 2>$null does not silence it -- in
        # PowerShell 5.1 a native command's redirected stderr is wrapped in a
        # NativeCommandError and THROWN, so the catch below printed the very same
        # text. Asking first is the only way it stays quiet.
        if (-not $script:IsAdmin) {
            Write-Output '  autostart task needs admin -- skipped (the Startup shortcut already starts it at logon)'
        } else {
            $rl = 'LIMITED'
            if ($locked) {
                try {
                    Grant-LockPagesRight $who
                    $rl = 'HIGHEST'
                    Write-Output "  granted 'Lock pages in memory' to $who -- large pages activate at next sign-in"
                } catch {
                    Write-Output ('  (could not grant Lock-pages-in-memory; mining without large pages: ' + $_.Exception.Message + ')')
                }
            } else {
                # A program that any process of this user can swap must not be
                # started with administrator rights at every sign-in.
                Write-Output '  (mining without large pages: they need an install folder of its own, such as C:\PCoin)'
            }
            # Same flag as the shortcut, and for the same reason: this task
            # is the mechanism a non-admin user cannot delete, so the app
            # must be able to recognise its own autostart and bow out.
            $tr = '"' + $exePath + '" --minimized'
            # With a space in the path the quotes have to reach schtasks.
            if ($exePath -match ' ') { $tr = '\"' + $exePath + '\" --minimized' }
            schtasks /create /tn PCoinMiner /tr $tr /sc onlogon /ru $who /it /rl $rl /f | Out-Null
            if ($LASTEXITCODE -eq 0) {
                Write-Output "  autostart task created for $who ($rl)"
                # A task made by schtasks is ended after 72 hours, is not started
                # on battery and is ended when the plug is pulled. schtasks has no
                # switch for any of these.
                try {
                    Set-ScheduledTask -TaskName PCoinMiner -Settings (New-ScheduledTaskSettingsSet `
                        -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries) `
                        -ErrorAction Stop | Out-Null
                } catch { Write-Output ('  (its 72-hour and battery limits could not be lifted: ' + $_.Exception.Message + ')') }
            }
            else { Write-Output '  autostart task could not be created (the Startup shortcut still applies)' }
        }
    }
} catch {
    Write-Output ('  autostart task skipped: ' + $_.Exception.Message)
}

# --- launch --------------------------------------------------------------
if (-not $NoStart) {
    Get-Process PCoinTray -ErrorAction SilentlyContinue |
        Stop-Process -Force -ErrorAction SilentlyContinue
    $exe = Join-Path $InstallDir 'PCoinTray.exe'

    [void](Start-Tray $exe)
    $target = $null
    try { $target = (Get-Process explorer -ErrorAction SilentlyContinue | Select-Object -First 1).SessionId } catch { }
    Start-Sleep -Seconds 40
    $cli = Join-Path $InstallDir 'bitcoin-cli.exe'
    Write-Output '--- node ---'
    & $cli -datadir="$DataDir" getblockchaininfo 2>&1 | Select-Object -First 6
    Write-Output '--- miner ---'
    & $cli -datadir="$DataDir" getcpuminerinfo 2>&1 | Select-Object -First 7
    Write-Output '--- peers ---'
    & $cli -datadir="$DataDir" getconnectioncount 2>&1
    Write-Output '--- processes ---'
    (Get-Process bitcoind, PCoinTray -ErrorAction SilentlyContinue |
        Select-Object Name, Id, SessionId | Format-Table -AutoSize | Out-String).Trim()
    if (-not (Get-Process PCoinTray -ErrorAction SilentlyContinue |
              Where-Object { $_.SessionId -eq $target })) {
        Write-Output '  WARNING: no tray icon is visible on the desktop. Run PCoinTray.exe there.'
    }
}
Write-Output 'PCOIN_INSTALL_DONE'

# A run without admin succeeds, but silently does less. List exactly what was
# missed and the one command that adds it, so 'skipped (needs admin)' three
# lines up is actionable rather than just noted.
$isAdmin = ([Security.Principal.WindowsPrincipal] `
    [Security.Principal.WindowsIdentity]::GetCurrent()
  ).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    Write-Output ''
    Write-Output '  WHAT ADMIN WOULD HAVE ADDED (everything above still works):'
    Write-Output '    - Defender exclusions, so scans do not throttle the miner'
    Write-Output '    - an inbound firewall rule for port 9444 (better peer connectivity)'
    Write-Output '    - a logon scheduled task, and installation into C:\PCoin'
    Write-Output ''
    Write-Output '  To add them: right-click PowerShell > Run as administrator, then re-run'
    Write-Output '  the same one-liner. It is safe to run twice.'
    Write-Output ''
}
