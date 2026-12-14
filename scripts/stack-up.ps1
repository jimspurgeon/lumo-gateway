# stack-up.ps1: one command to bring the lumo web bridge up on this machine.
# Deploys the repo to ~/.claude/lumo (tracks master), kills stray listeners on
# 4000/8790, checks the Lumo login, installs the WinSW services (needs one UAC
# prompt when installing), wires omp (idempotent) and refreshes the master key
# into ~/.omp/agent/.env, then runs the end-to-end doctor.
#
#   powershell -ExecutionPolicy Bypass -File scripts/stack-up.ps1
$ErrorActionPreference = "Stop"
$Repo    = Split-Path -Parent $PSScriptRoot
$Install = Join-Path $HOME ".claude\lumo"
$StateDir = if ($env:CLAUDE_LUMO_STATE_DIR) { $env:CLAUDE_LUMO_STATE_DIR } else { Join-Path $HOME ".claude-lumo" }
$Remote  = "https://github.com/jimspurgeon/lumo-gateway"
$Steps = @()

function Step($name, [scriptblock]$body) {
  try { & $body; Write-Host "[PASS] $name" } catch { Write-Host "[FAIL] $name — $_"; exit 1 }
}
function SkipStep($name) { Write-Host "[SKIP] $name" }

# 1. Deploy: the installed clone must exist as a git clone tracking master.
Step "Deploy repo to $Install" {
  if (Test-Path (Join-Path $Install ".git")) {
    git -C $Install fetch origin
    git -C $Install checkout -q master
    git -C $Install reset -q --hard origin/master
  } else {
    if (Test-Path $Install) { Remove-Item -Recurse -Force $Install }  # legacy tarball copy
    git clone $Remote $Install
  }
}

# 2. Auth check: the A8 creds one-liner, from the DEPLOYED gateway dir.
Step "Lumo login check" {
  Push-Location (Join-Path $Install "gateway")
  $out = node -e "import('./creds.mjs').then(m=>{const c=m.readLumoCredentials();console.log(c?'ok '+m.credLabel(c):'no login')})" 2>&1
  Pop-Location
  if ($out -notmatch "^ok ") { throw "no usable Lumo login ($out). Log in to lumo.proton.me in any supported browser (keep the tab open), or set LUMO_TOKEN/LUMO_UID in $StateDir\.env" }
}

# 3. Kill stray listeners on 4000/8790 that are not the WinSW services.
# The WinSW child processes inherit the service's PID lineage: any listener whose
# owning process is not a WinSW.exe (and not us) dies here — this is what cleans
# up an orphaned proxy left by a crashed supervisor.
Step "Free ports 4000/8790" {
  foreach ($port in 4000, 8790) {
    Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | ForEach-Object {
      $p = Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue
      if ($p -and $p.ProcessName -notmatch "WinSW") {
        Write-Host "  killing stray $($p.ProcessName) (pid $($p.Id)) on :$port"
        Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
      }
    }
  }
}

# 4. Services: install (elevated) only when missing or not Running.
$svcs = Get-Service LumoGatewayLiteLLM, LumoGatewayProxy -ErrorAction SilentlyContinue
if (($svcs | Measure-Object).Count -eq 2 -and -not ($svcs | Where-Object { $_.Status -ne "Running" })) {
  SkipStep "Services already installed and Running"
} else {
  Write-Host "[ACT ] Installing services (one UAC prompt)..."
  $cmd = "powershell -NoProfile -ExecutionPolicy Bypass -File `"$Install\gateway\install-supervisor.ps1`" -Install"
  Start-Process powershell -Verb RunAs -Wait -ArgumentList "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", $cmd
  Start-Sleep -Seconds 3
  $svcs = Get-Service LumoGatewayLiteLLM, LumoGatewayProxy -ErrorAction SilentlyContinue
  if (($svcs | Measure-Object).Count -lt 2 -or ($svcs | Where-Object { $_.Status -ne "Running" })) { throw "services not Running after install (got: $($svcs | ForEach-Object { "$($_.Name)=$($_.Status)" }))" }
}

# 5. omp wiring (idempotent; also refreshes ~/.omp/agent/.env master key).
Step "omp wiring" { bash (Join-Path $Install "gateway\omp-wire.sh") }

# 6. Doctor — must pass end to end.
Step "Doctor" {
  & (Join-Path $Install "lumo-gateway") doctor
  if ($LASTEXITCODE -ne 0) { throw "doctor failed" }
}

Write-Host "stack-up complete."
