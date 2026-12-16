# Registers the lumo-harness stdio MCP server in Lumo Desktop settings.
# Backs up the settings file next to itself before editing (once per run).
# Idempotent: re-running updates the existing lumo-harness entry.

$ErrorActionPreference = "Stop"

$Root = $env:LUMO_HARNESS_ROOT
if (-not $Root) { $Root = "C:\Users\Jim\orca\lumo-gateway" }
$ApiKey = $env:LUMO_API_KEY
if (-not $ApiKey) { Write-Host "NOTE: LUMO_API_KEY not set; registering without it (gate/advisor need it from P3 on)." }

$candidates = @(
  "$env:APPDATA\Lumo\settings.json",
  "$env:APPDATA\Lumo Desktop\settings.json",
  "$env:LOCALAPPDATA\Lumo\settings.json",
  "$env:USERPROFILE\.lumo\settings.json"
)
$settings = $candidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $settings) {
  Write-Host "Lumo settings.json not found in:`n$($candidates -join "`n")"
  Write-Host "Add manually via the desktop UI (Add MCP server -> Custom -> Local stdio):"
  Write-Host (@{
    command = "node"
    args = @("$Root\mcp\harness-server.mjs")
    env = @{ LUMO_HARNESS_ROOT = $Root; LUMO_API_KEY = $ApiKey }
  } | ConvertTo-Json -Depth 5)
  exit 1
}

Copy-Item $settings "$settings.bak-harness" -Force
$json = Get-Content $settings -Raw | ConvertFrom-Json
if (-not $json.mcpServers) { $json | Add-Member -NotePropertyName mcpServers -NotePropertyValue ([PSCustomObject]@{}) }
$entry = @{
  command = "node"
  args = @("$Root\mcp\harness-server.mjs")
  env = @{ LUMO_HARNESS_ROOT = $Root }
}
if ($ApiKey) { $entry.env.LUMO_API_KEY = $ApiKey }
$json.mcpServers | Add-Member -NotePropertyName "lumo-harness" -NotePropertyValue ([PSCustomObject]$entry) -Force
$json | ConvertTo-Json -Depth 10 | Set-Content $settings -Encoding utf8
Write-Host "Registered lumo-harness in $settings (backup: $settings.bak-harness)"
Write-Host "Restart Lumo Desktop, then verify tools/list shows the harness tools."
