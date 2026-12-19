<#
.SYNOPSIS
  Install or update the SubQ harness config on this machine (idempotent).
.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File install\install.ps1 -Profile cli -Role dev
  powershell -NoProfile -ExecutionPolicy Bypass -File install\install.ps1 -DryRun
.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File install\install.ps1 -Extras plannotator,context-mode
  Adds opt-in package groups from config\settings.fragment.json "packagesExtras" (see docs\box-bootstrap.md).
  A later run without -Extras keeps them.
#>
param(
  [Alias("Profile")] [ValidateSet("cli", "pots")] [string]$InstallProfile = "cli",
  [ValidateSet("dev", "cli", "pots", "")] [string]$Role = "",
  [string[]]$Extras = @(),
  [switch]$DryRun
)
$ErrorActionPreference = "Stop"
$repo = Split-Path -Parent $PSScriptRoot

$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) { Write-Error "Node.js 22.19+ is required (Pots machines: 24+). Install it from https://nodejs.org"; exit 1 }
$v = (& node -p "process.versions.node").Split(".") | ForEach-Object { [int]$_ }
if ($v[0] -lt 22 -or ($v[0] -eq 22 -and $v[1] -lt 19)) { Write-Error "Node.js 22.19+ is required; found $($v -join '.')"; exit 1 }

$pi = Get-Command pi -ErrorAction SilentlyContinue
if (-not $pi) { Write-Host "Pi is not installed. Install it with the managed installer from https://pi.dev, then re-run this script."; exit 1 }

$mcArgs = @("$repo\install\merge-config.mjs", "--profile", $InstallProfile)
if ($Role) { $mcArgs += @("--role", $Role) }
$extrasList = @((($Extras -join ",") -split ",") | ForEach-Object { $_.Trim() } | Where-Object { $_ })
if ($extrasList.Count -gt 0) { $mcArgs += @("--extras", ($extrasList -join ",")) }
if ($DryRun) { $mcArgs += "--dry-run" }
& node @mcArgs
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
if ($DryRun) { exit 0 }

if ($Role -eq "dev") { git -C $repo config core.hooksPath .githooks | Out-Null }

Write-Host "Starting Pi once so it installs any newly configured packages..."
$null = cmd /c "pi --list-models < NUL 2>&1"

Write-Host ""
Write-Host "Checklist (only you can do these):"
if (-not $env:SUBQ_API_KEY) { Write-Host "  - Set SUBQ_API_KEY (or add a subq key with pi login)" }
Write-Host "  - Anthropic: pi login anthropic (or ANTHROPIC_API_KEY)"
if (-not $env:DEEPINFRA_API_KEY) { Write-Host "  - Optional: set DEEPINFRA_API_KEY to enable DeepSeek, MiMo, Kimi and GLM" }
if (-not $env:GITHUB_MCP_TOKEN) { Write-Host "  - Optional: set GITHUB_MCP_TOKEN and enable the github server in ~/.pi/agent/mcp.json" }
Write-Host "  - MCP sign-ins: /mcp-auth notion (Slack needs a registered Slack app)"
Write-Host "Tip: node install\setup.mjs asks for the keys and saves them in Pi's auth.json."
