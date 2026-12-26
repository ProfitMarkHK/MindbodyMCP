#!/usr/bin/env pwsh
<#
.SYNOPSIS
  Start a loopback Streamable HTTP MCP sidecar through the SAT-backed launcher.

.DESCRIPTION
  Runs:
    bun run scripts/mcp-launch.ts <profile> --transport http \
        --port <port> --host 127.0.0.1

  The launcher reads the profile's SAT from the OS credential store, resolves the
  `op://` refs with one short-lived `op inject`, and starts the server itself with
  the SAT stripped from its environment. For sandbox the launcher's entry is
  scripts/dev-sandbox.ts, which pins the site to -99 and refuses a conflicting
  MINDBODY_SITE_ID; for prod it is src/index.ts.

  Manual use only. Nothing here runs at logon, by design: the sidecar only needs to
  exist while you are working against Mindbody.

  The refs file holds `op://` pointers only, never secret values. It is
  ~/.config/mindbody/<profile>.env, or MINDBODY_OP_REF_FILE when set.

  Why a sidecar instead of stdio: a client that spawns `op run` itself dies 60s
  after a locked vault with `error initializing client: authorization timeout`,
  with nothing on screen to explain it. Starting it here moves the failure into a
  terminal you can see, and decouples the secret-holding process from the client.

  Background mode needs no prompt: the launcher reads the SAT from the OS
  credential store. Foreground remains the default so server errors are visible.

.PARAMETER Profile
  sandbox (default) or prod. prod connects to the LIVE Mindbody site.

.PARAMETER Port
  Loopback port to bind. Default: 3000 for sandbox, 3001 for prod, so both can run at once.

.PARAMETER Background
  Detach, then poll /health until the server answers. Default is foreground, where
  Ctrl-C stops it.

.PARAMETER Stop
  Terminate a running sidecar. Kills the whole process tree, because the launcher
  has the real listener as a child.

.EXAMPLE
  ./scripts/mcp-sidecar.ps1

.EXAMPLE
  ./scripts/mcp-sidecar.ps1 -Profile prod -Background

.EXAMPLE
  ./scripts/mcp-sidecar.ps1 -Profile prod -Stop
#>
[CmdletBinding()]
param(
  [ValidateSet('sandbox', 'prod')]
  [string]$Profile = 'sandbox',
  [int]$Port = 0,
  [switch]$Background,
  [switch]$Stop
)

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
if (-not $root) { $root = (Get-Location).Path }
$profileName = if ($Profile -eq 'prod') { 'prod' } else { 'sandbox' }
$launcher = Join-Path $root 'scripts\mcp-launch.ts'
$launcherRel = 'scripts/mcp-launch.ts'
if ($Profile -eq 'prod') {
  $entry = Join-Path $root 'src\index.ts'
  $entryRel = 'src/index.ts'
} else {
  $entry = Join-Path $root 'scripts\dev-sandbox.ts'
  $entryRel = 'scripts/dev-sandbox.ts'
}
$userHome = if ($env:HOME) { $env:HOME } else { $env:USERPROFILE }
$refs = if ($env:MINDBODY_OP_REF_FILE) {
  $env:MINDBODY_OP_REF_FILE
} else {
  Join-Path (Join-Path (Join-Path $userHome '.config') 'mindbody') "$profileName.env"
}
$readinessTimeoutSeconds = 90
if ($Port -eq 0) { $Port = if ($Profile -eq 'prod') { 3001 } else { 3000 } }

$stateDir = Join-Path $env:LOCALAPPDATA 'mindbody-mcp'
New-Item -ItemType Directory -Force -Path $stateDir | Out-Null
$pidFile = Join-Path $stateDir "sidecar-$Profile.pid"
$logOut = Join-Path $stateDir "sidecar-$Profile.log"
$logErr = Join-Path $stateDir "sidecar-$Profile.err.log"

$healthUrl = "http://127.0.0.1:$Port/health"
$mcpUrl = "http://127.0.0.1:$Port/mcp"
$stopCmd = "$($MyInvocation.MyCommand.Path) -Profile $Profile -Port $Port -Stop"

function Fail {
  param([string[]]$Lines)
  foreach ($line in $Lines) { [Console]::Error.WriteLine($line) }
  exit 1
}

function Test-Health {
  try {
    $r = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 2 -UseBasicParsing -ErrorAction Stop
    return ($r.StatusCode -eq 200)
  } catch {
    return $false
  }
}

function Test-PortHasListener {
  $listeners = [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
  return ($listeners.Port -contains $Port)
}

function Get-PortOwners {
  if (-not (Test-PortHasListener)) { return @() }
  $owners = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue |
    Select-Object -ExpandProperty OwningProcess -Unique
  return @($owners)
}

function Test-IsThisProfilesSidecarByCommandLine {
  # A process is ours to stop only when its command line is this profile's launcher or
  # server entry with --transport http on this port. A pid file is not proof: pids are
  # reused, so a stale file can name an unrelated process.
  param([int]$ProcessId)
  $proc = Get-CimInstance Win32_Process -Filter "ProcessId = $ProcessId" -ErrorAction SilentlyContinue
  if (-not $proc -or -not $proc.CommandLine) { return $false }
  $line = $proc.CommandLine
  $transport = [regex]::IsMatch($line, '(?i)(^|\s)--transport\s+http(\s|$)')
  $port = [regex]::IsMatch($line, "(?i)(^|\s)--port\s+$Port(\s|$)")
  if (-not ($transport -and $port)) { return $false }
  # The launcher is invoked by absolute path; the server child gets the repo-relative
  # entry from buildLaunchPlan, so both spellings are ours.
  $isLauncher = ($line.IndexOf($launcher, [StringComparison]::OrdinalIgnoreCase) -ge 0 -or
                 $line.IndexOf($launcherRel, [StringComparison]::OrdinalIgnoreCase) -ge 0) -and
                [regex]::IsMatch($line, "(?i)(^|\s)$([regex]::Escape($Profile))(\s|$)")
  $isServer = $line.IndexOf($entry, [StringComparison]::OrdinalIgnoreCase) -ge 0 -or
              $line.IndexOf($entryRel, [StringComparison]::OrdinalIgnoreCase) -ge 0
  return ($isLauncher -or $isServer)
}

function Stop-Tree {
  param([int]$ProcessId)
  # /T is required: the launcher has the real listener as a child.
  & taskkill.exe /T /F /PID $ProcessId 2>&1 | Out-Null
}

if ($Stop) {
  $targets = New-Object System.Collections.Generic.List[int]
  if (Test-Path $pidFile) {
    $raw = (Get-Content $pidFile -Raw).Trim()
    if ($raw -match '^\d+$' -and (Test-IsThisProfilesSidecarByCommandLine -ProcessId ([int]$raw))) { $targets.Add([int]$raw) }
  }
  Remove-Item $pidFile -ErrorAction SilentlyContinue
  foreach ($owner in Get-PortOwners) {
    if (-not (Test-IsThisProfilesSidecarByCommandLine -ProcessId $owner)) {
      Fail @("Port $Port is held by pid $owner, which is not a sidecar for profile $Profile. Not stopping it.")
    }
    if (-not $targets.Contains($owner)) { $targets.Add($owner) }
  }

  if ($targets.Count -eq 0) {
    Write-Host "No sidecar for profile $Profile is running on 127.0.0.1:$Port."
    exit 0
  }

  foreach ($target in $targets) { Stop-Tree -ProcessId $target }
  Write-Host "Stopped sidecar (pid $($targets -join ', ')) on port $Port."
  exit 0
}

if (Test-Health) {
  $owners = @(Get-PortOwners)
  $foreign = @($owners | Where-Object { -not (Test-IsThisProfilesSidecarByCommandLine -ProcessId $_) })
  if ($owners.Count -eq 0 -or $foreign.Count -gt 0) {
    Fail @(
      "Something answers on 127.0.0.1:$Port but it is not a sidecar for profile $Profile (pid $($owners -join ', ')).",
      'Not using it. Free the port, or pass -Port.'
    )
  }
  Write-Host "Already running and healthy."
  Write-Host "  MCP:    $mcpUrl"
  Write-Host "  health: $healthUrl"
  Write-Host "  stop:   $stopCmd"
  exit 0
}

$stale = Get-PortOwners
if ($stale.Count -gt 0) {
  Fail @(
    "Port $Port is held by pid $($stale -join ', ') but /health does not answer.",
    "Stop it first: $stopCmd"
  )
}

# Hyper-V and WSL reserve port ranges that can cover the defaults and move between
# reboots. A reserved port has no listener, and Bun reports it as "in use".
foreach ($line in (& netsh.exe interface ipv4 show excludedportrange protocol=tcp)) {
  if ($line -match '^\s*(\d+)\s+(\d+)\b' -and $Port -ge [int]$Matches[1] -and $Port -le [int]$Matches[2]) {
    Fail @(
      "Windows has reserved ports $($Matches[1])-$($Matches[2]), so port $Port cannot be used although nothing listens on it.",
      'Pass -Port with a port outside the ranges listed by:',
      '  netsh interface ipv4 show excludedportrange protocol=tcp'
    )
  }
}

if (-not (Test-Path $refs)) {
  Fail @(
    "Missing refs file: $refs",
    '',
    'It must contain only op:// pointers, one per line, e.g.',
    '  MINDBODY_API_KEY=op://<vault>/<item>/MINDBODY_API_KEY',
    '',
    "Create it from config/op-refs/$profileName.env.example, or point MINDBODY_OP_REF_FILE at",
    'your file. See docs/SECRETS.md, Ref files.'
  )
}

foreach ($tool in 'op', 'bun') {
  if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) {
    Fail @("'$tool' is not on PATH.")
  }
}

if ($Profile -eq 'prod') {
  Write-Host "PROFILE: prod - this connects to the LIVE Mindbody site." -ForegroundColor Yellow
}

# A script shares its caller's environment, so both variables are put back after
# launch. Left set, a later HTTP server in the same session would start
# unauthenticated or read the wrong refs file.
$allowUnauthenticatedBeforeLaunch = $env:MCP_ALLOW_UNAUTHENTICATED
$refsFileBeforeLaunch = $env:MINDBODY_OP_REF_FILE

$argLine = 'run "{0}" {1} --transport http --port {2} --host 127.0.0.1' -f `
  $launcher, $Profile, $Port

if (-not $Background) {
  Write-Host "Starting sidecar (foreground). The launcher reads the $Profile SAT from the OS store."
  Write-Host "  MCP:    $mcpUrl"
  Write-Host "  health: $healthUrl"
  Write-Host "  stop:   Ctrl-C, or $stopCmd"
  Write-Host ''
  try {
    $env:MINDBODY_OP_REF_FILE = $refs
    $env:MCP_ALLOW_UNAUTHENTICATED = 'true'
    & bun run $launcher $Profile --transport http --port $Port --host 127.0.0.1
    $code = $LASTEXITCODE
  } finally {
    $env:MINDBODY_OP_REF_FILE = $refsFileBeforeLaunch
    $env:MCP_ALLOW_UNAUTHENTICATED = $allowUnauthenticatedBeforeLaunch
  }
  exit $code
}

Write-Host "Starting sidecar in the background. The launcher reads the $Profile SAT from the OS store."

try {
  $env:MINDBODY_OP_REF_FILE = $refs
  $env:MCP_ALLOW_UNAUTHENTICATED = 'true'
  $detachedCommand = '/d /s /c "bun {0} >"{1}" 2>"{2}""' -f $argLine, $logOut, $logErr
  $proc = Start-Process -FilePath $env:ComSpec -ArgumentList $detachedCommand -WorkingDirectory $root -PassThru `
    -WindowStyle Hidden
} finally {
  $env:MINDBODY_OP_REF_FILE = $refsFileBeforeLaunch
  $env:MCP_ALLOW_UNAUTHENTICATED = $allowUnauthenticatedBeforeLaunch
}

$proc.Id | Set-Content -Path $pidFile -Encoding ascii

# 90s covers the SAT read, one `op inject`, and server startup.
$deadline = (Get-Date).AddSeconds($readinessTimeoutSeconds)
$healthy = $false
while ((Get-Date) -lt $deadline) {
  if ($proc.HasExited) { break }
  if (Test-Health) { $healthy = $true; break }
  Start-Sleep -Milliseconds 500
}

if (-not $healthy) {
  Write-Host ''
  [Console]::Error.WriteLine("Sidecar did not become healthy within ${readinessTimeoutSeconds}s.")
  if (Test-Path $logErr) {
    Write-Host '--- last stderr lines ---'
    Get-Content $logErr -Tail 15 | ForEach-Object { [Console]::Error.WriteLine($_) }
  }
  Stop-Tree -ProcessId $proc.Id
  Remove-Item $pidFile -ErrorAction SilentlyContinue
  [Console]::Error.WriteLine("Cleaned up pid $($proc.Id).")
  exit 1
}

Write-Host ''
Write-Host 'Sidecar is up.'
Write-Host "  MCP:    $mcpUrl"
Write-Host "  health: $healthUrl"
Write-Host "  pid:    $($proc.Id)  (recorded in $pidFile)"
Write-Host "  logs:   $logOut"
Write-Host "          $logErr"
Write-Host "  stop:   $stopCmd"
Write-Host ''
Write-Host 'Client config (stdio-only clients):'
Write-Host '  { "mcpServers": { "mindbody": { "command": "npx",'
Write-Host ('      "args": ["-y", "mcp-remote", "' + $mcpUrl + '"] } } }')
