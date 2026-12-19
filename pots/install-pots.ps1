<#
.SYNOPSIS
  Install the SubQ Pots kit on a dedicated Windows Pots machine.

.DESCRIPTION
  powershell -NoProfile -ExecutionPolicy Bypass -File .\pots\install-pots.ps1 -YesThisIsAPotsMachine

  It refuses, and changes nothing, when:
    * -YesThisIsAPotsMachine is missing;
    * <agent dir>\state\machine-role.json says "role":"dev", or exists but cannot be read (fails closed);
      the agent dir is $env:PI_CODING_AGENT_DIR, or %USERPROFILE%\.pi\agent;
    * it runs elevated (as administrator).
  Then it checks Node 24+, installs the pinned pi-durable-bot globally for this user with npm.cmd, copies the
  templates without overwriting, and PRINTS the steps a human runs. It never runs pots itself, and never runs
  'pots admin --setup'.

.PARAMETER YesThisIsAPotsMachine
  Confirms that this is a dedicated Pots machine. Required.

.PARAMETER PotsVersion
  The pi-durable-bot version to install. Default: the pinned version below.
#>
[CmdletBinding(PositionalBinding = $false)]
param(
  [switch]$YesThisIsAPotsMachine,
  [string]$PotsVersion = '',
  [Parameter(ValueFromRemainingArguments = $true)]
  [string[]]$Rest
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

$PinnedVersion = '0.9.1'   # pi-durable-bot; npm latest on 2026-12-07. Bump after reading the changelog.

function Write-Line([string]$Message) { [Console]::Out.WriteLine($Message) }
function Write-Say([string]$Message) { [Console]::Out.WriteLine("install-pots: $Message") }
function Stop-Refuse([string]$Message) {
  [Console]::Error.WriteLine("install-pots: REFUSING: $Message")
  exit 2
}
function Stop-Fail([string]$Message) {
  [Console]::Error.WriteLine("install-pots: ERROR: $Message")
  exit 1
}

# Run a native command with stderr discarded. Native stderr must not turn into terminating errors.
function Invoke-NativeQuiet([string]$Exe, [string[]]$Arguments) {
  $ErrorActionPreference = 'Continue'
  $out = & $Exe @Arguments 2>$null
  $code = $LASTEXITCODE
  return New-Object psobject -Property @{ Code = $code; Out = (($out | ForEach-Object { "$_" }) -join "`n") }
}

# Run a native command with its output shown. Returns the exit code.
function Invoke-NativeShown([string]$Exe, [string[]]$Arguments) {
  $ErrorActionPreference = 'Continue'
  & $Exe @Arguments | ForEach-Object { [Console]::Out.WriteLine("$_") }
  return $LASTEXITCODE
}

# The GNU-style flag is accepted as well, for people who copy it from the bash installer.
if ($Rest) {
  foreach ($arg in $Rest) {
    if ($arg -eq '--yes-this-is-a-pots-machine') { $YesThisIsAPotsMachine = $true }
    else { Stop-Fail "unknown argument: $arg" }
  }
}

# --- Guard 1: explicit confirmation ------------------------------------------------------------------------------
if (-not $YesThisIsAPotsMachine) {
  Stop-Refuse 'pass -YesThisIsAPotsMachine to confirm this is a dedicated Pots machine. Pots gets full control of the computer with no approval step; never install it on a development machine.'
}

# --- Guard 2: machine role (fails closed) ------------------------------------------------------------------------
$homeDir = $env:USERPROFILE
if ([string]::IsNullOrEmpty($homeDir)) { Stop-Refuse 'USERPROFILE is not set; cannot locate the machine role file' }
$agentDir = $env:PI_CODING_AGENT_DIR
if ([string]::IsNullOrEmpty($agentDir)) {
  $agentDir = Join-Path $homeDir '.pi\agent'
} elseif ($agentDir -eq '~') {
  $agentDir = $homeDir
} elseif ($agentDir.StartsWith('~/') -or $agentDir.StartsWith('~\')) {
  $agentDir = Join-Path $homeDir $agentDir.Substring(2)
}
$roleFile = Join-Path $agentDir 'state\machine-role.json'
if (Test-Path -LiteralPath $roleFile) {
  if (Test-Path -LiteralPath $roleFile -PathType Container) { Stop-Refuse "$roleFile is not a file (fails closed)" }
  $roleObj = $null
  try {
    $raw = [System.IO.File]::ReadAllText($roleFile)
    $roleObj = $raw | ConvertFrom-Json
  } catch {
    Stop-Refuse "$roleFile cannot be read as JSON (fails closed)"
  }
  $role = $null
  if ($null -ne $roleObj -and -not ($roleObj -is [array])) {
    $roleProp = $roleObj.PSObject.Properties['role']
    if ($null -ne $roleProp) { $role = $roleProp.Value }
  }
  if (-not ($role -is [string]) -or [string]::IsNullOrWhiteSpace($role)) { Stop-Refuse "$roleFile has no readable `"role`" (fails closed)" }
  if ($role.Trim().ToLowerInvariant() -eq 'dev') {
    Stop-Refuse "$roleFile says role `"$role`": this is a development machine. Pots must not be installed here."
  }
  Write-Say "machine role: $role ($roleFile)"
} else {
  Write-Say "no machine role file at $roleFile; relying on -YesThisIsAPotsMachine"
}

# --- Guard 3: not elevated ---------------------------------------------------------------------------------------------
$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  Stop-Refuse 'running elevated (as administrator). Use a standard, non-admin account in a normal PowerShell; Pots runs as the user who installs it.'
}

# --- Node 24+ ------------------------------------------------------------------------------------------------------------
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Stop-Fail 'Node.js 24 or newer is required (https://nodejs.org)' }
$nodeRes = Invoke-NativeQuiet 'node' @('-p', 'process.versions.node')
$nodeVersion = $nodeRes.Out.Trim()
$nodeMajor = 0
if ($nodeRes.Code -ne 0 -or -not [int]::TryParse(($nodeVersion -split '\.')[0], [ref]$nodeMajor)) { Stop-Fail 'cannot read the Node.js version' }
if ($nodeMajor -lt 24) { Stop-Fail "Node.js $nodeVersion found; Pots needs Node 24 or newer" }
Write-Say "node $nodeVersion"
if (-not (Get-Command git -ErrorAction SilentlyContinue)) { Write-Say 'warning: Git for Windows not found on PATH; Pots needs it on Windows (https://git-scm.com/download/win)' }

# --- pi-durable-bot, pinned -------------------------------------------------------------------------------------------
$version = $PinnedVersion
if (-not [string]::IsNullOrEmpty($PotsVersion)) { $version = $PotsVersion }
if ($version -notmatch '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$') { Stop-Fail "bad -PotsVersion: $version" }
if (-not (Get-Command npm.cmd -ErrorAction SilentlyContinue)) { Stop-Fail 'npm.cmd is required (it comes with Node.js)' }

$latest = (Invoke-NativeQuiet 'npm.cmd' @('view', 'pi-durable-bot', 'version')).Out.Trim()   # read-only registry query
if ([string]::IsNullOrEmpty($latest)) { $latestShown = 'unknown' } else { $latestShown = $latest }
Write-Say "pi-durable-bot: pinned $version, registry latest $latestShown"
if (-not [string]::IsNullOrEmpty($latest) -and $latest -ne $version) {
  if ($version -eq $PinnedVersion) {
    Write-Say "note: a different version ($latest) is published. This kit installs the tested one ($PinnedVersion). To use another, read its changelog first, then pass -PotsVersion X.Y.Z."
  } else {
    Write-Say "note: installing $version, as you asked with -PotsVersion. This kit was tested with $PinnedVersion; the registry's latest is $latest."
  }
}

$installed = ''
$lsRes = Invoke-NativeQuiet 'npm.cmd' @('ls', '-g', 'pi-durable-bot', '--depth=0', '--json')
try {
  $ls = $lsRes.Out | ConvertFrom-Json
  if ($null -ne $ls -and $null -ne $ls.PSObject.Properties['dependencies']) {
    $pkg = $ls.dependencies.PSObject.Properties['pi-durable-bot']
    if ($null -ne $pkg -and $null -ne $pkg.Value.PSObject.Properties['version']) { $installed = [string]$pkg.Value.version }
  }
} catch { $installed = '' }

if ($installed -eq $version) {
  Write-Say "pi-durable-bot $version is already installed"
} else {
  if ([string]::IsNullOrEmpty($installed)) { $was = 'none' } else { $was = $installed }
  Write-Say "installing pi-durable-bot@$version globally for this user (was: $was)"
  $code = Invoke-NativeShown 'npm.cmd' @('install', '-g', "pi-durable-bot@$version")
  if ($code -ne 0) { Stop-Fail "npm install -g failed (exit $code). npm's global prefix must be writable by this user (default %APPDATA%\npm)." }
}

# --- Templates (never overwritten) -------------------------------------------------------------------------------------
$kitDir = $PSScriptRoot
$repoDir = Split-Path -Parent $kitDir
$repoFwd = $repoDir -replace '\\', '/'
$potsHome = $env:POTS_HOME
if ([string]::IsNullOrEmpty($potsHome)) { $potsHome = Join-Path $homeDir '.pots' }
$kitHome = Join-Path $potsHome 'kit'
$stateDir = Join-Path $potsHome 'state'
New-Item -ItemType Directory -Force -Path $kitHome | Out-Null
New-Item -ItemType Directory -Force -Path $stateDir | Out-Null

function Install-KitFile([string]$Src, [string]$Dst, [string]$Repo) {
  $text = [System.IO.File]::ReadAllText($Src)
  if (-not [string]::IsNullOrEmpty($Repo)) { $text = $text.Replace('${HARNESS_REPO}', $Repo) }
  if (Test-Path -LiteralPath $Dst) {
    $existing = [System.IO.File]::ReadAllText($Dst)
    if ($existing -ne $text) { Write-Say "kept existing $Dst (differs from the kit; compare with: fc.exe `"$Src`" `"$Dst`")" }
    else { Write-Say "kept existing $Dst" }
    return
  }
  $bytes = (New-Object System.Text.UTF8Encoding($false)).GetBytes($text)
  # CreateNew: never replaces a file that appeared meanwhile.
  $fs = [System.IO.File]::Open($Dst, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
  try { $fs.Write($bytes, 0, $bytes.Length) } finally { $fs.Dispose() }
  Write-Say "installed $Dst"
}

Install-KitFile (Join-Path $kitDir 'bot.template.json') (Join-Path $kitHome 'bot.template.json') ''
Install-KitFile (Join-Path $kitDir 'bot.template.md') (Join-Path $kitHome 'bot.template.md') ''
Install-KitFile (Join-Path $kitDir 'AGENTS.pots.md') (Join-Path $kitHome 'AGENTS.pots.md') ''
Install-KitFile (Join-Path $kitDir 'AGENTS.pots.md') (Join-Path $potsHome 'AGENTS.md') $repoFwd

# --- Human steps (printed, never run) -----------------------------------------------------------------------------------
$triage = "$repoFwd/pots/scripts/snap-triage.mjs"
$kitHomeShown = $kitHome
Write-Line @"

install-pots: done. Run the next steps yourself, as this user, in a terminal on this machine.
This script ran none of them. In PowerShell, type pots.cmd (the .ps1 shim is blocked by the default
execution policy); in cmd, type pots.

  1. pots.cmd login
       Sign in to models, or add API keys. The bot model is subq/subq-savant-1.4, from the
       "subq" provider in %USERPROFILE%\.pi\agent\models.json. Use a SubQ key for this machine only.

  2. pots.cmd init --name "<BOT_NAME>" --model subq/subq-savant-1.4 --judge off
       Then set "thinking": "low" in %USERPROFILE%\.pots\bots\<bot-id>\bot.json.
       If Windows asks whether to let Pots make changes (UAC), answer No.
       This kit never sets up 'pots admin'.

  3. Slack sign-in: in 'pots.cmd chat', say "join our Slack". The bot creates its own Slack app;
     you sign in and allow the install. Then merge $kitHomeShown\bot.template.json
     into %USERPROFILE%\.pots\bots\<bot-id>\bot.json: owner-only wakeFrom, judge off, maxChildren 8
     (see $kitHomeShown\bot.template.md).

  4. pots.cmd service install
       (pots init normally does this. Run 'pots.cmd service restart' after an upgrade.)

  5. pots.cmd routine add snap-triage --bot <bot-id> --every 10m --timeout 10m --run "node '$triage'"
       Needs: gh authenticated (gh auth status), and the SubQ key in %USERPROFILE%\.pots\secrets\subq.env
       as SUBQ_API_KEY=...

Never run 'pots admin --setup'. Health checks and rollback: $repoFwd/docs/pots-runbook.md
"@
exit 0
