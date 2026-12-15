# probe-reset.ps1: spend one tiny web-plane request per bridge model and print the
# quota deltas, for manual candidate-boundary runs (e.g. 18:55/19:05 and 23:55/00:05
# local) feeding the reset detector in gateway/usage.mjs.
# Reads master.key from the Lumo state dir; talks to the local proxy only.
# Run: powershell -File gateway/probe-reset.ps1
$ErrorActionPreference = "Stop"
$stateDir = $env:CLAUDE_LUMO_STATE_DIR
if (-not $stateDir) { $stateDir = Join-Path $env:USERPROFILE ".claude-lumo" }
$keyPath = Join-Path $stateDir "master.key"
if (-not (Test-Path $keyPath)) { throw "no master key at $keyPath" }
$key = (Get-Content $keyPath -Raw).Trim()

function Get-Quota {
    (Invoke-RestMethod -Uri "http://127.0.0.1:8790/quota" -TimeoutSec 10).models
}

foreach ($model in @("lumo-max-web", "lumo-lite-web")) {
    $before = Get-Quota
    $body = @{
        model      = $model
        max_tokens = 1
        messages   = @(@{ role = "user"; content = "hi" })
    } | ConvertTo-Json -Depth 5
    $sent = $false
    try {
        Invoke-RestMethod -Uri "http://127.0.0.1:4000/v1/chat/completions" `
            -Method Post -Headers @{ Authorization = "Bearer $key" } `
            -ContentType "application/json" -Body $body -TimeoutSec 120 | Out-Null
        $sent = $true
    } catch {
        Write-Output ("{0}: request failed: {1}" -f $model, $_.Exception.Message)
    }
    Start-Sleep -Milliseconds 500
    $after = Get-Quota
    $bm = $before.$model
    $am = $after.$model
    Write-Output ("{0} | used {1} -> {2} (+{3}) | remaining {4} | {5} local | sent={6}" -f `
        $model, $bm.used, $am.used, ($am.used - $bm.used), $am.remaining, (Get-Date -Format "HH:mm:ss"), $sent)
}
