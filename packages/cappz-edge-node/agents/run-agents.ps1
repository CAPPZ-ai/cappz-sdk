# Windows launcher for the edge node's paid agents (packages/cappz-edge-node/agents/server.ts).
# Copy it into <node folder>\agents\ (next to the node's run.ps1, node.env and sdk-<commit>\),
# with agents.env (mainnet) and agents-testnet.env made from the .example files.
#   run-agents.ps1                                            mainnet instance
#   run-agents.ps1 -EnvFile agents-testnet.env -Name testnet  testnet instance
# Start each from a Startup shortcut:
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "<node folder>\agents\run-agents.ps1" [-EnvFile … -Name …]
# Restarts the agents if they exit; one instance per -Name. Logs: data\agents[-<name>].log.
param([string]$EnvFile = 'agents.env', [string]$Name = '')
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$node = Split-Path $root -Parent
# Kept equal to the node's run.ps1 (the @cappz/sdk pin): the agents run from the same SDK snapshot.
$sdkCommit = '0000000000000000000000000000000000000000'
foreach ($f in "$node\node.env", "$root\$EnvFile") {
  foreach ($line in Get-Content $f) { if ($line -match '^\s*([A-Z0-9_]+)=(.*)$') { [Environment]::SetEnvironmentVariable($Matches[1], $Matches[2], 'Process') } }
}
$sdk = "$node\sdk-$($sdkCommit.Substring(0, 12))"
$server = "$sdk\packages\cappz-edge-node\agents\server.ts"
$data = "$root\data"
New-Item -ItemType Directory -Force $data | Out-Null
$suffix = if ($Name) { "-$Name" } else { '' }
$log = "$data\agents$suffix.log"
if (-not (Test-Path $server)) { Add-Content $log "[run-agents$suffix] $(Get-Date -Format s) $server not found; not starting"; exit 1 }
# CAPPZ_AGENT_DATA from the env file must sit inside $data (the only folder the agents may write).
if (-not $env:CAPPZ_AGENT_DATA) { $env:CAPPZ_AGENT_DATA = if ($Name) { "$data\$Name" } else { $data } }
# 15.44.0: a wallet vouches for the node key. tools/declare-node-key.ts writes <node folder>\data\key-declarations.json
# (the node's own evidence file); when it exists the agents sign its hash into every record and refuse to sign without it.
$decl = "$node\data\key-declarations.json"; $revs = "$node\data\key-revocations.json"
if (-not $env:CAPPZ_NODE_KEY_DECLARATIONS -and (Test-Path $decl)) { $env:CAPPZ_NODE_KEY_DECLARATIONS = $decl }
# 16.5.0: the sealed store may live on another drive (CAPPZ_SEALED_STORE_DIR, e.g. an external disk); the agents may read and write there too.
$sealed = $env:CAPPZ_SEALED_STORE_DIR
$sealedGrant = ''
if ($sealed) {
  # A removable drive may be missing: then the sealed store stays off (the server answers 503) and the other agents still start.
  try { New-Item -ItemType Directory -Force $sealed -ErrorAction Stop | Out-Null; $sealedGrant = ",`"$sealed`"" }
  catch { Add-Content $log "[run-agents$suffix] $(Get-Date -Format s) sealed store folder $sealed unavailable ($($_.Exception.Message)); sealed store off until the drive is back and the agents restart" }
}
# 16.7.0: the xml-validate agent reads the ISO 20022 / FpML schemas from CAPPZ_XSD_DIR (fetched once with tools/fetch-xsd.ts; read only).
# Missing folder: the agent stays off (503) and the others start.
$xsd = $env:CAPPZ_XSD_DIR
$xsdGrant = ''
if ($xsd) {
  if (Test-Path $xsd) { $xsdGrant = ",`"$xsd`"" }
  else { Add-Content $log "[run-agents$suffix] $(Get-Date -Format s) schema folder $xsd not found; xml-validate off (run tools/fetch-xsd.ts --out $xsd)" }
}
$env:DENO_DIR = "$node\deno-cache"
$env:NO_COLOR = '1'
$mutex = New-Object System.Threading.Mutex($false, "Local\cappz-agents$suffix")
if (-not $mutex.WaitOne(0)) { exit 0 }
$deno = "$env:USERPROFILE\.deno\bin\deno.exe"
# --cached-only: no code downloads at run time (deno cache the server once after setup).
# Network: XRPL (payments) and the 127.0.0.1 listener. Reads the SDK, $data (its jobs and results), the key declarations, the sealed store and the XSD schemas; writes only $data and the sealed store.
$denoArgs = "run --cached-only --config `"$sdk\deno.json`" --allow-net --allow-read=`"$sdk`",`"$data`",`"$decl`",`"$revs`"$xsdGrant$sealedGrant --allow-write=`"$data`"$sealedGrant --allow-env `"$server`""
while ($true) {
  cmd /c "`"$deno`" $denoArgs >> `"$log`" 2>&1"
  Add-Content $log "[run-agents$suffix] $(Get-Date -Format s) agents exited ($LASTEXITCODE); restarting in 10 s"
  Start-Sleep 10
}
