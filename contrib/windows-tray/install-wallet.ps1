# PCoin Wallet installer (Windows).
#
#   irm https://pc.am/dl/install-wallet.ps1 | iex
#   powershell -ExecutionPolicy Bypass -File install-wallet.ps1 [-ZipPath x.zip]
#
# Installs PCoinWallet.exe with its own node binaries into its own folder,
# puts a shortcut on the desktop and in the Start menu, lists the program in
# Settings > Apps, and opens it. It does NOT touch the PCoin miner: a machine
# may have both, and each keeps its own folder, its own node, its own data,
# its own RPC port (wallet 9543, miner 9443) and its own recovery phrase.
#
# Nothing here mines, nothing here needs to autostart, and nothing here needs
# a firewall rule: the wallet's node does not accept inbound connections.
param(
    # C:\PCoinWallet when we can create it; otherwise a per-user location,
    # because creating a folder at the root of C: needs administrator rights.
    [string]$InstallDir = '',
    [string]$DataDir = '',
    # Bump both together on a WALLET release. $Version selects the release tag
    # the zip is fetched from, so the URL and the hash move as one. The install
    # aborts on a mismatch, so a forgotten bump breaks every new install
    # loudly rather than installing something unverified.
    [string]$Version = '1.5.0',
    [string]$Sha256 = 'f31ab557c20ead4070e175718aa4d97275994d76d96b0bb759fbdc2ad2d969e1',
    # Install from a local zip instead of downloading (offline / testing a
    # build before it is published). Its SHA-256 is still checked against
    # $Sha256 when one is given.
    [string]$ZipPath = '',
    # Download from somewhere other than the GitHub release (testing).
    [string]$ZipUrl = '',
    [switch]$NoStart,
    # Set by the elevated relaunch so it cannot ask again and loop.
    [switch]$NoElevate,
    # Re-download and re-extract even when this exact version is installed.
    [switch]$Force
)

$ErrorActionPreference = 'Stop'

# --- helpers -------------------------------------------------------------
# All but the two about this app's own files are the same as in install.ps1.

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

# The folder of the copy that is installed here, or ''. An update that went to
# the usual place instead would open a second, empty wallet.
function Find-Installed {
    if (Test-Path -LiteralPath 'C:\PCoinWallet\PCoinWallet.exe') { return 'C:\PCoinWallet' }
    foreach ($root in @('HKLM:', 'HKCU:')) {
        try {
            $v = (Get-ItemProperty -Path "$root\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\PCoinWallet" `
                  -Name InstallLocation -ErrorAction Stop).InstallLocation
            if ($v -and (Test-Path -LiteralPath (Join-Path $v 'PCoinWallet.exe'))) { return (Get-FullPath $v) }
        } catch { }
    }
    return ''
}

# The data folder the copy in $Dir uses now, or '' when none is set.
function Get-KeptDataDir([string]$Dir) {
    $d = ''
    $p = Join-Path $Dir 'pcoin-wallet.cfg'
    if (Test-Path -LiteralPath $p) {
        foreach ($line in (Get-Content -LiteralPath $p -Encoding UTF8)) {
            if ($line -match '^\s*datadir\s*=\s*(.+?)\s*$') { $d = $Matches[1] }
        }
    }
    # Installers up to v1.5.0 wrote this file as ASCII, so a letter they could
    # not write is a question mark now and the path leads nowhere.
    if (-not $d -or $d.IndexOfAny([char[]]'*?"<>|') -ge 0) { return '' }
    return Get-FullPath $d
}

function Get-DataDirArg([string]$CommandLine) {
    if ($CommandLine -match '"--?datadir=([^"]+)"' -or
        $CommandLine -match '--?datadir="([^"]+)"' -or
        $CommandLine -match '--?datadir=(\S+)') { return $Matches[1] }
    return ''
}

# The bitcoind and bitcoin-cli processes that run from one of these program
# folders or on one of these data folders. Never by name alone: the miner and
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

# Ask first, then insist.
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

# True for a folder that is this wallet's alone and outside everybody's profile.
# Only such a folder is locked and left out of Defender's scans.
function Test-OwnFolder([string]$Dir) {
    try {
        if ($Dir.Length -le 3) { return $false }
        $users = if ($env:PUBLIC) { Split-Path $env:PUBLIC -Parent } else { Join-Path $env:SystemDrive 'Users' }
        if ("$Dir\".StartsWith("$users\", [StringComparison]::OrdinalIgnoreCase)) { return $false }
        if ($Dir -eq 'C:\PCoinWallet' -or -not (Test-Path -LiteralPath $Dir) -or (Test-Locked $Dir)) { return $true }
        $in = @(Get-ChildItem -LiteralPath $Dir -Force -ErrorAction Stop | ForEach-Object { $_.Name })
        if ($in.Count -eq 0) { return $true }
        $ours = '^(PCoinWallet\.exe|bitcoin(d|-[a-z]+)\.exe|pcoin-.+\.(cfg|log|json|dat|info|txt|tmp)|' +
                'COPYING|LICENSE.*|START HERE\.txt|uninstall-wallet\.ps1|\.pcoin_wallet_version|\.stage-.*|bin|data)$'
        return ($in -contains 'PCoinWallet.exe' -and @($in | Where-Object { $_ -notmatch $ours }).Count -eq 0)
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

# Let the signed-in person change the files the app keeps beside itself. They may
# add files to the locked folder and get to use what they add, but this script
# also opens the wallet with administrator rights, and a file it makes then
# belongs to Administrators: opened from the desktop icon, the same app could
# read that file and never save to it again. So the files whose empty form is
# known are made here ($Empty), and each one that exists gets the right. Nothing
# is granted on the folder.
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

# From an interactive desktop, just start it. From a service or a remote
# management session (session 0), a window would be invisible and the app
# refuses to start there, so hand it to the logged-on user's desktop through a
# one-shot interactive scheduled task, then remove the task.
function Open-Wallet([string]$exe) {
    $session = 0
    try { $session = (Get-Process -Id $PID).SessionId } catch { }
    if ($session -ne 0 -and [Environment]::UserInteractive) {
        Start-Process -FilePath $exe -WorkingDirectory (Split-Path $exe -Parent)
        Write-Output '  PCoin Wallet opened'
        return
    }
    $who = ''
    try { $who = (Get-CimInstance Win32_ComputerSystem).UserName } catch { }
    if ($who) {
        cmd /c "schtasks /create /tn PCoinWalletLaunch /tr `"$exe`" /sc once /st 23:59 /ru `"$who`" /it /f >nul 2>nul" | Out-Null
        cmd /c 'schtasks /run /tn PCoinWalletLaunch >nul 2>nul' | Out-Null
        Start-Sleep -Seconds 3
        cmd /c 'schtasks /delete /tn PCoinWalletLaunch /f >nul 2>nul' | Out-Null
        Write-Output "  PCoin Wallet opened on $who's desktop"
    } else {
        Write-Output '  no interactive user found; open PCoin Wallet from the desktop shortcut'
    }
}

Write-Output "PCoin Wallet $Version installer"

$script:IsAdmin = ([Security.Principal.WindowsPrincipal] `
    [Security.Principal.WindowsIdentity]::GetCurrent()
  ).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

$name = 'pcoin-win64-wallet.zip'
if (-not $ZipUrl) { $ZipUrl = "https://github.com/pars5555/pcoin/releases/download/v$Version/$name" }
# Whole paths from here on: the elevated window starts in another folder.
$InstallDir = $(if ($InstallDir) { Get-FullPath $InstallDir } else { Find-Installed })
if ($DataDir) { $DataDir = Get-FullPath $DataDir }
if ($ZipPath) { $ZipPath = Get-FullPath $ZipPath }
# An update stays on the data folder of the copy that is here: the wallet is in it.
if (-not $DataDir) { $DataDir = Get-KeptDataDir $(if ($InstallDir) { $InstallDir } else { 'C:\PCoinWallet' }) }

# --- elevate (optional) --------------------------------------------------
# Elevation only ADDS a Defender exclusion and the C:\PCoinWallet location;
# everything else works without it. Declining UAC drops through. Nothing has been
# stopped or changed at this point.
if (-not $script:IsAdmin -and -not $NoElevate) {
    Write-Output ''
    Write-Output '  Elevating for the full install (Defender exclusion, C:\PCoinWallet).'
    Write-Output '  Approve the UAC prompt - or decline it to install for this user only.'
    $pass = @{}
    foreach ($k in $PSBoundParameters.Keys) { $pass[$k] = $PSBoundParameters[$k] }
    if ($InstallDir) { $pass['InstallDir'] = $InstallDir }
    if ($DataDir) { $pass['DataDir'] = $DataDir }
    if ($ZipPath) { $pass['ZipPath'] = $ZipPath }
    $extra = ConvertTo-ArgText $pass
    $self = $MyInvocation.MyCommand.Path
    if ($self -and (Test-Path -LiteralPath $self)) {
        $run = "'" + ($self -replace "['\u2018\u2019\u201A\u201B]", '$0$0') + "'"
    } else {
        $run = '([scriptblock]::Create((irm https://pc.am/dl/install-wallet.ps1)))'
    }
    $inner = "try { & $run -NoElevate$extra } catch { Write-Host `$_.Exception.Message -ForegroundColor Red; Start-Sleep 10 }"
    try {
        # In double quotes, or two spaces in a folder name arrive as one.
        Start-Process powershell -Verb RunAs -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-Command',"`"$inner`""
        Write-Output '  Continuing in the elevated window. You can close this one.'
        return
    } catch {
        Write-Output '  Elevation declined; continuing without it.'
    }
    Write-Output ''
}

# UNTIL THE NEW COPY IS IN PLACE, a failure of any kind puts back what was there:
# the files, the rights on the folder and the open wallet (see the catch below).
# The download is fetched, checked and unpacked before anything is stopped.
$stage = ''; $rights = ''; $copying = $false; $open = @()
try {

if (-not $InstallDir) {
    $InstallDir = 'C:\PCoinWallet'
    if (-not (Test-Path $InstallDir)) {
        try {
            New-Item -ItemType Directory -Path $InstallDir -Force -ErrorAction Stop | Out-Null
        } catch {
            $InstallDir = Join-Path $env:LOCALAPPDATA 'PCoinWallet'
            Write-Output "  C:\PCoinWallet needs admin; installing to $InstallDir instead"
        }
    }
}
if (-not $DataDir) { $DataDir = Get-KeptDataDir $InstallDir }
# Beside the program, not %LOCALAPPDATA%: remote management tools often run
# with a service's environment, where that variable points at the system
# profile, and the data folder must be the same wherever this is launched from.
if (-not $DataDir) { $DataDir = Join-Path $InstallDir 'data' }
if (-not (Test-Path -LiteralPath ([IO.Path]::GetPathRoot($DataDir)))) {
    throw ("the data folder $DataDir is on a drive that is not connected. Connect it and run this again, " +
           'or name another folder with -DataDir. Nothing was changed.')
}
$own = Test-OwnFolder $InstallDir

# --- download and verify -------------------------------------------------
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$verFile = Join-Path $InstallDir '.pcoin_wallet_version'
$sameVer = (-not $ZipPath) -and (-not $Force) -and (Test-Path $verFile) -and `
    ((Get-Content $verFile -ErrorAction SilentlyContinue) -eq $Version) -and `
    (Test-Path (Join-Path $InstallDir 'bitcoind.exe')) -and `
    (Test-Path (Join-Path $InstallDir 'PCoinWallet.exe'))
if ($sameVer) {
    Write-Output "  already at v$Version - skipping download (use -Force to reinstall)"
} else {
    # The files of an elevated install cannot be replaced without administrator
    # rights. Find that out before anything is stopped.
    foreach ($f in @('PCoinWallet.exe', 'bitcoind.exe', 'bitcoin-cli.exe')) {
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
        Write-Output "  downloading $ZipUrl"
        Invoke-WebRequest -Uri $ZipUrl -OutFile $zip -UseBasicParsing
    }
    $got = (Get-FileHash $zip -Algorithm SHA256).Hash.ToLower()
    if ($Sha256) {
        if ($got -ne $Sha256.ToLower()) { throw "SHA256 mismatch: got $got" }
        Write-Output '  sha256 ok'
    } elseif ($ZipPath) {
        # A local file the operator chose: report the hash, do not refuse.
        Write-Output "  sha256 $got (local zip, no pinned hash to compare against)"
    } else {
        # A download with nothing to check it against is not installed. This
        # is what a forgotten $Sha256 bump looks like, and it must fail loudly
        # rather than put an unverified binary in front of a wallet.
        throw "no expected SHA-256 is pinned for v$Version (got $got); refusing to install an unverified download"
    }

    Expand-Archive -Path $zip -DestinationPath $tmp -Force

    # The archive lays the node out as pcoin-<ver>\bin\*.exe; the app looks
    # beside itself first and in bin\ second, and every line below expects the
    # flat layout. Find bitcoind.exe wherever it is and flatten from there.
    $src = Get-ChildItem -Path $tmp -Filter 'bitcoind.exe' -Recurse -File | Select-Object -First 1
    if (-not $src) { throw "bitcoind.exe not found in $name - archive layout unexpected" }
    New-Item -ItemType Directory -Path $ready | Out-Null
    Copy-Item (Join-Path $src.DirectoryName '*') $ready -Force -Recurse
    foreach ($f in @('PCoinWallet.exe', 'uninstall-wallet.ps1', 'START HERE.txt', 'COPYING', 'LICENSE-RandomX.txt')) {
        Get-ChildItem -Path $tmp -Filter $f -Recurse -File | Select-Object -First 1 |
            ForEach-Object { Copy-Item $_.FullName $ready -Force }
    }
    if (-not (Test-Path (Join-Path $ready 'PCoinWallet.exe'))) {
        throw "PCoinWallet.exe is missing from $name - archive layout unexpected"
    }
}

# --- stop a running copy (ours only) -------------------------------------
# The wallet exe is stopped by name - only one runs on a PC - and ITS node by
# folder. The miner's node, if any, is in another folder and is never addressed.
$open = @(Get-CimInstance Win32_Process -Filter "Name = 'PCoinWallet.exe'" -ErrorAction SilentlyContinue)
Get-Process PCoinWallet -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
for ($i = 0; $i -lt 20 -and (Get-Process PCoinWallet -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Seconds 1 }
if (Get-Process PCoinWallet -ErrorAction SilentlyContinue) {
    throw 'PCoin Wallet is open with administrator rights, so this window cannot close it. Close it and run this again. Nothing was changed.'
}
$folders = @($InstallDir) + @($open | Where-Object { $_.ExecutablePath } | ForEach-Object { Split-Path $_.ExecutablePath -Parent })
$dataFolders = @($DataDir) + @($folders | ForEach-Object { Join-Path $_ 'data'; Get-KeptDataDir $_ } | Where-Object { $_ })
Stop-OurNode $folders $dataFolders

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
    $copying = $true
    foreach ($attempt in 1..6) {
        try {
            Copy-Item (Join-Path $ready '*') $InstallDir -Force -Recurse
            break
        } catch {
            if ($attempt -eq 6) { throw }
            Get-Process PCoinWallet -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
            Stop-OurNode $folders $dataFolders
            Start-Sleep -Seconds 2
        }
    }
    $copying = $false
    Write-Output "  installed to $InstallDir"
    Set-Content -Path $verFile -Value $Version -Encoding ascii
}

# Made by this script, or inside a folder that is this wallet's alone.
$dataIsOurs = (-not (Test-Path -LiteralPath $DataDir)) -or
              ($own -and "$DataDir\".StartsWith("$InstallDir\", [StringComparison]::OrdinalIgnoreCase))

# --- config --------------------------------------------------------------
# pcoin-wallet.cfg holds ONLY the data folder. The recovery phrase
# (pcoin-seed.dat / pcoin-seed.info) and the address book are never touched
# by this script; they belong to the person, not to the install.
New-Item -ItemType Directory -Force $DataDir | Out-Null
@("datadir=$DataDir") | Set-Content -Encoding UTF8 (Join-Path $InstallDir 'pcoin-wallet.cfg')
# The node's own config. Written only when absent: the app appends any missing
# key at every start (see WalletConfig in PCoinWallet.cs), and a file the
# owner edited stays theirs.
$conf = Join-Path $DataDir 'pcoin.conf'
if (-not (Test-Path $conf)) {
    @('# PCoin Wallet node configuration. The wallet adds any missing line at start; edit freely.',
      'server=1', 'rpcport=9543', 'listen=0', 'dbcache=300',
      'fallbackfee=0.00001', 'changetype=bech32',
      'addnode=35.239.156.16:9444', 'addnode=178.105.3.51:9444', 'addnode=152.53.171.190:9444') |
        Set-Content -Encoding ascii $conf
}
Write-Output "  data directory: $DataDir"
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
    if ($open.Count -gt 0 -and $open[0].ExecutablePath -and -not (Get-Process PCoinWallet -ErrorAction SilentlyContinue)) {
        try { Open-Wallet $open[0].ExecutablePath } catch { }
    }
    throw $failure
} finally {
    if ($stage) { Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue }
}

# --- best-effort host tweaks (need admin; not fatal) ---------------------
$sid = Get-SignedInSid
if ($script:IsAdmin -and -not $own) {
    Write-Output "  $InstallDir also holds other files, or belongs to one user: its rights are left alone"
} elseif ($script:IsAdmin) {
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
                          Where-Object { $_.Extension -in @('.exe', '.dll', '.ps1') -or $_.Name -eq '.pcoin_wallet_version' })) {
            & icacls $bin.FullName /setowner '*S-1-5-32-544' | Out-Null
            & icacls $bin.FullName /inheritance:r /grant:r '*S-1-5-18:(F)' '*S-1-5-32-544:(F)' '*S-1-5-32-545:(RX)' | Out-Null
        }
        # A data folder somewhere else that was already there keeps its rights:
        # it can hold more than the node's files.
        if ($dataIsOurs) {
            & icacls $DataDir /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)(F)' '*S-1-5-32-544:(OI)(CI)(F)' "*${sid}:(OI)(CI)(M)" | Out-Null
        }
        Write-Output '  install folder and binaries locked to Administrators'
    } catch {
        Write-Output ('  folder ACL hardening skipped: ' + $_.Exception.Message)
    }
}
if ($script:IsAdmin -and $sid) {
    # Not the phrase files: whether they exist tells the app something. It gives
    # itself the right when it makes them.
    Grant-StateFiles $InstallDir $sid @{ 'pcoin-wallet.log' = ''; 'pcoin-wallet-settings.json' = '{}'
                                         'pcoin-addressbook.json' = '{"v":1,"entries":[]}' } `
        @('pcoin-wallet.cfg', 'pcoin-seed.dat', 'pcoin-seed.info', 'pcoin-pending-uri.txt', 'pcoin-addressbook.corrupt.json')
}

try {
    # Never a folder that holds anything but the wallet.
    $skip = @($(if ($own) { $InstallDir }), $(if ($dataIsOurs) { $DataDir })) | Where-Object { $_ }
    if ($skip) {
        Add-MpPreference -ExclusionPath $skip -ErrorAction Stop
        Write-Output '  defender exclusion added'
    }
} catch { Write-Output '  defender exclusion skipped (needs admin)' }

# --- shortcuts -----------------------------------------------------------
try {
    $ws = New-Object -ComObject WScript.Shell
    $targets = @()
    $desk = [Environment]::GetFolderPath('Desktop')
    if (-not $desk -or $desk -match 'systemprofile') {
        if ($env:USERNAME) {
            $c = Join-Path (Join-Path $env:SystemDrive 'Users') (Join-Path $env:USERNAME 'Desktop')
            if (Test-Path $c) { $desk = $c }
        }
    }
    if ($desk -and (Test-Path $desk)) { $targets += (Join-Path $desk 'PCoin Wallet.lnk') }
    $menu = [Environment]::GetFolderPath('Programs')
    if ($menu -and (Test-Path $menu) -and $menu -notmatch 'systemprofile') { $targets += (Join-Path $menu 'PCoin Wallet.lnk') }
    foreach ($t in $targets) {
        $l = $ws.CreateShortcut($t)
        $l.TargetPath = (Join-Path $InstallDir 'PCoinWallet.exe')
        $l.WorkingDirectory = $InstallDir
        $l.Description = 'PCoin Wallet'
        $l.Save()
        Write-Output ('  shortcut: ' + $t)
    }
} catch {
    Write-Output ('  shortcuts skipped: ' + $_.Exception.Message)
}

# --- Settings > Apps entry -----------------------------------------------
# Written only when the uninstaller is actually on disk: an UninstallString
# pointing at a file that was never installed is a button that does nothing.
try {
    $unins = Join-Path $InstallDir 'uninstall-wallet.ps1'
    if (Test-Path $unins) {
        $arpRoot = if ($script:IsAdmin) { 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\PCoinWallet' }
                   else                 { 'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\PCoinWallet' }
        if (-not (Test-Path $arpRoot)) { New-Item -Path $arpRoot -Force | Out-Null }
        $ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
        $q  = '"' + $unins + '"'
        $kb = 0
        try { $kb = [int](((Get-ChildItem $InstallDir -File -ErrorAction SilentlyContinue |
                            Measure-Object Length -Sum).Sum) / 1024) } catch { }
        $vals = @{
            DisplayName     = 'PCoin Wallet'
            DisplayVersion  = $Version
            Publisher       = 'PCoin'
            InstallLocation = $InstallDir
            URLInfoAbout    = 'https://pc.am'
            UninstallString = "$ps -NoProfile -ExecutionPolicy Bypass -File $q"
            QuietUninstallString = "$ps -NoProfile -ExecutionPolicy Bypass -File $q -Yes"
            NoModify        = 1
            NoRepair        = 1
            InstallDate     = (Get-Date -Format 'yyyyMMdd')
        }
        if ($kb -gt 0) { $vals['EstimatedSize'] = $kb }
        $ico = Join-Path $InstallDir 'PCoinWallet.exe'
        if (Test-Path $ico) { $vals['DisplayIcon'] = $ico }
        foreach ($k in $vals.Keys) {
            $t = if ($vals[$k] -is [int]) { 'DWord' } else { 'String' }
            New-ItemProperty -Path $arpRoot -Name $k -Value $vals[$k] -PropertyType $t -Force | Out-Null
        }
        Write-Output ('  listed in Settings > Apps (' + $(if ($script:IsAdmin) { 'all users' } else { 'this user' }) + ')')
    } else {
        Write-Output '  Apps-list entry skipped: uninstall-wallet.ps1 is not in this build'
    }
} catch {
    Write-Output ('  Apps-list entry skipped: ' + $_.Exception.Message)
}

# --- payment links (pcoin: / pcn:) ---------------------------------------
#
# Without this a payment link is inert on Windows. The wallet has always been
# able to PARSE one -- PaymentUri.cs handles pcoin:, pcn: and bitcoin:, with or
# without an empty authority -- but nothing told Windows which program to hand a
# clicked link to, so the click simply evaporated. That is what made Send in the
# Telegram mini app do nothing on Telegram Desktop while doing the right thing
# on Android, and the mini app told those users no Windows wallet existed, which
# stopped being true at v1.4.0.
#
# HKCU, not HKCR: this needs no administrator, and a per-user handler is the
# honest scope for a per-user wallet. An elevated install still writes it for
# the account that ran it, which is the account whose wallet this is.
#
# The %1 MUST be quoted. A URI is attacker-influenced text arriving from a
# browser or a chat client; unquoted it would be split on spaces and the tail
# handed to the app as extra arguments.
try {
    $exe = Join-Path $InstallDir 'PCoinWallet.exe'
    foreach ($scheme in @('pcoin', 'pcn')) {
        $root = "HKCU:\Software\Classes\$scheme"
        New-Item -Path $root -Force | Out-Null
        New-ItemProperty -Path $root -Name '(default)'    -Value "URL:PCoin payment" -PropertyType String -Force | Out-Null
        New-ItemProperty -Path $root -Name 'URL Protocol' -Value ''                  -PropertyType String -Force | Out-Null
        New-Item -Path "$root\shell\open\command" -Force | Out-Null
        New-ItemProperty -Path "$root\shell\open\command" -Name '(default)' `
            -Value ('"' + $exe + '" "%1"') -PropertyType String -Force | Out-Null
    }
    Write-Output '  payment links (pcoin: and pcn:) now open this wallet'
} catch {
    Write-Output ('  payment links not registered: ' + $_.Exception.Message)
}

# --- open it -------------------------------------------------------------
if (-not $NoStart) { Open-Wallet (Join-Path $InstallDir 'PCoinWallet.exe') }
Write-Output 'PCOIN_WALLET_INSTALL_DONE'
