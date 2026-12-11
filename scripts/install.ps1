param(
  [string]$Version = "",
  [string]$Live = ""
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot

if (-not $Version) {
  $Version = (Get-Content -LiteralPath (Join-Path $root "manifest.json") -Raw -Encoding UTF8 | ConvertFrom-Json).version
}

if (-not $Live) {
  $rel = (Get-Content -LiteralPath (Join-Path $PSScriptRoot "live-path.txt") -Raw).Trim()
  if (-not $rel) { throw "scripts/live-path.txt is empty; put the folder the browser loads from in it." }
  $Live = [System.IO.Path]::GetFullPath((Join-Path $root $rel))
}

$src = Join-Path $root "dist\coupang-lens-$Version"
if (-not (Test-Path -LiteralPath $src)) { throw "Build not found: $src  ->  run scripts/package.ps1 first." }
if (-not (Test-Path -LiteralPath $Live)) {
  throw "Live folder is missing: $Live  ->  recreate it and reload the extension first, otherwise the extension gets a new ID and an empty database."
}

# Mirror the build into the live folder without deleting the folder itself.
# The absolute path must stay identical: the extension ID is a hash of it, and
# the local database (library / snapshots / reviews) is keyed by that ID.
robocopy $src $Live /MIR /NJH /NJS /NDL /NC /NS /NP /R:1 /W:1 | Out-Null
if ($LASTEXITCODE -ge 8) { throw "robocopy failed with exit code $LASTEXITCODE" }

$installed = (Get-Content -LiteralPath (Join-Path $Live "manifest.json") -Raw -Encoding UTF8 | ConvertFrom-Json).version
Write-Host "INSTALLED $Live  (manifest version $installed)"
Write-Host "Next: open edge://extensions and click RELOAD on Coupang Lens. Do not remove it."
