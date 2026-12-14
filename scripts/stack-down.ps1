# stack-down.ps1: one command to tear the lumo web bridge down on this machine.
# Uninstalls the WinSW services (elevated), runs uninstall.sh --yes, unwires omp
# (--remove), sweeps anything still on 4000/8790, and verifies nothing is left.
#
#   powershell -ExecutionPolicy Bypass -File scripts/stack-down.ps1
$ErrorActionPreference = "Continue"
$Repo = Split-Path -Parent $PSScriptRoot

# 1. Remove the WinSW services (elevated).
Write-Host "[ACT ] Removing services (one UAC prompt)..."
$cmd = "powershell -NoProfile -ExecutionPolicy Bypass -File `"$Repo\gateway\install-supervisor.ps1`" -Uninstall"
Start-Process powershell -Verb RunAs -Wait -ArgumentList "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", $cmd

# 2. uninstall.sh --yes: leftover processes, ~/.claude/lumo, state dir, ~/.lumoservices, PATH shims.
Write-Host "[ACT ] uninstall.sh --yes..."
bash (Join-Path $Repo "uninstall.sh") --yes

# 3. Unwire omp.
Write-Host "[ACT ] omp-wire --remove..."
bash (Join-Path $Repo "gateway\omp-wire.sh") --remove

# 4. Port sweep: kill anything still on 4000/8790.
foreach ($port in 4000, 8790) {
  Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | ForEach-Object {
    Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue
  }
}

# 5. Verify + summary.
Write-Host "`n=== Teardown summary ==="
foreach ($id in "LumoGatewayLiteLLM", "LumoGatewayProxy") {
  $s = Get-Service $id -ErrorAction SilentlyContinue
  Write-Host ("service {0}: {1}" -f $id, ($(if ($s) { $s.Status } else { "gone" })))
}
foreach ($port in 4000, 8790) {
  $c = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
  Write-Host ("port {0}: {1}" -f $port, ($(if ($c) { "STILL LISTENING" } else { "free" })))
}
$m = Join-Path $HOME ".omp\agent\models.yml"
if (Test-Path $m) {
  $hasBlock = Select-String -Path $m -Pattern "^  litellm:" -Quiet
  Write-Host ("models.yml litellm block: {0}" -f ($(if ($hasBlock) { "STILL PRESENT" } else { "removed" })))
}
$c = Join-Path $HOME ".omp\agent\config.yml"
if (Test-Path $c) {
  $keys = Select-String -Path $c -Pattern "litellm/" -Quiet
  Write-Host ("config.yml litellm fallback keys: {0}" -f ($(if ($keys) { "STILL PRESENT" } else { "removed" })))
}
foreach ($d in (Join-Path $HOME ".claude\lumo"), (Join-Path $HOME ".lumoservices")) {
  Write-Host ("dir {0}: {1}" -f $d, ($(if (Test-Path $d) { "STILL PRESENT" } else { "removed" })))
}
