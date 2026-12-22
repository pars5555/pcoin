# PCoin Wallet uninstaller (Windows).
#
#   powershell -ExecutionPolicy Bypass -File uninstall-wallet.ps1
#
# Also reachable from Settings > Apps > Installed apps > PCoin Wallet >
# Uninstall, which is the point of it existing.
#
# THE WALLET IS RESCUED, NEVER DELETED. The install folder holds
# pcoin-seed.dat (the DPAPI-protected twelve words) and data\wallets\pcoin-hd
# (the node's wallet built from them), and those ARE the coins. An uninstaller
# that removed the folder wholesale would be indistinguishable from a wallet
# wipe, and the person running it would be told "uninstalled successfully". So
# by default every wallet file - and the address book - is COPIED OUT to the
# user profile first, the path is printed, and the copy is verified to exist
# before anything is deleted. -Purge is the only way to delete them, and it
# will not run without -Yes.
#
# ONLY THIS WALLET'S NODE IS STOPPED. The PCoin miner may be installed on the
# same PC with its own bitcoind, and that one is not ours to touch: the node is
# asked to stop through ITS OWN data folder (which selects its own RPC port),
# and if it has to be forced, only the bitcoind whose command line names that
# folder is killed. Never `Stop-Process bitcoind` by name here.
#
# The chain data (blocks/chainstate) is removed by default: it is public data
# that re-downloads, so keeping it would just leave a large folder behind on a
# machine whose owner asked for the program to go. -KeepData leaves it.
#
# ONLY WHAT PCOIN MADE IS DELETED, by name: a folder that was chosen at the
# installation can hold other files too, and those stay.
param(
    # Where PCoin Wallet is installed. Found from the uninstall registry entry
    # when not given, so the Apps-list button works with no arguments even on
    # a machine that installed to a non-default folder.
    [string]$InstallDir = '',
    # Delete wallet files too. Refuses without -Yes: this is the one flag that
    # can destroy money, so it must never be reachable by a single typo.
    [switch]$Purge,
    # Leave the chain data (blocks/chainstate) on disk.
    [switch]$KeepData,
    # No prompts. This is what QuietUninstallString uses.
    [switch]$Yes,
    # Set by the elevated relaunch so it cannot ask again and loop.
    [switch]$NoElevate
)

$ErrorActionPreference = 'Stop'
$script:IsAdmin = ([Security.Principal.WindowsPrincipal] `
    [Security.Principal.WindowsIdentity]::GetCurrent()
  ).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
# Empty when this runs from a pipe (irm ... | iex) and not from a file.
$script:Self = $MyInvocation.MyCommand.Path

# --- helpers -------------------------------------------------------------
# The first four are the same as in install-wallet.ps1.

function Get-FullPath([string]$Path) {
    $full = [IO.Path]::GetFullPath([IO.Path]::Combine((Get-Location -PSProvider FileSystem).ProviderPath, $Path))
    if ($full.Length -gt 3) { $full = $full.TrimEnd('\') }
    return $full
}

function Get-DataDirArg([string]$CommandLine) {
    if ($CommandLine -match '"--?datadir=([^"]+)"' -or
        $CommandLine -match '--?datadir="([^"]+)"' -or
        $CommandLine -match '--?datadir=(\S+)') { return $Matches[1] }
    return ''
}

# The bitcoind and bitcoin-cli processes that run from one of these program
# folders or on one of these data folders. Never by name alone: the miner
# and Bitcoin Core each run a bitcoind.exe of their own.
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

# Ask first, then insist. A killed node can leave its chain state damaged.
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

# True while a node has this data folder open, also one that this window is not
# allowed to look into.
function Test-InUse([string]$Dir) {
    $lock = Join-Path $Dir '.lock'
    if (-not (Test-Path -LiteralPath $lock)) { return $false }
    try { [IO.File]::Open($lock, 'Open', 'ReadWrite', 'None').Close(); return $false } catch { return $true }
}

# True for $Dir itself and for everything in it.
function Test-Under([string]$Path, [string]$Dir) {
    return ($Path.TrimEnd('\') + '\').StartsWith($Dir.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)
}

# Every file of every wallet of the node on this data folder: the node uses
# data\wallets only when that folder was there at its first start, and puts each
# wallet directly under the data folder otherwise. Throws when a part of the
# folder cannot be searched, because "none seen" is then not "none there".
function Find-WalletFiles([string]$Dir) {
    foreach ($d in @(Get-ChildItem -LiteralPath $Dir -Filter 'wallet.dat' -File -Recurse -Force -ErrorAction Stop | ForEach-Object { $_.DirectoryName })) {
        # Blocks beside or above it: that is the data folder of another node,
        # somewhere in this one. It stays, and its wallet with it.
        for ($up = $d; $up.Length -gt $Dir.Length; $up = Split-Path $up -Parent) { if (Test-Path -LiteralPath (Join-Path $up 'blocks')) { break } }
        if ($up.Length -gt $Dir.Length) { continue }
        # A very old wallet lies beside our own blocks, which are not saved.
        if ($d.Length -le $Dir.Length) { Get-ChildItem -LiteralPath $d -Filter 'wallet.dat*' -File -Force -ErrorAction Stop | ForEach-Object { $_.FullName } }
        else { Get-ChildItem -LiteralPath $d -File -Recurse -Force -ErrorAction Stop | ForEach-Object { $_.FullName } }
    }
}

# Copy files that lie under $Base to the same place under $To, and read each
# copy back. Throws at the first one that is not the same.
function Save-Files([string[]]$Files, [string]$Base, [string]$To) {
    foreach ($f in $Files) {
        $at = Join-Path $To $f.Substring($Base.Length).TrimStart('\')
        if (Test-Path -LiteralPath $at) { throw "$at is there already" }
        New-Item -ItemType Directory -Path (Split-Path $at -Parent) -Force -ErrorAction Stop | Out-Null
        Copy-Item -LiteralPath $f -Destination $at -Force -ErrorAction Stop
        $a = (Get-FileHash -LiteralPath $f -ErrorAction Stop).Hash
        if (-not $a -or $a -ne (Get-FileHash -LiteralPath $at -ErrorAction Stop).Hash) { throw "the copy of $f is not the same as the original" }
    }
}

# Leave time to read. The window that was opened for administrator rights, or by
# the app's own menu, closes together with this script, and so does the one that
# the irm ... | iex line was pasted into.
function Stop-Here([int]$Code) {
    if ($NoElevate -or -not $script:Self) {
        if ($Yes) { Start-Sleep -Seconds 15 }
        else { [void](Read-Host 'Press Enter to close') }
    }
    exit $Code
}

function Test-SafeDeleteTree {
    param([string]$TargetPath)
    if (-not $TargetPath) { return $false }
    $full = [IO.Path]::GetFullPath($TargetPath).TrimEnd('\')
    if ($full.Length -le 3 -or $full -match '^[A-Za-z]:$') { return $false }
    $forbid = @(
        $env:SystemDrive, $env:SystemRoot, $env:ProgramFiles, ${env:ProgramFiles(x86)},
        $env:ProgramData, $env:USERPROFILE, $env:APPDATA, $env:LOCALAPPDATA, $env:TEMP,
        [Environment]::GetFolderPath('Desktop'),
        [Environment]::GetFolderPath('MyDocuments'),
        [Environment]::GetFolderPath('Startup'),
        [Environment]::GetFolderPath('Programs'),
        [Environment]::GetFolderPath('StartMenu')
    )
    if ($env:USERPROFILE) {
        $forbid += (Join-Path $env:USERPROFILE 'Downloads')
        $forbid += (Join-Path $env:SystemDrive 'Users')
    }
    foreach ($p in $forbid) {
        if ($p -and $full.Equals([IO.Path]::GetFullPath($p).TrimEnd('\'), [StringComparison]::OrdinalIgnoreCase)) {
            return $false
        }
    }
    return $true
}

# Remove what has one of these names. Gives back what could not be removed.
function Remove-Named([string]$Dir, [string]$Names) {
    foreach ($f in @(Get-ChildItem -LiteralPath $Dir -Force -ErrorAction SilentlyContinue | Where-Object { $_.Name -match $Names })) {
        try { Remove-Item -LiteralPath $f.FullName -Recurse -Force -ErrorAction Stop } catch { $f.FullName }
    }
}

function Find-InstallDir {
    foreach ($root in @('HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\PCoinWallet',
                        'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\PCoinWallet')) {
        try {
            $v = (Get-ItemProperty -Path $root -Name InstallLocation -ErrorAction Stop).InstallLocation
            if ($v -and (Test-Path $v)) { return $v }
        } catch { }
    }
    foreach ($c in @('C:\PCoinWallet', (Join-Path $env:LOCALAPPDATA 'PCoinWallet'))) {
        if ($c -and (Test-Path (Join-Path $c 'PCoinWallet.exe'))) { return $c }
    }
    return ''
}

if (-not $InstallDir) { $InstallDir = Find-InstallDir }
if (-not $InstallDir -or -not (Test-Path $InstallDir)) {
    Write-Output 'PCoin Wallet does not appear to be installed (no install folder found).'
    Write-Output 'Nothing to do.'
    Stop-Here 0
}
$InstallDir = Get-FullPath $InstallDir
# Step out of the folder. While it is the working folder of any process, this
# window waiting for the administrator's one included, it cannot be deleted even
# when every file in it is gone.
Set-Location $env:TEMP
[Environment]::CurrentDirectory = $env:TEMP

# Read the data directory out of the wallet config rather than assuming
# <install>\data: an install can be pointed elsewhere, and deleting the wrong
# folder - or missing the right one - is exactly the mistake this script must
# not make.
$DataDir = Join-Path $InstallDir 'data'
$keepWhy = $(if ($KeepData) { 'as asked' } else { '' })      # not empty: the data folder stays
$cfg = Join-Path $InstallDir 'pcoin-wallet.cfg'
if (Test-Path -LiteralPath $cfg) {
    $set = ''
    foreach ($line in (Get-Content -LiteralPath $cfg -Encoding UTF8)) {
        if ($line -match '^\s*datadir\s*=\s*(.+?)\s*$') { $set = $Matches[1] }
    }
    if ($set.Contains('?')) {
        # Installers up to v1.5.0 wrote this file as ASCII: a letter they could
        # not write is a question mark in it.
        $m = @(Resolve-Path -Path $set -ErrorAction SilentlyContinue)
        $set = $(if ($m.Count -eq 1) { $m[0].ProviderPath } else { '' })
    }
    if ($set) { $DataDir = Get-FullPath $set }
}

Write-Output 'PCoin Wallet uninstaller'
Write-Output "  install folder : $InstallDir"
Write-Output "  data folder    : $DataDir"
Write-Output ''

# --- elevate -------------------------------------------------------------
# Without admin this still removes the program, the shortcuts and the per-user
# registry entry; elevation additionally removes the Defender exclusion and an
# install under C:\.
if (-not $script:IsAdmin -and -not $NoElevate) {
    Write-Output '  Elevating to remove the Defender exclusion and a folder under C:\.'
    Write-Output '  Approve the UAC prompt - or decline to remove only what does not'
    Write-Output '  need admin.'
    $extra = ''
    if ($Purge)    { $extra = $extra + ' -Purge' }
    if ($KeepData) { $extra = $extra + ' -KeepData' }
    if ($Yes)      { $extra = $extra + ' -Yes' }
    $quote = { param($s) "'" + ($s -replace "['\u2018\u2019\u201A\u201B]", '$0$0') + "'" }
    if ($script:Self -and (Test-Path -LiteralPath $script:Self)) { $run = & $quote $script:Self }
    else { $run = '([scriptblock]::Create((irm https://pc.am/dl/uninstall-wallet.ps1)))' }
    $inner = "try { & $run -InstallDir $(& $quote $InstallDir) -NoElevate$extra; exit `$LASTEXITCODE } catch { Write-Host `$_.Exception.Message -ForegroundColor Red; Start-Sleep 10; exit 1 }"
    try {
        $p = Start-Process powershell -Verb RunAs -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-Command',"`"$inner`"" -Wait -PassThru
    } catch {
        $p = $null
        $NoElevate = $true
        Write-Output '  Elevation declined; continuing without it.'
    }
    if ($p) {
        $code = 0
        try { $code = [int]$p.ExitCode } catch { }
        if ($code -eq 0) { Write-Output '  Elevated uninstall finished.' }
        else { Write-Output '  Not uninstalled. The other window said why.' }
        Stop-Here $code
    }
}

# --- confirm -------------------------------------------------------------
if ($Purge -and -not $Yes) {
    Write-Output 'Refusing -Purge without -Yes: that combination deletes the wallet.'
    Stop-Here 1
}
if (-not $Yes) {
    Write-Output 'This will close PCoin Wallet, shut its node down and remove the program.'
    if ($Purge) {
        Write-Output ''
        Write-Output '  *** -Purge: YOUR WALLET AND RECOVERY PHRASE WILL BE DELETED. ***'
        Write-Output '  *** Any coins only this PC can spend are gone permanently.   ***'
    } else {
        Write-Output 'Your wallet is NOT deleted - it is copied to your user folder first.'
    }
    Write-Output ''
    $a = Read-Host 'Type YES to continue'
    if ($a -ne 'YES') { Write-Output 'Cancelled. Nothing was changed.'; Stop-Here 1 }
    Write-Output ''
}

# --- stop the wallet and ITS node ----------------------------------------
Write-Output 'Stopping PCoin Wallet...'
Get-Process PCoinWallet -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
for ($i = 0; $i -lt 20 -and (Get-Process PCoinWallet -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Seconds 1 }
if (Get-Process PCoinWallet -ErrorAction SilentlyContinue) {
    Write-Output '  PCoin Wallet is open with administrator rights, so this window cannot close it.'
    Write-Output '  Close it and run this again. Nothing was removed.'
    Stop-Here 1
}
Stop-OurNode @($InstallDir) @($DataDir)
if (Test-InUse $DataDir) {
    Write-Output "  A node is still using $DataDir, so its wallet cannot be copied safely. Nothing was removed."
    Write-Output ('  Restart Windows and run this again' + $(if ($script:IsAdmin) { '.' } else { ', and approve the administrator prompt.' }))
    Stop-Here 1
}
Write-Output '  stopped'

# --- rescue the wallet ---------------------------------------------------
# Copied, not moved, and every copy is compared with its original before any
# delete runs. A move that half-completed would leave the only copy of a key in a
# folder this script is about to remove.
#
# Only KEY MATERIAL counts as a wallet - the phrase file and the node's
# wallet.dat - so that the message below can never say "saved" over a folder that
# holds settings.
$rescued = ''
$wallets = @(); $older = @()
# An earlier data folder that a later installation left in the program folder.
$olderDir = Join-Path $InstallDir 'data'
if ($olderDir -eq $DataDir -or (Test-Under $DataDir $olderDir) -or -not (Test-Path -LiteralPath (Join-Path $olderDir 'blocks'))) { $olderDir = '' }
if ($Purge) {
    foreach ($d in @($DataDir, $olderDir)) {
        if (-not $d -or -not (Test-Path -LiteralPath $d)) { continue }
        try { $f = @(Find-WalletFiles $d | Sort-Object -Unique); if ($d -eq $DataDir) { $wallets = $f } else { $older = $f } }
        catch { Write-Output "  $d could not be searched, so a wallet in it stays: $($_.Exception.Message)" }
    }
} else {
    $dest = Join-Path $env:USERPROFILE ("PCoinWallet-backup-" + (Get-Date -Format 'yyyyMMdd-HHmmss'))
    $phrase = @('pcoin-seed.dat', 'pcoin-seed.info' | ForEach-Object { Join-Path $InstallDir $_ } | Where-Object { Test-Path -LiteralPath $_ })
    $other = @('pcoin-addressbook.json', 'pcoin-addressbook.corrupt.json', 'pcoin-wallet.cfg', 'pcoin-wallet-settings.json' | ForEach-Object { Join-Path $InstallDir $_ } | Where-Object { Test-Path -LiteralPath $_ })
    try {
        if (Test-Path -LiteralPath $DataDir) { $wallets = @(Find-WalletFiles $DataDir | Sort-Object -Unique) }
        if ($olderDir) { $older = @(Find-WalletFiles $olderDir | Sort-Object -Unique) }
        Save-Files ($phrase + $other) $InstallDir $dest
        Save-Files $wallets $DataDir $dest
        Save-Files $older $InstallDir (Join-Path $dest 'older')
    } catch {
        # Never proceed to delete when the rescue failed. Stopping here leaves a
        # working install, which is always recoverable; carrying on would not be.
        Write-Output ''
        Write-Output ('COULD NOT SAVE THE WALLET: ' + $_.Exception.Message)
        Write-Output 'Stopping now and changing nothing else, so the coins stay reachable.'
        if (-not $script:IsAdmin) { Write-Output 'With administrator rights it may work: run this again and approve the prompt.' }
        Write-Output "Copy $DataDir somewhere safe by hand, then re-run with -Purge -Yes if"
        Write-Output 'you really do want it gone.'
        Stop-Here 1
    }
    Write-Output ''
    $keys = $phrase.Count + $wallets.Count + $older.Count
    if ($keys -gt 0) {
        $rescued = $dest
        Write-Output "WALLET SAVED TO: $dest"
        Write-Output "  ($($keys + $other.Count) file(s)). Keep this folder, or make sure your twelve words are on"
        Write-Output '  paper - either one rebuilds the wallet.'
    } elseif ($other.Count -gt 0) {
        Write-Output "SETTINGS SAVED TO: $dest"
        Write-Output '  No wallet file and no recovery phrase was found on this PC, so there was'
        Write-Output '  no key material to save - only your settings.'
    } else {
        Write-Output '  nothing was found to save'
    }
    if ($wallets.Count -eq 0 -and (Test-Path -LiteralPath $DataDir)) {
        Write-Output "  No wallet was found in $DataDir."
    }
}

# --- shortcuts, task -----------------------------------------------------
Write-Output ''
Write-Output 'Removing shortcuts...'
if (Get-ScheduledTask -TaskName 'PCoinWalletLaunch' -ErrorAction SilentlyContinue) {
    try { cmd /c 'schtasks /delete /tn PCoinWalletLaunch /f >nul 2>nul' | Out-Null } catch { }
}
$lnks = @()
$desk = [Environment]::GetFolderPath('Desktop')
if ($desk) { $lnks += (Join-Path $desk 'PCoin Wallet.lnk') }
$menu = [Environment]::GetFolderPath('Programs')
if ($menu) { $lnks += (Join-Path $menu 'PCoin Wallet.lnk') }
foreach ($l in $lnks) {
    if ($l -and (Test-Path $l)) {
        Remove-Item $l -Force -ErrorAction SilentlyContinue
        Write-Output ('  removed ' + (Split-Path $l -Leaf))
    }
}

# --- host tweaks (admin only) --------------------------------------------
if ($script:IsAdmin) {
    try {
        Remove-MpPreference -ExclusionPath $InstallDir, $DataDir -ErrorAction Stop
        Write-Output '  removed defender exclusions'
    } catch { }
}

# --- registry ------------------------------------------------------------
foreach ($root in @('HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\PCoinWallet',
                    'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\PCoinWallet')) {
    if (Test-Path $root) {
        try { Remove-Item $root -Recurse -Force -ErrorAction Stop; Write-Output '  removed the Apps-list entry' } catch { }
    }
}

# Hand the pcoin:/pcn: schemes back. Leaving them behind would point payment
# links at an exe that no longer exists, which fails in the worst way available:
# silently, on a link about money.
foreach ($scheme in @('pcoin', 'pcn')) {
    $sk = "HKCU:\Software\Classes\$scheme"
    if (Test-Path $sk) {
        try {
            Remove-Item $sk -Recurse -Force -ErrorAction Stop
            Write-Output ('  removed the ' + $scheme + ': payment-link handler')
        } catch { }
    }
}

# --- files ---------------------------------------------------------------
# By name, and only names that PCoin itself writes. A folder can hold more than
# that: a backup somebody made of this very wallet, or another program's files
# in a folder that was chosen at the installation. Those stay, and are named
# below.
Write-Output ''
Write-Output 'Removing files...'

$program = '^(PCoinWallet\.exe|bitcoin(d|-cli|-tx|-util|-wallet)\.exe|uninstall-wallet\.ps1|\.pcoin_wallet_version|\.stage-[0-9a-f]{32}|' +
           'COPYING|LICENSE-RandomX\.txt|START HERE\.txt|pcoin-(wallet\.(cfg|log)|wallet-settings\.json|pending-uri\.txt|selftest\.txt|' +
           'seed\.(dat|info)|addressbook(\.corrupt)?\.json)(\.tmp|\.prev)?)$'
$node = '^(blocks|chainstate(_snapshot)?|indexes|pcoin\.conf|debug\.log|bitcoind\.pid|settings\.json(\.tmp)?|\.lock|\.cookie(\.tmp)?|' +
        '(peers|anchors|banlist)\.(dat|json|dat\.bak|[0-9a-f]{4})|mempool\.dat(\.new)?|fee_estimates\.dat|(onion_v3|i2p)_private_key)$'
$stuck = @()
$folders = @((Join-Path $InstallDir 'bin'), $InstallDir)
foreach ($d in @($DataDir, $olderDir)) {
    if (-not $d -or $KeepData -or ($keepWhy -and $d -eq $DataDir)) { continue }
    # Of the wallets that were saved above, the files that make up a wallet.
    foreach ($f in $(if ($d -eq $DataDir) { $wallets } else { $older })) {
        if ((Split-Path $f -Leaf) -notmatch '^(wallet\.dat.*|\.walletlock|db\.log|log\.\d+)$') { continue }
        try { Remove-Item -LiteralPath $f -Force -ErrorAction Stop } catch { $stuck += $f }
        for ($in = Split-Path $f -Parent; $in.Length -gt $d.Length; $in = Split-Path $in -Parent) { $folders += $in }
    }
    $stuck += @(Remove-Named $d $node)
    $folders += @((Join-Path $d 'wallets'), $d)
}
$stuck += @(Remove-Named $InstallDir $program) + @(Remove-Named (Join-Path $InstallDir 'bin') $program)
# Now the folders, the deepest first. One that is not empty makes this call fail.
foreach ($d in @($folders | Sort-Object -Unique | Sort-Object Length -Descending)) {
    if (Test-SafeDeleteTree $d) { try { [IO.Directory]::Delete($d) } catch { } }
}

# Report what is actually gone rather than what was attempted. A file that
# something still has open is the normal partial case and the person needs to be
# told, not congratulated.
Write-Output ''
if ($stuck.Count -gt 0) {
    Write-Output 'PCoin Wallet has been uninstalled, but this could not be removed:'
    $stuck | Select-Object -First 5 | ForEach-Object { Write-Output "  $_" }
    Write-Output '  Something still has it open. Restart Windows and delete it by hand.'
} else {
    Write-Output 'PCoin Wallet has been uninstalled.'
}
$kept = @($(if ($keepWhy) { $DataDir }), $(if ($KeepData) { $olderDir })) | Where-Object { $_ -and (Test-Path -LiteralPath $_) }
foreach ($d in $kept) { Write-Output "The data folder is still there ($keepWhy): $d" }
foreach ($d in @(@($InstallDir, $DataDir) | Sort-Object -Unique)) {
    if ($kept -contains $d -or -not (Test-SafeDeleteTree $d)) { continue }
    $more = @(Get-ChildItem -LiteralPath $d -Force -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName } | Where-Object {
        $at = $_; @(@($stuck) + @($kept) + $DataDir | Where-Object { $_ -and (Test-Under $_ $at) }).Count -eq 0 })
    if ($more.Count -eq 0) { continue }
    Write-Output "$d is still there, because PCoin did not make everything in it:"
    $more | Select-Object -First 5 | ForEach-Object { Write-Output ('  ' + (Split-Path $_ -Leaf)) }
    if ($more.Count -gt 5) { Write-Output "  and $($more.Count - 5) more" }
}
if ($rescued) {
    Write-Output ''
    Write-Output "Your wallet was saved to: $rescued"
    Write-Output 'Your twelve words on paper rebuild it anywhere; without either, coins only this PC could spend are gone.'
}
Write-Output 'PCOIN_WALLET_UNINSTALL_DONE'
Stop-Here 0
