# Windows launcher. Steals the repo's check.ts rule: pick Git Bash, NEVER
# C:\Windows\System32\bash.exe (the WSL launcher, which has no cargo/bun).
$ErrorActionPreference = 'Stop'

$bash = $env:CHECK_BASH
if (-not $bash) {
  $candidates = @(
    (Join-Path $env:ProgramFiles 'Git\bin\bash.exe'),
    (Join-Path ${env:ProgramFiles(x86)} 'Git\bin\bash.exe'),
    (Join-Path $env:USERPROFILE 'scoop\apps\git\current\bin\bash.exe')
  )
  $bash = $candidates | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
}
if (-not $bash) { throw "Git Bash not found. Set CHECK_BASH to a non-WSL bash.exe." }

& $bash (Join-Path $PSScriptRoot 'check.sh') @args
exit $LASTEXITCODE
